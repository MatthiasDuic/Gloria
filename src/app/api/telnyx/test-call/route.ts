import { NextResponse } from "next/server";
import { isTelnyxConfigured, TelnyxApiError } from "@/lib/telnyx";
import type { Topic } from "@/lib/types";
import { getSessionUserFromRequest } from "@/lib/request-auth";
import { canUserAccessTopic, findPhoneNumberById, findUserById } from "@/lib/report-db";
import { getLeadById } from "@/lib/storage";
import { isLeadCustomer } from "@/lib/crm-helpers";
import { describePreflightFailure, runPreflight } from "@/lib/preflight";
import { log } from "@/lib/log";
import { queueOutboundCall } from "@/lib/outbound-call-queue";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const payload = (await request.json().catch(() => ({}))) as {
    to?: string;
    company?: string;
    contactName?: string;
    topic?: Topic;
    leadId?: string;
    phoneNumberId?: string;
    from?: string;
    skipPreflight?: boolean;
    privateCustomerLeadId?: string;
    companyCustomerLeadId?: string;
  };

  const sessionUser = getSessionUserFromRequest(request);

  if (!sessionUser) {
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  }

  const privateCustomerLeadId = payload.privateCustomerLeadId?.trim();
  const companyCustomerLeadId = payload.companyCustomerLeadId?.trim();
  if (privateCustomerLeadId && companyCustomerLeadId) {
    return NextResponse.json({ error: "Bitte wählen Sie nur einen CRM-Kunden aus." }, { status: 400 });
  }
  const customerLeadId = privateCustomerLeadId || companyCustomerLeadId;
  if (!payload.topic || (!customerLeadId && (!payload.to || !payload.company))) {
    return NextResponse.json(
      { error: "to, company und topic sind fuer den Testanruf erforderlich." },
      { status: 400 },
    );
  }

  try {
    const latestUser = await findUserById(sessionUser.id);
    if (!latestUser) {
      return NextResponse.json({ error: "Benutzer nicht gefunden." }, { status: 404 });
    }

    let targetNumber = payload.to?.trim() || "";
    let company = payload.company?.trim() || "";
    let contactName = payload.contactName?.trim();
    let leadId: string | undefined;
    let callSource: "manual" | "crm" = "manual";
    if (customerLeadId) {
      if (privateCustomerLeadId && latestUser.role !== "master" && !latestUser.canCallPrivateCustomers) {
        return NextResponse.json({ error: "Privatkunden-Anrufe sind für Ihren Benutzer nicht freigegeben." }, { status: 403 });
      }

      const lead = await getLeadById(customerLeadId, sessionUser.id);
      const expectedKind = privateCustomerLeadId ? "privat" : "firma";
      if (!lead || !isLeadCustomer(lead) || lead.customerKind !== expectedKind) {
        return NextResponse.json({ error: privateCustomerLeadId ? "Privatkunde nicht gefunden." : "Firmenkunde nicht gefunden." }, { status: 404 });
      }

      const allowedNumbers = [lead.directDial, lead.phone, ...(lead.additionalPhones || [])]
        .map((number) => number?.trim())
        .filter((number): number is string => Boolean(number));
      if (!targetNumber || !allowedNumbers.includes(targetNumber)) {
        return NextResponse.json({ error: `Die ausgewählte Telefonnummer gehört nicht zu diesem ${expectedKind === "privat" ? "Privatkunden" : "Firmenkunden"}.` }, { status: 400 });
      }

      company = lead.company;
      contactName = lead.contactName || lead.contactNames?.join(" / ") || lead.company;
      leadId = lead.id;
      callSource = "crm";
    }

    if (!targetNumber || !company || !payload.topic) {
      return NextResponse.json({ error: "to, company und topic sind für den Anruf erforderlich." }, { status: 400 });
    }

    const allowed = await canUserAccessTopic(sessionUser.id, payload.topic);
    if (!allowed) {
      return NextResponse.json({ error: "Dieses Thema ist für Ihren Benutzer nicht freigegeben." }, { status: 403 });
    }

    let selectedFrom = payload.from;
    if (payload.phoneNumberId) {
      const assignedPhone = await findPhoneNumberById(payload.phoneNumberId);
      if (!assignedPhone) {
        return NextResponse.json({ error: "Rufnummer nicht gefunden." }, { status: 404 });
      }

      if (latestUser.role !== "master" && assignedPhone.userId !== sessionUser.id) {
        return NextResponse.json({ error: "Keine Berechtigung für diese Rufnummer." }, { status: 403 });
      }

      selectedFrom = assignedPhone.phoneNumber;
    }

    if (!isTelnyxConfigured()) {
      return NextResponse.json(
        {
          error: "Telnyx ist nicht vollstaendig konfiguriert. Bitte TELNYX_API_KEY, TELNYX_CONNECTION_ID und TELNYX_PHONE_NUMBER setzen.",
        },
        { status: 400 },
      );
    }

    if (!payload.skipPreflight) {
      const preflight = await runPreflight({ timeoutMs: 3000, services: ["openai", "telnyx"] });
      log.info("testcall.preflight", {
        provider: "telnyx",
        ok: preflight.ok,
        durationMs: preflight.durationMs,
        checks: preflight.checks.map((c) => ({
          service: c.service,
          ok: c.ok,
          latencyMs: c.latencyMs,
          status: c.status,
        })),
      });
      if (!preflight.ok) {
        const reason = describePreflightFailure(preflight);
        log.warn("testcall.preflight_blocked", { reason });
        return NextResponse.json(
          {
            error: `Verbindung nicht stabil, Anruf wurde nicht ausgelöst. ${reason}`,
            preflight,
          },
          { status: 503 },
        );
      }
    }

    const callPayload = {
      to: targetNumber,
      company,
      contactName,
      topic: payload.topic,
      callSource,
      leadId,
      from: selectedFrom,
      userId: sessionUser.id,
      phoneNumberId: payload.phoneNumberId,
      ownerRealName: sessionUser.realName,
      ownerCompanyName: sessionUser.companyName,
      ownerGesellschaft: sessionUser.gesellschaft,
      voiceId: latestUser.selectedVoiceId,
      isTestCall: callSource === "manual",
    };

    const queued = await queueOutboundCall({
      payload: callPayload,
      request,
      report: {
        callSource,
        userId: sessionUser.id,
        phoneNumberId: payload.phoneNumberId,
        company,
        contactName,
        leadId,
        topic: payload.topic,
        calledPhone: targetNumber,
        summaryChunk: callSource === "crm"
          ? `${privateCustomerLeadId ? "Privatkunden" : "Firmenkunden"}anruf gestartet.`
          : "Manueller Testanruf gestartet.",
      },
    });

    const callLabel = callSource === "crm"
      ? `${privateCustomerLeadId ? "Privatkunden" : "Firmenkunden"}anruf`
      : "Telnyx-Testanruf";
    return NextResponse.json({
      ok: queued.status !== "failed",
      queueId: queued.queueId,
      sid: queued.callSid,
      status: queued.status,
      position: queued.position,
      to: callPayload.to,
      from: callPayload.from,
      provider: "telnyx",
      message: queued.status === "active" || queued.status === "completed"
        ? `${callLabel} wurde gestartet.`
        : queued.status === "failed"
          ? `${callLabel} konnte nicht gestartet werden.`
          : queued.status === "starting"
            ? `${callLabel} wird gerade aufgebaut.`
            : `${callLabel} wartet auf einen freien Platz (Position ${queued.position}).`,
      ...(queued.error ? { error: queued.error } : {}),
    }, { status: queued.status === "failed" ? 502 : 200 });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Testanruf konnte nicht gestartet werden.";
    const status =
      message.startsWith("RUNTIME_NOT_READY:")
        ? 503
        : error instanceof TelnyxApiError
          ? error.status
          : 500;

    return NextResponse.json(
      {
        error: message.replace(/^RUNTIME_NOT_READY:\s*/, ""),
      },
      { status },
    );
  }
}
