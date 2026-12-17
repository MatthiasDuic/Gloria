export const TOPICS = [
  "betriebliche Krankenversicherung",
  "private Krankenversicherung",
] as const;

// Default-Themen; zusätzliche Kampagnenthemen werden als Topic-Policies gespeichert.
export type Topic = string;

export function shouldGenerateAppointmentPdf(topic?: string): boolean {
  return Boolean(topic?.trim());
}

export function isSharedCampaignTopic(topic: string): boolean {
  return TOPICS.some((entry) => entry.toLocaleLowerCase() === topic.trim().toLocaleLowerCase());
}

/** Gemeinsame Themen (PKV/bKV) sind für Nicht-Master nur sichtbar, wenn sie ausdrücklich freigegeben wurden. */
export function mayUseSharedCampaignTopic(
  user: { role: string; allowedPlaybookTopics?: string[] },
  topic: string,
): boolean {
  if (user.role === "master") return true;
  const wanted = topic.trim().toLocaleLowerCase();
  return (user.allowedPlaybookTopics || []).some((entry) => entry.trim().toLocaleLowerCase() === wanted);
}

export function resolveCampaignPolicies<T extends { topic: string }>(shared: T[], personal: T[]): T[] {
  return [...shared.filter((policy) => isSharedCampaignTopic(policy.topic)),
    ...personal.filter((policy) => !isSharedCampaignTopic(policy.topic))];
}
export type LeadStatus = "neu" | "angerufen" | "termin" | "absage" | "wiedervorlage";
export type LeadCustomerKind = "privat" | "firma";
export type LeadCustomerOwner = "BarmeniaGothaer" | "Agentur-Duic";
export type LeadLifecycle = "prospect" | "customer";
export type CallSource = "crm" | "manual";
export type ReportOutcome =
  | "Termin"
  | "Absage"
  | "Wiedervorlage"
  | "Nicht erreicht / kein Kontakt"
  | "Gespräch abgebrochen";

export interface LeadEmailActivity {
  id: string;
  source: "gloria" | "outlook";
  subject: string;
  body?: string;
  to?: string;
  sentAt: string;
  createdAt: string;
}

export interface LeadTask {
  id: string;
  title: string;
  topic?: string;
  dueAt?: string;
  assignee?: "user" | "gloria";
  scheduledAt?: string;
  status: "open" | "done";
  createdAt: string;
  completedAt?: string;
}

export interface LeadNote {
  id: string;
  text: string;
  createdAt: string;
}

export interface LeadActivity {
  id: string;
  type: "details_updated" | "note_updated" | "email_logged" | "task_created" | "task_completed";
  message: string;
  createdAt: string;
}

export type LeadPipelineStage = "neu" | "qualifiziert" | "angebot" | "verhandlung" | "gewonnen" | "verloren";

export interface LeadPipeline {
  stage: LeadPipelineStage;
  valueEUR?: number;
  probability?: number;
  expectedCloseAt?: string;
  updatedAt: string;
}

export interface CrmSavedView {
  id: string;
  name: string;
  search: string;
  owner: "" | "BarmeniaGothaer" | "Agentur-Duic";
  customerKind: "" | "privat" | "firma";
  pipelineStage: "" | LeadPipelineStage;
  contactFilter: "" | "mitEmail" | "ohneEmail" | "mitTelefon";
  createdAt: string;
}

export interface CrmUiPreferences {
  crmWorkspace?: "dashboard" | "campaigns" | "companies" | "private" | "calendar" | "profile";
  crmCampaignTab?: "lists" | "prospects" | "followups" | "calls";
  crmTab?: "customers" | "pipeline" | "callbacks";
  crmDetailTab?: "stammdaten" | "produkte" | "pipeline" | "historie" | "kommunikation" | "termine" | "aufgaben" | "zugehoerigkeiten";
  crmSearch?: string;
  crmTypeFilter?: "" | "BarmeniaGothaer" | "Agentur-Duic";
  crmCustomerKindFilter?: "" | "privat" | "firma";
  crmContactFilter?: "" | "mitEmail" | "ohneEmail" | "mitTelefon";
}

export interface LeadAffiliation {
  id: string;
  companyId?: string;
  companyName: string;
  role: string;
  createdAt: string;
}

export interface LeadProductDetail {
  id: string;
  category: string;
  label: string;
  insurer?: string;
  contractNumber?: string;
  premium?: string;
  paymentMethod?: string;
  valuationSum?: string;
  productType?: string;
  energyType?: string;
  startDate?: string;
  endDate?: string;
  applicationStatus?: "interested" | "application_submitted" | "active" | "rejected";
  expectedUnits?: number;
  expectedCommissionEUR?: number;
  actualUnits?: number;
  actualCommissionEUR?: number;
  notes?: string;
  documentName?: string;
  documentUrl?: string;
  createdAt: string;
}

export type LeadOfferStatus = "open" | "accepted" | "policied" | "rejected";

export interface LeadOfferDetail {
  id: string;
  category: string;
  label: string;
  premium?: string;
  paymentMethod?: string;
  valuationSum?: string;
  expectedUnits?: number;
  expectedCommissionEUR?: number;
  startDate?: string;
  endDate?: string;
  status: LeadOfferStatus;
  convertedProductId?: string;
  createdAt: string;
}

export interface LeadBankDetails {
  accountHolder: string;
  iban: string;
  bic: string;
  bankName: string;
}

export interface Lead {
  id: string;
  callSource?: CallSource;
  userId?: string;
  crmCompanyId?: number;
  crmCompanyData?: Record<string, unknown>;
  listId?: string;
  listName?: string;
  contactNames?: string[];
  contactGroupNames?: string;
  customerKind?: LeadCustomerKind;
  customerOwner?: LeadCustomerOwner;
  lifecycle?: LeadLifecycle;
  company: string;
  contactName: string;
  phone: string;
  directDial?: string;
  additionalPhones?: string[];
  email?: string;
  birthDate?: string;
  website?: string;
  industry?: string;
  location?: string;
  address?: string;
  addressStreet?: string;
  addressPostalCode?: string;
  addressCity?: string;
  addressCountry?: string;
  registryNumber?: string;
  registryCourt?: string;
  foundedYear?: number;
  employeeCount?: number;
  vatId?: string;
  bankDetails?: LeadBankDetails;
  products?: string[];
  productDetails?: LeadProductDetail[];
  offers?: LeadOfferDetail[];
  affiliations?: LeadAffiliation[];
  emailHistory?: LeadEmailActivity[];
  tasks?: LeadTask[];
  notes?: LeadNote[];
  activities?: LeadActivity[];
  crmPipeline?: LeadPipeline;
  topic: Topic;
  note?: string;
  nextCallAt?: string;
  status: LeadStatus;
  attempts: number;
}

export type GreetingStyle = "icebreaker" | "plain" | "";
export type SpeakingStyle = "neutral" | "warm" | "concise" | "";

export interface TopicPolicyConfig {
  id: string;
  topic: Topic;
  sourceTopic?: Topic;
  /** Intended audience for this campaign. */
  targetAudience?: string;
  /** Product, offer, or advisory concept that supports this campaign. */
  productConcept?: string;
  /**
   * Worum es im Thema fachlich geht, welchen Nutzen der Interessent davon hat
   * und wie Gloria das Thema inhaltlich einordnet.
   */
  topicSummary?: string;
  /**
   * Wie Gloria zum Thema spricht: Haltung, Ton, Reaktionsstil, Führung.
   */
  behavior?: string;
  /**
   * Harte Leitplanken und Verbote für dieses Thema.
   */
  conversationGuardrails?: string;
  /** Kampagnenspezifische Worker-Anweisungen zu Auftreten und Gesprächsführung. */
  workerPersonality?: string;
  workerConversationFlow?: string;
  workerObjectionHandling?: string;
  workerReceptionHandling?: string;
  /** Legacy-Profilfeld, wird beim Laden in workerConversationFlow übernommen. */
  workerInstructions?: string;
  /**
   * Pflichtfragen, die in der Terminierungs-/Vorbereitungsphase gestellt
   * werden müssen oder in die Terminbestätigungsmail gehören.
   * Eine Frage pro Zeile.
   */
  requiredQuestions?: string;
  /** Optional questions asked only after a confirmed appointment and explicit consent. */
  preparationQuestions?: string;
  /** Beispielantworten und Formulierungen, die Gloria als Stilvorlage nutzen darf. */
  exampleSentences?: string;
  /** Ziel des Anrufs; was Gloria mit dem Gespräch erreichen will. */
  callObjective?: string;
  /** Begrüßung beim Entscheider: mit kurzem Eisbrecher oder ohne. Ohne Angabe gilt das bisherige Standardverhalten. */
  greetingStyle?: GreetingStyle;
  /** Eigener Eisbrecher-Satz; nur wirksam bei greetingStyle "icebreaker". */
  icebreakerText?: string;
  /** Sprechstil für das gesamte Gespräch. Ohne Angabe gilt der Standard. */
  speakingStyle?: SpeakingStyle;
  /** Öffentliche HTTPS-Seiten, deren Inhalte Gloria als Kampagnenwissen verwenden darf. */
  knowledgeSources?: string[];
  /** Beim Speichern bzw. durch den täglichen Aktualisierungsjob abgerufene Seiteninhalte. */
  knowledgeContent?: string;
  /** Zeitpunkt des letzten erfolgreichen Abrufs der Wissensquellen. */
  knowledgeFetchedAt?: string;
  /** Letzter Importfehler, falls Quellen nicht erreichbar waren. */
  knowledgeFetchError?: string;
  /** Beispieltext für die Begrüßung, wenn die Zielperson selbst am Telefon ist. */
  greetingDecisionMaker?: string;
  /** Beispieltext für die Begrüßung am Empfang bzw. beim Gatekeeper. */
  greetingGatekeeper?: string;
  /** Beispieltext für den Grund des Anrufs. */
  reasonForCall?: string;
  /** Beispieltext für die Relevanzfrage. */
  relevanceQuestion?: string;
  /** Beispieltext für die Beitragsermittlung. */
  contributionQuestion?: string;
  /** Beispieltext für die Hochrechnung und die Brücke zum Nutzungsvorteil. */
  projectionText?: string;
  // Legacy-/Kompatibilitätsfelder ------------------------------------------------
  requiredData?: string;
  knowledge?: string;
  objectionResponses?: string;
  proofPoints?: string;
  transferHandling?: string;
  // --- Legacy-Felder (nur fuer alte Vorschaupfade) ----------------------
  opener?: string;
  discovery?: string;
  objectionHandling?: string;
  close?: string;
  aiKeyInfo?: string;
  consentPrompt?: string;
  pkvHealthIntro?: string;
  pkvHealthQuestions?: string;
  gatekeeperTask?: string;
  gatekeeperBehavior?: string;
  decisionMakerTask?: string;
  decisionMakerBehavior?: string;
  decisionMakerContext?: string;
  appointmentGoal?: string;
  receptionTopicReason?: string;
  problemBuildup?: string;
  conceptTransition?: string;
  appointmentConfirmation?: string;
  availableAppointmentSlots?: string;
}

/** @deprecated Use TopicPolicyConfig. Retained as alias during the Skript → Playbook migration. */
export type ScriptConfig = TopicPolicyConfig;

export interface CallReport {
  id: string;
  callSource?: CallSource;
  callOrigin?: "campaign" | "other";
  userId?: string;
  phoneNumberId?: string;
  callSid?: string;
  leadId?: string;
  directDial?: string;
  calledPhone?: string;
  company: string;
  contactName?: string;
  topic: Topic;
  summary: string;
  outcome: ReportOutcome;
  /** One-word description of what actually happened (e.g. "Aufgelegt", "Anrufbeantworter", "Telefonmenü"). */
  resultDetail?: string;
  conversationDate: string;
  appointmentAt?: string;
  appointmentMode?: string;
  nextCallAt?: string;
  attempts: number;
  recordingConsent: boolean;
  recordingUrl?: string;
  emailedTo: string;
}

export interface MetricSummary {
  dialAttempts: number;
  conversations: number;
  appointments: number;
  rejections: number;
  callbacksOpen: number;
  gatekeeperLoops: number;
  transferSuccessRate: number;
}

export interface ConversationEvent {
  id: string;
  callSid?: string;
  topic: Topic;
  company: string;
  step: string;
  eventType: string;
  contactRole?: "gatekeeper" | "decision-maker";
  turn?: number;
  text?: string;
  createdAt: string;
}

export interface LearningInsight {
  topic: Topic;
  totalConversations: number;
  appointments: number;
  rejections: number;
  callbacks: number;
  appointmentRate: number;
  signals: string[];
  recommendations: string[];
  optimizedPlaybook: TopicPolicyConfig;
}

export interface LearningResponse {
  insights: LearningInsight[];
  globalSummary: string[];
}

export interface DashboardData {
  calendarEvents?: CalendarEvent[];
  leads: Lead[];
  reports: CallReport[];
  topicPolicies: TopicPolicyConfig[];
  metrics: MetricSummary;
  reportStorageMode: "postgres" | "file";
  topicPoliciesStorageMode: "postgres" | "file";
}

export interface CalendarEvent {
  id: string;
  userId: string;
  type: "followup" | "block";
  title: string;
  startAt: string;
  endAt: string;
  note?: string;
  createdAt: string;
}
