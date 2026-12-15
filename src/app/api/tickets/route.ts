import { NextRequest, NextResponse } from "next/server";
import {
  createReportTicket,
  deleteReportTicket,
  listReportTickets,
  REPORT_TICKET_STATUSES,
  updateReportTicket,
  type ReportTicketStatus,
} from "@/lib/report-db";
import { getSessionUserFromRequest } from "@/lib/request-auth";
import { getDashboardData } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function errorResponse(error: unknown) {
  console.error("/api/tickets failed:", error);
  return NextResponse.json(
    { error: error instanceof Error ? error.message : "Ticket-Anfrage fehlgeschlagen." },
    { status: 500 },
  );
}

/** Alle angemeldeten Nutzer dürfen einen eigenen Report melden. */
export async function POST(request: NextRequest) {
  const sessionUser = getSessionUserFromRequest(request);
  if (!sessionUser) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

  const body = (await request.json().catch(() => ({}))) as { reportId?: unknown; note?: unknown };
  const reportId = typeof body.reportId === "string" ? body.reportId.trim() : "";
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 4000) : "";
  if (!reportId) return NextResponse.json({ error: "reportId fehlt." }, { status: 400 });
  if (note.length < 5) {
    return NextResponse.json({ error: "Bitte kurz schildern, was bei diesem Report nicht passt." }, { status: 400 });
  }

  try {
    const data = await getDashboardData({ userId: sessionUser.id, role: "user" });
    const report = data.reports.find((entry) => entry.id === reportId);
    if (!report) return NextResponse.json({ error: "Keine Berechtigung." }, { status: 403 });

    const ticket = await createReportTicket({
      reporterUserId: sessionUser.id,
      reporterName: sessionUser.username,
      reportId,
      callSid: report.callSid,
      note,
      report: report as unknown as Record<string, unknown>,
    });
    return NextResponse.json({ ok: true, ticket: { id: ticket.id } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function GET(request: NextRequest) {
  const sessionUser = getSessionUserFromRequest(request);
  if (!sessionUser) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (sessionUser.role !== "master") return NextResponse.json({ error: "Nur für den Master." }, { status: 403 });
  try {
    return NextResponse.json({ tickets: await listReportTickets() });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(request: NextRequest) {
  const sessionUser = getSessionUserFromRequest(request);
  if (!sessionUser) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (sessionUser.role !== "master") return NextResponse.json({ error: "Nur für den Master." }, { status: 403 });

  const body = (await request.json().catch(() => ({}))) as { id?: unknown; status?: unknown; masterNote?: unknown };
  const id = typeof body.id === "string" ? body.id : "";
  if (!id) return NextResponse.json({ error: "id fehlt." }, { status: 400 });
  const status = REPORT_TICKET_STATUSES.includes(body.status as ReportTicketStatus)
    ? (body.status as ReportTicketStatus)
    : undefined;
  const masterNote = typeof body.masterNote === "string" ? body.masterNote.slice(0, 4000) : undefined;
  try {
    const ticket = await updateReportTicket(id, { status, masterNote });
    if (!ticket) return NextResponse.json({ error: "Ticket nicht gefunden." }, { status: 404 });
    return NextResponse.json({ ok: true, ticket });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: NextRequest) {
  const sessionUser = getSessionUserFromRequest(request);
  if (!sessionUser) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (sessionUser.role !== "master") return NextResponse.json({ error: "Nur für den Master." }, { status: 403 });
  const id = request.nextUrl.searchParams.get("id")?.trim();
  if (!id) return NextResponse.json({ error: "id fehlt." }, { status: 400 });
  try {
    return NextResponse.json({ ok: await deleteReportTicket(id) });
  } catch (error) {
    return errorResponse(error);
  }
}
