import { NextResponse } from "next/server";
import { getDashboardData } from "@/lib/storage";
import { listUsers } from "@/lib/report-db";
import { getSessionUserFromRequest } from "@/lib/request-auth";

export async function GET(request: Request) {
  const sessionUser = getSessionUserFromRequest(request);
  if (!sessionUser) {
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  }
  if (sessionUser.role !== "master") {
    return NextResponse.json({ error: "Keine Berechtigung." }, { status: 403 });
  }

  try {
    const url = new URL(request.url);
    const includeAllUsers = url.searchParams.get("all") === "1";
    const users = await listUsers();
    const availableUserIds = new Set(users.map((user) => user.id));
    const requestedUserIds = url.searchParams.getAll("userId");

    if (!includeAllUsers && requestedUserIds.some((userId) => !availableUserIds.has(userId))) {
      return NextResponse.json({ error: "Ungültige Nutzerauswahl." }, { status: 400 });
    }

    const selectedUserIds = includeAllUsers ? availableUserIds : new Set(requestedUserIds);
    if (selectedUserIds.size === 0) {
      return NextResponse.json({ leads: [], reports: [] }, { headers: { "Cache-Control": "no-store" } });
    }

    const data = await getDashboardData({ role: "master", includeAllUsers: true });
    const leads = data.leads
      .filter((lead) => lead.userId ? selectedUserIds.has(lead.userId) : includeAllUsers)
      .map(({ userId, attempts, status }) => ({ userId, attempts, status }));
    const reports = data.reports
      .filter((report) => report.userId ? selectedUserIds.has(report.userId) : includeAllUsers)
      .map(({ userId, outcome, summary, topic, conversationDate, appointmentAt }) => ({
        userId,
        outcome,
        summary,
        topic,
        conversationDate,
        appointmentAt,
      }));

    return NextResponse.json({ leads, reports }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("/api/analytics/overview GET failed:", error);
    return NextResponse.json({ error: "Übersichtsdaten konnten nicht geladen werden." }, { status: 503 });
  }
}
