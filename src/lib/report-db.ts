import { Pool } from "pg";
import { attachDatabasePool } from "@vercel/functions";
import { isSharedCampaignTopic, mayUseSharedCampaignTopic, TOPICS } from "./types";
import type { CallReport, ConversationEvent, CrmSavedView, CrmUiPreferences, Lead, LeadActivity, LeadNote, LeadTask, ReportOutcome, ScriptConfig, Topic } from "./types";
import type { CalendarEvent, LeadEmailActivity } from "./types";
import { hashPassword, verifyPassword, type UserRole } from "./session";
import { defaultScripts } from "./sample-data";
import { MAX_CONCURRENT_OUTBOUND_CALLS } from "./outbound-call-queue-constants";
import { isWithinCampaignHours } from "./campaign-schedule";

export interface RecordingEntry {
  id: string;
  callSid: string;
  company: string;
  contactName?: string;
  topic: Topic;
  recordingUrl: string;
  createdAt: string;
}

export interface ReportDatabase {
  reports: CallReport[];
  recordings: RecordingEntry[];
}

export interface CampaignListStateRow {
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

export interface AppUser {
  id: string;
  username: string;
  realName: string;
  companyName: string;
  address: string;
  email: string;
  realPhone: string;
  gesellschaft: string;
  /** Spoken company phrase in Gloria's introduction, e.g. "von der BarmeniaGothaer in Sprockhövel". */
  introCompanyPhrase: string;
  /** Spoken answer to "Woher haben Sie meine Nummer?" (GDPR Art. 14 data source). */
  dataSourceStatement: string;
  selectedVoiceId: string;
  allowedPlaybookTopics: string[];
  canCallPrivateCustomers: boolean;
  crmSavedViews: CrmSavedView[];
  crmUiPreferences: CrmUiPreferences;
  passwordHash: string;
  role: UserRole;
  createdAt: string;
}

export const MASTER_INTRO_COMPANY_PHRASE = "von der BarmeniaGothaer in Sprockhövel";
export const MASTER_DATA_SOURCE_STATEMENT = "Herr Duic hat eine Liste mit erfolgreichen Unternehmen zusammengestellt, teilweise durch eigene Recherche und teilweise über die Creditreform.";

const USER_SELECT_COLUMNS = "id, username, real_name, company_name, address, email, real_phone, gesellschaft, intro_company_phrase, data_source_statement, selected_voice_id, allowed_playbook_topics, can_call_private_customers, crm_saved_views, crm_ui_preferences, password_hash, role, created_at";

function mapUserRow(row: Record<string, unknown>): AppUser {
  return {
    id: String(row.id),
    username: String(row.username),
    realName: String(row.real_name),
    companyName: String(row.company_name),
    address: String(row.address || ""),
    email: String(row.email || ""),
    realPhone: String(row.real_phone || ""),
    gesellschaft: String(row.gesellschaft || ""),
    introCompanyPhrase: String(row.intro_company_phrase || ""),
    dataSourceStatement: String(row.data_source_statement || ""),
    selectedVoiceId: String(row.selected_voice_id || ""),
    allowedPlaybookTopics: parseJsonTextArray(row.allowed_playbook_topics),
    canCallPrivateCustomers: row.can_call_private_customers === true,
    crmSavedViews: parseCrmSavedViews(row.crm_saved_views),
    crmUiPreferences: parseCrmUiPreferences(row.crm_ui_preferences),
    passwordHash: String(row.password_hash),
    role: row.role === "master" ? "master" : "user",
    createdAt: toIso(row.created_at as string | Date | null) || new Date().toISOString(),
  };
}

export interface UserPhoneNumber {
  id: string;
  userId: string;
  phoneNumber: string;
  label: string;
  active: boolean;
}

export interface OutboundCallQueueJob {
  id: string;
  userId?: string;
  payload: Record<string, unknown>;
  reportPayload: Record<string, unknown>;
  requestUrl: string;
  campaignLockToken?: string;
  status: "queued" | "starting" | "active" | "completed" | "failed";
  callSid?: string;
  error?: string;
  createdAt: string;
  startedAt?: string;
}

let pool: Pool | null = null;
let schemaReady = false;
let schemaInitialization: Promise<void> | null = null;
let lastPostgresFailureReason = "";

function getDatabaseUrl() {
  return process.env.DATABASE_URL?.trim() || "";
}

export function isDatabaseUrlConfigured() {
  return Boolean(getDatabaseUrl());
}

export function getLastPostgresFailureReason() {
  return lastPostgresFailureReason;
}

function shouldUsePostgres() {
  return Boolean(getDatabaseUrl());
}

export async function diagnosePostgresConnection(): Promise<string> {
  const connectionString = getDatabaseUrl();
  if (!connectionString) {
    return "DATABASE_URL is not configured.";
  }

  try {
    const db = getPool();
    const started = Date.now();
    await db.query("SELECT 1");
    const latency = Date.now() - started;
    return `Postgres reachable (${latency}ms).`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `Postgres connection failed: ${reason}`;
  }
}

function getPool() {
  if (pool) {
    return pool;
  }

  const connectionString = getDatabaseUrl();

  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured.");
  }

  pool = new Pool({
    connectionString,
    ssl: connectionString.includes("localhost") ? false : { rejectUnauthorized: false },
    max: 2,
    idleTimeoutMillis: 1000,
    connectionTimeoutMillis: 5000,
    maxLifetimeSeconds: 60,
  });
  attachDatabasePool(pool);

  return pool;
}

export async function getDatabasePool(): Promise<Pool> {
  await ensureSchema();
  return getPool();
}

export async function reserveCallAppointment(userId: string, callSid: string, startAt: string): Promise<boolean> {
  if (!shouldUsePostgres()) return true;
  const start = Date.parse(startAt);
  if (!Number.isFinite(start) || start <= Date.now()) return false;
  const endAt = new Date(start + 90 * 60_000).toISOString();
  const database = await getDatabasePool();
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`appointment:${userId}`]);
    const conflicts = await client.query(`SELECT 1 FROM (
      SELECT appointment_at AS start_at, appointment_at + INTERVAL '90 minutes' AS end_at
      FROM gloria_reports WHERE user_id = $1 AND outcome = 'Termin' AND call_sid IS DISTINCT FROM $4
      UNION ALL SELECT start_at,end_at FROM gloria_booking_holds
        WHERE user_id = $1 AND call_sid <> $4 AND expires_at > NOW()
      UNION ALL SELECT (payload->>'startAt')::timestamptz,(payload->>'endAt')::timestamptz
        FROM gloria_calendar_events WHERE user_id = $1
    ) AS busy WHERE start_at < $3::timestamptz AND end_at > $2::timestamptz LIMIT 1`, [userId,startAt,endAt,callSid]);
    if (conflicts.rows.length) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(`INSERT INTO gloria_booking_holds (user_id,call_sid,start_at,end_at,expires_at)
      VALUES ($1,$2,$3,$4,NOW() + INTERVAL '2 minutes')
      ON CONFLICT (user_id,call_sid) DO UPDATE SET start_at=EXCLUDED.start_at,end_at=EXCLUDED.end_at,expires_at=EXCLUDED.expires_at`, [userId,callSid,startAt,endAt]);
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function normalizeTopic(value: string): Topic {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return TOPICS[0];
  }
  return normalized;
}

/**
 * Befüllt die drei neuen Felder (`behavior`, `requiredData`, `knowledge`) aus
 * den Legacy-Feldern, falls sie noch leer sind. So müssen User die alten
 * Inhalte nicht manuell migrieren – sie sehen die zusammengeführten Texte
 * direkt im neuen 3-Felder-UI und können sie dort weiter überarbeiten.
 */
function synthesizeNewFieldsFromLegacy(script: Partial<ScriptConfig>): Partial<ScriptConfig> {
  const has = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
  const out: Partial<ScriptConfig> = { ...script };

  if (!has(out.behavior)) {
    const parts: string[] = [];
    if (has(script.decisionMakerTask)) parts.push(`ZIEL BEIM ENTSCHEIDER:\n${script.decisionMakerTask!.trim()}`);
    if (has(script.decisionMakerBehavior)) parts.push(`VERHALTEN / TONALITÄT:\n${script.decisionMakerBehavior!.trim()}`);
    if (has(script.decisionMakerContext)) parts.push(`KERNTHEMA / PERSPEKTIVE:\n${script.decisionMakerContext!.trim()}`);
    if (has(script.problemBuildup)) parts.push(`PROBLEM-AUFBAU / RELEVANZ:\n${script.problemBuildup!.trim()}`);
    if (has(script.conceptTransition)) parts.push(`ÜBERGANG ZUM KONZEPT / TERMINBRÜCKE:\n${script.conceptTransition!.trim()}`);
    if (has(script.objectionHandling)) parts.push(`EINWANDBEHANDLUNG:\n${script.objectionHandling!.trim()}`);
    if (has(script.gatekeeperTask) || has(script.gatekeeperBehavior) || has(script.receptionTopicReason)) {
      const gk: string[] = ["AM EMPFANG:"];
      if (has(script.gatekeeperTask)) gk.push(`- Ziel: ${script.gatekeeperTask!.trim()}`);
      if (has(script.gatekeeperBehavior)) gk.push(`- Verhalten: ${script.gatekeeperBehavior!.trim()}`);
      if (has(script.receptionTopicReason)) gk.push(`- Kurzer Anlass auf Nachfrage: ${script.receptionTopicReason!.trim()}`);
      parts.push(gk.join("\n"));
    }
    if (has(script.opener)) parts.push(`FESTER EINSTIEG (verbindlich formuliert):\n${script.opener!.trim()}`);
    if (has(script.close)) parts.push(`TERMIN-EINSTIEG / ANKER:\n${script.close!.trim()}`);
    if (has(script.appointmentConfirmation)) parts.push(`TERMINBESTÄTIGUNG:\n${script.appointmentConfirmation!.trim()}`);
    if (has(script.appointmentGoal)) parts.push(`ERFOLGSKRITERIUM:\n${script.appointmentGoal!.trim()}`);
    if (has(script.discovery)) parts.push(`FRAGEANKER (Discovery):\n${script.discovery!.trim()}`);
    if (has(script.availableAppointmentSlots)) parts.push(`VERFÜGBARE TERMINFENSTER:\n${script.availableAppointmentSlots!.trim()}`);
    if (has(script.consentPrompt)) parts.push(`AUFZEICHNUNGS-EINWILLIGUNG:\n${script.consentPrompt!.trim()}`);
    if (parts.length) out.behavior = parts.join("\n\n");
  }

  if (!has(out.requiredData)) {
    const parts: string[] = [];
    if (has(script.pkvHealthIntro)) parts.push(`Einleitung Basisdaten: ${script.pkvHealthIntro!.trim()}`);
    if (has(script.pkvHealthQuestions)) parts.push(script.pkvHealthQuestions!.trim());
    if (parts.length) out.requiredData = parts.join("\n\n");
  }

  if (!has(out.knowledge)) {
    if (has(script.aiKeyInfo)) out.knowledge = script.aiKeyInfo!.trim();
  }

  return out;
}

function normalizeOutcome(value: string): ReportOutcome {
  const normalized = value.trim();

  if (normalized === "Termin") return "Termin";
  if (normalized === "Absage") return "Absage";
  if (normalized === "Wiedervorlage") return "Wiedervorlage";
  if (normalized === "Gespräch abgebrochen") return "Gespräch abgebrochen";
  if (
    normalized === "Nicht erreicht / kein Kontakt"
    || normalized === "Kein Kontakt"
    || normalized === "nicht erreicht / kein Kontakt"
    || normalized === "nicht erreicht"
  ) {
    return "Nicht erreicht / kein Kontakt";
  }

  return "Nicht erreicht / kein Kontakt";
}

function toIso(value?: string | Date | null) {
  if (!value) {
    return undefined;
  }

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function parseJsonTextArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter(Boolean);
}

function parseCrmSavedViews(value: unknown): CrmSavedView[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const row = entry as Record<string, unknown>;
      const id = typeof row.id === "string" ? row.id.trim() : "";
      const name = typeof row.name === "string" ? row.name.trim() : "";
      const search = typeof row.search === "string" ? row.search : "";
      const owner = row.owner === "BarmeniaGothaer" || row.owner === "Agentur-Duic" ? row.owner : "";
      const customerKind = row.customerKind === "privat" || row.customerKind === "firma" ? row.customerKind : "";
      const pipelineStage =
        row.pipelineStage === "neu"
        || row.pipelineStage === "qualifiziert"
        || row.pipelineStage === "angebot"
        || row.pipelineStage === "verhandlung"
        || row.pipelineStage === "gewonnen"
        || row.pipelineStage === "verloren"
          ? row.pipelineStage
          : "";
      const contactFilter = row.contactFilter === "mitEmail" || row.contactFilter === "ohneEmail" || row.contactFilter === "mitTelefon" ? row.contactFilter : "";
      const createdAt = typeof row.createdAt === "string" ? row.createdAt : new Date().toISOString();
      if (!id || !name) return null;
      return { id, name, search, owner, customerKind, pipelineStage, contactFilter, createdAt } as CrmSavedView;
    })
    .filter((entry): entry is CrmSavedView => Boolean(entry))
    .slice(0, 20);
}

function parseCrmUiPreferences(value: unknown): CrmUiPreferences {
  if (!value || typeof value !== "object") {
    return {};
  }
  const row = value as Record<string, unknown>;
  return {
    crmWorkspace: row.crmWorkspace === "dashboard" || row.crmWorkspace === "campaigns" || row.crmWorkspace === "companies" || row.crmWorkspace === "private" || row.crmWorkspace === "calendar" || row.crmWorkspace === "profile" ? row.crmWorkspace : undefined,
    crmCampaignTab: row.crmCampaignTab === "lists" || row.crmCampaignTab === "prospects" || row.crmCampaignTab === "followups" || row.crmCampaignTab === "calls" ? row.crmCampaignTab : undefined,
    crmTab: row.crmTab === "customers" || row.crmTab === "pipeline" || row.crmTab === "callbacks" ? row.crmTab : undefined,
    crmDetailTab:
      row.crmDetailTab === "stammdaten"
      || row.crmDetailTab === "pipeline"
      || row.crmDetailTab === "historie"
      || row.crmDetailTab === "kommunikation"
      || row.crmDetailTab === "termine"
      || row.crmDetailTab === "aufgaben"
        ? row.crmDetailTab
        : undefined,
    crmSearch: typeof row.crmSearch === "string" ? row.crmSearch : undefined,
    crmTypeFilter: row.crmTypeFilter === "BarmeniaGothaer" || row.crmTypeFilter === "Agentur-Duic" || row.crmTypeFilter === "" ? row.crmTypeFilter : undefined,
    crmCustomerKindFilter: row.crmCustomerKindFilter === "privat" || row.crmCustomerKindFilter === "firma" || row.crmCustomerKindFilter === "" ? row.crmCustomerKindFilter : undefined,
    crmContactFilter:
      row.crmContactFilter === "mitEmail"
      || row.crmContactFilter === "ohneEmail"
      || row.crmContactFilter === "mitTelefon"
      || row.crmContactFilter === ""
        ? row.crmContactFilter
        : undefined,
  };
}

function parseLeadEmailHistory(value: unknown): Lead["emailHistory"] {
  if (!Array.isArray(value)) return undefined;
  const entries: LeadEmailActivity[] = value
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const row = entry as Record<string, unknown>;
      const source = row.source === "gloria" || row.source === "outlook"
        ? (row.source as LeadEmailActivity["source"])
        : undefined;
      const subject = typeof row.subject === "string" ? row.subject.trim() : "";
      const sentAt = typeof row.sentAt === "string" ? row.sentAt : "";
      const createdAt = typeof row.createdAt === "string" ? row.createdAt : sentAt;
      const id = typeof row.id === "string" ? row.id : "";
      if (!source || !subject || !sentAt || !createdAt || !id) return null;
      return {
        id,
        source,
        subject,
        body: typeof row.body === "string" ? row.body : undefined,
        to: typeof row.to === "string" ? row.to : undefined,
        sentAt,
        createdAt,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  return entries.length ? entries : undefined;
}

function parseLeadTasks(value: unknown): Lead["tasks"] {
  if (!Array.isArray(value)) return undefined;
  const entries: LeadTask[] = value
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const row = entry as Record<string, unknown>;
      const status = row.status === "open" || row.status === "done"
        ? (row.status as LeadTask["status"])
        : undefined;
      const title = typeof row.title === "string" ? row.title.trim() : "";
      const createdAt = typeof row.createdAt === "string" ? row.createdAt : "";
      const id = typeof row.id === "string" ? row.id : "";
      if (!status || !title || !createdAt || !id) return null;
      return {
        id,
        title,
        topic: typeof row.topic === "string" ? row.topic : undefined,
        dueAt: typeof row.dueAt === "string" ? row.dueAt : undefined,
        assignee: row.assignee === "gloria" ? ("gloria" as const) : ("user" as const),
        scheduledAt: typeof row.scheduledAt === "string" ? row.scheduledAt : undefined,
        status,
        createdAt,
        completedAt: typeof row.completedAt === "string" ? row.completedAt : undefined,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  return entries.length ? entries : undefined;
}

function parseLeadNotes(value: unknown): LeadNote[] | undefined {
  let source = value;
  if (typeof value === "string") {
    try {
      source = JSON.parse(value);
    } catch (error) {
      console.warn("Invalid lead notes JSON:", error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }
  if (!Array.isArray(source)) return undefined;
  return source
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const row = entry as Record<string, unknown>;
      const id = typeof row.id === "string" ? row.id : "";
      const text = typeof row.text === "string" ? row.text.trim() : "";
      const createdAt = typeof row.createdAt === "string" ? row.createdAt : "";
      return id && text && createdAt ? { id, text, createdAt } : null;
    })
    .filter((entry): entry is LeadNote => Boolean(entry));
}

function parseLeadActivities(value: unknown): Lead["activities"] {
  if (!Array.isArray(value)) return undefined;
  const entries: LeadActivity[] = value
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const row = entry as Record<string, unknown>;
      const type =
        row.type === "details_updated"
        || row.type === "note_updated"
        || row.type === "email_logged"
        || row.type === "task_created"
        || row.type === "task_completed"
          ? (row.type as LeadActivity["type"])
          : undefined;
      const message = typeof row.message === "string" ? row.message.trim() : "";
      const createdAt = typeof row.createdAt === "string" ? row.createdAt : "";
      const id = typeof row.id === "string" ? row.id : "";
      if (!type || !message || !createdAt || !id) return null;
      return { id, type, message, createdAt };
    })
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  return entries.length ? entries : undefined;
}

function parseLeadPipeline(value: unknown): Lead["crmPipeline"] {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const stage =
    row.stage === "neu"
    || row.stage === "qualifiziert"
    || row.stage === "angebot"
    || row.stage === "verhandlung"
    || row.stage === "gewonnen"
    || row.stage === "verloren"
      ? row.stage
      : undefined;
  const updatedAt = typeof row.updatedAt === "string" ? row.updatedAt : "";
  if (!stage || !updatedAt) return undefined;
  return {
    stage,
    valueEUR: typeof row.valueEUR === "number" ? row.valueEUR : undefined,
    probability: typeof row.probability === "number" ? row.probability : undefined,
    expectedCloseAt: typeof row.expectedCloseAt === "string" ? row.expectedCloseAt : undefined,
    updatedAt,
  };
}

async function initializeSchema() {
  if (schemaReady || !shouldUsePostgres()) {
    return;
  }

  const db = getPool();

  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'user_role') THEN
        CREATE TYPE user_role AS ENUM ('master', 'user');
      END IF;
    END$$;
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      real_name TEXT NOT NULL,
      company_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role user_role NOT NULL DEFAULT 'user',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Migration: add profile fields if missing
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS address TEXT NOT NULL DEFAULT '';`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS real_phone TEXT NOT NULL DEFAULT '';`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS gesellschaft TEXT NOT NULL DEFAULT '';`);
  // Nullable on purpose: NULL means "never configured", so the master defaults are seeded exactly once.
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS intro_company_phrase TEXT;`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS data_source_statement TEXT;`);
  await db.query(
    `UPDATE users SET
       intro_company_phrase = COALESCE(intro_company_phrase, $2),
       data_source_statement = COALESCE(data_source_statement, $3)
     WHERE LOWER(username) = LOWER($1) AND (intro_company_phrase IS NULL OR data_source_statement IS NULL)`,
    [process.env.BASIC_AUTH_USERNAME?.trim() || "mduic", MASTER_INTRO_COMPANY_PHRASE, MASTER_DATA_SOURCE_STATEMENT],
  );
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS selected_voice_id TEXT NOT NULL DEFAULT '';`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_playbook_topics JSONB NOT NULL DEFAULT '[]'::jsonb;`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS can_call_private_customers BOOLEAN NOT NULL DEFAULT FALSE;`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS crm_saved_views JSONB NOT NULL DEFAULT '[]'::jsonb;`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS crm_ui_preferences JSONB NOT NULL DEFAULT '{}'::jsonb;`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS crm_api_url TEXT NOT NULL DEFAULT '';`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS crm_user_id TEXT NOT NULL DEFAULT '';`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS users_crm_user_id_unique_idx
    ON users (crm_user_id) WHERE crm_user_id <> '';
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS phone_numbers (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      phone_number TEXT NOT NULL,
      label TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS phone_numbers_user_id_idx
    ON phone_numbers (user_id);
  `);

  // --- Migration (Skript → Playbook) ---
  // Rename legacy tables in-place so existing data moves to the new names.
  await db.query(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'scripts')
         AND NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'user_playbooks') THEN
        ALTER TABLE scripts RENAME TO user_playbooks;
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'gloria_scripts')
         AND NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'gloria_playbooks') THEN
        ALTER TABLE gloria_scripts RENAME TO gloria_playbooks;
      END IF;
    END
    $$;
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS user_playbooks (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      topic TEXT NOT NULL,
      content TEXT NOT NULL,
      created_from_default BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, topic)
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS playbook_revisions (
      id TEXT PRIMARY KEY,
      playbook_id TEXT NOT NULL REFERENCES user_playbooks(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      topic TEXT NOT NULL,
      content TEXT NOT NULL,
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS playbook_revisions_playbook_id_idx
    ON playbook_revisions (playbook_id);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS user_settings (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value_json JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, key)
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS campaigns (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      topic TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS campaigns_user_id_idx
    ON campaigns (user_id);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS campaign_leads (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      company TEXT NOT NULL,
      contact_name TEXT,
      phone TEXT NOT NULL,
      direct_dial TEXT,
      email TEXT,
      topic TEXT NOT NULL,
      note TEXT,
      next_call_at TIMESTAMPTZ,
      status TEXT NOT NULL DEFAULT 'neu',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS campaign_leads_campaign_id_idx
    ON campaign_leads (campaign_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS campaign_leads_user_id_idx
    ON campaign_leads (user_id);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS call_reports (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      phone_number_id TEXT REFERENCES phone_numbers(id) ON DELETE SET NULL,
      call_sid TEXT,
      lead_id TEXT,
      company TEXT NOT NULL,
      contact_name TEXT,
      direct_dial TEXT,
      called_phone TEXT,
      topic TEXT NOT NULL,
      summary TEXT NOT NULL,
      outcome TEXT NOT NULL,
      conversation_date TIMESTAMPTZ NOT NULL,
      appointment_at TIMESTAMPTZ,
      appointment_mode TEXT,
      next_call_at TIMESTAMPTZ,
      attempts INTEGER NOT NULL,
      recording_consent BOOLEAN NOT NULL,
      recording_url TEXT,
      emailed_to TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS call_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      phone_number_id TEXT REFERENCES phone_numbers(id) ON DELETE SET NULL,
      campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL,
      lead_id TEXT,
      call_sid TEXT,
      company TEXT,
      topic TEXT,
      outcome TEXT,
      recording_url TEXT,
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS call_logs_user_id_idx
    ON call_logs (user_id);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS campaign_call_locks (
      user_id TEXT PRIMARY KEY,
      lead_id TEXT NOT NULL,
      call_sid TEXT,
      lock_token TEXT NOT NULL,
      acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS campaign_call_locks_call_sid_idx
    ON campaign_call_locks (call_sid);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS outbound_call_queue (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      payload JSONB NOT NULL,
      report_payload JSONB NOT NULL,
      request_url TEXT NOT NULL,
      campaign_lock_token TEXT,
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'starting', 'active', 'completed', 'failed')),
      call_sid TEXT,
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS outbound_call_queue_status_created_idx
    ON outbound_call_queue (status, created_at);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS outbound_call_queue_call_sid_idx
    ON outbound_call_queue (call_sid);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS outbound_call_queue_user_status_created_idx
    ON outbound_call_queue (user_id, status, created_at);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS outbound_call_queue_user_started_idx
    ON outbound_call_queue (user_id, started_at DESC);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS call_transcript_events (
      id TEXT PRIMARY KEY,
      call_sid TEXT NOT NULL,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      speaker TEXT NOT NULL,
      text_value TEXT NOT NULL,
      phase TEXT,
      latency_ms INTEGER,
      spoken_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Migration: füge neue Spalten hinzu, falls die Tabelle bereits existiert.
  await db.query(`
    ALTER TABLE call_transcript_events
    ADD COLUMN IF NOT EXISTS latency_ms INTEGER;
  `);
  await db.query(`
    ALTER TABLE call_transcript_events
    ADD COLUMN IF NOT EXISTS spoken_at TIMESTAMPTZ;
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS call_transcript_events_call_sid_idx
    ON call_transcript_events (call_sid);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS call_transcript_events_user_id_idx
    ON call_transcript_events (user_id);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS gloria_reports (
      id TEXT PRIMARY KEY,
      call_sid TEXT,
      lead_id TEXT,
      company TEXT NOT NULL,
      contact_name TEXT,
      direct_dial TEXT,
      called_phone TEXT,
      topic TEXT NOT NULL,
      summary TEXT NOT NULL,
      outcome TEXT NOT NULL,
      conversation_date TIMESTAMPTZ NOT NULL,
      appointment_at TIMESTAMPTZ,
      appointment_mode TEXT,
      next_call_at TIMESTAMPTZ,
      attempts INTEGER NOT NULL,
      recording_consent BOOLEAN NOT NULL,
      recording_url TEXT,
      emailed_to TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    ALTER TABLE gloria_reports
    ADD COLUMN IF NOT EXISTS direct_dial TEXT;
  `);

  await db.query(`
    ALTER TABLE gloria_reports
    ADD COLUMN IF NOT EXISTS called_phone TEXT;
  `);

  await db.query(`
    ALTER TABLE gloria_reports
    ADD COLUMN IF NOT EXISTS appointment_mode TEXT;
  `);

  await db.query(`
    ALTER TABLE gloria_reports
    ADD COLUMN IF NOT EXISTS user_id TEXT;
  `);

  await db.query(`
    ALTER TABLE gloria_reports
    ADD COLUMN IF NOT EXISTS phone_number_id TEXT;
  `);
  await db.query(`ALTER TABLE gloria_reports ADD COLUMN IF NOT EXISTS call_source TEXT;`);
  await db.query(`ALTER TABLE gloria_reports ADD COLUMN IF NOT EXISTS call_origin TEXT;`);
  await db.query(`ALTER TABLE gloria_reports ADD COLUMN IF NOT EXISTS result_detail TEXT;`);

  await db.query(`
    CREATE INDEX IF NOT EXISTS gloria_reports_call_sid_idx
    ON gloria_reports (call_sid);
  `);

  // Alte Installationen konnten wegen des bisherigen nicht-eindeutigen
  // Indexes mehrere Reports für dieselbe Call-SID enthalten. Vor dem Unique-
  // Index bleibt jeweils der zuletzt aktualisierte Datensatz erhalten.
  await db.query(`
    DELETE FROM gloria_reports older
    USING gloria_reports newer
    WHERE older.call_sid IS NOT NULL
      AND older.call_sid = newer.call_sid
      AND (
        older.updated_at < newer.updated_at
        OR (older.updated_at = newer.updated_at AND older.id < newer.id)
      );
  `);

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS gloria_reports_call_sid_unique_idx
    ON gloria_reports (call_sid)
    WHERE call_sid IS NOT NULL;
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS gloria_recordings (
      id TEXT PRIMARY KEY,
      call_sid TEXT NOT NULL,
      company TEXT NOT NULL,
      contact_name TEXT,
      topic TEXT NOT NULL,
      recording_url TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS gloria_recordings_call_sid_idx
    ON gloria_recordings (call_sid);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS gloria_conversation_events (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      call_sid TEXT,
      topic TEXT NOT NULL,
      company TEXT NOT NULL,
      step TEXT NOT NULL,
      event_type TEXT NOT NULL,
      contact_role TEXT,
      turn INTEGER,
      text_value TEXT,
      created_at TIMESTAMPTZ NOT NULL
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS gloria_conversation_events_call_sid_idx
    ON gloria_conversation_events (call_sid);
  `);

  await db.query(`
    ALTER TABLE gloria_conversation_events
    ADD COLUMN IF NOT EXISTS user_id TEXT;
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS gloria_conversation_events_user_id_idx
    ON gloria_conversation_events (user_id);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS gloria_playbooks (
      topic TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS gloria_leads (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      list_id TEXT,
      list_name TEXT,
      customer_kind TEXT,
      customer_owner TEXT,
      company TEXT NOT NULL,
      contact_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      direct_dial TEXT,
      email TEXT,
      birth_date TEXT,
      location TEXT,
      address_street TEXT,
      address_postal_code TEXT,
      address_city TEXT,
      address_country TEXT,
      bank_details JSONB,
      products JSONB,
      product_details JSONB,
      offers JSONB,
      affiliations JSONB,
      email_history JSONB,
      tasks JSONB,
      activities JSONB,
      crm_pipeline JSONB,
      topic TEXT NOT NULL,
      note TEXT,
      next_call_at TIMESTAMPTZ,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      lifecycle TEXT,
      notes JSONB,
      crm_company_id INTEGER,
      crm_company_data JSONB,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  try {
    await db.query(`
      ALTER TABLE gloria_leads
      ADD COLUMN IF NOT EXISTS user_id TEXT;
    `);
  } catch (err) {
    console.warn("Failed to add user_id column to gloria_leads:", err instanceof Error ? err.message : String(err));
  }

  try {
    await db.query(`
      ALTER TABLE gloria_leads
      ADD COLUMN IF NOT EXISTS location TEXT;
    `);
  } catch (err) {
    console.warn("Failed to add location column to gloria_leads:", err instanceof Error ? err.message : String(err));
  }

  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS customer_kind TEXT;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS crm_company_id INTEGER;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS crm_company_data JSONB;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS customer_owner TEXT;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS birth_date TEXT;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS address_street TEXT;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS address_postal_code TEXT;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS address_city TEXT;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS address_country TEXT;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS bank_details JSONB;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS products JSONB;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS additional_phones JSONB;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS product_details JSONB;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS offers JSONB;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS affiliations JSONB;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS email_history JSONB;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS tasks JSONB;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS activities JSONB;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS crm_pipeline JSONB;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS lifecycle TEXT;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS call_source TEXT;`);
  await db.query(`ALTER TABLE gloria_leads ADD COLUMN IF NOT EXISTS notes JSONB;`);

  await db.query(`
    CREATE INDEX IF NOT EXISTS gloria_leads_status_idx
    ON gloria_leads (status);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS gloria_campaign_lists (
      user_id TEXT,
      list_id TEXT PRIMARY KEY,
      list_name TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT FALSE,
      started_at TIMESTAMPTZ,
      stopped_at TIMESTAMPTZ,
      last_run_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    ALTER TABLE gloria_campaign_lists
    ADD COLUMN IF NOT EXISTS user_id TEXT;
  `);
  await db.query(`ALTER TABLE gloria_campaign_lists ADD COLUMN IF NOT EXISTS source_list_id TEXT;`);
  await db.query(`ALTER TABLE gloria_campaign_lists ADD COLUMN IF NOT EXISTS campaign_topic TEXT;`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS gloria_calendar_events (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      payload JSONB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gloria_calendar_events_user_idx ON gloria_calendar_events (user_id);
    CREATE TABLE IF NOT EXISTS gloria_booking_holds (
      user_id TEXT NOT NULL, call_sid TEXT NOT NULL, start_at TIMESTAMPTZ NOT NULL,
      end_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (user_id, call_sid)
    );
    CREATE TABLE IF NOT EXISTS gloria_report_tickets (
      id TEXT PRIMARY KEY,
      reporter_user_id TEXT NOT NULL,
      reporter_name TEXT NOT NULL DEFAULT '',
      report_id TEXT NOT NULL,
      call_sid TEXT,
      note TEXT NOT NULL,
      report JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'offen',
      master_note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS gloria_report_tickets_status_idx ON gloria_report_tickets (status, created_at DESC);
    ALTER TABLE gloria_report_tickets ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
  `);

  schemaReady = true;
}

export type ReportTicketStatus = "offen" | "in Prüfung" | "erledigt";
export const REPORT_TICKET_STATUSES: ReportTicketStatus[] = ["offen", "in Prüfung", "erledigt"];

export type ReportTicket = {
  id: string;
  reporterUserId: string;
  reporterName: string;
  reportId: string;
  callSid?: string;
  note: string;
  report: Record<string, unknown>;
  status: ReportTicketStatus;
  masterNote: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
};

function mapTicketRow(row: Record<string, unknown>): ReportTicket {
  return {
    id: String(row.id),
    reporterUserId: String(row.reporter_user_id),
    reporterName: String(row.reporter_name || ""),
    reportId: String(row.report_id),
    callSid: row.call_sid ? String(row.call_sid) : undefined,
    note: String(row.note || ""),
    report: (row.report || {}) as Record<string, unknown>,
    status: REPORT_TICKET_STATUSES.includes(row.status as ReportTicketStatus) ? (row.status as ReportTicketStatus) : "offen",
    masterNote: String(row.master_note || ""),
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
    closedAt: row.closed_at ? new Date(String(row.closed_at)).toISOString() : undefined,
  };
}

function requireTicketDatabase() {
  if (!shouldUsePostgres()) {
    throw new Error("Der Ticketbereich benötigt eine konfigurierte PostgreSQL-Datenbank.");
  }
}

export async function createReportTicket(input: {
  reporterUserId: string;
  reporterName: string;
  reportId: string;
  callSid?: string;
  note: string;
  report: Record<string, unknown>;
}): Promise<ReportTicket> {
  requireTicketDatabase();
  await ensureSchema();
  const id = `ticket-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const result = await getPool().query(
    `INSERT INTO gloria_report_tickets (id, reporter_user_id, reporter_name, report_id, call_sid, note, report)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) RETURNING *`,
    [id, input.reporterUserId, input.reporterName, input.reportId, input.callSid || null, input.note, JSON.stringify(input.report)],
  );
  return mapTicketRow(result.rows[0]);
}

export async function listReportTickets(reporterUserId?: string): Promise<ReportTicket[]> {
  requireTicketDatabase();
  await ensureSchema();
  const result = await getPool().query(
    `SELECT * FROM gloria_report_tickets
      WHERE ($1::text IS NULL OR reporter_user_id = $1)
      ORDER BY (status = 'erledigt') ASC, created_at DESC LIMIT 500`,
    [reporterUserId ?? null],
  );
  return result.rows.map(mapTicketRow);
}

export async function updateReportTicket(
  id: string,
  patch: { status?: ReportTicketStatus; masterNote?: string },
): Promise<ReportTicket | null> {
  requireTicketDatabase();
  await ensureSchema();
  const result = await getPool().query(
    `UPDATE gloria_report_tickets
        SET status = COALESCE($2::text, status),
            master_note = COALESCE($3, master_note),
            closed_at = CASE WHEN $2::text = 'erledigt' THEN COALESCE(closed_at, now())
                             WHEN $2::text IS NOT NULL THEN NULL
                             ELSE closed_at END,
            updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id, patch.status ?? null, patch.masterNote ?? null],
  );
  return result.rows[0] ? mapTicketRow(result.rows[0]) : null;
}

export async function deleteReportTicket(id: string): Promise<boolean> {
  requireTicketDatabase();
  await ensureSchema();
  const result = await getPool().query(`DELETE FROM gloria_report_tickets WHERE id = $1`, [id]);
  return (result.rowCount ?? 0) > 0;
}

async function ensureSchema(): Promise<void> {
  if (schemaReady || !shouldUsePostgres()) return;
  if (!schemaInitialization) {
    schemaInitialization = initializeSchema().finally(() => {
      schemaInitialization = null;
    });
  }
  await schemaInitialization;
}

export async function enqueueOutboundCall(params: {
  id: string;
  userId?: string;
  payload: Record<string, unknown>;
  reportPayload: Record<string, unknown>;
  requestUrl: string;
  campaignLockToken?: string;
}): Promise<void> {
  if (!shouldUsePostgres()) {
    throw new Error("Die gemeinsame Telefon-Warteschlange benötigt eine konfigurierte PostgreSQL-Datenbank.");
  }
  await ensureSchema();
  const db = getPool();
  await db.query(
    `INSERT INTO outbound_call_queue
      (id, user_id, payload, report_payload, request_url, campaign_lock_token)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6)`,
    [
      params.id,
      params.userId || null,
      JSON.stringify(params.payload),
      JSON.stringify(params.reportPayload),
      params.requestUrl,
      params.campaignLockToken || null,
    ],
  );
}

export async function getOutboundCallQueueStatus(id: string): Promise<{
  status: OutboundCallQueueJob["status"];
  callSid?: string;
  error?: string;
  position: number;
} | null> {
  if (!shouldUsePostgres()) {
    throw new Error("Die gemeinsame Telefon-Warteschlange benötigt eine konfigurierte PostgreSQL-Datenbank.");
  }
  await ensureSchema();
  const result = await getPool().query<{
    status: OutboundCallQueueJob["status"];
    call_sid: string | null;
    error: string | null;
    position: string;
  }>(
    `SELECT q.status, q.call_sid, q.error,
            CASE WHEN q.status = 'queued' THEN (
              SELECT COUNT(*)::text FROM outbound_call_queue p
              WHERE p.status = 'queued'
                AND (p.created_at, p.id) <= (q.created_at, q.id)
            ) ELSE '0' END AS position
     FROM outbound_call_queue q
     WHERE q.id = $1`,
    [id],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    status: row.status,
    callSid: row.call_sid || undefined,
    error: row.error || undefined,
    position: Number(row.position),
  };
}

export async function claimOutboundCall(): Promise<OutboundCallQueueJob | null> {
  if (!shouldUsePostgres()) {
    throw new Error("Die gemeinsame Telefon-Warteschlange benötigt eine konfigurierte PostgreSQL-Datenbank.");
  }
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(73918422)");
    await client.query(
      `DELETE FROM outbound_call_queue
       WHERE status IN ('completed', 'failed') AND updated_at < NOW() - INTERVAL '30 days'`,
    );

    await client.query(
      `UPDATE outbound_call_queue
       SET status = 'failed',
           error = 'Der Startstatus konnte nicht sicher geklärt werden. Bitte Auftrag erneut starten.',
           updated_at = NOW()
       WHERE status = 'starting' AND updated_at < NOW() - INTERVAL '3 minutes'`,
    );
    await client.query(
      `DELETE FROM campaign_call_locks
       WHERE lock_token IN (
         SELECT campaign_lock_token FROM outbound_call_queue
         WHERE status = 'failed' AND error LIKE 'Der Startstatus konnte nicht sicher geklärt werden.%'
       )`,
    );

    const active = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM outbound_call_queue
       WHERE status IN ('starting', 'active')`,
    );
    if (Number(active.rows[0]?.count || 0) >= MAX_CONCURRENT_OUTBOUND_CALLS) {
      await client.query("COMMIT");
      return null;
    }

    const selected = await client.query<{
      id: string;
      user_id: string | null;
      payload: Record<string, unknown>;
      report_payload: Record<string, unknown>;
      request_url: string;
      campaign_lock_token: string | null;
      status: OutboundCallQueueJob["status"];
      call_sid: string | null;
      error: string | null;
      created_at: Date;
      started_at: Date | null;
    }>(
      `SELECT id, user_id, payload, report_payload, request_url, campaign_lock_token,
              status, call_sid, error, created_at, started_at
       FROM outbound_call_queue
       WHERE status = 'queued'
         AND ($1::boolean OR (
           campaign_lock_token IS NULL
           AND COALESCE(payload->>'callSource', report_payload->>'callSource',
             CASE WHEN payload->>'leadId' IS NOT NULL
                    AND COALESCE(payload->>'isTestCall', 'false') <> 'true'
                  THEN 'crm' ELSE 'manual' END) <> 'crm'
         ))
       ORDER BY
         (SELECT MAX(previous.started_at)
          FROM outbound_call_queue previous
          WHERE COALESCE(previous.user_id, '__global__') = COALESCE(outbound_call_queue.user_id, '__global__')) NULLS FIRST,
         created_at, id
       FOR UPDATE SKIP LOCKED
       LIMIT 1`,
      [isWithinCampaignHours()],
    );
    const row = selected.rows[0];
    if (!row) {
      await client.query("COMMIT");
      return null;
    }

    await client.query(
      `UPDATE outbound_call_queue
       SET status = 'starting', updated_at = NOW(), started_at = NOW()
       WHERE id = $1`,
      [row.id],
    );
    await client.query("COMMIT");
    return {
      id: row.id,
      userId: row.user_id || undefined,
      payload: row.payload,
      reportPayload: row.report_payload,
      requestUrl: row.request_url,
      campaignLockToken: row.campaign_lock_token || undefined,
      status: "starting",
      callSid: row.call_sid || undefined,
      error: row.error || undefined,
      createdAt: row.created_at.toISOString(),
      startedAt: row.started_at?.toISOString(),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function deferOutboundCall(id: string): Promise<void> {
  if (!shouldUsePostgres()) return;
  await ensureSchema();
  await getPool().query(
    `UPDATE outbound_call_queue
     SET status = 'queued', updated_at = NOW(), started_at = NULL
     WHERE id = $1 AND status = 'starting'`,
    [id],
  );
}

export async function restoreUnstartedCampaignLead(leadId: string, userId?: string): Promise<void> {
  if (!shouldUsePostgres()) return;
  await ensureSchema();
  await getPool().query(`UPDATE gloria_leads SET status = 'neu', attempts = GREATEST(0,attempts - 1), updated_at = NOW()
    WHERE id = $1 AND user_id IS NOT DISTINCT FROM $2 AND status = 'angerufen'`, [leadId, userId || null]);
}

export async function markOutboundCallActive(id: string, callSid: string): Promise<void> {
  if (!shouldUsePostgres()) return;
  await ensureSchema();
  await getPool().query(
    `UPDATE outbound_call_queue
     SET status = 'active', call_sid = $2, updated_at = NOW()
     WHERE id = $1 AND status = 'starting'`,
    [id, callSid],
  );
  await getPool().query(`UPDATE campaign_call_locks SET call_sid = $2
    WHERE lock_token = (SELECT campaign_lock_token FROM outbound_call_queue WHERE id = $1)`, [id, callSid]);
}

export async function markOutboundCallFailed(id: string, error: string): Promise<void> {
  if (!shouldUsePostgres()) return;
  await ensureSchema();
  await getPool().query(
    `UPDATE outbound_call_queue
     SET status = 'failed', error = $2, updated_at = NOW(), completed_at = NOW()
     WHERE id = $1 AND status IN ('starting', 'queued')`,
    [id, error.slice(0, 1000)],
  );
}

export async function completeOutboundCall(callSid: string, queueId?: string): Promise<void> {
  if (!shouldUsePostgres() || !callSid.trim()) return;
  await ensureSchema();
  await getPool().query(
    `WITH finished AS (UPDATE outbound_call_queue
     SET status = 'completed', updated_at = NOW(), completed_at = NOW()
     WHERE (call_sid = $1 OR id = $2) AND status IN ('starting', 'active')
     RETURNING campaign_lock_token)
     DELETE FROM campaign_call_locks WHERE call_sid = $1 OR lock_token IN (SELECT campaign_lock_token FROM finished)`,
    [callSid.trim(), queueId || callSid.trim()],
  );
}

export async function setReportResultDetailIfMissing(callSid: string, resultDetail: string): Promise<void> {
  if (!shouldUsePostgres() || !callSid.trim() || !resultDetail.trim()) return;
  await ensureSchema();
  await getPool().query(
    `UPDATE gloria_reports SET result_detail = $2, updated_at = NOW()
     WHERE call_sid = $1 AND result_detail IS NULL`,
    [callSid.trim(), resultDetail.trim()],
  );
}

export async function listOutboundCallsForUser(userId: string): Promise<{
  active: number;
  queued: Array<{ id: string; company: string; createdAt: string; position: number }>;
  activeCalls: Array<{ id: string; company: string; startedAt?: string }>;
  failed: Array<{ id: string; company: string; error: string; createdAt: string }>;
  campaignLock: { acquiredAt: string; expiresAt: string; callSid?: string; queueStatus?: string } | null;
}> {
  if (!shouldUsePostgres()) {
    throw new Error("Die gemeinsame Telefon-Warteschlange benötigt eine konfigurierte PostgreSQL-Datenbank.");
  }
  await ensureSchema();
  const db = getPool();
  const [activeResult, ownResult, waitingResult, failedResult, lockResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM outbound_call_queue WHERE status IN ('starting', 'active')`,
    ),
    db.query<{
      id: string;
      payload: Record<string, unknown>;
      status: "starting" | "active";
      started_at: Date | null;
    }>(
      `SELECT id, payload, status, started_at
       FROM outbound_call_queue
       WHERE user_id = $1 AND status IN ('starting', 'active')
       ORDER BY created_at, id`,
      [userId],
    ),
    db.query<{
      id: string;
      payload: Record<string, unknown>;
      created_at: Date;
      position: string;
    }>(
      `SELECT q.id, q.payload, q.created_at,
              (SELECT COUNT(*)::text FROM outbound_call_queue p
               WHERE p.status = 'queued'
                 AND (p.created_at, p.id) <= (q.created_at, q.id)) AS position
       FROM outbound_call_queue q
       WHERE q.user_id = $1 AND q.status = 'queued'
       ORDER BY q.created_at, q.id`,
      [userId],
    ),
    db.query<{
      id: string;
      payload: Record<string, unknown>;
      error: string | null;
      created_at: Date;
    }>(
      `SELECT id, payload, error, created_at
       FROM outbound_call_queue
       WHERE user_id = $1 AND status = 'failed'
         AND updated_at > NOW() - INTERVAL '24 hours'
       ORDER BY updated_at DESC
       LIMIT 5`,
      [userId],
    ),
    db.query<{
      acquired_at: Date;
      expires_at: Date;
      call_sid: string | null;
      queue_status: string | null;
    }>(
      `SELECT locks.acquired_at, locks.expires_at, locks.call_sid,
              (SELECT status FROM outbound_call_queue AS calls
               WHERE calls.campaign_lock_token = locks.lock_token
                  OR calls.call_sid = locks.call_sid
               ORDER BY calls.created_at DESC LIMIT 1) AS queue_status
       FROM campaign_call_locks AS locks
       WHERE locks.user_id = $1 AND locks.expires_at > NOW()`,
      [userId],
    ),
  ]);
  return {
    campaignLock: lockResult.rows[0] ? {
      acquiredAt: lockResult.rows[0].acquired_at.toISOString(),
      expiresAt: lockResult.rows[0].expires_at.toISOString(),
      callSid: lockResult.rows[0].call_sid || undefined,
      queueStatus: lockResult.rows[0].queue_status || undefined,
    } : null,
    active: Number(activeResult.rows[0]?.count || 0),
    queued: waitingResult.rows.map((row) => ({
      id: row.id,
      company: String(row.payload.company || "Kontakt"),
      createdAt: row.created_at.toISOString(),
      position: Number(row.position),
    })),
    activeCalls: ownResult.rows.map((row) => ({
      id: row.id,
      company: String(row.payload.company || "Kontakt"),
      startedAt: row.started_at?.toISOString(),
    })),
    failed: failedResult.rows.map((row) => ({
      id: row.id,
      company: String(row.payload.company || "Kontakt"),
      error: row.error || "Unbekannter Fehler beim Starten.",
      createdAt: row.created_at.toISOString(),
    })),
  };
}

export async function readCalendarEventsFromPostgres(userId: string): Promise<CalendarEvent[] | null> {
  if (!shouldUsePostgres()) return null;
  await ensureSchema();
  const result = await getPool().query<{ payload: CalendarEvent }>(
    "SELECT payload FROM gloria_calendar_events WHERE user_id = $1", [userId],
  );
  return result.rows.map((row) => row.payload);
}

export class CalendarBookingInProgressError extends Error {
  constructor() {
    super("Für diesen Zeitraum wird gerade ein Gesprächstermin gebucht. Bitte prüfen Sie den Kalender erneut.");
  }
}

export async function saveCalendarEventToPostgres(event: CalendarEvent): Promise<boolean> {
  if (!shouldUsePostgres()) return false;
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`appointment:${event.userId}`]);
    const holds = await client.query(
      `SELECT 1 FROM gloria_booking_holds WHERE user_id = $1 AND expires_at > NOW()
       AND start_at < $3::timestamptz AND end_at > $2::timestamptz LIMIT 1`,
      [event.userId, event.startAt, event.endAt],
    );
    if (holds.rows.length) throw new CalendarBookingInProgressError();
    const result = await client.query(
      `INSERT INTO gloria_calendar_events (id, user_id, payload) VALUES ($1,$2,$3::jsonb)
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload WHERE gloria_calendar_events.user_id = EXCLUDED.user_id`,
      [event.id, event.userId, JSON.stringify(event)],
    );
    if (!result.rowCount) throw new Error("Kalendereintrag konnte nicht aktualisiert werden.");
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function deleteCalendarEventFromPostgres(id: string, userId: string): Promise<boolean | null> {
  if (!shouldUsePostgres()) return null;
  await ensureSchema();
  const result = await getPool().query("DELETE FROM gloria_calendar_events WHERE id = $1 AND user_id = $2", [id, userId]);
  return Boolean(result.rowCount);
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function ensureMasterAdmin(): Promise<void> {
  if (!shouldUsePostgres()) {
    return;
  }

  await ensureSchema();
  const db = getPool();
  const username = process.env.BASIC_AUTH_USERNAME?.trim() || "mduic";
  const password = process.env.BASIC_AUTH_PASSWORD?.trim() || "ChangeMe123!";

  const existing = await db.query(
    `SELECT id, role FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1`,
    [username],
  );

  if (existing.rows[0]) {
    // Master existiert bereits — KEINE Felder ueberschreiben (sonst werden Admin-Aenderungen zurueckgesetzt).
    // Lediglich sicherstellen, dass die Rolle 'master' ist.
    if (existing.rows[0].role !== "master") {
      await db.query(`UPDATE users SET role = 'master' WHERE id = $1`, [String(existing.rows[0].id)]);
    }
    return;
  }

  await db.query(
    `INSERT INTO users (id, username, real_name, company_name, intro_company_phrase, data_source_statement, password_hash, role, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'master',NOW())`,
    [
      makeId("usr"),
      username,
      "Matthias Duic",
      "Agentur Duic Sprockhoevel",
      MASTER_INTRO_COMPANY_PHRASE,
      MASTER_DATA_SOURCE_STATEMENT,
      hashPassword(password),
    ],
  );
}

export async function findUserByUsername(username: string): Promise<AppUser | null> {
  if (!shouldUsePostgres()) {
    return null;
  }

  await ensureSchema();
  const db = getPool();
  const result = await db.query(
    `SELECT ${USER_SELECT_COLUMNS} FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1`,
    [username],
  );

  const row = result.rows[0];
  return row ? mapUserRow(row) : null;
}

export async function findUserById(userId: string): Promise<AppUser | null> {
  if (!shouldUsePostgres()) {
    return null;
  }

  await ensureSchema();
  const db = getPool();
  const result = await db.query(
    `SELECT ${USER_SELECT_COLUMNS} FROM users WHERE id = $1 LIMIT 1`,
    [userId],
  );

  const row = result.rows[0];
  return row ? mapUserRow(row) : null;
}

export async function findUserByCrmUserId(crmUserId: string): Promise<AppUser | null> {
  if (!shouldUsePostgres()) {
    return null;
  }

  await ensureSchema();
  const db = getPool();
  const result = await db.query(
    `SELECT id FROM users WHERE crm_user_id = $1 LIMIT 1`,
    [crmUserId],
  );
  const userId = result.rows[0]?.id;
  return userId ? findUserById(String(userId)) : null;
}

export async function getUserCrmConnection(userId: string): Promise<{ apiUrl: string; crmUserId: string } | null> {
  if (!shouldUsePostgres()) {
    return null;
  }

  await ensureSchema();
  const db = getPool();
  const result = await db.query(
    `SELECT crm_api_url, crm_user_id FROM users WHERE id = $1 LIMIT 1`,
    [userId],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return { apiUrl: String(row.crm_api_url || ""), crmUserId: String(row.crm_user_id || "") };
}

export async function updateUserCrmConnection(
  userId: string,
  connection: { apiUrl: string; crmUserId: string },
): Promise<void> {
  await ensureSchema();
  const db = getPool();
  await db.query(
    `UPDATE users SET crm_api_url = $2, crm_user_id = $3 WHERE id = $1`,
    [userId, connection.apiUrl, connection.crmUserId],
  );
}

export function verifyUserPassword(rawPassword: string, passwordHash: string): boolean {
  return verifyPassword(rawPassword, passwordHash);
}

export async function listUsers(): Promise<AppUser[]> {
  if (!shouldUsePostgres()) {
    return [];
  }

  await ensureSchema();
  const db = getPool();
  const result = await db.query(
    `SELECT ${USER_SELECT_COLUMNS} FROM users ORDER BY created_at DESC`,
  );

  return result.rows.map((row) => mapUserRow(row));
}

export async function createUser(input: {
  username: string;
  realName: string;
  companyName: string;
  password: string;
  role?: UserRole;
  address?: string;
  email?: string;
  realPhone?: string;
  gesellschaft?: string;
  introCompanyPhrase?: string;
  dataSourceStatement?: string;
  selectedVoiceId?: string;
  allowedPlaybookTopics?: string[];
  canCallPrivateCustomers?: boolean;
}): Promise<AppUser> {
  await ensureSchema();
  const db = getPool();
  const id = makeId("usr");
  const role = input.role === "master" ? "master" : "user";

  await db.query(
    `
    INSERT INTO users (id, username, real_name, company_name, address, email, real_phone, gesellschaft, intro_company_phrase, data_source_statement, selected_voice_id, allowed_playbook_topics, can_call_private_customers, password_hash, role, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,NOW())
    `,
    [
      id,
      input.username,
      input.realName,
      input.companyName,
      input.address || "",
      input.email || "",
      input.realPhone || "",
      input.gesellschaft || "",
      input.introCompanyPhrase?.trim() || "",
      input.dataSourceStatement?.trim() || "",
      input.selectedVoiceId || "",
      JSON.stringify((input.allowedPlaybookTopics || []).map((t) => t.trim()).filter(Boolean)),
      input.canCallPrivateCustomers === true,
      hashPassword(input.password),
      role,
    ],
  );

  const created = await findUserByUsername(input.username);

  if (!created) {
    throw new Error("Benutzer konnte nicht erstellt werden.");
  }

  if (created.role === "user") {
    await bootstrapUserScriptsFromDefaults(created.id, defaultScripts);
  }

  return created;
}

export async function updateUser(
  userId: string,
  input: {
    username?: string;
    realName?: string;
    companyName?: string;
    address?: string;
    email?: string;
    realPhone?: string;
    gesellschaft?: string;
    introCompanyPhrase?: string;
    dataSourceStatement?: string;
    selectedVoiceId?: string;
    allowedPlaybookTopics?: string[];
    canCallPrivateCustomers?: boolean;
    crmSavedViews?: CrmSavedView[];
    crmUiPreferences?: CrmUiPreferences;
    password?: string;
    role?: UserRole;
  },
): Promise<void> {
  await ensureSchema();
  const db = getPool();

  if (input.username !== undefined && input.username.trim()) {
    await db.query(`UPDATE users SET username = $2 WHERE id = $1`, [userId, input.username.trim()]);
  }
  if (input.realName !== undefined) {
    await db.query(`UPDATE users SET real_name = $2 WHERE id = $1`, [userId, input.realName]);
  }
  if (input.companyName !== undefined) {
    await db.query(`UPDATE users SET company_name = $2 WHERE id = $1`, [userId, input.companyName]);
  }
  if (input.address !== undefined) {
    await db.query(`UPDATE users SET address = $2 WHERE id = $1`, [userId, input.address]);
  }
  if (input.email !== undefined) {
    await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [userId, input.email]);
  }
  if (input.realPhone !== undefined) {
    await db.query(`UPDATE users SET real_phone = $2 WHERE id = $1`, [userId, input.realPhone]);
  }
  if (input.gesellschaft !== undefined) {
    await db.query(`UPDATE users SET gesellschaft = $2 WHERE id = $1`, [userId, input.gesellschaft]);
  }
  if (input.introCompanyPhrase !== undefined) {
    await db.query(`UPDATE users SET intro_company_phrase = $2 WHERE id = $1`, [userId, input.introCompanyPhrase.trim()]);
  }
  if (input.dataSourceStatement !== undefined) {
    await db.query(`UPDATE users SET data_source_statement = $2 WHERE id = $1`, [userId, input.dataSourceStatement.trim()]);
  }
  if (input.selectedVoiceId !== undefined) {
    await db.query(`UPDATE users SET selected_voice_id = $2 WHERE id = $1`, [userId, input.selectedVoiceId]);
  }
  if (input.allowedPlaybookTopics !== undefined) {
    await db.query(`UPDATE users SET allowed_playbook_topics = $2::jsonb WHERE id = $1`, [
      userId,
      JSON.stringify(input.allowedPlaybookTopics.map((t) => t.trim()).filter(Boolean)),
    ]);
  }
  if (input.canCallPrivateCustomers !== undefined) {
    await db.query(`UPDATE users SET can_call_private_customers = $2 WHERE id = $1`, [
      userId,
      input.canCallPrivateCustomers,
    ]);
  }
  if (input.crmSavedViews !== undefined) {
    await db.query(`UPDATE users SET crm_saved_views = $2::jsonb WHERE id = $1`, [
      userId,
      JSON.stringify(input.crmSavedViews.slice(0, 20)),
    ]);
  }
  if (input.crmUiPreferences !== undefined) {
    await db.query(`UPDATE users SET crm_ui_preferences = $2::jsonb WHERE id = $1`, [
      userId,
      JSON.stringify(input.crmUiPreferences || {}),
    ]);
  }
  if (input.password) {
    await db.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [userId, hashPassword(input.password)]);
  }
  if (input.role) {
    await db.query(`UPDATE users SET role = $2 WHERE id = $1`, [userId, input.role]);
  }
}

export async function updateUserCrmSavedViews(userId: string, views: CrmSavedView[]): Promise<void> {
  await ensureSchema();
  const db = getPool();
  await db.query(
    `UPDATE users SET crm_saved_views = $2::jsonb WHERE id = $1`,
    [userId, JSON.stringify(views.slice(0, 20))],
  );
}

export async function deleteUser(userId: string): Promise<void> {
  await ensureSchema();
  const db = getPool();
  await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
}

export async function listPhoneNumbersByUser(userId: string): Promise<UserPhoneNumber[]> {
  await ensureSchema();
  const db = getPool();
  const result = await db.query(
    `
    SELECT id, user_id, phone_number, label, active
    FROM phone_numbers
    WHERE user_id = $1
    ORDER BY created_at DESC
    `,
    [userId],
  );

  return result.rows.map((row) => ({
    id: String(row.id),
    userId: String(row.user_id),
    phoneNumber: String(row.phone_number),
    label: String(row.label),
    active: Boolean(row.active),
  }));
}

export async function listAllPhoneNumbers(): Promise<UserPhoneNumber[]> {
  await ensureSchema();
  const db = getPool();
  const result = await db.query(
    `SELECT id, user_id, phone_number, label, active FROM phone_numbers ORDER BY created_at DESC`,
  );

  return result.rows.map((row) => ({
    id: String(row.id),
    userId: String(row.user_id),
    phoneNumber: String(row.phone_number),
    label: String(row.label),
    active: Boolean(row.active),
  }));
}

export async function createPhoneNumber(input: {
  userId: string;
  phoneNumber: string;
  label: string;
  active?: boolean;
}): Promise<UserPhoneNumber> {
  await ensureSchema();
  const db = getPool();
  const id = makeId("pn");

  await db.query(
    `
    INSERT INTO phone_numbers (id, user_id, phone_number, label, active, created_at)
    VALUES ($1,$2,$3,$4,$5,NOW())
    `,
    [id, input.userId, input.phoneNumber, input.label, input.active !== false],
  );

  return {
    id,
    userId: input.userId,
    phoneNumber: input.phoneNumber,
    label: input.label,
    active: input.active !== false,
  };
}

export async function updatePhoneNumber(
  id: string,
  payload: { label?: string; active?: boolean; phoneNumber?: string },
): Promise<void> {
  await ensureSchema();
  const db = getPool();

  if (payload.label !== undefined) {
    await db.query(`UPDATE phone_numbers SET label = $2 WHERE id = $1`, [id, payload.label]);
  }
  if (payload.active !== undefined) {
    await db.query(`UPDATE phone_numbers SET active = $2 WHERE id = $1`, [id, payload.active]);
  }
  if (payload.phoneNumber !== undefined) {
    await db.query(`UPDATE phone_numbers SET phone_number = $2 WHERE id = $1`, [id, payload.phoneNumber]);
  }
}

export async function deletePhoneNumber(id: string): Promise<void> {
  await ensureSchema();
  const db = getPool();
  await db.query(`DELETE FROM phone_numbers WHERE id = $1`, [id]);
}

export async function findPhoneNumberById(id: string): Promise<UserPhoneNumber | null> {
  await ensureSchema();
  const db = getPool();
  const result = await db.query(
    `
    SELECT id, user_id, phone_number, label, active
    FROM phone_numbers
    WHERE id = $1
    LIMIT 1
    `,
    [id],
  );

  const row = result.rows[0];
  if (!row) {
    return null;
  }

  return {
    id: String(row.id),
    userId: String(row.user_id),
    phoneNumber: String(row.phone_number),
    label: String(row.label),
    active: Boolean(row.active),
  };
}

export async function readScriptsFromPostgres(): Promise<ScriptConfig[] | null> {
  if (!shouldUsePostgres()) {
    return null;
  }

  try {
    await ensureSchema();
    const db = getPool();
    const result = await db.query(`
      SELECT topic, data
      FROM gloria_playbooks
      ORDER BY topic ASC;
    `);

    if (!result.rows.length) {
      return [];
    }

    return result.rows.map((row) => {
      const raw = (row.data || {}) as Partial<ScriptConfig>;
      const data = synthesizeNewFieldsFromLegacy(raw);

      return {
        ...data,
        id: String(data.id || `playbook-${String(row.topic)}`),
        topic: normalizeTopic(String(row.topic)),
        opener: String(data.opener || ""),
        discovery: String(data.discovery || ""),
        objectionHandling: String(data.objectionHandling || ""),
        close: String(data.close || ""),
      } as ScriptConfig;
    });
  } catch (error) {
    console.error("Postgres script read failed, fallback to file storage", error);
    return null;
  }
}

export async function writeScriptsToPostgres(scripts: ScriptConfig[]): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  try {
    await ensureSchema();
    const db = getPool();
    const client = await db.connect();

    try {
      await client.query("BEGIN");

      for (const script of scripts) {
        await client.query(
          `
          INSERT INTO gloria_playbooks (topic, data, updated_at)
          VALUES ($1, $2::jsonb, NOW())
          ON CONFLICT (topic)
          DO UPDATE SET
            data = EXCLUDED.data,
            updated_at = NOW();
          `,
          [script.topic, JSON.stringify(script)],
        );
      }

      await client.query(
        `DELETE FROM gloria_playbooks WHERE topic <> ALL($1::text[])`,
        [scripts.map((script) => script.topic)],
      );

      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Postgres script write failed, fallback to file storage", error);
    return false;
  }
}

const REPORT_SELECT_COLUMNS = `
        id,
        user_id,
        phone_number_id,
        call_source,
        call_origin,
        call_sid,
        lead_id,
        company,
        contact_name,
        direct_dial,
        called_phone,
        topic,
        summary,
        outcome,
        conversation_date,
        appointment_at,
        appointment_mode,
        next_call_at,
        attempts,
        recording_consent,
        recording_url,
        emailed_to,
        result_detail`;

type DateValue = string | Date | null | undefined;

function mapReportRow(row: Record<string, unknown>): CallReport {
  return {
    id: String(row.id),
    userId: row.user_id ? String(row.user_id) : undefined,
    phoneNumberId: row.phone_number_id ? String(row.phone_number_id) : undefined,
    callSource: row.call_source === "manual" || row.call_source === "crm" ? row.call_source : undefined,
    callOrigin: row.call_origin === "campaign" || row.call_origin === "other" ? row.call_origin : undefined,
    callSid: row.call_sid ? String(row.call_sid) : undefined,
    leadId: row.lead_id ? String(row.lead_id) : undefined,
    company: String(row.company),
    contactName: row.contact_name ? String(row.contact_name) : undefined,
    directDial: row.direct_dial ? String(row.direct_dial) : undefined,
    calledPhone: row.called_phone ? String(row.called_phone) : undefined,
    topic: normalizeTopic(String(row.topic)),
    summary: String(row.summary || ""),
    outcome: normalizeOutcome(String(row.outcome)),
    resultDetail: row.result_detail ? String(row.result_detail) : undefined,
    conversationDate: toIso(row.conversation_date as DateValue) || new Date().toISOString(),
    appointmentAt: toIso(row.appointment_at as DateValue),
    appointmentMode: row.appointment_mode ? String(row.appointment_mode) : undefined,
    nextCallAt: toIso(row.next_call_at as DateValue),
    attempts: Number(row.attempts || 1),
    recordingConsent: Boolean(row.recording_consent),
    recordingUrl: row.recording_url ? String(row.recording_url) : undefined,
    emailedTo: String(row.emailed_to || process.env.REPORT_TO_EMAIL || ""),
  };
}

function mapRecordingRow(row: Record<string, unknown>): RecordingEntry {
  return {
    id: String(row.id),
    callSid: String(row.call_sid),
    company: String(row.company),
    contactName: row.contact_name ? String(row.contact_name) : undefined,
    topic: normalizeTopic(String(row.topic)),
    recordingUrl: String(row.recording_url),
    createdAt: toIso(row.created_at as DateValue) || new Date().toISOString(),
  };
}

/** Reads only the report (and recordings) of one call, so storing a call result does not load every report. */
export async function readReportByCallSidFromPostgres(callSid: string): Promise<ReportDatabase | null> {
  if (!shouldUsePostgres()) return null;
  try {
    await ensureSchema();
    const db = getPool();
    const [reportsResult, recordingsResult] = await Promise.all([
      db.query(`SELECT ${REPORT_SELECT_COLUMNS} FROM gloria_reports WHERE call_sid = $1 ORDER BY conversation_date DESC LIMIT 1;`, [callSid]),
      db.query(`SELECT id, call_sid, company, contact_name, topic, recording_url, created_at FROM gloria_recordings WHERE call_sid = $1;`, [callSid]),
    ]);
    return { reports: reportsResult.rows.map(mapReportRow), recordings: recordingsResult.rows.map(mapRecordingRow) };
  } catch (error) {
    console.error("Postgres report lookup failed, fallback to full report read", error);
    return null;
  }
}

export async function readReportDatabaseFromPostgres(userId?: string): Promise<ReportDatabase | null> {
  if (!shouldUsePostgres()) {
    return null;
  }

  try {
    await ensureSchema();

    const db = getPool();
    const reportsResult = await db.query(`
      SELECT${REPORT_SELECT_COLUMNS}
      FROM gloria_reports
      ${userId ? "WHERE user_id = $1" : ""}
      ORDER BY conversation_date DESC;
    `, userId ? [userId] : []);

    const recordingsResult = await db.query(
      `
      SELECT r.id, r.call_sid, r.company, r.contact_name, r.topic, r.recording_url, r.created_at
      FROM gloria_recordings r
      ${
        userId
          ? "WHERE EXISTS (SELECT 1 FROM gloria_reports gr WHERE gr.call_sid = r.call_sid AND gr.user_id = $1)"
          : ""
      }
      ORDER BY r.created_at DESC;
      `,
      userId ? [userId] : [],
    );

    const reports: CallReport[] = reportsResult.rows.map(mapReportRow);
    const recordings: RecordingEntry[] = recordingsResult.rows.map(mapRecordingRow);

    return { reports, recordings };
  } catch (error) {
    console.error("Postgres read failed, fallback to file storage", error);
    return null;
  }
}

export async function writeReportDatabaseToPostgres(data: ReportDatabase): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  try {
    await ensureSchema();
    const db = getPool();
    const client = await db.connect();

    try {
      await client.query("BEGIN");

      for (const report of data.reports) {
        await client.query(
          `
          INSERT INTO gloria_reports (
            id,
            user_id,
            phone_number_id,
            call_sid,
            lead_id,
            company,
            contact_name,
            direct_dial,
            called_phone,
            topic,
            summary,
            outcome,
            conversation_date,
            appointment_at,
            appointment_mode,
            next_call_at,
            attempts,
            recording_consent,
            recording_url,
            emailed_to,
            call_source,
            result_detail,
            call_origin,
            updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, NOW()
          )
          ON CONFLICT (call_sid) WHERE call_sid IS NOT NULL
          DO UPDATE SET
            user_id = EXCLUDED.user_id,
            phone_number_id = EXCLUDED.phone_number_id,
            call_sid = EXCLUDED.call_sid,
            lead_id = EXCLUDED.lead_id,
            company = EXCLUDED.company,
            contact_name = EXCLUDED.contact_name,
            direct_dial = EXCLUDED.direct_dial,
            called_phone = EXCLUDED.called_phone,
            topic = EXCLUDED.topic,
            summary = CASE WHEN gloria_reports.summary LIKE '%Dokumentation:%' AND EXCLUDED.summary NOT LIKE '%Dokumentation:%'
              THEN gloria_reports.summary ELSE EXCLUDED.summary END,
            outcome = CASE WHEN COALESCE(EXCLUDED.appointment_at, gloria_reports.appointment_at) IS NOT NULL THEN 'Termin' ELSE EXCLUDED.outcome END,
            conversation_date = EXCLUDED.conversation_date,
            appointment_at = COALESCE(EXCLUDED.appointment_at, gloria_reports.appointment_at),
            appointment_mode = EXCLUDED.appointment_mode,
            next_call_at = EXCLUDED.next_call_at,
            attempts = EXCLUDED.attempts,
            recording_consent = false,
            recording_url = gloria_reports.recording_url,
            emailed_to = EXCLUDED.emailed_to,
            call_source = EXCLUDED.call_source,
            result_detail = COALESCE(EXCLUDED.result_detail, gloria_reports.result_detail),
            call_origin = COALESCE(EXCLUDED.call_origin, gloria_reports.call_origin),
            updated_at = NOW();
          `,
          [
            report.id,
            report.userId || null,
            report.phoneNumberId || null,
            report.callSid || null,
            report.leadId || null,
            report.company,
            report.contactName || null,
            report.directDial || null,
            report.calledPhone || null,
            report.topic,
            report.summary,
            report.outcome,
            report.conversationDate,
            report.appointmentAt || null,
            report.appointmentMode || null,
            report.nextCallAt || null,
            report.attempts,
            report.recordingConsent,
            report.recordingUrl || null,
            report.emailedTo,
            report.callSource || null,
            report.resultDetail || null,
            report.callOrigin || null,
          ],
        );
      }

      for (const recording of data.recordings) {
        await client.query(
          `
          INSERT INTO gloria_recordings (
            id,
            call_sid,
            company,
            contact_name,
            topic,
            recording_url,
            created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (id)
          DO UPDATE SET
            call_sid = EXCLUDED.call_sid,
            company = EXCLUDED.company,
            contact_name = EXCLUDED.contact_name,
            topic = EXCLUDED.topic,
            recording_url = EXCLUDED.recording_url,
            created_at = EXCLUDED.created_at;
          `,
          [
            recording.id,
            recording.callSid,
            recording.company,
            recording.contactName || null,
            recording.topic,
            recording.recordingUrl,
            recording.createdAt,
          ],
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    return true;
  } catch (error) {
    console.error("Postgres write failed, fallback to file storage", error);
    return false;
  }
}

export async function deleteReportFromPostgres(reportId: string): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  try {
    await ensureSchema();
    const db = getPool();

    const result = await db.query(
      `SELECT call_sid FROM gloria_reports WHERE id = $1`,
      [reportId],
    );
    const callSid = result.rows[0]?.call_sid as string | undefined;

    await db.query(`DELETE FROM gloria_reports WHERE id = $1`, [reportId]);

    if (callSid) {
      await db.query(`DELETE FROM gloria_recordings WHERE call_sid = $1`, [callSid]);
    }

    return true;
  } catch (error) {
    console.error("Postgres delete report failed", error);
    return false;
  }
}

export async function deleteAllReportsFromPostgres(
  options: { userId?: string } = {},
): Promise<{ ok: boolean; deletedReports: number; deletedRecordings: number }> {
  if (!shouldUsePostgres()) {
    return { ok: false, deletedReports: 0, deletedRecordings: 0 };
  }

  try {
    await ensureSchema();
    const db = getPool();

    const callSidsResult = await db.query<{ call_sid: string | null }>(
      options.userId
        ? `SELECT call_sid FROM gloria_reports WHERE user_id = $1 AND call_sid IS NOT NULL`
        : `SELECT call_sid FROM gloria_reports WHERE call_sid IS NOT NULL`,
      options.userId ? [options.userId] : [],
    );
    const callSids = callSidsResult.rows
      .map((row) => row.call_sid)
      .filter((sid): sid is string => Boolean(sid));

    const reportsResult = await db.query(
      options.userId
        ? `DELETE FROM gloria_reports WHERE user_id = $1`
        : `DELETE FROM gloria_reports`,
      options.userId ? [options.userId] : [],
    );

    let deletedRecordings = 0;
    if (callSids.length > 0) {
      const recordingsResult = await db.query(
        `DELETE FROM gloria_recordings WHERE call_sid = ANY($1::text[])`,
        [callSids],
      );
      deletedRecordings = recordingsResult.rowCount || 0;
    }

    return {
      ok: true,
      deletedReports: reportsResult.rowCount || 0,
      deletedRecordings,
    };
  } catch (error) {
    console.error("Postgres bulk delete reports failed", error);
    return { ok: false, deletedReports: 0, deletedRecordings: 0 };
  }
}

export async function deleteReportsOlderThanInPostgres(
  days: number,
): Promise<{ ok: boolean; deletedReports: number; deletedRecordings: number }> {
  if (!shouldUsePostgres()) {
    return { ok: false, deletedReports: 0, deletedRecordings: 0 };
  }

  const safeDays = Math.max(1, Math.floor(days));

  try {
    await ensureSchema();
    const db = getPool();

    const callSidsResult = await db.query<{ call_sid: string | null }>(
      `SELECT call_sid FROM gloria_reports
         WHERE conversation_date < NOW() - ($1::int * INTERVAL '1 day')
           AND call_sid IS NOT NULL`,
      [safeDays],
    );
    const callSids = callSidsResult.rows
      .map((row) => row.call_sid)
      .filter((sid): sid is string => Boolean(sid));

    const reportsResult = await db.query(
      `DELETE FROM gloria_reports
         WHERE conversation_date < NOW() - ($1::int * INTERVAL '1 day')`,
      [safeDays],
    );

    let deletedRecordings = 0;
    if (callSids.length > 0) {
      const recordingsResult = await db.query(
        `DELETE FROM gloria_recordings WHERE call_sid = ANY($1::text[])`,
        [callSids],
      );
      deletedRecordings = recordingsResult.rowCount || 0;
    }

    return {
      ok: true,
      deletedReports: reportsResult.rowCount || 0,
      deletedRecordings,
    };
  } catch (error) {
    console.error("Postgres retention delete failed", error);
    return { ok: false, deletedReports: 0, deletedRecordings: 0 };
  }
}

export async function clearReportRecordingInPostgres(reportId: string): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  try {
    await ensureSchema();
    const db = getPool();

    // Get callSid before clearing, so we can delete from recordings table too
    const result = await db.query(
      `SELECT call_sid FROM gloria_reports WHERE id = $1`,
      [reportId],
    );
    const callSid = result.rows[0]?.call_sid as string | undefined;

    await db.query(
      `UPDATE gloria_reports SET recording_url = NULL, updated_at = NOW() WHERE id = $1`,
      [reportId],
    );

    if (callSid) {
      await db.query(`DELETE FROM gloria_recordings WHERE call_sid = $1`, [callSid]);
    }

    return true;
  } catch (error) {
    console.error("Postgres clear recording failed", error);
    return false;
  }
}

export async function readConversationEventsFromPostgres(userId?: string): Promise<ConversationEvent[] | null> {
  if (!shouldUsePostgres()) {
    return null;
  }

  try {
    await ensureSchema();
    const db = getPool();
    const result = await db.query(`
      SELECT id, call_sid, topic, company, step, event_type, contact_role, turn, text_value, created_at
      FROM gloria_conversation_events
      ${userId ? "WHERE user_id = $1" : ""}
      ORDER BY created_at DESC
      LIMIT 5000;
    `, userId ? [userId] : []);

    return result.rows.map((row) => ({
      id: String(row.id),
      callSid: row.call_sid ? String(row.call_sid) : undefined,
      topic: normalizeTopic(String(row.topic)),
      company: String(row.company),
      step: String(row.step),
      eventType: String(row.event_type),
      contactRole:
        row.contact_role === "gatekeeper" || row.contact_role === "decision-maker"
          ? row.contact_role
          : undefined,
      turn: typeof row.turn === "number" ? row.turn : undefined,
      text: row.text_value ? String(row.text_value) : undefined,
      createdAt: toIso(row.created_at as DateValue) || new Date().toISOString(),
    }));
  } catch (error) {
    console.error("Postgres event read failed, fallback to file storage", error);
    return null;
  }
}

export async function appendConversationEventToPostgres(
  event: ConversationEvent,
  userId?: string,
): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  try {
    await ensureSchema();
    const db = getPool();
    await db.query(
      `
      INSERT INTO gloria_conversation_events (
        id,
        user_id,
        call_sid,
        topic,
        company,
        step,
        event_type,
        contact_role,
        turn,
        text_value,
        created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (id) DO NOTHING;
      `,
      [
        event.id,
        userId || null,
        event.callSid || null,
        event.topic,
        event.company,
        event.step,
        event.eventType,
        event.contactRole || null,
        event.turn ?? null,
        event.text || null,
        event.createdAt,
      ],
    );

    return true;
  } catch (error) {
    console.error("Postgres event write failed, fallback to file storage", error);
    return false;
  }
}

export async function writeScriptToPostgres(script: ScriptConfig): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  try {
    await ensureSchema();
    const db = getPool();
    await db.query(
      `
      INSERT INTO gloria_playbooks (topic, data, updated_at)
      VALUES ($1, $2::jsonb, NOW())
      ON CONFLICT (topic)
      DO UPDATE SET
        data = EXCLUDED.data,
        updated_at = NOW();
      `,
      [script.topic, JSON.stringify(script)],
    );
    return true;
  } catch (error) {
    console.error("Postgres single script write failed", error);
    return false;
  }
}

export async function readLeadsFromPostgres(userId?: string): Promise<Lead[] | null> {
  if (!shouldUsePostgres()) {
    return null;
  }

  try {
    await ensureSchema();
    const db = getPool();
    const result = await db.query(`
      SELECT
        id,
        user_id,
        list_id,
        list_name,
        customer_kind,
        customer_owner,
        company,
        contact_name,
        phone,
        direct_dial,
        additional_phones,
        email,
        birth_date,
        location,
        address_street,
        address_postal_code,
        address_city,
        address_country,
        bank_details,
        products,
        product_details,
        offers,
        affiliations,
        email_history,
        tasks,
        activities,
        crm_pipeline,
        topic,
        note,
        next_call_at,
        status,
        attempts,
        lifecycle,
        notes,
        call_source,
        crm_company_id,
        crm_company_data
      FROM gloria_leads
      ${userId ? "WHERE user_id = $1" : ""}
      ORDER BY updated_at DESC;
    `, userId ? [userId] : []);

    return result.rows.map((row) => ({
      id: String(row.id),
      userId: row.user_id ? String(row.user_id) : undefined,
      listId: row.list_id ? String(row.list_id) : undefined,
      listName: row.list_name ? String(row.list_name) : undefined,
      customerKind: row.customer_kind === "privat" || row.customer_kind === "firma" ? row.customer_kind : undefined,
      customerOwner: row.customer_owner === "BarmeniaGothaer" || row.customer_owner === "Agentur-Duic" ? row.customer_owner : undefined,
      lifecycle: row.lifecycle === "customer" || row.lifecycle === "prospect" ? row.lifecycle : undefined,
      callSource: row.call_source === "manual" || row.call_source === "crm" ? row.call_source : undefined,
      crmCompanyId: row.crm_company_id == null ? undefined : Number(row.crm_company_id),
      crmCompanyData: row.crm_company_data
        ? (typeof row.crm_company_data === "string" ? JSON.parse(row.crm_company_data) : row.crm_company_data)
        : undefined,
      company: String(row.company),
      contactName: String(row.contact_name || "Empfang"),
      phone: String(row.phone || ""),
      directDial: row.direct_dial ? String(row.direct_dial) : undefined,
      additionalPhones: parseJsonTextArray(row.additional_phones),
      email: row.email ? String(row.email) : undefined,
      birthDate: row.birth_date ? String(row.birth_date) : undefined,
      location: row.location ? String(row.location) : undefined,
      addressStreet: row.address_street ? String(row.address_street) : undefined,
      addressPostalCode: row.address_postal_code ? String(row.address_postal_code) : undefined,
      addressCity: row.address_city ? String(row.address_city) : undefined,
      addressCountry: row.address_country ? String(row.address_country) : undefined,
      bankDetails: row.bank_details ? (typeof row.bank_details === "string" ? JSON.parse(row.bank_details) : row.bank_details) : undefined,
      products: parseJsonTextArray(row.products),
      productDetails: Array.isArray(row.product_details) ? row.product_details : (typeof row.product_details === "string" ? JSON.parse(row.product_details || "[]") : []),
      offers: Array.isArray(row.offers) ? row.offers : (typeof row.offers === "string" ? JSON.parse(row.offers || "[]") : []),
      affiliations: row.affiliations ? (Array.isArray(row.affiliations) ? row.affiliations : JSON.parse(String(row.affiliations || "[]"))) : undefined,
      emailHistory: parseLeadEmailHistory(row.email_history),
      tasks: parseLeadTasks(row.tasks),
      activities: parseLeadActivities(row.activities),
      crmPipeline: parseLeadPipeline(row.crm_pipeline),
      topic: normalizeTopic(String(row.topic)),
      note: row.note ? String(row.note) : undefined,
      notes: parseLeadNotes(row.notes),
      nextCallAt: toIso(row.next_call_at as DateValue),
      status:
        row.status === "neu" ||
        row.status === "angerufen" ||
        row.status === "termin" ||
        row.status === "absage" ||
        row.status === "wiedervorlage"
          ? row.status
          : "neu",
      attempts: Number(row.attempts || 0),
    }));
  } catch (error) {
    console.error("Postgres lead read failed, fallback to file storage", error);
    return null;
  }
}

export async function writeLeadsToPostgres(leads: Lead[], userId?: string, replace = true): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  try {
    await ensureSchema();
    const db = getPool();
    const client = await db.connect();

    try {
      await client.query("BEGIN");
      const leadsLockKey = `gloria_leads:${userId || "__all__"}`;
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1));", [leadsLockKey]);

      if (replace && userId) {
        await client.query("DELETE FROM gloria_leads WHERE user_id = $1", [userId]);
      } else if (replace) {
        await client.query("DELETE FROM gloria_leads");
      }

      for (let offset = 0; offset < leads.length; offset += 100) {
        const rows = leads.slice(offset, offset + 100).map((lead) => [
          lead.id,
          lead.userId || userId || null,
          lead.listId || null,
          lead.listName || null,
          lead.customerKind || null,
          lead.customerOwner || null,
          lead.company,
          lead.contactName,
          lead.phone,
          lead.directDial || null,
          JSON.stringify((lead.additionalPhones || []).map((entry) => entry.trim()).filter(Boolean)),
          lead.email || null,
          lead.birthDate || null,
          lead.location || null,
          lead.addressStreet || null,
          lead.addressPostalCode || null,
          lead.addressCity || null,
          lead.addressCountry || null,
          JSON.stringify(lead.bankDetails || null),
          JSON.stringify((lead.products || []).map((entry) => entry.trim()).filter(Boolean)),
          JSON.stringify(lead.productDetails || null),
          JSON.stringify(lead.offers || null),
          JSON.stringify(lead.affiliations || null),
          JSON.stringify(lead.emailHistory || []),
          JSON.stringify(lead.tasks || []),
          JSON.stringify(lead.activities || []),
          JSON.stringify(lead.crmPipeline || null),
          lead.topic,
          lead.note || null,
          lead.nextCallAt || null,
          lead.status,
          lead.attempts,
          lead.lifecycle || null,
          JSON.stringify(lead.notes || []),
          lead.callSource || null,
          lead.crmCompanyId || null,
          JSON.stringify(lead.crmCompanyData || null),
        ]);
        const placeholders = rows.map((row, rowIndex) =>
          `(${row.map((_, columnIndex) => `$${rowIndex * row.length + columnIndex + 1}`).join(",")},NOW())`,
        ).join(",");
        await client.query(
          `
          INSERT INTO gloria_leads (
            id,
            user_id,
            list_id,
            list_name,
            customer_kind,
            customer_owner,
            company,
            contact_name,
            phone,
            direct_dial,
            additional_phones,
            email,
            birth_date,
            location,
            address_street,
            address_postal_code,
            address_city,
            address_country,
            bank_details,
            products,
            product_details,
            offers,
            affiliations,
            email_history,
            tasks,
            activities,
            crm_pipeline,
            topic,
            note,
            next_call_at,
            status,
            attempts,
            lifecycle,
            notes,
            call_source,
            crm_company_id,
            crm_company_data,
            updated_at
          ) VALUES ${placeholders}
          ON CONFLICT (id)
          DO UPDATE SET
            user_id = EXCLUDED.user_id,
            list_id = EXCLUDED.list_id,
            list_name = EXCLUDED.list_name,
            customer_kind = EXCLUDED.customer_kind,
            customer_owner = EXCLUDED.customer_owner,
            company = EXCLUDED.company,
            contact_name = EXCLUDED.contact_name,
            phone = EXCLUDED.phone,
            direct_dial = EXCLUDED.direct_dial,
            additional_phones = EXCLUDED.additional_phones,
            email = EXCLUDED.email,
            birth_date = EXCLUDED.birth_date,
            location = EXCLUDED.location,
            address_street = EXCLUDED.address_street,
            address_postal_code = EXCLUDED.address_postal_code,
            address_city = EXCLUDED.address_city,
            address_country = EXCLUDED.address_country,
            bank_details = EXCLUDED.bank_details,
            products = EXCLUDED.products,
            product_details = EXCLUDED.product_details,
            offers = EXCLUDED.offers,
            affiliations = EXCLUDED.affiliations,
            email_history = EXCLUDED.email_history,
            tasks = EXCLUDED.tasks,
            activities = EXCLUDED.activities,
            crm_pipeline = EXCLUDED.crm_pipeline,
            topic = EXCLUDED.topic,
            note = EXCLUDED.note,
            next_call_at = EXCLUDED.next_call_at,
            status = EXCLUDED.status,
            attempts = EXCLUDED.attempts,
            lifecycle = EXCLUDED.lifecycle,
            notes = EXCLUDED.notes,
            call_source = EXCLUDED.call_source,
            crm_company_id = EXCLUDED.crm_company_id,
            crm_company_data = EXCLUDED.crm_company_data,
            updated_at = NOW();
          `,
          rows.flat(),
        );
      }

      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    lastPostgresFailureReason = error instanceof Error ? error.message : String(error);
    console.error("Postgres lead write failed, fallback to file storage", error);
    return false;
  }
}

export async function readCampaignListsStateFromPostgres(userId?: string): Promise<CampaignListStateRow[] | null> {
  if (!shouldUsePostgres()) {
    return null;
  }

  try {
    await ensureSchema();
    const db = getPool();
    const result = await db.query(`
      SELECT user_id, list_id, list_name, active, source_list_id, campaign_topic, started_at, stopped_at, last_run_at
      FROM gloria_campaign_lists
      ${userId ? "WHERE user_id = $1" : ""}
      ORDER BY updated_at DESC;
    `, userId ? [userId] : []);

    return result.rows.map((row) => ({
      userId: row.user_id ? String(row.user_id) : undefined,
      listId: String(row.list_id),
      listName: String(row.list_name),
      active: Boolean(row.active),
      sourceListId: row.source_list_id ? String(row.source_list_id) : undefined,
      campaignTopic: row.campaign_topic ? String(row.campaign_topic) : undefined,
      startedAt: toIso(row.started_at),
      stoppedAt: toIso(row.stopped_at),
      lastRunAt: toIso(row.last_run_at),
    }));
  } catch (error) {
    console.error("Postgres campaign list read failed, fallback to file storage", error);
    return null;
  }
}

export async function writeCampaignListsStateToPostgres(
  lists: CampaignListStateRow[],
  userId?: string,
): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  try {
    await ensureSchema();
    const db = getPool();
    const client = await db.connect();

    try {
      await client.query("BEGIN");
      const listsLockKey = `gloria_campaign_lists:${userId || "__all__"}`;
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1));", [listsLockKey]);

      if (userId) {
        await client.query("DELETE FROM gloria_campaign_lists WHERE user_id = $1", [userId]);
      } else {
        await client.query("DELETE FROM gloria_campaign_lists");
      }

      for (const list of lists) {
        await client.query(
          `
          INSERT INTO gloria_campaign_lists (
            user_id,
            list_id,
            list_name,
            active,
            source_list_id,
            campaign_topic,
            started_at,
            stopped_at,
            last_run_at,
            updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
          ON CONFLICT (list_id)
          DO UPDATE SET
            user_id = EXCLUDED.user_id,
            list_name = EXCLUDED.list_name,
            active = EXCLUDED.active,
            source_list_id = EXCLUDED.source_list_id,
            campaign_topic = EXCLUDED.campaign_topic,
            started_at = EXCLUDED.started_at,
            stopped_at = EXCLUDED.stopped_at,
            last_run_at = EXCLUDED.last_run_at,
            updated_at = NOW();
          `,
          [
            userId || null,
            list.listId,
            list.listName,
            list.active,
            list.sourceListId || null,
            list.campaignTopic || null,
            list.startedAt || null,
            list.stoppedAt || null,
            list.lastRunAt || null,
          ],
        );
      }

      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    lastPostgresFailureReason = error instanceof Error ? error.message : String(error);
    console.error("Postgres campaign list write failed, fallback to file storage", error);
    return false;
  }
}

export async function readUserScriptsFromPostgres(userId: string): Promise<ScriptConfig[] | null> {
  if (!shouldUsePostgres()) {
    return null;
  }

  try {
    await ensureSchema();
    const db = getPool();
    const result = await db.query(
      `
      SELECT topic, content
      FROM user_playbooks
      WHERE user_id = $1
      ORDER BY topic ASC
      `,
      [userId],
    );

    if (!result.rows.length) {
      return [];
    }

    return result.rows.map((row) => {
      const raw = JSON.parse(String(row.content || "{}")) as Partial<ScriptConfig>;
      const data = synthesizeNewFieldsFromLegacy(raw);
      const topic = normalizeTopic(String(row.topic));

      return {
        id: String(data.id || `playbook-${topic}`),
        topic,
        sourceTopic: typeof data.sourceTopic === "string" ? data.sourceTopic : undefined,
        // Topic-Policy-Felder: explizite Werte aus PostgreSQL behalten,
        // alte Playbook-Inhalte nur als Rückwärtskompatibilitätsfallback nutzen.
        callObjective: typeof data.callObjective === "string" ? data.callObjective : undefined,
        greetingStyle: data.greetingStyle === "icebreaker" || data.greetingStyle === "plain" ? data.greetingStyle : undefined,
        icebreakerText: typeof data.icebreakerText === "string" ? data.icebreakerText : undefined,
        speakingStyle: data.speakingStyle === "neutral" || data.speakingStyle === "warm" || data.speakingStyle === "concise" ? data.speakingStyle : undefined,
                topicSummary:
          typeof data.topicSummary === "string"
            ? data.topicSummary
            : typeof data.callObjective === "string"
              ? data.callObjective
              : undefined,
        behavior: typeof data.behavior === "string" ? data.behavior : undefined,
        conversationGuardrails:
          typeof data.conversationGuardrails === "string" ? data.conversationGuardrails : undefined,
        workerInstructions:
          typeof data.workerInstructions === "string" ? data.workerInstructions : undefined,
        workerPersonality:
          typeof data.workerPersonality === "string" ? data.workerPersonality : undefined,
        workerConversationFlow:
          typeof data.workerConversationFlow === "string" ? data.workerConversationFlow : undefined,
        workerObjectionHandling:
          typeof data.workerObjectionHandling === "string" ? data.workerObjectionHandling : undefined,
        workerReceptionHandling:
          typeof data.workerReceptionHandling === "string" ? data.workerReceptionHandling : undefined,
        requiredQuestions:
          typeof data.requiredQuestions === "string"
            ? data.requiredQuestions
            : typeof data.requiredData === "string"
              ? data.requiredData
              : undefined,
        preparationQuestions:
          typeof data.preparationQuestions === "string" ? data.preparationQuestions : undefined,
        knowledgeSources: Array.isArray(data.knowledgeSources)
          ? data.knowledgeSources.filter((source): source is string => typeof source === "string")
          : undefined,
        knowledgeContent: typeof data.knowledgeContent === "string" ? data.knowledgeContent : undefined,
        knowledgeFetchedAt: typeof data.knowledgeFetchedAt === "string" ? data.knowledgeFetchedAt : undefined,
        knowledgeFetchError: typeof data.knowledgeFetchError === "string" ? data.knowledgeFetchError : undefined,
        exampleSentences: typeof data.exampleSentences === "string" ? data.exampleSentences : undefined,
        // Legacy-Felder bleiben für bestehende Datensätze verfügbar.
        requiredData: typeof data.requiredData === "string" ? data.requiredData : undefined,
        knowledge: typeof data.knowledge === "string" ? data.knowledge : undefined,
        objectionResponses:
          typeof data.objectionResponses === "string" ? data.objectionResponses : undefined,
        proofPoints: typeof data.proofPoints === "string" ? data.proofPoints : undefined,
        transferHandling: typeof data.transferHandling === "string" ? data.transferHandling : undefined,
        greetingDecisionMaker:
          typeof data.greetingDecisionMaker === "string" ? data.greetingDecisionMaker : undefined,
        greetingGatekeeper:
          typeof data.greetingGatekeeper === "string" ? data.greetingGatekeeper : undefined,
        reasonForCall: typeof data.reasonForCall === "string" ? data.reasonForCall : undefined,
        relevanceQuestion:
          typeof data.relevanceQuestion === "string" ? data.relevanceQuestion : undefined,
        contributionQuestion:
          typeof data.contributionQuestion === "string" ? data.contributionQuestion : undefined,
        projectionText: typeof data.projectionText === "string" ? data.projectionText : undefined,
        opener: String(data.opener || ""),
        discovery: String(data.discovery || ""),
        objectionHandling: String(data.objectionHandling || ""),
        close: String(data.close || ""),
        aiKeyInfo: typeof data.aiKeyInfo === "string" ? data.aiKeyInfo : undefined,
        consentPrompt: typeof data.consentPrompt === "string" ? data.consentPrompt : undefined,
        pkvHealthIntro: typeof data.pkvHealthIntro === "string" ? data.pkvHealthIntro : undefined,
        pkvHealthQuestions: typeof data.pkvHealthQuestions === "string" ? data.pkvHealthQuestions : undefined,
        gatekeeperTask: typeof data.gatekeeperTask === "string" ? data.gatekeeperTask : undefined,
        gatekeeperBehavior: typeof data.gatekeeperBehavior === "string" ? data.gatekeeperBehavior : undefined,
        decisionMakerTask: typeof data.decisionMakerTask === "string" ? data.decisionMakerTask : undefined,
        decisionMakerBehavior: typeof data.decisionMakerBehavior === "string" ? data.decisionMakerBehavior : undefined,
        decisionMakerContext: typeof data.decisionMakerContext === "string" ? data.decisionMakerContext : undefined,
        appointmentGoal: typeof data.appointmentGoal === "string" ? data.appointmentGoal : undefined,
        receptionTopicReason: typeof data.receptionTopicReason === "string" ? data.receptionTopicReason : undefined,
        problemBuildup: typeof data.problemBuildup === "string" ? data.problemBuildup : undefined,
        conceptTransition: typeof data.conceptTransition === "string" ? data.conceptTransition : undefined,
        appointmentConfirmation:
          typeof data.appointmentConfirmation === "string" ? data.appointmentConfirmation : undefined,
        availableAppointmentSlots:
          typeof data.availableAppointmentSlots === "string" ? data.availableAppointmentSlots : undefined,
      };
    });
  } catch (error) {
    console.error("Postgres user script read failed", error);
    return null;
  }
}

export async function writeUserScriptToPostgres(
  userId: string,
  script: ScriptConfig,
  createdFromDefault = false,
): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  try {
    await ensureSchema();
    const db = getPool();
    await db.query(
      `
      INSERT INTO user_playbooks (id, user_id, topic, content, created_from_default, updated_at)
      VALUES ($1, $2, $3, $4, $5, NOW())
      ON CONFLICT (user_id, topic)
      DO UPDATE SET
        content = EXCLUDED.content,
        created_from_default = EXCLUDED.created_from_default,
        updated_at = NOW()
      `,
      [
        script.id || makeId("usr-playbook"),
        userId,
        script.topic,
        JSON.stringify(script),
        createdFromDefault,
      ],
    );

    return true;
  } catch (error) {
    console.error("Postgres user script write failed", error);
    return false;
  }
}

export async function deleteUserScriptFromPostgres(userId: string, topic: string): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  await ensureSchema();
  const result = await getPool().query(
    "DELETE FROM user_playbooks WHERE user_id = $1 AND topic = $2",
    [userId, topic],
  );
  return (result.rowCount || 0) > 0;
}

export async function createPersonalCampaignCopy(userId: string, source: ScriptConfig, topic: string): Promise<ScriptConfig | null> {
  if (isSharedCampaignTopic(topic)) throw new Error("Der Name ist für eine gemeinsame Kampagne reserviert.");
  const database = await getDatabasePool();
  const script = { ...source, id: makeId("usr-playbook"), topic, sourceTopic: source.sourceTopic || source.topic };
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`user_playbooks:${userId}`]);
    const existing = await client.query("SELECT 1 FROM user_playbooks WHERE user_id = $1 AND LOWER(TRIM(topic)) = LOWER(TRIM($2))", [userId, topic]);
    if (existing.rows.length) {
      await client.query("ROLLBACK");
      return null;
    }
    const saved = await client.query(`INSERT INTO user_playbooks (id,user_id,topic,content,created_from_default,updated_at)
      VALUES ($1,$2,$3,$4,false,NOW()) ON CONFLICT (user_id,topic) DO NOTHING RETURNING id`, [script.id,userId,topic,JSON.stringify(script)]);
    await client.query("COMMIT");
    return saved.rows.length ? script : null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function bootstrapUserScriptsFromDefaults(
  userId: string,
  defaults: ScriptConfig[],
): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  try {
    await ensureSchema();
    const existing = await readUserScriptsFromPostgres(userId);
    if (existing && existing.length > 0) {
      return true;
    }

    for (const script of defaults.filter((entry) => !isSharedCampaignTopic(entry.topic))) {
      await writeUserScriptToPostgres(
        userId,
        {
          ...script,
          id: makeId("usr-playbook"),
        },
        true,
      );
    }

    return true;
  } catch (error) {
    console.error("Postgres user script bootstrap failed", error);
    return false;
  }
}

export async function findReportByIdFromPostgres(reportId: string): Promise<CallReport | null> {
  if (!shouldUsePostgres()) {
    return null;
  }

  try {
    await ensureSchema();
    const db = getPool();
    const result = await db.query(
      `
      SELECT
        id,
        user_id,
        phone_number_id,
        call_source,
        call_origin,
        call_sid,
        lead_id,
        company,
        contact_name,
        direct_dial,
        called_phone,
        topic,
        summary,
        outcome,
        conversation_date,
        appointment_at,
        appointment_mode,
        next_call_at,
        attempts,
        recording_consent,
        recording_url,
        emailed_to,
        result_detail
      FROM gloria_reports
      WHERE id = $1
      LIMIT 1
      `,
      [reportId],
    );

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return {
      id: String(row.id),
      userId: row.user_id ? String(row.user_id) : undefined,
      phoneNumberId: row.phone_number_id ? String(row.phone_number_id) : undefined,
      callSource: row.call_source === "manual" || row.call_source === "crm" ? row.call_source : undefined,
      callOrigin: row.call_origin === "campaign" || row.call_origin === "other" ? row.call_origin : undefined,
      callSid: row.call_sid ? String(row.call_sid) : undefined,
      leadId: row.lead_id ? String(row.lead_id) : undefined,
      company: String(row.company),
      contactName: row.contact_name ? String(row.contact_name) : undefined,
      directDial: row.direct_dial ? String(row.direct_dial) : undefined,
      calledPhone: row.called_phone ? String(row.called_phone) : undefined,
      topic: normalizeTopic(String(row.topic)),
      summary: String(row.summary || ""),
      outcome: normalizeOutcome(String(row.outcome)),
      resultDetail: row.result_detail ? String(row.result_detail) : undefined,
      conversationDate: toIso(row.conversation_date as DateValue) || new Date().toISOString(),
      appointmentAt: toIso(row.appointment_at as DateValue),
      appointmentMode: row.appointment_mode ? String(row.appointment_mode) : undefined,
      nextCallAt: toIso(row.next_call_at as DateValue),
      attempts: Number(row.attempts || 1),
      recordingConsent: Boolean(row.recording_consent),
      recordingUrl: row.recording_url ? String(row.recording_url) : undefined,
      emailedTo: String(row.emailed_to || process.env.REPORT_TO_EMAIL || ""),
    };
  } catch (error) {
    console.error("Postgres report lookup failed", error);
    return null;
  }
}

export async function appendCallTranscriptEventToPostgres(payload: {
  callSid: string;
  userId?: string;
  speaker: "Gloria" | "Interessent";
  text: string;
  phase?: string;
  latencyMs?: number;
  spokenAt?: number;
}): Promise<boolean> {
  if (!shouldUsePostgres()) {
    return false;
  }

  try {
    await ensureSchema();
    const db = getPool();
    await db.query(
      `
      INSERT INTO call_transcript_events (id, call_sid, user_id, speaker, text_value, phase, latency_ms, spoken_at, created_at)
      SELECT $1, $2, $3, $4, $5, $6, $7, $8, NOW()
      FROM (SELECT pg_advisory_xact_lock(hashtext(concat_ws('|', $2, $4, $5, $7::text, $8::text)))) AS transcript_lock
      WHERE NOT EXISTS (
        SELECT 1
        FROM call_transcript_events
        WHERE call_sid = $2
          AND speaker = $4
          AND text_value = $5
          AND latency_ms IS NOT DISTINCT FROM $7
          AND spoken_at IS NOT DISTINCT FROM $8
      );
      `,
      [
        `tx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        payload.callSid,
        payload.userId || null,
        payload.speaker,
        payload.text,
        payload.phase || null,
        typeof payload.latencyMs === "number" && Number.isFinite(payload.latencyMs)
          ? Math.round(payload.latencyMs)
          : null,
        typeof payload.spokenAt === "number" && Number.isFinite(payload.spokenAt)
          ? new Date(payload.spokenAt)
          : null,
      ],
    );
    return true;
  } catch (error) {
    console.error("Postgres transcript event write failed", error);
    return false;
  }
}

export async function appendCallTranscriptEventsToPostgres(
  payloads: Array<{
    callSid: string;
    userId?: string;
    speaker: "Gloria" | "Interessent";
    text: string;
    phase?: string;
    latencyMs?: number;
    spokenAt?: number;
  }>,
): Promise<boolean> {
  if (!shouldUsePostgres() || payloads.length === 0) {
    return false;
  }

  try {
    await ensureSchema();
    const db = getPool();
    const rows = payloads.map((payload, index) => ({
      id: `tx-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 10)}`,
      call_sid: payload.callSid,
      user_id: payload.userId || null,
      speaker: payload.speaker,
      text_value: payload.text,
      phase: payload.phase || null,
      latency_ms:
        typeof payload.latencyMs === "number" && Number.isFinite(payload.latencyMs)
          ? Math.round(payload.latencyMs)
          : null,
      spoken_at:
        typeof payload.spokenAt === "number" && Number.isFinite(payload.spokenAt)
          ? new Date(payload.spokenAt).toISOString()
          : null,
    }));

    await db.query(
      `
      INSERT INTO call_transcript_events
        (id, call_sid, user_id, speaker, text_value, phase, latency_ms, spoken_at, created_at)
      SELECT row.id, row.call_sid, row.user_id, row.speaker, row.text_value,
        row.phase, row.latency_ms, row.spoken_at::timestamptz, NOW()
      FROM jsonb_to_recordset($1::jsonb) AS row(
        id text,
        call_sid text,
        user_id text,
        speaker text,
        text_value text,
        phase text,
        latency_ms integer,
        spoken_at text
      )
      WHERE NOT EXISTS (
        SELECT 1
        FROM call_transcript_events existing
        WHERE existing.call_sid = row.call_sid
          AND existing.speaker = row.speaker
          AND existing.text_value = row.text_value
          AND existing.latency_ms IS NOT DISTINCT FROM row.latency_ms
          AND existing.spoken_at IS NOT DISTINCT FROM row.spoken_at::timestamptz
      );
      `,
      [JSON.stringify(rows)],
    );
    return true;
  } catch (error) {
    console.error("Postgres transcript batch write failed", error);
    return false;
  }
}

export type TranscriptEvent = {
  id: string;
  callSid: string;
  userId?: string;
  speaker: "Gloria" | "Interessent";
  text: string;
  phase?: string;
  latencyMs?: number;
  spokenAt?: string;
  createdAt: string;
};

/**
 * Lädt das vollständige Wort-für-Wort-Protokoll eines Anrufs aus Postgres,
 * sortiert nach gesprochener Zeit (bzw. created_at als Fallback).
 */
export async function listCallTranscriptEventsFromPostgres(
  callSid: string,
): Promise<TranscriptEvent[]> {
  if (!shouldUsePostgres()) return [];
  const sid = (callSid || "").trim();
  if (!sid) return [];
  try {
    await ensureSchema();
    const db = getPool();
    const result = await db.query(
      `
      SELECT DISTINCT ON (call_sid, speaker, text_value, latency_ms, spoken_at)
        id, call_sid, user_id, speaker, text_value, phase, latency_ms, spoken_at, created_at
      FROM call_transcript_events
      WHERE call_sid = $1
      ORDER BY call_sid, speaker, text_value, latency_ms, spoken_at, created_at ASC
      `,
      [sid],
    );
    return result.rows
      .sort((left, right) => {
        const leftTime = new Date(left.spoken_at || left.created_at).getTime();
        const rightTime = new Date(right.spoken_at || right.created_at).getTime();
        return leftTime - rightTime || new Date(left.created_at).getTime() - new Date(right.created_at).getTime();
      })
      .map((row) => ({
      id: String(row.id),
      callSid: String(row.call_sid),
      userId: row.user_id ? String(row.user_id) : undefined,
      speaker: (row.speaker === "Gloria" ? "Gloria" : "Interessent") as "Gloria" | "Interessent",
      text: String(row.text_value || ""),
      phase: row.phase ? String(row.phase) : undefined,
      latencyMs:
        row.latency_ms !== null && row.latency_ms !== undefined
          ? Number(row.latency_ms)
          : undefined,
      spokenAt: row.spoken_at ? new Date(row.spoken_at).toISOString() : undefined,
      createdAt: new Date(row.created_at).toISOString(),
      }));
  } catch (error) {
    console.error("Postgres transcript list failed", error);
    return [];
  }
}

export async function acquireCampaignCallLock(params: {
    userId: string;
    leadId: string;
    lockToken: string;
    ttlMs?: number;
  }): Promise<boolean> {
    if (!shouldUsePostgres()) return true;
    const ttlMs = Math.max(60_000, params.ttlMs ?? 15 * 60_000);
    try {
      await ensureSchema();
      const db = getPool();
      
      // Cleanup expired locks first
      await db.query(`
        DELETE FROM campaign_call_locks AS locks
        WHERE locks.expires_at <= NOW()
           OR (
             locks.user_id = $1
             AND EXISTS (
               SELECT 1 FROM outbound_call_queue AS completed
               WHERE completed.status = 'completed'
                 AND (completed.campaign_lock_token = locks.lock_token
                      OR completed.call_sid = locks.call_sid)
             )
             AND NOT EXISTS (
               SELECT 1 FROM outbound_call_queue AS pending
               WHERE pending.status IN ('queued', 'starting', 'active')
                 AND (pending.campaign_lock_token = locks.lock_token
                      OR pending.call_sid = locks.call_sid)
             )
           );
      `, [params.userId]);
      
      const result = await db.query(
        `
        INSERT INTO campaign_call_locks (user_id, lead_id, lock_token, expires_at)
        VALUES ($1, $2, $3, NOW() + ($4 * INTERVAL '1 millisecond'))
        ON CONFLICT (user_id) DO UPDATE
        SET lead_id = EXCLUDED.lead_id,
            lock_token = EXCLUDED.lock_token,
            acquired_at = NOW(),
            expires_at = EXCLUDED.expires_at,
            call_sid = NULL
        WHERE campaign_call_locks.expires_at <= NOW()
        RETURNING user_id;
        `,
        [params.userId, params.leadId, params.lockToken, ttlMs],
      );
      return result.rowCount === 1;
    } catch (error) {
      console.error("Campaign call lock acquire failed", error);
      return false;
    }
}

export async function bindCampaignCallLock(lockToken: string, callSid: string): Promise<boolean> {
    if (!shouldUsePostgres()) return true;
    try {
      await ensureSchema();
      const result = await getPool().query(
        `UPDATE campaign_call_locks SET call_sid = $2 WHERE lock_token = $1 AND expires_at > NOW()`,
        [lockToken, callSid],
      );
      return result.rowCount === 1;
    } catch (error) {
      console.error("Campaign call lock bind failed", error);
      return false;
    }
}

export async function releaseCampaignCallLock(callSid: string): Promise<void> {
    if (!shouldUsePostgres() || !callSid.trim()) return;
    try {
      await ensureSchema();
      await getPool().query(`DELETE FROM campaign_call_locks WHERE call_sid = $1`, [callSid.trim()]);
    } catch (error) {
      console.error("Campaign call lock release failed", error);
    }
}

export async function releaseCampaignCallLockByToken(lockToken: string): Promise<void> {
    if (!shouldUsePostgres() || !lockToken.trim()) return;
    try {
      await ensureSchema();
      await getPool().query(`DELETE FROM campaign_call_locks WHERE lock_token = $1`, [lockToken.trim()]);
    } catch (error) {
      console.error("Campaign call token lock release failed", error);
    }
}

export async function canUserAccessTopic(userId: string, topic: string): Promise<boolean> {
  const user = await findUserById(userId);
  if (!user) {
    return false;
  }
  if (isSharedCampaignTopic(topic)) return mayUseSharedCampaignTopic(user, topic);

  const allowList = user.allowedPlaybookTopics || [];
  if (allowList.length === 0) {
    return true;
  }

  if (allowList.includes(topic)) return true;
  const personal = await readUserScriptsFromPostgres(userId);
  return Boolean(personal?.some((policy) => policy.topic === topic));
}

export async function updateUserCrmUiPreferences(userId: string, prefs: CrmUiPreferences): Promise<void> {
  await ensureSchema();
  const db = getPool();
  await db.query(
    `UPDATE users SET crm_ui_preferences = $2::jsonb WHERE id = $1`,
    [userId, JSON.stringify(prefs || {})],
  );
}