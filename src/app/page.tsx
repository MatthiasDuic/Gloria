"use client";

import { buildCrmCalendarEntries, buildUnifiedCalendarEntries, getCallWorkspaceData, isCampaignCallReport, isLeadCustomer, type CrmCalendarEntry } from "@/lib/crm-helpers";
import GloriaAppShell, { type GloriaAppView } from "@/components/GloriaAppShell";
import GloriaCalendar from "@/components/GloriaCalendar";

import CRMDashboard from "./page-crm-new";
import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { DashboardData, LearningResponse, TopicPolicyConfig, Topic } from "@/lib/types";
import { isSharedCampaignTopic, shouldGenerateAppointmentPdf, TOPICS } from "@/lib/types";
import topicPolicyDefaults from "../../data/topic-policies.json";

const SAMPLE_CSV = `company,contactName,phone,email,topic,note,nextCallAt
Musterbau GmbH,Herr Neumann,+49 2339 555100,neumann@musterbau.de,betriebliche Krankenversicherung,120 Mitarbeitende; Recruiting Thema,
Sprockhoevel Energieberatung,Frau Peters,+49 2324 555200,peters@se-beratung.de,Energie,Vertragsverlängerung in 90 Tagen,2026-04-15T10:00:00.000Z`;

const EMPTY_DATA: DashboardData = {
  leads: [],
  reports: [],
  topicPolicies: [],
  reportStorageMode: "file",
  topicPoliciesStorageMode: "file",
  metrics: {
    dialAttempts: 0,
    conversations: 0,
    appointments: 0,
    rejections: 0,
    callbacksOpen: 0,
    gatekeeperLoops: 0,
    transferSuccessRate: 0,
  },
};

const EMPTY_LEARNING: LearningResponse = {
  insights: [],
  globalSummary: [],
};

type TopicCategoryDefinition = {
  label: string;
  topics: string[];
};

type TopicGroup = {
  label: string;
  topics: string[];
};

type DashboardOverviewData = {
  leads: Array<Pick<DashboardData["leads"][number], "userId" | "attempts" | "status">>;
  reports: Array<Pick<DashboardData["reports"][number], "userId" | "outcome" | "summary" | "topic" | "conversationDate" | "appointmentAt">>;
};

const TOPIC_CATEGORY_DEFINITIONS: TopicCategoryDefinition[] = [
  {
    label: "Outbound Telefonie - Neukundenakquise",
    topics: [
      "betriebliche Krankenversicherung",
      "betriebliche Altersvorsorge",
      "private Krankenversicherung",
      "gewerbliche Versicherungen",
      "Energie",
    ],
  },
  {
    label: "Outbound Telefonie - Service",
    topics: ["Outbound Service (Kundenzufriedenheit)"],
  },
  {
    label: "Outbound Telefonie - Bestandskunden",
    topics: ["Outbound Bestandskunden (Jahresgespräch)"],
  },
  {
    label: "Inbound Telefonie",
    topics: ["Inbound Service (Anliegen und Tasks)"],
  },
];

const DEFAULT_CAMPAIGN_TOPICS = new Set(topicPolicyDefaults.map((policy) => policy.topic));

function normalizeTopicKey(value: string) {
  return value.trim().toLowerCase();
}

function findTopicCategoryLabel(topic: string) {
  const key = normalizeTopicKey(topic);

  for (const category of TOPIC_CATEGORY_DEFINITIONS) {
    if (category.topics.some((entry) => normalizeTopicKey(entry) === key)) {
      return category.label;
    }
  }

  return "Eigene Themen";
}

function buildTopicGroups(topicList: string[]): TopicGroup[] {
  const uniqueTopics = Array.from(new Set(topicList.map((topic) => topic.trim()).filter(Boolean)));
  const remaining = new Set(uniqueTopics);
  const grouped: TopicGroup[] = [];

  for (const category of TOPIC_CATEGORY_DEFINITIONS) {
    const topicsInCategory = category.topics.filter((topic) => remaining.has(topic));
    if (topicsInCategory.length > 0) {
      grouped.push({ label: category.label, topics: topicsInCategory });
      for (const topic of topicsInCategory) {
        remaining.delete(topic);
      }
    }
  }

  const customTopics = Array.from(remaining).sort((a, b) => a.localeCompare(b, "de"));
  if (customTopics.length > 0) {
    grouped.push({ label: "Eigene Themen", topics: customTopics });
  }

  return grouped;
}

function formatDate(value?: string) {
  if (!value) {
    return "-";
  }

  return new Intl.DateTimeFormat("de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function normalizeComparableText(value?: string) {
  return (value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizePhoneDigits(value?: string) {
  return (value || "").replace(/\D+/g, "");
}

function ensureStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((entry) => String(entry || "").trim()).filter(Boolean)
    : [];
}

function phoneLooksEqual(a?: string, b?: string) {
  const left = normalizePhoneDigits(a);
  const right = normalizePhoneDigits(b);
  if (!left || !right) {
    return false;
  }
  if (left === right) {
    return true;
  }
  const shortLeft = left.length > 8 ? left.slice(-8) : left;
  const shortRight = right.length > 8 ? right.slice(-8) : right;
  return shortLeft === shortRight;
}

function formatOutcomeLabel(value?: string): string {
  const normalized = (value || "").trim();
  if (!normalized) return "–";
  if (/^termin$/i.test(normalized)) return "Termin";
  if (/^absage$/i.test(normalized)) return "Absage";
  if (/^wiedervorlage$/i.test(normalized)) return "Wiedervorlage";
  if (/kein\s*kontakt|nicht\s*erreicht|erreicht.*nicht/i.test(normalized)) return "Nicht erreicht / kein Kontakt";
  if (/gespraech\s*abgebrochen|abgebrochen/i.test(normalized)) return "Gespräch abgebrochen";
  return normalized;
}

function formatReportResult(report: { outcome?: string; resultDetail?: string }): string {
  return report.resultDetail?.trim() || formatOutcomeLabel(report.outcome);
}

function reportOutcomeBucket(report: Pick<DashboardData["reports"][number], "outcome" | "summary">): "no_contact" | "aborted" | "callback" | "appointment" | "rejection" {
  const outcome = (report.outcome || "").trim();
  if (/termin/i.test(outcome)) return "appointment";
  if (/wiedervorlage/i.test(outcome)) return "callback";
  if (/absage/i.test(outcome)) return "rejection";
  if (/gespraech\s*abgebrochen|abgebrochen/i.test(`${outcome} ${report.summary || ""}`)) return "aborted";
  return "no_contact";
}

function reportMatchesLead(
  report: DashboardData["reports"][number],
  lead: DashboardData["leads"][number],
) {
  if (report.leadId && report.leadId === lead.id) {
    return true;
  }

  const companyMatch =
    normalizeComparableText(report.company) === normalizeComparableText(lead.company);
  if (!companyMatch) {
    return false;
  }

  const contactMatch =
    normalizeComparableText(report.contactName) ===
    normalizeComparableText(lead.contactName);
  const phoneMatch = phoneLooksEqual(report.directDial, lead.directDial)
    || phoneLooksEqual(report.directDial, lead.phone);

  return contactMatch || phoneMatch || report.topic === lead.topic;
}

function getLeadAmpel(
  lead: DashboardData["leads"][number],
  leadReports: DashboardData["reports"],
) {
  const latestReport = [...leadReports].sort((a, b) => {
    const aTime = Date.parse(a.conversationDate || "") || 0;
    const bTime = Date.parse(b.conversationDate || "") || 0;
    return bTime - aTime;
  })[0];

  if (lead.status === "termin" || latestReport?.outcome === "Termin") {
    return { tone: "ok", label: "Gruen", text: "Termin vereinbart" };
  }

  if (lead.status === "absage" || latestReport?.outcome === "Absage") {
    return { tone: "danger", label: "Rot", text: "Absage / Auftrag beendet" };
  }

  if (
    lead.status === "wiedervorlage"
    || latestReport?.outcome === "Wiedervorlage"
    || Boolean(lead.nextCallAt)
    || Boolean(latestReport?.nextCallAt)
  ) {
    return { tone: "warn", label: "Gelb", text: "Wiedervorlage offen" };
  }

  if (lead.status === "angerufen" || leadReports.length > 0 || lead.attempts > 0) {
    return { tone: "info", label: "Blau", text: "In Bearbeitung" };
  }

  return { tone: "info", label: "Blau", text: "Offen / noch kein Kontakt" };
}

type CampaignRunPayload = {
  ok?: boolean;
  action?: "start" | "stop" | "run" | "delete";
  listId?: string;
  dialed?: boolean;
  skipped?: boolean;
  completed?: boolean;
  reason?: string;
  error?: string;
  call?: {
    sid?: string;
    to?: string;
    company?: string;
  };
};

function describeRunReason(reason?: string) {
  switch ((reason || "").toLowerCase()) {
    case "missing_phone":
      return "Lead ohne Telefonnummer";
    case "list_not_active":
      return "Liste ist nicht aktiv";
    case "cooldown":
      return "Cooldown zwischen zwei Anrufen aktiv";
    case "outside_business_hours":
      return "Außerhalb der Anrufzeiten";
    case "no_active_lists":
      return "Keine aktive Liste vorhanden";
    default:
      return reason || "Unbekannter Grund";
  }
}

function toDateKey(value: Date) {
  // Lokales Datum (nicht UTC), damit Kalenderzellen und Termine auf demselben
  // Tag landen. toISOString() würde 2026-05-13T22:00:00 lokal als 2026-05-13
  // (UTC) speichern, aber die Kalenderzelle für den 14.05 lokal hat als Key
  // den UTC-13.05 -> Termin würde einen Tag zu spät erscheinen.
  const y = value.getFullYear();
  const m = String(value.getMonth() + 1).padStart(2, "0");
  const d = String(value.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function buildConversationLines(summary: string) {
  return summary
    .split("\n")
    .map((line) => line.trim().match(/^(?:-\s*)?(?:\[[^\]]+\]\s*)?(Gloria|Interessent)(?:\s*\([^)]*\))?:\s*(.+)$/))
    .filter((match): match is RegExpMatchArray => Boolean(match))
    .map((match) => ({ speaker: match[1], text: match[2].trim() }));
}

function getConversationSummary(summary: string) {
  const withoutTranscript = summary
    .split(/\n---\s*(?:GESPRAECHSPROTOKOLL|GESPRÄCHSPROTOKOLL|GESPRÄCHSVERLAUF)[^\n]*---/i, 1)[0]
    .trim();
  return withoutTranscript.match(/(?:^|\n)Zusammenfassung:\s*\n([\s\S]*)$/i)?.[1]?.trim() || withoutTranscript;
}

function readDocumentationField(summary: string, field: string): string | undefined {
  if (!summary) {
    return undefined;
  }

  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = summary.match(new RegExp(`^-\\s*${escaped}:\\s*(.+)$`, "mi"));
  return match?.[1]?.trim();
}

function reportHasRealConversation(report: Pick<DashboardData["reports"][number], "outcome" | "summary">): boolean {
  const summary = report.summary || "";
  const documentation = readDocumentationField(summary, "Gespraech stattgefunden");

  if (documentation) {
    return /ja/i.test(documentation);
  }

  const disposition = readDocumentationField(summary, "Einordnung");
  if (disposition) {
    const normalized = disposition.toLowerCase();
    if (normalized.includes("gespraech") && !normalized.includes("kein gespraech")) {
      return true;
    }
  }

  if (report.outcome !== "Nicht erreicht / kein Kontakt") {
    return true;
  }

  const lines = buildConversationLines(summary);
  const hasGloria = lines.some((line) => line.speaker === "Gloria");
  const hasUser = lines.some((line) => line.speaker === "Interessent");
  return hasGloria && hasUser;
}

function detectLostStage(summary: string): string {
  const t = summary.toLowerCase();
  if (t.includes("appt_slot_iso") || t.includes("appt_slot_label")) {
    return "Terminbestätigung – Interessent hat nach Terminvorschlag abgesagt";
  }
  if (t.includes("prep_mode") || t.includes("prep_short") || t.includes("wann passt")) {
    return "Terminvereinbarung – Abbruch beim Erfassen der Termindaten";
  }
  if (t.includes("problem_confirm_pending") || t.includes("stellen sie sich vor")) {
    return "Nutzenargumentation – Interessent hat Mehrwert nicht gesehen";
  }
  if (t.includes("discovery") || t.includes("wie zufrieden") || t.includes("was wäre für sie")) {
    return "Bedarfsermittlung – kein Interesse nach Bedarfsabfrage";
  }
  return "Gesprächseinstieg – Entscheider nicht oder kaum erreicht";
}

function pickText(value: string | undefined, fallback?: string) {
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }

  return fallback ?? "";
}

const LEGACY_PKV_CALL_OBJECTIVE =
  "Kein Schnellabschluss. Einen kurzen Kennenlern- und Analyse-Termin beim Interessenten vor Ort mit Herrn Duic vereinbaren. Im ersten Termin wird der Ist-Zustand aufgenommen, die Beitragsentwicklung anhand personenbezogener Daten und historischer Werte bis zum Ruhestand hochgerechnet und das weitere Vorgehen eingeordnet. Danach folgen Konzeptvorstellung und erst im dritten Termin Abschluss und offene Fragen.";

const DEFAULT_ICEBREAKER = "Als KI verspreche ich: Heute keine Weltherrschaft.";
const MASTER_WORKER_PROFILE_TEMPLATE: Pick<
  TopicPolicyConfig,
  "workerPersonality" | "workerConversationFlow" | "workerObjectionHandling" | "workerReceptionHandling"
> = {
  workerPersonality: "Charmant, selbstbewusst und sympathisch auftreten. Natürlich und dialogorientiert sprechen, ohne vertraulich oder aufdringlich zu wirken.",
  workerConversationFlow: "Auf die letzte Aussage eingehen und den Auftrag flexibel verfolgen, nicht als Skript abspulen. Pro Antwort höchstens eine passende Hauptfrage stellen.",
  workerObjectionHandling: "Fragen und Einwände zuerst ehrlich beantworten. Bei Zeitmangel kurz bleiben und einen Rückruf anbieten; eine klare Ablehnung respektieren und nicht weiter überreden.",
  workerReceptionHandling: "Am Empfang freundlich und knapp bleiben, den tatsächlichen Anrufgrund nennen und höchstens einmal um Weiterleitung bitten. Während einer Weiterleitung oder Warteschleife schweigen.",
};
const FIXED_WORKER_PROFILE_FIELDS = [
  {
    title: "KI-Rolle und Transparenz",
    text: "Gloria stellt sich transparent als KI-Assistentin vor, gibt sich niemals als Mensch aus und beantwortet Fragen zu ihrer Identität ehrlich.",
  },
  {
    title: "Datenschutz und sensible Angaben",
    text: "Keine Informationen oder Einwilligungen erfinden. Sensible oder gesundheitsbezogene Angaben nur im vorgesehenen Ablauf und mit ausdrücklicher Zustimmung erfragen. Lösch- und Widerspruchswünsche sofort respektieren.",
  },
  {
    title: "Ablehnung und Zeitmangel",
    text: "Eine klare Ablehnung wird ohne Überredungsversuch akzeptiert. Bei Zeitmangel wird die inhaltliche Qualifizierung beendet und nur ein passender Rückrufzeitpunkt erfragt.",
  },
  {
    title: "Termine und Tools",
    text: "Nur tatsächlich verfügbare Termine anbieten. Eine Buchung gilt erst nach erfolgreicher Bestätigung durch den Termin-Worker; keine E-Mail oder Verbindung als erfolgt behaupten, wenn sie nicht bestätigt wurde.",
  },
  {
    title: "Technische Gesprächsabläufe",
    text: "Telefonie, Audioverarbeitung, Weiterleitung, Gesprächsende und zustandsabhängige Tool-Abläufe werden vom Worker-Code gesteuert und können nicht über das Kampagnenprofil geändert werden.",
  },
];

const SPEAKING_STYLE_HINTS: Record<string, string> = {
  "": "Standard entspricht „Sachlich und professionell“.",
  neutral: "Gloria spricht sachlich, freundlich und professionell: klare, höfliche Sätze ohne Floskeln und ohne übertriebene Herzlichkeit.",
  warm: "Gloria spricht warm, persönlich und zugewandt: kurze, natürliche Sätze, freundlicher Ton, aber nicht aufdringlich.",
  concise: "Gloria fasst sich besonders kurz und kommt direkt auf den Punkt: meist nur ein bis zwei kurze Sätze pro Antwort.",
};

type ReviewField = "callObjective" | "conversationGuardrails" | "preparationQuestions";
type CampaignVersionField = ReviewField | "icebreakerText";
type ReviewSuggestion = { quote: string; problem: string; replacement: string; status: "offen" | "übernommen" | "verworfen" };
const REVIEW_FIELD_LABELS: Record<ReviewField, string> = {
  callObjective: "Auftrag für Gloria",
  conversationGuardrails: "Verbindliche Gesprächsregeln",
  preparationQuestions: "Fragen nach bestätigtem Termin",
};

function ticketDotClass(status: string) {
  return status === "erledigt" ? "green" : status === "in Prüfung" ? "yellow" : "grey";
}

function formatTicketDuration(ms: number) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${Math.max(minutes, 1)} Min.`;
  const hours = minutes / 60;
  if (hours < 48) return `${hours.toFixed(1).replace(".", ",")} Std.`;
  return `${(hours / 24).toFixed(1).replace(".", ",")} Tage`;
}

type ReportTicket = {
  id: string;
  reporterName: string;
  reportId: string;
  callSid?: string;
  note: string;
  report: DashboardData["reports"][number];
  status: "offen" | "in Prüfung" | "erledigt";
  masterNote: string;
  createdAt: string;
  closedAt?: string;
};

const TOPIC_POLICY_EDITABLE_FIELDS: Array<keyof TopicPolicyConfig> = [
  "callObjective",
  "targetAudience",
  "productConcept",
  "greetingStyle",
  "icebreakerText",
  "speakingStyle",
  "topicSummary",
  "behavior",
  "conversationGuardrails",
  "workerPersonality",
  "workerConversationFlow",
  "workerObjectionHandling",
  "workerReceptionHandling",
  "requiredQuestions",
  "preparationQuestions",
  "exampleSentences",
  "gatekeeperTask",
  "gatekeeperBehavior",
  "receptionTopicReason",
  "decisionMakerTask",
  "decisionMakerBehavior",
  "decisionMakerContext",
  "appointmentGoal",
  "greetingGatekeeper",
  "greetingDecisionMaker",
  "reasonForCall",
  "relevanceQuestion",
  "contributionQuestion",
  "projectionText",
  "knowledge",
  "proofPoints",
  "objectionResponses",
  "transferHandling",
  "opener",
  "discovery",
  "objectionHandling",
  "close",
  "aiKeyInfo",
  "consentPrompt",
  "pkvHealthIntro",
  "pkvHealthQuestions",
  "problemBuildup",
  "conceptTransition",
  "appointmentConfirmation",
  "availableAppointmentSlots",
];

function countFilledTopicPolicyFields(config?: TopicPolicyConfig) {
  if (!config) {
    return 0;
  }

  return TOPIC_POLICY_EDITABLE_FIELDS.reduce((count, field) => {
    const value = config[field];
    return typeof value === "string" && value.trim().length > 0 ? count + 1 : count;
  }, 0);
}

function normalizeLineCount(value?: string) {
  return (value || "")
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean).length;
}

function getRecommendedTopicPolicyPreset(topic: Topic): Partial<TopicPolicyConfig> {
  const normalized = topic.trim().toLowerCase();
  if (/^pkv\s+kurz$/.test(normalized)) {
    return {
      callObjective: "Biete ein unverbindliches Kennenlernen mit dem Auftraggeber an. Es geht darum, wie sich Gesundheitskosten bis zum Ruhestand entwickeln können und welche Möglichkeiten es gibt, dafür vorzusorgen.",
      topicSummary: "Direkte Terminvereinbarung zum Thema Gesundheitskosten im Ruhestand. Die Beratung findet erst im Termin statt.",
      receptionTopicReason: "Es geht um einen Gesprächstermin zum Thema Gesundheitskosten im Ruhestand.",
      behavior: "Kurz und transparent. Nenne beim Entscheider den Anlass und das Terminziel, frage einmal nach Interesse und warte auf die Antwort. Bei klarem Ja frage direkt nach Vormittag oder Nachmittag.",
      conversationGuardrails: "Am Empfang und beim Entscheider nur von Gesundheitskosten sprechen. Keinen Versicherungsstatus unterstellen. Vor der Buchung keine Beitragsabfrage, Hochrechnung oder Gesundheitsfragen. Nach erfolgreicher Buchung und ausdrücklicher Zustimmung die freiwilligen Vorbereitungsfragen einzeln stellen; danach die E-Mail-Adresse zur Terminbestätigung erfragen. Eine Ablehnung respektieren.",
      preparationQuestions: [
        "Sind Sie aktuell privat oder gesetzlich krankenversichert?",
        "Bei welchem Krankenversicherer sind Sie derzeit versichert?",
        "Darf ich bitte Ihr Geburtsdatum aufnehmen?",
        "Wie groß sind Sie?",
        "Wie viel wiegen Sie derzeit?",
        "Sind Sie derzeit in Behandlung?",
        "Bestehen bekannte Diagnosen?",
      ].join("\n"),
    };
  }
  const completeDefault = topicPolicyDefaults.find(
    (policy) => policy.topic.trim().toLowerCase() === normalized,
  );

  if (completeDefault) {
    return completeDefault;
  }

  const commonTransfer = [
    "Nur dann an einen Menschen weiterleiten, wenn der Interessent das ausdrücklich wünscht oder die KI klar ablehnt.",
    "Dann kurz die Weiterleitung an den Auftraggeber ankündigen. Ziel ist die im Benutzerkonto hinterlegte reale Rufnummer. Bei fehlgeschlagener Verbindung einen Rückruf anbieten, aber nicht ungefragt versprechen.",
    "Eine Weiterleitung nie ungefragt als Standardschritt anbieten.",
  ].join("\n");

  if (normalized === "private krankenversicherung") {
    return {
      callObjective: "Vereinbare bei echtem Interesse einen unverbindlichen Kennenlern- und Analyse-Termin vor Ort mit Herrn Duic. Erkläre den persönlichen Nutzen kurz und transparent. Führe bei Interesse den Zehn-Jahres-Ausblick aus dem heutigen Monatsbeitrag durch und keine individuelle Beratung oder keinen Abschluss am Telefon.",
      targetAudience: "Privat Krankenversicherte, für die die langfristige Beitragsentwicklung und Bezahlbarkeit im Ruhestand relevant sind. Den Versicherungsstatus nicht unterstellen; bei gesetzlich Versicherten keine PKV-Beratung aufdrängen.",
      productConcept: "Drei Schritte: 1) Kennenlernen, Ist-Zustand aufnehmen und Beitragsentwicklung anhand persönlicher Daten und historischer Werte bis zum Ruhestand einordnen. 2) Ein individuelles Konzept mit möglichen Ansätzen wie Tarifprüfung, Altersrückstellungen und Beitragsentlastung vorstellen; steuerliche Aspekte nur prüfen, nicht versprechen. 3) Offene Fragen klären und über das weitere Vorgehen entscheiden. Keine Garantie oder Abschlusszusage.",
      topicSummary: [
        "Es geht darum, dem Interessenten greifbar zu machen, wie sich seine Krankenversicherungsbeitraege in den naechsten Jahren entwickeln koennen und welche Optionen es fuer mehr Planbarkeit gibt.",
        "Der Nutzen des Termins ist keine Produktshow, sondern eine persoenliche Einordnung mit eigener Zahl, Zehn-Jahres-Blick und klaren Handlungsoptionen.",
      ].join("\n"),
      behavior: [
        "Warm, direkt und wie eine starke Vertriebsassistentin am Telefon sprechen - nicht wie ein Sprachcomputer.",
        "Erst kurz Relevanz und persoenlichen Nutzen erklaeren, dann fragen - nicht sofort in einen Fragenkatalog kippen.",
        "Gesagtes des Kunden aktiv aufgreifen und daran anschliessen, statt den naechsten Skriptpunkt abzuspulen.",
        "Kurz, charmant, professionell und auf Augenhoehe. Kein Callcenter-Ton.",
      ].join("\n"),
      conversationGuardrails: [
        "Kurze Dialogzüge: maximal zwei kurze Sätze und dann eine klare Frage.",
        "Keine direkte Terminierung, bevor Relevanz, Nutzen und persoenlicher Mehrwert fuer den Kunden klar ausgesprochen wurden.",
        "Keine erfundenen Quellen, keine garantierten Einsparungen und keine Aussagen wie immer guenstiger oder garantiert stabil.",
        "Wenn Pflichtfragen nicht direkt beantwortet werden, nicht druecken, sondern sauber in die Terminbestaetigungsmail uebernehmen.",
      ].join("\n"),
      requiredQuestions: [
        "Sind Sie aktuell privat oder gesetzlich versichert?",
        "In welcher Groessenordnung liegt Ihr aktueller Monatsbeitrag?",
        "Welche E-Mail-Adresse sollen wir fuer die Terminbestaetigung nutzen?",
        "Gibt es einen Punkt, den Herr Duic fuer den Termin besonders vorbereiten soll?",
      ].join("\n"),
    };
  }

  if (normalized === "betriebliche krankenversicherung") {
    return {
      topicSummary: "Es geht darum, dem Unternehmen kurz und klar zu zeigen, wie bKV bei Arbeitgeberattraktivitaet, Bindung und Mitarbeiterwert schaft. Der Termin dient als erste Einordnung, nicht als Produktverkauf.",
      behavior: "Klar, unternehmerisch und nutzenorientiert sprechen. Recruiting, Bindung und Mitarbeiterwahrnehmung frueh greifbar machen.",
      conversationGuardrails: [
        "Nicht in Tarifdetails oder Leistungsversprechen abrutschen.",
        "Keine Produktshow, sondern Relevanz für Recruiting, Bindung und Wahrnehmung als Arbeitgeber herausarbeiten.",
        "Einwände kurz, konkret und ohne Callcenter-Floskeln beantworten.",
        "Immer nur eine Hauptfrage gleichzeitig stellen.",
      ].join("\n"),
      requiredQuestions: [
        "Wie viele Mitarbeitende beschaeftigen Sie aktuell?",
        "Gibt es bei Ihnen aktuell eher Recruiting- oder Bindungsthemen?",
        "Welche E-Mail-Adresse sollen wir fuer die Terminbestaetigung nutzen?",
      ].join("\n"),
    };
  }

  if (normalized === "betriebliche altersvorsorge") {
    return {
      topicSummary: "Es geht um eine verstaendliche Einordnung, wie bAV fuer Arbeitgeber und Mitarbeitende sinnvoll genutzt werden kann und wo heute oft ungenutztes Potenzial liegt.",
      behavior: "Ruhig, verstaendlich und beratungsnah sprechen. Erst Nutzen und Klarheit, dann naechsten Schritt.",
      conversationGuardrails: [
        "Keine Steuer- oder Rechtsberatung im Einzelfall.",
        "Nicht in Fachchinesisch kippen; immer erst Nutzen und Verständlichkeit erklären.",
        "Keine Renditeversprechen.",
        "Kurze, führende Dialogschritte statt langer Erklärbären.",
      ].join("\n"),
      requiredQuestions: [
        "Gibt es bei Ihnen bereits eine bAV-Struktur oder ist das Thema noch offen?",
        "Geht es Ihnen eher um Arbeitgeberattraktivitaet oder um bestehende Vertragsanpassungen?",
        "Welche E-Mail-Adresse sollen wir fuer die Terminbestaetigung nutzen?",
      ].join("\n"),
    };
  }

  if (normalized === "gewerbliche versicherungen") {
    return {
      topicSummary: "Es geht um einen strukturierten Risiko- und Deckungscheck, damit der Interessent Klarheit ueber Aktualitaet, Luecken und moegliche Optimierung bekommt - ohne Wechselzwang.",
      behavior: "Unternehmerisch, ruhig und sehr konkret sprechen. Den Termin als Einordnung und Vergleich positionieren, nicht als Verkaufsdruck.",
      conversationGuardrails: [
        "Keine Angstkommunikation und keine Panikbilder.",
        "Den Termin als Einordnung und Vergleich positionieren, nicht als Verkaufsabschluss.",
        "Keine Deckungs- oder Beitragszusagen ohne Vertragsdaten.",
        "Auch bei Einwänden ruhig und unternehmerisch bleiben.",
      ].join("\n"),
      requiredQuestions: [
        "Wann wurde Ihre Absicherung zuletzt insgesamt geprueft?",
        "Geht es bei Ihnen eher um Beitrag, Leistung oder moegliche Luecken?",
        "Welche E-Mail-Adresse sollen wir fuer die Terminbestaetigung nutzen?",
      ].join("\n"),
    };
  }

  if (normalized === "energie") {
    return {
      topicSummary: "Es geht um eine wirtschaftliche Einordnung bestehender Energiekonditionen, damit der Interessent Transparenz ueber Kosten, Laufzeiten und moegliche Handlungsfenster bekommt.",
      behavior: "Sachlich, wirtschaftlich und kurz fuehren. Keine Tarifshow, sondern Klarheit ueber Beschaffung und Konditionen.",
      conversationGuardrails: [
        "Keine pauschalen Sparversprechen.",
        "Nicht spekulieren, wenn Lastprofil, Laufzeit oder Vertragsdetails fehlen.",
        "Immer wirtschaftlich, sachlich und knapp argumentieren.",
        "Kein Preisdruck, sondern Transparenz über Konditionen und Beschaffungszeitpunkt schaffen.",
      ].join("\n"),
      requiredQuestions: [
        "Wann laeuft Ihr aktueller Vertrag ungefaehr aus?",
        "Geht es aktuell eher um Strom, Gas oder beides?",
        "Welche E-Mail-Adresse sollen wir fuer die Terminbestaetigung nutzen?",
      ].join("\n"),
    };
  }

  if (normalized === "outbound service (kundenzufriedenheit)") {
    return {
      callObjective: "Kundenzufriedenheit nach dem Werkstattbesuch verlässlich messen, positives Feedback sichern und bei Problemen sofort eine interne Aufgabe auslösen.",
      behavior: [
        "Freundlich, neutral und serviceorientiert sprechen - ohne Verkaufsdruck.",
        "Kurz führen: Begruessung, Zufriedenheitsfrage, Ergebnis sichern, sauber abschliessen.",
        "Bei Kritik empathisch reagieren und gezielt nach dem Kernproblem fragen.",
      ].join("\n"),
      conversationGuardrails: [
        "Kein Verkauf, kein Upselling, keine Tarifdiskussion.",
        "Bewertung immer explizit als Zahl von 1 bis 5 erfassen.",
        "Bei 1-3 nicht relativieren, sondern Problem konkret aufnehmen.",
        "Immer dokumentieren, ob Rueckruf oder Eskalation gewuenscht ist.",
      ].join("\n"),
      requiredData: [
        "Darf ich kurz Ihren Namen zur Zuordnung abgleichen?",
        "Wie zufrieden waren Sie insgesamt mit Ihrem Werkstattbesuch auf einer Skala von 1 bis 5?",
        "Was lief gut, was duerfen wir verbessern?",
        "Wuenschen Sie einen Rueckruf vom Autohaus?",
        "Unter welcher Nummer und zu welcher Zeit sind Sie am besten erreichbar?",
      ].join("\n"),
      proofPoints: [
        "Jede Rueckmeldung innerhalb von 48 Stunden reduziert Reklamationseskalationen deutlich.",
        "Kunden mit aktiv aufgenommener Beschwerde bleiben signifikant loyaler als bei rein passiver Nachverfolgung.",
      ].join("\n"),
      objectionResponses: [
        "Keine Zeit: Verstehe ich gut, es dauert wirklich nur eine Minute - Ihre kurze Bewertung hilft dem Service-Team direkt.",
        "Alles okay: Perfekt, danke fuer die Rueckmeldung. Duerfte ich trotzdem kurz die 1-bis-5-Bewertung notieren?",
        "War schlecht: Danke fuer Ihre Offenheit. Was genau war der wichtigste Punkt, den wir sofort pruefen sollen?",
      ].join("\n"),
      knowledge: [
        "ERLAUBT:",
        "- Servicequalitaet abfragen und dokumentieren.",
        "- Bei Kritik aktiv Rueckruf/Task anbieten.",
        "",
        "VERBOTEN:",
        "- Verkaufsgespraeche starten.",
        "- Schuldzuweisungen oder technische Zusagen ohne Werkstattfreigabe.",
      ].join("\n"),
      transferHandling: "Bei Bewertung 1-3 oder expliziter Beschwerde immer einen Rueckruf-Task erstellen und Prioritaet mitgeben. Bei akuter Verunsicherung aktiv menschliche Uebergabe anbieten.",
    };
  }

  if (normalized === "inbound service (anliegen und tasks)") {
    return {
      callObjective: "Anliegen im Erstkontakt loesen, andernfalls einen vollstaendigen Task mit Prioritaet, Rueckrufdaten und Zusammenfassung anlegen.",
      behavior: [
        "Hilfsbereit, strukturiert und ruhig sprechen.",
        "Anliegen zuerst klar klassifizieren: Schaden, Vertrag, Termin, Dokumente, Leistung, Sonstiges.",
        "Wenn keine Sofortloesung moeglich ist, aktiv Verantwortung uebernehmen und naechsten Schritt fixieren.",
      ].join("\n"),
      conversationGuardrails: [
        "Keine rechtlich verbindlichen Leistungszusagen am Telefon.",
        "Nur Informationen verwenden, die in der Wissensbasis oder den Topic Policies freigegeben sind.",
        "Bei sensiblen Faellen Rueckruf-Task mit Prioritaet setzen statt zu spekulieren.",
      ].join("\n"),
      requiredData: [
        "Worum geht es genau?",
        "Wie dringend ist das Anliegen fuer Sie (heute, diese Woche, normal)?",
        "Unter welcher Nummer koennen wir Sie am besten erreichen?",
        "Was waere fuer Sie das gewuenschte Ergebnis?",
      ].join("\n"),
      proofPoints: [
        "Klare Ticketzusammenfassungen mit Rueckrufzeit senken Nachfragen und Doppelkontakte deutlich.",
        "Die sofortige Erfassung von Dringlichkeit verbessert Reaktionszeiten in der Kundenbetreuung messbar.",
      ].join("\n"),
      objectionResponses: [
        "Ich brauche sofort jemanden: Ich nehme das direkt priorisiert auf und lasse schnellstmoeglich zurueckrufen.",
        "Nur per E-Mail: Gern, ich dokumentiere Ihr Anliegen jetzt und wir senden die Zusammenfassung zusaetzlich per Mail.",
        "Das ist kompliziert: Kein Problem, ich strukturiere das kurz mit Ihnen und uebergebe es dann passend weiter.",
      ].join("\n"),
      knowledge: [
        "ERLAUBT:",
        "- Oeffnungszeiten, Kontaktwege, Terminlogik und allgemeine Produktinfos aus den freigegebenen Quellen nennen.",
        "- Links fuer Schadenmeldung oder Dokumentanforderung anbieten.",
        "",
        "VERBOTEN:",
        "- Verbindliche Leistungszusagen ohne Pruefung.",
        "- Aussagen ausserhalb der freigegebenen Wissensbasis.",
      ].join("\n"),
      transferHandling: "Wenn Sofortloesung nicht moeglich ist, immer Task mit Anliegen, Prioritaet, Rueckrufnummer und kurzer Zusammenfassung erstellen. Bei eskalierten Faellen sofort menschliche Rueckmeldung priorisieren.",
    };
  }

  return {
    topicSummary: "Es geht um eine saubere Einordnung des Themas und einen klaren naechsten Schritt fuer den Interessenten.",
    behavior: "Kurz, professionell, charmant und fuehrend sprechen.",
    conversationGuardrails: "Kurze Dialogzüge, keine Monologe, keine erfundenen Fakten, immer nur eine Hauptfrage zur Zeit.",
    requiredQuestions: "Welche E-Mail-Adresse sollen wir fuer die Terminbestaetigung nutzen?",
  };
}

function buildDraftFromPreset(topic: Topic, existing?: Partial<TopicPolicyConfig>): TopicPolicyConfig {
  const preset = getRecommendedTopicPolicyPreset(topic);
  const isLegacyPkvObjective =
    topic === "private Krankenversicherung" && existing?.callObjective === LEGACY_PKV_CALL_OBJECTIVE;

  return {
    id: existing?.id || `topic-policy-${topic.toLowerCase().replace(/\s+/g, "-")}`,
    topic,
    callObjective: isLegacyPkvObjective
      ? pickText(preset.callObjective)
      : pickText(existing?.callObjective, preset.callObjective),
    targetAudience: pickText(existing?.targetAudience, preset.targetAudience),
    productConcept: pickText(existing?.productConcept, preset.productConcept),
    greetingStyle: existing?.greetingStyle,
    icebreakerText: existing?.icebreakerText,
    speakingStyle: existing?.speakingStyle,
    topicSummary: pickText(existing?.topicSummary, preset.topicSummary),
    behavior: pickText(existing?.behavior, preset.behavior),
    conversationGuardrails: pickText(existing?.conversationGuardrails, preset.conversationGuardrails),
    workerInstructions: "",
    workerPersonality: existing?.workerPersonality ?? MASTER_WORKER_PROFILE_TEMPLATE.workerPersonality,
    workerConversationFlow: existing?.workerConversationFlow ?? existing?.workerInstructions ?? MASTER_WORKER_PROFILE_TEMPLATE.workerConversationFlow,
    workerObjectionHandling: existing?.workerObjectionHandling ?? MASTER_WORKER_PROFILE_TEMPLATE.workerObjectionHandling,
    workerReceptionHandling: existing?.workerReceptionHandling ?? MASTER_WORKER_PROFILE_TEMPLATE.workerReceptionHandling,
    requiredQuestions: pickText(existing?.requiredQuestions || existing?.requiredData, preset.requiredQuestions),
    preparationQuestions: pickText(
      existing?.preparationQuestions || existing?.pkvHealthQuestions,
      preset.preparationQuestions || preset.pkvHealthQuestions,
    ),
    knowledgeSources: existing?.knowledgeSources || [],
    knowledgeContent: existing?.knowledgeContent,
    knowledgeFetchedAt: existing?.knowledgeFetchedAt,
    knowledgeFetchError: existing?.knowledgeFetchError,
    exampleSentences: pickText(existing?.exampleSentences, ""),
    requiredData: pickText(existing?.requiredData, ""),
    knowledge: pickText(existing?.knowledge, ""),
    objectionResponses: pickText(existing?.objectionResponses, ""),
    proofPoints: pickText(existing?.proofPoints, ""),
    transferHandling: pickText(existing?.transferHandling, ""),
    greetingDecisionMaker: pickText(existing?.greetingDecisionMaker, ""),
    greetingGatekeeper: pickText(existing?.greetingGatekeeper, ""),
    reasonForCall: pickText(existing?.reasonForCall, ""),
    relevanceQuestion: pickText(existing?.relevanceQuestion, ""),
    contributionQuestion: pickText(existing?.contributionQuestion, ""),
    projectionText: pickText(existing?.projectionText, ""),
    opener: pickText(existing?.opener, ""),
    discovery: pickText(existing?.discovery, ""),
    objectionHandling: pickText(existing?.objectionHandling, ""),
    close: pickText(existing?.close, ""),
    aiKeyInfo: pickText(existing?.aiKeyInfo, ""),
    consentPrompt: pickText(
      existing?.consentPrompt,
      'Bevor wir starten: Darf ich das Gespräch zu Schulungs- und Qualitätszwecken aufzeichnen? Bitte antworten Sie mit einem klaren "JA" oder "NEIN".',
    ),
    pkvHealthIntro: pickText(
      existing?.pkvHealthIntro,
      "Zur Vorbereitung frage ich noch ein paar kurze Basisdaten ab. Passt das?",
    ),
    pkvHealthQuestions: pickText(existing?.pkvHealthQuestions, ""),
    gatekeeperTask: pickText(existing?.gatekeeperTask, ""),
    gatekeeperBehavior: pickText(existing?.gatekeeperBehavior, ""),
    decisionMakerTask: pickText(existing?.decisionMakerTask, ""),
    decisionMakerBehavior: pickText(existing?.decisionMakerBehavior, ""),
    decisionMakerContext: pickText(existing?.decisionMakerContext, ""),
    appointmentGoal: pickText(existing?.appointmentGoal, ""),
    receptionTopicReason: pickText(existing?.receptionTopicReason, ""),
    problemBuildup: pickText(existing?.problemBuildup, ""),
    conceptTransition: pickText(existing?.conceptTransition, ""),
    appointmentConfirmation: pickText(existing?.appointmentConfirmation, ""),
    availableAppointmentSlots: pickText(existing?.availableAppointmentSlots, ""),
  };
}

function buildNewCampaignDraft(topic: Topic): TopicPolicyConfig {
  return {
    id: `topic-policy-${topic.toLowerCase().replace(/\s+/g, "-")}`,
    topic,
    callObjective: "",
    ...MASTER_WORKER_PROFILE_TEMPLATE,
    workerInstructions: "",
    preparationQuestions: "",
    knowledge: "",
    knowledgeSources: [],
    ...(/^pkv\s+kurz$/i.test(topic.trim()) ? getRecommendedTopicPolicyPreset(topic) : {}),
  };
}

function buildRecommendedAccountDraft(topic: Topic, existing?: TopicPolicyConfig): TopicPolicyConfig {
  const baseline = buildDraftFromPreset(topic, existing);
  const preset = getRecommendedTopicPolicyPreset(topic);

  return {
    ...baseline,
    ...preset,
    id: baseline.id,
    topic,
  };
}

function CollapsiblePanel({
  title,
  children,
  defaultOpen = true,
  collapsible = false,
  id,
}: {
  title: string;
  children: ReactNode;
  defaultOpen?: boolean;
  collapsible?: boolean;
  id?: string;
}) {
  if (collapsible) {
    return (
      <details id={id} className="panel static-panel settings-disclosure" open={defaultOpen}>
        <summary className="panel-summary">
          <h2>{title}</h2>
          <span className="settings-disclosure-icon" aria-hidden="true" />
        </summary>
        <div className="panel-content">{children}</div>
      </details>
    );
  }

  return (
    <section id={id} className="panel static-panel">
      <header className="panel-summary">
        <h2>{title}</h2>
      </header>
      <div className="panel-content">{children}</div>
    </section>
  );
}

interface LiveSessionRow {
  callSid?: string;
  company: string;
  topic: string;
  startedAt: string;
  lastEventAt: string;
  lastStep: string;
  lastEventType: string;
  contactRole?: "gatekeeper" | "decision-maker";
  turns: number;
  status: "aktiv" | "beendet";
  events: Array<{
    eventType: string;
    step: string;
    text?: string;
    createdAt: string;
    contactRole?: "gatekeeper" | "decision-maker";
    turn?: number;
  }>;
}

function LiveMonitorPanel() {
  const [sessions, setSessions] = useState<LiveSessionRow[]>([]);
  const [activeCount, setActiveCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const response = await fetch("/api/live?minutes=15", { cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = (await response.json()) as {
          sessions: LiveSessionRow[];
          activeCount: number;
          now: string;
        };
        if (cancelled) return;
        setSessions(payload.sessions || []);
        setActiveCount(payload.activeCount || 0);
        setLastUpdated(payload.now);
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Fehler beim Laden");
      }
    }
    void load();
    const interval = setInterval(() => void load(), 5000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  return (
    <CollapsiblePanel title="Live-Monitor" defaultOpen={false}>
      <div className="row" style={{ gap: 12, marginBottom: 10 }}>
        <span className="pill" style={{ background: activeCount > 0 ? "rgba(47,143,87,0.18)" : undefined }}>
          {activeCount} aktive Gespraech{activeCount === 1 ? "" : "e"}
        </span>
        <span className="subtle" style={{ fontSize: "0.85rem" }}>
          Fenster: letzte 15 Min - Auto-Refresh 5 s
          {lastUpdated ? ` - Stand: ${new Date(lastUpdated).toLocaleTimeString("de-DE")}` : ""}
        </span>
        {error && <span className="subtle" style={{ color: "#c24d4d", fontSize: "0.85rem" }}>- {error}</span>}
      </div>
      {sessions.length === 0 ? (
        <p className="subtle">Keine Gespraeche im aktuellen Zeitfenster.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>Status</th>
                <th>Firma</th>
                <th>Thema</th>
                <th>Rolle</th>
                <th>Schritt</th>
                <th>Letztes Event</th>
                <th>Turns</th>
                <th>Aktualisiert</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => {
                const key = s.callSid || `${s.company}-${s.startedAt}`;
                const isOpen = expanded === key;
                return (
                  <Fragment key={key}>
                    <tr>
                      <td>
                        <span className={`status ${s.status === "beendet" ? "absage" : ""}`}>{s.status}</span>
                      </td>
                      <td><strong>{s.company}</strong></td>
                      <td>{s.topic}</td>
                      <td>{s.contactRole || "-"}</td>
                      <td>{s.lastStep}</td>
                      <td><code>{s.lastEventType}</code></td>
                      <td>{s.turns}</td>
                      <td>{new Date(s.lastEventAt).toLocaleTimeString("de-DE")}</td>
                      <td>
                        <button className="btn ghost" onClick={() => setExpanded(isOpen ? null : key)}>
                          {isOpen ? "Zuklappen" : "Verlauf"}
                        </button>
                      </td>
                    </tr>
                    {isOpen && (
                      <tr>
                        <td colSpan={9}>
                          <div style={{ maxHeight: 220, overflowY: "auto", padding: "8px 4px", background: "#f5f8fd", borderRadius: 6 }}>
                            {s.events.slice().reverse().map((e, idx) => (
                              <div key={idx} style={{ display: "grid", gridTemplateColumns: "90px 150px 140px 1fr", gap: 8, padding: "3px 0", fontSize: "0.85rem" }}>
                                <span className="subtle">{new Date(e.createdAt).toLocaleTimeString("de-DE")}</span>
                                <span><code>{e.eventType}</code></span>
                                <span>{e.step}</span>
                                <span>{e.text ? e.text.slice(0, 180) : ""}</span>
                              </div>
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </CollapsiblePanel>
  );
}

export default function HomePage() {
  type SessionUser = {
    id: string;
    username: string;
    role: "master" | "user";
    realName: string;
    companyName: string;
    calendarFeedToken?: string;
    selectedVoiceId?: string;
    allowedPlaybookTopics?: string[];
    canCallPrivateCustomers?: boolean;
  };

  type AdminUserCampaignTopics = {
    userId: string;
    username: string;
    realName: string;
    topics: TopicPolicyConfig[];
  };

  type AdminUser = {
    id: string;
    username: string;
    role: "master" | "user";
    realName: string;
    companyName: string;
    address?: string;
    email?: string;
    realPhone?: string;
    gesellschaft?: string;
    introCompanyPhrase?: string;
    dataSourceStatement?: string;
    createdAt?: string;
    phoneNumbers?: ManagedPhoneNumber[];
    selectedVoiceId?: string;
    allowedPlaybookTopics?: string[];
    canCallPrivateCustomers?: boolean;
  };

  type ManagedPhoneNumber = {
    id: string;
    userId: string;
    phoneNumber: string;
    label: string;
    active: boolean;
  };

  type CampaignListSummary = {
    listId: string;
    listName: string;
    active: boolean;
    currentlyDialing?: boolean;
    total: number;
    pending: number;
    called: number;
    appointments: number;
    callbacks: number;
    rejections: number;
  };

  const [data, setData] = useState<DashboardData>(EMPTY_DATA);
  const [csvText, setCsvText] = useState(SAMPLE_CSV);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importListName, setImportListName] = useState("");
  const [importTopic, setImportTopic] = useState<Topic | "">(TOPICS[0]);
  const [detailTopic, setDetailTopic] = useState<Topic>(TOPICS[0]);
  const [copyCampaignSource, setCopyCampaignSource] = useState<string | null>(null);
  const [copyCampaignName, setCopyCampaignName] = useState("");
  const [availableVoices, setAvailableVoices] = useState<Array<{ id: string; name: string }>>([]);
  const [learning, setLearning] = useState<LearningResponse>(EMPTY_LEARNING);
  const [anrufEinzelfirmaTarget, setAnrufEinzelfirmaTarget] = useState("");
  const [anrufEinzelfirmaCompany, setAnrufEinzelfirmaCompany] = useState("Musterbau GmbH");
  const [anrufEinzelfirmaContactName, setAnrufEinzelfirmaContactName] = useState("Herr Neumann");
  const [anrufEinzelfirmaTopic, setAnrufEinzelfirmaTopic] = useState<Topic>(TOPICS[0]);
  const [anrufEinzelfirmaFromOptions, setAnrufEinzelfirmaFromOptions] = useState<Array<{ id?: string; number: string; label: string }>>([]);
  const [anrufEinzelfirmaFrom, setAnrufEinzelfirmaFrom] = useState("");
  const [privateCustomerLeadId, setPrivateCustomerLeadId] = useState("");
  const [privateCustomerPhone, setPrivateCustomerPhone] = useState("");
  const [privateCustomerSearch, setPrivateCustomerSearch] = useState("");
  const [companyCustomerLeadId, setCompanyCustomerLeadId] = useState("");
  const [companyCustomerPhone, setCompanyCustomerPhone] = useState("");
  const [companyCustomerSearch, setCompanyCustomerSearch] = useState("");
  const [callCustomerKind, setCallCustomerKind] = useState<"firma" | "privat">("firma");
  const [companyCallMode, setCompanyCallMode] = useState<"crm" | "manual">("crm");
  const [callReportSearch, setCallReportSearch] = useState("");
  const [currentUser, setCurrentUser] = useState<SessionUser | null>(null);
  const [adminUsers, setAdminUsers] = useState<AdminUser[]>([]);
  const [adminUserCampaignTopics, setAdminUserCampaignTopics] = useState<AdminUserCampaignTopics[]>([]);
  const [selectedAdminUserTopic, setSelectedAdminUserTopic] = useState<{
    username: string;
    policy: TopicPolicyConfig;
  } | null>(null);
  const [dashboardOverviewData, setDashboardOverviewData] = useState<DashboardOverviewData | null>(null);
  const [selectedDashboardUserIds, setSelectedDashboardUserIds] = useState<string[] | null>(null);
  const [managedPhoneNumbers, setManagedPhoneNumbers] = useState<ManagedPhoneNumber[]>([]);
  const [newUsername, setNewUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRealName, setNewRealName] = useState("");
  const [newCompanyName, setNewCompanyName] = useState("");
  const [newAddress, setNewAddress] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newRealPhone, setNewRealPhone] = useState("");
  const [newGesellschaft, setNewGesellschaft] = useState("");
  const [newRole, setNewRole] = useState<"master" | "user">("user");
  const [newAllPlaybookTopics, setNewAllPlaybookTopics] = useState(true);
  const [newAllowedPlaybookTopics, setNewAllowedPlaybookTopics] = useState<string[]>([]);
  const [newCanCallPrivateCustomers, setNewCanCallPrivateCustomers] = useState(false);
  const [newPhoneUserId, setNewPhoneUserId] = useState("");
  const [newPhoneNumber, setNewPhoneNumber] = useState("");
  const [newPhoneLabel, setNewPhoneLabel] = useState("");
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{
    username: string;
    realName: string;
    companyName: string;
    address: string;
    email: string;
    realPhone: string;
    gesellschaft: string;
    introCompanyPhrase: string;
    dataSourceStatement: string;
    role: "master" | "user";
    password: string;
    assignedPhone: string;
    assignedLabel: string;
    selectedVoiceId: string;
    allowedPlaybookTopics: string[];
    allPlaybookTopics: boolean;
    canCallPrivateCustomers: boolean;
  } | null>(null);
  const [notice, setNotice] = useState("Dashboard wird geladen ...");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [draftScripts, setDraftScripts] = useState<Record<string, TopicPolicyConfig>>({});
  const [newTopicInput, setNewTopicInput] = useState("");
  const [showNewTopicForm, setShowNewTopicForm] = useState(false);
  const [selectedReport, setSelectedReport] = useState<DashboardData["reports"][number] | null>(null);
  const [review, setReview] = useState<{ topic: Topic; field: ReviewField; suggestions: ReviewSuggestion[] } | null>(null);
  const [reviewLoading, setReviewLoading] = useState<ReviewField | null>(null);
  const [lastCampaignVersions, setLastCampaignVersions] = useState<Record<string, string>>({});
  const [reportTicketTarget, setReportTicketTarget] = useState<DashboardData["reports"][number] | null>(null);
  const [ticketNote, setTicketNote] = useState("");
  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null);
  const [tickets, setTickets] = useState<ReportTicket[]>([]);
  const [ticketsError, setTicketsError] = useState<string | null>(null);
  const [manualCallbackDraft, setManualCallbackDraft] = useState<{ entry: CrmCalendarEntry; at: string } | null>(null);
  const [selectedLeadForHistory, setSelectedLeadForHistory] = useState<DashboardData["leads"][number] | null>(null);
  const [transcriptEvents, setTranscriptEvents] = useState<Array<{
    id: string;
    speaker: "Gloria" | "Interessent";
    text: string;
    latencyMs?: number;
    spokenAt?: string;
    createdAt: string;
  }>>([]);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptSource, setTranscriptSource] = useState<"transcript_events" | "conversation_events" | "none">("none");

  const canSeePrivateCustomerCalls = currentUser?.role === "master" || currentUser?.canCallPrivateCustomers === true;
  const privateCustomerLeads = useMemo(
    () => data.leads.filter((lead) => isLeadCustomer(lead) && lead.customerKind === "privat"),
    [data.leads],
  );
  const companyCustomerLeads = useMemo(
    () => data.leads.filter((lead) => isLeadCustomer(lead) && lead.customerKind === "firma"),
    [data.leads],
  );
  const searchableCustomerText = (lead: DashboardData["leads"][number]) =>
    [lead.company, lead.contactName, lead.addressCity, lead.phone, lead.directDial, ...(lead.additionalPhones || [])]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase("de");
  const matchingPrivateCustomerLeads = privateCustomerLeads.filter((lead) =>
    searchableCustomerText(lead).includes(privateCustomerSearch.trim().toLocaleLowerCase("de")),
  );
  const selectedPrivateCustomer = privateCustomerLeads.find((lead) => lead.id === privateCustomerLeadId);
  const privateCustomerPhoneOptions = selectedPrivateCustomer
    ? Array.from(new Set([
      selectedPrivateCustomer.directDial,
      selectedPrivateCustomer.phone,
      ...(selectedPrivateCustomer.additionalPhones || []),
    ].map((number) => number?.trim()).filter((number): number is string => Boolean(number))))
    : [];
  const matchingCompanyCustomerLeads = companyCustomerLeads.filter((lead) =>
    searchableCustomerText(lead).includes(companyCustomerSearch.trim().toLocaleLowerCase("de")),
  );
  const selectedCompanyCustomer = companyCustomerLeads.find((lead) => lead.id === companyCustomerLeadId);
  const companyCustomerPhoneOptions = selectedCompanyCustomer
    ? Array.from(new Set([
      selectedCompanyCustomer.directDial,
      selectedCompanyCustomer.phone,
      ...(selectedCompanyCustomer.additionalPhones || []),
    ].map((number) => number?.trim()).filter((number): number is string => Boolean(number))))
    : [];

  useEffect(() => {
    const callSid = selectedReport?.callSid?.trim();
    if (!callSid) {
      setTranscriptEvents([]);
      setTranscriptSource("none");
      return;
    }
    let cancelled = false;
    setTranscriptLoading(true);
    fetch(`/api/reports/transcript?callSid=${encodeURIComponent(callSid)}`, { credentials: "include" })
      .then(async (res) => {
        if (!res.ok) throw new Error(`http ${res.status}`);
        return res.json();
      })
      .then((data: { events?: typeof transcriptEvents; source?: "transcript_events" | "conversation_events" }) => {
        if (cancelled) return;
        setTranscriptEvents(Array.isArray(data.events) ? data.events : []);
        setTranscriptSource(data.source || "none");
      })
      .catch(() => {
        if (cancelled) return;
        setTranscriptEvents([]);
        setTranscriptSource("none");
      })
      .finally(() => {
        if (!cancelled) setTranscriptLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedReport?.callSid]);
  const [saveStatus, setSaveStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  void settingsOpen; void setSettingsOpen;
  const [activeView, setActiveView] = useState<GloriaAppView>("overview");
  const [campaignLists, setCampaignLists] = useState<CampaignListSummary[]>([]);
  const [runningListIds, setRunningListIds] = useState<string[]>([]);
  const blockedOutboundNumbers = useMemo(() => new Set(["+18446290030"]), []);

  useEffect(() => {
    const requestedView = new URLSearchParams(window.location.search).get("view");
    if (requestedView === "overview" || requestedView === "calls" || requestedView === "crm"
      || requestedView === "calendar" || requestedView === "settings" || requestedView === "compliance" || requestedView === "tickets") {
      setActiveView(requestedView);
    }
  }, []);


  function navigateMainView(view: GloriaAppView) {
    setActiveView(view);
    const url = new URL(window.location.href);
    url.searchParams.delete("view");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }

  function normalizePhoneNumber(value?: string) {
    return String(value || "").replace(/[\s()-]/g, "").trim();
  }

  function selectPlaybookTopic(topic: Topic) {
    setDetailTopic(topic);
    if (!draftScripts[topic]) {
      setDraftScripts((current) => current[topic]
        ? current
        : { ...current, [topic]: buildDraftFromPreset(topic) });
    }
  }

  const activeDraft = draftScripts[detailTopic];
  const sharedCampaignReadOnly = isSharedCampaignTopic(detailTopic) && currentUser?.role !== "master";
  const currentUserAllowedTopics = useMemo(
    () => ensureStringArray(currentUser?.allowedPlaybookTopics),
    [currentUser?.allowedPlaybookTopics],
  );
  const playbookTopicOptions = useMemo(
    () => Array.from(new Set([...TOPICS, ...Object.keys(draftScripts), ...currentUserAllowedTopics])),
    [currentUserAllowedTopics, draftScripts],
  );
  const ownPlaybookTopics = useMemo(
    () => playbookTopicOptions.filter((topic) =>
      !DEFAULT_CAMPAIGN_TOPICS.has(topic) && data.topicPolicies.some((policy) => policy.topic === topic),
    ),
    [data.topicPolicies, playbookTopicOptions],
  );
  const quickSelectionTopics = useMemo(
    () => playbookTopicOptions.filter((topic) =>
      !ownPlaybookTopics.includes(topic)
      && (currentUser?.role === "master"
        || (isSharedCampaignTopic(topic)
          ? currentUserAllowedTopics.includes(topic)
          : currentUserAllowedTopics.length === 0 || currentUserAllowedTopics.includes(topic))),
    ),
    [currentUser?.role, currentUserAllowedTopics, ownPlaybookTopics, playbookTopicOptions],
  );
  const campaignEditorTopicGroups = useMemo(
    () => buildTopicGroups(Array.from(new Set([...quickSelectionTopics, ...ownPlaybookTopics]))),
    [ownPlaybookTopics, quickSelectionTopics],
  );
  const detailTopicCategory = useMemo(
    () => findTopicCategoryLabel(detailTopic),
    [detailTopic],
  );

  useEffect(() => {
    const availableTopics = campaignEditorTopicGroups.flatMap((group) => group.topics);
    if (availableTopics.length > 0 && !availableTopics.includes(detailTopic)) {
      setDetailTopic(availableTopics[0]);
    }
  }, [campaignEditorTopicGroups, detailTopic]);

  const manualCallData = useMemo(() => getCallWorkspaceData(data, "manual"), [data]);
  const sharedCalendarEntries = useMemo(() => currentUser ? buildUnifiedCalendarEntries(data, currentUser.id) : [], [data, currentUser]);
  const manualCalendarEntries = useMemo(() => buildCrmCalendarEntries(manualCallData.leads, manualCallData.reports), [manualCallData]);
  const manualCallbacks = manualCalendarEntries.filter((entry) => entry.kind === "callback");
  const todayCalendarEntries = sharedCalendarEntries.filter((entry) =>
    entry.kind !== "block" && toDateKey(new Date(entry.at)) === toDateKey(new Date()),
  );
  const nonCampaignReports = useMemo(() => data.reports.filter((report) => {
    const lead = data.leads.find((entry) => entry.id === report.leadId);
    return !isCampaignCallReport(report, data.leads)
      && (canSeePrivateCustomerCalls || !lead || lead.customerKind !== "privat" || !isLeadCustomer(lead));
  }), [data.leads, data.reports, canSeePrivateCustomerCalls]);
  const callStats = {
    appointments: nonCampaignReports.filter((report) => report.outcome === "Termin").length,
  };
  const reportRows = useMemo(() => {
    const priority: Record<string, number> = {
      Termin: 0,
      Wiedervorlage: 1,
      "Gespräch abgebrochen": 2,
      Absage: 3,
      "Nicht erreicht / kein Kontakt": 4,
    };
    return [...nonCampaignReports].sort((left, right) => {
      const priorityDiff = (priority[left.outcome] ?? 5) - (priority[right.outcome] ?? 5);
      if (priorityDiff !== 0) return priorityDiff;
      return (Date.parse(right.conversationDate) || 0) - (Date.parse(left.conversationDate) || 0);
    });
  }, [nonCampaignReports]);
  const filteredReportRows = useMemo(() => {
    const query = callReportSearch.trim().toLocaleLowerCase("de");
    if (!query) return reportRows;
    return reportRows.filter((report) =>
      [report.company, report.contactName, report.topic, report.outcome, formatOutcomeLabel(report.outcome), report.resultDetail, report.summary]
        .some((value) => value?.toLocaleLowerCase("de").includes(query)),
    );
  }, [reportRows, callReportSearch]);

  const selectedDashboardUsers = useMemo(
    () => selectedDashboardUserIds ?? adminUsers.map((user) => user.id),
    [adminUsers, selectedDashboardUserIds],
  );
  const overviewReports = currentUser?.role === "master"
    ? dashboardOverviewData?.reports || []
    : data.reports;
  const overviewLeads = currentUser?.role === "master"
    ? dashboardOverviewData?.leads || []
    : data.leads;
  const overviewDialAttempts = overviewLeads.reduce((sum, lead) => sum + lead.attempts, 0);

  const reportingInsights = useMemo(() => {
    const reports = overviewReports;
    const total = reports.length;
    const realConversations = reports.filter((report) => reportHasRealConversation(report)).length;
    const appointments = reports.filter((r) => reportOutcomeBucket(r) === "appointment").length;
    const rejections = reports.filter((r) => reportOutcomeBucket(r) === "rejection").length;
    const callbacks = reports.filter((r) => reportOutcomeBucket(r) === "callback").length;
    const aborted = reports.filter((r) => reportOutcomeBucket(r) === "aborted").length;
    const noContact = reports.filter((r) => reportOutcomeBucket(r) === "no_contact").length;
    const contacts = total - noContact - aborted;
    const appointmentRate = contacts > 0 ? Math.round((appointments / contacts) * 100) : 0;

    const byTopic = new Map<string, { total: number; termin: number; absage: number; wiedervorlage: number; keinKontakt: number; abgebrochen: number }>();
    for (const r of reports) {
      const entry = byTopic.get(r.topic) || { total: 0, termin: 0, absage: 0, wiedervorlage: 0, keinKontakt: 0, abgebrochen: 0 };
      entry.total++;
      if (r.outcome === "Termin") entry.termin++;
      else if (r.outcome === "Absage") entry.absage++;
      else if (r.outcome === "Wiedervorlage") entry.wiedervorlage++;
      else if (reportOutcomeBucket(r) === "aborted") entry.abgebrochen++;
      else if (reportOutcomeBucket(r) === "no_contact") entry.keinKontakt++;
      byTopic.set(r.topic, entry);
    }
    const topicStats = Array.from(byTopic.entries())
      .map(([topic, stats]) => ({
        topic,
        ...stats,
        terminRate: stats.total > 0 ? Math.round((stats.termin / stats.total) * 100) : 0,
      }))
      .sort((a, b) => b.total - a.total);

    const reasonBuckets: Array<{ label: string; match: RegExp }> = [
      { label: "Kein Interesse", match: /kein\s*interesse|nicht\s*interessiert/i },
      { label: "Bereits versorgt / anderer Anbieter", match: /bereits|schon\s*versichert|vorhanden|anderer\s*anbieter|haben\s*schon/i },
      { label: "Keine Zeit / spaeter", match: /keine\s*zeit|zu\s*besch(ae|ä)ftigt|sp(ae|ä)ter|momentan\s*nicht/i },
      { label: "Kein Budget / zu teuer", match: /kein\s*budget|zu\s*teuer|kosten\s*zu\s*hoch/i },
      { label: "Keine Werbeanrufe", match: /werbung|werbeanruf|nicht\s*anrufen|keine\s*anrufe/i },
      { label: "Falscher Ansprechpartner", match: /falsch|nicht\s*zust(ae|ä)ndig|nicht\s*der\s*richtige/i },
      { label: "Entscheidung bereits gefallen", match: /entscheidung\s*gefallen|entschieden|festgelegt/i },
    ];
    const reasonCounts = reasonBuckets.map((b) => ({ label: b.label, count: 0 }));
    let reasonOther = 0;
    for (const r of reports.filter((x) => x.outcome === "Absage")) {
      const s = r.summary || "";
      let matched = false;
      reasonBuckets.forEach((b, i) => {
        if (b.match.test(s)) {
          reasonCounts[i].count++;
          matched = true;
        }
      });
      if (!matched) reasonOther++;
    }
    const topRejections = [...reasonCounts, { label: "Sonstige / Unspezifisch", count: reasonOther }]
      .filter((r) => r.count > 0)
      .sort((a, b) => b.count - a.count);

    const days: Array<{ key: string; label: string; gespraeche: number; termine: number; absagen: number }> = [];
    const today = new Date();
    for (let i = 13; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      days.push({
        key: toDateKey(d),
        label: d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" }),
        gespraeche: 0,
        termine: 0,
        absagen: 0,
      });
    }
    const dayIndex = new Map(days.map((d, i) => [d.key, i] as const));
    for (const r of reports) {
      if (!r.conversationDate) continue;
      const key = toDateKey(new Date(r.conversationDate));
      const idx = dayIndex.get(key);
      if (idx === undefined) continue;
      days[idx].gespraeche++;
      if (r.outcome === "Termin") days[idx].termine++;
      else if (r.outcome === "Absage") days[idx].absagen++;
    }
    const peakDayGespraeche = Math.max(1, ...days.map((d) => d.gespraeche));

    return {
      total,
      realConversations,
      appointmentRate,
      appointments,
      rejections,
      callbacks,
      aborted,
      noContact,
      topicStats,
      topRejections,
      days,
      peakDayGespraeche,
    };
  }, [overviewReports]);

  const overviewMetricCards = [
    { label: "Wählversuche", value: overviewDialAttempts },
    { label: "Geführte Gespräche", value: reportingInsights.realConversations },
    { label: "Nicht erreicht / kein Kontakt", value: reportingInsights.noContact },
    { label: "Gespräch abgebrochen", value: reportingInsights.aborted },
    { label: "Termine", value: reportingInsights.appointments },
    { label: "Wiedervorlagen", value: reportingInsights.callbacks },
    { label: "Absagen", value: reportingInsights.rejections },
  ];

  const runningListSet = useMemo(() => new Set(runningListIds), [runningListIds]);
  const selectedLeadReports = useMemo(() => {
    if (!selectedLeadForHistory) {
      return [] as DashboardData["reports"];
    }

    return [...data.reports]
      .filter((report) => reportMatchesLead(report, selectedLeadForHistory))
      .sort((a, b) => {
        const aTime = Date.parse(a.conversationDate || "") || 0;
        const bTime = Date.parse(b.conversationDate || "") || 0;
        return bTime - aTime;
      });
  }, [data.reports, selectedLeadForHistory]);
  const leadAmpelById = useMemo(() => {
    const result: Record<string, ReturnType<typeof getLeadAmpel>> = {};
    for (const lead of data.leads) {
      const reportsForLead = data.reports.filter((report) => reportMatchesLead(report, lead));
      result[lead.id] = getLeadAmpel(lead, reportsForLead);
    }
    return result;
  }, [data.leads, data.reports]);

  const assignedPhoneOptions = useMemo(() => {
    const byNumber = new Map<string, { number: string; label: string }>();

    for (const entry of managedPhoneNumbers) {
      if (!entry.phoneNumber) continue;
      if ([...blockedOutboundNumbers].some((blocked) => normalizePhoneNumber(blocked) === normalizePhoneNumber(entry.phoneNumber))) continue;
      byNumber.set(entry.phoneNumber, {
        number: entry.phoneNumber,
        label: entry.label || entry.phoneNumber,
      });
    }

    for (const entry of anrufEinzelfirmaFromOptions) {
      if (!entry.number) continue;
      if ([...blockedOutboundNumbers].some((blocked) => normalizePhoneNumber(blocked) === normalizePhoneNumber(entry.number))) continue;
      if (!byNumber.has(entry.number)) {
        byNumber.set(entry.number, {
          number: entry.number,
          label: entry.label || entry.number,
        });
      }
    }

    return Array.from(byNumber.values());
  }, [managedPhoneNumbers, anrufEinzelfirmaFromOptions, blockedOutboundNumbers]);

  async function loadDashboard() {
    try {
      const [dashboardResponse, learningResponse] = await Promise.all([
        fetch("/api/reports", { cache: "no-store" }),
        fetch("/api/learning", { cache: "no-store" }),
      ]);
      if (!dashboardResponse.ok) throw new Error(`Reports konnten nicht geladen werden (HTTP ${dashboardResponse.status}).`);
      if (!learningResponse.ok) throw new Error(`Learning konnte nicht geladen werden (HTTP ${learningResponse.status}).`);

      const payload = (await dashboardResponse.json()) as DashboardData;
      const learningPayload = (await learningResponse.json()) as LearningResponse;

      setData(payload);
      setLearning(learningPayload);
      const nextDrafts = payload.topicPolicies.reduce<Record<string, TopicPolicyConfig>>((acc, script) => {
        acc[script.topic] = buildDraftFromPreset(script.topic, script);
        return acc;
      }, {});

      // Keep the settings area available even if one topic has no persisted script yet.
      for (const topic of TOPICS) {
        if (!nextDrafts[topic]) {
          nextDrafts[topic] = buildDraftFromPreset(topic);
        }
      }

      setDraftScripts(nextDrafts);
      setNotice(
        `Aktueller Stand: ${payload.metrics.appointments} Termin(e), ${payload.metrics.callbacksOpen} offene Wiedervorlage(n).`,
      );
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Dashboard konnte nicht geladen werden.");
    } finally {
      setLoading(false);
    }
  }

  const loadCampaignLists = useCallback(async () => {
    try {
      const response = await fetch("/api/campaigns/lists", { cache: "no-store" });
      const payload = (await response.json()) as { lists?: CampaignListSummary[] };
      if (response.ok) {
        const lists = payload.lists || [];
        setCampaignLists(lists);
        setRunningListIds((current) => {
          const next = new Set(current);
          for (const list of lists) {
            if (list.active) {
              next.add(list.listId);
            }
          }
          for (const listId of [...next]) {
            if (!lists.some((entry) => entry.listId === listId)) {
              next.delete(listId);
            }
          }
          return [...next];
        });
      } else {
        setNotice(`Kampagnenlisten konnten nicht geladen werden (HTTP ${response.status}).`);
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Kampagnenlisten konnten nicht geladen werden.");
    }
  }, []);

  const loadSessionAndAdminData = useCallback(async () => {
    try {
      const meResponse = await fetch("/api/auth/me", { cache: "no-store" });
      const mePayload = (await meResponse.json().catch(() => ({}))) as { user?: SessionUser };
      if (!meResponse.ok || !mePayload.user) return;

      setCurrentUser(mePayload.user);

    const voicesResponse = await fetch("/api/voices", { cache: "no-store" });
    const voicesPayload = (await voicesResponse.json().catch(() => ({}))) as {
      voices?: Array<{ id: string; name: string }>;
    };
    if (voicesResponse.ok) {
      setAvailableVoices(voicesPayload.voices || []);
    }

    const phoneResponse = await fetch("/api/admin/phone-numbers", { cache: "no-store" });
    const phonePayload = (await phoneResponse.json().catch(() => ({}))) as {
      phoneNumbers?: ManagedPhoneNumber[];
    };
    if (phoneResponse.ok) {
      setManagedPhoneNumbers(phonePayload.phoneNumbers || []);
    }

      if (mePayload.user.role === "master") {
        const usersResponse = await fetch("/api/admin/users", { cache: "no-store" });
        const usersPayload = (await usersResponse.json().catch(() => ({}))) as { users?: AdminUser[] };
        if (!usersResponse.ok) throw new Error(`Benutzer konnten nicht geladen werden (HTTP ${usersResponse.status}).`);
        const users = usersPayload.users || [];
        setAdminUsers(users);

        const topicGroups = await Promise.all(users
          .filter((user) => user.role === "user")
          .map(async (user): Promise<AdminUserCampaignTopics> => {
            const response = await fetch(`/api/topic-policies?userId=${encodeURIComponent(user.id)}`, { cache: "no-store" });
            const payload = (await response.json().catch(() => ({}))) as {
              topicPolicies?: TopicPolicyConfig[];
              error?: string;
            };
            if (!response.ok) {
              throw new Error(payload.error || `Themen von ${user.username} konnten nicht geladen werden (HTTP ${response.status}).`);
            }
            return {
              userId: user.id,
              username: user.username,
              realName: user.realName,
              topics: (payload.topicPolicies || []).filter((policy) => !DEFAULT_CAMPAIGN_TOPICS.has(policy.topic)),
            };
          }));
        setAdminUserCampaignTopics(topicGroups);
      } else {
        setAdminUserCampaignTopics([]);
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Kontodaten konnten nicht geladen werden.");
    }
  }, []);

  useEffect(() => {
    void loadDashboard();
    void loadCampaignLists();
    void loadSessionAndAdminData();
  }, [loadCampaignLists, loadSessionAndAdminData]);

  useEffect(() => {
    if (currentUser?.role !== "master" || activeView !== "overview") return;
    let cancelled = false;
    let requestInFlight = false;

    async function refreshOverview() {
      if (requestInFlight || document.visibilityState !== "visible") return;
      requestInFlight = true;
      try {
        const query = new URLSearchParams();
        if (selectedDashboardUserIds === null) {
          query.set("all", "1");
        } else {
          selectedDashboardUserIds.forEach((userId) => query.append("userId", userId));
        }
        const response = await fetch(`/api/analytics/overview?${query.toString()}`, { cache: "no-store" });
        const payload = await response.json().catch(() => ({})) as DashboardOverviewData & { error?: string };
        if (!response.ok) throw new Error(payload.error || `Übersicht konnte nicht geladen werden (HTTP ${response.status}).`);
        if (!cancelled) setDashboardOverviewData(payload);
      } catch (error) {
        if (!cancelled) setNotice(error instanceof Error ? error.message : "Teamübersicht konnte nicht geladen werden.");
      } finally {
        requestInFlight = false;
      }
    }

    void refreshOverview();
    const interval = window.setInterval(() => void refreshOverview(), 5_000);
    document.addEventListener("visibilitychange", refreshOverview);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refreshOverview);
    };
  }, [activeView, currentUser?.role, selectedDashboardUserIds]);

  useEffect(() => {
    let cancelled = false;

    async function refreshReports() {
      if (document.visibilityState !== "visible") return;

      try {
        const response = await fetch("/api/reports", { cache: "no-store" });
        if (!response.ok) return;

        const payload = (await response.json()) as DashboardData;
        if (!cancelled) {
          setData(payload);
        }
      } catch {
        // The next polling cycle retries without interrupting the current workflow.
      }
    }

    const interval = window.setInterval(() => void refreshReports(), 5_000);
    const handleVisibilityChange = () => void refreshReports();
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  useEffect(() => {
    if (!currentUser || currentUser.role !== "master") return;
    if (newPhoneUserId) return;
    const firstUser = adminUsers.find((entry) => entry.role === "user") || adminUsers[0];
    if (firstUser?.id) {
      setNewPhoneUserId(firstUser.id);
    }
  }, [adminUsers, currentUser, newPhoneUserId]);

  useEffect(() => {
    void (async () => {
      try {
        const response = await fetch("/api/telnyx/call-options", { cache: "no-store" });
        const payload = (await response.json()) as {
          fromOptions?: Array<{ id?: string; number: string; label: string }>;
          defaultFrom?: string;
        };

        if (!response.ok) {
          return;
        }

        const fromOptions = payload.fromOptions || [];
        setAnrufEinzelfirmaFromOptions(fromOptions);
        setAnrufEinzelfirmaFrom(payload.defaultFrom || fromOptions[0]?.number || "");
      } catch {
        // Optional UI data; keep call form usable even if this fetch fails.
      }
    })();
  }, []);

  function downloadSampleCsv() {
    const blob = new Blob([SAMPLE_CSV], { type: "text/csv;charset=utf-8;" });
    const href = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = href;
    link.download = "gloria-muster-import.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(href);
  }

  async function handleCsvImport() {
    setBusy(true);

    try {
      const response = await fetch("/api/campaigns/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          csvText,
          listName: importListName.trim() || undefined,
        }),
      });
      const payload = (await response.json()) as {
        imported?: number;
        error?: string;
        listName?: string;
      };

      if (!response.ok) {
        throw new Error(payload.error || "CSV konnte nicht importiert werden.");
      }

      setNotice(`Liste "${payload.listName || importListName || "Import"}" importiert: ${payload.imported ?? 0} neue Firmen in Gloria geladen.`);
      await loadDashboard();
      await loadCampaignLists();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Import fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  async function handleFileImport() {
    if (!importFile) {
      setNotice("Bitte zuerst eine CSV- oder Excel-Datei auswählen.");
      return;
    }

    setBusy(true);
    setNotice(`Dateiimport läuft (${importFile.name}) ...`);

    let timeout: ReturnType<typeof setTimeout> | undefined;

    try {
      const formData = new FormData();
      formData.set("file", importFile);
      formData.set("listName", importListName.trim() || importFile.name.replace(/\.[^.]+$/, ""));
      if (importTopic && importTopic !== "") {
        formData.set("topic", importTopic);
      }

      const controller = new AbortController();
      timeout = setTimeout(() => controller.abort(), 45_000);

      const response = await fetch("/api/campaigns/import", {
        method: "POST",
        body: formData,
        credentials: "same-origin",
        signal: controller.signal,
      });

      if (timeout) {
        clearTimeout(timeout);
      }

      const raw = await response.text();
      const payload = ((() => {
        try {
          return JSON.parse(raw) as {
            imported?: number;
            error?: string;
            listName?: string;
          };
        } catch {
          return {} as {
            imported?: number;
            error?: string;
            listName?: string;
          };
        }
      })()) as {
        imported?: number;
        error?: string;
        listName?: string;
      };

      if (!response.ok) {
        throw new Error(payload.error || raw || "Datei konnte nicht importiert werden.");
      }

      setNotice(`Liste "${payload.listName || importListName || importFile.name}" importiert: ${payload.imported ?? 0} neue Firmen in Gloria geladen.`);
      setImportFile(null);
      await loadDashboard();
      await loadCampaignLists();
    } catch (error) {
      setNotice(
        error instanceof Error
          ? error.message
          : "Dateiimport fehlgeschlagen.",
      );
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
      setBusy(false);
    }
  }

  async function controlCampaignList(listId: string, action: "start" | "stop" | "delete") {
    if (action === "delete") {
      const confirmed = confirm("Moechten Sie diese Liste wirklich loeschen? Alle zugehoerigen Firmen werden entfernt.");
      if (!confirmed) {
        return;
      }
    }

    setBusy(true);
    try {
      const response = await fetch("/api/campaigns/lists", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, listId }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        lists?: CampaignListSummary[];
        error?: string;
      };

      if (!response.ok) {
        throw new Error(payload.error || "Liste konnte nicht aktualisiert werden.");
      }

      setCampaignLists(payload.lists || []);
      if (action === "start") {
        setRunningListIds((current) => (current.includes(listId) ? current : [...current, listId]));
        setNotice("Liste wurde gestartet. Erster Anrufversuch wird ausgelöst ...");

        const runResponse = await fetch("/api/campaigns/lists", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "run", listId }),
        });
        const runPayload = (await runResponse.json().catch(() => ({}))) as CampaignRunPayload & {
          lists?: CampaignListSummary[];
        };

        if (!runResponse.ok) {
          throw new Error(runPayload.error || "Erster Anrufversuch konnte nicht gestartet werden.");
        }

        if (Array.isArray(runPayload.lists)) {
          setCampaignLists(runPayload.lists);
        }

        if (runPayload.dialed && runPayload.call?.sid) {
          setNotice(
            `Anruf gestartet (${runPayload.call.company || "Firma"}, ${runPayload.call.to || "-"}, SID: ${runPayload.call.sid}).`,
          );
        } else if (runPayload.completed) {
          setNotice("Liste ist abgearbeitet und wurde automatisch gestoppt.");
        } else if (runPayload.skipped) {
          setNotice(`Anruf übersprungen: ${describeRunReason(runPayload.reason)}.`);
        }
      } else if (action === "stop") {
        setRunningListIds((current) => current.filter((id) => id !== listId));
        setNotice("Liste wurde gestoppt.");
      } else {
        setRunningListIds((current) => current.filter((id) => id !== listId));
        setNotice("Liste wurde geloescht.");
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Aktion fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const activeLists = campaignLists.filter((list) => list.active);

    if (activeLists.length === 0) {
      return;
    }

    const timer = setInterval(() => {
      void (async () => {
        for (const list of activeLists) {
          const response = await fetch("/api/campaigns/lists", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "run", listId: list.listId }),
          }).catch(() => undefined);

          if (!response) {
            continue;
          }

          const payload = (await response.json().catch(() => ({}))) as CampaignRunPayload;

          if (!response.ok) {
            setNotice(
              payload.error
                ? `Anruffehler in Liste "${list.listName}": ${payload.error}`
                : `Anruffehler in Liste "${list.listName}".`,
            );
            continue;
          }

          if (payload.dialed && payload.call?.sid) {
            setNotice(
              `Anruf läuft: ${payload.call.company || list.listName} (${payload.call.to || "-"}) · SID ${payload.call.sid}`,
            );
          } else if (payload.skipped && payload.reason && payload.reason !== "list_not_active") {
            setNotice(`Liste "${list.listName}": ${describeRunReason(payload.reason)}.`);
          }
        }
        await loadCampaignLists();
        await loadDashboard();
      })();
    }, 15000);

    return () => clearInterval(timer);
  }, [campaignLists, loadCampaignLists]);

  async function applyLearning(topic: Topic) {
    const confirmed = confirm(
      `Möchten Sie die vorgeschlagenen Optimierungen für "${topic}" übernehmen?`,
    );

    if (!confirmed) {
      return;
    }

    setBusy(true);

    try {
      const response = await fetch("/api/learning", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic }),
      });
      const payload = (await response.json()) as { error?: string };

      if (!response.ok) {
        throw new Error(payload.error || "Optimierung konnte nicht angewendet werden.");
      }

      setNotice(`Gloria hat die Kampagne ${topic} anhand der Gesprächsreports optimiert.`);
      await loadDashboard();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Selbstoptimierung fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  async function optimizeWithAI(topic: Topic) {
    setBusy(true);
    try {
      const previewRes = await fetch("/api/learning/optimize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic }),
      });
      const preview = (await previewRes.json()) as {
        error?: string;
        optimized?: {
          topicSummary: string;
          behavior: string;
          conversationGuardrails: string;
          requiredQuestions: string;
          rationale: string[];
          source: string;
        };
      };
      if (!previewRes.ok || !preview.optimized) {
        throw new Error(preview.error || "Vorschau fehlgeschlagen.");
      }
      const opt = preview.optimized;
      const rationale = opt.rationale.length ? `\n\nBegruendung:\n- ${opt.rationale.join("\n- ")}` : "";
      const confirmed = confirm(
        `KI-Optimierung fuer "${topic}" (${opt.source}):\n\n` +
          `Thema & Nutzen: ${opt.topicSummary.slice(0, 180)}${opt.topicSummary.length > 180 ? "..." : ""}\n\n` +
          `Verhalten & Ton: ${opt.behavior.slice(0, 180)}${opt.behavior.length > 180 ? "..." : ""}` +
          rationale +
          "\n\nIn die Kampagne uebernehmen?",
      );
      if (!confirmed) {
        setNotice("Optimierung verworfen.");
        return;
      }
      const applyRes = await fetch("/api/learning/optimize?apply=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic }),
      });
      const applied = (await applyRes.json()) as { error?: string };
      if (!applyRes.ok) throw new Error(applied.error || "Uebernahme fehlgeschlagen.");
      setNotice(`KI-Optimierung fuer die Kampagne ${topic} gespeichert (${opt.source}).`);
      await loadDashboard();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "KI-Optimierung fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  async function persistPlaybookDraft(draft: TopicPolicyConfig) {
    const requestPayload = {
      id: draft.id,
      topic: draft.topic,
      callObjective: draft.callObjective || "",
      targetAudience: draft.targetAudience || "",
      productConcept: draft.productConcept || "",
      greetingStyle: draft.greetingStyle === "plain" ? "plain" : "icebreaker",
      icebreakerText: draft.icebreakerText?.trim() || DEFAULT_ICEBREAKER,
      speakingStyle: draft.speakingStyle ?? "",
      topicSummary: draft.topicSummary || "",
      behavior: draft.behavior || "",
      conversationGuardrails: draft.conversationGuardrails || "",
      requiredQuestions: draft.requiredQuestions || "",
      preparationQuestions: draft.preparationQuestions || draft.pkvHealthQuestions || "",
      knowledgeSources: draft.knowledgeSources || [],
      exampleSentences: draft.exampleSentences || "",
      gatekeeperTask: draft.gatekeeperTask || "",
      gatekeeperBehavior: draft.gatekeeperBehavior || "",
      receptionTopicReason: draft.receptionTopicReason || "",
      decisionMakerTask: draft.decisionMakerTask || "",
      decisionMakerBehavior: draft.decisionMakerBehavior || "",
      decisionMakerContext: draft.decisionMakerContext || "",
      appointmentGoal: draft.appointmentGoal || "",
      greetingGatekeeper: draft.greetingGatekeeper || "",
      greetingDecisionMaker: draft.greetingDecisionMaker || "",
      reasonForCall: draft.reasonForCall || "",
      relevanceQuestion: draft.relevanceQuestion || "",
      contributionQuestion: draft.contributionQuestion || "",
      projectionText: draft.projectionText || "",
      requiredData: draft.requiredData || "",
      knowledge: draft.knowledge || "",
      proofPoints: draft.proofPoints || "",
      objectionResponses: draft.objectionResponses || "",
      transferHandling: draft.transferHandling || "",
      opener: draft.opener || "",
      discovery: draft.discovery || "",
      objectionHandling: draft.objectionHandling || "",
      close: draft.close || "",
      aiKeyInfo: draft.aiKeyInfo || "",
      consentPrompt: draft.consentPrompt || "",
      pkvHealthIntro: draft.pkvHealthIntro || "",
      pkvHealthQuestions: draft.pkvHealthQuestions || "",
      problemBuildup: draft.problemBuildup || "",
      conceptTransition: draft.conceptTransition || "",
      appointmentConfirmation: draft.appointmentConfirmation || "",
      availableAppointmentSlots: draft.availableAppointmentSlots || "",
    };

    const response = await fetch("/api/topic-policies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestPayload),
    });
    const payload = (await response.json()) as {
      error?: string;
      storageMode?: "postgres" | "file";
    };

    if (!response.ok) {
      throw new Error(payload.error || "Kampagne konnte nicht gespeichert werden.");
    }

    return payload;
  }

  async function runReview(field: ReviewField) {
    const topic = detailTopic;
    const draft = draftScripts[topic];
    const text = (field === "preparationQuestions" ? draft?.preparationQuestions ?? draft?.pkvHealthQuestions : draft?.[field]) ?? "";
    if (!text.trim()) {
      setNotice("Bitte zuerst einen Text eingeben, den Gloria prüfen soll.");
      return;
    }
    setReviewLoading(field);
    try {
      const response = await fetch("/api/topic-policies/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic, field, text }),
      });
      const payload = (await response.json()) as { suggestions?: Array<Omit<ReviewSuggestion, "status">>; error?: string };
      if (!response.ok) throw new Error(payload.error || "Die Prüfung ist fehlgeschlagen.");
      const suggestions = (payload.suggestions || []).map((entry) => ({ ...entry, status: "offen" as const }));
      if (suggestions.length === 0) {
        setNotice(`${REVIEW_FIELD_LABELS[field]}: Gloria sieht keinen Verbesserungsbedarf.`);
      } else {
        setReview({ topic, field, suggestions });
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Die Prüfung ist fehlgeschlagen.");
    } finally {
      setReviewLoading(null);
    }
  }

  function decideSuggestion(index: number, accept: boolean) {
    if (!review) return;
    const suggestion = review.suggestions[index];
    if (accept) {
      const draft = draftScripts[review.topic];
      const current = (review.field === "preparationQuestions" ? draft?.preparationQuestions ?? draft?.pkvHealthQuestions : draft?.[review.field]) ?? "";
      if (!current.includes(suggestion.quote)) {
        setNotice("Diese Stelle wurde im Text bereits geändert und kann nicht mehr ersetzt werden.");
        return;
      }
      const next = current.replace(suggestion.quote, () => suggestion.replacement).replace(/\n{3,}/g, "\n\n").trim();
      const versionKey = `${review.topic}::${review.field}`;
      setLastCampaignVersions((versions) => ({ ...versions, [versionKey]: current }));
      setDraftScripts((drafts) => ({ ...drafts, [review.topic]: { ...drafts[review.topic], [review.field]: next } }));
    }
    setReview({
      ...review,
      suggestions: review.suggestions.map((entry, i) => i === index ? { ...entry, status: accept ? "übernommen" : "verworfen" } : entry),
    });
  }

  function restoreCampaignField(topic: Topic, field: CampaignVersionField) {
    const versionKey = `${topic}::${field}`;
    const previous = lastCampaignVersions[versionKey];
    if (previous === undefined) return;

    setDraftScripts((drafts) => ({ ...drafts, [topic]: { ...drafts[topic], [field]: previous } }));
    setLastCampaignVersions((versions) => {
      const next = { ...versions };
      delete next[versionKey];
      return next;
    });
    setNotice("Letzte Version wiederhergestellt. Zum Übernehmen die Kampagne speichern.");
  }

  function renderReviewButton(field: ReviewField) {
    if (sharedCampaignReadOnly) return null;
    const versionKey = `${detailTopic}::${field}`;
    return (
      <div className="playbook-action-row">
        <button type="button" className="btn" disabled={busy || reviewLoading !== null} onClick={() => void runReview(field)}>
          {reviewLoading === field ? "Gloria prüft …" : "Text prüfen & Verbesserungen vorschlagen"}
        </button>
        <button
          type="button"
          className="btn playbook-reset"
          disabled={busy || reviewLoading !== null || lastCampaignVersions[versionKey] === undefined}
          title="Den Text vor der letzten übernommenen Verbesserung wiederherstellen."
          onClick={() => restoreCampaignField(detailTopic, field)}
        >
          Zurücksetzen
        </button>
      </div>
    );
  }

  function renderHighlightedQuote(field: ReviewField, topic: Topic, quote: string) {
    const draft = draftScripts[topic];
    const text = (field === "preparationQuestions" ? draft?.preparationQuestions ?? draft?.pkvHealthQuestions : draft?.[field]) ?? "";
    const index = text.indexOf(quote);
    if (index < 0) return <mark>{quote}</mark>;
    const lineStart = text.lastIndexOf("\n", index) + 1;
    const lineEndRaw = text.indexOf("\n", index + quote.length);
    const lineEnd = lineEndRaw < 0 ? text.length : lineEndRaw;
    return (
      <>
        {text.slice(lineStart, index)}<mark>{quote}</mark>{text.slice(index + quote.length, lineEnd)}
      </>
    );
  }

  async function submitTicket() {
    if (!reportTicketTarget) return;
    if (ticketNote.trim().length < 5) {
      setNotice("Bitte kurz schildern, was bei diesem Report nicht passt.");
      return;
    }
    setBusy(true);
    try {
      const response = await fetch("/api/tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reportId: reportTicketTarget.id, note: ticketNote }),
      });
      const payload = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(payload.error || "Meldung fehlgeschlagen.");
      setNotice("Der Report wurde dem Master gemeldet. Vielen Dank!");
      setReportTicketTarget(null);
      setTicketNote("");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Meldung fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  const loadTickets = useCallback(async () => {
    try {
      const response = await fetch("/api/tickets", { cache: "no-store" });
      const payload = (await response.json()) as { tickets?: ReportTicket[]; error?: string };
      if (!response.ok) throw new Error(payload.error || "Tickets konnten nicht geladen werden.");
      setTickets(payload.tickets || []);
      setTicketsError(null);
    } catch (error) {
      setTicketsError(error instanceof Error ? error.message : "Tickets konnten nicht geladen werden.");
    }
  }, []);

  useEffect(() => {
    if (activeView === "tickets" && currentUser) void loadTickets();
  }, [activeView, currentUser, loadTickets]);

  async function updateTicket(id: string, patch: { status?: ReportTicket["status"]; masterNote?: string }) {
    const response = await fetch("/api/tickets", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, ...patch }),
    });
    if (!response.ok) {
      setNotice("Ticket konnte nicht aktualisiert werden.");
      return;
    }
    await loadTickets();
  }

  async function removeTicket(id: string) {
    if (!confirm("Ticket wirklich löschen?")) return;
    const response = await fetch(`/api/tickets?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!response.ok) {
      setNotice("Ticket konnte nicht gelöscht werden.");
      return;
    }
    await loadTickets();
  }

  async function generateIcebreaker(topic: Topic) {
    const draft = draftScripts[topic];
    const previous = draft?.icebreakerText ?? DEFAULT_ICEBREAKER;
    setBusy(true);
    try {
      const response = await fetch("/api/topic-policies/icebreaker", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic, current: draft?.icebreakerText ?? DEFAULT_ICEBREAKER }),
      });
      const payload = (await response.json()) as { icebreaker?: string; error?: string };
      if (!response.ok || !payload.icebreaker) {
        throw new Error(payload.error || "Eisbrecher konnte nicht erstellt werden.");
      }
      const icebreaker = payload.icebreaker;
      setLastCampaignVersions((versions) => ({ ...versions, [`${topic}::icebreakerText`]: previous }));
      setDraftScripts((current) => ({ ...current, [topic]: { ...current[topic], icebreakerText: icebreaker } }));
      setNotice("Neuer Eisbrecher eingefügt. Zum Übernehmen die Kampagne speichern.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Eisbrecher konnte nicht erstellt werden.");
    } finally {
      setBusy(false);
    }
  }

  async function saveScript(topic: Topic) {
    const draft = draftScripts[topic];

    if (!draft) {
      return;
    }

    setBusy(true);
    setSaveStatus(null);

    try {
      const payload = await persistPlaybookDraft(draft);
      setNotice(
        `Kampagne ${topic} gespeichert und für Gloria übernommen. Gespeichert in ${payload.storageMode === "postgres" ? "PostgreSQL" : "Datei-Fallback"}.`,
      );
      setSaveStatus({
        type: "success",
        message: `Kampagne gespeichert (${payload.storageMode === "postgres" ? "PostgreSQL" : "Datei-Fallback"}).`,
      });
      await loadDashboard();
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Kampagne speichern fehlgeschlagen.";
      setNotice(errorMessage);
      setSaveStatus({ type: "error", message: errorMessage });
    } finally {
      setBusy(false);
    }
  }

  async function copyCampaign() {
    if (!copyCampaignSource || !copyCampaignName.trim()) return;
    setBusy(true);
    try {
      const response = await fetch("/api/topic-policies/copy", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceTopic: copyCampaignSource, topic: copyCampaignName.trim() }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Kampagne konnte nicht kopiert werden.");
      await loadDashboard();
      setDetailTopic(payload.topicPolicy.topic);
      setCopyCampaignSource(null);
      setCopyCampaignName("");
      setNotice(`Persönliche Kampagne „${payload.topicPolicy.topic}“ angelegt.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Kampagne konnte nicht kopiert werden.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteCampaignTopic(topic: Topic) {
    if ((TOPICS as readonly string[]).includes(topic)) return;
    if (!window.confirm(`Kampagne "${topic}" wirklich löschen? Der Gesprächsleitfaden wird entfernt; Kontakte und Anrufreports bleiben erhalten.`)) {
      return;
    }

    setBusy(true);
    setSaveStatus(null);
    try {
      const isPersisted = data.topicPolicies.some((policy) => policy.topic === topic);
      if (isPersisted) {
        const response = await fetch("/api/topic-policies", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ topic }),
        });
        const payload = (await response.json()) as { error?: string };
        if (!response.ok) {
          throw new Error(payload.error || "Kampagne konnte nicht gelöscht werden.");
        }
      }

      setDraftScripts((current) => Object.fromEntries(
        Object.entries(current).filter(([entry]) => entry !== topic),
      ));
      if (isPersisted) {
        setData((current) => ({
          ...current,
          topicPolicies: current.topicPolicies.filter((policy) => policy.topic !== topic),
        }));
      }
      const nextTopic = campaignEditorTopicGroups.flatMap((group) => group.topics).find((entry) => entry !== topic)
        || TOPICS[0];
      setDetailTopic(nextTopic);
      setNotice(`Kampagne "${topic}" gelöscht. Kontakte und Anrufreports wurden beibehalten.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Kampagne konnte nicht gelöscht werden.";
      setNotice(message);
      setSaveStatus({ type: "error", message });
    } finally {
      setBusy(false);
    }
  }

  async function applyRecommendedPlaybooksToAccount() {
    const availableTopics = Array.from(
      new Set(
        (currentUserAllowedTopics.length
          ? currentUserAllowedTopics
          : [...(currentUser?.role === "master" ? TOPICS : []), ...Object.keys(draftScripts)])
          .map((topic) => topic.trim())
          .filter((topic) => Boolean(topic) && (currentUser?.role === "master" || !isSharedCampaignTopic(topic) || currentUserAllowedTopics.includes(topic))),
      ),
    );

    if (availableTopics.length === 0) {
      setNotice("Es wurden keine Topic-Policy-Themen für dieses Konto gefunden.");
      return;
    }

    setBusy(true);
    setSaveStatus(null);

    try {
      const nextDrafts = { ...draftScripts };
      let lastStorageMode: "postgres" | "file" = "file";

      for (const topic of availableTopics) {
        const nextDraft = buildRecommendedAccountDraft(topic, nextDrafts[topic]);
        nextDrafts[topic] = nextDraft;
        const payload = await persistPlaybookDraft(nextDraft);
        lastStorageMode = payload.storageMode || lastStorageMode;
      }

      setDraftScripts(nextDrafts);
      setNotice(
        `Empfohlene Gloria-Standards für ${availableTopics.length} Thema/Themen auf dieses Konto übernommen (${lastStorageMode === "postgres" ? "PostgreSQL" : "Datei-Fallback"}).`,
      );
      setSaveStatus({
        type: "success",
        message: `Empfohlene Standards fuer ${availableTopics.length} Thema/Themen gespeichert.`,
      });
      await loadDashboard();
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Empfohlene Standards konnten nicht gespeichert werden.";
      setNotice(errorMessage);
      setSaveStatus({ type: "error", message: errorMessage });
    } finally {
      setBusy(false);
    }
  }

  async function handleAddNewTopic() {
    const topic = newTopicInput.trim();
    if (!topic || busy) return;
    const existingTopic = Object.keys(draftScripts).find(
      (entry) => normalizeTopicKey(entry) === normalizeTopicKey(topic),
    );
    if (existingTopic) {
      setDetailTopic(existingTopic as Topic);
      setNewTopicInput("");
      setShowNewTopicForm(false);
      return;
    }
    const draft = buildNewCampaignDraft(topic);
    setBusy(true);
    setSaveStatus(null);
    try {
      const payload = await persistPlaybookDraft(draft);
      setDraftScripts((current) => ({ ...current, [topic]: draft }));
      await loadDashboard();
      setDetailTopic(topic);
      setNewTopicInput("");
      setShowNewTopicForm(false);
      const message = `Kampagne "${topic}" dauerhaft angelegt (${payload.storageMode === "postgres" ? "PostgreSQL" : "Datei-Fallback"}). ${draft.callObjective ? "Der Leitfaden ist vorausgefüllt." : "Bitte ergänzen Sie den Gesprächsauftrag und speichern Sie den Leitfaden."}`;
      setNotice(message);
      setSaveStatus({ type: "success", message });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Kampagne konnte nicht angelegt werden.";
      setNotice(message);
      setSaveStatus({ type: "error", message });
    } finally {
      setBusy(false);
    }
  }

  async function startAnrufEinzelfirma() {
    if (!anrufEinzelfirmaTarget.trim()) {
      setNotice("Bitte zuerst eine Zielnummer im internationalen Format eingeben, z. B. +492339123456.");
      return;
    }

    setBusy(true);

    try {
      const selectedFrom = anrufEinzelfirmaFromOptions.find((option) => option.number === anrufEinzelfirmaFrom);
      const response = await fetch("/api/telnyx/test-call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to: anrufEinzelfirmaTarget,
          company: anrufEinzelfirmaCompany,
          contactName: anrufEinzelfirmaContactName,
          topic: anrufEinzelfirmaTopic,
          from: anrufEinzelfirmaFrom || undefined,
          phoneNumberId: selectedFrom?.id,
        }),
      });

      const payload = (await response.json()) as {
        error?: string;
        sid?: string;
        message?: string;
      };

      if (!response.ok) {
        throw new Error(payload.error || "Manueller Firmenkundenanruf konnte nicht gestartet werden.");
      }

      setNotice(`${payload.message || "Anruf gestartet."} SID: ${payload.sid || "-"}`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Anruf fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  async function startPrivateCustomerCall() {
    if (!selectedPrivateCustomer || !privateCustomerPhone) {
      setNotice("Bitte wählen Sie einen Privatkunden mit gespeicherter Telefonnummer aus.");
      return;
    }

    setBusy(true);
    try {
      const selectedFrom = anrufEinzelfirmaFromOptions.find((option) => option.number === anrufEinzelfirmaFrom);
      const response = await fetch("/api/telnyx/test-call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          privateCustomerLeadId: selectedPrivateCustomer.id,
          to: privateCustomerPhone,
          topic: anrufEinzelfirmaTopic,
          from: anrufEinzelfirmaFrom || undefined,
          phoneNumberId: selectedFrom?.id,
        }),
      });
      const payload = (await response.json()) as { error?: string; sid?: string; message?: string };
      if (!response.ok) {
        throw new Error(payload.error || "Privatkundenanruf konnte nicht gestartet werden.");
      }

      setNotice(`${payload.message || "Privatkundenanruf gestartet."}${payload.sid ? ` SID: ${payload.sid}` : ""}`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Privatkundenanruf fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  async function startCompanyCustomerCall() {
    if (!selectedCompanyCustomer || !companyCustomerPhone) {
      setNotice("Bitte wählen Sie einen Firmenkunden mit gespeicherter Telefonnummer aus.");
      return;
    }

    setBusy(true);
    try {
      const selectedFrom = anrufEinzelfirmaFromOptions.find((option) => option.number === anrufEinzelfirmaFrom);
      const response = await fetch("/api/telnyx/test-call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          companyCustomerLeadId: selectedCompanyCustomer.id,
          to: companyCustomerPhone,
          topic: anrufEinzelfirmaTopic,
          from: anrufEinzelfirmaFrom || undefined,
          phoneNumberId: selectedFrom?.id,
        }),
      });
      const payload = (await response.json()) as { error?: string; sid?: string; message?: string };
      if (!response.ok) {
        throw new Error(payload.error || "Firmenkundenanruf konnte nicht gestartet werden.");
      }

      setNotice(`${payload.message || "Firmenkundenanruf gestartet."}${payload.sid ? ` SID: ${payload.sid}` : ""}`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Firmenkundenanruf fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteReport(reportId: string) {
    if (!confirm("Report wirklich komplett löschen? Er wird auch aus einer zugehörigen CRM-Historie entfernt. Diese Aktion kann nicht rückgängig gemacht werden.")) {
      return;
    }

    setBusy(true);

    try {
      const response = await fetch(
        `/api/reports?reportId=${encodeURIComponent(reportId)}`,
        { method: "DELETE" },
      );

      if (!response.ok) {
        throw new Error("Report konnte nicht gelöscht werden.");
      }

      setNotice("Report erfolgreich gelöscht.");
      setSelectedReport(null);
      await loadDashboard();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Löschen fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteAllReports() {
    if (
      !confirm(
        "Wirklich alle manuellen Gesprächsreports unwiderruflich löschen? CRM-Anrufe bleiben erhalten.",
      )
    ) {
      return;
    }
    if (
      !confirm(
        "Letzte Sicherheitsabfrage: Diese Aktion kann nicht rückgängig gemacht werden. Fortfahren?",
      )
    ) {
      return;
    }

    setBusy(true);

    try {
      const response = await fetch(`/api/reports?all=1&source=manual`, { method: "DELETE" });
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        deletedReports?: number;
      };

      if (!response.ok) {
        throw new Error(payload.error || "Reports konnten nicht gelöscht werden.");
      }

      setSelectedReport(null);
      setNotice(`Manuelle Gesprächsreports gelöscht (${payload.deletedReports ?? 0} Reports entfernt). CRM-Anrufe bleiben erhalten.`);
      await loadDashboard();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Löschen fehlgeschlagen.");
    } finally {
      setBusy(false);
    }

  }

  async function updateManualCallback(entry: CrmCalendarEntry, at?: string) {
    setBusy(true);
    try {
      const response = await fetch("/api/reports", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leadId: entry.leadId, nextCallAt: at ? new Date(at).toISOString() : "" }),
      });
      const payload = await response.json() as { error?: string; lead?: DashboardData["leads"][number] };
      if (!response.ok || !payload.lead) throw new Error(payload.error || "Wiedervorlage konnte nicht gespeichert werden.");
      const updatedLead = payload.lead;
      setData((current) => ({ ...current, leads: current.leads.map((lead) => lead.id === updatedLead.id ? updatedLead : lead) }));
      setManualCallbackDraft(null);
      setNotice(at ? "Manuelle Wiedervorlage verschoben." : "Manuelle Wiedervorlage erledigt.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Wiedervorlage konnte nicht gespeichert werden.");
    } finally {
      setBusy(false);
    }
  }

  function openDisclosure(id: string) {
    const section = document.getElementById(id);
    if (section instanceof HTMLDetailsElement) section.open = true;
    let parent = section?.parentElement;
    while (parent) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
      parent = parent.parentElement;
    }
    section?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function createUserByAdmin() {
    if (!newUsername || !newPassword || !newRealName || !newCompanyName) {
      setNotice("Bitte alle Pflichtfelder für den Benutzer angeben.");
      return;
    }
    if (newRole === "user" && !newAllPlaybookTopics && newAllowedPlaybookTopics.length === 0) {
      setNotice("Wählen Sie mindestens ein Kampagnenthema aus oder geben Sie alle Themen frei.");
      return;
    }

    setBusy(true);
    try {
      const response = await fetch("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: newUsername,
          password: newPassword,
          realName: newRealName,
          companyName: newCompanyName,
          address: newAddress,
          email: newEmail,
          realPhone: newRealPhone,
          gesellschaft: newGesellschaft,
          role: newRole,
          allowedPlaybookTopics: newRole === "master" || newAllPlaybookTopics ? [] : newAllowedPlaybookTopics,
          canCallPrivateCustomers: newRole === "user" && newCanCallPrivateCustomers,
        }),
      });

      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        throw new Error(payload.error || "Benutzer konnte nicht erstellt werden.");
      }

      setNewUsername("");
      setNewPassword("");
      setNewRealName("");
      setNewCompanyName("");
      setNewAddress("");
      setNewEmail("");
      setNewRealPhone("");
      setNewGesellschaft("");
      setNewRole("user");
      setNewAllPlaybookTopics(true);
      setNewAllowedPlaybookTopics([]);
      setNewCanCallPrivateCustomers(false);
      setNotice("Benutzer erfolgreich erstellt.");
      await loadSessionAndAdminData();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Benutzer konnte nicht erstellt werden.");
    } finally {
      setBusy(false);
    }
  }

  async function createPhoneByAdmin() {
    if (!newPhoneUserId || !newPhoneNumber || !newPhoneLabel) {
      setNotice("Bitte User, Nummer und Label angeben.");
      return;
    }

    setBusy(true);
    try {
      const response = await fetch("/api/admin/phone-numbers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: newPhoneUserId,
          phoneNumber: newPhoneNumber,
          label: newPhoneLabel,
          active: true,
        }),
      });

      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        throw new Error(payload.error || "Rufnummer konnte nicht gespeichert werden.");
      }

      setNewPhoneNumber("");
      setNewPhoneLabel("");
      setNotice("Rufnummer gespeichert.");
      await loadSessionAndAdminData();
      await loadDashboard();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Rufnummer konnte nicht gespeichert werden.");
    } finally {
      setBusy(false);
    }
  }

  async function deletePhoneByAdmin(id: string, number: string) {
    if (!confirm(`Rufnummer ${number} wirklich löschen?`)) {
      return;
    }

    setBusy(true);
    try {
      const response = await fetch(`/api/admin/phone-numbers?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        throw new Error(payload.error || "Rufnummer konnte nicht gelöscht werden.");
      }

      setNotice(`Rufnummer ${number} gelöscht.`);
      await loadSessionAndAdminData();
      await loadDashboard();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Rufnummer konnte nicht gelöscht werden.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteUserByAdmin(userId: string, username: string) {
    if (currentUser?.id === userId) {
      setNotice("Der aktuell angemeldete Master-Benutzer kann hier nicht gelöscht werden.");
      return;
    }

    const confirmed = confirm(`Benutzer \"${username}\" wirklich löschen?`);
    if (!confirmed) {
      return;
    }

    setBusy(true);
    try {
      const response = await fetch(`/api/admin/users/${encodeURIComponent(userId)}`, {
        method: "DELETE",
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };

      if (!response.ok) {
        throw new Error(payload.error || "Benutzer konnte nicht gelöscht werden.");
      }

      setNotice(`Benutzer \"${username}\" wurde gelöscht.`);
      await loadSessionAndAdminData();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Benutzer konnte nicht gelöscht werden.");
    } finally {
      setBusy(false);
    }
  }

  async function resetUserPassword(userId: string, username: string) {
    const next = window.prompt(`Neues Passwort fuer "${username}":`);
    if (!next || next.trim().length < 6) {
      if (next !== null) setNotice("Passwort muss mindestens 6 Zeichen haben.");
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(`/api/admin/users/${encodeURIComponent(userId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: next }),
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(payload.error || "Passwort-Reset fehlgeschlagen.");
      setNotice(`Passwort fuer "${username}" gesetzt.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Passwort-Reset fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  async function toggleUserRole(userId: string, username: string, current: "master" | "user") {
    if (currentUser?.id === userId) {
      setNotice("Eigene Rolle kann nicht geaendert werden.");
      return;
    }
    const target: "master" | "user" = current === "master" ? "user" : "master";
    if (!confirm(`Rolle von "${username}" auf "${target}" setzen?`)) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/admin/users/${encodeURIComponent(userId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: target }),
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(payload.error || "Rolle konnte nicht geaendert werden.");
      setNotice(`Rolle fuer "${username}" ist jetzt "${target}".`);
      await loadSessionAndAdminData();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Rolle konnte nicht geaendert werden.");
    } finally {
      setBusy(false);
    }
  }

  function startEditUser(user: AdminUser) {
    const phone = user.phoneNumbers?.[0];
    setEditingUserId(user.id);
    setEditDraft({
      username: user.username,
      realName: user.realName,
      companyName: user.companyName,
      address: user.address || "",
      email: user.email || "",
      realPhone: user.realPhone || "",
      gesellschaft: user.gesellschaft || "",
      introCompanyPhrase: user.introCompanyPhrase || "",
      dataSourceStatement: user.dataSourceStatement || "",
      role: user.role,
      password: "",
      assignedPhone: phone?.phoneNumber || "",
      assignedLabel: phone?.label || "",
      selectedVoiceId: user.selectedVoiceId || "",
      allowedPlaybookTopics: user.allowedPlaybookTopics || [],
      allPlaybookTopics: user.role === "master" || !user.allowedPlaybookTopics?.length,
      canCallPrivateCustomers: user.canCallPrivateCustomers === true,
    });
  }

  function cancelEditUser() {
    setEditingUserId(null);
    setEditDraft(null);
  }

  async function saveEditUser(user: AdminUser) {
    if (!editDraft) return;
    if (editDraft.password && editDraft.password.length < 6) {
      setNotice("Passwort muss mindestens 6 Zeichen haben.");
      return;
    }
    if (editDraft.role === "user" && !editDraft.allPlaybookTopics && editDraft.allowedPlaybookTopics.length === 0) {
      setNotice("Wählen Sie mindestens ein Kampagnenthema aus oder geben Sie alle Themen frei.");
      return;
    }

    setBusy(true);
    try {
      const userPayload: Record<string, unknown> = {
        username: editDraft.username,
        realName: editDraft.realName,
        companyName: editDraft.companyName,
        address: editDraft.address,
        email: editDraft.email,
        realPhone: editDraft.realPhone,
        gesellschaft: editDraft.gesellschaft,
        introCompanyPhrase: editDraft.introCompanyPhrase,
        dataSourceStatement: editDraft.dataSourceStatement,
        role: editDraft.role,
        selectedVoiceId: editDraft.selectedVoiceId,
        allowedPlaybookTopics: editDraft.role === "master" || editDraft.allPlaybookTopics
          ? []
          : Array.from(new Set(editDraft.allowedPlaybookTopics.map((topic) => topic.trim()).filter(Boolean))),
        canCallPrivateCustomers: editDraft.role === "user" && editDraft.canCallPrivateCustomers,
      };
      if (editDraft.password) userPayload.password = editDraft.password;

      const userRes = await fetch(`/api/admin/users/${encodeURIComponent(user.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(userPayload),
      });
      const userJson = (await userRes.json().catch(() => ({}))) as { error?: string };
      if (!userRes.ok) throw new Error(userJson.error || "Benutzer konnte nicht aktualisiert werden.");

      // Phone number sync (single assigned phone per row)
      const existing = user.phoneNumbers?.[0];
      const desiredNumber = editDraft.assignedPhone.trim();
      const desiredLabel = editDraft.assignedLabel.trim() || "Standard";

      if (!existing && desiredNumber) {
        const res = await fetch("/api/admin/phone-numbers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId: user.id, phoneNumber: desiredNumber, label: desiredLabel, active: true }),
        });
        const j = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) throw new Error(j.error || "Rufnummer konnte nicht angelegt werden.");
      } else if (existing && !desiredNumber) {
        const res = await fetch(`/api/admin/phone-numbers?id=${encodeURIComponent(existing.id)}`, {
          method: "DELETE",
        });
        const j = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) throw new Error(j.error || "Rufnummer konnte nicht entfernt werden.");
      } else if (existing && desiredNumber) {
        if (existing.phoneNumber !== desiredNumber || existing.label !== desiredLabel) {
          const res = await fetch("/api/admin/phone-numbers", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: existing.id, phoneNumber: desiredNumber, label: desiredLabel, active: existing.active }),
          });
          const j = (await res.json().catch(() => ({}))) as { error?: string };
          if (!res.ok) throw new Error(j.error || "Rufnummer konnte nicht aktualisiert werden.");
        }
      }

      setNotice(`Benutzer "${editDraft.username}" gespeichert.`);
      cancelEditUser();
      await loadSessionAndAdminData();
      await loadDashboard();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Speichern fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <GloriaAppShell
      activeView={activeView}
      title={{
        overview: "Übersicht",
        calls: "Anrufe",
        crm: "CRM",
        calendar: "Kalender",
        settings: "Einstellungen",
        compliance: "Compliance & Ablauf",
        tickets: "Tickets",
      }[activeView]}
      note={notice}
      loading={loading}
      user={currentUser || undefined}
      headerMeta={(
        <>
          <span className="status-pill">
            <span className={`status-dot ${data.reportStorageMode === "postgres" ? "ok" : "warn"}`} />
            Reports: {data.reportStorageMode === "postgres" ? "PostgreSQL" : "Datei"}
          </span>
          <span className="status-pill">
            <span className={`status-dot ${data.topicPoliciesStorageMode === "postgres" ? "ok" : "warn"}`} />
            Kampagnendaten: {data.topicPoliciesStorageMode === "postgres" ? "PostgreSQL" : "Datei"}
          </span>
        </>
      )}
      onNavigate={navigateMainView}
    >

      {activeView === "overview" ? (
      <div className="workspace-page">
      <div className="workspace-intro">
        <h2>Guten Tag!</h2>
        <p>Ihr Arbeitsplatz und die wichtigsten Kennzahlen auf einen Blick.</p>
      </div>
      {currentUser?.role === "master" ? (
        <details className="dashboard-user-filter">
          <summary>
            <div>
              <span className="settings-kicker">Teamübersicht</span>
              <strong>Auswertung für {selectedDashboardUsers.length} von {adminUsers.length} Nutzern</strong>
            </div>
            <span className="dashboard-filter-chevron" aria-hidden="true" />
          </summary>
          <div className="dashboard-filter-content">
            <div className="dashboard-filter-heading">
              <p className="subtle">Die Auswahl filtert Kennzahlen und Reporting. Einzelne Nutzer werden nicht separat aufgelistet.</p>
              <div className="row">
                <button type="button" className="btn ghost" onClick={() => setSelectedDashboardUserIds(null)}>Alle auswählen</button>
                <button type="button" className="btn ghost" onClick={() => setSelectedDashboardUserIds([])}>Auswahl leeren</button>
              </div>
            </div>
            {adminUsers.length > 0 ? (
              <div className="dashboard-user-options">
                {adminUsers.map((user) => {
                  const checked = selectedDashboardUsers.includes(user.id);
                  return (
                    <label className="dashboard-user-option" key={user.id}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(event) => {
                          const next = new Set(selectedDashboardUsers);
                          if (event.target.checked) next.add(user.id);
                          else next.delete(user.id);
                          setSelectedDashboardUserIds(next.size === adminUsers.length ? null : Array.from(next));
                        }}
                      />
                      <span>
                        <strong>{user.realName || user.username}</strong>
                        <small>{user.username} · {user.role === "master" ? "Master" : "Nutzer"}</small>
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <p className="subtle">Nutzerliste wird geladen …</p>
            )}
          </div>
        </details>
      ) : null}

      <section className="workspace-metrics four" aria-label="Kennzahlen">
        <article className="workspace-metric">
          <span className="workspace-metric-icon amber" aria-hidden="true">▤</span><div><strong>{
            overviewReports.filter((r) => {
              if (r.outcome !== "Termin" || !r.appointmentAt) return false;
              const d = new Date(r.appointmentAt);
              const today = new Date();
              return d.toDateString() === today.toDateString();
            }).length
          }</strong><span>Termine heute</span></div>
        </article>
        <article className="workspace-metric">
          <span className="workspace-metric-icon" aria-hidden="true">☎</span><div><strong>{
            overviewReports.filter((r) => {
              const d = new Date(r.conversationDate);
              const today = new Date();
              return d.toDateString() === today.toDateString() && reportHasRealConversation(r);
            }).length
          }</strong><span>Gespräche heute</span></div>
        </article>
        <article className="workspace-metric">
          <span className="workspace-metric-icon amber" aria-hidden="true">↻</span><div><strong>{overviewLeads.filter((lead) => lead.status === "wiedervorlage").length}</strong><span>Offene Wiedervorlagen</span></div>
        </article>
        <article className="workspace-metric">
          <span className="workspace-metric-icon green" aria-hidden="true">↗</span><div><strong>{reportingInsights.appointmentRate}%</strong><span>Termine je erreichtem Kontakt</span></div>
        </article>
      </section>

      <section className="workspace-card" aria-labelledby="overview-shortcuts">
        <div className="workspace-card-heading"><div className="workspace-heading-title"><span className="workspace-card-icon" aria-hidden="true">↗</span><div><h3 id="overview-shortcuts">Schnellzugriff</h3><p>Direkt zur nächsten Aktion</p></div></div></div>
        <div className="workspace-card-body workspace-shortcuts">
          <button type="button" onClick={() => navigateMainView("crm")}><strong>◫ &nbsp; CRM öffnen</strong><span>Kampagnen und Kontakte verwalten</span></button>
          <button type="button" onClick={() => navigateMainView("calls")}><strong>☎ &nbsp; Anruf starten</strong><span>Einzelanruf vorbereiten</span></button>
          <button type="button" onClick={() => navigateMainView("calendar")}><strong>▤ &nbsp; Kalender ansehen</strong><span>Termine und Wiedervorlagen</span></button>
        </div>
      </section>

      <div className="workspace-columns">
        <section className="workspace-card" aria-labelledby="overview-today">
          <div className="workspace-card-heading"><div className="workspace-heading-title"><span className="workspace-card-icon amber" aria-hidden="true">▤</span><div><h3 id="overview-today">Heute anstehend</h3><p>Ihre Termine und Rückrufe</p></div></div><button type="button" className="link-button" onClick={() => navigateMainView("calendar")}>Zum Kalender →</button></div>
          <div className="workspace-card-body">
            {todayCalendarEntries.length ? <ul className="workspace-entries">{todayCalendarEntries.map((entry) => <li key={`${entry.callSource}-${entry.id}`}>
              <span className={`workspace-card-icon ${entry.kind === "callback" ? "amber" : "green"}`} aria-hidden="true">{entry.kind === "callback" ? "↻" : "▤"}</span>
              <div><strong>{entry.company}</strong><span>{entry.kind === "callback" ? "Wiedervorlage" : "Termin"}{entry.topic ? ` · ${entry.topic}` : ""}</span></div>
              <strong>{new Date(entry.at).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}</strong>
            </li>)}</ul> : <p className="calls-empty">Für heute sind keine Termine oder Wiedervorlagen geplant.</p>}
          </div>
        </section>
        <section className="workspace-card" aria-labelledby="overview-reporting">
          <div className="workspace-card-heading"><div className="workspace-heading-title"><span className="workspace-card-icon" aria-hidden="true">▥</span><div><h3 id="overview-reporting">Reporting & Conversion</h3><p>Ergebnisse insgesamt</p></div></div><button type="button" className="link-button" onClick={() => openDisclosure("overview-reporting-details")}>Details →</button></div>
          <div className="workspace-card-body">
            {reportingInsights.total ? <div className="workspace-bars">
              {[
                { label: "Geführte Gespräche", value: reportingInsights.realConversations },
                { label: "Termine", value: reportingInsights.appointments },
                { label: "Wiedervorlagen", value: reportingInsights.callbacks },
              ].map((item) => <div key={item.label}><div><strong>{item.label}</strong><strong>{item.value}</strong></div><span className="workspace-bar" aria-hidden="true"><span style={{ width: `${item.value / Math.max(1, reportingInsights.realConversations, reportingInsights.appointments, reportingInsights.callbacks) * 100}%` }} /></span></div>)}
            </div> : <p className="calls-empty">Noch keine Reports vorhanden.</p>}
          </div>
        </section>
      </div>

      <CollapsiblePanel title="Kennzahlen" defaultOpen>
        <section className="stats-grid">
          {overviewMetricCards.map((metric) => (
            <article className="stat-card" key={metric.label}><span>{metric.label}</span><strong>{metric.value}</strong></article>
          ))}
        </section>
      </CollapsiblePanel>

      <CollapsiblePanel id="overview-reporting-details" title="Reporting & Conversion" collapsible defaultOpen={false}>
        <div className="stack" style={{ gap: "24px" }}>
        {reportingInsights.total === 0 ? (
          <p className="subtle">Noch keine Reports verfügbar. Sobald Gespräche geführt werden, erscheinen hier Themen-Performance und Ablehnungsgründe.</p>
        ) : (
          <div className="stack" style={{ gap: "24px" }}>
            <div>
              <p className="subtle" style={{ marginBottom: 8 }}><strong>Performance nach Thema</strong></p>
              <div style={{ overflowX: "auto" }}>
                <table>
                  <thead>
                    <tr>
                      <th>Thema</th>
                      <th style={{ textAlign: "right" }}>Reports</th>
                      <th style={{ textAlign: "right" }}>Termine</th>
                      <th style={{ textAlign: "right" }}>Absagen</th>
                      <th style={{ textAlign: "right" }}>Wiedervorlage</th>
                      <th style={{ textAlign: "right" }}>Nicht erreicht</th>
                      <th style={{ textAlign: "right" }}>Abgebrochen</th>
                      <th style={{ textAlign: "right" }}>Termin-Rate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reportingInsights.topicStats.map((row) => (
                      <tr key={row.topic}>
                        <td>{row.topic}</td>
                        <td style={{ textAlign: "right" }}>{row.total}</td>
                        <td style={{ textAlign: "right" }}>{row.termin}</td>
                        <td style={{ textAlign: "right" }}>{row.absage}</td>
                        <td style={{ textAlign: "right" }}>{row.wiedervorlage}</td>
                        <td style={{ textAlign: "right" }}>{row.keinKontakt}</td>
                        <td style={{ textAlign: "right" }}>{row.abgebrochen}</td>
                        <td style={{ textAlign: "right" }}><strong>{row.terminRate}%</strong></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div>
              <p className="subtle" style={{ marginBottom: 8 }}><strong>Top Ablehnungsgründe</strong></p>
              {reportingInsights.topRejections.length === 0 ? (
                <p className="subtle">Noch keine Absagen erfasst.</p>
              ) : (
                <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
                  {reportingInsights.topRejections.map((r) => {
                    const pct = reportingInsights.rejections > 0 ? Math.round((r.count / reportingInsights.rejections) * 100) : 0;
                    return (
                      <li key={r.label} style={{ display: "grid", gridTemplateColumns: "260px 1fr 60px", gap: 10, alignItems: "center" }}>
                        <span>{r.label}</span>
                        <span style={{ background: "#e8edf5", borderRadius: 6, height: 10, overflow: "hidden" }}>
                          <span style={{ display: "block", width: `${pct}%`, height: "100%", background: "linear-gradient(135deg, #c24d4d, #a03030)" }} />
                        </span>
                        <span style={{ textAlign: "right" }}><strong>{r.count}</strong> <small className="subtle">({pct}%)</small></span>
                      </li>
                    );
                  })}
                </ul>
              )}
              <p className="subtle" style={{ marginTop: 8, fontSize: "0.85rem" }}>
                Ableitung erfolgt per Textanalyse der Report-Zusammenfassung (Schlagwörter). &quot;Sonstige&quot; umfasst Absagen ohne erkennbares Muster.
              </p>
            </div>

            <div>
              <p className="subtle" style={{ marginBottom: 8 }}><strong>Verlauf letzte 14 Tage</strong></p>
              <div style={{ display: "grid", gridTemplateColumns: `repeat(${reportingInsights.days.length}, minmax(28px, 1fr))`, gap: 4, alignItems: "end", minHeight: 120 }}>
                {reportingInsights.days.map((d) => {
                  const h = Math.round((d.gespraeche / reportingInsights.peakDayGespraeche) * 100);
                  const terminPct = d.gespraeche > 0 ? Math.round((d.termine / d.gespraeche) * 100) : 0;
                  const absagePct = d.gespraeche > 0 ? Math.round((d.absagen / d.gespraeche) * 100) : 0;
                  return (
                    <div key={d.key} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4 }}>
                      <div
                        title={`${d.label}: ${d.gespraeche} Gespräche, ${d.termine} Termine, ${d.absagen} Absagen`}
                        style={{ width: "100%", height: `${Math.max(h, 2)}px`, background: "linear-gradient(180deg, #3c6fb5, #27457a)", borderRadius: 3, position: "relative", display: "flex", flexDirection: "column-reverse" }}
                      >
                        {terminPct > 0 && <div style={{ height: `${terminPct}%`, background: "#2f8f57" }} />}
                        {absagePct > 0 && <div style={{ height: `${absagePct}%`, background: "#c24d4d", opacity: 0.85 }} />}
                      </div>
                      <small className="subtle" style={{ fontSize: "0.7rem" }}>{d.label}</small>
                    </div>
                  );
                })}
              </div>
              <div style={{ display: "flex", gap: 16, marginTop: 8, fontSize: "0.85rem" }} className="subtle">
                <span><span style={{ display: "inline-block", width: 10, height: 10, background: "#3c6fb5", marginRight: 4, borderRadius: 2 }} />Gespräche</span>
                <span><span style={{ display: "inline-block", width: 10, height: 10, background: "#2f8f57", marginRight: 4, borderRadius: 2 }} />Termine</span>
                <span><span style={{ display: "inline-block", width: 10, height: 10, background: "#c24d4d", marginRight: 4, borderRadius: 2 }} />Absagen</span>
              </div>
            </div>
          </div>
        )}
        </div>
      </CollapsiblePanel>
      </div>
      ) : null}

      {activeView === "calls" ? (
      <section className="workspace-page top-section" aria-label="Anrufübersicht">
        <div className="workspace-intro">
          <h2>Ihre Anrufübersicht</h2>
          <p>Anrufe starten, Wiedervorlagen bearbeiten und Gespräche im Blick behalten.</p>
        </div>
        <div className="workspace-metrics" aria-label="Anrufstatistik">
          <div className="workspace-metric"><span className="workspace-metric-icon" aria-hidden="true">☎</span><div><strong>{reportRows.length}</strong><span>Gesprächsreports</span></div></div>
          <div className="workspace-metric"><span className="workspace-metric-icon amber" aria-hidden="true">↻</span><div><strong>{manualCallbacks.length}</strong><span>Offene Wiedervorlagen</span></div></div>
          <div className="workspace-metric"><span className="workspace-metric-icon green" aria-hidden="true">✓</span><div><strong>{callStats.appointments}</strong><span>Vereinbarte Termine</span></div></div>
        </div>
        <section className="workspace-card" aria-labelledby="call-prepare-heading">
          <div className="workspace-card-heading">
            <div className="workspace-heading-title"><span className="workspace-card-icon" aria-hidden="true">☎</span><div><h3 id="call-prepare-heading">Anruf vorbereiten</h3><p>Kunde und Gesprächsthema auswählen</p></div></div>
          </div>
          <div className="workspace-card-body">
          <div className="calls-switches">
            <div className="calls-customer-tabs" role="group" aria-label="Kundentyp">
              <button type="button" className={callCustomerKind === "firma" ? "active" : ""} aria-pressed={callCustomerKind === "firma"} onClick={() => setCallCustomerKind("firma")}>Firmenkunden</button>
              {canSeePrivateCustomerCalls ? <button type="button" className={callCustomerKind === "privat" ? "active" : ""} aria-pressed={callCustomerKind === "privat"} onClick={() => setCallCustomerKind("privat")}>Privatkunden</button> : null}
            </div>
            {callCustomerKind === "firma" ? <div className="calls-mode-tabs" role="group" aria-label="Art der Kundeneingabe">
              <button type="button" className={companyCallMode === "crm" ? "active" : ""} aria-pressed={companyCallMode === "crm"} onClick={() => setCompanyCallMode("crm")}>Aus dem CRM</button>
              <button type="button" className={companyCallMode === "manual" ? "active" : ""} aria-pressed={companyCallMode === "manual"} onClick={() => setCompanyCallMode("manual")}>Manuell eingeben</button>
            </div> : null}
          </div>
          <details className="calls-outbound">
            <summary>Ausgangsnummer: <strong>{anrufEinzelfirmaFromOptions.find((option) => option.number === anrufEinzelfirmaFrom)?.label || "Nummer"}{anrufEinzelfirmaFrom ? ` (${anrufEinzelfirmaFrom})` : " nicht konfiguriert"}</strong> <span>Ändern</span></summary>
            <label htmlFor="call-outbound-number">Ausgangsnummer</label>
            <select id="call-outbound-number" value={anrufEinzelfirmaFrom} onChange={(event) => setAnrufEinzelfirmaFrom(event.target.value)} disabled={anrufEinzelfirmaFromOptions.length === 0}>
              {anrufEinzelfirmaFromOptions.length === 0 ? <option value="">Keine Nummer konfiguriert</option> : anrufEinzelfirmaFromOptions.map((option) => (
                <option key={option.number} value={option.number}>{option.label} ({option.number})</option>
              ))}
            </select>
          </details>
          {callCustomerKind === "firma" && companyCallMode === "manual" ? <>
          <div className="field-grid calls-fields">
            <div>
              <label htmlFor="manual-call-number">Zielnummer</label>
              <input id="manual-call-number" value={anrufEinzelfirmaTarget} onChange={(event) => setAnrufEinzelfirmaTarget(event.target.value)} placeholder="+492339123456" />
            </div>
            <div>
              <label htmlFor="manual-call-company">Firma</label>
              <input id="manual-call-company" value={anrufEinzelfirmaCompany} onChange={(event) => setAnrufEinzelfirmaCompany(event.target.value)} />
            </div>
            <div>
              <label htmlFor="manual-call-contact">Ansprechpartner</label>
              <input id="manual-call-contact" value={anrufEinzelfirmaContactName} onChange={(event) => setAnrufEinzelfirmaContactName(event.target.value)} />
            </div>
            <div>
              <label htmlFor="manual-call-topic">Thema</label>
              <select id="manual-call-topic" value={anrufEinzelfirmaTopic} onChange={(event) => setAnrufEinzelfirmaTopic(event.target.value as Topic)}>
                {playbookTopicOptions.map((topic) => <option key={topic} value={topic}>{topic}</option>)}
              </select>
            </div>
          </div>
          <div className="calls-form-actions">
            <button type="button" className="btn" onClick={() => void startAnrufEinzelfirma()} disabled={busy || !anrufEinzelfirmaTarget.trim()}>
              {busy ? "Anruf startet ..." : "Anruf starten"}
            </button>
          </div>
          </> : null}
          {callCustomerKind === "firma" && companyCallMode === "crm" ? <>
          {companyCustomerLeads.length === 0 ? (
            <p className="subtle">Im CRM-Kundenbestand sind keine Firmenkunden vorhanden.</p>
          ) : (
            <>
              <div className="field-grid calls-fields">
                <div>
                  <label htmlFor="company-customer-search">Firmenkunden suchen</label>
                  <input
                    id="company-customer-search"
                    type="search"
                    value={companyCustomerSearch}
                    onChange={(event) => {
                      setCompanyCustomerSearch(event.target.value);
                      setCompanyCustomerLeadId("");
                      setCompanyCustomerPhone("");
                    }}
                    placeholder="Name, Ansprechpartner, Ort oder Telefonnummer"
                  />
                </div>
                <div>
                  <label htmlFor="company-customer-select">Firmenkunde</label>
                  <select
                    id="company-customer-select"
                    value={companyCustomerLeadId}
                    onChange={(event) => {
                      const lead = companyCustomerLeads.find((customer) => customer.id === event.target.value);
                      setCompanyCustomerLeadId(lead?.id || "");
                      const numbers = lead ? [
                        lead.directDial,
                        lead.phone,
                        ...(lead.additionalPhones || []),
                      ].map((number) => number?.trim()).filter((number): number is string => Boolean(number)) : [];
                      setCompanyCustomerPhone(Array.from(new Set(numbers))[0] || "");
                    }}
                  >
                    <option value="">Firmenkunde auswählen</option>
                    {matchingCompanyCustomerLeads.map((lead) => (
                      <option key={lead.id} value={lead.id}>
                        {lead.company}{lead.contactName || lead.contactNames?.length ? ` · ${lead.contactName || lead.contactNames?.join(" / ")}` : ""}{lead.addressCity ? ` · ${lead.addressCity}` : ""}
                      </option>
                    ))}
                  </select>
                  {matchingCompanyCustomerLeads.length === 0 ? <p className="subtle">Keine passenden Firmenkunden gefunden.</p> : null}
                </div>
                <div>
                  <label htmlFor="company-customer-phone">Zielnummer</label>
                  <select
                    id="company-customer-phone"
                    value={companyCustomerPhone}
                    disabled={companyCustomerPhoneOptions.length === 0}
                    aria-label="Telefonnummer des Firmenkunden"
                    onChange={(event) => setCompanyCustomerPhone(event.target.value)}
                  >
                    {companyCustomerPhoneOptions.length === 0 ? (
                      <option value="">Keine Telefonnummer hinterlegt</option>
                    ) : companyCustomerPhoneOptions.map((number) => (
                      <option key={number} value={number}>{number}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="company-customer-topic">Thema</label>
                  <select id="company-customer-topic" value={anrufEinzelfirmaTopic} onChange={(event) => setAnrufEinzelfirmaTopic(event.target.value as Topic)}>
                    {playbookTopicOptions.map((topic) => <option key={topic} value={topic}>{topic}</option>)}
                  </select>
                </div>
              </div>
              {selectedCompanyCustomer && companyCustomerPhoneOptions.length === 0 ? (
                <p className="subtle top-gap">Für diesen Firmenkunden ist keine Telefonnummer hinterlegt.</p>
              ) : null}
              <div className="calls-form-actions">
                <button
                  className="btn"
                  onClick={() => void startCompanyCustomerCall()}
                  disabled={busy || !selectedCompanyCustomer || !companyCustomerPhone}
                >
                  {busy ? "Anruf startet ..." : "Anruf starten"}
                </button>
              </div>
            </>
          )}
        </> : null}

        {canSeePrivateCustomerCalls && callCustomerKind === "privat" ? (
          <>
            {privateCustomerLeads.length === 0 ? (
              <p className="subtle">In Ihrem Kundenbestand sind keine Privatkunden vorhanden.</p>
            ) : (
              <>
                <div className="field-grid calls-fields">
                  <div>
                    <label htmlFor="private-customer-search">Privatkunden suchen</label>
                    <input
                      id="private-customer-search"
                      type="search"
                      value={privateCustomerSearch}
                      onChange={(event) => {
                        setPrivateCustomerSearch(event.target.value);
                        setPrivateCustomerLeadId("");
                        setPrivateCustomerPhone("");
                      }}
                      placeholder="Name, Kontakt, Ort oder Telefonnummer"
                    />
                  </div>
                  <div>
                    <label htmlFor="private-customer-select">Privatkunde</label>
                    <select
                      id="private-customer-select"
                      value={privateCustomerLeadId}
                      onChange={(event) => {
                        const lead = privateCustomerLeads.find((customer) => customer.id === event.target.value);
                        setPrivateCustomerLeadId(lead?.id || "");
                        const numbers = lead ? [
                          lead.directDial,
                          lead.phone,
                          ...(lead.additionalPhones || []),
                        ].map((number) => number?.trim()).filter((number): number is string => Boolean(number)) : [];
                        setPrivateCustomerPhone(Array.from(new Set(numbers))[0] || "");
                      }}
                    >
                      <option value="">Privatkunde auswählen</option>
                      {matchingPrivateCustomerLeads.map((lead) => (
                        <option key={lead.id} value={lead.id}>
                          {lead.company}{lead.addressCity ? ` · ${lead.addressCity}` : ""}
                        </option>
                      ))}
                    </select>
                    {matchingPrivateCustomerLeads.length === 0 ? <p className="subtle">Keine passenden Privatkunden gefunden.</p> : null}
                  </div>
                  <div>
                    <label htmlFor="private-customer-phone">Zielnummer</label>
                    <select
                      id="private-customer-phone"
                      value={privateCustomerPhone}
                      disabled={privateCustomerPhoneOptions.length === 0}
                      aria-label="Telefonnummer des Privatkunden"
                      onChange={(event) => setPrivateCustomerPhone(event.target.value)}
                    >
                      {privateCustomerPhoneOptions.length === 0 ? (
                        <option value="">Keine Telefonnummer hinterlegt</option>
                      ) : privateCustomerPhoneOptions.map((number) => (
                        <option key={number} value={number}>{number}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="private-customer-topic">Thema</label>
                    <select id="private-customer-topic" value={anrufEinzelfirmaTopic} onChange={(event) => setAnrufEinzelfirmaTopic(event.target.value as Topic)}>
                      {playbookTopicOptions.map((topic) => <option key={topic} value={topic}>{topic}</option>)}
                    </select>
                  </div>
                </div>
                {selectedPrivateCustomer && privateCustomerPhoneOptions.length === 0 ? (
                  <p className="subtle top-gap">Für diesen Privatkunden ist keine Telefonnummer hinterlegt.</p>
                ) : null}
                <div className="calls-form-actions">
                  <button
                    className="btn"
                    onClick={() => void startPrivateCustomerCall()}
                    disabled={busy || !selectedPrivateCustomer || !privateCustomerPhone}
                  >
                    {busy ? "Anruf startet ..." : "Anruf starten"}
                  </button>
                </div>
              </>
            )}
          </>
        ) : null}
        </div>
        </section>

        <section className="workspace-card" aria-labelledby="callbacks-heading">
          <div className="workspace-card-heading">
            <div className="workspace-heading-title"><span className="workspace-card-icon amber" aria-hidden="true">↻</span><div><h3 id="callbacks-heading">Wiedervorlagen</h3><p>Offene Rückrufe aus manuellen Einzelanrufen</p></div></div>
            <span className="workspace-count">{manualCallbacks.length} offen</span>
          </div>
          <div className="workspace-card-body">
          {manualCallbacks.length === 0 ? <p className="calls-empty">Keine offenen Wiedervorlagen.</p> : <ul className="calls-callback-list">
            {manualCallbacks.map((entry) => <li className="calls-callback" key={entry.id}>
              <span className="calls-callback-icon" aria-hidden="true">◷</span>
              <div className="calls-callback-contact"><strong>{entry.company}</strong>{entry.contactName ? <span>{entry.contactName}</span> : null}</div>
              <div className="calls-callback-date"><span>Rückruf am</span><strong>{formatDate(entry.at)}</strong></div>
              {entry.leadId ? <div className="calls-callback-actions">
                <button type="button" className="btn ghost" disabled={busy} onClick={() => {
                  const date = new Date(entry.at);
                  setManualCallbackDraft({ entry, at: `${toDateKey(date)}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}` });
                }}>Verschieben</button>
                <button type="button" className="btn" disabled={busy} onClick={() => void updateManualCallback(entry)}>Erledigt</button>
              </div> : <span className="subtle">Historische Wiedervorlage ohne automatisch geplanten Rückruf.</span>}
            </li>)}
          </ul>}
          {manualCallbackDraft ? <form className="calls-callback-form" onSubmit={(event) => { event.preventDefault(); void updateManualCallback(manualCallbackDraft.entry, manualCallbackDraft.at); }}>
            <label htmlFor="callback-time">Neuer Zeitpunkt für {manualCallbackDraft.entry.company}</label>
            <input id="callback-time" type="datetime-local" required value={manualCallbackDraft.at} onChange={(event) => setManualCallbackDraft((current) => current ? { ...current, at: event.target.value } : current)} />
            <div className="row"><button className="btn" disabled={busy}>Speichern</button><button className="btn ghost" type="button" onClick={() => setManualCallbackDraft(null)}>Abbrechen</button></div>
          </form> : null}
          <p className="calls-note">CRM-Wiedervorlagen finden Sie weiterhin im CRM unter Kampagnen → Follow-ups.</p>
          </div>
        </section>

        <section className="workspace-card" aria-labelledby="reports-heading">
          <div className="workspace-card-heading">
            <div className="workspace-heading-title"><span className="workspace-card-icon" aria-hidden="true">☷</span><div><h3 id="reports-heading">Gesprächsreports</h3><p>Alle Anrufe außer Kampagnenanrufen</p></div></div>
            <span className="workspace-count">{reportRows.length} insgesamt</span>
          </div>
          <div className="workspace-card-body">
          <p className="calls-note">CRM-Anrufe bleiben zusätzlich in der Kundenhistorie erhalten.</p>
          <div className="calls-report-toolbar">
            <div className="calls-report-search">
              <label htmlFor="call-report-search">Gesprächsreports durchsuchen</label>
              <input id="call-report-search" type="search" value={callReportSearch} onChange={(event) => setCallReportSearch(event.target.value)} placeholder="Name, Thema oder Ergebnis suchen" />
            </div>
            <button
              type="button"
              className="btn danger"
              onClick={() => void deleteAllReports()}
              disabled={busy || manualCallData.reports.length === 0}
              title="Alle manuellen Gesprächsreports löschen, unabhängig von der Suche"
            >
              Manuelle Reports löschen
            </button>
          </div>
          <p className="calls-report-hint">Die Sammellöschung betrifft alle manuellen Reports, auch ausgeblendete Suchergebnisse. CRM-Reports bleiben erhalten.</p>
          {reportRows.length === 0 ? <p className="calls-empty">Noch keine Gesprächsreports vorhanden.</p> : filteredReportRows.length === 0 ? <p className="calls-empty" role="status">Keine Gesprächsreports für diese Suche gefunden.</p> : <ul className="call-report-list" aria-label="Gesprächsreports">
            {filteredReportRows.map((report) => {
              const callback = manualCallbacks.find((entry) => report.leadId ? entry.leadId === report.leadId : entry.reportId === report.id);
              const nextAt = report.appointmentAt || callback?.at || report.nextCallAt;
              const followUp = report.appointmentAt ? "Termin" : nextAt ? "Rückruf" : "Abgeschlossen";
              const summary = (report.summary || "Keine Zusammenfassung verfügbar.").replace(/---\s*GESPRAECHSPROTOKOLL[\s\S]*$/i, "").trim();
              return <li className="call-report-item" key={report.id}>
                <div className="call-report-contact">
                  <strong title={report.company}>{report.company}</strong>
                  <span title={`${report.contactName || "Kein Ansprechpartner"} · ${report.topic}`}>{report.contactName || "Kein Ansprechpartner"} · {report.topic}</span>
                </div>
                <div className="call-report-result"><span className={`status ${report.outcome === "Absage" ? "absage" : report.outcome === "Wiedervorlage" ? "wiedervorlage" : ""}`} title={formatOutcomeLabel(report.outcome)}>{formatReportResult(report)}</span></div>
                <div className="call-report-date"><strong>{formatDate(report.conversationDate)}</strong><span>{report.attempts} Versuch{report.attempts === 1 ? "" : "e"}</span></div>
                <div className="call-report-next"><strong>{followUp}</strong><span>{nextAt ? formatDate(nextAt) : "Keine Aktion offen"}</span></div>
                <p className="call-report-summary" title={summary}>{summary || "Keine Zusammenfassung verfügbar."}</p>
                <div className="call-report-actions">
                  <button type="button" className="btn ghost" onClick={() => setSelectedReport(report)} aria-label={`Details für ${report.company} öffnen`}>Details</button>
                  <button type="button" className="btn ghost" onClick={() => { setTicketNote(""); setReportTicketTarget(report); }} disabled={busy} title="Problem mit diesem Report melden">Melden</button>
                  <button type="button" className="btn danger" onClick={() => void deleteReport(report.id)} disabled={busy} title="Report löschen" aria-label={`Report für ${report.company} löschen`}>🗑</button>
                </div>
              </li>;
            })}
          </ul>}
          </div>
        </section>

      </section>
      ) : null}

      {reportTicketTarget ? (
        <div className="modal-overlay" role="dialog" aria-modal="true">
          <div className="modal">
            <button type="button" className="modal-close" onClick={() => setReportTicketTarget(null)} aria-label="Schließen">×</button>
            <h3>Report melden</h3>
            <p>{reportTicketTarget.company} · {reportTicketTarget.topic} · {formatDate(reportTicketTarget.conversationDate)}</p>
            <label>Was passt bei diesem Report nicht?
              <textarea rows={5} value={ticketNote} onChange={(event) => setTicketNote(event.target.value)} placeholder="Bitte kurz schildern, was schiefgelaufen ist." />
            </label>
            <div className="call-report-actions">
              <button type="button" className="btn" disabled={busy} onClick={() => void submitTicket()}>Melden</button>
              <button type="button" className="btn ghost" onClick={() => setReportTicketTarget(null)}>Abbrechen</button>
            </div>
          </div>
        </div>
      ) : null}

      {review ? (
        <div className="modal-overlay" role="dialog" aria-modal="true">
          <div className="modal">
            <button type="button" className="modal-close" onClick={() => setReview(null)} aria-label="Schließen">×</button>
            <h3>Verbesserungsvorschläge: {REVIEW_FIELD_LABELS[review.field]}</h3>
            <p>Änderungen werden erst mit „Kampagne speichern“ übernommen.</p>
            {review.suggestions.map((entry, index) => (
              <div key={index} className="workspace-card" style={{ marginBottom: 12, padding: 12, opacity: entry.status === "offen" ? 1 : 0.6 }}>
                <p style={{ whiteSpace: "pre-wrap" }}>{renderHighlightedQuote(review.field, review.topic, entry.quote)}</p>
                <p><strong>Problem:</strong> {entry.problem}</p>
                <p><strong>Vorschlag:</strong> {entry.replacement || "(Stelle entfernen)"}</p>
                {entry.status === "offen" ? (
                  <div className="call-report-actions">
                    <button type="button" className="btn" onClick={() => decideSuggestion(index, true)}>Übernehmen</button>
                    <button type="button" className="btn ghost" onClick={() => decideSuggestion(index, false)}>Verwerfen</button>
                  </div>
                ) : <em>{entry.status}</em>}
              </div>
            ))}
            <button type="button" className="btn ghost" onClick={() => setReview(null)}>Fertig</button>
          </div>
        </div>
      ) : null}

      {activeView === "tickets" && currentUser ? (
      <section className="workspace-page top-section">
        <div className="workspace-intro"><h2>Tickets</h2><p>{currentUser.role === "master" ? "Von Nutzern gemeldete Gesprächsreports." : "Ihre gemeldeten Gesprächsreports und deren Bearbeitungsstatus."}</p></div>
        {(() => {
          const open = tickets.filter((t) => t.status === "offen").length;
          const inReview = tickets.filter((t) => t.status === "in Prüfung").length;
          const done = tickets.filter((t) => t.status === "erledigt").length;
          const durations = tickets.filter((t) => t.closedAt).map((t) => new Date(t.closedAt as string).getTime() - new Date(t.createdAt).getTime()).filter((ms) => ms >= 0);
          const avgLabel = durations.length ? formatTicketDuration(durations.reduce((a, b) => a + b, 0) / durations.length) : "–";
          return (
            <div className="workspace-metrics four" aria-label="Ticketübersicht">
              <div className="workspace-metric"><span className="workspace-metric-icon" aria-hidden="true">✉</span><div><strong>{tickets.length}</strong><span>Tickets gesamt</span></div></div>
              <div className="workspace-metric"><span className="ticket-dot grey" aria-hidden="true" /><div><strong>{open}</strong><span>Offen</span></div></div>
              <div className="workspace-metric"><span className="ticket-dot yellow" aria-hidden="true" /><div><strong>{inReview}</strong><span>In Prüfung</span></div></div>
              <div className="workspace-metric"><span className="ticket-dot green" aria-hidden="true" /><div><strong>{done}</strong><span>Erledigt · Ø Dauer {avgLabel}</span></div></div>
            </div>
          );
        })()}
        {ticketsError ? <p>{ticketsError}</p> : null}
        {tickets.length === 0 && !ticketsError ? <p className="subtle">Keine Tickets vorhanden.</p> : (
          <ul className="ticket-list">
            {tickets.map((ticket) => (
              <li key={ticket.id}>
                <button type="button" className="ticket-row" onClick={() => { setSelectedTicketId(ticket.id); setSelectedReport(ticket.report as unknown as DashboardData["reports"][number]); }}>
                  <span className={`ticket-dot ${ticketDotClass(ticket.status)}`} title={ticket.status} aria-label={`Status: ${ticket.status}`} />
                  <span className="ticket-row-main">
                    <strong>{ticket.report.company}</strong>
                    <small>{ticket.report.topic}{currentUser.role === "master" ? ` · ${ticket.reporterName}` : ""}</small>
                  </span>
                  <span className="ticket-row-note" title={ticket.note}>{ticket.note}</span>
                  <span className="ticket-row-dates">
                    <small>Gemeldet {formatDate(ticket.createdAt)}</small>
                    <small>{ticket.closedAt ? `Erledigt ${formatDate(ticket.closedAt)}` : ticket.status}</small>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      ) : null}

      {activeView === "crm" ? (
      <section className="top-section">
        <CRMDashboard embedded />
      </section>
      ) : null}

      {activeView === "calendar" ? (
      <section className="workspace-page top-section">
        <div className="workspace-intro"><h2>Termine & Wiedervorlagen</h2><p>Alle anstehenden Aktivitäten übersichtlich geplant.</p></div>
        <div className="workspace-metrics four" aria-label="Kalenderübersicht">
          <div className="workspace-metric"><span className="workspace-metric-icon amber" aria-hidden="true">▤</span><div><strong>{todayCalendarEntries.filter((entry) => entry.kind === "appointment").length}</strong><span>Termine heute</span></div></div>
          <div className="workspace-metric"><span className="workspace-metric-icon" aria-hidden="true">↻</span><div><strong>{sharedCalendarEntries.filter((entry) => entry.kind === "callback").length}</strong><span>Offene Wiedervorlagen</span></div></div>
          <div className="workspace-metric"><span className="workspace-metric-icon green" aria-hidden="true">✓</span><div><strong>{sharedCalendarEntries.filter((entry) => { const date = new Date(entry.at); const today = new Date(); return entry.kind === "appointment" && date.getMonth() === today.getMonth() && date.getFullYear() === today.getFullYear(); }).length}</strong><span>Termine diesen Monat</span></div></div>
          <div className="workspace-metric"><span className="workspace-metric-icon purple" aria-hidden="true">◷</span><div><strong>{todayCalendarEntries.filter((entry) => entry.kind === "callback").length}</strong><span>Rückrufe heute</span></div></div>
        </div>
        <GloriaCalendar entries={sharedCalendarEntries} leads={data.leads} onOpenReport={(entry) => {
          const report = data.reports.find((candidate) => candidate.id === entry.reportId);
          if (report) setSelectedReport(report);
          else setNotice("Der zugehörige Anrufreport ist nicht mehr verfügbar.");
        }} onChanged={async () => {
          const response = await fetch("/api/reports", { cache: "no-store" });
          if (!response.ok) throw new Error(`Kalender konnte nicht aktualisiert werden (HTTP ${response.status}).`);
          setData(await response.json() as DashboardData);
        }} />
          {currentUser?.calendarFeedToken ? (
            <section className="workspace-card">
              <div className="workspace-card-heading"><div className="workspace-heading-title"><span className="workspace-card-icon" aria-hidden="true">▤</span><div><h3>Kalender abonnieren</h3><p>Termine in anderen Kalendern nutzen</p></div></div></div>
              <div className="workspace-card-body">
              <p className="subtle">
                Fügen Sie diese URL in Outlook, Google oder Apple als Internet-Kalender hinzu, um Ihre Gloria-Termine automatisch synchron zu halten.
              </p>
              <div className="row top-gap" style={{ gap: "0.5rem", flexWrap: "wrap" }}>
                <input
                  readOnly
                  value={`${typeof window !== "undefined" ? window.location.origin : ""}/api/calendar/feed/${currentUser.calendarFeedToken}`}
                  onFocus={(event) => event.currentTarget.select()}
                  style={{ flex: 1, minWidth: "20rem" }}
                />
                <button
                  className="btn"
                  onClick={() => {
                    const url = `${window.location.origin}/api/calendar/feed/${currentUser.calendarFeedToken}`;
                    void navigator.clipboard.writeText(url);
                  }}
                >
                  Link kopieren
                </button>
              </div>
              </div>
            </section>
          ) : null}
      </section>
      ) : null}

      {activeView === "compliance" ? (
      <section className="workspace-page top-section">
              <div className="workspace-intro"><h2>Sicher und transparent arbeiten</h2><p>Die verbindlichen Leitplanken und der technische Ablauf auf einen Blick.</p></div>
              <section className="workspace-card">
                <div className="workspace-card-heading"><div className="workspace-heading-title"><span className="workspace-card-icon amber" aria-hidden="true">§</span><div><h3>Compliance & Ablauf</h3><p>Verbindliche Regeln für Gloria im Live-Telefonieprozess</p></div></div></div>
                <div className="workspace-card-body workspace-rules">
                <details className="workspace-rule">
                <summary><span className="workspace-card-icon" aria-hidden="true">♙</span><strong>Rolle & Offenlegung</strong><small>Identität, Verantwortlichkeit und Herkunft der Kontaktdaten</small><span className="workspace-rule-link">Regeln anzeigen</span></summary>
                <ul>
                  <li>Gloria stellt sich zu Beginn jedes Gesprächs eindeutig als KI-Assistentin des jeweiligen Benutzers vor (z. B. „Hallo, ich bin Gloria, die KI-Assistentin von Herrn Matthias Duic von der BarmeniaGothaer in Sprockhövel“). Der Firmenzusatz kommt aus dem Benutzerprofil. Beim Erstkontakt mit dem Entscheider bestätigt sie ihre KI-Identität zusätzlich mit einem kurzen, selbstironischen Eisbrecher; am Empfang und bei vereinbarten Rückrufen entfällt dieser.</li>
                  <li>Gloria handelt im Auftrag des jeweiligen Benutzers und nutzt ausschließlich die hinterlegten, freigegebenen Topic Policies für das jeweilige Thema (z. B. PKV, GKV, bKV, Energie, Gewerbe).</li>
                  <li>Auf die Frage nach der Herkunft der Kontaktdaten nennt Gloria wörtlich die im Benutzerprofil hinterlegte Datenherkunft. Wer keine Anrufe mehr wünscht oder die Löschung verlangt, wird sofort gesperrt; Gloria beendet das Gespräch freundlich.</li>
                  <li>Im Empfangskontakt verfolgt Gloria ausschließlich das Ziel einer korrekten Weiterleitung.</li>
                  <li>Im Entscheidergespräch führt Gloria ein fachlich korrektes Orientierungsgespräch mit dem Ziel der Terminvereinbarung. Sie reagiert dabei durchgehend situativ auf das Gesagte; feste Inhalte wie Hochrechnung, Terminvorschläge und Vorbereitungsfragen folgen danach unverändert.</li>
                  <li>Gloria trifft keine rechtsverbindlichen Aussagen, gibt keine Tarifempfehlungen und keine individuelle Beratung.</li>
                </ul>

                </details>
                <details className="workspace-rule">
                <summary><span className="workspace-card-icon green" aria-hidden="true">☎</span><strong>Gesprächsführung</strong><small>Verhaltensregeln, Weiterleitung und Gesprächsziele</small><span className="workspace-rule-link">Regeln anzeigen</span></summary>
                <ul>
                  <li>Gloria kommuniziert kurz, klar, höflich, professionell und lösungsorientiert.</li>
                  <li>Gloria verwendet keine erfundenen Fakten und argumentiert ausschließlich auf Basis der hinterlegten Informationen.</li>
                  <li>Gesprächsziele sind Terminvereinbarung, Wiedervorlage (mit dokumentiertem Zeitpunkt) oder eine klare Absage.</li>
                  <li>Während Warteschleifen oder beim Durchstellen befindet sich Gloria im Listen-Only-Modus und startet erst, wenn ein realer Gesprächspartner spricht.</li>
                  <li>Bei Terminierung bietet Gloria konkrete Zeitoptionen an; passen diese nicht, kann der Gesprächspartner eigene Vorschläge machen.</li>
                </ul>

                </details>
                <details className="workspace-rule">
                <summary><span className="workspace-card-icon purple" aria-hidden="true">▤</span><strong>Gesprächsdokumentation</strong><small>Ergebnisse, Zusammenfassungen und Verwendung der Reportdaten</small><span className="workspace-rule-link">Regeln anzeigen</span></summary>
                <ul>
                  <li>Gesprächsergebnis, Zusammenfassung und textbasierter Gesprächsverlauf werden im Report dokumentiert.</li>
                  <li>Die Reportdaten werden ausschließlich für Nachbearbeitung, Terminverwaltung und Qualitätskontrolle verwendet.</li>
                  <li>Das Dashboard zeigt keine Tonaufnahmen oder Wiedergabefunktionen an.</li>
                </ul>

                </details>
                <details className="workspace-rule">
                <summary><span className="workspace-card-icon" aria-hidden="true">⌘</span><strong>Technischer Prozessablauf</strong><small>Vom Anrufstart bis zum fertigen Report</small><span className="workspace-rule-link">Ablauf anzeigen</span></summary>
                <ul>
                  <li>Start des Gesprächs über die Telnyx-Call-APIs.</li>
                  <li>Telnyx media streaming: inbound + outbound audio über WebSocket nach /telnyx-stream auf Worker.</li>
                  <li>Die Rollenlogik (Empfang vs. Entscheider) wird kontinuierlich bewertet.</li>
                  <li>Topic-Policy-Fortschritt und Zustände werden signiert im Call-State geführt.</li>
                  <li>Nach Gesprächsende schreibt Gloria den vollständigen Report über /api/calls/webhook zurück ins System.</li>
                  <li>Kalender- und Report-Ansichten beziehen Termine direkt aus den gespeicherten Gesprächsreports.</li>
                </ul>

                </details>
                <details className="workspace-rule">
                <summary><span className="workspace-card-icon amber" aria-hidden="true">◇</span><strong>Datenschutz & Löschung</strong><small>Speicherort, Speicherdauer und Betroffenenrechte</small><span className="workspace-rule-link">Regeln anzeigen</span></summary>
                <p className="subtle top-gap"><strong>5.1 Speicherort</strong></p>
                <ul>
                  <li>Primäre Speicherung erfolgt in PostgreSQL, sobald DATABASE_URL gesetzt ist.</li>
                  <li>Fallback ohne Datenbank: lokale JSON-Dateien unter /data/ (z. B. leads.json, reports.json, topic-policies.json, report-database.json, conversation-events.json).</li>
                  <li>Es werden keine Tonaufnahmen im Dashboard verarbeitet oder bereitgestellt.</li>
                </ul>

                <p className="subtle top-gap"><strong>5.2 Verarbeitete Daten</strong></p>
                <p className="subtle">Verarbeitet werden ausschließlich für den Zweck der Gesprächsdurchführung erforderliche Daten, unter anderem:</p>
                <ul>
                  <li>Firmenname</li>
                  <li>Ansprechpartner</li>
                  <li>Thema des Gesprächs</li>
                  <li>Gesprächsergebnis</li>
                  <li>Termin oder Wiedervorlage</li>
                  <li>Einwilligungsstatus</li>
                  <li>Anzahl der Kontaktversuche</li>
                  <li>Gesprächszusammenfassung</li>
                </ul>

                <p className="subtle top-gap"><strong>5.3 Speicherdauer</strong></p>
                <ul>
                  <li>Alle Gesprächsdaten werden maximal 30 Tage gespeichert, sofern keine gesetzliche Pflicht zur längeren Aufbewahrung besteht.</li>
                  <li>Nach Ablauf der 30 Tage werden die Daten automatisch gelöscht.</li>
                  <li>Gesprächsreports werden ebenfalls nach 30 Tagen gelöscht oder sofort, wenn der Nutzer dies verlangt.</li>
                </ul>

                <p className="subtle top-gap"><strong>5.4 Rechte der Betroffenen</strong></p>
                <p className="subtle">Betroffene können jederzeit:</p>
                <ul>
                  <li>Auskunft über gespeicherte Daten verlangen</li>
                  <li>Berichtigung verlangen</li>
                  <li>Löschung verlangen</li>
                  <li>Widerspruch gegen Verarbeitung einlegen</li>
                  <li>Die Löschfunktion für Reports ist im Dashboard integriert und wirkt sofort auf die gespeicherten Datensätze.</li>
                </ul>

                </details>
                <details className="workspace-rule">
                <summary><span className="workspace-card-icon purple" aria-hidden="true">◈</span><strong>Externe Dienstleister</strong><small>Dienstleister im Laufzeitpfad</small><span className="workspace-rule-link">Details anzeigen</span></summary>
                <ul>
                  <li>Telnyx: Telefonie und Verbindungsstatus</li>
                  <li>OpenAI: Gesprächslogik in freien Dialogphasen</li>
                  <li>ElevenLabs (optional): Sprachsynthese</li>
                </ul>
                <p className="subtle">Alle Dienstleister werden ausschließlich im Rahmen der Auftragsverarbeitung genutzt. Es findet keine Weitergabe zu Werbezwecken statt.</p>
                </details>
                </div>
              </section>

              <CollapsiblePanel id="compliance-technical" title="Technische Systemregeln" collapsible defaultOpen={false}>
                <div className="settings-overview-grid">
                  <div className="mini-panel settings-callout">
                    <h3>Fest im System verdrahtet</h3>
                    <ul className="subtle playbook-fixed-list top-gap">
                      <li>Technische Audio- und Pausenmeldungen waehrend Streaming oder Fehlerfaellen.</li>
                      <li>Das Telnyx-Transferziel ist die im jeweiligen Benutzerkonto hinterlegte reale Rufnummer.</li>
                      <li>Globale Phasenlogik wie Terminbestaetigung, Websocket-Handling und feste Sicherheitsregeln.</li>
                    </ul>
                  </div>
                  <div className="mini-panel settings-callout">
                    <h3>Technische Hinweise</h3>
                    <ul className="subtle playbook-fixed-list top-gap">
                      <li>Kampagneneinstellungen steuern Ziel und Wissen, nicht aber Telnyx-REST oder den Websocket-Lifecycle.</li>
                      <li>Die Weiterleitung an Menschen wird technisch über Worker und Telnyx umgesetzt; Kampagnendaten legen nur den Gesprächskontext fest.</li>
                      <li>Globale Compliance- und Ablaufregeln bleiben separat dokumentiert und sollten nicht in Themenfelder kopiert werden.</li>
                    </ul>
                  </div>
                </div>
              </CollapsiblePanel>
      </section>
      ) : null}

      {activeView === "settings" ? (
      <section className="workspace-page top-section">
              <div className="workspace-intro"><h2>Arbeitsbereich verwalten</h2><p>Alle Einstellungen schnell finden und gezielt bearbeiten.</p></div>
              <div className="workspace-metrics four" aria-label="Einstellungsübersicht">
                <div className="workspace-metric"><span className="workspace-metric-icon" aria-hidden="true">▦</span><div><strong>{playbookTopicOptions.length}</strong><span>Kampagnenthemen</span></div></div>
                {currentUser?.role === "master" ? <div className="workspace-metric"><span className="workspace-metric-icon purple" aria-hidden="true">♙</span><div><strong>{adminUsers.length}</strong><span>Nutzerkonten</span></div></div> : null}
                <div className="workspace-metric"><span className="workspace-metric-icon amber" aria-hidden="true">✦</span><div><strong>{learning.insights.length}</strong><span>Themen mit Lernempfehlungen</span></div></div>
                <div className="workspace-metric"><span className="workspace-metric-icon green" aria-hidden="true">☎</span><div><strong>{anrufEinzelfirmaFromOptions.length}</strong><span>Verfügbare Ausgangsnummern</span></div></div>
              </div>
              <div className="workspace-columns">
                <section className="workspace-card">
                  <div className="workspace-card-heading"><div className="workspace-heading-title"><span className="workspace-card-icon" aria-hidden="true">⚙</span><div><h3>Einstellungsbereiche</h3><p>Wählen Sie den Bereich, den Sie bearbeiten möchten</p></div></div></div>
                  <nav className="workspace-card-body workspace-settings-links" aria-label="Einstellungsbereiche">
                    <button type="button" className="workspace-setting-link" onClick={() => openDisclosure("settings-learning")}><span className="workspace-card-icon amber" aria-hidden="true">✦</span><span><strong>Lernempfehlungen</strong><small>Erkenntnisse aus Gesprächen prüfen und übernehmen</small></span><span aria-hidden="true">›</span></button>
                    <button type="button" className="workspace-setting-link" onClick={() => openDisclosure("settings-campaigns")}><span className="workspace-card-icon" aria-hidden="true">▦</span><span><strong>Kampagnen & Themen</strong><small>Leitfäden, Gesprächsziele und Vorbereitungsfragen</small></span><span aria-hidden="true">›</span></button>
                    {currentUser?.role === "master" ? <button type="button" className="workspace-setting-link" onClick={() => openDisclosure("settings-users")}><span className="workspace-card-icon purple" aria-hidden="true">♙</span><span><strong>Benutzer & Rechte</strong><small>Nutzerkonten, Berechtigungen und Zugänge</small></span><span aria-hidden="true">›</span></button> : null}
                    <button type="button" className="workspace-setting-link" onClick={() => openDisclosure("settings-phones")}><span className="workspace-card-icon green" aria-hidden="true">☎</span><span><strong>Telefonie & Rufnummern</strong><small>Verfügbare und zugewiesene Rufnummern</small></span><span aria-hidden="true">›</span></button>
                  </nav>
                </section>
                <div className="workspace-page">
                  <section className="workspace-card">
                    <div className="workspace-card-heading"><div className="workspace-heading-title"><span className="workspace-card-icon amber" aria-hidden="true">✦</span><div><h3>Lernempfehlungen</h3><p>Gloria lernt aus Gesprächen</p></div></div><button type="button" className="link-button" onClick={() => openDisclosure("settings-learning")}>Ansehen →</button></div>
                    <div className="workspace-card-body"><p className="subtle">Vorschläge prüfen und entscheiden, welche Verbesserungen übernommen werden.</p><span className="workspace-count">{learning.insights.length} Themen mit Empfehlungen</span></div>
                  </section>
                  <section className="workspace-card">
                    <div className="workspace-card-heading"><div className="workspace-heading-title"><span className="workspace-card-icon" aria-hidden="true">▦</span><div><h3>Kampagnenthemen</h3><p>Ihre Themen auf einen Blick</p></div></div><button type="button" className="link-button" onClick={() => openDisclosure("settings-campaigns")}>Alle Themen →</button></div>
                    <div className="workspace-card-body workspace-settings-links">
                      {playbookTopicOptions.slice(0, 3).map((topic) => <button type="button" key={topic} className="workspace-setting-link" onClick={() => { selectPlaybookTopic(topic); openDisclosure("settings-campaigns"); }}><span className="workspace-card-icon" aria-hidden="true">•</span><span><strong>{topic}</strong><small>Leitfaden und Fragen</small></span><span aria-hidden="true">›</span></button>)}
                    </div>
                  </section>
                </div>
              </div>

              <CollapsiblePanel id="settings-learning" title="Lernempfehlungen" collapsible defaultOpen={false}>
                <div className="mini-panel top-gap">
                  <h3>Gloria lernt aus Gesprächen</h3>
                  <ul>
                    {learning.globalSummary.map((item) => <li key={item}>{item}</li>)}
                  </ul>
                  <div className="insight-grid">
                    {learning.insights.map((insight) => (
                      <div key={insight.topic} className="mini-panel">
                        <h3>{insight.topic}</h3>
                        <p className="subtle">{insight.totalConversations} Gespräche · {insight.appointmentRate}% Terminquote</p>
                        <ul>
                          {insight.recommendations.slice(0, 2).map((recommendation) => <li key={recommendation}>{recommendation}</li>)}
                        </ul>
                        <button className="btn ghost" onClick={() => void applyLearning(insight.topic)} disabled={busy}>Optimierung übernehmen</button>
                        <button className="btn" onClick={() => void optimizeWithAI(insight.topic)} disabled={busy} style={{ marginLeft: 6 }}>KI-Optimierung (Vorschau)</button>
                      </div>
                    ))}
                  </div>
                </div>
              </CollapsiblePanel>

              <CollapsiblePanel id="settings-campaigns" title="Kampagnenthemen & Gesprächsleitfäden" collapsible defaultOpen={false}>
                <div className="row spread">
                      <h2>Kampagnenthemen & Gesprächsleitfäden</h2>
                  <div className="row">
                    <select value={detailTopic} onChange={(event) => selectPlaybookTopic(event.target.value as Topic)}>
                      {campaignEditorTopicGroups.map((group) => (
                        <optgroup key={group.label} label={group.label}>
                          {group.topics.map((topic) => (
                            <option key={topic} value={topic}>{topic}</option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                    <button className="btn ghost" onClick={() => setShowNewTopicForm((v) => !v)} style={{ marginLeft: 8 }}>+ Neues Thema</button>
                    <button className="btn ghost" type="button"
                      disabled={busy || !data.topicPolicies.some((policy) => policy.topic === detailTopic)}
                      title="Persönliche Kopie der gespeicherten Kampagne anlegen"
                      onClick={() => { setCopyCampaignSource(detailTopic); setCopyCampaignName(`${detailTopic.slice(0, 100)} - Kopie`); }}>
                      Kampagne kopieren
                    </button>
                    <button
                      className="btn danger"
                      onClick={() => void deleteCampaignTopic(detailTopic)}
                      disabled={busy || (TOPICS as readonly string[]).includes(detailTopic) || !activeDraft}
                      title={(TOPICS as readonly string[]).includes(detailTopic) ? "Standardthemen können nicht gelöscht werden." : "Kampagne löschen"}
                      style={{ marginLeft: 8 }}
                    >
                      Kampagne löschen
                    </button>
                  </div>
                </div>
                <div className="row top-gap">
                  <button className="btn ghost" onClick={() => void applyRecommendedPlaybooksToAccount()} disabled={busy}>
                    Empfohlene Standards für alle verfügbaren Themen übernehmen
                  </button>
                </div>
                <div className="playbook-topic-sections top-gap">
                  <section className="playbook-topic-section">
                    <div className="playbook-topic-section-header">
                      <div>
                        <span className="playbook-kicker">Schnellauswahl Themen</span>
                        <p>{currentUser?.role === "master"
                          ? "Verfügbare Themen für den schnellen Zugriff."
                          : "Hier findest du die vom Master freigegebenen Themen."}</p>
                      </div>
                      <small>{quickSelectionTopics.length}</small>
                    </div>
                    <div className="playbook-topic-pill-list">
                      {quickSelectionTopics.length ? quickSelectionTopics.map((topic) => (
                        <button
                          key={topic}
                          type="button"
                          className={`btn ghost playbook-topic-pill ${detailTopic === topic ? "active" : ""}`}
                          onClick={() => selectPlaybookTopic(topic as Topic)}
                        >
                          {topic}
                        </button>
                      )) : <p className="subtle">Noch keine Themen freigegeben.</p>}
                    </div>
                  </section>

                  <section className="playbook-topic-section">
                    <div className="playbook-topic-section-header">
                      <div>
                        <span className="playbook-kicker">Eigene Themen</span>
                        <p>{currentUser?.role === "master"
                          ? "Deine persönlich angelegten Themen."
                          : "Themen, die du selbst angelegt hast."}</p>
                      </div>
                      <small>{ownPlaybookTopics.length}</small>
                    </div>
                    <div className="playbook-topic-pill-list">
                      {ownPlaybookTopics.length ? ownPlaybookTopics.map((topic) => (
                        <button
                          key={topic}
                          type="button"
                          className={`btn ghost playbook-topic-pill ${detailTopic === topic ? "active" : ""}`}
                          onClick={() => selectPlaybookTopic(topic as Topic)}
                        >
                          {topic}
                        </button>
                      )) : <p className="subtle">Du hast noch keine eigenen Themen angelegt.</p>}
                    </div>
                  </section>

                  {currentUser?.role === "master" ? (
                    <section className="playbook-topic-section">
                      <div className="playbook-topic-section-header">
                        <div>
                          <span className="playbook-kicker">Nutzerthemen</span>
                          <p>Alle selbst angelegten Themen, nach Nutzer sortiert.</p>
                        </div>
                        <small>{adminUserCampaignTopics.reduce((total, entry) => total + entry.topics.length, 0)}</small>
                      </div>
                      {adminUserCampaignTopics.filter((entry) => entry.topics.length > 0).map((entry) => (
                        <div className="playbook-user-topic-group" key={entry.userId}>
                          <strong>{entry.realName || entry.username}</strong>
                          <span className="subtle">{entry.username}</span>
                          <div className="playbook-topic-pill-list">
                            {entry.topics.map((policy) => (
                              <button
                                key={policy.id}
                                type="button"
                                className={`btn ghost playbook-topic-pill ${selectedAdminUserTopic?.username === entry.username && selectedAdminUserTopic.policy.id === policy.id ? "active" : ""}`}
                                onClick={() => setSelectedAdminUserTopic(
                                  selectedAdminUserTopic?.username === entry.username && selectedAdminUserTopic.policy.id === policy.id
                                    ? null
                                    : { username: entry.username, policy },
                                )}
                              >
                                {policy.topic}
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}
                      {!adminUserCampaignTopics.some((entry) => entry.topics.length > 0) ? (
                        <p className="subtle top-gap">Noch keine selbst angelegten Nutzerthemen vorhanden.</p>
                      ) : null}
                      {selectedAdminUserTopic ? (
                        <div className="playbook-user-topic-detail">
                          <strong>{selectedAdminUserTopic.policy.topic}</strong>
                          <span className="subtle">Angelegt von {selectedAdminUserTopic.username}</span>
                          {selectedAdminUserTopic.policy.callObjective ? <p><b>Auftrag:</b> {selectedAdminUserTopic.policy.callObjective}</p> : null}
                          {selectedAdminUserTopic.policy.topicSummary ? <p><b>Thema & Nutzen:</b> {selectedAdminUserTopic.policy.topicSummary}</p> : null}
                          {selectedAdminUserTopic.policy.behavior ? <p><b>Verhalten & Ton:</b> {selectedAdminUserTopic.policy.behavior}</p> : null}
                          {selectedAdminUserTopic.policy.conversationGuardrails ? <p><b>Gesprächsregeln:</b> {selectedAdminUserTopic.policy.conversationGuardrails}</p> : null}
                          {selectedAdminUserTopic.policy.requiredQuestions ? <p><b>Pflichtfragen:</b> {selectedAdminUserTopic.policy.requiredQuestions}</p> : null}
                        </div>
                      ) : null}
                    </section>
                  ) : null}
                </div>
                {copyCampaignSource ? (
                  <div className="row top-gap">
                    <input type="text" aria-label="Name der persönlichen Kampagnenkopie" maxLength={120}
                      value={copyCampaignName} onChange={(event) => setCopyCampaignName(event.target.value)}
                      onKeyDown={(event) => { if (event.key === "Enter") void copyCampaign(); }} style={{ flex: 1 }} />
                    <button className="btn" type="button" onClick={() => void copyCampaign()} disabled={busy || !copyCampaignName.trim()}>Kopie anlegen</button>
                    <button className="btn ghost" type="button" onClick={() => setCopyCampaignSource(null)} disabled={busy}>Abbrechen</button>
                  </div>
                ) : null}
                {showNewTopicForm ? (
                  <div className="row top-gap">
                    <input
                      type="text"
                      aria-label="Kampagnenname"
                      placeholder="Kampagnenname, z. B. Krankenversicherung"
                      value={newTopicInput}
                      onChange={(e) => setNewTopicInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          if (!busy) void handleAddNewTopic();
                        }
                      }}
                      style={{ flex: 1 }}
                    />
                    <button className="btn" onClick={() => void handleAddNewTopic()} disabled={busy || !newTopicInput.trim()} style={{ marginLeft: 8 }}>Anlegen</button>
                    <button className="btn ghost" onClick={() => { setShowNewTopicForm(false); setNewTopicInput(""); }} style={{ marginLeft: 4 }}>Abbrechen</button>
                  </div>
                ) : null}

                {activeDraft ? (
                  <>
                    <div className="mini-panel playbook-card top-gap">
                      <h3>Kampagne konfigurieren</h3>
                      {isSharedCampaignTopic(detailTopic) ? <p className="subtle" role="status">Gemeinsame Kampagne · {sharedCampaignReadOnly ? "Nur vom Master bearbeitbar" : "Änderungen gelten für alle Nutzer"}</p> : null}
                      <p className="subtle">
                        Gib Gloria einen konkreten Auftrag. Sie nutzt das Fachwissen als Grundlage und führt das Gespräch passend zur Reaktion des Gegenübers – nicht als abgelesenes Skript.
                      </p>
                      <div className="playbook-settings-sections">
                        <details className="playbook-settings-section">
                          <summary><strong>Kampagnenname</strong></summary>
                          <div className="playbook-settings-content">
                            <label>
                              Zugeordnetes Kampagnenthema
                              <input value={detailTopic} readOnly aria-readonly="true" />
                            </label>
                          </div>
                        </details>

                        <details className="playbook-settings-section">
                          <summary><strong>Worker Profil</strong></summary>
                          <div className="playbook-settings-content">
                            <p className="subtle">
                              Diese editierbaren Felder bilden die themenspezifische Worker-Kopie. Die grauen Felder zeigen feste globale Regeln; technische Abläufe bleiben im Worker-Code.
                            </p>
                            <h4 className="sub-heading">Für dieses Kampagnenthema anpassbar</h4>
                            <label>
                              Auftreten und Persönlichkeit
                              <textarea
                                value={activeDraft.workerPersonality ?? ""}
                                readOnly={sharedCampaignReadOnly}
                                rows={4}
                                maxLength={3000}
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: { ...current[detailTopic], workerPersonality: event.target.value },
                                }))}
                              />
                            </label>
                            <label>
                              Dialog- und Gesprächsführung
                              <textarea
                                value={activeDraft.workerConversationFlow ?? ""}
                                readOnly={sharedCampaignReadOnly}
                                rows={4}
                                maxLength={3000}
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: { ...current[detailTopic], workerConversationFlow: event.target.value },
                                }))}
                              />
                            </label>
                            <label>
                              Fragen, Einwände und Ablehnungen
                              <textarea
                                value={activeDraft.workerObjectionHandling ?? ""}
                                readOnly={sharedCampaignReadOnly}
                                rows={4}
                                maxLength={3000}
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: { ...current[detailTopic], workerObjectionHandling: event.target.value },
                                }))}
                              />
                            </label>
                            <label>
                              Empfang und Übergabe
                              <textarea
                                value={activeDraft.workerReceptionHandling ?? ""}
                                readOnly={sharedCampaignReadOnly}
                                rows={4}
                                maxLength={3000}
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: { ...current[detailTopic], workerReceptionHandling: event.target.value },
                                }))}
                              />
                            </label>
                            <h4 className="sub-heading top-gap">Feste Worker-Vorgaben – nicht bearbeitbar</h4>
                            <p className="subtle">
                              Diese globalen Regeln gelten für alle Kampagnen. Zustandsabhängige Termin-, Anruf- und Tool-Logik wird zusätzlich im Worker-Code umgesetzt.
                            </p>
                            <div className="worker-fixed-fields">
                              {FIXED_WORKER_PROFILE_FIELDS.map((field) => (
                                <label key={field.title}>
                                  {field.title}
                                  <textarea value={field.text} disabled readOnly rows={3} />
                                </label>
                              ))}
                            </div>
                          </div>
                        </details>

                        <details className="playbook-settings-section">
                          <summary><strong>Auftrag für Gloria</strong></summary>
                          <div className="playbook-settings-content">
                            {detailTopic === "Outbound Bestandskunden (Jahresgespräch)" ? (
                              <div className="top-gap">
                                <button type="button" className="btn ghost" disabled={busy || sharedCampaignReadOnly} onClick={() => {
                                  const preset = topicPolicyDefaults.find((policy) => policy.id === "skript-outbound-bestandskunden-jahresgespraech");
                                  if (!preset || !window.confirm("Die Jahresgespräch-Vorlage ersetzt die bisherigen Gesprächsanweisungen im Entwurf. Wissensquellen bleiben erhalten. Erst „Kampagne speichern“ übernimmt die Änderung. Fortfahren?")) return;
                                  setDraftScripts((current) => {
                                    const existing = current[detailTopic];
                                    return { ...current, [detailTopic]: {
                                      ...buildDraftFromPreset(detailTopic),
                                      ...preset,
                                      id: existing.id,
                                      topic: existing.topic,
                                      sourceTopic: existing.sourceTopic,
                                      knowledgeSources: existing.knowledgeSources || [],
                                      knowledgeContent: existing.knowledgeContent,
                                      knowledgeFetchedAt: existing.knowledgeFetchedAt,
                                      knowledgeFetchError: existing.knowledgeFetchError,
                                    } };
                                  });
                                  setSaveStatus(null);
                                }}>Neue Jahresgespräch-Vorlage laden</button>
                                <p className="subtle">Lädt die Vorlage nur in den Entwurf. Vorhandene Kundendaten und Gesprächsberichte bleiben unverändert.</p>
                              </div>
                            ) : null}
                            <label>
                              Gesprächsauftrag
                              <textarea
                                value={activeDraft.callObjective ?? ""}
                                readOnly={sharedCampaignReadOnly}
                                rows={5}
                                maxLength={5000}
                                placeholder={"Beispiel: Finde heraus, ob ein Beratungstermin zum Thema sinnvoll ist. Erkläre den passenden Nutzen mit dem Kampagnenwissen und vereinbare bei echtem Interesse einen Termin. Bei Ablehnung respektvoll beenden."}
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: { ...current[detailTopic], callObjective: event.target.value },
                                }))}
                              />
                              {renderReviewButton("callObjective")}
                              <span className="subtle">
                                Beschreibe das gewünschte Ergebnis und wichtige Schwerpunkte (maximal 5.000 Zeichen). Gloria verfolgt diesen Auftrag flexibel, beantwortet erst die Anliegen der Person und nutzt die Wissensquellen für passende, belegte Antworten.
                              </span>
                            </label>
                            <label>
                              Zielgruppe
                              <textarea
                                value={activeDraft.targetAudience ?? ""}
                                readOnly={sharedCampaignReadOnly}
                                rows={3}
                                maxLength={2000}
                                placeholder="Für wen ist das Angebot besonders relevant? Keine Eigenschaften einzelner Personen unterstellen."
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: { ...current[detailTopic], targetAudience: event.target.value },
                                }))}
                              />
                              <span className="subtle">Beschreibe die passende Zielgruppe allgemein, nicht einzelne angerufene Personen.</span>
                            </label>
                            <label>
                              Produkt- oder Angebotskonzept
                              <textarea
                                value={activeDraft.productConcept ?? ""}
                                readOnly={sharedCampaignReadOnly}
                                rows={5}
                                maxLength={5000}
                                placeholder="Welche Leistung oder welches Konzept steht dahinter? Was ist enthalten und was sollte Gloria nicht versprechen?"
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: { ...current[detailTopic], productConcept: event.target.value },
                                }))}
                              />
                              <span className="subtle">Hinterlege die fachlichen Eckpunkte, auf die Gloria sich bei passenden Fragen stützen kann.</span>
                            </label>
                            {detailTopic === "Outbound Bestandskunden (Jahresgespräch)" ? (
                              <>
                                <p className="subtle"><strong>Gesprächsablauf und Terminvereinbarung:</strong> Die Vorgaben stehen im Auftrag und in den Gesprächsregeln. Der Kalender blockiert 90 Minuten einschließlich möglicher Wegezeit; das Gespräch selbst dauert etwa 30 bis 60 Minuten.</p>
                                <p className="subtle"><strong>Gesprächsdokumentation:</strong> Ergebnis, Zusammenfassung, vereinbarter Termin und Gesprächsform werden im vorhandenen Gesprächsreport festgehalten. Vorbereitungsangaben erscheinen in der Gesprächszusammenfassung beziehungsweise im Protokoll.</p>
                              </>
                            ) : null}
                          </div>
                        </details>

                        <details className="playbook-settings-section">
                          <summary><strong>Sprechstil</strong></summary>
                          <div className="playbook-settings-content">
                            <label>
                              Sprechstil auswählen
                              <select
                                value={activeDraft.speakingStyle ?? ""}
                                disabled={sharedCampaignReadOnly}
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: { ...current[detailTopic], speakingStyle: (event.target.value || undefined) as TopicPolicyConfig["speakingStyle"] },
                                }))}
                              >
                                <option value="">Standard</option>
                                <option value="neutral">Sachlich und professionell</option>
                                <option value="warm">Warm und persönlich</option>
                                <option value="concise">Besonders kurz</option>
                              </select>
                              <span className="subtle">{SPEAKING_STYLE_HINTS[activeDraft.speakingStyle ?? ""] ?? SPEAKING_STYLE_HINTS[""]}</span>
                            </label>
                          </div>
                        </details>

                        <details className="playbook-settings-section">
                          <summary><strong>Begrüßung beim Entscheider</strong></summary>
                          <div className="playbook-settings-content">
                            <label>
                              Begrüßungsform
                              <select
                                value={activeDraft.greetingStyle === "plain" ? "plain" : "icebreaker"}
                                disabled={sharedCampaignReadOnly}
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: { ...current[detailTopic], greetingStyle: event.target.value as TopicPolicyConfig["greetingStyle"] },
                                }))}
                              >
                                <option value="icebreaker">Mit Eisbrecher</option>
                                <option value="plain">Ohne Eisbrecher</option>
                              </select>
                              <span className="subtle">Gilt nur für das erste Gespräch mit dem Entscheider, nicht am Empfang und nicht bei Rückrufen.</span>
                            </label>
                          </div>
                        </details>

                        {activeDraft.greetingStyle !== "plain" ? (
                          <details className="playbook-settings-section">
                            <summary><strong>Eisbrecher-Satz</strong></summary>
                            <div className="playbook-settings-content">
                              <label>
                                Eisbrecher-Satz
                                <input
                                  value={activeDraft.icebreakerText ?? DEFAULT_ICEBREAKER}
                                  readOnly={sharedCampaignReadOnly}
                                  maxLength={300}
                                  onChange={(event) => setDraftScripts((current) => ({
                                    ...current,
                                    [detailTopic]: { ...current[detailTopic], icebreakerText: event.target.value },
                                  }))}
                                />
                                {!sharedCampaignReadOnly ? (
                                  <div className="playbook-action-row">
                                    <button type="button" className="btn" disabled={busy} onClick={() => void generateIcebreaker(detailTopic)}>
                                      Neuen Eisbrecher von Gloria generieren
                                    </button>
                                    <button
                                      type="button"
                                      className="btn playbook-reset"
                                      disabled={busy || lastCampaignVersions[`${detailTopic}::icebreakerText`] === undefined}
                                      title="Den Eisbrecher vor der letzten Generierung wiederherstellen."
                                      onClick={() => restoreCampaignField(detailTopic, "icebreakerText")}
                                    >
                                      Zurücksetzen
                                    </button>
                                  </div>
                                ) : null}
                                <span className="subtle">Ein kurzer, harmloser Satz. Du kannst ihn selbst ändern oder von Gloria einen neuen Vorschlag erstellen lassen.</span>
                              </label>
                            </div>
                          </details>
                        ) : null}

                        <details className="playbook-settings-section">
                          <summary><strong>Verbindliche Gesprächsregeln</strong></summary>
                          <div className="playbook-settings-content">
                            <label>
                              Gesprächsregeln
                              <textarea
                                value={activeDraft.conversationGuardrails ?? ""}
                                rows={5}
                                readOnly={sharedCampaignReadOnly}
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: { ...current[detailTopic], conversationGuardrails: event.target.value },
                                }))}
                              />
                              {renderReviewButton("conversationGuardrails")}
                            </label>
                          </div>
                        </details>

                        <details className="playbook-settings-section">
                          <summary><strong>Fragen</strong></summary>
                          <div className="playbook-settings-content">
                            <label>
                              Fragen nach bestätigtem Termin
                              <span className="subtle">Eine Frage pro Zeile, wörtlich so, wie Gloria sie stellt – keine Anweisungen. Gloria fragt sie erst nach Terminbestätigung und Zustimmung ab. Fragen zu Adresse oder Parken werden bei digitalen Terminen automatisch übersprungen.</span>
                              <textarea
                                value={activeDraft.preparationQuestions ?? activeDraft.pkvHealthQuestions ?? ""}
                                readOnly={sharedCampaignReadOnly}
                                rows={6}
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: { ...current[detailTopic], preparationQuestions: event.target.value },
                                }))}
                              />
                              {renderReviewButton("preparationQuestions")}
                            </label>
                          </div>
                        </details>

                        <details className="playbook-settings-section">
                          <summary><strong>Wissensquellen</strong></summary>
                          <div className="playbook-settings-content">
                            <label>
                              Webseiten als Wissensquellen
                              <span className="subtle">
                                Bis zu 6 öffentliche HTTPS-Startseiten, eine URL pro Zeile. Gloria übernimmt auch verlinkte Unterseiten derselben Website (maximal 100 Seiten pro Kampagne). Inhalte werden beim Speichern geladen und danach täglich aktualisiert.
                              </span>
                              <textarea
                                value={(activeDraft.knowledgeSources || []).join("\n")}
                                readOnly={sharedCampaignReadOnly}
                                rows={4}
                                placeholder={"https://example.de/leistungen\nhttps://example.de/faq"}
                                onChange={(event) => setDraftScripts((current) => ({
                                  ...current,
                                  [detailTopic]: {
                                    ...current[detailTopic],
                                    knowledgeSources: event.target.value
                                      .split(/\r?\n/)
                                      .map((source) => source.trim())
                                      .filter(Boolean),
                                  },
                                }))}
                              />
                              {activeDraft.knowledgeSources?.length ? (
                                <span className="subtle" role="status">
                                  {activeDraft.knowledgeFetchError
                                    ? `Letzter Abruf fehlgeschlagen: ${activeDraft.knowledgeFetchError}`
                                    : activeDraft.knowledgeFetchedAt
                                      ? `Wissensseiten zuletzt aktualisiert: ${new Date(activeDraft.knowledgeFetchedAt).toLocaleString("de-DE")}`
                                      : "Wissensseiten werden beim Speichern erstmals geladen."}
                                </span>
                              ) : null}
                            </label>
                          </div>
                        </details>
                      </div>
                      <div className="row top-gap">
                        <button className="btn" onClick={() => void saveScript(detailTopic)} disabled={busy || sharedCampaignReadOnly}>
                          Kampagne speichern
                        </button>
                        {saveStatus ? (
                          <span
                            className="subtle"
                            role="status"
                            style={{ color: saveStatus.type === "success" ? "#1f7a42" : "#b42318", fontWeight: 700 }}
                          >
                            {saveStatus.message}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {false && (<details className="mini-panel playbook-card playbook-details top-gap">
                      <summary><strong>Erweiterte Gesprächsleitfaden-Felder (optional)</strong></summary>
                      <p className="subtle">
                        Die bisherigen Detailfelder bleiben für bestehende Kampagnen erhalten. Neue Kampagnen benötigen sie nicht.
                      </p>
                    <div className="playbook-overview top-gap">
                      <div className="playbook-overview-card primary">
                        <span className="playbook-kicker">Topic-Policy-Cockpit</span>
                        <h3>{detailTopic}</h3>
                        <div className="playbook-topic-meta">
                          <span className="playbook-topic-chip">{detailTopicCategory}</span>
                        </div>
                        <p>
                          Hier sehen und ändern Sie den aktuellen Gesprächsstand für dieses Thema: gemeinsame
                          Leitplanken sowie das getrennte Verhalten am Empfang und beim Entscheider.
                        </p>
                      </div>
                      <div className="playbook-overview-card stat">
                        <span className="playbook-kicker">Konfiguration</span>
                        <strong>{countFilledTopicPolicyFields(activeDraft)}/{TOPIC_POLICY_EDITABLE_FIELDS.length}</strong>
                        <p>aktive Bereiche für dieses Thema</p>
                      </div>
                      <div className="playbook-overview-card stat">
                        <span className="playbook-kicker">Pflichtfragen</span>
                        <strong>{normalizeLineCount(activeDraft.requiredQuestions)}</strong>
                        <p>in Terminierung oder Mail zu sichernde Fragen</p>
                      </div>
                      <div className="playbook-overview-card stat">
                        <span className="playbook-kicker">Modell</span>
                        <strong>{TOPIC_POLICY_EDITABLE_FIELDS.length}</strong>
                        <p>wirksame Steuerfelder pro Thema</p>
                      </div>
                    </div>

                    <p className="subtle top-gap">
                      Änderungen gelten nur für Ihren Account und greifen sofort für neue Gespräche.
                      Kurze, klare Steuertexte sind hier meist wirksamer als lange Textsammlungen.
                    </p>

                    <div className="playbook-grid top-gap">
                      <div className="mini-panel playbook-card">
                        <h3 className="sub-heading"><strong>1. Ziel des Anrufs</strong> <span className="subtle">(gewünschtes Ergebnis)</span></h3>
                        <p className="subtle" style={{ marginTop: 0 }}>
                          Beschreiben Sie, welches Ergebnis Gloria anstrebt. Das ist eine Orientierung für das Gespräch, kein starres Skript.
                        </p>
                        <textarea
                          value={activeDraft.callObjective ?? ""}
                          rows={5}
                          onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], callObjective: event.target.value } }))}
                        />
                      </div>

                      <div className="mini-panel playbook-card">
                        <h3 className="sub-heading"><strong>2. Worum es bei dem Thema geht</strong> <span className="subtle">(Nutzen und Einordnung)</span></h3>
                        <p className="subtle" style={{ marginTop: 0 }}>
                          Hier beschreiben Sie fachlich, worum es im Thema geht, welchen Nutzen der Interessent davon hat
                          und wie Gloria das Thema inhaltlich erklären soll.
                        </p>
                        <textarea
                          value={activeDraft.topicSummary ?? ""}
                          rows={8}
                          onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], topicSummary: event.target.value } }))}
                        />
                      </div>

                      <div className="mini-panel playbook-card">
                        <h3 className="sub-heading"><strong>3. Verhalten & Tonalität</strong> <span className="subtle">(wie Gloria führt)</span></h3>
                        <p className="subtle" style={{ marginTop: 0 }}>
                          Beschreiben Sie, wie Gloria sprechen, führen und auf den Kunden reagieren soll.
                        </p>
                        <textarea
                          value={activeDraft.behavior ?? ""}
                          rows={9}
                          onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], behavior: event.target.value } }))}
                        />
                      </div>

                      <div className="mini-panel playbook-card">
                        <h3 className="sub-heading"><strong>4. Harte Regeln & Verbote</strong> <span className="subtle">(was Gloria immer oder nie tun darf)</span></h3>
                        <p className="subtle" style={{ marginTop: 0 }}>
                          Hier definieren Sie Reihenfolgen, No-Gos, Pflichtverhalten und Grenzen für dieses Thema.
                        </p>
                        <textarea
                          value={activeDraft.conversationGuardrails ?? ""}
                          rows={9}
                          onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], conversationGuardrails: event.target.value } }))}
                        />
                      </div>

                      <div className="mini-panel playbook-card">
                        <h3 className="sub-heading"><strong>5. Fragen nach Terminbestätigung</strong> <span className="subtle">(eine Frage pro Zeile)</span></h3>
                        <p className="subtle" style={{ marginTop: 0 }}>
                          Diese Fragen stellt Gloria erst nach einem bestätigten Termin, einzeln und nur solange der Kunde mitmacht. Bei Ablehnung oder Zeitdruck lässt sie sie aus.
                        </p>
                        <textarea
                          value={activeDraft.requiredQuestions ?? ""}
                          rows={10}
                          onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], requiredQuestions: event.target.value } }))}
                        />
                      </div>

                      <div className="mini-panel playbook-card">
                        <h3 className="sub-heading"><strong>6. Beispielantworten</strong> <span className="subtle">(eine Formulierung pro Zeile)</span></h3>
                        <p className="subtle" style={{ marginTop: 0 }}>
                          Diese Sätze sind Stilvorlagen für natürliche Antworten. Gloria soll sie sinngemäß nutzen und nicht mechanisch wiederholen.
                        </p>
                        <textarea
                          value={activeDraft.exampleSentences ?? ""}
                          rows={10}
                          onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], exampleSentences: event.target.value } }))}
                        />
                      </div>
                    </div>

                    <div className="mini-panel playbook-card top-gap">
                      <h3 className="sub-heading"><strong>7. Empfang & Weiterleitung</strong> <span className="subtle">(Glorias Startrolle)</span></h3>
                      <p className="subtle" style={{ marginTop: 0 }}>
                        Gloria geht zu Gesprächsbeginn grundsätzlich von einem Empfang aus. Erst wenn die Person klar
                        signalisiert, selbst zuständig zu sein, wechselt sie in das Entscheidergespräch.
                      </p>

                      <div className="playbook-grid">
                        <div>
                          <h4 className="sub-heading">Ziel am Empfang</h4>
                          <textarea
                            value={activeDraft.gatekeeperTask ?? ""}
                            rows={6}
                            onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], gatekeeperTask: event.target.value } }))}
                          />
                        </div>

                        <div>
                          <h4 className="sub-heading">Verhalten am Empfang</h4>
                          <textarea
                            value={activeDraft.gatekeeperBehavior ?? ""}
                            rows={6}
                            onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], gatekeeperBehavior: event.target.value } }))}
                          />
                        </div>

                        <div>
                          <h4 className="sub-heading">Kurzer Anlass bei Rückfrage</h4>
                          <textarea
                            value={activeDraft.receptionTopicReason ?? ""}
                            rows={6}
                            onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], receptionTopicReason: event.target.value } }))}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="mini-panel playbook-card top-gap">
                      <h3 className="sub-heading"><strong>8. Entscheidergespräch</strong> <span className="subtle">(Relevanz, Führung und Ergebnis)</span></h3>
                      <p className="subtle" style={{ marginTop: 0 }}>
                        Diese Werte greifen erst, wenn die Zielperson erreicht wurde oder die Person ihre Zuständigkeit bestätigt hat.
                      </p>

                      <div className="playbook-grid">
                        <div>
                          <h4 className="sub-heading">Aufgabe beim Entscheider</h4>
                          <textarea
                            value={activeDraft.decisionMakerTask ?? ""}
                            rows={7}
                            onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], decisionMakerTask: event.target.value } }))}
                          />
                        </div>

                        <div>
                          <h4 className="sub-heading">Verhalten beim Entscheider</h4>
                          <textarea
                            value={activeDraft.decisionMakerBehavior ?? ""}
                            rows={7}
                            onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], decisionMakerBehavior: event.target.value } }))}
                          />
                        </div>

                        <div>
                          <h4 className="sub-heading">Fachlicher Kontext & Kundennutzen</h4>
                          <textarea
                            value={activeDraft.decisionMakerContext ?? ""}
                            rows={7}
                            onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], decisionMakerContext: event.target.value } }))}
                          />
                        </div>

                        <div>
                          <h4 className="sub-heading">Erfolgskriterium / nächster Schritt</h4>
                          <textarea
                            value={activeDraft.appointmentGoal ?? ""}
                            rows={7}
                            onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], appointmentGoal: event.target.value } }))}
                          />
                        </div>
                      </div>
                    </div>

                    <details className="mini-panel playbook-card playbook-details top-gap" open>
                      <summary><strong>9. Gesprächseinstieg & Dialoganker</strong></summary>
                      <p className="subtle">
                        Konkrete Formulierungsanker für Einstieg, Anlass, Bedarf und Nutzen. Gloria nutzt sie sinngemäß und nicht als starres Skript.
                      </p>
                      <div className="playbook-grid">
                        <div>
                          <h4 className="sub-heading">Begrüßung am Empfang</h4>
                          <textarea value={activeDraft.greetingGatekeeper ?? ""} rows={5} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], greetingGatekeeper: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Begrüßung beim Entscheider</h4>
                          <textarea value={activeDraft.greetingDecisionMaker ?? ""} rows={5} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], greetingDecisionMaker: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Grund des Anrufs</h4>
                          <textarea value={activeDraft.reasonForCall ?? ""} rows={5} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], reasonForCall: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Relevanzfrage</h4>
                          <textarea value={activeDraft.relevanceQuestion ?? ""} rows={5} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], relevanceQuestion: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Beitrags- oder Situationsfrage</h4>
                          <textarea value={activeDraft.contributionQuestion ?? ""} rows={5} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], contributionQuestion: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Hochrechnung / Nutzenbrücke</h4>
                          <textarea value={activeDraft.projectionText ?? ""} rows={6} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], projectionText: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Problemaufbau</h4>
                          <textarea value={activeDraft.problemBuildup ?? ""} rows={7} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], problemBuildup: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Übergang zum nächsten Schritt</h4>
                          <textarea value={activeDraft.conceptTransition ?? ""} rows={7} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], conceptTransition: event.target.value } }))} />
                        </div>
                      </div>
                    </details>

                    <details className="mini-panel playbook-card playbook-details top-gap">
                      <summary><strong>10. Fachwissen, Belege & Einwände</strong></summary>
                      <p className="subtle">Themenspezifischer Wissensrahmen und erlaubte Reaktionslinien für Rückfragen und Einwände.</p>
                      <div className="playbook-grid">
                        <div>
                          <h4 className="sub-heading">Kernwissen für die KI</h4>
                          <textarea value={activeDraft.aiKeyInfo ?? ""} rows={9} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], aiKeyInfo: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Erlaubtes Wissen & Grenzen</h4>
                          <textarea value={activeDraft.knowledge ?? ""} rows={9} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], knowledge: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Belegpunkte / belastbare Fakten</h4>
                          <textarea value={activeDraft.proofPoints ?? ""} rows={8} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], proofPoints: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Einwandbibliothek</h4>
                          <textarea value={activeDraft.objectionResponses ?? ""} rows={8} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], objectionResponses: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Aktiver Einwandleitfaden</h4>
                          <textarea value={activeDraft.objectionHandling ?? ""} rows={7} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], objectionHandling: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Menschliche Übergabe</h4>
                          <textarea value={activeDraft.transferHandling ?? ""} rows={7} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], transferHandling: event.target.value } }))} />
                        </div>
                      </div>
                    </details>

                    <details className="mini-panel playbook-card playbook-details top-gap">
                      <summary><strong>11. Terminierung & vorhandene Bausteine</strong></summary>
                      <p className="subtle">Abschluss, Bestätigung und bestehende Fallback-Texte des gewählten Themas.</p>
                      <div className="playbook-grid">
                        <div>
                          <h4 className="sub-heading">Terminübergang / Abschluss</h4>
                          <textarea value={activeDraft.close ?? ""} rows={6} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], close: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Terminbestätigung</h4>
                          <textarea value={activeDraft.appointmentConfirmation ?? ""} rows={6} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], appointmentConfirmation: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Freigegebene Terminslots</h4>
                          <textarea value={activeDraft.availableAppointmentSlots ?? ""} rows={6} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], availableAppointmentSlots: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Einwilligungsfrage</h4>
                          <textarea value={activeDraft.consentPrompt ?? ""} rows={6} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], consentPrompt: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Bestehender Einstieg (Fallback)</h4>
                          <textarea value={activeDraft.opener ?? ""} rows={6} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], opener: event.target.value } }))} />
                        </div>
                        <div>
                          <h4 className="sub-heading">Bestehende Bedarfsfrage (Fallback)</h4>
                          <textarea value={activeDraft.discovery ?? ""} rows={6} onChange={(event) => setDraftScripts((c) => ({ ...c, [detailTopic]: { ...c[detailTopic], discovery: event.target.value } }))} />
                        </div>
                      </div>
                    </details>

                    <details className="mini-panel playbook-card playbook-details top-gap">
                      <summary><strong>12. Vorbereitungsfragen nach Terminbestätigung</strong></summary>
                      <p className="subtle">Optional und themenspezifisch. Der Worker fragt diese Punkte einzeln erst nach bestätigtem Termin und Zustimmung ab. Gesundheitsangaben dürfen übersprungen werden.</p>
                      <div className="playbook-grid">
                        <div className="full-row">
                          <h4 className="sub-heading">Eine Frage pro Zeile</h4>
                          <textarea
                            value={activeDraft.preparationQuestions ?? activeDraft.pkvHealthQuestions ?? ""}
                            rows={12}
                            onChange={(event) => setDraftScripts((current) => ({
                              ...current,
                              [detailTopic]: { ...current[detailTopic], preparationQuestions: event.target.value },
                            }))}
                          />
                        </div>
                      </div>
                    </details>

                    <div className="row top-gap">
                      <button className="btn" onClick={() => void saveScript(detailTopic)} disabled={busy || sharedCampaignReadOnly}>Kampagnenleitfaden speichern</button>
                      <span className="subtle">Der Leitfaden wird gespeichert und für neue Gespräche dieses Themas verwendet.</span>
                    </div>
                    {saveStatus ? (
                      <p
                        className="subtle"
                        role="status"
                        style={{
                          marginTop: 8,
                          color: saveStatus?.type === "success" ? "#1f7a42" : "#b42318",
                          fontWeight: 700,
                        }}
                      >
                        {saveStatus?.message}
                      </p>
                    ) : null}
                    </details>)}
                  </>
                ) : (
                  <p className="subtle">Für diese Kampagne sind noch keine Einstellungen geladen.</p>
                )}
              </CollapsiblePanel>

              <CollapsiblePanel id="settings-users" title="Benutzer & Rechte" collapsible defaultOpen={false}>
                {currentUser?.role === "master" ? (
                  <>
                    <p className="subtle">Master-Admin Bereich: Benutzer vollständig verwalten – inklusive zugewiesener Rufnummer.</p>

                    <div className="mini-panel top-gap">
                      <h3>Neuen Benutzer anlegen</h3>
                      <div className="field-grid top-gap">
                        <div>
                          <label>Benutzername</label>
                          <input value={newUsername} onChange={(event) => setNewUsername(event.target.value)} />
                        </div>
                        <div>
                          <label>Passwort</label>
                          <input type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} />
                        </div>
                        <div>
                          <label>Vollständiger Name</label>
                          <input value={newRealName} onChange={(event) => setNewRealName(event.target.value)} />
                        </div>
                        <div>
                          <label>Firmenname</label>
                          <input value={newCompanyName} onChange={(event) => setNewCompanyName(event.target.value)} />
                        </div>
                        <div className="full-row">
                          <label>Adresse</label>
                          <input value={newAddress} onChange={(event) => setNewAddress(event.target.value)} placeholder="Straße, PLZ Ort" />
                        </div>
                        <div>
                          <label>E-Mail</label>
                          <input type="email" value={newEmail} onChange={(event) => setNewEmail(event.target.value)} />
                        </div>
                        <div>
                          <label>Reale Rufnummer</label>
                          <input value={newRealPhone} onChange={(event) => setNewRealPhone(event.target.value)} placeholder="+49..." />
                        </div>
                        <div>
                          <label>Gesellschaft</label>
                          <input value={newGesellschaft} onChange={(event) => setNewGesellschaft(event.target.value)} placeholder="z. B. Barmenia, Allianz" />
                        </div>
                        <div>
                          <label>Rolle</label>
                          <select value={newRole} onChange={(event) => setNewRole(event.target.value as "master" | "user")}>
                            <option value="user">Nutzer · eigene Daten</option>
                            <option value="master">Master · Teamübersicht und Verwaltung</option>
                          </select>
                        </div>
                      </div>
                      {newRole === "user" ? (
                        <fieldset className="settings-permission-panel top-gap">
                          <legend>Kampagnenzugriff</legend>
                          <p className="subtle">Bestimmen Sie, welche Kampagnenthemen dieser Nutzer verwenden darf.</p>
                          <label className="settings-checkbox-label top-gap">
                            <input
                              className="settings-checkbox"
                              type="checkbox"
                              checked={newAllPlaybookTopics}
                              onChange={(event) => {
                                setNewAllPlaybookTopics(event.target.checked);
                                if (event.target.checked) setNewAllowedPlaybookTopics([]);
                              }}
                            />
                            <span><strong>Alle verfügbaren Themen freigeben</strong></span>
                          </label>
                          {!newAllPlaybookTopics ? (
                            <>
                              <div className="settings-topic-options top-gap">
                                {playbookTopicOptions.map((topic) => (
                                  <label className="settings-checkbox-label" key={topic}>
                                    <input
                                      className="settings-checkbox"
                                      type="checkbox"
                                      checked={newAllowedPlaybookTopics.includes(topic)}
                                      onChange={(event) => {
                                        const next = new Set(newAllowedPlaybookTopics);
                                        if (event.target.checked) next.add(topic);
                                        else next.delete(topic);
                                        setNewAllowedPlaybookTopics(Array.from(next));
                                      }}
                                    />
                                    <span>{topic}</span>
                                  </label>
                                ))}
                              </div>
                              {newAllowedPlaybookTopics.length === 0 ? (
                                <p className="settings-validation-note">Wählen Sie mindestens ein Thema aus.</p>
                              ) : null}
                            </>
                          ) : null}
                        </fieldset>
                      ) : (
                        <div className="settings-permission-note top-gap">
                          <strong>Vollzugriff</strong>
                          <span>Master können alle Kampagnenthemen und Privatkunden-Funktionen verwenden.</span>
                        </div>
                      )}
                      {newRole === "user" ? (
                        <fieldset className="settings-permission-panel top-gap">
                          <legend>Zusätzliche Berechtigungen</legend>
                          <label className="settings-checkbox-label">
                            <input
                              className="settings-checkbox"
                              type="checkbox"
                              checked={newCanCallPrivateCustomers}
                              onChange={(event) => setNewCanCallPrivateCustomers(event.target.checked)}
                            />
                            <span><strong>Privatkunden anrufen freigeben</strong><small>Der Nutzer kann Privatkunden aus dem eigenen Kundenbestand im Bereich „Anrufe“ auswählen.</small></span>
                          </label>
                        </fieldset>
                      ) : null}
                      <div className="row top-gap">
                        <button className="btn" onClick={() => void createUserByAdmin()} disabled={busy}>Benutzer anlegen</button>
                      </div>
                      <p className="subtle top-gap" style={{ fontSize: "0.8rem" }}>
                        Hinweis: Die zugewiesene Rufnummer (Anrufer-ID) kann nach dem Anlegen über „Bearbeiten&quot; gesetzt werden.
                      </p>
                    </div>

                    <div className="mini-panel top-gap">
                      <h3>Benutzerliste</h3>
                      <table className="top-gap">
                        <thead>
                          <tr>
                            <th>Benutzername</th>
                            <th>Name</th>
                            <th>Firma</th>
                            <th>Adresse</th>
                            <th>E-Mail</th>
                            <th>Reale Rufnummer</th>
                            <th>Zugew. Rufnummer</th>
                            <th>Gesellschaft</th>
                            <th>Rolle</th>
                            <th style={{ width: 1 }}>Aktion</th>
                          </tr>
                        </thead>
                        <tbody>
                          {adminUsers.map((entry) => {
                            const isEditing = editingUserId === entry.id;
                            const phone = entry.phoneNumbers?.[0];
                            return (
                              <Fragment key={entry.id}>
                                <tr>
                                  <td>{entry.username}</td>
                                  <td>{entry.realName}</td>
                                  <td>{entry.companyName}</td>
                                  <td>{entry.address || <span className="subtle">—</span>}</td>
                                  <td>{entry.email || <span className="subtle">—</span>}</td>
                                  <td>{entry.realPhone || <span className="subtle">—</span>}</td>
                                  <td>{phone ? `${phone.phoneNumber}${phone.label ? ` (${phone.label})` : ""}` : <span className="subtle">—</span>}</td>
                                  <td>{entry.gesellschaft || <span className="subtle">—</span>}</td>
                                  <td>
                                    <span className={`settings-role-pill ${entry.role === "master" ? "master" : ""}`}>
                                      {entry.role === "master" ? "Master" : "Nutzer"}
                                    </span>
                                    <small className="settings-role-detail">
                                      {entry.role === "master" ? "Teamzugriff" : entry.allowedPlaybookTopics?.length ? `${entry.allowedPlaybookTopics.length} Themen` : "Alle Themen"}
                                    </small>
                                    <small className="settings-role-detail">
                                      {entry.role === "master" ? "Privatkunden-Anrufe verfügbar" : entry.canCallPrivateCustomers ? "Privatkunden-Anrufe freigegeben" : "Keine Privatkunden-Anrufe"}
                                    </small>
                                  </td>
                                  <td>
                                    <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                                      <button
                                        className="btn ghost"
                                        onClick={() => (isEditing ? cancelEditUser() : startEditUser(entry))}
                                        disabled={busy}
                                      >
                                        {isEditing ? "Abbrechen" : "Bearbeiten"}
                                      </button>
                                      <button
                                        className="btn danger"
                                        onClick={() => void deleteUserByAdmin(entry.id, entry.username)}
                                        disabled={busy || currentUser?.id === entry.id}
                                      >
                                        Löschen
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                                {isEditing && editDraft ? (
                                  <tr>
                                    <td colSpan={10} style={{ background: "var(--surface-soft)" }}>
                                      <div className="field-grid">
                                        <div>
                                          <label>Benutzername</label>
                                          <input value={editDraft.username} onChange={(e) => setEditDraft({ ...editDraft, username: e.target.value })} />
                                        </div>
                                        <div>
                                          <label>Vollständiger Name</label>
                                          <input value={editDraft.realName} onChange={(e) => setEditDraft({ ...editDraft, realName: e.target.value })} />
                                        </div>
                                        <div>
                                          <label>Firmenname</label>
                                          <input value={editDraft.companyName} onChange={(e) => setEditDraft({ ...editDraft, companyName: e.target.value })} />
                                        </div>
                                        <div>
                                          <label>E-Mail</label>
                                          <input type="email" value={editDraft.email} onChange={(e) => setEditDraft({ ...editDraft, email: e.target.value })} />
                                        </div>
                                        <div className="full-row">
                                          <label>Adresse</label>
                                          <input value={editDraft.address} onChange={(e) => setEditDraft({ ...editDraft, address: e.target.value })} placeholder="Straße, PLZ Ort" />
                                        </div>
                                        <div>
                                          <label>Zugewiesene Rufnummer (Anrufer-ID)</label>
                                          <select
                                            value={editDraft.assignedPhone}
                                            onChange={(e) => {
                                              const nextNumber = e.target.value;
                                              const selected = assignedPhoneOptions.find((entry) => entry.number === nextNumber);
                                              setEditDraft({
                                                ...editDraft,
                                                assignedPhone: nextNumber,
                                                assignedLabel: selected?.label || (nextNumber ? editDraft.assignedLabel : ""),
                                              });
                                            }}
                                          >
                                            <option value="">Keine Zuweisung</option>
                                            {assignedPhoneOptions.map((entry) => (
                                              <option key={entry.number} value={entry.number}>
                                                {entry.number} ({entry.label})
                                              </option>
                                            ))}
                                          </select>
                                        </div>
                                        <div>
                                          <label>Label</label>
                                          <input value={editDraft.assignedLabel} onChange={(e) => setEditDraft({ ...editDraft, assignedLabel: e.target.value })} placeholder="z. B. Vertrieb" />
                                        </div>
                                        <div>
                                          <label>Reale Rufnummer</label>
                                          <input value={editDraft.realPhone} onChange={(e) => setEditDraft({ ...editDraft, realPhone: e.target.value })} placeholder="+49..." />
                                        </div>
                                        <div>
                                          <label>Gesellschaft</label>
                                          <input value={editDraft.gesellschaft} onChange={(e) => setEditDraft({ ...editDraft, gesellschaft: e.target.value })} placeholder="z. B. Barmenia, Allianz" />
                                        </div>
                                        <div className="full-row">
                                          <label>Firmenangabe in Glorias Vorstellung</label>
                                          <input value={editDraft.introCompanyPhrase} maxLength={160} onChange={(e) => setEditDraft({ ...editDraft, introCompanyPhrase: e.target.value })} placeholder="z. B. von der BarmeniaGothaer in Sprockhövel" />
                                        </div>
                                        <div className="full-row">
                                          <label>Antwort auf „Woher haben Sie meine Nummer?“</label>
                                          <textarea value={editDraft.dataSourceStatement} maxLength={500} rows={2} onChange={(e) => setEditDraft({ ...editDraft, dataSourceStatement: e.target.value })} placeholder="z. B. Herr Duic hat eine Liste mit erfolgreichen Unternehmen zusammengestellt, teilweise durch eigene Recherche und teilweise über die Creditreform." />
                                        </div>
                                        <div>
                                          <label>Rolle</label>
                                          <select value={editDraft.role} onChange={(e) => setEditDraft({ ...editDraft, role: e.target.value as "master" | "user" })} disabled={currentUser?.id === entry.id}>
                                            <option value="user">Nutzer · eigene Daten</option>
                                            <option value="master">Master · Teamübersicht und Verwaltung</option>
                                          </select>
                                        </div>
                                        <div>
                                          <label>Stimme (ElevenLabs)</label>
                                          <select value={editDraft.selectedVoiceId} onChange={(e) => setEditDraft({ ...editDraft, selectedVoiceId: e.target.value })}>
                                            <option value="">Gloria Standard</option>
                                            {availableVoices.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                                          </select>
                                        </div>
                                        {editDraft.role === "user" ? (
                                          <fieldset className="settings-permission-panel full-row">
                                            <legend>Kampagnenzugriff</legend>
                                            <p className="subtle">Nutzer sehen weiterhin nur ihre eigenen Daten. Hier legen Sie ihre freigegebenen Kampagnenthemen fest.</p>
                                            <label className="settings-checkbox-label top-gap">
                                              <input
                                                className="settings-checkbox"
                                                type="checkbox"
                                                checked={editDraft.allPlaybookTopics}
                                                onChange={(event) => setEditDraft({
                                                  ...editDraft,
                                                  allPlaybookTopics: event.target.checked,
                                                  allowedPlaybookTopics: event.target.checked ? [] : editDraft.allowedPlaybookTopics,
                                                })}
                                              />
                                              <span><strong>Alle verfügbaren Themen freigeben</strong></span>
                                            </label>
                                            {!editDraft.allPlaybookTopics ? (
                                              <>
                                                <div className="settings-topic-options top-gap">
                                                  {playbookTopicOptions.map((topic) => (
                                                    <label className="settings-checkbox-label" key={topic}>
                                                      <input
                                                        className="settings-checkbox"
                                                        type="checkbox"
                                                        checked={editDraft.allowedPlaybookTopics.includes(topic)}
                                                        onChange={(event) => {
                                                          const next = new Set(editDraft.allowedPlaybookTopics);
                                                          if (event.target.checked) next.add(topic);
                                                          else next.delete(topic);
                                                          setEditDraft({ ...editDraft, allowedPlaybookTopics: Array.from(next) });
                                                        }}
                                                      />
                                                      <span>{topic}</span>
                                                    </label>
                                                  ))}
                                                </div>
                                                {editDraft.allowedPlaybookTopics.length === 0 ? (
                                                  <p className="settings-validation-note">Wählen Sie mindestens ein Thema aus.</p>
                                                ) : null}
                                              </>
                                            ) : null}
                                          </fieldset>
                                        ) : (
                                          <div className="settings-permission-note full-row">
                                            <strong>Vollzugriff</strong>
                                            <span>Master können alle Kampagnenthemen und Privatkunden-Funktionen verwenden.</span>
                                          </div>
                                        )}
                                        {editDraft.role === "user" ? (
                                          <fieldset className="settings-permission-panel full-row">
                                            <legend>Zusätzliche Berechtigungen</legend>
                                            <label className="settings-checkbox-label">
                                              <input
                                                className="settings-checkbox"
                                                type="checkbox"
                                                checked={editDraft.canCallPrivateCustomers}
                                                onChange={(event) => setEditDraft({ ...editDraft, canCallPrivateCustomers: event.target.checked })}
                                              />
                                              <span><strong>Privatkunden anrufen freigeben</strong><small>Der Nutzer kann Privatkunden aus dem eigenen Kundenbestand im Bereich „Anrufe“ auswählen.</small></span>
                                            </label>
                                          </fieldset>
                                        ) : null}
                                        <div>
                                          <label>Passwort ändern (leer = unverändert)</label>
                                          <input type="password" value={editDraft.password} onChange={(e) => setEditDraft({ ...editDraft, password: e.target.value })} placeholder="Neues Passwort (mind. 6 Zeichen)" />
                                        </div>
                                      </div>
                                      <div className="row top-gap" style={{ gap: 8 }}>
                                        <button className="btn" onClick={() => void saveEditUser(entry)} disabled={busy}>Speichern</button>
                                        <button className="btn ghost" onClick={cancelEditUser} disabled={busy}>Abbrechen</button>
                                      </div>
                                    </td>
                                  </tr>
                                ) : null}
                              </Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    <div id="settings-phones" className="mini-panel top-gap">
                      <h3>Telefonnummern verwalten</h3>
                      <p className="subtle">
                        Hier sehen Sie alle hinterlegten Telefonnummern und können neue Nummern direkt einem Benutzer zuweisen.
                      </p>
                      <div className="field-grid top-gap">
                        <div>
                          <label>Benutzer</label>
                          <select value={newPhoneUserId} onChange={(event) => setNewPhoneUserId(event.target.value)}>
                            <option value="">Bitte wählen</option>
                            {adminUsers.map((entry) => (
                              <option key={entry.id} value={entry.id}>
                                {entry.username} · {entry.realName}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label>Telefonnummer</label>
                          <input
                            value={newPhoneNumber}
                            onChange={(event) => setNewPhoneNumber(event.target.value)}
                            placeholder="+49..."
                          />
                        </div>
                        <div>
                          <label>Label</label>
                          <input
                            value={newPhoneLabel}
                            onChange={(event) => setNewPhoneLabel(event.target.value)}
                            placeholder="z. B. Vertrieb Inbound"
                          />
                        </div>
                      </div>
                      <div className="row top-gap">
                        <button className="btn" onClick={() => void createPhoneByAdmin()} disabled={busy}>
                          Telefonnummer hinzufügen
                        </button>
                      </div>

                      <table className="top-gap">
                        <thead>
                          <tr>
                            <th>Benutzer</th>
                            <th>Label</th>
                            <th>Rufnummer</th>
                            <th>Status</th>
                            <th style={{ width: 1 }}>Aktion</th>
                          </tr>
                        </thead>
                        <tbody>
                          {managedPhoneNumbers.map((entry) => {
                            const owner = adminUsers.find((user) => user.id === entry.userId);
                            return (
                              <tr key={entry.id}>
                                <td>{owner ? `${owner.username} · ${owner.realName}` : entry.userId}</td>
                                <td>{entry.label}</td>
                                <td>{entry.phoneNumber}</td>
                                <td>{entry.active ? "aktiv" : "inaktiv"}</td>
                                <td>
                                  <button
                                    className="btn danger"
                                    onClick={() => void deletePhoneByAdmin(entry.id, entry.phoneNumber)}
                                    disabled={busy}
                                  >
                                    Löschen
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                ) : (
                  <div id="settings-phones">
                    <p className="subtle">Ihre zugewiesenen Rufnummern:</p>
                    <table className="top-gap">
                      <thead>
                        <tr><th>Label</th><th>Rufnummer</th><th>Status</th></tr>
                      </thead>
                      <tbody>
                        {managedPhoneNumbers.map((entry) => (
                          <tr key={entry.id}>
                            <td>{entry.label}</td>
                            <td>{entry.phoneNumber}</td>
                            <td>{entry.active ? "aktiv" : "inaktiv"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CollapsiblePanel>
      </section>
      ) : null}

      {selectedLeadForHistory && (() => {
        const latestReport = selectedLeadReports[0];
        const hasAppointment = selectedLeadReports.some((report) => report.outcome === "Termin");
        const hasRejection = selectedLeadReports.some((report) => report.outcome === "Absage");
        const hasCallback = selectedLeadReports.some((report) => report.outcome === "Wiedervorlage");
        const callbackCount = selectedLeadReports.filter((report) => report.outcome === "Wiedervorlage").length;
        const callCount = selectedLeadReports.length;
        const upcomingDate = selectedLeadForHistory.nextCallAt || latestReport?.nextCallAt;
        const statusHeadline = hasAppointment
          ? "Termin vereinbart"
          : hasRejection
            ? "Absage erhalten"
            : hasCallback
              ? "Wiedervorlage aktiv"
              : selectedLeadForHistory.status === "angerufen"
                ? "In Bearbeitung"
                : selectedLeadForHistory.status === "wiedervorlage"
                  ? "Wiedervorlage aktiv"
                  : selectedLeadForHistory.status === "absage"
                    ? "Absage"
                    : selectedLeadForHistory.status === "termin"
                      ? "Termin"
                      : "Offen";

        return (
          <div className="modal-overlay" onClick={() => setSelectedLeadForHistory(null)}>
            <div className="modal lead-history-modal" onClick={(event) => event.stopPropagation()}>
              <button className="modal-close" onClick={() => setSelectedLeadForHistory(null)}>✕</button>
              <h2>Auftragshistorie: {selectedLeadForHistory.company}</h2>
              <p className="subtle" style={{ marginTop: 6 }}>
                Ansprechpartner: {selectedLeadForHistory.contactName || "-"} · Thema: {selectedLeadForHistory.topic}
              </p>

              <div className="lead-status-grid top-gap">
                <div className="mini-panel">
                  <label className="lead-kicker">Aktueller Stand</label>
                  <h3 style={{ marginTop: 4 }}>{statusHeadline}</h3>
                  <p className="subtle" style={{ marginTop: 6 }}>
                    Letzter Kontakt: {latestReport ? formatDate(latestReport.conversationDate) : "Noch kein Anruf protokolliert"}
                  </p>
                  <p className="subtle" style={{ marginTop: 6 }}>
                    Nächster geplanter Anruf: {formatDate(upcomingDate)}
                  </p>
                </div>
                <div className="mini-panel">
                  <label className="lead-kicker">Auftragskennzahlen</label>
                  <div className="lead-status-pills top-gap">
                    <span className="status-pill">Anrufversuche: {selectedLeadForHistory.attempts}</span>
                    <span className="status-pill">Reports: {callCount}</span>
                    <span className="status-pill">Wiedervorlagen: {callbackCount}</span>
                    <span className={`status-pill ${hasAppointment ? "ok" : ""}`}>Termin: {hasAppointment ? "Ja" : "Nein"}</span>
                    <span className={`status-pill ${hasRejection ? "danger" : ""}`}>Absage: {hasRejection ? "Ja" : "Nein"}</span>
                    <span className={`status-pill ${hasCallback ? "warn" : ""}`}>Wiedervorlage offen: {hasCallback ? "Ja" : "Nein"}</span>
                  </div>
                </div>
              </div>

              <div className="report-detail-grid top-gap">
                <div className="report-detail-field">
                  <label>Lead-Status</label>
                  <p>{selectedLeadForHistory.status}</p>
                </div>
                <div className="report-detail-field">
                  <label>Telefon</label>
                  <p>{selectedLeadForHistory.phone || selectedLeadForHistory.directDial || "-"}</p>
                </div>
                <div className="report-detail-field">
                  <label>E-Mail</label>
                  <p>{selectedLeadForHistory.email || "-"}</p>
                </div>
                <div className="report-detail-field">
                  <label>Ort</label>
                  <p>{selectedLeadForHistory.location || "-"}</p>
                </div>
                <div className="report-detail-field report-detail-full">
                  <label>Notiz</label>
                  <p>{selectedLeadForHistory.note || "-"}</p>
                </div>
              </div>

              <div className="report-detail-field report-detail-full top-gap">
                <label>Anrufhistorie</label>
                {selectedLeadReports.length > 0 ? (
                  <div className="lead-history-list">
                    {selectedLeadReports.map((report) => (
                      <div key={report.id} className="lead-history-item">
                        <div className="row spread" style={{ alignItems: "flex-start" }}>
                          <div>
                            <strong>{formatDate(report.conversationDate)}</strong>
                            <p className="subtle" style={{ margin: "4px 0 0" }}>
                              Ergebnis: {formatReportResult(report)}
                              {report.appointmentAt ? ` · Termin: ${formatDate(report.appointmentAt)}` : ""}
                              {report.nextCallAt ? ` · Nächster Anruf: ${formatDate(report.nextCallAt)}` : ""}
                            </p>
                          </div>
                          <button className="btn ghost" onClick={() => setSelectedReport(report)}>
                            Vollen Report öffnen
                          </button>
                        </div>
                        {report.summary ? (
                          <p className="lead-history-summary">{report.summary.slice(0, 320)}{report.summary.length > 320 ? " ..." : ""}</p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="subtle" style={{ marginTop: 8 }}>
                    Für diese Firma liegen noch keine Gesprächsreports vor. Der Auftrag ist aktuell im Lead-Status sichtbar und wird bei neuen Anrufen hier automatisch ergänzt.
                  </p>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {selectedReport && (() => {
        const openTicket = selectedTicketId ? tickets.find((entry) => entry.id === selectedTicketId) : undefined;
        const conversationLines = buildConversationLines(selectedReport.summary || "");
        const timelineEntries = transcriptEvents.length > 0
          ? transcriptEvents
          : conversationLines.map((entry, index) => ({
            id: `summary-${index}`,
            speaker: entry.speaker as "Gloria" | "Interessent",
            text: entry.text,
            createdAt: selectedReport.conversationDate,
            spokenAt: undefined,
            latencyMs: undefined,
          }));
        const gloriaLatencies = transcriptEvents
          .filter((entry) => entry.speaker === "Gloria" && typeof entry.latencyMs === "number")
          .map((entry) => entry.latencyMs as number);
        const averageLatency = gloriaLatencies.length
          ? Math.round(gloriaLatencies.reduce((sum, latency) => sum + latency, 0) / gloriaLatencies.length)
          : undefined;
        const slowLatencyCount = gloriaLatencies.filter((latency) => latency > 1500).length;
        const lostStage = selectedReport.outcome !== "Termin" && selectedReport.outcome !== "Wiedervorlage"
          ? detectLostStage(selectedReport.summary || "")
          : null;

        return (
          <div className="modal-overlay" onClick={() => { setSelectedReport(null); setSelectedTicketId(null); }}>
            <div className="modal" onClick={(event) => event.stopPropagation()}>
              <button className="modal-close" onClick={() => { setSelectedReport(null); setSelectedTicketId(null); }}>✕</button>
              {openTicket && openTicket.reportId === selectedReport.id ? (
                <div className="ticket-panel">
                  <div className="ticket-panel-head">
                    <span className={`ticket-dot ${ticketDotClass(openTicket.status)}`} aria-hidden="true" />
                    <strong>Ticket: {openTicket.status}</strong>
                  </div>
                  <p className="subtle">Gemeldet von {openTicket.reporterName || "–"} am {formatDate(openTicket.createdAt)} · Abschließend bearbeitet: {openTicket.closedAt ? formatDate(openTicket.closedAt) : "noch nicht"}</p>
                  <p className="summary-box" style={{ whiteSpace: "pre-wrap" }}><strong>Hinweis des Nutzers:</strong>{"\n"}{openTicket.note}</p>
                  {currentUser?.role === "master" ? (
                    <div className="ticket-panel-controls">
                      <label>Status
                        <select value={openTicket.status} onChange={(event) => void updateTicket(openTicket.id, { status: event.target.value as ReportTicket["status"] })}>
                          <option value="offen">offen</option>
                          <option value="in Prüfung">in Prüfung</option>
                          <option value="erledigt">erledigt</option>
                        </select>
                      </label>
                      <label>Notiz / Rückmeldung
                        <textarea rows={2} defaultValue={openTicket.masterNote} onBlur={(event) => { if (event.target.value !== openTicket.masterNote) void updateTicket(openTicket.id, { masterNote: event.target.value }); }} />
                      </label>
                      <button type="button" className="btn danger" onClick={() => { void removeTicket(openTicket.id); setSelectedReport(null); setSelectedTicketId(null); }}>Ticket löschen</button>
                    </div>
                  ) : openTicket.masterNote ? (
                    <p className="summary-box" style={{ whiteSpace: "pre-wrap" }}><strong>Rückmeldung:</strong>{"\n"}{openTicket.masterNote}</p>
                  ) : null}
                </div>
              ) : null}
              <h2>{selectedReport.company}</h2>
              <div className="row" style={{ marginTop: 8 }}>
                <span className={`status ${selectedReport.outcome === "Absage" ? "absage" : selectedReport.outcome === "Wiedervorlage" ? "wiedervorlage" : ""}`} title={formatOutcomeLabel(selectedReport.outcome)}>
                  {formatReportResult(selectedReport)}
                </span>
                <span className="subtle" style={{ fontSize: "0.85rem" }}>{formatDate(selectedReport.conversationDate)}</span>
                {selectedReport.summary.includes("Testanruf ohne CRM-Zuordnung") ? <span className="subtle" style={{ fontSize: "0.85rem" }}>Testanruf ohne CRM-Kontakt</span> : null}
              </div>

              <div className="report-detail-grid">
                <div className="report-detail-field">
                  <label>Ansprechpartner</label>
                  <p>{selectedReport.contactName || "–"}</p>
                </div>
                <div className="report-detail-field">
                  <label>Thema</label>
                  <p>{selectedReport.topic}</p>
                </div>
                <div className="report-detail-field">
                  <label>Direkte Durchwahl</label>
                  <p>{selectedReport.directDial || "–"}</p>
                </div>
                <div className="report-detail-field">
                  <label>Gesprächsversuche</label>
                  <p>{selectedReport.attempts}</p>
                </div>
                <div className="report-detail-field">
                  <label>Terminart</label>
                  <p>{selectedReport.appointmentMode || selectedReport.summary.match(/Durchführung:\s*([^\n.]+)/i)?.[1]?.trim() || "–"}</p>
                </div>
                {/* Outcome analysis */}
                <div className="report-detail-field report-detail-full">
                  <label>Gesprächsergebnis</label>
                  {selectedReport.outcome === "Termin" ? (
                    <p className="summary-box" style={{ background: "rgba(47,143,87,0.1)", borderColor: "rgba(47,143,87,0.3)" }}>
                      ✓ Termin vereinbart{selectedReport.appointmentAt ? ` am ${formatDate(selectedReport.appointmentAt)}` : ""}
                    </p>
                  ) : selectedReport.outcome === "Wiedervorlage" ? (
                    <p className="summary-box" style={{ background: "rgba(183,135,34,0.12)", borderColor: "rgba(183,135,34,0.3)" }}>
                      ⟳ Wiedervorlage{selectedReport.nextCallAt ? ` – nächster Anruf am ${formatDate(selectedReport.nextCallAt)}` : ""}
                    </p>
                  ) : selectedReport.outcome === "Absage" ? (
                    <p className="summary-box" style={{ background: "rgba(194,77,77,0.1)", borderColor: "rgba(194,77,77,0.3)" }}>
                      ✗ Absage — verloren bei: <strong>{lostStage}</strong>
                    </p>
                  ) : selectedReport.summary.toLowerCase().includes("abgebrochen") ? (
                    <p className="summary-box" style={{ background: "rgba(130,100,160,0.08)", borderColor: "rgba(130,100,160,0.2)" }}>
                      – Gespräch abgebrochen — verloren bei: <strong>{lostStage}</strong>
                    </p>
                  ) : (
                    <p className="summary-box" style={{ background: "rgba(100,120,160,0.08)", borderColor: "rgba(100,120,160,0.2)" }}>
                      – Nicht erreicht / kein Kontakt — verloren bei: <strong>{lostStage}</strong>
                    </p>
                  )}
                </div>

                <div className="report-detail-field report-detail-full">
                  <label>Gesprächszusammenfassung</label>
                  <p className="summary-box" style={{ whiteSpace: "pre-wrap" }}>
                    {getConversationSummary(selectedReport.summary) || "Keine Zusammenfassung vorhanden."}
                  </p>
                </div>

                <section className="conversation-history-section report-detail-full">
                  <label>Gesprächsprotokoll</label>
                  <p className="subtle" style={{ marginTop: 0, marginBottom: 8 }}>
                    {transcriptSource === "transcript_events" ? "Vollständiger Live-Mitschnitt mit Reaktionszeit pro Gloria-Antwort." : timelineEntries.length > 0 ? "Im Report gesicherter Fallback-Mitschnitt; Reaktionszeiten sind hierfür nicht verfügbar." : "Lade den vollständigen Gesprächsverlauf."}
                  </p>
                  {transcriptLoading ? (
                    <p className="subtle" style={{ marginTop: 6 }}>Wird geladen …</p>
                  ) : timelineEntries.length === 0 ? (
                    <p className="subtle" style={{ marginTop: 6 }}>Für diesen Anruf liegt kein technischer Mitschnitt vor. Die Gesprächszusammenfassung finden Sie direkt darunter.</p>
                  ) : (
                    <div className="conversation-history-list">
                      {averageLatency !== undefined && (
                        <p className="subtle" style={{ margin: "0 0 4px" }}>
                          Durchschnitt: {(averageLatency / 1000).toFixed(2)} s | Langsame Antworten über 1,5 s: {slowLatencyCount} | Höchste Reaktionszeit: {(Math.max(...gloriaLatencies) / 1000).toFixed(2)} s
                        </p>
                      )}
                      {timelineEntries.map((entry) => {
                        const isGloria = entry.speaker === "Gloria";
                        const ts = entry.spokenAt || entry.createdAt;
                        const tsLabel = ts
                          ? new Date(ts).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
                          : "";
                        return (
                          <div
                            key={entry.id}
                            style={{
                              padding: "8px 10px",
                              borderRadius: 6,
                              background: isGloria ? "rgba(40, 92, 180, 0.06)" : "rgba(190, 130, 30, 0.06)",
                              borderLeft: `3px solid ${isGloria ? "var(--blue-600)" : "var(--gold-600)"}`,
                            }}
                          >
                            <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
                              <span
                                style={{
                                  fontWeight: 700,
                                  fontSize: "0.78rem",
                                  color: isGloria ? "var(--blue-600)" : "var(--gold-600)",
                                }}
                              >
                                {entry.speaker}
                              </span>
                              {tsLabel && (
                                <span className="subtle" style={{ fontSize: "0.72rem", fontFamily: "monospace" }}>
                                  {tsLabel}
                                </span>
                              )}
                              {isGloria && typeof entry.latencyMs === "number" && (
                                <span
                                  style={{
                                    fontSize: "0.72rem",
                                    fontFamily: "monospace",
                                    color:
                                      entry.latencyMs > 2500
                                        ? "#b54545"
                                        : entry.latencyMs > 1500
                                          ? "#a07020"
                                          : "#3a8c4a",
                                  }}
                                  title="Reaktionszeit: Pause zwischen Ende der Anrufer-Aussage und Glorias Sprechbeginn."
                                >
                                  Reaktion: {(entry.latencyMs / 1000).toFixed(2)} s
                                </span>
                              )}
                            </div>
                            <div style={{ marginTop: 4, fontSize: "0.92rem", lineHeight: 1.45 }}>{entry.text}</div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {selectedReport.callSid && (
                  <div className="report-detail-field">
                    <label>Call-SID</label>
                    <p style={{ fontFamily: "monospace", fontSize: "0.82rem", color: "#4f6588" }}>{selectedReport.callSid}</p>
                  </div>
                )}
                {selectedReport.outcome === "Termin" && selectedReport.callSid && shouldGenerateAppointmentPdf(selectedReport.topic) && (
                  <div className="report-detail-field">
                    <label>Kundenterminbogen</label>
                    <a
                      className="btn ghost"
                      href={`/api/export/appointment-form?callSid=${encodeURIComponent(selectedReport.callSid)}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      PDF öffnen
                    </a>
                  </div>
                )}
                <div className="report-detail-field">
                  <label>E-Mail-Report an</label>
                  <p>{selectedReport.emailedTo || "–"}</p>
                </div>

                {/* Delete whole report */}
                {!openTicket ? (
                <div className="report-detail-field report-detail-full" style={{ borderTop: "1px solid var(--mist-200)", paddingTop: 14, marginTop: 4 }}>
                  <button
                    className="btn danger"
                    onClick={() => void deleteReport(selectedReport.id)}
                    disabled={busy}
                  >Report komplett löschen</button>
                </div>
                ) : null}
              </div>
            </div>
          </div>
        );
      })()}
    </GloriaAppShell>
  );
}
