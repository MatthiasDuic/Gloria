import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { defaultLeads, defaultReports, defaultScripts } from "./sample-data";
import {
  appendCallTranscriptEventToPostgres,
  appendConversationEventToPostgres,
  bootstrapUserScriptsFromDefaults,
  clearReportRecordingInPostgres,
  diagnosePostgresConnection,
  deleteAllReportsFromPostgres,
  deleteReportFromPostgres,
  deleteReportsOlderThanInPostgres,
  getLastPostgresFailureReason,
  isDatabaseUrlConfigured,
  reserveCallAppointment,
  readCampaignListsStateFromPostgres,
  readConversationEventsFromPostgres,
  findUserById,
  readLeadsFromPostgres,
  readReportDatabaseFromPostgres,
  readReportByCallSidFromPostgres,
  readScriptsFromPostgres,
  readUserScriptsFromPostgres,
  writeCampaignListsStateToPostgres,
  writeLeadsToPostgres,
  writeScriptToPostgres,
  writeReportDatabaseToPostgres,
  writeUserScriptToPostgres,
  writeScriptsToPostgres,
  readCalendarEventsFromPostgres,
  saveCalendarEventToPostgres,
  deleteCalendarEventFromPostgres,
  deleteUserScriptFromPostgres,
} from "./report-db";
import type { RecordingEntry, ReportDatabase } from "./report-db";
import type {
  CallReport,
  CalendarEvent,
  CallSource,
  ConversationEvent,
  DashboardData,
  LeadActivity,
  Lead,
  LeadProductDetail,
  MetricSummary,
  ReportOutcome,
  ScriptConfig,
  Topic,
} from "./types";
import { isSharedCampaignTopic, mayUseSharedCampaignTopic, resolveCampaignPolicies, TOPICS } from "./types";
import { buildLeadProductRecord, CampaignContactSelectionError, getCompanyContactPersons, getCallSource, isDueGloriaTask, isLegacyLeadOfferProduct, isLeadCustomer, migrateLegacyLeadOffer, normalizeLeadBirthDate, normalizeLeadOffers, normalizeLeadProductDetails, type CampaignContactSelection } from "./crm-helpers";
import { getMissingCrmFields } from "./crm-enrichment";

const DATA_DIR = path.join(process.cwd(), "data");
const LEADS_FILE = path.join(DATA_DIR, "leads.json");
const REPORTS_FILE = path.join(DATA_DIR, "reports.json");
const REPORT_DB_FILE = path.join(DATA_DIR, "report-database.json");
const EVENTS_FILE = path.join(DATA_DIR, "conversation-events.json");
const SCRIPTS_FILE = path.join(DATA_DIR, "topic-policies.json");
const LEGACY_SCRIPTS_FILE = path.join(DATA_DIR, "scripts.json");
const CAMPAIGN_STATE_FILE = path.join(DATA_DIR, "campaign-state.json");
const CALENDAR_EVENTS_FILE = path.join(DATA_DIR, "calendar-events.json");

async function readCalendarEventFile(): Promise<CalendarEvent[]> {
  try {
    return JSON.parse(await readFile(CALENDAR_EVENTS_FILE, "utf8")) as CalendarEvent[];
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

export async function listCalendarEvents(userId: string): Promise<CalendarEvent[]> {
  const database = await readCalendarEventsFromPostgres(userId);
  return database ?? (await readCalendarEventFile()).filter((event) => event.userId === userId);
}

export async function saveCalendarEvent(userId: string, input: Omit<CalendarEvent, "id" | "userId" | "createdAt">, id?: string): Promise<CalendarEvent> {
  const existing = id ? (await listCalendarEvents(userId)).find((event) => event.id === id) : undefined;
  if (id && !existing) throw new Error("Kalendereintrag nicht gefunden.");
  const event: CalendarEvent = { ...input, id: existing?.id || randomUUID(), userId, createdAt: existing?.createdAt || new Date().toISOString() };
  if (!await saveCalendarEventToPostgres(event)) {
    if (process.env.VERCEL) throw new Error("Kalendereinträge benötigen eine konfigurierte Datenbank.");
    const events = await readCalendarEventFile();
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(CALENDAR_EVENTS_FILE, JSON.stringify([...events.filter((item) => item.id !== event.id), event], null, 2));
  }
  return event;
}

export async function deleteCalendarEvent(userId: string, id: string): Promise<boolean> {
  const result = await deleteCalendarEventFromPostgres(id, userId);
  if (result !== null) return result;
  if (process.env.VERCEL) throw new Error("Kalendereinträge benötigen eine konfigurierte Datenbank.");
  const events = await readCalendarEventFile();
  const next = events.filter((event) => event.id !== id || event.userId !== userId);
  if (next.length === events.length) return false;
  await writeFile(CALENDAR_EVENTS_FILE, JSON.stringify(next, null, 2));
  return true;
}

/** Retry configuration for transient PostgreSQL errors */
const POSTGRES_RETRY_CONFIG = {
  maxAttempts: 3,
  delayMs: [200, 500, 1000], // exponential backoff: 200ms, 500ms, 1000ms
};

/**
 * Retry wrapper for PostgreSQL operations that may fail transiently.
 * Logs failures and alerts on final failure.
 */
async function withPostgresRetry<T>(
  operation: () => Promise<T | null>,
  operationName: string,
): Promise<T | null> {
  for (let attempt = 1; attempt <= POSTGRES_RETRY_CONFIG.maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const isLastAttempt = attempt === POSTGRES_RETRY_CONFIG.maxAttempts;
      const message = error instanceof Error ? error.message : String(error);
      const delayMs = POSTGRES_RETRY_CONFIG.delayMs[attempt - 1] || 1000;

      if (isLastAttempt) {
        console.error(
          `[ALERT] PostgreSQL ${operationName} failed after ${attempt} attempts: ${message}`,
        );
        // Will fall back to file storage
        return null;
      }

      console.warn(
        `PostgreSQL ${operationName} attempt ${attempt} failed (${message}), retrying in ${delayMs}ms...`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return null;
}

interface CampaignListState {
  userId?: string;
  listId: string;
  listName: string;
  active: boolean;
  sourceListId?: string;
  campaignTopic?: Topic;
  startedAt?: string;
  stoppedAt?: string;
  lastRunAt?: string;
}

interface CampaignStateFile {
  lists: CampaignListState[];
}

export type ActiveCampaignList = CampaignListState;

export async function listActiveCampaignLists(): Promise<ActiveCampaignList[]> {
  const state = await readCampaignState();
  return state.lists.filter((entry) => entry.active && !entry.listId.startsWith("crm-search-"));
}

interface StoredConversationEvent extends ConversationEvent {
  userId?: string;
}

function normalizeTopicPolicies(scripts: ScriptConfig[]): ScriptConfig[] {
  return scripts.map((script) => ({
    ...script,
    topicSummary: script.topicSummary || script.callObjective || "",
    behavior: script.behavior || "",
    conversationGuardrails: script.conversationGuardrails || "",
    requiredQuestions: script.requiredQuestions || script.requiredData || "",
    preparationQuestions: script.preparationQuestions || script.pkvHealthQuestions || "",
  }));
}

async function readLegacyPlaybooksFile(): Promise<ScriptConfig[]> {
  try {
    const raw = await readFile(LEGACY_SCRIPTS_FILE, "utf8");
    const parsed = JSON.parse(raw) as ScriptConfig[];
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed;
    }
  } catch {
    // No legacy file — fall back to defaults.
  }
  return defaultScripts;
}

async function ensureFile<T>(filePath: string, fallback: T) {
  await mkdir(DATA_DIR, { recursive: true });

  try {
    await readFile(filePath, "utf8");
  } catch {
    try {
      await writeFile(filePath, JSON.stringify(fallback, null, 2), "utf8");
    } catch {
      // Ignore write errors on read-only runtimes; caller will use fallback in-memory.
    }
  }
}

async function readJson<T>(filePath: string, fallback: T): Promise<T> {
  await ensureFile(filePath, fallback);

  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    try {
      await writeFile(filePath, JSON.stringify(fallback, null, 2), "utf8");
    } catch {
      // Ignore write errors on read-only runtimes.
    }
    return fallback;
  }
}

async function writeJson<T>(filePath: string, data: T) {
  await mkdir(DATA_DIR, { recursive: true });
  try {
    await writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
  } catch {
    // Allow callers to continue in runtimes without writable filesystem.
  }
}

async function writeJsonStrict<T>(filePath: string, data: T) {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
}

function buildRecordingEntries(reports: CallReport[]): RecordingEntry[] {
  return reports
    .filter((report) => report.callSid && report.recordingUrl)
    .map((report) => ({
      id: `rec-${report.callSid}`,
      callSid: report.callSid as string,
      company: report.company,
      contactName: report.contactName,
      topic: report.topic,
      recordingUrl: report.recordingUrl as string,
      createdAt: report.conversationDate,
    }));
}

async function readReportDatabase(userId?: string): Promise<ReportDatabase> {
  const postgresData = await readReportDatabaseFromPostgres(userId);

  if (postgresData) {
    return postgresData;
  }

  await mkdir(DATA_DIR, { recursive: true });

  try {
    const raw = await readFile(REPORT_DB_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<ReportDatabase>;
    const parsedReports = Array.isArray(parsed.reports) ? parsed.reports : [];
    const scopedReports = userId
      ? parsedReports.filter((report) => report.userId === userId)
      : parsedReports;
    const reportCallSids = new Set(
      scopedReports
        .map((report) => report.callSid)
        .filter((callSid): callSid is string => Boolean(callSid)),
    );
    const parsedRecordings = Array.isArray(parsed.recordings) ? parsed.recordings : [];
    const scopedRecordings = userId
      ? parsedRecordings.filter((recording) => reportCallSids.has(recording.callSid))
      : parsedRecordings;
    return {
      reports: scopedReports,
      recordings: scopedRecordings,
    };
  } catch {
    const legacyReports = await readJson(REPORTS_FILE, defaultReports);
    const scopedLegacyReports = userId
      ? legacyReports.filter((report) => report.userId === userId)
      : legacyReports;
    const migrated: ReportDatabase = {
      reports: scopedLegacyReports,
      recordings: buildRecordingEntries(scopedLegacyReports),
    };
    if (!userId) {
      await writeJson(REPORT_DB_FILE, migrated);
    }
    return migrated;
  }
}

async function readReportDatabaseWithMode(userId?: string): Promise<{
  data: ReportDatabase;
  mode: "postgres" | "file";
}> {
  const postgresData = await withPostgresRetry(
    () => readReportDatabaseFromPostgres(userId),
    `readReportDatabase(userId=${userId})`,
  );

  if (postgresData) {
    return { data: postgresData, mode: "postgres" };
  }

  console.info("Falling back to file storage for report database");
  const fileData = await readReportDatabase(userId);
  return { data: fileData, mode: "file" };
}

async function writeReportDatabase(data: ReportDatabase) {
  const wroteToPostgres = await writeReportDatabaseToPostgres(data);

  if (wroteToPostgres) {
    return;
  }

  await writeJson(REPORT_DB_FILE, data);
  await writeJson(REPORTS_FILE, data.reports);
}

function normalizeTopic(input: string): Topic {
  const value = input.trim().toLowerCase();

  if (value.includes("krankenversicherung") && value.includes("betrieb")) {
    return "betriebliche Krankenversicherung";
  }
  if (value.includes("altersvorsorge") || value === "bav") {
    return "betriebliche Altersvorsorge";
  }
  if (value.includes("gewerb")) {
    return "gewerbliche Versicherungen";
  }
  if (value.includes("privat") && value.includes("krankenversicherung")) {
    return "private Krankenversicherung";
  }
  return input.trim();
}

async function filterScriptsByUserAccess(
  scripts: ScriptConfig[],
  userId?: string,
): Promise<ScriptConfig[]> {
  const configuredScripts = scripts.filter((script) => script.topic.trim());
  if (!userId) {
    return configuredScripts;
  }

  const user = await findUserById(userId);
  if (!user) {
    return [];
  }

  return configuredScripts.filter(
    (script) => !isSharedCampaignTopic(script.topic) || mayUseSharedCampaignTopic(user, script.topic),
  );
}

async function persistTranscriptChunkEvent(payload: {
  userId?: string;
  callSid?: string;
  summaryChunk?: string;
  company?: string;
  topic?: Topic;
  step?: string;
}) {
  const callSid = payload.callSid?.trim();
  const chunk = payload.summaryChunk?.trim();
  if (!callSid || !chunk) {
    return;
  }

  const lines = chunk.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (line.startsWith("[Script:")) {
      continue;
    }

    if (line.startsWith("Gloria:")) {
      const text = line.replace(/^Gloria:\s*/i, "").trim();
      if (text) {
        await appendCallTranscriptEventToPostgres({
          callSid,
          userId: payload.userId,
          speaker: "Gloria",
          text,
        });
        if (payload.company && payload.topic) {
          await appendConversationEvent(
            {
              callSid,
              company: payload.company,
              topic: payload.topic,
              step: payload.step || "conversation",
              eventType: "utterance_gloria",
              text,
            },
            { userId: payload.userId },
          );
        }
      }
      continue;
    }

    if (line.startsWith("Interessent:")) {
      const text = line.replace(/^Interessent:\s*/i, "").trim();
      if (text) {
        await appendCallTranscriptEventToPostgres({
          callSid,
          userId: payload.userId,
          speaker: "Interessent",
          text,
        });
        if (payload.company && payload.topic) {
          await appendConversationEvent(
            {
              callSid,
              company: payload.company,
              topic: payload.topic,
              step: payload.step || "conversation",
              eventType: "utterance_caller",
              text,
            },
            { userId: payload.userId },
          );
        }
      }
    }
  }
}

function detectCsvDelimiter(line: string): string {
  const candidates = [",", ";", "\t", "|"];
  let best = ",";
  let bestCount = -1;

  for (const delimiter of candidates) {
    const count = line.split(delimiter).length - 1;
    if (count > bestCount) {
      best = delimiter;
      bestCount = count;
    }
  }

  return best;
}

function parseCsvLine(line: string, delimiter = ","): string[] {
  const values: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];

    if (char === '"') {
      const nextChar = line[index + 1];
      if (inQuotes && nextChar === '"') {
        current += '"';
        index += 1;
        continue;
      }

      inQuotes = !inQuotes;
      continue;
    }

    if (char === delimiter && !inQuotes) {
      values.push(current.trim());
      current = "";
      continue;
    }

    current += char;
  }

  values.push(current.trim());
  return values;
}

function normalizeHeaderKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[ä]/g, "ae")
    .replace(/[ö]/g, "oe")
    .replace(/[ü]/g, "ue")
    .replace(/[ß]/g, "ss")
    .replace(/[^a-z0-9]/g, "");
}

function createLeadId(indexHint = 0): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `lead-${crypto.randomUUID()}`;
  }

  return `lead-${Date.now()}-${indexHint}-${Math.random().toString(36).slice(2, 10)}`;
}

function ensureUniqueLeadIds(leads: Lead[]): Lead[] {
  const seen = new Set<string>();

  return leads.map((lead, index) => {
    let nextId = (lead.id || "").trim();

    if (!nextId || seen.has(nextId)) {
      nextId = createLeadId(index);
    }

    seen.add(nextId);

    if (nextId === lead.id) {
      return lead;
    }

    return {
      ...lead,
      id: nextId,
    };
  });
}

const CSV_HEADER_ALIASES: Record<string, string[]> = {
  customerKind: ["customerkind", "kundentyp", "kundeart", "typ"],
  customerOwner: ["customerowner", "zuweisung", "owner", "vertriebseinheit"],
  company: ["company", "firma", "unternehmen", "firmenname", "kundenname", "firmakundenname"],
  contactName: ["contactname", "ansprechpartner", "kontakt", "kontaktperson", "name"],
  birthDate: ["birthdate", "geburtsdatum", "geburtstag"],
  website: ["website", "webseite", "url"],
  industry: ["industry", "branche"],
  phone: ["phone", "telefon", "telefonnummer", "rufnummer", "nummer"],
  directDial: ["directdial", "durchwahl", "direktdurchwahl", "direktwahlmobil", "mobil", "mobilnummer", "handy"],
  additionalPhones: ["additionalphones", "weiteretelefonnummern", "weitererufnummern", "zusatznummern", "telefon2", "telefonnummern"],
  email: ["email", "mail", "e-mail"],
  location: ["location", "ort", "stadt"],
  address: ["address", "gesamtadresse", "firmenadresse", "anschrift"],
  addressStreet: ["addressstreet", "strasse", "straße", "strasseundnummer", "strasseundhausnummer"],
  addressPostalCode: ["addresspostalcode", "plz", "postleitzahl"],
  addressCity: ["addresscity", "stadt", "ort"],
  addressCountry: ["addresscountry", "land", "country"],
  registryNumber: ["registrynumber", "handelsregisternummer", "handelsregisternr"],
  registryCourt: ["registrycourt", "registergericht"],
  foundedYear: ["foundedyear", "gruendungsjahr", "gründungsjahr"],
  employeeCount: ["employeecount", "mitarbeiterzahl", "mitarbeiter"],
  vatId: ["vatid", "ustid", "ustidnr", "umsatzsteuerid"],
  products: ["products", "produkt", "produkte", "product"],
  productCategory: ["productcategory", "produktkategorie"],
  productLabel: ["productlabel", "produkttarif", "produktname", "tarif"],
  productStatus: ["productstatus", "antragsstatus", "produktstatus"],
  expectedUnits: ["expectedunits", "erwarteteeinheiten"],
  expectedCommissionEUR: ["expectedcommissioneur", "erwarteteprovision", "erwarteteprovisioneur"],
  productNote: ["productnote", "produktnotiz"],
  topic: ["topic", "thema", "bereich"],
  note: ["note", "notiz", "bemerkung", "hinweis"],
  nextCallAt: ["nextcallat", "naechsteranruf", "nachsteranruf", "naechsterrueckruf", "ruckrufzeitpunkt", "callback", "rueckruf"],
};

function normalizeCustomerKind(value: string): Lead["customerKind"] {
  const normalized = value.trim().toLowerCase().replace(/ä/g, "ae");
  if (["privat", "privatkunde", "private", "person", "p"].includes(normalized)) return "privat";
  if (["firma", "firmenkunde", "unternehmen", "business", "b2b", "geschaeft", "geschaeftskunde"].includes(normalized)) {
    return "firma";
  }
  return undefined;
}

function normalizeCustomerOwner(value: string): Lead["customerOwner"] {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (/barmenia|gothaer/.test(normalized)) return "BarmeniaGothaer";
  if (/agentur|duic/.test(normalized)) return "Agentur-Duic";
  return undefined;
}

function splitProducts(value: string): string[] {
  return value
    .split(/[;,|\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function splitSemicolonValues(value: string): string[] {
  const entries = value.split(/[;\n]/).map((entry) => entry.trim());
  while (entries.length && !entries[entries.length - 1]) entries.pop();
  return entries.length ? entries : [];
}

function parseImportedDecimal(value: string): number {
  const normalized = value.trim().replace(/\s/g, "");
  const decimalValue = normalized.includes(",")
    ? normalized.replace(/\./g, "").replace(",", ".")
    : normalized;
  return Number(decimalValue);
}

function parseCustomerProductStatus(value: string): LeadProductDetail["applicationStatus"] {
  const normalized = value.trim().toLowerCase().replace(/ä/g, "ae");
  if (!normalized || ["interested", "interessiert"].includes(normalized)) return "interested";
  if (["application_submitted", "antrag gestellt", "antraggestellt"].includes(normalized)) return "application_submitted";
  if (["active", "aktiv", "abgeschlossen", "aktiv / abgeschlossen"].includes(normalized)) return "active";
  if (["rejected", "abgelehnt"].includes(normalized)) return "rejected";
  return undefined;
}

function splitContactNames(value: string): string[] {
  return [...new Set(value.split(/\s*\/\s*/).map((name) => name.trim()).filter(Boolean))];
}

export function buildHeaderIndex(headerRow: string[]): Record<string, number> {
  const normalizedHeader = headerRow.map((value) => normalizeHeaderKey(value));
  const indexMap: Record<string, number> = {};

  for (const [canonical, aliases] of Object.entries(CSV_HEADER_ALIASES)) {
    const candidates = aliases.map((entry) => normalizeHeaderKey(entry));
    // Prefer alias order over column order for deterministic header mapping.
    const idx = candidates.reduce<number>((found, candidate) => {
      if (found >= 0) {
        return found;
      }
      return normalizedHeader.indexOf(candidate);
    }, -1);
    if (idx >= 0) {
      indexMap[canonical] = idx;
    }
  }

  return indexMap;
}

async function readConversationEvents(userId?: string): Promise<ConversationEvent[]> {
  const postgresData = await readConversationEventsFromPostgres(userId);

  if (postgresData) {
    return postgresData;
  }

  const fileEvents = await readJson<StoredConversationEvent[]>(EVENTS_FILE, []);
  const scopedEvents = userId
    ? fileEvents.filter((event) => event.userId === userId)
    : fileEvents;
  return scopedEvents.map(({ userId: _userId, ...event }) => event);
}

async function readScriptsWithMode(userId?: string): Promise<{
  data: ScriptConfig[];
  mode: "postgres" | "file";
}> {
  if (userId) {
    const userScripts = await withPostgresRetry(
      () => readUserScriptsFromPostgres(userId),
      `readUserScripts(userId=${userId})`,
    );
    if (userScripts === null && isDatabaseUrlConfigured()) {
      throw new Error("Der gespeicherte Gesprächsleitfaden ist vorübergehend nicht verfügbar. Standardinhalte werden nicht übernommen.");
    }

    if (userScripts) {
      const shared = await withPostgresRetry(() => readScriptsFromPostgres(), "readSharedScripts(global)");
      if (shared === null && isDatabaseUrlConfigured()) throw new Error("Die gemeinsamen Gesprächsaufträge sind nicht verfügbar.");
      return {
        data: await filterScriptsByUserAccess(normalizeTopicPolicies(resolveCampaignPolicies(shared || [], userScripts)), userId),
        mode: "postgres",
      };
    }

  }

  const postgresData = await withPostgresRetry(
    () => readScriptsFromPostgres(),
    "readScripts(global)",
  );
  if (postgresData === null && isDatabaseUrlConfigured()) {
    throw new Error("Der gespeicherte Gesprächsleitfaden ist vorübergehend nicht verfügbar. Standardinhalte werden nicht übernommen.");
  }

  if (postgresData) {
    return {
      data: await filterScriptsByUserAccess(normalizeTopicPolicies(postgresData), userId),
      mode: "postgres",
    };
  }

  console.info("Falling back to file storage for topic policies");
  const fallbackScripts = await readJson(SCRIPTS_FILE, await readLegacyPlaybooksFile());
  const bootstrappedToPostgres = await writeScriptsToPostgres(fallbackScripts);

  if (bootstrappedToPostgres) {
    return { data: normalizeTopicPolicies(fallbackScripts), mode: "postgres" };
  }

  return {
    data: await filterScriptsByUserAccess(normalizeTopicPolicies(fallbackScripts), userId),
    mode: "file",
  };
}

async function readScripts(userId?: string): Promise<ScriptConfig[]> {
  const scriptsState = await readScriptsWithMode(userId);
  return scriptsState.data;
}

export async function getTelephonyTopicPolicies(userId?: string) {
  const scripts = await readScriptsWithMode(userId);
  return { topicPolicies: scripts.data, topicPoliciesStorageMode: scripts.mode };
}

async function readLeads(userId?: string): Promise<Lead[]> {
  const postgresLeads = await readLeadsFromPostgres(userId);
  if (postgresLeads) {
    return postgresLeads;
  }

  const fileLeads = await readJson(LEADS_FILE, defaultLeads);
  if (!userId) {
    return fileLeads;
  }

  return fileLeads.filter((lead) => lead.userId === userId);
}

export async function getLeadById(leadId: string, userId?: string): Promise<Lead | undefined> {
  if (!leadId) return undefined;
  const leads = await readLeads(userId);
  return leads.find((lead) => lead.id === leadId);
}

type LeadEmailInput = {
  source: "gloria" | "outlook";
  subject: string;
  body?: string;
  to?: string;
  sentAt?: string;
};

type LeadTaskInput = {
  title: string;
  topic?: string;
  dueAt?: string;
  assignee?: "user" | "gloria";
};

function appendLeadActivity(lead: Lead, activity: LeadActivity): Lead {
  const next = [activity, ...(lead.activities || [])]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 200);
  return { ...lead, activities: next };
}

export async function deleteLeadActivities(leadId: string, activityIds: string[], userId?: string): Promise<Lead | undefined> {
  const leads = await readLeads(userId);
  const lead = leads.find((entry) => entry.id === leadId);
  const ids = new Set(activityIds);
  if (!lead || [...ids].some((id) => !lead.activities?.some((entry) => entry.id === id))) return undefined;
  const remaining = (lead.activities || []).filter((entry) => !ids.has(entry.id));
  const updatedLead = { ...lead, activities: remaining.length ? remaining : undefined };
  await writeLeads(leads.map((entry) => entry.id === leadId ? updatedLead : entry), userId);
  return updatedLead;
}

function normalizeLeadTasks(tasks: Lead["tasks"]): Lead["tasks"] {
  if (!tasks?.length) return undefined;
  const next = tasks
    .map((task) => ({
      ...task,
      title: task.title.trim(),
    }))
    .filter((task) => task.title)
    .slice(0, 100);
  return next.length ? next : undefined;
}

function normalizeLeadActivities(activities: Lead["activities"]): Lead["activities"] {
  if (!activities?.length) return undefined;
  const next = activities
    .map((entry) => ({ ...entry, message: entry.message.trim() }))
    .filter((entry) => entry.message)
    .slice(0, 200);
  return next.length ? next : undefined;
}

function normalizeLeadPipeline(pipeline: Lead["crmPipeline"]): Lead["crmPipeline"] {
  if (!pipeline) return undefined;
  const stage = pipeline.stage;
  if (!stage) return undefined;
  return {
    stage,
    valueEUR: typeof pipeline.valueEUR === "number" && Number.isFinite(pipeline.valueEUR) ? pipeline.valueEUR : undefined,
    probability: typeof pipeline.probability === "number"
      ? Math.max(0, Math.min(100, Math.round(pipeline.probability)))
      : undefined,
    expectedCloseAt: pipeline.expectedCloseAt || undefined,
    updatedAt: new Date().toISOString(),
  };
}

function normalizeLeadAffiliations(affiliations: Lead["affiliations"]): Lead["affiliations"] {
  if (!affiliations?.length) return undefined;
  const next = affiliations
    .map((entry) => ({
      id: entry.id || `aff-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      companyId: entry.companyId || undefined,
      companyName: String(entry.companyName || "").trim(),
      role: String(entry.role || "Mitarbeiter").trim() || "Mitarbeiter",
      createdAt: entry.createdAt || new Date().toISOString(),
    }))
    .filter((entry) => entry.companyName);
  return next.length ? next : undefined;
}

function normalizeEmailHistory(history: Lead["emailHistory"]): Lead["emailHistory"] {
  if (!history?.length) return undefined;
  const next = history
    .map((entry) => ({
      ...entry,
      subject: entry.subject.trim(),
      body: entry.body?.trim() || undefined,
      to: entry.to?.trim() || undefined,
    }))
    .filter((entry) => entry.subject);
  return next.length ? next : undefined;
}

export async function updateLeadDetails(
  leadId: string,
  updates: Partial<Lead>,
  userId?: string,
): Promise<Lead | undefined> {
  if (!leadId) return undefined;
  const leads = await readLeads(userId);
  const previousLead = leads.find((lead) => lead.id === leadId);
  let updatedLead: Lead | undefined;
  const nextLeads = leads.map((lead) => {
    if (lead.id !== leadId) return lead;
    const lifecycle = updates.lifecycle ?? lead.lifecycle;
    const customerKind = updates.customerKind ?? lead.customerKind;
    const previousProductDetails = normalizeLeadProductDetails(lead.productDetails ?? lead.products) || [];
    const legacyOffers = previousProductDetails.filter(isLegacyLeadOfferProduct).map(migrateLegacyLeadOffer);
    const requestedProductDetails = normalizeLeadProductDetails(updates.productDetails ?? lead.productDetails ?? lead.products) || [];
    const productDetails = requestedProductDetails.filter((product) => !isLegacyLeadOfferProduct(product));
    const previousOffers = lead.offers || [];
    const normalizedOffers = updates.offers !== undefined
      ? normalizeLeadOffers(updates.offers) || []
      : normalizeLeadOffers([...previousOffers, ...legacyOffers]) || [];
    const requestedOfferIds = new Set(normalizedOffers.map((offer) => offer.id));
    const retainedPoliciedOffers = previousOffers.filter((offer) =>
      offer.convertedProductId && !requestedOfferIds.has(offer.id));
    const offers = [...normalizedOffers, ...retainedPoliciedOffers].map((offer) => {
      const previousOffer = previousOffers.find((entry) => entry.id === offer.id);
      if (previousOffer?.convertedProductId) {
        return { ...offer, status: "policied" as const, convertedProductId: previousOffer.convertedProductId };
      }
      if (offer.status !== "policied") {
        return { ...offer, convertedProductId: undefined };
      }
      if (previousOffer?.status !== "accepted" && previousOffer?.status !== "policied") {
        throw new Error("Nur zuvor angenommene Angebote können policiert werden.");
      }
      const productId = `product-from-offer-${offer.id}`;
      if (!productDetails.some((product) => product.id === productId)) {
        productDetails.push(buildLeadProductRecord({
          id: productId,
          category: offer.category,
          label: offer.label,
          premium: offer.premium,
          paymentMethod: offer.paymentMethod,
          valuationSum: offer.valuationSum,
          startDate: offer.startDate,
          endDate: offer.endDate,
          applicationStatus: "active",
          createdAt: new Date().toISOString(),
        }));
      }
      return { ...offer, convertedProductId: productId };
    });
    const nextLead: Lead = {
      ...lead,
      status: updates.status ?? lead.status,
      nextCallAt: updates.nextCallAt !== undefined ? updates.nextCallAt || undefined : lead.nextCallAt,
      lifecycle,
      company: updates.company ?? lead.company,
      customerKind,
      customerOwner: updates.customerOwner ?? lead.customerOwner,
      contactName: updates.contactName ?? lead.contactName,
      contactNames: updates.contactNames ?? lead.contactNames,
      contactGroupNames: updates.contactGroupNames ?? lead.contactGroupNames,
      phone: updates.phone ?? lead.phone,
      directDial: updates.directDial ?? lead.directDial,
      additionalPhones: updates.additionalPhones ?? lead.additionalPhones,
      email: updates.email ?? lead.email,
      birthDate: updates.birthDate ?? lead.birthDate,
      website: updates.website ?? lead.website,
      industry: updates.industry ?? lead.industry,
      location: updates.location ?? lead.location,
      address: updates.address ?? lead.address,
      addressStreet: updates.addressStreet ?? lead.addressStreet,
      addressPostalCode: updates.addressPostalCode ?? lead.addressPostalCode,
      addressCity: updates.addressCity ?? lead.addressCity,
      addressCountry: updates.addressCountry ?? lead.addressCountry,
      registryNumber: updates.registryNumber ?? lead.registryNumber,
      registryCourt: updates.registryCourt ?? lead.registryCourt,
      foundedYear: updates.foundedYear ?? lead.foundedYear,
      employeeCount: updates.employeeCount ?? lead.employeeCount,
      vatId: updates.vatId ?? lead.vatId,
      bankDetails: updates.bankDetails !== undefined
        ? [updates.bankDetails.accountHolder, updates.bankDetails.iban, updates.bankDetails.bic, updates.bankDetails.bankName].some((value) => value.trim()) ? {
          accountHolder: updates.bankDetails.accountHolder.trim(),
          iban: updates.bankDetails.iban.replace(/\s+/g, "").toUpperCase(),
          bic: updates.bankDetails.bic.replace(/\s+/g, "").toUpperCase(),
          bankName: updates.bankDetails.bankName.trim(),
        } : undefined
        : lead.bankDetails,
      products: updates.products ?? (productDetails.length ? productDetails.map((product) => product.label) : undefined),
      productDetails: productDetails.length ? productDetails : undefined,
      offers: offers.length ? offers : undefined,
      affiliations: normalizeLeadAffiliations(updates.affiliations ?? lead.affiliations),
      topic: lifecycle === "customer" && customerKind === "firma" ? "" : updates.topic ?? lead.topic,
      note: updates.note ?? lead.note,
      notes: updates.notes ?? lead.notes,
      crmCompanyData: updates.crmCompanyData ?? lead.crmCompanyData,
      emailHistory: normalizeEmailHistory(updates.emailHistory ?? lead.emailHistory),
      tasks: normalizeLeadTasks(updates.tasks ?? lead.tasks),
      activities: normalizeLeadActivities(updates.activities ?? lead.activities),
      crmPipeline: normalizeLeadPipeline(updates.crmPipeline ?? lead.crmPipeline),
    };
    const before = {
      status: lead.status,
      nextCallAt: lead.nextCallAt,
      lifecycle: lead.lifecycle,
      company: lead.company,
      customerKind: lead.customerKind,
      customerOwner: lead.customerOwner,
      contactName: lead.contactName,
      contactNames: lead.contactNames,
      contactGroupNames: lead.contactGroupNames,
      phone: lead.phone,
      directDial: lead.directDial,
      additionalPhones: lead.additionalPhones,
      email: lead.email,
      birthDate: lead.birthDate,
      website: lead.website,
      industry: lead.industry,
      location: lead.location,
      address: lead.address,
      addressStreet: lead.addressStreet,
      addressPostalCode: lead.addressPostalCode,
      addressCity: lead.addressCity,
      addressCountry: lead.addressCountry,
      registryNumber: lead.registryNumber,
      registryCourt: lead.registryCourt,
      foundedYear: lead.foundedYear,
      employeeCount: lead.employeeCount,
      vatId: lead.vatId,
      bankDetails: lead.bankDetails,
      products: lead.products,
      productDetails: lead.productDetails,
      offers: lead.offers,
      affiliations: lead.affiliations,
      topic: lead.topic,
      note: lead.note,
      notes: lead.notes,
      crmCompanyData: lead.crmCompanyData,
      crmPipeline: lead.crmPipeline,
    };
    const after = {
      status: nextLead.status,
      nextCallAt: nextLead.nextCallAt,
      lifecycle: nextLead.lifecycle,
      company: nextLead.company,
      customerKind: nextLead.customerKind,
      customerOwner: nextLead.customerOwner,
      contactName: nextLead.contactName,
      contactNames: nextLead.contactNames,
      contactGroupNames: nextLead.contactGroupNames,
      phone: nextLead.phone,
      directDial: nextLead.directDial,
      additionalPhones: nextLead.additionalPhones,
      email: nextLead.email,
      birthDate: nextLead.birthDate,
      website: nextLead.website,
      industry: nextLead.industry,
      location: nextLead.location,
      address: nextLead.address,
      addressStreet: nextLead.addressStreet,
      addressPostalCode: nextLead.addressPostalCode,
      addressCity: nextLead.addressCity,
      addressCountry: nextLead.addressCountry,
      registryNumber: nextLead.registryNumber,
      registryCourt: nextLead.registryCourt,
      foundedYear: nextLead.foundedYear,
      employeeCount: nextLead.employeeCount,
      vatId: nextLead.vatId,
      bankDetails: nextLead.bankDetails,
      products: nextLead.products,
      productDetails: nextLead.productDetails,
      offers: nextLead.offers,
      affiliations: nextLead.affiliations,
      topic: nextLead.topic,
      note: nextLead.note,
      notes: nextLead.notes,
      crmCompanyData: nextLead.crmCompanyData,
      crmPipeline: nextLead.crmPipeline,
    };
    const changed = JSON.stringify(after) !== JSON.stringify(before);
    if (!changed) {
      updatedLead = nextLead;
      return updatedLead;
    }
    const changedFields = Object.keys(after).filter((key) => {
      const k = key as keyof typeof after;
      return JSON.stringify(after[k]) !== JSON.stringify(before[k]);
    });
    const message = changedFields.length
      ? `Kundendaten aktualisiert: ${changedFields.join(", ")}`
      : "Kundendaten aktualisiert.";
    updatedLead = appendLeadActivity(nextLead, {
      id: `activity-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type: updates.note !== undefined && changedFields.length === 1 && changedFields[0] === "note" ? "note_updated" : "details_updated",
      message,
      createdAt: new Date().toISOString(),
    });
    return updatedLead;
  });
  if (!updatedLead) return undefined;
  await writeLeads(nextLeads, userId);
  if (updatedLead.userId && previousLead && (updates.productDetails !== undefined || updates.offers !== undefined)) {
    const remainingProducts = new Set((updatedLead.productDetails || []).map((product) => product.id));
    const remainingOffers = new Set((updatedLead.offers || []).map((offer) => offer.id));
    const removed = (previousLead.productDetails || []).some((product) => !remainingProducts.has(product.id))
      || (previousLead.offers || []).some((offer) => !remainingOffers.has(offer.id));
    if (removed) {
      try {
        const { pruneCrmDocumentsForLead } = await import("./crm-documents");
        await pruneCrmDocumentsForLead(updatedLead.userId, updatedLead.id, { productIds: remainingProducts, offerIds: remainingOffers });
      } catch (error) {
        console.error("Dokumentbereinigung fehlgeschlagen:", error);
        throw new Error("Die Änderung wurde gespeichert, aber zugehörige Dokumente konnten nicht bereinigt werden.");
      }
    }
  }
  return updatedLead;
}

async function removeDeletedLeadDocuments(removedLeads: Lead[]) {
  const owned = removedLeads.filter((lead) => lead.userId);
  if (!owned.length) return;
  try {
    const { deleteCrmDocumentsForLead } = await import("./crm-documents");
    for (const lead of owned) {
      if (lead.userId) await deleteCrmDocumentsForLead(lead.userId, lead.id);
    }
  } catch (error) {
    console.error("Dokumentbereinigung fehlgeschlagen:", error);
    throw new Error("Die Kontakte wurden gelöscht, aber zugehörige Dokumente konnten nicht bereinigt werden.");
  }
}

export async function deleteLeads(leadIds: string[], userId?: string): Promise<{ removed: number }> {
  const uniqueIds = new Set(leadIds.map((id) => String(id || "").trim()).filter(Boolean));
  if (uniqueIds.size === 0) return { removed: 0 };
  const leads = await readLeads(userId);
  const nextLeads = leads.filter((lead) => !uniqueIds.has(lead.id));
  const removed = leads.length - nextLeads.length;
  if (removed > 0) {
    await writeLeads(nextLeads, userId);
    await removeDeletedLeadDocuments(leads.filter((lead) => uniqueIds.has(lead.id)));
  }
  return { removed };
}

export async function appendLeadEmailHistory(
  leadId: string,
  emailInput: LeadEmailInput,
  userId?: string,
): Promise<Lead | undefined> {
  if (!leadId || !emailInput.subject.trim()) return undefined;
  const leads = await readLeads(userId);
  let updatedLead: Lead | undefined;
  const nextLeads = leads.map((lead) => {
    if (lead.id !== leadId) return lead;
    const nextEntry = {
      id: `mail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      source: emailInput.source,
      subject: emailInput.subject.trim(),
      body: emailInput.body?.trim() || undefined,
      to: emailInput.to?.trim() || lead.email || undefined,
      sentAt: emailInput.sentAt || new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };
    const history = [...(lead.emailHistory || []), nextEntry]
      .sort((a, b) => Date.parse(b.sentAt || b.createdAt) - Date.parse(a.sentAt || a.createdAt))
      .slice(0, 50);
    updatedLead = appendLeadActivity({ ...lead, emailHistory: history }, {
      id: `activity-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type: "email_logged",
      message: `${emailInput.source === "outlook" ? "Outlook" : "Gloria"}-E-Mail protokolliert: ${nextEntry.subject}`,
      createdAt: new Date().toISOString(),
    });
    return updatedLead;
  });
  if (!updatedLead) return undefined;
  await writeLeads(nextLeads, userId);
  return updatedLead;
}

export async function addLeadTask(
  leadId: string,
  taskInput: LeadTaskInput,
  userId?: string,
): Promise<Lead | undefined> {
  if (!leadId) return undefined;
  const rawTitle = taskInput.title.trim();
  const rawTopic = String(taskInput.topic || "").trim();
  if (!rawTitle || !rawTopic) return undefined;

  const leads = await readLeads(userId);
  let updatedLead: Lead | undefined;
  const nextLeads = leads.map((lead) => {
    if (lead.id !== leadId) return lead;
    const now = new Date().toISOString();
    const assignee = taskInput.assignee || "user";
    const title = assignee === "gloria" && !rawTitle.toLowerCase().includes(rawTopic.toLowerCase())
      ? `Gloria anrufen – Thema: ${rawTopic} – ${rawTitle}`
      : rawTitle;
    const task = {
      id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      topic: rawTopic,
      dueAt: taskInput.dueAt || undefined,
      assignee,
      status: "open" as const,
      createdAt: now,
    };
    const nextLead = {
      ...lead,
      tasks: [task, ...(lead.tasks || [])].slice(0, 100),
    };
    updatedLead = appendLeadActivity(nextLead, {
      id: `activity-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type: "task_created",
      message: `Aufgabe erstellt: ${task.title}`,
      createdAt: now,
    });
    return updatedLead;
  });
  if (!updatedLead) return undefined;
  await writeLeads(nextLeads, userId);
  return updatedLead;
}

export async function addLeadNote(
  leadId: string,
  text: string,
  userId?: string,
  noteId?: string,
): Promise<Lead | undefined> {
  const normalizedText = text.trim();
  if (!leadId || !normalizedText) return undefined;
  const leads = await readLeads(userId);
  let updatedLead: Lead | undefined;
  const nextLeads = leads.map((lead) => {
    if (lead.id !== leadId) return lead;
    const existingNote = noteId ? lead.notes?.find((entry) => entry.id === noteId) : undefined;
    if (existingNote) {
      if (existingNote.text !== normalizedText) {
        throw new Error("Notizkennung wurde bereits für einen anderen Text verwendet.");
      }
      updatedLead = lead;
      return lead;
    }
    const createdAt = new Date().toISOString();
    const note = {
      id: noteId || `note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      text: normalizedText,
      createdAt,
    };
    updatedLead = appendLeadActivity({
      ...lead,
      notes: [note, ...(lead.notes || [])].slice(0, 200),
    }, {
      id: `activity-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type: "note_updated",
      message: "Notiz hinzugefügt",
      createdAt,
    });
    return updatedLead;
  });
  if (!updatedLead) return undefined;
  await writeLeads(nextLeads, userId);
  return updatedLead;
}

export async function completeLeadTask(
  leadId: string,
  taskId: string,
  userId?: string,
): Promise<Lead | undefined> {
  if (!leadId || !taskId) return undefined;
  const leads = await readLeads(userId);
  let updatedLead: Lead | undefined;
  const nextLeads = leads.map((lead) => {
    if (lead.id !== leadId) return lead;
    const now = new Date().toISOString();
    let completedTitle = "";
    const tasks = (lead.tasks || []).map((task) => {
      if (task.id !== taskId) return task;
      completedTitle = task.title;
      return { ...task, status: "done" as const, completedAt: now };
    });
    const nextLead = { ...lead, tasks };
    updatedLead = completedTitle
      ? appendLeadActivity(nextLead, {
        id: `activity-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        type: "task_completed",
        message: `Aufgabe abgeschlossen: ${completedTitle}`,
        createdAt: now,
      })
      : nextLead;
    return updatedLead;
  });
  if (!updatedLead) return undefined;
  await writeLeads(nextLeads, userId);
  return updatedLead;
}

async function writeLeads(leads: Lead[], userId?: string): Promise<void> {
  const sanitizedLeads = ensureUniqueLeadIds(leads);
  const wroteToPostgres = await writeLeadsToPostgres(sanitizedLeads, userId);

  if (wroteToPostgres) {
    return;
  }

  // In production (Vercel), Postgres is required since file system is read-only
  if (process.env.VERCEL || process.env.NODE_ENV === "production") {
    if (isDatabaseUrlConfigured()) {
      const lastFailure = getLastPostgresFailureReason();
      if (lastFailure) {
        throw new Error(`Postgres storage write failed: ${lastFailure}`);
      }

      const diagnosis = await diagnosePostgresConnection();
      throw new Error(`Postgres storage is unavailable. ${diagnosis}`);
    }

    throw new Error(
      "DATABASE_URL is not configured. Please set DATABASE_URL environment variable for Postgres storage."
    );
  }

  if (!userId) {
    await writeJsonStrict(LEADS_FILE, sanitizedLeads);
    return;
  }

  const existingFileLeads = await readJson(LEADS_FILE, defaultLeads);
  const merged = [
    ...existingFileLeads.filter((lead) => lead.userId !== userId),
    ...sanitizedLeads,
  ];
  await writeJsonStrict(LEADS_FILE, merged);
}

async function readCampaignState(userId?: string): Promise<CampaignStateFile> {
  const postgresLists = await readCampaignListsStateFromPostgres(userId);

  if (postgresLists) {
    return { lists: postgresLists };
  }

  const fileState = await readJson<CampaignStateFile>(CAMPAIGN_STATE_FILE, { lists: [] });
  if (!userId) {
    return fileState;
  }

  return {
    lists: fileState.lists.filter((entry) => (entry as { userId?: string }).userId === userId),
  };
}

async function writeCampaignState(state: CampaignStateFile, userId?: string): Promise<void> {
  const wroteToPostgres = await writeCampaignListsStateToPostgres(state.lists, userId);

  if (wroteToPostgres) {
    return;
  }

  // In production (Vercel), Postgres is required since file system is read-only.
  if (process.env.VERCEL || process.env.NODE_ENV === "production") {
    if (isDatabaseUrlConfigured()) {
      const lastFailure = getLastPostgresFailureReason();
      if (lastFailure) {
        throw new Error(`Postgres storage write failed: ${lastFailure}`);
      }

      const diagnosis = await diagnosePostgresConnection();
      throw new Error(`Postgres storage is unavailable. ${diagnosis}`);
    }

    throw new Error(
      "DATABASE_URL is not configured. Please set DATABASE_URL environment variable for Postgres storage.",
    );
  }

  if (!userId) {
    await writeJsonStrict(CAMPAIGN_STATE_FILE, state);
    return;
  }

  const existing = await readJson<CampaignStateFile>(CAMPAIGN_STATE_FILE, { lists: [] });
  const merged = {
    lists: [
      ...existing.lists.filter((entry) => (entry as { userId?: string }).userId !== userId),
      ...state.lists,
    ],
  };
  await writeJsonStrict(CAMPAIGN_STATE_FILE, merged);
}

export async function getRecentConversationEvents(
  options?: { userId?: string; minutes?: number; limit?: number },
): Promise<ConversationEvent[]> {
  const minutes = options?.minutes ?? 30;
  const limit = options?.limit ?? 200;
  const events = await readConversationEvents(options?.userId);
  const cutoff = Date.now() - minutes * 60_000;
  return events
    .filter((e) => {
      const t = e.createdAt ? Date.parse(e.createdAt) : 0;
      return !Number.isNaN(t) && t >= cutoff;
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, limit);
}

export async function getConversationEventsForCallSid(
  callSid: string,
  options?: { userId?: string; limit?: number },
): Promise<ConversationEvent[]> {
  const sid = (callSid || "").trim();
  if (!sid) {
    return [];
  }

  const limit = Math.max(20, Math.min(2000, options?.limit ?? 500));
  const events = await readConversationEvents(options?.userId);
  return events
    .filter((event) => (event.callSid || "").trim() === sid)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .slice(-limit);
}

export async function appendConversationEvent(
  event: Omit<ConversationEvent, "id" | "createdAt"> & { createdAt?: string },
  options?: { userId?: string },
) {
  const normalized: ConversationEvent = {
    ...event,
    id: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    createdAt: event.createdAt || new Date().toISOString(),
  };

  const wroteToPostgres = await appendConversationEventToPostgres(normalized, options?.userId);

  if (wroteToPostgres) {
    return normalized;
  }

  const storedEvent: StoredConversationEvent = {
    ...normalized,
    userId: options?.userId,
  };
  const existing = await readJson<StoredConversationEvent[]>(EVENTS_FILE, []);
  const next = [storedEvent, ...existing].slice(0, 5000);
  await writeJson(EVENTS_FILE, next);
  return normalized;
}

function buildMetrics(
  leads: Lead[],
  reports: CallReport[],
  events: ConversationEvent[],
): MetricSummary {
  const transferRequested = events.filter((event) => event.eventType === "transfer_requested").length;
  const transferConnected = events.filter((event) => event.eventType === "transfer_connected").length;
  const transferSuccessRate =
    transferRequested > 0 ? Math.round((transferConnected / transferRequested) * 100) : 0;

  return {
    dialAttempts: leads.reduce((sum, lead) => sum + lead.attempts, 0),
    conversations: reports.length,
    appointments: reports.filter((report) => report.outcome === "Termin").length,
    rejections: reports.filter((report) => report.outcome === "Absage").length,
    callbacksOpen: leads.filter((lead) => lead.status === "wiedervorlage").length,
    gatekeeperLoops: events.filter((event) => event.eventType === "gatekeeper_loop_break").length,
    transferSuccessRate,
  };
}

function deduplicateReports(reports: CallReport[]): CallReport[] {
  // First pass: Deduplicate by callSid (most reliable key)
  const byCallSid = new Map<string, CallReport>();
  const withoutCallSid: CallReport[] = [];

  for (const report of reports) {
    if (report.callSid?.trim()) {
      const callSid = report.callSid.trim();
      const existing = byCallSid.get(callSid);
      if (!existing) {
        byCallSid.set(callSid, report);
      } else {
        // Keep the one with the later timestamp (most complete report)
        const existingTime = Date.parse(existing.conversationDate || "") || 0;
        const reportTime = Date.parse(report.conversationDate || "") || 0;
        if (reportTime > existingTime) {
          byCallSid.set(callSid, report);
        }
      }
    } else {
      withoutCallSid.push(report);
    }
  }

  // Second pass: Deduplicate remaining reports without callSid by leadId or composite key
  const byFallbackKey = new Map<string, CallReport>();
  for (const report of withoutCallSid) {
    const key = report.leadId?.trim() || `${report.company || "?"}::${report.topic || "?"}::${report.conversationDate || "?"}`;
    if (!key) continue;

    const existing = byFallbackKey.get(key);
    if (!existing) {
      byFallbackKey.set(key, report);
    } else {
      const existingTime = Date.parse(existing.conversationDate || "") || 0;
      const reportTime = Date.parse(report.conversationDate || "") || 0;
      if (reportTime > existingTime) {
        byFallbackKey.set(key, report);
      }
    }
  }

  const allReports = [...byCallSid.values(), ...byFallbackKey.values()];
  return allReports.sort((a, b) => {
    const aTime = Date.parse(a.conversationDate || "") || 0;
    const bTime = Date.parse(b.conversationDate || "") || 0;
    return bTime - aTime;
  });
}

export async function getDashboardData(options?: {
  userId?: string;
  role?: "master" | "user";
  includeAllUsers?: boolean;
}): Promise<DashboardData> {
  const userId = options?.userId;
  // User dashboards stay scoped; only the master overview explicitly opts into aggregation.
  const scopeReportsToUser = Boolean(userId) && !options?.includeAllUsers;
  const scopedUserId = scopeReportsToUser ? userId : undefined;
  const [leads, reportState, scriptsState, events, calendarEvents] = await Promise.all([
    readLeads(scopedUserId),
    readReportDatabaseWithMode(scopedUserId),
    readScriptsWithMode(userId),
    readConversationEvents(scopedUserId),
    userId ? listCalendarEvents(userId) : Promise.resolve([]),
  ]);

  const reports = deduplicateReports(reportState.data.reports);

  return {
    calendarEvents,
    leads,
    reports,
    topicPolicies: scriptsState.data,
    metrics: buildMetrics(leads, reports, events),
    reportStorageMode: reportState.mode,
    topicPoliciesStorageMode: scriptsState.mode,
  };
}

export async function importLeadsFromCsv(
  csvText: string,
  options?: { listId?: string; listName?: string; userId?: string; overrideTopic?: string; lifecycle?: Lead["lifecycle"]; ownSalesUnit?: boolean },
) {
  const existing = await readLeads(options?.userId);
  const listId = options?.listId || `list-${Date.now()}`;
  const listName = options?.listName?.trim() || `Import ${new Date().toLocaleString("de-DE")}`;
  const lines = csvText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    if (options?.lifecycle === "customer") {
      throw new Error("Die Datei enthält keine Kundendatensätze.");
    }
    return { imported: 0, total: existing.length };
  }

  const delimiter = detectCsvDelimiter(lines[0]);
  const header = parseCsvLine(lines[0], delimiter);
  const headerIndex = buildHeaderIndex(header);
  const newLeads: Lead[] = lines.slice(1).map((line, index) => {
    const cols = parseCsvLine(line, delimiter);
    const lookup = (canonical: keyof typeof CSV_HEADER_ALIASES) => {
      const position = headerIndex[canonical];
      return typeof position === "number" ? (cols[position] || "").trim() : "";
    };

    const nextCallAt = lookup("nextCallAt");
    const directDial = lookup("directDial");
    const company = lookup("company");
    const contactName = lookup("contactName");
    const rawBirthDate = lookup("birthDate");
    const normalizedBirthDate = normalizeLeadBirthDate(rawBirthDate);
    if (options?.lifecycle === "customer" && rawBirthDate && !normalizedBirthDate) {
      throw new Error(`Zeile ${index + 2}: Geburtsdatum ist ungültig. Bitte TT.MM.JJJJ oder JJJJ-MM-TT verwenden.`);
    }
    const birthDate = normalizedBirthDate || rawBirthDate;
    const location = lookup("location");
    const topic = options?.overrideTopic || lookup("topic");
    const rawOwnerFromRow = lookup("customerOwner");
    const ownerFromRow = normalizeCustomerOwner(rawOwnerFromRow);
    const ownerFromList = normalizeCustomerOwner(listName);
    const customerOwner = options?.ownSalesUnit ? undefined : ownerFromRow || ownerFromList;
    const customerKind = normalizeCustomerKind(lookup("customerKind"));
    const customerName = company || (customerKind === "privat" ? contactName : "");
    if (options?.lifecycle === "customer") {
      if (!customerKind) {
        throw new Error(`Zeile ${index + 2}: Kundentyp muss „Firma“ oder „Privat“ sein.`);
      }
      if (!customerName) {
        throw new Error(`Zeile ${index + 2}: Bitte einen Firmen- oder Kundennamen eintragen.`);
      }
      if (rawOwnerFromRow && (options?.ownSalesUnit ? rawOwnerFromRow.toUpperCase() !== "EIGENE" : !ownerFromRow)) {
        throw new Error(`Zeile ${index + 2}: Vertriebseinheit ist ungültig.`);
      }
    }
    const products = splitProducts(lookup("products"));
    const additionalPhones = splitProducts(lookup("additionalPhones"));
    const productCategories = splitSemicolonValues(lookup("productCategory"));
    const productLabels = splitSemicolonValues(lookup("productLabel"));
    const productStatuses = splitSemicolonValues(lookup("productStatus"));
    const expectedUnits = splitSemicolonValues(lookup("expectedUnits"));
    const expectedCommissions = splitSemicolonValues(lookup("expectedCommissionEUR"));
    const productNotes = splitSemicolonValues(lookup("productNote"));
    const productCount = Math.max(
      productCategories.length,
      productLabels.length,
      productStatuses.length,
      expectedUnits.length,
      expectedCommissions.length,
      productNotes.length,
    );
    const productDetails = Array.from({ length: productCount }, (_, productIndex) => {
      const category = productCategories[productIndex] || "";
      if (!category) {
        throw new Error(`Zeile ${index + 2}: Produktkategorie ${productIndex + 1} fehlt.`);
      }

      const unitsValue = expectedUnits[productIndex] || "";
      const commissionValue = expectedCommissions[productIndex] || "";
      const units = unitsValue ? parseImportedDecimal(unitsValue) : undefined;
      const commission = commissionValue ? parseImportedDecimal(commissionValue) : undefined;
      if (unitsValue && (units === undefined || !Number.isInteger(units) || units < 0)) {
        throw new Error(`Zeile ${index + 2}: Erwartete Einheiten müssen eine nicht-negative ganze Zahl sein.`);
      }
      if (commissionValue && (commission === undefined || !Number.isFinite(commission) || commission < 0)) {
        throw new Error(`Zeile ${index + 2}: Erwartete Provision muss eine nicht-negative Zahl sein.`);
      }

      const status = parseCustomerProductStatus(productStatuses[productIndex] || "");
      if (productStatuses[productIndex] && !status) {
        throw new Error(`Zeile ${index + 2}: Produktstatus ist ungültig.`);
      }

      return {
        id: createLeadId(index + productIndex),
        category,
        label: productLabels[productIndex] || "",
        applicationStatus: status,
        expectedUnits: units,
        expectedCommissionEUR: commission,
        notes: productNotes[productIndex] || undefined,
        createdAt: new Date().toISOString(),
      };
    });

    return {
      id: createLeadId(index),
      userId: options?.userId,
      listId: options?.lifecycle === "customer" ? undefined : listId,
      listName: options?.lifecycle === "customer" ? undefined : listName,
      lifecycle: options?.lifecycle || "prospect",
      customerKind,
      customerOwner,
      company: customerName || `Firma ${index + 1}`,
      contactName: contactName || (options?.lifecycle === "customer" && customerKind === "privat" ? customerName : "")
        || (options?.lifecycle === "customer" ? "" : "Empfang"),
      contactNames: splitContactNames(contactName),
      birthDate: birthDate || undefined,
      website: lookup("website") || undefined,
      industry: lookup("industry") || undefined,
      phone: lookup("phone") || "",
      directDial: directDial || undefined,
      additionalPhones: additionalPhones.length ? additionalPhones : undefined,
      email: lookup("email") || undefined,
      location: location || undefined,
      address: lookup("address") || undefined,
      addressStreet: lookup("addressStreet") || undefined,
      addressPostalCode: lookup("addressPostalCode") || undefined,
      addressCity: lookup("addressCity") || location || undefined,
      addressCountry: lookup("addressCountry") || undefined,
      registryNumber: lookup("registryNumber") || undefined,
      registryCourt: lookup("registryCourt") || undefined,
      foundedYear: Number.parseInt(lookup("foundedYear"), 10) || undefined,
      employeeCount: Number.parseInt(lookup("employeeCount"), 10) || undefined,
      vatId: lookup("vatId") || undefined,
      products: products.length ? products : productLabels.length ? productLabels : undefined,
      productDetails: productDetails.length ? productDetails : undefined,
      topic: options?.lifecycle === "customer" && customerKind === "firma"
        ? ""
        : normalizeTopic(topic || (options?.lifecycle === "customer" ? "" : "Energie")),
      note: lookup("note") || undefined,
      nextCallAt: nextCallAt || undefined,
      status: nextCallAt ? "wiedervorlage" : "neu",
      attempts: 0,
    };
  });

  const merged = [...newLeads, ...existing];
  await writeLeads(merged, options?.userId);

  if (options?.lifecycle === "customer") {
    return { listId, listName, imported: newLeads.length, total: merged.length };
  }

  const campaignState = await readCampaignState(options?.userId);
  const alreadyKnown = campaignState.lists.some((list) => list.listId === listId);
  if (!alreadyKnown) {
    campaignState.lists.unshift({
      listId,
      listName,
      active: false,
      stoppedAt: new Date().toISOString(),
      ...(options?.userId ? { userId: options.userId } : {}),
    } as CampaignListState);
    await writeCampaignState(campaignState, options?.userId);
  }

  return {
    listId,
    listName,
    imported: newLeads.length,
    total: merged.length,
  };
}

export interface CrmCompanyImport {
  crmCompanyId: number;
  company: string;
  phone?: string;
  email?: string;
  contactName?: string;
  contactNames?: string[];
  topic?: string;
  crmCompanyData: Record<string, unknown>;
}

function formatFirmListName(value: string): string {
  const name = value.trim().replace(/^(?:CRM|Firmenliste):\s*/i, "");
  return `Firmenliste: ${name || "Unbenannte Firmenliste"}`;
}

function isCrmFirmListLead(lead: Lead): boolean {
  return lead.callSource === "crm" && Boolean(lead.listId?.startsWith("crm-search-"));
}

function isBinaryDocumentContent(key: string, value: string): boolean {
  if (/(?:base64|binary|file_data|document_data|download_url)/i.test(key)) return true;
  if (/^data:[^,]+;base64,/i.test(value)) return true;
  return /(?:document|attachment|file)/i.test(key)
    && value.length > 512
    && /^[A-Za-z0-9+/=\s]+$/.test(value);
}

function appendContextValue(lines: string[], label: string, value: unknown, depth = 0): void {
  if (value === null || value === undefined || depth > 8) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    lines.push(`${label}: ${isBinaryDocumentContent(label, trimmed) ? "[Dateiinhalt ausgelassen]" : trimmed}`);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    lines.push(`${label}: ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => appendContextValue(lines, `${label} [${index + 1}]`, entry, depth + 1));
    return;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      appendContextValue(lines, `${label} / ${key}`, entry, depth + 1);
    }
  }
}

export function buildLeadCallContext(lead: Lead): string {
  const lines = [
    `CRM-Firmen-ID: ${lead.crmCompanyId ?? "unbekannt"}`,
    `Firma: ${lead.company}`,
  ];
  if (lead.contactName?.trim()) lines.push(`Ansprechpartner im aktuellen Anruf: ${lead.contactName}`);
  if (lead.listId?.startsWith("crm-run-")) {
    lines.push("In diesem Kampagnenkontakt ausschließlich die oben genannte Zielperson kontaktieren. Weitere Personen aus den Firmenstammdaten sind nur Hintergrundwissen und keine zusätzlichen Anrufziele.");
  }
  const otherContactNames = (lead.contactNames || []).filter((name) => name !== lead.contactName);
  if (otherContactNames.length) {
    appendContextValue(lines, "Weitere Ansprechpartner der Firma", otherContactNames);
  }
  const leadFields: Array<[string, unknown]> = [
    ["Telefon", lead.phone],
    ["Direktwahl", lead.directDial],
    ["Weitere Telefonnummern", lead.additionalPhones],
    ["E-Mail", lead.email],
    ["Geburtsdatum Ansprechpartner", lead.birthDate],
    ["Website", lead.website],
    ["Branche", lead.industry],
    ["Ort", lead.location],
    ["Adresse", lead.address],
    ["Straße", lead.addressStreet],
    ["Postleitzahl", lead.addressPostalCode],
    ["Stadt", lead.addressCity],
    ["Land", lead.addressCountry],
    ["Handelsregisternummer", lead.registryNumber],
    ["Registergericht", lead.registryCourt],
    ["Gründungsjahr", lead.foundedYear],
    ["Mitarbeiterzahl", lead.employeeCount],
    ["Umsatzsteuer-ID", lead.vatId],
    ["Produkte", lead.products],
    ["Produktdetails", lead.productDetails?.map((product) => {
      const details = { ...product };
      delete details.actualUnits;
      delete details.actualCommissionEUR;
      return details;
    })],
    ["Zugehörigkeiten", lead.affiliations],
    ["E-Mail-Verlauf", lead.emailHistory],
    ["Gespeicherte Notizen", lead.notes],
    ["Aktivitäten", lead.activities],
  ];
  for (const [label, value] of leadFields) appendContextValue(lines, label, value);
  appendContextValue(lines, "CRM-Stammdaten und Aktivitäten", lead.crmCompanyData);
  if (lead.note?.trim() && !lead.note.startsWith("CRM-Firmen-ID:")) {
    appendContextValue(lines, "Zusätzliche Gloria-Notiz", lead.note);
  }
  return lines.join("\n");
}

export async function importLeadsFromCrm(
  companies: CrmCompanyImport[],
  options: { listId: string; listName: string; userId: string },
): Promise<{ listId: string; listName: string; imported: number; total: number }> {
  const listName = formatFirmListName(options.listName);
  const existing = await readLeads(options.userId);
  const imported = companies.length;
  const nextLeads = [...existing];
  const legacyListIdPrefix = options.listId.match(/^(crm-search-\d+-)/)?.[1];

  for (const record of companies) {
    const matchesImport = (lead: Lead) =>
      lead.callSource === "crm" &&
      lead.crmCompanyId === record.crmCompanyId &&
      (lead.listId === options.listId ||
        Boolean(legacyListIdPrefix && lead.listId?.startsWith(legacyListIdPrefix)));
    const matchingLeads = nextLeads.filter(matchesImport);
    const prior = matchingLeads.find((lead) => lead.listId === options.listId) || matchingLeads[0];
    for (let index = nextLeads.length - 1; index >= 0; index -= 1) {
      if (matchesImport(nextLeads[index])) nextLeads.splice(index, 1);
    }

    const snapshotContactNames = Array.isArray(record.crmCompanyData.contactPersons)
      ? record.crmCompanyData.contactPersons
          .map((person) => person && typeof person === "object"
            ? (person as Record<string, unknown>).name
            : undefined)
          .filter((name): name is string => typeof name === "string")
      : [];
    const importedContactNames = record.contactNames?.length
      ? record.contactNames
      : splitContactNames(record.contactName || "");
    const contactNames = [...new Set(
      (importedContactNames.length ? importedContactNames : snapshotContactNames)
        .map((name) => name.trim())
        .filter(Boolean),
    )];
    const contactGroupNames = contactNames.join(" / ");
    const lead: Lead = {
      ...prior,
      id: prior?.id || createLeadId(),
      callSource: "crm",
      userId: options.userId,
      crmCompanyId: record.crmCompanyId,
      crmCompanyData: record.crmCompanyData,
      listId: options.listId,
      listName,
      lifecycle: "prospect",
      company: record.company,
      contactName: contactGroupNames || record.contactName?.trim() || "",
      contactNames,
      contactGroupNames: contactNames.length > 1 ? contactGroupNames : undefined,
      birthDate: typeof record.crmCompanyData.contact_birthdate === "string" ? record.crmCompanyData.contact_birthdate : undefined,
      phone: record.phone?.trim()
        || (typeof record.crmCompanyData.phone === "string" ? record.crmCompanyData.phone.trim() : ""),
      email: record.email?.trim()
        || (typeof record.crmCompanyData.email === "string" ? record.crmCompanyData.email.trim() : undefined),
      directDial: typeof record.crmCompanyData.phone === "string" ? record.crmCompanyData.phone : undefined,
      website: typeof record.crmCompanyData.website === "string" ? record.crmCompanyData.website : undefined,
      industry: typeof record.crmCompanyData.industry === "string" ? record.crmCompanyData.industry : undefined,
      location: typeof record.crmCompanyData.city === "string" ? record.crmCompanyData.city : undefined,
      address: typeof record.crmCompanyData.address === "string" ? record.crmCompanyData.address : undefined,
      addressStreet: typeof record.crmCompanyData.street === "string" ? record.crmCompanyData.street : undefined,
      addressPostalCode: typeof record.crmCompanyData.postal_code === "string" ? record.crmCompanyData.postal_code : undefined,
      addressCity: typeof record.crmCompanyData.city === "string" ? record.crmCompanyData.city : undefined,
      addressCountry: typeof record.crmCompanyData.country === "string" ? record.crmCompanyData.country : undefined,
      registryNumber: typeof record.crmCompanyData.registry_number === "string" ? record.crmCompanyData.registry_number : undefined,
      registryCourt: typeof record.crmCompanyData.registry_court === "string" ? record.crmCompanyData.registry_court : undefined,
      foundedYear: typeof record.crmCompanyData.founded_year === "number" ? record.crmCompanyData.founded_year : undefined,
      employeeCount: typeof record.crmCompanyData.employee_count === "number" ? record.crmCompanyData.employee_count : undefined,
      vatId: typeof record.crmCompanyData.vat_id === "string" ? record.crmCompanyData.vat_id : undefined,
      topic: "",
      note: "",
      status: prior?.status || "neu",
      attempts: prior?.attempts || 0,
    };
    lead.note = buildLeadCallContext(lead);

    nextLeads.unshift(lead);
  }

  await writeLeads(ensureUniqueLeadIds(nextLeads), options.userId);

  const campaignState = await readCampaignState(options.userId);
  let campaignStateChanged = false;
  const existingSourceList = campaignState.lists.find((list) => list.listId === options.listId);
  if (existingSourceList) {
    existingSourceList.listName = listName;
    existingSourceList.active = false;
    existingSourceList.stoppedAt = new Date().toISOString();
    campaignStateChanged = true;
  } else {
    campaignState.lists.unshift({
      listId: options.listId,
      listName,
      active: false,
      stoppedAt: new Date().toISOString(),
      userId: options.userId,
    } as CampaignListState);
    campaignStateChanged = true;
  }
  if (legacyListIdPrefix) {
    const remainingListIds = new Set(nextLeads.map((lead) => lead.listId));
    const retainedLists = campaignState.lists.filter(
      (list) =>
        !list.listId.startsWith(legacyListIdPrefix) ||
        list.listId === options.listId ||
        remainingListIds.has(list.listId),
    );
    if (retainedLists.length !== campaignState.lists.length) {
      campaignState.lists = retainedLists;
      campaignStateChanged = true;
    }
  }
  if (campaignStateChanged) {
    await writeCampaignState(campaignState, options.userId);
  }

  return {
    listId: options.listId,
    listName,
    imported,
    total: nextLeads.length,
  };
}

export async function saveScript(topic: Topic, payload: Partial<ScriptConfig>, options?: { userId?: string }) {
  if (process.env.VERCEL && !isDatabaseUrlConfigured()) {
    throw new Error("Zum dauerhaften Speichern von Themen muss eine PostgreSQL-Datenbank konfiguriert sein.");
  }
  if (options?.userId) {
    const user = await findUserById(options.userId);
    if (!user) {
      throw new Error("Benutzer nicht gefunden.");
    }

    if (isSharedCampaignTopic(topic) && !mayUseSharedCampaignTopic(user, topic)) {
      throw new Error(`Das Thema "${topic}" ist für diesen Benutzer nicht freigegeben.`);
    }
  }

  const scripts = await readScripts(options?.userId);
  const existing = scripts.find((script) => script.topic === topic);
  const combined = { ...existing, ...payload };
  const {
    requiredData: _requiredData,
    opener: _opener,
    discovery: _discovery,
    objectionHandling: _objectionHandling,
    close: _close,
    aiKeyInfo: _aiKeyInfo,
    consentPrompt: _consentPrompt,
    pkvHealthIntro: _pkvHealthIntro,
    pkvHealthQuestions: _pkvHealthQuestions,
    decisionMakerTask: _decisionMakerTask,
    decisionMakerBehavior: _decisionMakerBehavior,
    appointmentGoal: _appointmentGoal,
    greetingDecisionMaker: _greetingDecisionMaker,
    greetingGatekeeper: _greetingGatekeeper,
    reasonForCall: _reasonForCall,
    relevanceQuestion: _relevanceQuestion,
    contributionQuestion: _contributionQuestion,
    projectionText: _projectionText,
    availableAppointmentSlots: _availableAppointmentSlots,
    ...activePolicy
  } = combined;
  const updatedScript: ScriptConfig = {
    topicSummary: "",
    behavior: "",
    conversationGuardrails: "",
    requiredQuestions: "",
    ...activePolicy,
    id: existing?.id || (options?.userId ? `usr-playbook-${randomUUID()}` : `playbook-${topic.toLowerCase().replace(/\s+/g, "-")}`),
    topic,
  };

  const updated = existing
    ? scripts.map((script) => (script.topic === topic ? updatedScript : script))
    : [updatedScript, ...scripts];

  if (options?.userId) {
    if (isSharedCampaignTopic(topic)) throw new Error("Gemeinsame Kampagnen müssen vom Master zentral gespeichert werden.");
    const wroteUserScript = await writeUserScriptToPostgres(options.userId, updatedScript, false);

    if (wroteUserScript) {
      const persistedScripts = await readUserScriptsFromPostgres(options.userId);
      const persistedScript = persistedScripts?.find((script) => script.topic === topic);

      if (!persistedScript) {
        throw new Error("Skript wurde nicht persistent in der Datenbank gefunden.");
      }

      return {
        script: persistedScript,
        storageMode: "postgres" as const,
      };
    }
    if (isDatabaseUrlConfigured()) throw new Error("Das persönliche Thema konnte nicht gespeichert werden; globale Inhalte bleiben unverändert.");
  }

  const wroteToPostgres = await writeScriptToPostgres(updatedScript);

  if (wroteToPostgres) {
    const persistedScripts = await readScriptsFromPostgres();
    const persistedScript = persistedScripts?.find((script) => script.topic === topic);

    if (!persistedScript) {
      throw new Error("Skript wurde nicht persistent in der Datenbank gefunden.");
    }

    return {
      script: persistedScript,
      storageMode: "postgres" as const,
    };
  }

  if (isDatabaseUrlConfigured()) {
    throw new Error("Das Thema konnte nicht dauerhaft in PostgreSQL gespeichert werden. Bitte erneut versuchen.");
  }

  await writeJsonStrict(SCRIPTS_FILE, updated);

  return {
    script: updatedScript,
    storageMode: "file" as const,
  };
}

export async function deleteUserCampaignTopic(topic: Topic, userId: string): Promise<void> {
  const normalizedTopic = topic.trim();
  if (!normalizedTopic) {
    throw new Error("Kampagnenname fehlt.");
  }
  if ((TOPICS as readonly string[]).some((defaultTopic) => defaultTopic === normalizedTopic)) {
    throw new Error("Die Standardthemen können nicht gelöscht werden.");
  }

  const user = await findUserById(userId);
  if (!user) {
    throw new Error("Benutzer nicht gefunden.");
  }
  if (isSharedCampaignTopic(normalizedTopic) && !mayUseSharedCampaignTopic(user, normalizedTopic)) {
    throw new Error(`Die Kampagne "${normalizedTopic}" ist für diesen Benutzer nicht freigegeben.`);
  }

  const removed = await deleteUserScriptFromPostgres(userId, normalizedTopic);
  if (!removed) {
    throw new Error("Die Kampagne wurde nicht in der benutzerspezifischen PostgreSQL-Speicherung gefunden.");
  }
}

export async function storeCallReport(payload: {
  callSource?: CallSource;
  callOrigin?: CallReport["callOrigin"];
  userId?: string;
  phoneNumberId?: string;
  callSid?: string;
  leadId?: string;
  company: string;
  contactName?: string;
  previousContactName?: string;
  successorContactName?: string;
  topic: Topic;
  summary?: string;
  summaryChunk?: string;
  outcome?: ReportOutcome;
  appointmentAt?: string;
  appointmentMode?: string;
  calledPhone?: string;
  nextCallAt?: string;
  callDisposition?: string;
  resultDetail?: string;
  directDial?: string;
  attempts?: number;
  recordingConsent?: boolean;
  recordingUrl?: string;
}) {
  await persistTranscriptChunkEvent({
    userId: payload.userId,
    callSid: payload.callSid,
    summaryChunk: payload.summaryChunk,
    company: payload.company,
    topic: payload.topic,
  });

  const callSid = payload.callSid?.trim() || undefined;
  // With Postgres only this call's report is rewritten, so loading every report of every user is unnecessary (webhook timeouts).
  const reportDb = (callSid && isDatabaseUrlConfigured() ? await readReportByCallSidFromPostgres(callSid) : null)
    || await readReportDatabase();
  const reports = reportDb.reports;

  const existingIndex = callSid
    ? reports.findIndex((report) => report.callSid?.trim() === callSid)
    : -1;
  const existingReport = existingIndex >= 0 ? reports[existingIndex] : undefined;

  let resolvedUserId = payload.userId || existingReport?.userId;

  if (!resolvedUserId && payload.leadId) {
    const existingLead = await getLeadById(payload.leadId);
    if (existingLead?.userId) {
      resolvedUserId = existingLead.userId;
    }
  }

  if (payload.outcome === "Termin" && payload.topic.trim().toLocaleLowerCase() === "outbound bestandskunden (jahresgespräch)"
    && (!payload.appointmentAt || !resolvedUserId || !callSid || !isDatabaseUrlConfigured())) {
    throw new Error("Das Jahresgespräch kann ohne Termin, Anrufzuordnung und Datenbank nicht zuverlässig gebucht werden.");
  }
  if (payload.outcome === "Termin" && payload.appointmentAt && resolvedUserId && callSid) {
    if (!await reserveCallAppointment(resolvedUserId, callSid, payload.appointmentAt)) {
      throw new Error("Der Termin ist inzwischen belegt und wurde nicht gebucht.");
    }
  }
  const leads = await readLeads(resolvedUserId);
  const callSource = existingReport?.callSource || payload.callSource || getCallSource({
    ...existingReport,
    leadId: payload.leadId || existingReport?.leadId,
    summary: payload.summary || existingReport?.summary || "",
  }, leads);
  const manualLead = callSource === "manual"
    ? leads.find((lead) => lead.callSource === "manual" && lead.id === (existingReport?.leadId || payload.leadId))
    : undefined;
  const isMailboxRetry = payload.outcome === "Nicht erreicht / kein Kontakt"
    && payload.callDisposition === "Anrufbeantworter";
  const manualAttempts = Math.max(manualLead?.attempts || 0, payload.attempts ?? existingReport?.attempts ?? 1);
  const automaticNextCallAt = (attempts: number) => {
    if (attempts >= 3) return undefined;
    if (existingReport?.nextCallAt) return existingReport.nextCallAt;
    const next = new Date();
    next.setHours(9, 0, 0, 0);
    next.setDate(next.getDate() + (attempts >= 2 ? 3 : 1));
    return next.toISOString();
  };
  const manualNextCallAt = payload.nextCallAt || (isMailboxRetry ? automaticNextCallAt(manualAttempts) : undefined);
  const createManualCallback = callSource === "manual" && !manualLead && manualNextCallAt
    && (payload.outcome === "Wiedervorlage" || isMailboxRetry);
  if (createManualCallback && (!resolvedUserId || !(payload.calledPhone || existingReport?.calledPhone || payload.directDial || existingReport?.directDial)?.trim())) {
    throw new Error("Mailbox-Wiedervorlage benötigt einen Benutzer und eine Telefonnummer.");
  }
  const manualCallbackLead: Lead | undefined = createManualCallback ? {
    id: `manual-callback-${callSid || existingReport?.id || Date.now()}`,
    callSource: "manual", userId: resolvedUserId, company: payload.company,
    contactName: payload.contactName || "", topic: payload.topic,
    phone: payload.calledPhone || existingReport?.calledPhone || payload.directDial || existingReport?.directDial || "",
    directDial: payload.directDial, status: "wiedervorlage",
    nextCallAt: manualNextCallAt, attempts: manualAttempts,
  } : undefined;
  if (manualCallbackLead) leads.push(manualCallbackLead);
  const resolvedLeadId = callSource === "manual"
    ? manualLead?.id || manualCallbackLead?.id
    : payload.leadId || existingReport?.leadId;

  const mergeSummary = (existing: string, incoming?: string, chunk?: string) => {
    let merged = (existing || "").trim();
    const normalizedIncoming = (incoming || "").trim();
    const normalizedChunk = (chunk || "").trim();

    if (normalizedIncoming) {
      if (!merged) {
        merged = normalizedIncoming;
      } else if (normalizedIncoming.includes(merged)) {
        merged = normalizedIncoming;
      } else if (!merged.includes(normalizedIncoming)) {
        merged = `${merged}\n${normalizedIncoming}`.trim();
      }
    }

    if (normalizedChunk) {
      if (!merged) {
        merged = normalizedChunk;
      } else if (!merged.includes(normalizedChunk)) {
        merged = `${merged}\n${normalizedChunk}`.trim();
      }
    }

    return merged;
  };

  const mergedSummary = mergeSummary(
    existingReport?.summary || "",
    payload.summary,
    payload.summaryChunk,
  );

  const report: CallReport = {
    id: existingReport?.id || `report-${Date.now()}`,
    callSource,
    callOrigin: payload.callOrigin || existingReport?.callOrigin,
    userId: resolvedUserId || existingReport?.userId,
    phoneNumberId: payload.phoneNumberId || existingReport?.phoneNumberId,
    callSid: callSid || existingReport?.callSid,
    leadId: resolvedLeadId,
    directDial: payload.directDial || existingReport?.directDial,
    calledPhone: payload.calledPhone || existingReport?.calledPhone,
    company: payload.company,
    contactName: payload.contactName || existingReport?.contactName,
    topic: payload.topic,
    summary: mergedSummary,
    outcome: payload.outcome || existingReport?.outcome || "Nicht erreicht / kein Kontakt",
    resultDetail: payload.resultDetail?.trim() || existingReport?.resultDetail,
    conversationDate: existingReport?.conversationDate || new Date().toISOString(),
    appointmentAt: payload.appointmentAt || existingReport?.appointmentAt,
    appointmentMode: payload.appointmentMode || existingReport?.appointmentMode,
    nextCallAt: payload.nextCallAt || existingReport?.nextCallAt,
    attempts: payload.attempts ?? existingReport?.attempts ?? 1,
    recordingConsent: Boolean(
      payload.recordingConsent ?? existingReport?.recordingConsent,
    ),
    recordingUrl: payload.recordingUrl || existingReport?.recordingUrl,
    emailedTo:
      process.env.REPORT_TO_EMAIL || "Matthias.duic@agentur-duic-sprockhoevel.de",
  };

  const updatedReports = callSid
    ? reports.filter((report, index) => index === existingIndex || report.callSid?.trim() !== callSid)
    : [...reports];
  const updatedIndex = callSid
    ? updatedReports.findIndex((report) => report.callSid?.trim() === callSid)
    : existingIndex;

  if (updatedIndex >= 0) {
    updatedReports[updatedIndex] = report;
  } else {
    updatedReports.unshift(report);
  }

  const updatedRecordings = report.recordingUrl
    ? [
        {
          id: `rec-${report.callSid || report.id}`,
          callSid: report.callSid || report.id,
          company: report.company,
          contactName: report.contactName,
          topic: report.topic,
          recordingUrl: report.recordingUrl,
          createdAt: report.conversationDate,
        },
        ...reportDb.recordings.filter((entry) => entry.callSid !== (report.callSid || report.id)),
      ]
    : reportDb.recordings;

  const updatedLeads: Lead[] = leads.map((lead) => {
    const sameLead = (lead.callSource || "crm") === callSource && (
      resolvedLeadId ? lead.id === resolvedLeadId
        : callSource === "crm" && lead.company.toLowerCase() === payload.company.toLowerCase()
    );

    if (!sameLead || !payload.outcome) {
      return lead;
    }

    const nextAttempts = Math.max(lead.attempts, payload.attempts ?? existingReport?.attempts ?? 1);

    // Auto-Retry bei "Kein Kontakt":
    // Nach Versuch 1 -> erneut in 1 Tag, nach Versuch 2 -> in 3 Tagen,
    // nach Versuch 3 -> endgueltig "absage". Nur anwenden, wenn der Report
    // bereits existierte (= Update durch Telnyx-Status oder finalizeCall), um
    // den Initial-Platzhalter beim Kampagnen-Start nicht zu ueberschreiben.
    const isRetryable =
      payload.outcome === "Nicht erreicht / kein Kontakt" &&
      (existingIndex >= 0 || isMailboxRetry) &&
      !payload.nextCallAt;

    let resolvedStatus: Lead["status"];
    let resolvedNextCallAt = payload.nextCallAt;

    if (isRetryable && nextAttempts >= 3) {
      resolvedStatus = "absage";
      resolvedNextCallAt = undefined;
    } else if (isRetryable) {
      resolvedNextCallAt = automaticNextCallAt(nextAttempts);
      resolvedStatus = "wiedervorlage";
    } else if (payload.outcome === "Termin") {
      resolvedStatus = "termin";
    } else if (payload.outcome === "Absage") {
      resolvedStatus = "absage";
    } else if (payload.outcome === "Wiedervorlage") {
      resolvedStatus = "wiedervorlage";
    } else if (payload.outcome === "Gespräch abgebrochen") {
      resolvedStatus = "angerufen";
    } else {
      resolvedStatus = "angerufen";
    }

    if (isRetryable) {
      report.nextCallAt = resolvedNextCallAt;
      report.attempts = nextAttempts;
    }

    const successor = payload.successorContactName?.trim();
    const previousContact = (payload.previousContactName || lead.contactName || "").trim().toLowerCase();
    const contactNames = successor
      ? [...new Set([...(lead.contactNames || []).map((name) =>
        name.trim().toLowerCase() === previousContact ? successor : name), successor])]
      : lead.contactNames;
    return {
      ...lead,
      contactName: successor || lead.contactName,
      contactNames,
      attempts: nextAttempts,
      directDial: payload.directDial || lead.directDial,
      status: resolvedStatus,
      nextCallAt: resolvedNextCallAt,
    };
  });

  if (isDatabaseUrlConfigured()) {
    const changedLeads = updatedLeads.filter((lead, index) => lead !== leads[index] || lead === manualCallbackLead);
    const saved = await writeReportDatabaseToPostgres({
      reports: [report],
      recordings: updatedRecordings.filter((entry) => entry.callSid === (report.callSid || report.id)),
    });
    if (!saved || (changedLeads.length > 0 && !await writeLeadsToPostgres(changedLeads, resolvedUserId, false))) {
      throw new Error("Anrufbericht konnte nicht dauerhaft gespeichert werden.");
    }
  } else {
    await Promise.all([
      writeReportDatabase({ reports: updatedReports, recordings: updatedRecordings }),
      writeLeads(updatedLeads, resolvedUserId),
    ]);
  }

  // Live-Monitor: Terminal-Event mit dem finalen Outcome anhaengen, damit
  // der Live-Monitor das Gespraech als beendet markieren kann.
  if (payload.outcome && payload.callSid && payload.company && payload.topic) {
    const outcomeToEventType: Record<ReportOutcome, string> = {
      Termin: "appointment_booked",
      Absage: "rejection_final",
      Wiedervorlage: "callback_scheduled",
      "Nicht erreicht / kein Kontakt": "call_completed",
      "Gespräch abgebrochen": "call_completed",
    };
    await appendConversationEvent(
      {
        callSid: payload.callSid,
        company: payload.company,
        topic: payload.topic,
        step: "finished",
        eventType: outcomeToEventType[payload.outcome] || "call_completed",
        text: payload.appointmentAt
          ? `Termin: ${payload.appointmentAt}`
          : payload.nextCallAt
            ? `Wiedervorlage: ${payload.nextCallAt}`
            : undefined,
      },
      { userId: resolvedUserId },
    );
  }

  return report;
}

export async function getLatestReportSummaryForLead(
  leadId: string,
  userId?: string,
): Promise<string | undefined> {
  if (!leadId) return undefined;
  const reportDb = await readReportDatabase(userId);
  const lead = await getLeadById(leadId, userId);
  const candidates = reportDb.reports
    .filter((r) => r.leadId === leadId && (!userId || r.userId === userId))
    .filter((r) => getCallSource(r, lead ? [lead] : []) === (lead?.callSource || "crm"))
    .filter((r) => r.summary && !/^Automatischer Wiedervorlage-Anruf gestartet/i.test(r.summary));
  if (candidates.length === 0) return undefined;
  candidates.sort(
    (a, b) => Date.parse(b.conversationDate || "") - Date.parse(a.conversationDate || ""),
  );
  return candidates[0].summary;
}

export async function listDueCallbackLeads(limit = 25): Promise<Lead[]> {
  const [leads, campaignState] = await Promise.all([
    readLeads(),
    readCampaignState(),
  ]);

  const activeListsByUser = new Map<string, Set<string>>();
  for (const entry of campaignState.lists) {
    if (!entry.active) continue;
    const userKey = entry.userId || "__global__";
    if (!activeListsByUser.has(userKey)) {
      activeListsByUser.set(userKey, new Set());
    }
    activeListsByUser.get(userKey)!.add(entry.listId || "legacy");
  }

  const now = Date.now();

  return leads
    .filter((lead) => {
      const dueGloriaTask = (lead.tasks || []).some((task) => isDueGloriaTask(task, now));
      if (dueGloriaTask && (lead.directDial || lead.phone)) return true;

      const userKey = lead.userId || "__global__";
      const activeLists = activeListsByUser.get(userKey);
      const listId = lead.listId || "legacy";
      if (lead.callSource !== "manual" && (!activeLists || !activeLists.has(listId))) {
        return false;
      }

      if (lead.status !== "wiedervorlage" || !lead.nextCallAt) {
        return false;
      }

      const ts = Date.parse(lead.nextCallAt);
      if (Number.isNaN(ts) || ts > now) {
        return false;
      }

      return Boolean(lead.directDial || lead.phone);
    })
    .sort((a, b) => {
      const scheduledAt = (lead: Lead) => {
        const taskDue = (lead.tasks || [])
          .filter((task) => task.assignee === "gloria" && task.status === "open" && !task.scheduledAt)
          .map((task) => Date.parse(task.dueAt || ""))
          .filter((value) => Number.isFinite(value) && value <= now)
          .sort((left, right) => left - right)[0];
        return taskDue ?? Date.parse(lead.nextCallAt || "");
      };
      return scheduledAt(a) - scheduledAt(b);
    })
    .slice(0, limit);
}

export async function markLeadCallbackScheduled(leadId: string, taskId?: string): Promise<void> {
  if (!leadId) {
    return;
  }

  const leads = await readLeads();
  const updated = leads.map((lead) =>
    lead.id === leadId
      ? {
          ...lead,
          status: "angerufen" as const,
          nextCallAt: undefined,
          tasks: taskId
            ? (lead.tasks || []).map((task) => task.id === taskId
              ? { ...task, scheduledAt: new Date().toISOString() }
              : task)
            : lead.tasks,
        }
      : lead,
  );

  await writeLeads(updated);
}

export async function getFirmListsSummary(userId?: string): Promise<
  Array<{
    listId: string;
    listName: string;
    total: number;
    withPhone: number;
    withEmail: number;
    missingFields: Array<{ key: string; label: string; count: number }>;
  }>
> {
  const leads = await readLeads(userId);
  let needsCleanup = false;
  const normalizedLeads = leads.map((lead) => {
    if (!isCrmFirmListLead(lead)) return lead;
    const listName = formatFirmListName(lead.listName || "");
    if (!lead.topic && listName === lead.listName) return lead;
    needsCleanup = true;
    return { ...lead, listName, topic: "" };
  });
  if (needsCleanup) await writeLeads(normalizedLeads, userId);
  const grouped = new Map<string, {
    listId: string;
    listName: string;
    total: number;
    withPhone: number;
    withEmail: number;
    missingFields: Map<string, { label: string; count: number }>;
  }>();

  for (const lead of normalizedLeads) {
    if (!isCrmFirmListLead(lead) || !lead.listId) continue;
    const list = grouped.get(lead.listId) || {
      listId: lead.listId,
      listName: formatFirmListName(lead.listName || ""),
      total: 0,
      withPhone: 0,
      withEmail: 0,
      missingFields: new Map(),
    };
    list.total += 1;
    if ((lead.phone || lead.directDial || "").trim()) list.withPhone += 1;
    if ((lead.email || "").trim()) list.withEmail += 1;
    for (const field of getMissingCrmFields(lead)) {
      const current = list.missingFields.get(field.key) || { label: field.label, count: 0 };
      current.count += 1;
      list.missingFields.set(field.key, current);
    }
    grouped.set(lead.listId, list);
  }

  return [...grouped.values()]
    .map(({ missingFields, ...list }) => ({
      ...list,
      missingFields: [...missingFields.entries()]
        .map(([key, field]) => ({ key, ...field }))
        .sort((a, b) => a.label.localeCompare(b.label, "de")),
    }))
    .sort((a, b) => a.listName.localeCompare(b.listName, "de"));
}

export async function getCampaignListsSummary(userId?: string): Promise<
  Array<{
    listId: string;
    listName: string;
    sourceListId?: string;
    campaignTopic?: Topic;
    active: boolean;
    currentlyDialing: boolean;
    total: number;
    pending: number;
    called: number;
    appointments: number;
    callbacks: number;
    rejections: number;
  }>
> {
  const [leads, campaignState, scopedEvents, reportDb] = await Promise.all([
    readLeads(userId),
    readCampaignState(userId),
    getRecentConversationEvents({ userId, minutes: 20, limit: 400 }),
    readReportDatabase(userId),
  ]);

  const eventMap = new Map<string, ConversationEvent>();
  for (const event of scopedEvents) {
    eventMap.set(event.id, event);
  }
  const recentEvents = [...eventMap.values()];

  const terminalEvents = new Set([
    "call_completed",
    "call_ended",
    "hangup",
    "appointment_booked",
    "rejection_final",
    "transfer_failed",
  ]);

  const orderedEvents = [...recentEvents].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const manualCallSids = new Set(reportDb.reports.filter((report) => getCallSource(report, leads) === "manual").map((report) => report.callSid).filter(Boolean));
  const activeSessions = new Map<string, { company: string; topic: string; lastEventType: string }>();

  for (const event of orderedEvents) {
    if (event.callSid && manualCallSids.has(event.callSid)) continue;
    const key = event.callSid || `no-sid-${event.company}-${event.topic}`;
    activeSessions.set(key, {
      company: event.company,
      topic: event.topic,
      lastEventType: event.eventType,
    });
  }

  const currentlyDialingListIds = new Set<string>();
  for (const session of activeSessions.values()) {
    if (terminalEvents.has(session.lastEventType)) {
      continue;
    }

    for (const lead of leads) {
      if (lead.callSource === "manual") continue;
      const sameCompany = lead.company.trim().toLowerCase() === session.company.trim().toLowerCase();
      const sameTopic = String(lead.topic || "").trim() === String(session.topic || "").trim();
      if (!sameCompany || !sameTopic) {
        continue;
      }

      currentlyDialingListIds.add(lead.listId || "legacy");
    }
  }

  const grouped = new Map<
    string,
    {
      listId: string;
      listName: string;
      total: number;
      pending: number;
      called: number;
      appointments: number;
      callbacks: number;
      rejections: number;
    }
  >();

  for (const lead of leads) {
    if (lead.callSource === "manual") continue;
    if (isCrmFirmListLead(lead)) continue;
    if (isLeadCustomer(lead) && (!lead.listId || (lead.listName || "").toLowerCase().includes("manuell hinzugefügt"))) continue;
    const listId = lead.listId || "legacy";
    const listName = lead.listName || "Standardliste";
    const existing = grouped.get(listId) || {
      listId,
      listName,
      total: 0,
      pending: 0,
      called: 0,
      appointments: 0,
      callbacks: 0,
      rejections: 0,
    };

    existing.total += 1;
    if (lead.status === "neu" && !isLeadCustomer(lead)) {
      existing.pending += 1;
    }
    if (lead.status === "angerufen") {
      existing.called += 1;
    }
    if (lead.status === "termin") {
      existing.appointments += 1;
    }
    if (lead.status === "wiedervorlage") {
      existing.callbacks += 1;
    }
    if (lead.status === "absage") {
      existing.rejections += 1;
    }

    grouped.set(listId, existing);
  }

  return [...grouped.values()]
    .map((list) => ({
      ...list,
      sourceListId: campaignState.lists.find((entry) => entry.listId === list.listId)?.sourceListId,
      campaignTopic: campaignState.lists.find((entry) => entry.listId === list.listId)?.campaignTopic,
      active: Boolean(
        campaignState.lists.find((entry) => entry.listId === list.listId)?.active,
      ),
      currentlyDialing: currentlyDialingListIds.has(list.listId),
    }))
    .sort((a, b) => a.listName.localeCompare(b.listName, "de"));
}

export async function createCampaignRunFromFirmList(
  sourceListId: string,
  campaignTopic: Topic,
  userId: string,
  contactSelections: CampaignContactSelection[] = [],
): Promise<{ listId: string; listName: string }> {
  if (!sourceListId.startsWith("crm-search-")) {
    throw new Error("Die ausgewählte Firmenliste ist ungültig.");
  }
  if (!campaignTopic.trim()) {
    throw new Error("Bitte eine Kampagne auswählen.");
  }

  const leads = await readLeads(userId);
  const sourceLeads = leads.filter((lead) =>
    isCrmFirmListLead(lead) && lead.listId === sourceListId && !isLeadCustomer(lead),
  );
  if (sourceLeads.length === 0) {
    throw new Error("Die Firmenliste enthält keine Kontakte mehr.");
  }
  const selections = new Map<string, string[]>();
  for (const selection of contactSelections) {
    if (selections.has(selection.leadId) || !sourceLeads.some((lead) => lead.id === selection.leadId)) {
      throw new CampaignContactSelectionError("Die Ansprechpartnerauswahl gehört nicht zur aktuellen Firmenliste. Bitte die Liste aktualisieren.");
    }
    selections.set(selection.leadId, selection.contactNames);
  }
  const targets = new Map(sourceLeads.map((lead) => {
    const contacts = getCompanyContactPersons(lead);
    const selectedNames = selections.get(lead.id);
    if (contacts.length > 1 && (!selectedNames || selectedNames.length === 0)) {
      throw new CampaignContactSelectionError(`Bitte für ${lead.company} mindestens einen Ansprechpartner auswählen.`);
    }
    if (selectedNames && (selectedNames.length === 0
      || new Set(selectedNames).size !== selectedNames.length
      || selectedNames.some((name) => !contacts.some((contact) => contact.name === name)))) {
      throw new CampaignContactSelectionError(`Die Ansprechpartner für ${lead.company} haben sich geändert. Bitte die Auswahl aktualisieren.`);
    }
    return [lead.id, selectedNames ? contacts.filter((contact) => selectedNames.includes(contact.name)) : contacts] as const;
  }));

  const sourceListName = formatFirmListName(sourceLeads[0].listName || "");
  const listId = `crm-run-${createLeadId()}`;
  const listName = `${sourceListName} · ${campaignTopic}`;
  const runLeads = sourceLeads.flatMap((lead, leadIndex): Lead[] => {
    const contacts = targets.get(lead.id) || [];
    const names = contacts.map((contact) => contact.name);
    const callTargets = contacts.length > 0 ? contacts : [{ name: "" }];
    const contactGroupNames = names.length > 1 ? names.join(" / ") : undefined;
    return callTargets.map((contact, personIndex): Lead => ({
      ...lead,
      id: createLeadId(leadIndex * 100 + personIndex),
      contactName: contact.name,
      birthDate: contact.birthDate,
      contactNames: names,
      contactGroupNames,
      listId,
      listName,
      topic: campaignTopic,
      lifecycle: "prospect",
      status: "neu",
      attempts: 0,
      nextCallAt: undefined,
    }));
  });
  const campaignState = await readCampaignState(userId);
  campaignState.lists.unshift({
    userId,
    listId,
    listName,
    sourceListId,
    campaignTopic,
    active: false,
    stoppedAt: new Date().toISOString(),
  });

  await writeLeads([...leads, ...runLeads], userId);
  await writeCampaignState(campaignState, userId);
  return { listId, listName };
}

export async function setCampaignListActive(
  listId: string,
  active: boolean,
  userId?: string,
): Promise<void> {
  if (listId.startsWith("crm-search-")) {
    throw new Error("Eine Firmenliste muss vor dem Start einer Kampagne zugeordnet werden.");
  }
  const leads = await readLeads(userId);
  const listLeads = leads.filter((lead) => (lead.listId || "legacy") === listId);
  const listLead = listLeads[0];
  const listName = listLead?.listName || (listId === "legacy" ? "Standardliste" : listId);

  const campaignState = await readCampaignState(userId);
  const existingIndex = campaignState.lists.findIndex((entry) => entry.listId === listId);
  const next = {
    ...(existingIndex >= 0 ? campaignState.lists[existingIndex] : {}),
    listId,
    listName,
    active,
    startedAt: active ? new Date().toISOString() : campaignState.lists[existingIndex]?.startedAt,
    stoppedAt: active ? undefined : new Date().toISOString(),
    lastRunAt: campaignState.lists[existingIndex]?.lastRunAt,
  };

  if (existingIndex >= 0) {
    campaignState.lists[existingIndex] = next;
  } else {
    campaignState.lists.unshift(next);
  }

  await writeCampaignState(campaignState, userId);
}

export async function deleteCampaignList(listId: string, userId?: string): Promise<{ removedLeads: number }> {
  const leads = await readLeads(userId);
  const campaignState = await readCampaignState(userId);

  const isInList = (lead: Lead) => {
    if (lead.callSource === "manual") return false;
    const leadListId = lead.listId || "legacy";
    return leadListId === listId;
  };

  const removedLeads = leads.filter((lead) => isInList(lead) && !isLeadCustomer(lead)).length;
  const nextLeads = leads.filter((lead) => !isInList(lead) || isLeadCustomer(lead)).map((lead) =>
    isInList(lead) ? { ...lead, lifecycle: "customer" as const, listId: undefined, listName: undefined } : lead,
  );
  const nextState = {
    lists: campaignState.lists.filter((entry) => entry.listId !== listId),
  };

  await Promise.all([
    writeLeads(nextLeads, userId),
    writeCampaignState(nextState, userId),
  ]);
  if (removedLeads) await removeDeletedLeadDocuments(leads.filter((lead) => isInList(lead) && !isLeadCustomer(lead)));

  return { removedLeads };
}

export async function deleteFirmList(listId: string, userId: string): Promise<{ removedLeads: number }> {
  if (!listId.startsWith("crm-search-")) {
    throw new Error("Die ausgewählte Firmenliste ist ungültig.");
  }
  const [leads, campaignState] = await Promise.all([
    readLeads(userId),
    readCampaignState(userId),
  ]);
  if (!leads.some((lead) => isCrmFirmListLead(lead) && lead.listId === listId)) {
    throw new Error("Firmenliste nicht gefunden.");
  }

  const relatedRunIds = new Set(
    campaignState.lists
      .filter((entry) => entry.sourceListId === listId)
      .map((entry) => entry.listId),
  );
  const targetListIds = new Set([listId, ...relatedRunIds]);
  const isInList = (lead: Lead) => lead.callSource !== "manual" && targetListIds.has(lead.listId || "legacy");
  const removedLeads = leads.filter((lead) => isInList(lead) && !isLeadCustomer(lead)).length;
  const nextLeads = leads
    .filter((lead) => !isInList(lead) || isLeadCustomer(lead))
    .map((lead) => isInList(lead)
      ? { ...lead, lifecycle: "customer" as const, listId: undefined, listName: undefined }
      : lead);
  const nextState = {
    lists: campaignState.lists.filter((entry) => !relatedRunIds.has(entry.listId)),
  };

  await Promise.all([
    writeLeads(nextLeads, userId),
    writeCampaignState(nextState, userId),
  ]);
  if (removedLeads) await removeDeletedLeadDocuments(leads.filter((lead) => isInList(lead) && !isLeadCustomer(lead)));

  return { removedLeads };
}

export async function isCampaignListActive(listId: string, userId?: string): Promise<boolean> {
  if (listId.startsWith("crm-search-")) return false;
  const campaignState = await readCampaignState(userId);
  return Boolean(campaignState.lists.find((entry) => entry.listId === listId)?.active);
}

export async function pullNextLeadForCampaignList(listId: string, userId?: string): Promise<Lead | undefined> {
  if (listId.startsWith("crm-search-")) return undefined;
  const leads = await readLeads(userId);
  const index = leads.findIndex(
    (lead) => lead.callSource !== "manual" && (lead.listId || "legacy") === listId && !isLeadCustomer(lead) && lead.status === "neu" && Boolean(lead.phone?.trim()),
  );

  if (index < 0) {
    return undefined;
  }

  const lead = leads[index];
  leads[index] = {
    ...lead,
    status: "angerufen",
    attempts: (lead.attempts || 0) + 1,
  };

  await writeLeads(leads, userId);

  const campaignState = await readCampaignState(userId);
  const stateIndex = campaignState.lists.findIndex((entry) => entry.listId === listId);
  if (stateIndex >= 0) {
    campaignState.lists[stateIndex] = {
      ...campaignState.lists[stateIndex],
      lastRunAt: new Date().toISOString(),
    };
    await writeCampaignState(campaignState, userId);
  }

  return leads[index];
}

export async function deleteReport(reportId: string): Promise<void> {
  const postgresDeleted = await deleteReportFromPostgres(reportId);

  if (!postgresDeleted) {
    const reportDb = await readReportDatabase();
    const target = reportDb.reports.find((r) => r.id === reportId);
    const updatedReports = reportDb.reports.filter((r) => r.id !== reportId);
    const updatedRecordings = target
      ? reportDb.recordings.filter(
          (rec) => rec.callSid !== (target.callSid || target.id),
        )
      : reportDb.recordings;
    await writeReportDatabase({ reports: updatedReports, recordings: updatedRecordings });
  }
}

export async function deleteAllReports(
  options: { userId?: string; callSource?: CallSource } = {},
): Promise<{ deletedReports: number; deletedRecordings: number }> {
  if (options.callSource) {
    const reportDb = await readReportDatabase(options.userId);
    const leads = await readLeads(options.userId);
    const targets = reportDb.reports.filter((report) =>
      (!options.userId || report.userId === options.userId) && getCallSource(report, leads) === options.callSource,
    );
    const callSids = new Set(targets.map((report) => report.callSid || report.id));
    const deletedRecordings = reportDb.recordings.filter((recording) => callSids.has(recording.callSid)).length;
    for (const report of targets) await deleteReport(report.id);
    return { deletedReports: targets.length, deletedRecordings };
  }
  const pg = await deleteAllReportsFromPostgres(options);
  if (pg.ok) {
    return { deletedReports: pg.deletedReports, deletedRecordings: pg.deletedRecordings };
  }

  const reportDb = await readReportDatabase();
  // Der Datei-Fallback führt keine user_id, deshalb greift userId-Filter
  // dort nicht — der Master löscht hier alles, ein User nichts.
  if (options.userId) {
    return { deletedReports: 0, deletedRecordings: 0 };
  }

  const deletedReports = reportDb.reports.length;
  const deletedRecordings = reportDb.recordings.length;
  await writeReportDatabase({ reports: [], recordings: [] });
  return { deletedReports, deletedRecordings };
}

export async function deleteReportsOlderThan(
  days: number,
): Promise<{ deletedReports: number; deletedRecordings: number }> {
  const pg = await deleteReportsOlderThanInPostgres(days);
  if (pg.ok) {
    return { deletedReports: pg.deletedReports, deletedRecordings: pg.deletedRecordings };
  }

  const cutoff = Date.now() - Math.max(1, Math.floor(days)) * 24 * 60 * 60 * 1000;
  const reportDb = await readReportDatabase();
  const keep: CallReport[] = [];
  const removedCallSids = new Set<string>();
  let deletedReports = 0;

  for (const report of reportDb.reports) {
    const ts = Date.parse(report.conversationDate);
    if (!Number.isNaN(ts) && ts < cutoff) {
      deletedReports += 1;
      if (report.callSid) {
        removedCallSids.add(report.callSid);
      }
      removedCallSids.add(report.id);
      continue;
    }
    keep.push(report);
  }

  const keepRecordings = reportDb.recordings.filter(
    (rec) => !removedCallSids.has(rec.callSid),
  );
  const deletedRecordings = reportDb.recordings.length - keepRecordings.length;

  await writeReportDatabase({ reports: keep, recordings: keepRecordings });
  return { deletedReports, deletedRecordings };
}

export async function deleteReportRecording(reportId: string): Promise<void> {
  const postgresCleared = await clearReportRecordingInPostgres(reportId);

  if (!postgresCleared) {
    const reportDb = await readReportDatabase();
    const targetReport = reportDb.reports.find((r) => r.id === reportId);
    const updatedReports = reportDb.reports.map((r) =>
      r.id === reportId ? { ...r, recordingUrl: undefined } : r,
    );
    const updatedRecordings = targetReport
      ? reportDb.recordings.filter(
          (rec) => rec.callSid !== (targetReport.callSid || targetReport.id),
        )
      : reportDb.recordings;
    await writeReportDatabase({ reports: updatedReports, recordings: updatedRecordings });
  }
}
