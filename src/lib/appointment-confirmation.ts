import { extractAppointmentEmail, isAppointmentEmailDeclined } from "../../worker/src/appointment-email";

export { extractAppointmentEmail };

export function inferAttendeeEmailFromTranscript(events: Array<{ speaker: string; text: string }>): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.speaker !== "Gloria" || !/e-?mail|mailadresse|terminbest[aä]tigung/i.test(event.text)) continue;

    const userParts: string[] = [];
    for (let lookahead = index + 1; lookahead < events.length; lookahead += 1) {
      const candidate = events[lookahead];
      if (candidate.speaker === "Gloria") break;
      if (candidate.speaker === "Interessent" && candidate.text.trim()) userParts.push(candidate.text.trim());
      if (userParts.length >= 4) break;
    }

    if (userParts.length > 0) {
      const answer = userParts.join(" ");
      if (isAppointmentEmailDeclined(answer)) return undefined;
      const email = extractAppointmentEmail(answer);
      if (email) return email;
    }
  }

  for (const event of events) {
    if (event.speaker !== "Interessent" || !event.text.includes("@")) continue;
    const email = extractAppointmentEmail(event.text);
    if (email) return email;
  }
  return undefined;
}
