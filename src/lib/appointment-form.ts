import PDFDocument from "pdfkit";
import { parseReportTranscriptFallback } from "./transcript-utils";
import { shouldGenerateAppointmentPdf } from "./types";
import { extractAppointmentEmail, inferAttendeeEmailFromTranscript } from "./appointment-confirmation";

export const APPOINTMENT_PDF_DISABLED_MESSAGE = "Für den Terminbogen ist ein Thema erforderlich.";

export interface AppointmentFormInput {
  title?: string;
  topic?: string;
  createdAt?: string;
  appointmentDate?: string;
  appointmentMode?: string;
  location?: string;
  advisor?: string;
  contactName?: string;
  birthDate?: string;
  phone?: string;
  email?: string;
  company?: string;
  insuranceStatus?: string;
  healthInsurance?: string;
  monthlyContribution?: string;
  height?: string;
  weight?: string;
  ongoingTreatment?: string;
  diagnoses?: string;
  preparationAnswers?: Array<{ question: string; answer?: string }>;
  notes?: string;
}

export const APPOINTMENT_FORM_MODES = ["Beim Kunden vor Ort", "Microsoft Teams"] as const;

export interface AppointmentAddressSource {
  address?: string;
  addressStreet?: string;
  addressPostalCode?: string;
  addressCity?: string;
  location?: string;
}

export function isInPersonAppointmentMode(mode?: string): boolean {
  return /vor\s+ort|persönlich|persoenlich/i.test(mode || "");
}

export function customerAppointmentAddress(lead?: AppointmentAddressSource): string | undefined {
  if (!lead) return undefined;
  const cityLine = [lead.addressPostalCode, lead.addressCity].map((part) => part?.trim()).filter(Boolean).join(" ");
  const structured = [lead.addressStreet?.trim(), cityLine].filter(Boolean).join(", ");
  if (lead.addressStreet?.trim()) return structured;
  return lead.address?.trim() || structured || lead.location?.trim() || undefined;
}

export function appointmentLocationForMode(mode: string | undefined, lead?: AppointmentAddressSource): string | undefined {
  return isInPersonAppointmentMode(mode) ? customerAppointmentAddress(lead) : undefined;
}

export interface AppointmentReportSource {
  company: string;
  contactName?: string;
  directDial?: string;
  calledPhone?: string;
  location?: string;
  advisor?: string;
  topic: string;
  summary: string;
  conversationDate: string;
  appointmentAt?: string;
  appointmentMode?: string;
  preparationQuestions?: string;
  transcriptEvents?: Array<{
    speaker: "Gloria" | "Interessent";
    text: string;
  }>;
}

function getReportSummary(summary: string) {
  const withoutTranscript = summary.split(/\n---\s*(?:GESPRAECHSPROTOKOLL|GESPRÄCHSPROTOKOLL|GESPRÄCHSVERLAUF)[^\n]*---/i, 1)[0].trim();
  return withoutTranscript.match(/(?:^|\n)Zusammenfassung:\s*\n([\s\S]*)$/i)?.[1]?.trim() || withoutTranscript;
}

function getConversationTurns(report: AppointmentReportSource) {
  if (report.transcriptEvents?.length) {
    return report.transcriptEvents.map((event) => ({ speaker: event.speaker, text: event.text.trim() }));
  }
  return parseReportTranscriptFallback(report.summary);
}

export function buildAppointmentFormInputFromReport(report: AppointmentReportSource): AppointmentFormInput {
  const turns = getConversationTurns(report);
  const answerAfter = (question: RegExp, answerPattern?: RegExp) => {
    for (let questionIndex = turns.length - 1; questionIndex >= 0; questionIndex -= 1) {
      const turn = turns[questionIndex];
      if (turn.speaker !== "Gloria" || !question.test(turn.text)) continue;
      const answer = turns
        .slice(questionIndex + 1)
        .find((candidate) => candidate.speaker === "Interessent" && !/^\.*$/.test(candidate.text))
        ?.text;
      if (answer && (!answerPattern || answerPattern.test(answer))) return answer;
    }
    return undefined;
  };
  const normalizeQuestion = (text: string) => text.toLocaleLowerCase("de")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const preparationAnswers = (report.preparationQuestions || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "").trim())
    .filter((line) => line.length > 3 && !/\b(?:e-?mail|terminbestätigung)\b/i.test(line))
    .slice(0, 20)
    .map((question) => {
      const normalizedQuestion = normalizeQuestion(question);
      let answer: string | undefined;
      for (let questionIndex = 0; normalizedQuestion && questionIndex < turns.length; questionIndex += 1) {
        const questionTurn = turns[questionIndex];
        if (questionTurn.speaker !== "Gloria" || !normalizeQuestion(questionTurn.text).includes(normalizedQuestion)) continue;
        const answerTurns: string[] = [];
        for (const turn of turns.slice(questionIndex + 1)) {
          if (turn.speaker === "Gloria") break;
          if (turn.text && !/^\.*$/.test(turn.text)) answerTurns.push(turn.text);
        }
        if (answerTurns.length) answer = answerTurns.join(" ");
      }
      return { question, answer };
    });
  const email = turns.length ? inferAttendeeEmailFromTranscript(turns) : extractAppointmentEmail(report.summary);
  const ongoingTreatment = answerAfter(/laufende behandlungen?/i);
  const diagnosis = answerAfter(/bestehende diagnosen|bekannte diagnosen|diagnosen/i);
  let monthlyContribution: string | undefined;
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index];
    if (turn.speaker !== "Gloria"
      || !/aktuellen?\s+(?:monatlichen\s+)?beitrag|monatsbeitrag|welchen\s+(?:monatlichen\s+)?beitrag|wie\s+viel\s+zahlen.*(?:aktuell|derzeit|heute)|beitrag\s+zahlen\s+sie\s+heute/i.test(turn.text)) continue;
    for (const answer of turns.slice(index + 1)) {
      if (answer.speaker === "Gloria") break;
      if (/(?:\d[\d.,]*|[a-zäöüß]*(?:hundert|tausend)[a-zäöüß-]*(?:\s+[a-zäöüß-]+)*)\s*(?:euro|€)|^\s*\d{2,5}[.!]?\s*$/i.test(answer.text)) {
        monthlyContribution = answer.text;
      }
    }
  }

  return {
    title: "Kundenterminbogen",
    topic: report.topic,
    createdAt: report.conversationDate,
    appointmentDate: report.appointmentAt,
    appointmentMode: report.appointmentMode
      || report.summary.match(/Durchführung:\s*([^\n.]+)/i)?.[1]?.trim(),
    location: report.location,
    advisor: report.advisor,
    contactName: report.contactName,
    phone: report.calledPhone || report.directDial,
    email,
    company: report.company,
    birthDate: answerAfter(/geburtsdatum/i),
    insuranceStatus: answerAfter(/privat\s+oder\s+gesetzlich|versicherungsstatus/i),
    healthInsurance: answerAfter(/krankenversicherer|krankenkasse/i),
    monthlyContribution,
    height: answerAfter(/wie gro[ßs] sind sie|körpergröße|groesse/i),
    weight: answerAfter(/wie viel wiegen sie|aktuelles gewicht|gewicht/i),
    ongoingTreatment,
    diagnoses: diagnosis,
    preparationAnswers,
    notes: getReportSummary(report.summary),
  };
}

function normalizeTopic(value?: string) {
  return (value || "").trim().toLowerCase();
}

export function shouldIncludeHealthSection(topic?: string) {
  const normalized = normalizeTopic(topic);
  if (!normalized) return false;

  return /(krankenversicherung|gesundheitsversicherung|krankenkasse|privatversicherung|pkv|gkv)/.test(normalized);
}

export function getAppointmentFormFilename(input: AppointmentFormInput) {
  const contactName = (input.contactName || "ANSPRECHPARTNER")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);

  return `KTB_${contactName || "ANSPRECHPARTNER"}.pdf`;
}

function formatValue(value?: string) {
  return value && value.trim() ? value.trim() : "nicht angegeben";
}

function formatGermanDate(value?: string) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatAppointmentDate(value?: string) {
  if (!value) return "nicht angegeben";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("de-DE", {
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date).replace(",", ",");
}

export async function buildAppointmentFormPdf(input: AppointmentFormInput): Promise<Buffer> {
  if (!shouldGenerateAppointmentPdf(input.topic)) {
    throw new Error(APPOINTMENT_PDF_DISABLED_MESSAGE);
  }
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 50, bottom: 50, left: 50, right: 50 },
      bufferPages: true,
      info: {
        Title: input.title || "Kundenterminbogen",
        Author: "Gloria KI-Assistent",
        Subject: "Kundenterminbogen",
      },
    });

    const chunks: Buffer[] = [];

    doc.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", (error) => reject(error));
    doc.initForm();

    const ink = "#172338";
    const muted = "#5d6d7f";
    const line = "#cfd8e3";
    const blue = "#1d4f91";
    const blueSoft = "#eaf2fb";
    const left = 48;
    const contentWidth = 499;
    const columnGap = 20;
    const columnWidth = (contentWidth - columnGap) / 2;
    const now = input.createdAt ? new Date(input.createdAt) : new Date();
    const createdAt = formatGermanDate(now.toISOString());

    const label = (text: string, x: number, y: number) => {
      doc.fillColor(muted).font("Helvetica-Bold").fontSize(7.5).text(text.toUpperCase(), x, y, {
        width: columnWidth,
        characterSpacing: 0.4,
      });
    };
    const field = (fieldLabel: string, value: string, x: number, y: number, width = columnWidth, height = 44) => {
      label(fieldLabel, x, y + 7);
      doc.fillColor(ink).font("Helvetica-Bold").fontSize(10.5).text(value, x, y + 18, { width, height: height - 21 });
      doc.strokeColor(line).lineWidth(0.7).moveTo(x, y + height).lineTo(x + width, y + height).stroke();
    };
    const section = (title: string, y: number) => {
      doc.fillColor(blue).font("Helvetica-Bold").fontSize(9).text(title.toUpperCase(), left, y, {
        characterSpacing: 0.7,
      });
      doc.strokeColor(line).lineWidth(0.7).moveTo(left, y + 16).lineTo(left + contentWidth, y + 16).stroke();
      return y + 18;
    };

    doc.fillColor(blue).font("Helvetica-Bold").fontSize(10).text("AGENTUR DUIC", left, 50, { characterSpacing: 1.1 });
    doc.fillColor(ink).font("Times-Roman").fontSize(25).text(input.title || "Kundenterminbogen", left, 66);
    doc.fillColor("#bd8a25").font("Helvetica-Bold").fontSize(8).text("INTERNE ARBEITSUNTERLAGE", 394, 51, { width: 153, align: "right" });
    doc.fillColor(muted).font("Helvetica").fontSize(8.5).text(`Erstellt durch Gloria\n${createdAt}`, 394, 64, { width: 153, align: "right", lineGap: 2 });
    doc.strokeColor(blue).lineWidth(2.2).moveTo(left, 105).lineTo(left + contentWidth, 105).stroke();

    const bannerY = 126;
    const bannerHeight = 54;
    doc.fillColor(blueSoft).rect(left, bannerY, columnWidth, bannerHeight).fill();
    doc.fillColor(blueSoft).rect(left + columnWidth + 1, bannerY, columnWidth, bannerHeight).fill();
    doc.strokeColor(line).lineWidth(0.7).rect(left, bannerY, contentWidth, bannerHeight).stroke();
    label("Termin", left + 12, bannerY + 9);
    doc.fillColor(ink).font("Helvetica-Bold").fontSize(11.5).text(formatAppointmentDate(input.appointmentDate), left + 12, bannerY + 23, { width: columnWidth - 20 });
    label("Durchführung", left + columnWidth + 13, bannerY + 9);
    doc.fillColor(ink).font("Helvetica-Bold").fontSize(11.5).text(formatValue(input.appointmentMode), left + columnWidth + 13, bannerY + 23, { width: columnWidth - 20 });

    let y = section("Termindetails", 204);
    label("Ort des Termins", left, y + 7);
    doc.formText("appointment_location", left, y + 18, columnWidth, 24, {
      value: input.location?.trim() || "",
      fontSize: 10.5,
      borderWidth: 0,
    });
    doc.strokeColor(line).lineWidth(0.7).moveTo(left, y + 44).lineTo(left + columnWidth, y + 44).stroke();
    field("Berater", formatValue(input.advisor), left + columnWidth + columnGap, y);
    y += 54;
    label("Terminart", left, y + 7);
    const appointmentModes = APPOINTMENT_FORM_MODES;
    let choiceX = left;
    for (const mode of appointmentModes) {
      const selected = mode === input.appointmentMode;
      const choiceWidth = mode === "Beim Kunden vor Ort" ? 150 : 130;
      doc.fillColor(selected ? blueSoft : "#ffffff").rect(choiceX, y + 20, choiceWidth, 20).fill();
      doc.strokeColor(selected ? blue : line).lineWidth(0.7).rect(choiceX, y + 20, choiceWidth, 20).stroke();
      doc.fillColor(selected ? blue : ink).font(selected ? "Helvetica-Bold" : "Helvetica").fontSize(8.5).text(mode, choiceX + 6, y + 26, { width: choiceWidth - 12, align: "center" });
      choiceX += choiceWidth + 7;
    }
    doc.strokeColor(line).lineWidth(0.7).moveTo(left, y + 49).lineTo(left + contentWidth, y + 49).stroke();

    y = section("Ansprechpartner", y + 74);
    field("Name", formatValue(input.contactName), left, y);
    field("Geburtsdatum", input.birthDate ? formatGermanDate(input.birthDate) : "nicht angegeben", left + columnWidth + columnGap, y);
    y += 44;
    field("Telefonnummer", formatValue(input.phone), left, y);
    field("E-Mail-Adresse", formatValue(input.email), left + columnWidth + columnGap, y);
    y += 44;
    field("Firma / Unternehmen", formatValue(input.company), left, y, contentWidth);

    if (normalizeTopic(input.topic) === "private krankenversicherung") {
      y = section("Versicherungsstatus", y + 59);
      field("Aktueller Versicherungsstatus", formatValue(input.insuranceStatus), left, y);
      field("Derzeitiger Krankenversicherer", formatValue(input.healthInsurance), left + columnWidth + columnGap, y);
      y += 44;
      field("Aktueller Beitrag", formatValue(input.monthlyContribution), left, y);
      field("Körpergröße", formatValue(input.height), left + columnWidth + columnGap, y);
      y += 44;
      field("Gewicht", formatValue(input.weight), left, y);

      if (shouldIncludeHealthSection(input.topic)) {
        y = section("Gesundheitsangaben", y + 59);
        const healthFields = [
          ["Laufende Behandlungen", formatValue(input.ongoingTreatment)],
          ["Bestehende Diagnosen", formatValue(input.diagnoses)],
        ];
        healthFields.forEach(([fieldLabel, value], index) => {
          field(fieldLabel, value, left + (index % 2) * (columnWidth + columnGap), y + Math.floor(index / 2) * 44);
        });
        y += 44;
      }
    } else {
      y += 59;
      if (y + 90 > 760) {
        doc.addPage();
        y = 58;
      }
      y = section(`Vorbereitung: ${input.topic}`, y);
      const answers = input.preparationAnswers || [];
      if (!answers.length) {
        doc.fillColor(muted).font("Helvetica").fontSize(9.5).text("Keine Vorbereitungsfragen hinterlegt.", left, y + 8, { width: contentWidth });
        y = doc.y + 12;
      }
      for (const { question, answer } of answers) {
        doc.font("Helvetica-Bold").fontSize(9.5);
        const questionHeight = doc.heightOfString(question, { width: contentWidth });
        doc.font("Helvetica").fontSize(9.5);
        const answerText = answer || "Nicht dokumentiert";
        const answerHeight = doc.heightOfString(answerText, { width: contentWidth });
        if (y + questionHeight + answerHeight + 24 > 760) {
          doc.addPage();
          y = 58;
        }
        doc.fillColor(ink).font("Helvetica-Bold").fontSize(9.5).text(question, left, y + 8, { width: contentWidth });
        doc.fillColor(answer ? ink : muted).font("Helvetica").fontSize(9.5).text(answerText, left, doc.y + 4, { width: contentWidth });
        y = doc.y + 12;
      }
    }

    const notes = formatValue(input.notes);
    doc.font("Helvetica").fontSize(9.5);
    const notesHeight = doc.heightOfString(notes, { width: contentWidth, lineGap: 2 });
    if (y + 44 + notesHeight > 760) {
      doc.addPage();
      y = 58;
    } else {
      y += 18;
    }
    y = section("Notizen für den Termin", y);
    doc.fillColor(ink).font("Helvetica").fontSize(9.5).text(notes, left, y + 8, { width: contentWidth, lineGap: 2 });

    const pageRange = doc.bufferedPageRange();
    for (let pageIndex = pageRange.start; pageIndex < pageRange.start + pageRange.count; pageIndex += 1) {
      doc.switchToPage(pageIndex);
      doc.strokeColor(line).lineWidth(0.7).moveTo(left, 772).lineTo(left + contentWidth, 772).stroke();
      doc.fillColor(muted).font("Helvetica").fontSize(7.5).text("Kundenterminbogen | Agentur Duic | Interne Arbeitsunterlage", left, 779, { width: contentWidth, lineBreak: false });
    }

    doc.end();
  });
}
