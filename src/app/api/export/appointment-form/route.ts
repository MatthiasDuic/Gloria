import { NextResponse } from "next/server";
import { getSessionUserFromRequest } from "@/lib/request-auth";
import { APPOINTMENT_PDF_DISABLED_MESSAGE, appointmentLocationForMode, buildAppointmentFormInputFromReport, buildAppointmentFormPdf, getAppointmentFormFilename } from "@/lib/appointment-form";
import { shouldGenerateAppointmentPdf } from "@/lib/types";
import { getConversationEventsForCallSid, getDashboardData, getTelephonyTopicPolicies } from "@/lib/storage";
import { listCallTranscriptEventsFromPostgres, listUsers } from "@/lib/report-db";

export async function GET(request: Request) {
  const sessionUser = getSessionUserFromRequest(request);
  if (!sessionUser) {
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  }

  const callSid = new URL(request.url).searchParams.get("callSid")?.trim();
  if (!callSid) {
    return NextResponse.json({ error: "Call-SID fehlt." }, { status: 400 });
  }

  const data = await getDashboardData({ userId: sessionUser.id, role: sessionUser.role });
  const report = data.reports.find((entry) => entry.callSid === callSid);
  if (!report) {
    return NextResponse.json({ error: "Report nicht gefunden." }, { status: 404 });
  }
  if (!shouldGenerateAppointmentPdf(report.topic)) {
    return NextResponse.json({ error: APPOINTMENT_PDF_DISABLED_MESSAGE }, { status: 400 });
  }

  try {
    const storedTranscriptEvents = await listCallTranscriptEventsFromPostgres(callSid);
    const conversationEvents = storedTranscriptEvents.length > 0
      ? []
      : await getConversationEventsForCallSid(callSid, {
          userId: sessionUser.role === "master" ? undefined : sessionUser.id,
        });
    const transcriptEvents = storedTranscriptEvents.length > 0
      ? storedTranscriptEvents
      : conversationEvents
          .filter((event) => event.text?.trim() && /utterance|realtime\.(?:user|gloria)_said/i.test(event.eventType || ""))
          .map((event) => ({
            speaker: /gloria|assistant/i.test(event.eventType || "") ? "Gloria" as const : "Interessent" as const,
            text: event.text?.trim() || "",
          }));
    const lead = report.leadId ? data.leads.find((entry) => entry.id === report.leadId) : undefined;
    const owner = report.userId === sessionUser.id
      ? sessionUser
      : (await listUsers()).find((entry) => entry.id === report.userId);
    const location = appointmentLocationForMode(report.appointmentMode, lead);
    const policies = report.userId && report.userId !== sessionUser.id
      ? (await getTelephonyTopicPolicies(report.userId)).topicPolicies
      : data.topicPolicies;
    const policy = policies.find((entry) => entry.topic.trim().toLocaleLowerCase("de") === report.topic.trim().toLocaleLowerCase("de"));
    const input = buildAppointmentFormInputFromReport({
      ...report,
      calledPhone: report.calledPhone || lead?.directDial || lead?.phone,
      location,
      advisor: owner?.realName || owner?.username,
      preparationQuestions: policy?.preparationQuestions || policy?.pkvHealthQuestions || policy?.requiredQuestions || policy?.requiredData,
      transcriptEvents,
    });
    const pdf = await buildAppointmentFormPdf(input);
    return new NextResponse(new Uint8Array(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${getAppointmentFormFilename(input)}"`,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "PDF-Erstellung fehlgeschlagen.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const sessionUser = getSessionUserFromRequest(request);

  if (!sessionUser) {
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  }

  try {
    const payload = (await request.json()) as Record<string, unknown>;
    if (!shouldGenerateAppointmentPdf(typeof payload.topic === "string" ? payload.topic : undefined)) {
      return NextResponse.json({ error: APPOINTMENT_PDF_DISABLED_MESSAGE }, { status: 400 });
    }
    const topic = typeof payload.topic === "string" ? payload.topic : "";
    const policies = (await getTelephonyTopicPolicies(sessionUser.id)).topicPolicies;
    const policy = policies.find((entry) => entry.topic.trim().toLocaleLowerCase("de") === topic.trim().toLocaleLowerCase("de"));
    const preparationAnswers = buildAppointmentFormInputFromReport({
      company: "", topic, summary: "", conversationDate: new Date().toISOString(),
      preparationQuestions: policy?.preparationQuestions || policy?.pkvHealthQuestions || policy?.requiredQuestions || policy?.requiredData,
    }).preparationAnswers;
    const pdf = await buildAppointmentFormPdf({
      title: typeof payload.title === "string" ? payload.title : "Kundenterminbogen",
      topic: typeof payload.topic === "string" ? payload.topic : undefined,
      createdAt: typeof payload.createdAt === "string" ? payload.createdAt : new Date().toISOString(),
      appointmentDate: typeof payload.appointmentDate === "string" ? payload.appointmentDate : undefined,
      appointmentMode: typeof payload.appointmentMode === "string" ? payload.appointmentMode : undefined,
      location: typeof payload.location === "string" ? payload.location : undefined,
      advisor: typeof payload.advisor === "string" ? payload.advisor : undefined,
      contactName: typeof payload.contactName === "string" ? payload.contactName : undefined,
      birthDate: typeof payload.birthDate === "string" ? payload.birthDate : undefined,
      phone: typeof payload.phone === "string" ? payload.phone : undefined,
      email: typeof payload.email === "string" ? payload.email : undefined,
      company: typeof payload.company === "string" ? payload.company : undefined,
      insuranceStatus: typeof payload.insuranceStatus === "string" ? payload.insuranceStatus : undefined,
      healthInsurance: typeof payload.healthInsurance === "string" ? payload.healthInsurance : undefined,
      monthlyContribution: typeof payload.monthlyContribution === "string" ? payload.monthlyContribution : undefined,
      height: typeof payload.height === "string" ? payload.height : undefined,
      weight: typeof payload.weight === "string" ? payload.weight : undefined,
      ongoingTreatment: typeof payload.ongoingTreatment === "string" ? payload.ongoingTreatment : undefined,
      diagnoses: typeof payload.diagnoses === "string" ? payload.diagnoses : undefined,
      preparationAnswers,
      notes: typeof payload.notes === "string" ? payload.notes : undefined,
    });

    const filename = getAppointmentFormFilename({
      topic: typeof payload.topic === "string" ? payload.topic : undefined,
      title: typeof payload.title === "string" ? payload.title : "Kundenterminbogen",
    });

    return new NextResponse(new Uint8Array(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "PDF-Erstellung fehlgeschlagen.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
