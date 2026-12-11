import assert from "node:assert/strict";
import test from "node:test";
import { inflateSync } from "node:zlib";
import { APPOINTMENT_FORM_MODES, appointmentLocationForMode, buildAppointmentFormInputFromReport, buildAppointmentFormPdf, getAppointmentFormFilename, shouldIncludeHealthSection } from "./appointment-form";
import { shouldGenerateAppointmentPdf } from "./types";

test("appointment PDFs require a topic and support custom topics", async () => {
  assert.equal(shouldGenerateAppointmentPdf("private Krankenversicherung"), true);
  assert.equal(shouldGenerateAppointmentPdf(" PRIVATE Krankenversicherung "), true);
  for (const topic of [undefined, "", "  "]) {
    assert.equal(shouldGenerateAppointmentPdf(topic), false, topic);
    await assert.rejects(buildAppointmentFormPdf({ topic }), /Thema erforderlich/i);
  }
  for (const topic of ["betriebliche Krankenversicherung", "Meine PKV-Kampagne", "Beratung"]) {
    assert.equal(shouldGenerateAppointmentPdf(topic), true);
    assert.equal((await buildAppointmentFormPdf({ topic })).subarray(0, 5).toString(), "%PDF-");
  }
});

test("manual PDF exports reject missing topics before generating a document", async () => {
  const { POST } = await import("../app/api/export/appointment-form/route");
  const { createSessionToken, SESSION_COOKIE_NAME } = await import("./session");
  const cookie = `${SESSION_COOKIE_NAME}=${createSessionToken({ id: "pdf-owner", username: "fixture", role: "user", realName: "", companyName: "", gesellschaft: "" })}`;
  for (const topic of ["", undefined]) {
    const response = await POST(new Request("http://localhost/api/export/appointment-form", {
      method: "POST", headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ topic }),
    }));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Thema erforderlich/i);
  }
});

test("getAppointmentFormFilename uses the KTB contact naming convention", () => {
  assert.equal(getAppointmentFormFilename({ contactName: "Herr Neumann" }), "KTB_Herr_Neumann.pdf");
  assert.equal(getAppointmentFormFilename({ contactName: "Jörg Müller" }), "KTB_Jorg_Muller.pdf");
  assert.equal(getAppointmentFormFilename({}), "KTB_ANSPRECHPARTNER.pdf");
});

test("buildAppointmentFormInputFromReport extracts appointment preparation data", () => {
  const input = buildAppointmentFormInputFromReport({
    company: "Musterbau GmbH",
    contactName: "Herr Neumann",
    directDial: "+49 170 1234567",
    location: "Musterstraße 12, 45525 Musterstadt",
    advisor: "Matthias Duic",
    topic: "private Krankenversicherung",
    conversationDate: "2026-09-03T07:55:59.830Z",
    appointmentAt: "2026-09-10T16:30:00.000Z",
    summary: `Zusammenfassung:\nNur diese Zusammenfassung soll in die Notizen.\n\n--- GESPRAECHSPROTOKOLL (inkl. Reaktionszeit pro Gloria-Antwort) ---\n- [09:51:09] Gloria: Nennen Sie mir kurz Ihren aktuellen Beitrag.\n- [09:51:18] Interessent: Circa 690 Euro.\n- [09:54:20] Gloria: Ihr Geburtsdatum?\n- [09:54:26] Interessent: 2. Mai 87.\n- [09:54:27] Gloria: Ihre Körpergröße?\n- [09:54:34] Interessent: Ein Meter achtundachtzig.\n- [09:54:35] Gloria: Ihr aktuelles Gewicht?\n- [09:54:41] Interessent: 96 Kilogramm.\n- [09:54:41] Gloria: Bei welchem Krankenversicherer sind Sie aktuell versichert?\n- [09:54:48] Interessent: Allianz.\n- [09:54:56] Gloria: Nehmen Sie regelmäßig Medikamente ein?\n- [09:55:03] Interessent: Nein.\n- [09:55:26] Gloria: Bestehen bekannte Allergien?\n- [09:55:30] Interessent: Nein.\n- [09:55:42] Interessent: muster@muster.de`,
  });

  assert.equal(input.appointmentDate, "2026-09-10T16:30:00.000Z");
  assert.equal(input.location, "Musterstraße 12, 45525 Musterstadt");
  assert.equal(input.advisor, "Matthias Duic");
  assert.equal(input.phone, "+49 170 1234567");
  assert.equal(input.email, "muster@muster.de");
  assert.equal(input.birthDate, "2. Mai 87.");
  assert.equal(input.healthInsurance, "Allianz.");
  assert.equal(input.monthlyContribution, "Circa 690 Euro.");
  assert.equal(input.height, "Ein Meter achtundachtzig.");
  assert.equal(input.weight, "96 Kilogramm.");
  assert.equal(input.ongoingTreatment, undefined);
  assert.equal(input.diagnoses, undefined);
  assert.equal(input.notes, "Nur diese Zusammenfassung soll in die Notizen.");
});

test("buildAppointmentFormInputFromReport extracts answers from separate transcript events", () => {
  const input = buildAppointmentFormInputFromReport({
    company: "Musterbau GmbH",
    contactName: "Herr Neumann",
    topic: "private Krankenversicherung",
    conversationDate: "2026-09-03T11:03:23.414Z",
    appointmentAt: "2026-09-14T11:30:00.000Z",
    appointmentMode: "Beim Kunden vor Ort",
    calledPhone: "+49 234 567890",
    summary: "Durchführung: Microsoft Teams.\n\nZusammenfassung ohne eingebettetes Protokoll.",
    transcriptEvents: [
      { speaker: "Gloria", text: "Sind Sie aktuell privat oder gesetzlich krankenversichert?" },
      { speaker: "Interessent", text: "Ich bin privat versichert." },
      { speaker: "Gloria", text: "Wie hoch ist Ihr derzeitiger Monatsbeitrag in der Krankenversicherung?" },
      { speaker: "Interessent", text: "980 Euro." },
      { speaker: "Gloria", text: "Wie groß sind Sie?" },
      { speaker: "Interessent", text: "Ein Meter achtundachtzig." },
      { speaker: "Gloria", text: "Wie viel wiegen Sie derzeit?" },
      { speaker: "Interessent", text: "98 Kilogramm." },
      { speaker: "Gloria", text: "Ihr Geburtsdatum?" },
      { speaker: "Interessent", text: "2. Mai 1987." },
      { speaker: "Gloria", text: "Bei welchem Krankenversicherer sind Sie aktuell versichert?" },
      { speaker: "Interessent", text: "Continentale BKK." },
      { speaker: "Gloria", text: "Gibt es aktuell laufende Behandlungen?" },
      { speaker: "Interessent", text: "Nein." },
      { speaker: "Gloria", text: "Gibt es bestehende Diagnosen, die wir berücksichtigen sollten?" },
      { speaker: "Interessent", text: "Keine." },
      { speaker: "Interessent", text: "muster@muster.de" },
    ],
  });

  assert.equal(input.appointmentMode, "Beim Kunden vor Ort");
  assert.equal(input.phone, "+49 234 567890");
  assert.equal(input.insuranceStatus, "Ich bin privat versichert.");
  assert.equal(input.birthDate, "2. Mai 1987.");
  assert.equal(input.monthlyContribution, "980 Euro.");
  assert.equal(input.height, "Ein Meter achtundachtzig.");
  assert.equal(input.weight, "98 Kilogramm.");
  assert.equal(input.ongoingTreatment, "Nein.");
  assert.equal(input.diagnoses, "Keine.");
  assert.equal(input.healthInsurance, "Continentale BKK.");
  assert.equal(input.email, "muster@muster.de");
});

test("appointment form offers only customer location and Microsoft Teams", () => {
  assert.deepEqual(APPOINTMENT_FORM_MODES, ["Beim Kunden vor Ort", "Microsoft Teams"]);
  assert.equal(APPOINTMENT_FORM_MODES.includes("In unserem Büro" as never), false);
});

test("retains the reported 630 Euro contribution from discovery in both transcript sources", async () => {
  const turns = [
    { speaker: "Gloria" as const, text: "Welchen monatlichen Beitrag zahlen Sie aktuell ungefähr für Ihre Gesundheitsversorgung?" },
    { speaker: "Interessent" as const, text: "." },
    { speaker: "Interessent" as const, text: "630 Euro." },
    { speaker: "Gloria" as const, text: "In zehn Jahren wären das rund 935 Euro monatlich." },
    { speaker: "Interessent" as const, text: "Das klingt erschreckend." },
    { speaker: "Gloria" as const, text: "Sind Sie aktuell privat oder gesetzlich krankenversichert?" },
    { speaker: "Interessent" as const, text: "Gesetzlich." },
    { speaker: "Gloria" as const, text: "Wie hoch ist Ihr aktueller Monatsbeitrag?" },
    { speaker: "Interessent" as const, text: "Das habe ich doch schon gesagt." },
  ];
  for (const useSeparateEvents of [true, false]) {
    const input = buildAppointmentFormInputFromReport({
      company: "Musterbau", topic: "private Krankenversicherung", conversationDate: "2026-11-02T10:05:12Z",
      summary: useSeparateEvents ? "Zusammenfassung." : `Zusammenfassung.\n\n--- GESPRAECHSPROTOKOLL ---\n${turns.map((turn) => `- [11:05:12] ${turn.speaker}: ${turn.text}`).join("\n")}`,
      transcriptEvents: useSeparateEvents ? turns : undefined,
    });
    assert.equal(input.monthlyContribution, "630 Euro.");
    const pdf = await buildAppointmentFormPdf(input);
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  }
});

test("never substitutes a projection, initial contribution or unrelated answer for the current contribution", () => {
  const input = buildAppointmentFormInputFromReport({
    company: "Musterbau", topic: "private Krankenversicherung", conversationDate: "2026-11-02",
    summary: "Zusammenfassung.",
    transcriptEvents: [
      { speaker: "Gloria", text: "Mit welchem Beitrag haben Sie angefangen?" },
      { speaker: "Interessent", text: "300 Euro." },
      { speaker: "Gloria", text: "Welchen monatlichen Beitrag zahlen Sie aktuell?" },
      { speaker: "Interessent", text: "Das möchte ich nicht sagen." },
      { speaker: "Gloria", text: "Als Beispiel wären aus 630 Euro in zehn Jahren 935 Euro geworden." },
      { speaker: "Interessent", text: "Das klingt hoch." },
      { speaker: "Gloria", text: "Welches Geburtsdatum haben Sie?" },
      { speaker: "Interessent", text: "2. Mai 1987." },
    ],
  });
  assert.equal(input.monthlyContribution, undefined);
});

test("buildAppointmentFormPdf creates a valid PDF document", async () => {
  const pdf = await buildAppointmentFormPdf({
    title: "Kundenterminbogen",
    topic: "private Krankenversicherung",
    createdAt: "2026-09-03T10:42:00.000Z",
    appointmentDate: "2026-09-10T15:30:00.000Z",
    appointmentMode: "Beim Kunden vor Ort",
    location: "Musterstraße 12, 45525 Musterstadt",
    advisor: "Herr Matthias Duic",
    contactName: "Max Mustermann",
    birthDate: "1982-05-15",
    phone: "+49 170 1234567",
    email: "max.mustermann@beispiel.de",
    company: "Muster GmbH",
    insuranceStatus: "Privat versichert",
    healthInsurance: "Beispiel Versicherung",
    monthlyContribution: "980 EUR",
    diagnoses: "Keine Angaben",
    notes: "Gesundheitsangaben werden beim Termin bei Bedarf ergänzt.",
  });

  assert.ok(Buffer.isBuffer(pdf));
  assert.ok(pdf.length > 1000);
  assert.equal(pdf.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.match(pdf.toString("latin1"), /appointment_location/);
  assert.equal(shouldIncludeHealthSection("private Krankenversicherung"), true);
});

test("buildAppointmentFormPdf keeps long notes across clean page breaks", async () => {
  const pdf = await buildAppointmentFormPdf({
    topic: "private Krankenversicherung",
    notes: "Ausführliche Gesprächszusammenfassung. ".repeat(180),
  });

  const pageCount = pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length || 0;
  assert.ok(pageCount >= 2);
});

test("commercial and retirement topics have no health section", () => {
  assert.equal(shouldIncludeHealthSection("betriebliche Altersvorsorge"), false);
  assert.equal(shouldIncludeHealthSection("gewerbliche Versicherungen"), false);
});

test("appointment forms preserve international domains and omit addresses declined later", () => {
  const report = {
    company: "Beispiel", topic: "Beratung", conversationDate: "2026-10-01", summary: "Termin.",
    transcriptEvents: [
      { speaker: "Gloria" as const, text: "Wie lautet Ihre E-Mail-Adresse?" },
      { speaker: "Interessent" as const, text: "info@beispiel-sprockhövel.de" },
    ],
  };
  assert.equal(buildAppointmentFormInputFromReport(report).email, "info@beispiel-sprockhövel.de");
  report.transcriptEvents.push(
    { speaker: "Gloria", text: "Die E-Mail-Adresse ist freiwillig. Möchten Sie sie überspringen?" },
    { speaker: "Interessent", text: "Dann gerne überspringen." },
  );
  assert.equal(buildAppointmentFormInputFromReport(report).email, undefined);
});

test("topic preparation uses configured questions and only adjacent documented answers", async () => {
  const input = buildAppointmentFormInputFromReport({
    company: "Beispiel", topic: "Energie", conversationDate: "2026-10-01", summary: "Zusammenfassung.",
    preparationQuestions: "1. Wann endet Ihr Vertrag?\n- Wie hoch ist Ihr Verbrauch?\n- Haben Sie eine E-Mail-Adresse?",
    transcriptEvents: [
      { speaker: "Gloria", text: "Wann endet Ihr Vertrag?" },
      { speaker: "Interessent", text: "Moment." },
      { speaker: "Gloria", text: "Wann endet Ihr Vertrag? Bitte nennen Sie ein Datum." },
      { speaker: "Interessent", text: "Ende 2027." },
      { speaker: "Gloria", text: "Wie hoch ist Ihr Verbrauch?" },
      { speaker: "Gloria", text: "Dann klären wir das im Termin." },
      { speaker: "Interessent", text: "Vielen Dank." },
    ],
  });
  assert.deepEqual(input.preparationAnswers, [
    { question: "Wann endet Ihr Vertrag?", answer: "Ende 2027." },
    { question: "Wie hoch ist Ihr Verbrauch?", answer: undefined },
  ]);
  const pdf = await buildAppointmentFormPdf(input);
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  const raw = pdf.toString("latin1");
  const streams = [...raw.matchAll(/\/Filter \/FlateDecode[\s\S]*?stream\r?\n/g)];
  const text = streams.map((match) => {
    const start = match.index + match[0].length;
    const end = raw.indexOf("endstream", start);
    const content = inflateSync(pdf.subarray(start, end)).toString("latin1");
    return [...content.matchAll(/<([0-9a-f]+)>/gi)]
      .map((part) => Buffer.from(part[1], "hex").toString("latin1"))
      .join("");
  }).join(" ");
  assert.match(text, /Wann endet Ihr Vertrag\?/);
  assert.match(text, /Ende 2027/);
  assert.match(text, /Wie hoch ist Ihr Verbrauch\?/);
  assert.match(text, /Nicht dokumentiert/);
  assert.doesNotMatch(text, /Aktueller Versicherungsstatus/);
});

test("shouldIncludeHealthSection recognizes common PKV topic variants", () => {
  assert.equal(shouldIncludeHealthSection("PKV"), true);
  assert.equal(shouldIncludeHealthSection("Privatversicherung"), true);
  assert.equal(shouldIncludeHealthSection("private Krankenversicherung / Zusatzversicherung"), true);
  assert.equal(shouldIncludeHealthSection("gesetzliche Krankenversicherung"), true);
});

test("in-person appointments use the full customer address from the campaign list", () => {
  const lead = { location: "Sprockhövel", addressStreet: "Hauptstraße 1", addressPostalCode: "45549", addressCity: "Sprockhövel" };
  assert.equal(appointmentLocationForMode("Beim Kunden vor Ort", lead), "Hauptstraße 1, 45549 Sprockhövel");
  assert.equal(appointmentLocationForMode("Beim Kunden vor Ort", { address: "Musterweg 5, 12345 Musterstadt", location: "Musterstadt" }), "Musterweg 5, 12345 Musterstadt");
  assert.equal(appointmentLocationForMode("Beim Kunden vor Ort", { location: "Musterstadt" }), "Musterstadt");
  assert.equal(appointmentLocationForMode("Microsoft Teams", lead), undefined);
  assert.equal(appointmentLocationForMode(undefined, lead), undefined);
});