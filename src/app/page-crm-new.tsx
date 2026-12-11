"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import GloriaAppShell, { type GloriaAppView } from "@/components/GloriaAppShell";
import type { CrmSavedView, CrmUiPreferences, DashboardData, Lead, LeadOfferDetail, LeadProductDetail, TopicPolicyConfig, Topic } from "@/lib/types";
import { TOPICS } from "@/lib/types";
import topicPolicyDefaults from "../../data/topic-policies.json";
import { buildCrmCalendarEntries, buildUnifiedCalendarEntries, calculateAnnualContribution, getCompanyContactPersons, getCallSource, getCallWorkspaceData, getCrmWorkspaceLeads, groupCustomerHistory, HISTORY_CATEGORIES, isCrmFirmListLead, isLeadCustomer, isLegacyLeadOfferProduct, migrateLegacyLeadOffer, normalizeLeadBirthDate, parseEuroAmount, PAYMENT_FREQUENCIES, summarizeCustomerProduction, validateLeadOffers, type CampaignContactSelection, type CrmCalendarEntry, type CrmCampaignTab, type CrmWorkspace, type HistoryCategory, type HistoryEntry } from "@/lib/crm-helpers";
import { parseReportTranscriptFallback } from "@/lib/transcript-utils";
import { saveCalendarCallback } from "@/lib/calendar-view";
import { MAX_CONCURRENT_OUTBOUND_CALLS } from "@/lib/outbound-call-queue-constants";
import { getMissingCrmFields, type CrmEnrichmentField } from "@/lib/crm-enrichment";
import GloriaCalendar from "@/components/GloriaCalendar";
import { compareCrmSortValues } from "@/lib/crm-helpers";

type ContactSortColumn = "company" | "contacts" | "phone" | "email" | "industry" | "employees" | "city" | "topic" | "status" | "products" | "attempts";

const PRODUCT_CATEGORIES = [
  { value: "Komposit", icon: "🛡️" },
  { value: "KFZ", icon: "🚗" },
  { value: "Kranken", icon: "🩺" },
  { value: "Vorsorge", icon: "🌱" },
  { value: "Tier", icon: "🐾" },
  { value: "Energie", icon: "⚡" },
] as const;

const EMPTY_PRODUCT_DRAFT = { category: "", label: "", contractNumber: "", premium: "", paymentMethod: "monatlich", startDate: "", endDate: "", insurer: "", notes: "", actualUnits: "", actualCommissionEUR: "" };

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

type CampaignListSummary = {
  listId: string;
  listName: string;
  sourceListId?: string;
  campaignTopic?: string;
  active: boolean;
  currentlyDialing?: boolean;
  total: number;
  pending: number;
  called: number;
  appointments: number;
  callbacks: number;
  rejections: number;
};

type FirmListSummary = {
  listId: string;
  listName: string;
  total: number;
  withPhone: number;
  withEmail: number;
  missingFields: Array<{ key: CrmEnrichmentField; label: string; count: number }>;
};

type EnrichmentProgress = {
  listId: string;
  status: "running" | "completed";
  current: number;
  total: number;
  currentCompany?: string;
  updatedFieldCount: number;
  results: Array<{
    company: string;
    fields: Array<{ label: string; value: string }>;
    sources: Array<{ title: string; url: string }>;
    crmSyncError?: string;
    error?: string;
  }>;
};

async function readResearchResponse(response: Response): Promise<{
  error?: string;
  company?: string;
  fields?: Array<{ label: string; value: string }>;
  sources?: Array<{ title: string; url: string }>;
  crmSyncError?: string;
}> {
  const body = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    if (response.status === 504) {
      throw new Error("Die Recherche hat das Zeitlimit erreicht. Die Firma wurde nicht verarbeitet; Sie können es später erneut versuchen.");
    }
    throw new Error(`Gloria lieferte eine ungültige Antwort (HTTP ${response.status}). Bitte versuchen Sie es erneut.`);
  }
  if (!response.ok) {
    const error = typeof payload === "object" && payload !== null && "error" in payload
      && typeof payload.error === "string"
      ? payload.error
      : `Recherche fehlgeschlagen (HTTP ${response.status}).`;
    throw new Error(error);
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new Error("Gloria lieferte eine ungültige Rechercheantwort.");
  }
  return payload as {
    error?: string;
    company?: string;
    fields?: Array<{ label: string; value: string }>;
    sources?: Array<{ title: string; url: string }>;
    crmSyncError?: string;
  };
}

type SessionUser = {
  id: string;
  username: string;
  role: "master" | "user";
  realName: string;
  companyName: string;
  calendarFeedToken?: string;
  selectedVoiceId?: string;
  allowedPlaybookTopics?: string[];
};

type OutboundCallQueueState = {
  active: number;
  queued: Array<{ id: string; company: string; createdAt: string; position: number }>;
  activeCalls: Array<{ id: string; company: string; startedAt?: string }>;
  failed: Array<{ id: string; company: string; error: string; createdAt: string }>;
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
  createdAt?: string;
  selectedVoiceId?: string;
  allowedPlaybookTopics?: string[];
};

type ManualCustomerDraft = {
  customerKind: NonNullable<Lead["customerKind"]>;
  company: string;
  contactName: string;
  phone: string;
  directDial: string;
  email: string;
  website: string;
  industry: string;
  addressStreet: string;
  addressPostalCode: string;
  addressCity: string;
  addressCountry: string;
  birthDate: string;
  registryNumber: string;
  registryCourt: string;
  foundedYear: string;
  employeeCount: string;
  vatId: string;
  owner: "BarmeniaGothaer" | "Agentur-Duic";
  note: string;
};

type LeadDetailsDraft = Pick<Lead, "company" | "contactName" | "phone" | "directDial" | "email" | "birthDate" | "website" | "industry" | "address" | "addressStreet" | "addressPostalCode" | "addressCity" | "addressCountry" | "registryNumber" | "registryCourt" | "customerKind" | "customerOwner"> & {
  foundedYear: string;
  employeeCount: string;
  vatId?: string;
  bankDetails: NonNullable<Lead["bankDetails"]>;
};

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

function toDateKey(value: Date) {
  const y = value.getFullYear();
  const m = String(value.getMonth() + 1).padStart(2, "0");
  const d = String(value.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatDate(value?: string) {
  if (!value) return "-";
  return new Intl.DateTimeFormat("de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function formatCurrencyEUR(value?: number) {
  if (value === undefined || !Number.isFinite(value)) return "–";
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(value);
}

function getLeadProductCount(lead: Pick<Lead, "productDetails" | "products">) {
  if (lead.productDetails?.length) {
    return lead.productDetails.filter((product) => !isLegacyLeadOfferProduct(product)).length;
  }
  return lead.products?.length || 0;
}

function formatOutcomeLabel(value?: string): string {
  const normalized = (value || "").trim();
  if (!normalized) return "–";
  if (/^termin$/i.test(normalized)) return "Termin";
  if (/^absage$/i.test(normalized)) return "Absage";
  if (/^wiedervorlage$/i.test(normalized)) return "Wiedervorlage";
  if (/kein\s*kontakt|nicht\s*erreicht/i.test(normalized)) return "Nicht erreicht";
  if (/gespraech\s*abgebrochen|abgebrochen/i.test(normalized)) return "Abgebrochen";
  return normalized;
}

function formatReportResult(report: { outcome?: string; resultDetail?: string }): string {
  return report.resultDetail?.trim() || formatOutcomeLabel(report.outcome);
}

function reportOutcomeBucket(report: DashboardData["reports"][number]): "no_contact" | "aborted" | "callback" | "appointment" | "rejection" {
  const outcome = (report.outcome || "").trim();
  if (/termin/i.test(outcome)) return "appointment";
  if (/wiedervorlage/i.test(outcome)) return "callback";
  if (/absage/i.test(outcome)) return "rejection";
  if (/gespraech\s*abgebrochen/i.test(`${outcome} ${report.summary || ""}`)) return "aborted";
  return "no_contact";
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

function phoneLooksEqual(a?: string, b?: string) {
  const left = normalizePhoneDigits(a);
  const right = normalizePhoneDigits(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const shortLeft = left.length > 8 ? left.slice(-8) : left;
  const shortRight = right.length > 8 ? right.slice(-8) : right;
  return shortLeft === shortRight;
}

function escapeCsvCell(value?: string) {
  const normalized = String(value || "").replace(/\r?\n/g, " ").trim();
  return `"${normalized.replace(/"/g, '""')}"`;
}

const crmRelationKeys = new Set(["contactPersons", "customFields", "notes", "calls", "emails", "documents"]);
const crmFieldLabels: Record<string, string> = {
  name: "Firma",
  website: "Website",
  address: "Adresse",
  country: "Land",
  source: "Datenquelle",
  industry: "Branche",
  street: "Straße",
  postal_code: "PLZ",
  city: "Ort",
  phone: "Telefon",
  email: "E-Mail",
  contact_person: "Hauptansprechpartner",
  contact_birthdate: "Geburtsdatum Ansprechpartner",
  registry_number: "Handelsregisternummer",
  registry_court: "Registergericht",
  founded_year: "Gründungsjahr",
  employee_count: "Mitarbeiter",
  vat_id: "Umsatzsteuer-ID",
  team_id: "Team-ID",
  created_at: "Angelegt am",
  modified_at: "Zuletzt geändert",
  modified_by: "Geändert von",
  enrichment_metadata: "Anreicherungsdetails",
  enrichment_status: "Anreicherungsstatus",
  enrichment_error: "Anreicherungsfehler",
  enrichment_timestamp: "Anreicherungszeitpunkt",
  openregister_enriched_at: "OpenRegister-Abgleich",
  openregister_raw_data: "OpenRegister-Rohdaten",
  manually_edited_fields: "Manuell bearbeitete Felder",
};

const crmCompanyStammdatenFields = [
  "id", "name", "website", "address", "country", "source", "industry", "street",
  "postal_code", "city", "phone", "email", "contact_person", "contact_birthdate",
  "registry_number", "registry_court", "founded_year", "employee_count", "vat_id",
  "created_at", "modified_at", "modified_by", "team_id", "enrichment_status",
  "enrichment_error", "enrichment_timestamp", "enrichment_metadata",
  "openregister_enriched_at", "openregister_raw_data", "manually_edited_fields",
] as const;

function formatCrmFieldLabel(key: string): string {
  return crmFieldLabels[key] || key.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function formatCrmFieldValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value == null) return "";
  return JSON.stringify(value, null, 2) || "";
}

function getCrmRecords(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)))
    : [];
}

function getCrmCompanyField(lead: Lead, key: string): string {
  return formatCrmFieldValue(lead.crmCompanyData?.[key]).trim();
}

function reportMatchesLead(
  report: DashboardData["reports"][number],
  lead: DashboardData["leads"][number],
) {
  if (report.leadId) return report.leadId === lead.id;
  const companyMatch = normalizeComparableText(report.company) === normalizeComparableText(lead.company);
  if (!companyMatch) return false;
  const contactMatch = normalizeComparableText(report.contactName) === normalizeComparableText(lead.contactName);
  const phoneMatch = phoneLooksEqual(report.directDial, lead.directDial) || phoneLooksEqual(report.directDial, lead.phone);
  return contactMatch || phoneMatch || report.topic === lead.topic;
}

function getLeadStatus(lead: DashboardData["leads"][number], leadReports: DashboardData["reports"]) {
  const latestReport = [...leadReports].sort((a, b) => {
    const aTime = Date.parse(a.conversationDate || "") || 0;
    const bTime = Date.parse(b.conversationDate || "") || 0;
    return bTime - aTime;
  })[0];

  if (lead.status === "termin" || latestReport?.outcome === "Termin") {
    return { color: "success", label: "Termin vereinbart", icon: "✓" };
  }
  if (lead.status === "absage" || latestReport?.outcome === "Absage") {
    return { color: "danger", label: "Absage", icon: "✕" };
  }
  if (lead.status === "wiedervorlage" || latestReport?.outcome === "Wiedervorlage" || lead.nextCallAt) {
    return { color: "warning", label: "Wiedervorlage", icon: "↻" };
  }
  if (lead.status === "angerufen" || leadReports.length > 0 || lead.attempts > 0) {
    return { color: "info", label: "In Bearbeitung", icon: "→" };
  }
  return { color: "neutral", label: "Offen", icon: "⊙" };
}

// ============================================================================
// MAIN COMPONENT
// ============================================================================

export default function CRMDashboard({ embedded = false }: { embedded?: boolean }) {
  // State Management
  const [data, setData] = useState<DashboardData>(EMPTY_DATA);
  const campaignTopics = Array.from(new Set([
    ...TOPICS,
    ...data.topicPolicies.map((policy) => policy.topic),
  ]));
  const [calendarData, setCalendarData] = useState<DashboardData>(EMPTY_DATA);
  const [currentUser, setCurrentUser] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("Dashboard wird geladen ...");
  const [outboundQueue, setOutboundQueue] = useState<OutboundCallQueueState | null>(null);
  const [outboundQueueError, setOutboundQueueError] = useState("");
  const [crmConnection, setCrmConnection] = useState<{ connected: boolean; apiUrl: string }>({ connected: false, apiUrl: "" });
  const [crmApiUrlDraft, setCrmApiUrlDraft] = useState("https://versifon-crm-backend.onrender.com");
  const [crmApiKeyDraft, setCrmApiKeyDraft] = useState("");
  const [crmConnectionBusy, setCrmConnectionBusy] = useState(false);
  const [crmConnectionNotice, setCrmConnectionNotice] = useState("");

  // View & Filter State
  const [activeView, setActiveView] = useState<CrmWorkspace>("dashboard");
  const [campaignTab, setCampaignTab] = useState<CrmCampaignTab>("lists");
  const [showImportForm, setShowImportForm] = useState(false);
  const [campaignStartListId, setCampaignStartListId] = useState<string | null>(null);
  const [campaignStartTopic, setCampaignStartTopic] = useState("");
  const [campaignStartError, setCampaignStartError] = useState("");
  const [campaignStartLeads, setCampaignStartLeads] = useState<Lead[]>([]);
  const [campaignContactSelections, setCampaignContactSelections] = useState<Record<string, string[]>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [detailTab, setDetailTab] = useState<"overview" | "products" | "tasks" | "history" | "communication" | "crm">("overview");
  const [selectedLead, setSelectedLead] = useState<DashboardData["leads"][number] | null>(null);
  const [selectedHistory, setSelectedHistory] = useState<Partial<Record<HistoryCategory, string[]>>>({});
  const [selectedReport, setSelectedReport] = useState<DashboardData["reports"][number] | null>(null);
  const [reportTranscript, setReportTranscript] = useState<Array<{ speaker: string; text: string; latencyMs?: number }>>([]);
  const [reportTranscriptLoading, setReportTranscriptLoading] = useState(false);
  const [reportTranscriptError, setReportTranscriptError] = useState("");
  const [filterStatus, setFilterStatus] = useState<string>("");
  const [filterTopic, setFilterTopic] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState("");
  const [filterOwner, setFilterOwner] = useState<"" | "BarmeniaGothaer" | "Agentur-Duic">("");
  const [filterCustomerKind, setFilterCustomerKind] = useState<"" | "privat" | "firma">("");
  const [filterContact, setFilterContact] = useState<"" | "mitEmail" | "ohneEmail" | "mitTelefon">("");
  const [filterCampaignListId, setFilterCampaignListId] = useState("");
  const [crmSavedViews, setCrmSavedViews] = useState<CrmSavedView[]>([]);
  const [crmViewNameDraft, setCrmViewNameDraft] = useState("");
  const [crmPrefsReady, setCrmPrefsReady] = useState(false);
  const [leadNoteDraft, setLeadNoteDraft] = useState("");
  const [pendingNoteRequest, setPendingNoteRequest] = useState<{ leadId: string; noteId: string; text: string } | null>(null);
  const [leadDetailsDraft, setLeadDetailsDraft] = useState<LeadDetailsDraft | null>(null);
  const [crmSyncPendingRequest, setCrmSyncPendingRequest] = useState<{ eventId: string; updatesKey: string } | null>(null);
  const [crmSyncing, setCrmSyncing] = useState(false);
  const [productDrafts, setProductDrafts] = useState<LeadProductDetail[]>([]);
  const [offerDrafts, setOfferDrafts] = useState<LeadOfferDetail[]>([]);
  const [newProductDraft, setNewProductDraft] = useState(EMPTY_PRODUCT_DRAFT);
  const [newOfferDraft, setNewOfferDraft] = useState({
    category: "", label: "", premium: "", paymentMethod: "monatlich", valuationSum: "",
    expectedUnits: "", expectedCommissionEUR: "", startDate: "", endDate: "",
    status: "open" as "open" | "accepted" | "policied" | "rejected",
  });
  const [showProductModal, setShowProductModal] = useState(false);
  const [showOfferModal, setShowOfferModal] = useState(false);
  const [editingProductIndex, setEditingProductIndex] = useState<number | null>(null);
  const [editingOfferIndex, setEditingOfferIndex] = useState<number | null>(null);
  const [documentTarget, setDocumentTarget] = useState<{ leadId: string; kind: "product" | "offer"; itemId: string; label: string } | null>(null);
  const [documentInfo, setDocumentInfo] = useState<{ exists: boolean; fileName?: string } | null>(null);
  const [documentFile, setDocumentFile] = useState<File | null>(null);
  const [documentError, setDocumentError] = useState("");
  const [documentBusy, setDocumentBusy] = useState(false);
  const [leadTaskAssignee, setLeadTaskAssignee] = useState<"user" | "gloria">("user");
  const [leadTaskTitleDraft, setLeadTaskTitleDraft] = useState("");
  const [leadTaskDueAtDraft, setLeadTaskDueAtDraft] = useState("");
  const [outlookSubjectDraft, setOutlookSubjectDraft] = useState("");
  const [outlookBodyDraft, setOutlookBodyDraft] = useState("");
  const [outlookToDraft, setOutlookToDraft] = useState("");
  const [selectedLeadIds, setSelectedLeadIds] = useState<string[]>([]);
  const [contactSort, setContactSort] = useState<{ column: ContactSortColumn; direction: "asc" | "desc" } | null>(null);
  const [showAddCustomerForm, setShowAddCustomerForm] = useState(false);
  const [showCustomerImportForm, setShowCustomerImportForm] = useState(false);
  const [customerImportFile, setCustomerImportFile] = useState<File | null>(null);
  const [addCustomerDraft, setAddCustomerDraft] = useState<ManualCustomerDraft>({
    customerKind: "firma",
    company: "",
    contactName: "",
    phone: "",
    directDial: "",
    email: "",
    website: "",
    industry: "",
    addressStreet: "",
    addressPostalCode: "",
    addressCity: "",
    addressCountry: "DE",
    birthDate: "",
    registryNumber: "",
    registryCourt: "",
    foundedYear: "",
    employeeCount: "",
    vatId: "",
    owner: "Agentur-Duic",
    note: "",
  });

  // Import & Campaign State
  const [csvText, setCsvText] = useState(SAMPLE_CSV);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importListName, setImportListName] = useState("");
  const [importTopic, setImportTopic] = useState<Topic | "">(TOPICS[0]);
  const [campaignLists, setCampaignLists] = useState<CampaignListSummary[]>([]);
  const [firmLists, setFirmLists] = useState<FirmListSummary[]>([]);
  const [runningListIds, setRunningListIds] = useState<string[]>([]);
  const [enrichmentDialogList, setEnrichmentDialogList] = useState<FirmListSummary | null>(null);
  const [enrichmentProgress, setEnrichmentProgress] = useState<EnrichmentProgress | null>(null);
  const [enrichmentAnalysisLoading, setEnrichmentAnalysisLoading] = useState("");
  const [selectedEnrichmentFields, setSelectedEnrichmentFields] = useState<CrmEnrichmentField[]>([]);

  // Calendar State
  const [reschedulingEntry, setReschedulingEntry] = useState<CrmCalendarEntry | null>(null);
  const [rescheduleAt, setRescheduleAt] = useState("");
  const crmPrefsLastSavedKeyRef = useRef("");
  const crmPrefsAbortRef = useRef<AbortController | null>(null);
  const contactPanelRef = useRef<HTMLDivElement | null>(null);
  const rescheduleDialogRef = useRef<HTMLFormElement | null>(null);
  const reportPanelRef = useRef<HTMLDivElement | null>(null);
  const selectedLeadId = selectedLead?.id;
  const selectedReportId = selectedReport?.id;
  const reschedulingEntryId = reschedulingEntry?.id;

  useEffect(() => {
    if (!selectedLeadId && !selectedReportId && !reschedulingEntryId) return;
    const panel = reschedulingEntryId ? rescheduleDialogRef.current : selectedReportId ? reportPanelRef.current : contactPanelRef.current;
    if (!panel) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    const focusableElements = () => [...panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex="0"]',
    )].filter((element) => element.getClientRects().length > 0);
    document.body.style.overflow = "hidden";
    (focusableElements()[0] || panel).focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (reschedulingEntryId) setReschedulingEntry(null);
        else if (selectedReportId) setSelectedReport(null);
        else setSelectedLead(null);
      } else if (event.key === "Tab") {
        const elements = focusableElements();
        const first = elements[0] || panel;
        const last = elements.at(-1) || panel;
        if (!panel.contains(document.activeElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [selectedLeadId, selectedReportId, reschedulingEntryId]);

  useEffect(() => {
    setReportTranscript(parseReportTranscriptFallback(selectedReport?.summary || ""));
    setReportTranscriptError("");
    setReportTranscriptLoading(false);
    if (!selectedReport?.callSid) return;
    const controller = new AbortController();
    setReportTranscriptLoading(true);
    void fetch(`/api/reports/transcript?callSid=${encodeURIComponent(selectedReport.callSid)}`, {
      credentials: "include", signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error(`Gesprächsprotokoll konnte nicht geladen werden (HTTP ${response.status}).`);
      const payload = await response.json() as { events?: typeof reportTranscript };
      if (!controller.signal.aborted && payload.events?.length) setReportTranscript(payload.events);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setReportTranscriptError(error instanceof Error ? error.message : "Gesprächsprotokoll konnte nicht geladen werden.");
    }).finally(() => {
      if (!controller.signal.aborted) setReportTranscriptLoading(false);
    });
    return () => controller.abort();
  }, [selectedReport?.callSid, selectedReport?.summary]);

  // Computed Values
  const calendarEntries = useMemo(() => buildCrmCalendarEntries(data.leads, data.reports), [data.leads, data.reports]);
  const callbacks = useMemo(() => calendarEntries.filter((entry) => entry.kind === "callback"), [calendarEntries]);
  const companyCustomers = useMemo(() => getCrmWorkspaceLeads(data.leads, "companies"), [data.leads]);
  const isFirmListContacts = activeView === "campaigns" && Boolean(filterCampaignListId) && (
    filterCampaignListId.startsWith("crm-search-")
    || campaignLists.some((list) => list.listId === filterCampaignListId && Boolean(list.sourceListId))
  );
  const isFirmListLeadOrRun = (lead: Lead) => isCrmFirmListLead(lead)
    || campaignLists.some((list) => list.listId === lead.listId && Boolean(list.sourceListId));
  const importedLists = useMemo(() => campaignLists.filter((list) =>
    !list.listName.toLowerCase().includes("manuell hinzugefügt"),
  ), [campaignLists]);
  const sharedCalendarEntries = useMemo(() => currentUser ? buildUnifiedCalendarEntries(calendarData, currentUser.id) : [], [calendarData, currentUser]);

  const leadAmpelById = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getLeadStatus>>();
    for (const lead of data.leads || []) {
      const leadReports = (data.reports || []).filter((r) => reportMatchesLead(r, lead));
      map.set(lead.id, getLeadStatus(lead, leadReports));
    }
    return map;
  }, [data.leads, data.reports]);

  const filteredLeads = useMemo(() => {
    let leads = activeView === "campaigns" && filterCampaignListId
      ? (data.leads || []).filter((lead) => lead.listId === filterCampaignListId)
      : getCrmWorkspaceLeads(data.leads || [], activeView);
    if (filterStatus) {
      leads = leads.filter((l) => l.status === filterStatus);
    }
    if (filterTopic && !isFirmListContacts && activeView !== "companies") {
      leads = leads.filter((l) => l.topic === filterTopic);
    }
    if (currentUser?.role === "master" && filterOwner) {
      leads = leads.filter((l) => (l.customerOwner || "") === filterOwner);
    }
    if (filterCustomerKind && (activeView === "companies" || activeView === "private")) {
      leads = leads.filter((l) => (l.customerKind || "") === filterCustomerKind);
    }
    if (filterContact === "mitEmail") {
      leads = leads.filter((l) => Boolean((l.email || "").trim()));
    }
    if (filterContact === "ohneEmail") {
      leads = leads.filter((l) => !(l.email || "").trim());
    }
    if (filterContact === "mitTelefon") {
      leads = leads.filter((l) => Boolean((l.phone || l.directDial || "").trim()));
    }
    if (activeView === "campaigns" && filterCampaignListId) {
      leads = leads.filter((l) => (l.listId || "legacy") === filterCampaignListId);
    }
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      leads = leads.filter((l) =>
        l.company.toLowerCase().includes(q) ||
        (l.contactName || "").toLowerCase().includes(q) ||
        (l.phone || "").includes(q) ||
        (l.email || "").toLowerCase().includes(q)
      );
    }
    return leads;
  }, [activeView, data.leads, filterStatus, filterTopic, filterOwner, filterCustomerKind, filterContact, filterCampaignListId, searchQuery, isFirmListContacts, currentUser?.role]);

  const appointmentProspects = useMemo(() => {
    const appointments = new Map<string, { lead: Lead; appointmentAt: string }>();
    for (const report of data.reports || []) {
      if (report.outcome !== "Termin" || !report.appointmentAt) continue;
      const lead = report.leadId
        ? (data.leads || []).find((candidate) => candidate.id === report.leadId)
        : (data.leads || []).find((candidate) => reportMatchesLead(report, candidate));
      if (!lead || isLeadCustomer(lead)) continue;
      const previous = appointments.get(lead.id);
      if (!previous || Date.parse(report.appointmentAt) > Date.parse(previous.appointmentAt)) {
        appointments.set(lead.id, { lead, appointmentAt: report.appointmentAt });
      }
    }
    return [...appointments.values()].sort((a, b) => Date.parse(a.appointmentAt) - Date.parse(b.appointmentAt));
  }, [data.leads, data.reports]);

  const reportingStats = useMemo(() => {
    const reports = data.reports || [];
    const total = reports.length;
    const appointments = reports.filter((r) => r.outcome === "Termin").length;
    const rejections = reports.filter((r) => r.outcome === "Absage").length;
    const callbacks = reports.filter((r) => r.outcome === "Wiedervorlage").length;
    const contactRate = total > 0 ? Math.round(((appointments + rejections + callbacks) / total) * 100) : 0;
    const appointmentRate = (appointments + rejections + callbacks) > 0 ? Math.round((appointments / (appointments + rejections + callbacks)) * 100) : 0;

    return { total, appointments, rejections, callbacks, contactRate, appointmentRate };
  }, [data.reports]);

  const activeCrmTab = activeView === "campaigns" && campaignTab === "followups" ? "callbacks" : "customers";

  const selectedVisibleLeadIds = filteredLeads.filter((lead) => selectedLeadIds.includes(lead.id)).map((lead) => lead.id);
  const allFilteredSelected = filteredLeads.length > 0 && selectedVisibleLeadIds.length === filteredLeads.length;
  function navigateWorkspace(workspace: CrmWorkspace, tab: CrmCampaignTab = "lists") {
    setActiveView(workspace);
    setCampaignTab(tab);
    setSearchQuery("");
    setFilterStatus("");
    setFilterTopic("");
    setFilterOwner("");
    setFilterCustomerKind("");
    setFilterContact("");
    setFilterCampaignListId("");
    setSelectedLeadIds([]);
    setShowAddCustomerForm(false);
    setSelectedLead(null);
    setSelectedReport(null);
    if (workspace === "companies") {
      setAddCustomerDraft((current) => ({
        ...current,
        company: "", contactName: "",
      }));
    }
  }

  function navigateGlobalView(view: GloriaAppView) {
    if (view === "crm") return;
    window.location.assign(view === "overview" ? "/" : `/?view=${view}`);
  }

  function withAppShell(content: ReactNode) {
    if (embedded) return content;
    const titles: Record<CrmWorkspace, string> = {
      dashboard: "CRM-Übersicht",
      campaigns: "Kampagnen",
      companies: "Kunden",
      private: "Kunden",
      calendar: "Kalender",
      profile: "Profil & CRM-Verbindung",
    };
    const notes: Record<CrmWorkspace, string> = {
      dashboard: "Tagesüberblick und nächste Aufgaben.",
      campaigns: "Kampagnenlisten, Interessenten und Follow-ups verwalten.",
      companies: "Firmen- und Privatkunden, Ansprechpartner und Kundenakten verwalten.",
      private: "Firmen- und Privatkunden, Ansprechpartner und Kundenakten verwalten.",
      calendar: "Termine, Wiedervorlagen und Sperrzeiten verwalten.",
      profile: "CRM-Verbindung und Kontoeinstellungen verwalten.",
    };
    return (
      <GloriaAppShell
        activeView="crm"
        title={titles[activeView]}
        note={notes[activeView]}
        loading={loading}
        user={currentUser || undefined}
        onNavigate={navigateGlobalView}
      >
        {content}
      </GloriaAppShell>
    );
  }

  const loadCrmPreferences = useCallback(async () => {
    try {
      const [viewsRes, prefsRes] = await Promise.all([
        fetch("/api/crm/views", { credentials: "include", cache: "no-store" }),
        fetch("/api/crm/preferences", { credentials: "include", cache: "no-store" }),
      ]);

      const viewsPayload = (await viewsRes.json().catch(() => ({}))) as { views?: CrmSavedView[] };
      if (viewsRes.ok) {
        setCrmSavedViews(Array.isArray(viewsPayload.views) ? viewsPayload.views.slice(0, 20) : []);
      }

      const prefsPayload = (await prefsRes.json().catch(() => ({}))) as { preferences?: CrmUiPreferences };
      if (prefsRes.ok && prefsPayload.preferences) {
        const prefs = prefsPayload.preferences;
        if (typeof prefs.crmSearch === "string") setSearchQuery(prefs.crmSearch);
        if (prefs.crmTypeFilter !== undefined) setFilterOwner(prefs.crmTypeFilter || "");
        if (prefs.crmCustomerKindFilter !== undefined) setFilterCustomerKind(prefs.crmCustomerKindFilter || "");
        if (prefs.crmContactFilter !== undefined) setFilterContact(prefs.crmContactFilter || "");
        if (prefs.crmWorkspace) setActiveView(prefs.crmWorkspace === "private" ? "companies" : prefs.crmWorkspace);
        if (prefs.crmCampaignTab) setCampaignTab(prefs.crmCampaignTab);
        crmPrefsLastSavedKeyRef.current = JSON.stringify({
          crmTab: prefs.crmTab || "customers",
          crmWorkspace: prefs.crmWorkspace || "dashboard",
          crmCampaignTab: prefs.crmCampaignTab || "lists",
          crmSearch: prefs.crmSearch || "",
          crmTypeFilter: prefs.crmTypeFilter || "",
          crmCustomerKindFilter: prefs.crmCustomerKindFilter || "",
          crmContactFilter: prefs.crmContactFilter || "",
        });
      }
    } catch {
      // Preference sync is optional for this CRM view.
    } finally {
      setCrmPrefsReady(true);
    }
  }, []);

  async function persistCrmSavedViews(nextViews: CrmSavedView[]) {
    const response = await fetch("/api/crm/views", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ views: nextViews.slice(0, 20) }),
    });
    const payload = (await response.json().catch(() => ({}))) as { error?: string; views?: CrmSavedView[] };
    if (!response.ok) {
      throw new Error(payload.error || "CRM-Ansichten konnten nicht gespeichert werden.");
    }
    return Array.isArray(payload.views) ? payload.views.slice(0, 20) : nextViews.slice(0, 20);
  }

  async function persistCrmUiPreferences(nextPreferences: CrmUiPreferences, signal?: AbortSignal): Promise<boolean> {
    try {
      const response = await fetch("/api/crm/preferences", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ preferences: nextPreferences }),
        signal,
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        throw new Error(payload.error || "CRM-Layout konnte nicht gespeichert werden.");
      }
      return true;
    } catch (error) {
      if (signal?.aborted || error instanceof TypeError) {
        return false;
      }
      throw error;
    }
  }

  async function saveCurrentCrmSearch() {
    const name = crmViewNameDraft.trim() || `Suche ${new Date().toLocaleDateString("de-DE")}`;
    const entry: CrmSavedView = {
      id: `view-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      search: searchQuery,
      owner: currentUser?.role === "master" ? filterOwner : "",
      customerKind: filterCustomerKind,
      pipelineStage: "",
      contactFilter: filterContact,
      createdAt: new Date().toISOString(),
    };
    const nextViews = [entry, ...crmSavedViews.filter((view) => view.name !== name)].slice(0, 20);
    try {
      const persisted = await persistCrmSavedViews(nextViews);
      setCrmSavedViews(persisted);
      setCrmViewNameDraft("");
      setNotice(`Suche "${name}" gespeichert.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Suche konnte nicht gespeichert werden.");
    }
  }

  function applySavedView(view: CrmSavedView) {
    setSearchQuery(view.search || "");
    setFilterOwner(view.owner || "");
    setFilterCustomerKind(view.customerKind || "");
    setFilterContact(view.contactFilter || "");
    setNotice(`Suche "${view.name}" geladen.`);
  }

  const reloadLiveData = useCallback(async () => {
    const [dataRes, listsRes] = await Promise.all([
      fetch("/api/reports", { credentials: "include", cache: "no-store" }),
      fetch("/api/campaigns/lists", { credentials: "include", cache: "no-store" }),
    ]);
    if (!dataRes.ok) throw new Error(`CRM-Daten konnten nicht geladen werden (HTTP ${dataRes.status}).`);
    const payload = await dataRes.json() as DashboardData & { degraded?: boolean };
    if (payload.degraded) throw new Error("CRM-Daten sind momentan nicht vollständig verfügbar. Bitte erneut aktualisieren.");
    if (!listsRes.ok) throw new Error(`Firmenlisten konnten nicht geladen werden (HTTP ${listsRes.status}).`);
    const listsPayload = await listsRes.json() as { lists?: CampaignListSummary[]; firmLists?: FirmListSummary[] };
    setCalendarData(payload);
    setData(getCallWorkspaceData(payload, "crm"));
    setCampaignLists(listsPayload.lists || []);
    setFirmLists(listsPayload.firmLists || []);
    return payload;
  }, []);

  async function refreshCrm() {
    setRefreshing(true);
    try {
      await reloadLiveData();
      setNotice("✓ CRM und Firmenlisten aktualisiert.");
    } catch (error) {
      setNotice(`✗ ${error instanceof Error ? error.message : "CRM konnte nicht aktualisiert werden."}`);
    } finally {
      setRefreshing(false);
    }
  }

  function toggleLeadSelection(leadId: string, enabled: boolean) {
    setSelectedLeadIds((current) => {
      if (enabled) {
        return current.includes(leadId) ? current : [...current, leadId];
      }
      return current.filter((id) => id !== leadId);
    });
  }

  function toggleSelectAllFiltered(enabled: boolean) {
    if (!enabled) {
      const filteredSet = new Set(filteredLeads.map((lead) => lead.id));
      setSelectedLeadIds((current) => current.filter((id) => !filteredSet.has(id)));
      return;
    }
    const filteredIds = filteredLeads.map((lead) => lead.id);
    setSelectedLeadIds((current) => [...new Set([...current, ...filteredIds])]);
  }

  async function handleDeleteLeads(leadIds: string[]) {
    if (leadIds.length === 0) return;
    setBusy(true);
    try {
      const res = await fetch("/api/campaigns/lists", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete_leads", leadIds }),
      });
      const payload = (await res.json().catch(() => ({}))) as { error?: string; removed?: number };
      if (!res.ok) {
        throw new Error(payload.error || "Kontakte konnten nicht gelöscht werden.");
      }
      setSelectedLeadIds((current) => current.filter((id) => !leadIds.includes(id)));
      if (selectedLead && leadIds.includes(selectedLead.id)) {
        setSelectedLead(null);
      }
      await reloadLiveData();
      setNotice(`✓ ${payload.removed ?? leadIds.length} Kontakt(e) gelöscht`);
    } catch (error) {
      setNotice(`✗ Fehler: ${error instanceof Error ? error.message : "Unbekannt"}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteSelectedCustomers() {
    if (selectedVisibleLeadIds.length === 0) return;
    if (!confirm(`${selectedVisibleLeadIds.length} ausgewählte Firmen/Kontakte aus der aktuellen Ansicht wirklich in Gloria löschen? Die Firmendatenbank und bestehende Gesprächsreports bleiben unverändert.`)) {
      return;
    }
    await handleDeleteLeads(selectedVisibleLeadIds);
  }

  function handleExportSelectedCustomers() {
    const selected = filteredLeads.filter((lead) => selectedLeadIds.includes(lead.id));
    if (selected.length === 0) {
      setNotice("Bitte zuerst Kontakte auswählen.");
      return;
    }

    const header = [
      "customerOwner",
      "customerKind",
      "company",
      "contactName",
      "phone",
      "email",
      "topic",
      "status",
      "nextCallAt",
      "note",
    ].join(",");

    const rows = selected.map((lead) => [
      escapeCsvCell(currentUser?.role === "master" ? lead.customerOwner : "EIGENE"),
      escapeCsvCell(lead.customerKind),
      escapeCsvCell(lead.company),
      escapeCsvCell(lead.contactGroupNames || lead.contactName),
      escapeCsvCell(lead.phone || lead.directDial),
      escapeCsvCell(lead.email),
      escapeCsvCell(lead.topic),
      escapeCsvCell(lead.status),
      escapeCsvCell(lead.nextCallAt),
      escapeCsvCell(lead.note),
    ].join(","));

    const csv = `${header}\n${rows.join("\n")}`;
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `crm-export-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    setNotice(`✓ ${selected.length} Kontakt(e) exportiert`);
  }

  async function handleAddCustomerManually() {
    const draft = addCustomerDraft;
    if (!draft.company.trim()) {
      setNotice("Der Firmen- oder Kundenname ist ein Pflichtfeld.");
      return;
    }

    const listName = currentUser?.role === "master" ? `${draft.owner} | Manuell hinzugefügt` : "Manuell hinzugefügt";
    const header = "customerOwner,customerKind,company,contactName,phone,directDial,email,website,industry,addressStreet,addressPostalCode,addressCity,addressCountry,birthDate,registryNumber,registryCourt,foundedYear,employeeCount,vatId,note";
    const row = [
      escapeCsvCell(currentUser?.role === "master" ? draft.owner : "EIGENE"),
      escapeCsvCell(draft.customerKind),
      escapeCsvCell(draft.company),
      escapeCsvCell(draft.customerKind === "privat" ? draft.company : draft.contactName),
      escapeCsvCell(draft.phone),
      escapeCsvCell(draft.directDial),
      escapeCsvCell(draft.email),
      escapeCsvCell(draft.website),
      escapeCsvCell(draft.industry),
      escapeCsvCell(draft.addressStreet),
      escapeCsvCell(draft.addressPostalCode),
      escapeCsvCell(draft.addressCity),
      escapeCsvCell(draft.addressCountry),
      escapeCsvCell(draft.birthDate),
      escapeCsvCell(draft.registryNumber),
      escapeCsvCell(draft.registryCourt),
      escapeCsvCell(draft.foundedYear),
      escapeCsvCell(draft.employeeCount),
      escapeCsvCell(draft.vatId),
      escapeCsvCell(draft.note),
    ].join(",");

    setBusy(true);
    try {
      const res = await fetch("/api/campaigns/import", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csvText: `${header}\n${row}`, listName, lifecycle: "customer" }),
      });
      const payload = (await res.json().catch(() => ({}))) as { error?: string; imported?: number };
      if (!res.ok) {
        throw new Error(payload.error || "Kunde konnte nicht angelegt werden.");
      }
      await reloadLiveData();
      setShowAddCustomerForm(false);
      setAddCustomerDraft({
        customerKind: "firma",
        company: "",
        contactName: "",
        phone: "",
        directDial: "",
        email: "",
        website: "",
        industry: "",
        addressStreet: "",
        addressPostalCode: "",
        addressCity: "",
        addressCountry: "DE",
        birthDate: "",
        registryNumber: "",
        registryCourt: "",
        foundedYear: "",
        employeeCount: "",
        vatId: "",
        owner: "Agentur-Duic",
        note: "",
      });
      setNotice(`✓ Kunde angelegt (${payload.imported ?? 1} Datensatz)`);
    } catch (error) {
      setNotice(`✗ Fehler: ${error instanceof Error ? error.message : "Unbekannt"}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleCustomerImport() {
    if (!customerImportFile) {
      setNotice("Bitte zuerst eine Excel- oder CSV-Datei auswählen.");
      return;
    }

    const formData = new FormData();
    formData.set("file", customerImportFile);
    formData.set("listName", "CRM-Kundenimport");
    formData.set("lifecycle", "customer");
    setBusy(true);

    try {
      const response = await fetch("/api/campaigns/import", {
        method: "POST",
        credentials: "include",
        body: formData,
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; imported?: number };
      if (!response.ok) {
        throw new Error(payload.error || "Kunden konnten nicht importiert werden.");
      }

      await reloadLiveData();
      setCustomerImportFile(null);
      setShowCustomerImportForm(false);
      setNotice(`✓ ${payload.imported ?? 0} Kunde(n) aus der Datei importiert.`);
    } catch (error) {
      setNotice(`✗ ${error instanceof Error ? error.message : "Kundenimport fehlgeschlagen."}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleCompleteCallback(entry: CrmCalendarEntry) {
    const lead = data.leads.find((candidate) => candidate.id === entry.leadId);
    if (!lead) {
      setNotice("Kein passender Lead zur Wiedervorlage gefunden.");
      return;
    }

    setBusy(true);
    try {
      await saveCalendarCallback(entry, lead);
      await reloadLiveData();
      setNotice("✓ Wiedervorlage als erledigt markiert");
    } catch (error) {
      setNotice(`✗ Fehler: ${error instanceof Error ? error.message : "Unbekannt"}`);
    } finally {
      setBusy(false);
    }
  }

  function openReschedule(entry: CrmCalendarEntry) {
    const date = new Date(entry.at);
    setRescheduleAt(`${toDateKey(date)}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`);
    setReschedulingEntry(entry);
  }

  async function handleRescheduleCallback() {
    if (!reschedulingEntry) return;
    const entry = reschedulingEntry;
    const lead = data.leads.find((candidate) => candidate.id === entry.leadId);
    if (!lead) {
      setNotice("Kein passender Lead zur Wiedervorlage gefunden.");
      return;
    }

    const parsed = new Date(rescheduleAt);
    if (Number.isNaN(parsed.getTime())) {
      setNotice("Ungültiges Datum für die Wiedervorlage.");
      return;
    }

    setBusy(true);
    try {
      await saveCalendarCallback(entry, lead, parsed.toISOString());
      await reloadLiveData();
      setReschedulingEntry(null);
      setNotice("✓ Wiedervorlage verschoben");
    } catch (error) {
      setNotice(`✗ Fehler: ${error instanceof Error ? error.message : "Unbekannt"}`);
    } finally {
      setBusy(false);
    }
  }

  // API Functions
  const handleFileImport = useCallback(async () => {
    if (!importFile || !importListName.trim()) return;
    setBusy(true);
    try {
      const formData = new FormData();
      formData.append("file", importFile);
      formData.append("listName", importListName);
      if (importTopic) formData.append("topic", importTopic);

      const res = await fetch("/api/campaigns/import", {
        method: "POST",
        credentials: "include",
        body: formData,
      });

      if (!res.ok) throw new Error("Import fehlgeschlagen");
      
      const result = await res.json();
      setNotice(`✓ ${result.imported || 0} Kontakte importiert`);
      setImportFile(null);
      setImportListName("");
      
      // Reload data
      await reloadLiveData();
    } catch (error) {
      setNotice(`✗ Import-Fehler: ${error instanceof Error ? error.message : "Unbekannt"}`);
    } finally {
      setBusy(false);
    }
  }, [importFile, importListName, importTopic, reloadLiveData]);

  const handleSaveNote = useCallback(async (leadId: string, note: string) => {
    if (!selectedLead) return;
    if (!note.trim()) {
      setNotice("✗ Bitte zuerst eine Notiz eingeben.");
      return;
    }
    setBusy(true);
    const text = note.trim();
    const pending = pendingNoteRequest?.leadId === leadId && pendingNoteRequest.text === text
      ? pendingNoteRequest
      : { leadId, noteId: `gloria-note-${crypto.randomUUID()}`, text };
    setPendingNoteRequest(pending);
    try {
      const res = await fetch("/api/campaigns/lists", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "add_lead_note", leadId, note: text, noteId: pending.noteId }),
      });
      const payload = (await res.json().catch(() => ({}))) as { error?: string; lead?: DashboardData["leads"][number] };
      if (!res.ok || !payload.lead) {
        throw new Error(payload.error || "Notiz konnte nicht gespeichert werden.");
      }
      const updatedLead = payload.lead;
      setData((current) => ({
        ...current,
        leads: current.leads.map((lead) => lead.id === updatedLead.id ? updatedLead : lead),
      }));
      setSelectedLead(updatedLead);
      setLeadNoteDraft("");
      setPendingNoteRequest(null);
      setNotice("✓ Notiz gespeichert");
    } catch (error) {
      setNotice(`✗ Fehler: ${error instanceof Error ? error.message : "Unbekannt"}`);
    } finally {
      setBusy(false);
    }
  }, [pendingNoteRequest, selectedLead]);

  const updateSelectedLead = useCallback(async (updates: Partial<Lead>, successMessage: string) => {
    if (!selectedLead) return false;
    setBusy(true);
    try {
      const res = await fetch("/api/campaigns/lists", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "update_lead_details", leadId: selectedLead.id, updates }),
      });
      const payload = (await res.json().catch(() => ({}))) as { error?: string; lead?: Lead };
      if (!res.ok || !payload.lead) throw new Error(payload.error || "Änderungen konnten nicht gespeichert werden.");
      setData((current) => ({ ...current, leads: current.leads.map((lead) => lead.id === payload.lead!.id ? payload.lead! : lead) }));
      setSelectedLead(payload.lead);
      setNotice(`✓ ${successMessage}`);
      return true;
    } catch (error) {
      setNotice(`✗ Fehler: ${error instanceof Error ? error.message : "Unbekannt"}`);
      return false;
    } finally {
      setBusy(false);
    }
  }, [selectedLead]);

  async function openDocument(kind: "product" | "offer", itemId: string, label: string) {
    if (!selectedLead) return;
    const savedItems = kind === "product" ? selectedLead.productDetails : selectedLead.offers;
    if (!savedItems?.some((item) => item.id === itemId)) {
      const updates = kind === "product"
        ? { productDetails: productDrafts, products: productDrafts.map((product) => product.label) }
        : { offers: offerDrafts };
      const saved = await updateSelectedLead(updates, kind === "product" ? "Produkt übernommen" : "Angebot übernommen");
      if (!saved) return;
    }
    setDocumentInfo(null);
    setDocumentFile(null);
    setDocumentError("");
    setDocumentTarget({ leadId: selectedLead.id, kind, itemId, label });
  }

  useEffect(() => {
    if (!documentTarget) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ leadId: documentTarget.leadId, kind: documentTarget.kind, itemId: documentTarget.itemId, metadata: "1" });
    fetch(`/api/crm/document?${params}`, { credentials: "include", cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const payload = await response.json() as { exists?: boolean; fileName?: string; error?: string };
        if (!response.ok || typeof payload.exists !== "boolean") throw new Error(payload.error || "Dokumentstatus konnte nicht geladen werden.");
        if (!controller.signal.aborted) setDocumentInfo({ exists: payload.exists, fileName: payload.fileName });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setDocumentError(error instanceof Error ? error.message : "Dokumentstatus konnte nicht geladen werden.");
      });
    return () => controller.abort();
  }, [documentTarget]);

  async function saveDocument() {
    if (!documentTarget || !documentFile) return;
    setDocumentBusy(true);
    setDocumentError("");
    try {
      const form = new FormData();
      form.set("leadId", documentTarget.leadId);
      form.set("kind", documentTarget.kind);
      form.set("itemId", documentTarget.itemId);
      form.set("file", documentFile);
      const response = await fetch("/api/crm/document", { method: "POST", credentials: "include", body: form });
      const payload = await response.json() as { exists?: boolean; fileName?: string; error?: string };
      if (!response.ok || !payload.exists) throw new Error(payload.error || "PDF konnte nicht gespeichert werden.");
      setDocumentInfo({ exists: true, fileName: payload.fileName });
      setDocumentFile(null);
      setNotice("✓ PDF gespeichert.");
    } catch (error) {
      setDocumentError(error instanceof Error ? error.message : "PDF konnte nicht gespeichert werden.");
    } finally {
      setDocumentBusy(false);
    }
  }

  async function deleteDocument() {
    if (!documentTarget || !confirm("Diese PDF unwiderruflich löschen?")) return;
    setDocumentBusy(true);
    setDocumentError("");
    try {
      const response = await fetch("/api/crm/document", {
        method: "DELETE", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leadId: documentTarget.leadId, kind: documentTarget.kind, itemId: documentTarget.itemId }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error || "PDF konnte nicht gelöscht werden.");
      setDocumentInfo({ exists: false });
      setNotice("✓ PDF gelöscht.");
    } catch (error) {
      setDocumentError(error instanceof Error ? error.message : "PDF konnte nicht gelöscht werden.");
    } finally {
      setDocumentBusy(false);
    }
  }

  const deleteHistoryEntries = useCallback(async (category: HistoryCategory, entries: HistoryEntry[]) => {
    if (!selectedLead || !entries.length) return;
    const reportCount = entries.filter((entry) => entry.kind === "report").length;
    const warning = reportCount
      ? " Anrufreports und zugehörige Aufzeichnungen werden auch aus anderen Ansichten gelöscht."
      : "";
    if (!confirm(`${entries.length} Eintrag/Einträge aus „${category}“ unwiderruflich löschen? Einträge mit mehreren Kategorien verschwinden überall.${warning}`)) return;
    setBusy(true);
    let deleted = 0;
    const forget = (key: string) => setSelectedHistory((current) => {
      const next = { ...current };
      for (const name of HISTORY_CATEGORIES) next[name] = (next[name] || []).filter((id) => id !== key);
      return next;
    });
    try {
      const activities = entries.filter((entry) => entry.kind === "activity").map((entry) => entry.activity.id);
      if (activities.length) {
        const response = await fetch("/api/campaigns/lists", {
          method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete_lead_activities", leadId: selectedLead.id, activityIds: activities }),
        });
        const payload = await response.json() as { error?: string; lead?: Lead };
        if (!response.ok || !payload.lead) throw new Error(payload.error || "Historieneinträge konnten nicht gelöscht werden.");
        const updatedLead = payload.lead;
        setData((current) => ({ ...current, leads: current.leads.map((lead) => lead.id === updatedLead.id ? updatedLead : lead) }));
        setSelectedLead((current) => current?.id === updatedLead.id ? updatedLead : current);
        activities.forEach((id) => forget(`activity:${id}`));
        deleted += activities.length;
      }
      for (const entry of entries) {
        if (entry.kind !== "report") continue;
        const response = await fetch(`/api/reports?reportId=${encodeURIComponent(entry.report.id)}`, { method: "DELETE", credentials: "include" });
        const payload = await response.json() as { error?: string };
        if (!response.ok) throw new Error(payload.error || "Anrufreport konnte nicht gelöscht werden.");
        const reportId = entry.report.id;
        setData((current) => ({ ...current, reports: current.reports.filter((report) => report.id !== reportId) }));
        setCalendarData((current) => ({ ...current, reports: current.reports.filter((report) => report.id !== reportId) }));
        forget(`report:${reportId}`);
        deleted++;
      }
      if (reportCount) await reloadLiveData();
      setNotice(`✓ ${deleted} Historieneintrag/Einträge gelöscht.`);
    } catch (error) {
      setNotice(`✗ ${deleted} Eintrag/Einträge gelöscht. ${error instanceof Error ? error.message : "Weitere Einträge konnten nicht gelöscht werden."}`);
    } finally {
      setBusy(false);
    }
  }, [selectedLead, reloadLiveData]);

  const saveLeadStammdaten = useCallback(() => {
    if (!leadDetailsDraft) return;
    if (selectedLead && isLeadCustomer(selectedLead) && !leadDetailsDraft.company.trim()) {
      setNotice("✗ Kundenname ist ein Pflichtfeld.");
      return;
    }
    const foundedYear = leadDetailsDraft.foundedYear.trim() ? Number(leadDetailsDraft.foundedYear) : undefined;
    const employeeCount = leadDetailsDraft.employeeCount.trim() ? Number(leadDetailsDraft.employeeCount) : undefined;
    if (foundedYear !== undefined && (!Number.isSafeInteger(foundedYear) || foundedYear < 1)) {
      setNotice("✗ Gründungsjahr muss eine gültige Jahreszahl sein.");
      return;
    }
    if (employeeCount !== undefined && (!Number.isSafeInteger(employeeCount) || employeeCount < 0)) {
      setNotice("✗ Mitarbeiterzahl muss eine positive Ganzzahl sein.");
      return;
    }
    void updateSelectedLead({
      ...leadDetailsDraft,
      ...(selectedLead && isLeadCustomer(selectedLead) ? {
        contactNames: leadDetailsDraft.customerKind === "privat"
          ? [leadDetailsDraft.company.trim()].filter(Boolean)
          : leadDetailsDraft.contactName.split(/\s*\/\s*/).map((name) => name.trim()).filter(Boolean),
      } : {}),
      foundedYear,
      employeeCount,
      location: leadDetailsDraft.addressCity || "",
    }, "Stammdaten gespeichert");
  }, [leadDetailsDraft, selectedLead, updateSelectedLead]);

  const syncSelectedCompanyToCrm = useCallback(async () => {
    if (!selectedLead || !leadDetailsDraft || selectedLead.callSource !== "crm" || !Number.isSafeInteger(selectedLead.crmCompanyId)) {
      setNotice("✗ Dieser Kontakt ist keiner CRM-Firma zugeordnet.");
      return;
    }

    const data = selectedLead.crmCompanyData || {};
    let foundedYear: number | null;
    let employeeCount: number | null;
    try {
      foundedYear = leadDetailsDraft.foundedYear.trim() ? Number(leadDetailsDraft.foundedYear) : null;
      employeeCount = leadDetailsDraft.employeeCount.trim() ? Number(leadDetailsDraft.employeeCount) : null;
      if (foundedYear !== null && (!Number.isSafeInteger(foundedYear) || foundedYear < 1)) {
        throw new Error("Gründungsjahr muss eine gültige Jahreszahl sein.");
      }
      if (employeeCount !== null && (!Number.isSafeInteger(employeeCount) || employeeCount < 0)) {
        throw new Error("Mitarbeiterzahl muss eine positive Ganzzahl sein.");
      }
    } catch (error) {
      setNotice(`✗ ${error instanceof Error ? error.message : "Zahlenfeld ist ungültig."}`);
      return;
    }

    const values: Record<string, string | number | null> = {
      name: leadDetailsDraft.company.trim(),
      contact_person: (leadDetailsDraft.contactName || "").trim() || null,
      contact_birthdate: (leadDetailsDraft.birthDate || "").trim() || null,
      phone: (leadDetailsDraft.phone || "").trim() || null,
      email: (leadDetailsDraft.email || "").trim() || null,
      website: (leadDetailsDraft.website || "").trim() || null,
      industry: (leadDetailsDraft.industry || "").trim() || null,
      address: (leadDetailsDraft.address || "").trim() || null,
      street: (leadDetailsDraft.addressStreet || "").trim() || null,
      postal_code: (leadDetailsDraft.addressPostalCode || "").trim() || null,
      city: (leadDetailsDraft.addressCity || "").trim() || null,
      country: (leadDetailsDraft.addressCountry || "").trim() || null,
      registry_number: (leadDetailsDraft.registryNumber || "").trim() || null,
      registry_court: (leadDetailsDraft.registryCourt || "").trim() || null,
      founded_year: foundedYear,
      employee_count: employeeCount,
      vat_id: (leadDetailsDraft.vatId || "").trim() || null,
    };
    const original: Record<string, unknown> = {
      name: data.name ?? selectedLead.company,
      contact_person: data.contact_person ?? selectedLead.contactName,
      contact_birthdate: data.contact_birthdate ?? selectedLead.birthDate,
      phone: data.phone ?? selectedLead.phone,
      email: data.email ?? selectedLead.email,
      website: data.website ?? selectedLead.website,
      industry: data.industry ?? selectedLead.industry,
      address: data.address ?? selectedLead.address,
      street: data.street ?? selectedLead.addressStreet,
      postal_code: data.postal_code ?? selectedLead.addressPostalCode,
      city: data.city ?? selectedLead.addressCity,
      country: data.country ?? selectedLead.addressCountry,
      registry_number: data.registry_number ?? selectedLead.registryNumber,
      registry_court: data.registry_court ?? selectedLead.registryCourt,
      founded_year: data.founded_year ?? selectedLead.foundedYear,
      employee_count: data.employee_count ?? selectedLead.employeeCount,
      vat_id: data.vat_id ?? selectedLead.vatId,
    };
    const companyUpdates = Object.fromEntries(
      Object.entries(values).filter(([field, value]) => value !== (typeof original[field] === "string" ? original[field].trim() : null)),
    );
    if (Object.keys(companyUpdates).length === 0) {
      setNotice("Alle Firmendaten sind bereits mit dem CRM abgeglichen.");
      return;
    }

    setCrmSyncing(true);
    const updatesKey = JSON.stringify(companyUpdates);
    const eventId = crmSyncPendingRequest?.updatesKey === updatesKey
      ? crmSyncPendingRequest.eventId
      : `gloria-company-${crypto.randomUUID()}`;
    setCrmSyncPendingRequest({ eventId, updatesKey });
    try {
      const response = await fetch("/api/integrations/crm/company-sync", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leadId: selectedLead.id, eventId, companyUpdates }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; lead?: Lead };
      if (!response.ok || !payload.lead) {
        throw new Error(payload.error || "Firmendaten konnten nicht abgeglichen werden.");
      }
      setData((current) => ({ ...current, leads: current.leads.map((lead) => lead.id === payload.lead!.id ? payload.lead! : lead) }));
      setSelectedLead(payload.lead);
      setLeadDetailsDraft({
        ...leadDetailsDraft,
        company: payload.lead.company || "",
        contactName: payload.lead.contactName || "",
        phone: payload.lead.phone || "",
        directDial: payload.lead.directDial || "",
        email: payload.lead.email || "",
        birthDate: normalizeLeadBirthDate(payload.lead.birthDate) || payload.lead.birthDate || "",
        website: payload.lead.website || "",
        industry: payload.lead.industry || "",
        address: payload.lead.address || "",
        addressStreet: payload.lead.addressStreet || "",
        addressPostalCode: payload.lead.addressPostalCode || "",
        addressCity: payload.lead.addressCity || "",
        addressCountry: payload.lead.addressCountry || "",
        registryNumber: payload.lead.registryNumber || "",
        registryCourt: payload.lead.registryCourt || "",
        foundedYear: payload.lead.foundedYear === undefined ? "" : String(payload.lead.foundedYear),
        employeeCount: payload.lead.employeeCount === undefined ? "" : String(payload.lead.employeeCount),
        vatId: payload.lead.vatId || "",
        customerKind: payload.lead.customerKind,
        customerOwner: payload.lead.customerOwner,
      });
      setCrmSyncPendingRequest(null);
      setNotice("✓ Firmendaten wurden mit dem CRM abgeglichen.");
    } catch (error) {
      setNotice(`✗ ${error instanceof Error ? error.message : "Firmendaten konnten nicht abgeglichen werden."}`);
    } finally {
      setCrmSyncing(false);
    }
  }, [crmSyncPendingRequest, leadDetailsDraft, selectedLead]);

  const handleAddProduct = useCallback(() => {
    const category = newProductDraft.category.trim();
    const label = newProductDraft.label.trim();
    const premium = newProductDraft.premium.trim();
    if (!category || !label || !premium || !newProductDraft.paymentMethod) {
      setNotice("✗ Produktkategorie, Produktname, Beitrag und Zahlungsweise sind erforderlich.");
      return;
    }
    const parsedPremium = parseEuroAmount(premium);
    if (parsedPremium === undefined || parsedPremium <= 0) {
      setNotice("✗ Der Beitrag muss größer als 0 sein.");
      return;
    }
    if (newProductDraft.startDate && newProductDraft.endDate && newProductDraft.endDate < newProductDraft.startDate) {
      setNotice("✗ Der Ablauf muss nach dem Beginn liegen.");
      return;
    }
    const product: LeadProductDetail = {
      id: `product-${Date.now()}`,
      category,
      label,
      contractNumber: newProductDraft.contractNumber.trim() || undefined,
      premium,
      paymentMethod: newProductDraft.paymentMethod,
      startDate: newProductDraft.startDate || undefined,
      endDate: newProductDraft.endDate || undefined,
      insurer: newProductDraft.insurer.trim() || undefined,
      notes: newProductDraft.notes.trim() || undefined,
      applicationStatus: "active",
      createdAt: new Date().toISOString(),
    };
    const nextProducts = [...productDrafts, product];
    setProductDrafts(nextProducts);
    void updateSelectedLead({
      productDetails: nextProducts,
      products: nextProducts.map((entry) => entry.label),
    }, "Produkt hinzugefügt");
    setNewProductDraft(EMPTY_PRODUCT_DRAFT);
  }, [newProductDraft, productDrafts, updateSelectedLead]);

  const handleAddOffer = useCallback(() => {
    const offer: LeadOfferDetail = {
      id: `offer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      category: newOfferDraft.category.trim(),
      label: newOfferDraft.label.trim(),
      premium: newOfferDraft.premium.trim() || undefined,
      paymentMethod: newOfferDraft.paymentMethod,
      valuationSum: newOfferDraft.valuationSum.trim() || undefined,
      expectedUnits: newOfferDraft.expectedUnits === "" ? undefined : Number(newOfferDraft.expectedUnits),
      expectedCommissionEUR: newOfferDraft.expectedCommissionEUR === "" ? undefined : Number(newOfferDraft.expectedCommissionEUR),
      startDate: newOfferDraft.startDate || undefined,
      endDate: newOfferDraft.endDate || undefined,
      status: newOfferDraft.status,
      createdAt: new Date().toISOString(),
    };
    const nextOffers = [...offerDrafts, offer];
    const validationError = validateLeadOffers(nextOffers);
    if (validationError) {
      setNotice(`✗ ${validationError}`);
      return;
    }
    setOfferDrafts(nextOffers);
    void updateSelectedLead({ offers: nextOffers }, "Angebot hinzugefügt");
    setNewOfferDraft({
      category: "", label: "", premium: "", paymentMethod: "monatlich", valuationSum: "",
      expectedUnits: "", expectedCommissionEUR: "", startDate: "", endDate: "", status: "open",
    });
  }, [newOfferDraft, offerDrafts, updateSelectedLead]);

  const handleOpenProductModal = useCallback((index?: number) => {
    if (index !== undefined) {
      setEditingProductIndex(index);
      const product = productDrafts[index];
      setNewProductDraft({
        category: product.category || "",
        label: product.label || "",
        contractNumber: product.contractNumber || "",
        premium: product.premium || "",
        paymentMethod: product.paymentMethod || "monatlich",
        startDate: product.startDate || "",
        endDate: product.endDate || "",
        insurer: product.insurer || "",
        notes: product.notes || "",
        actualUnits: product.actualUnits === undefined ? "" : String(product.actualUnits),
        actualCommissionEUR: product.actualCommissionEUR === undefined ? "" : String(product.actualCommissionEUR),
      });
    } else {
      setEditingProductIndex(null);
      setNewProductDraft(EMPTY_PRODUCT_DRAFT);
    }
    setShowProductModal(true);
  }, [productDrafts]);

  const handleCloseProductModal = useCallback(() => {
    setShowProductModal(false);
    setEditingProductIndex(null);
    setNewProductDraft(EMPTY_PRODUCT_DRAFT);
  }, []);

  const handleSaveProductModal = useCallback(async () => {
    const category = newProductDraft.category.trim();
    const label = newProductDraft.label.trim();
    const premium = newProductDraft.premium.trim();
    if (!category || !label || !premium || !newProductDraft.paymentMethod) {
      setNotice("✗ Produktkategorie, Produktname, Beitrag und Zahlungsweise sind erforderlich.");
      return;
    }
    const parsedPremium = parseEuroAmount(premium);
    if (parsedPremium === undefined || parsedPremium <= 0) {
      setNotice("✗ Der Beitrag muss größer als 0 sein.");
      return;
    }
    if (newProductDraft.startDate && newProductDraft.endDate && newProductDraft.endDate < newProductDraft.startDate) {
      setNotice("✗ Der Ablauf muss nach dem Beginn liegen.");
      return;
    }

    const actualUnits = parseEuroAmount(newProductDraft.actualUnits);
    const actualCommissionEUR = parseEuroAmount(newProductDraft.actualCommissionEUR);
    if ((newProductDraft.actualUnits.trim() && (actualUnits === undefined || actualUnits < 0))
      || (newProductDraft.actualCommissionEUR.trim() && (actualCommissionEUR === undefined || actualCommissionEUR < 0))) {
      setNotice("✗ Absatzeinheiten und Provision müssen gültige nichtnegative Zahlen sein.");
      return;
    }

    const product: LeadProductDetail = {
      ...(editingProductIndex !== null ? productDrafts[editingProductIndex] : {}),
      id: editingProductIndex !== null ? productDrafts[editingProductIndex].id : `product-${Date.now()}`,
      category,
      label,
      contractNumber: newProductDraft.contractNumber.trim() || undefined,
      premium,
      paymentMethod: newProductDraft.paymentMethod,
      startDate: newProductDraft.startDate || undefined,
      endDate: newProductDraft.endDate || undefined,
      insurer: newProductDraft.insurer.trim() || undefined,
      notes: newProductDraft.notes.trim() || undefined,
      actualUnits,
      actualCommissionEUR,
      applicationStatus: editingProductIndex !== null ? productDrafts[editingProductIndex].applicationStatus : "active",
      createdAt: editingProductIndex !== null ? productDrafts[editingProductIndex].createdAt : new Date().toISOString(),
    };
    let nextProducts: LeadProductDetail[];
    if (editingProductIndex !== null) {
      nextProducts = productDrafts.map((item, idx) => idx === editingProductIndex ? product : item);
    } else {
      nextProducts = [...productDrafts, product];
    }

    const saved = await updateSelectedLead({
      productDetails: nextProducts,
      products: nextProducts.map((entry) => entry.label),
    }, editingProductIndex !== null ? "Produkt bearbeitet" : "Produkt hinzugefügt");
    if (saved) handleCloseProductModal();
  }, [newProductDraft, productDrafts, editingProductIndex, updateSelectedLead, handleCloseProductModal]);

  const handleDeleteProduct = useCallback((index: number) => {
    if (!confirm("Produkt und gegebenenfalls zugehörige PDF unwiderruflich löschen?")) return;
    const nextProducts = productDrafts.filter((_, i) => i !== index);
    void updateSelectedLead({
      productDetails: nextProducts,
      products: nextProducts.map((entry) => entry.label),
    }, "Produkt entfernt");
  }, [productDrafts, updateSelectedLead]);

  const handleOpenOfferModal = useCallback((index?: number) => {
    if (index !== undefined) {
      setEditingOfferIndex(index);
      const offer = offerDrafts[index];
      setNewOfferDraft({
        category: offer.category || "",
        label: offer.label || "",
        premium: offer.premium || "",
        paymentMethod: offer.paymentMethod || "monatlich",
        valuationSum: offer.valuationSum || "",
        expectedUnits: offer.expectedUnits?.toString() || "",
        expectedCommissionEUR: offer.expectedCommissionEUR?.toString() || "",
        startDate: offer.startDate || "",
        endDate: offer.endDate || "",
        status: offer.status,
      });
    } else {
      setEditingOfferIndex(null);
      setNewOfferDraft({
        category: "", label: "", premium: "", paymentMethod: "monatlich", valuationSum: "",
        expectedUnits: "", expectedCommissionEUR: "", startDate: "", endDate: "", status: "open",
      });
    }
    setShowOfferModal(true);
  }, [offerDrafts]);

  const handleCloseOfferModal = useCallback(() => {
    setShowOfferModal(false);
    setEditingOfferIndex(null);
    setNewOfferDraft({
      category: "", label: "", premium: "", paymentMethod: "monatlich", valuationSum: "",
      expectedUnits: "", expectedCommissionEUR: "", startDate: "", endDate: "", status: "open",
    });
  }, []);

  const handleSaveOfferModal = useCallback(async () => {
    const category = newOfferDraft.category.trim();
    const label = newOfferDraft.label.trim();
    if (!category || !label) {
      setNotice("✗ Produktkategorie und Produktname sind erforderlich.");
      return;
    }

    const offer: LeadOfferDetail = {
      ...(editingOfferIndex !== null ? offerDrafts[editingOfferIndex] : {}),
      id: editingOfferIndex !== null ? offerDrafts[editingOfferIndex].id : `offer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      category,
      label,
      premium: newOfferDraft.premium.trim() || undefined,
      paymentMethod: newOfferDraft.paymentMethod,
      valuationSum: newOfferDraft.valuationSum.trim() || undefined,
      expectedUnits: newOfferDraft.expectedUnits === "" ? undefined : Number(newOfferDraft.expectedUnits),
      expectedCommissionEUR: newOfferDraft.expectedCommissionEUR === "" ? undefined : Number(newOfferDraft.expectedCommissionEUR),
      startDate: newOfferDraft.startDate || undefined,
      endDate: newOfferDraft.endDate || undefined,
      status: newOfferDraft.status,
      createdAt: editingOfferIndex !== null ? offerDrafts[editingOfferIndex].createdAt : new Date().toISOString(),
    };

    let nextOffers: LeadOfferDetail[];
    if (editingOfferIndex !== null) {
      nextOffers = offerDrafts.map((item, idx) => idx === editingOfferIndex ? offer : item);
    } else {
      nextOffers = [...offerDrafts, offer];
    }

    const validationError = validateLeadOffers(nextOffers);
    if (validationError) {
      setNotice(`✗ ${validationError}`);
      return;
    }

    const saved = await updateSelectedLead({ offers: nextOffers }, editingOfferIndex !== null ? "Angebot bearbeitet" : "Angebot hinzugefügt");
    if (saved) handleCloseOfferModal();
  }, [newOfferDraft, offerDrafts, editingOfferIndex, updateSelectedLead, handleCloseOfferModal]);

  const handleDeleteOffer = useCallback((index: number) => {
    if (!confirm("Angebot und gegebenenfalls zugehörige PDF unwiderruflich löschen?")) return;
    const nextOffers = offerDrafts.filter((_, i) => i !== index);
    void updateSelectedLead({ offers: nextOffers }, "Angebot entfernt");
  }, [offerDrafts, updateSelectedLead]);

  const handleConvertProspect = useCallback(async (lead: Lead) => {
    setBusy(true);
    try {
      const res = await fetch("/api/campaigns/lists", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "convert_to_customer",
          leadId: lead.id,
          updates: { customerKind: "firma" },
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as { error?: string; lead?: Lead };
      if (!res.ok || !payload.lead) throw new Error(payload.error || "Interessent konnte nicht umgewandelt werden.");
      setData((current) => ({ ...current, leads: current.leads.map((item) => item.id === payload.lead!.id ? payload.lead! : item) }));
      if (selectedLead?.id === payload.lead.id) setSelectedLead(payload.lead);
      setNotice(`✓ ${lead.company} wurde als Kunde gespeichert`);
    } catch (error) {
      setNotice(`✗ Fehler: ${error instanceof Error ? error.message : "Unbekannt"}`);
    } finally {
      setBusy(false);
    }
  }, [selectedLead]);

  const handleAddLeadTask = useCallback(async () => {
    if (!selectedLead || !leadTaskTitleDraft.trim()) return;
    setBusy(true);
    try {
      const res = await fetch("/api/campaigns/lists", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_lead_task",
          leadId: selectedLead.id,
          task: {
            title: leadTaskTitleDraft,
            topic: selectedLead.topic,
            dueAt: leadTaskDueAtDraft ? new Date(leadTaskDueAtDraft).toISOString() : undefined,
            assignee: leadTaskAssignee,
          },
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as { error?: string; lead?: DashboardData["leads"][number] };
      if (!res.ok || !payload.lead) {
        throw new Error(payload.error || "Aufgabe konnte nicht erstellt werden.");
      }
      const updatedLead = payload.lead;
      setData((current) => ({
        ...current,
        leads: current.leads.map((lead) => lead.id === updatedLead.id ? updatedLead : lead),
      }));
      setSelectedLead(updatedLead);
      setLeadTaskTitleDraft("");
      setLeadTaskDueAtDraft("");
      setLeadTaskAssignee("user");
      setNotice("✓ Aufgabe erstellt");
    } catch (error) {
      setNotice(`✗ Fehler: ${error instanceof Error ? error.message : "Unbekannt"}`);
    } finally {
      setBusy(false);
    }
  }, [leadTaskAssignee, leadTaskDueAtDraft, leadTaskTitleDraft, selectedLead]);

  const handleCompleteLeadTask = useCallback(async (taskId: string) => {
    if (!selectedLead) return;
    setBusy(true);
    try {
      const res = await fetch("/api/campaigns/lists", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "complete_lead_task", leadId: selectedLead.id, taskId }),
      });
      const payload = (await res.json().catch(() => ({}))) as { error?: string; lead?: DashboardData["leads"][number] };
      if (!res.ok || !payload.lead) {
        throw new Error(payload.error || "Aufgabe konnte nicht abgeschlossen werden.");
      }
      const updatedLead = payload.lead;
      setData((current) => ({
        ...current,
        leads: current.leads.map((lead) => lead.id === updatedLead.id ? updatedLead : lead),
      }));
      setSelectedLead(updatedLead);
      setNotice("✓ Aufgabe abgeschlossen");
    } catch (error) {
      setNotice(`✗ Fehler: ${error instanceof Error ? error.message : "Unbekannt"}`);
    } finally {
      setBusy(false);
    }
  }, [selectedLead]);

  const handleAddOutlookEmail = useCallback(async () => {
    if (!selectedLead || !outlookSubjectDraft.trim()) return;
    setBusy(true);
    try {
      const res = await fetch("/api/campaigns/lists", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_outlook_email",
          leadId: selectedLead.id,
          email: {
            subject: outlookSubjectDraft,
            body: outlookBodyDraft || undefined,
            to: outlookToDraft || selectedLead.email || undefined,
            sentAt: new Date().toISOString(),
          },
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as { error?: string; lead?: DashboardData["leads"][number] };
      if (!res.ok || !payload.lead) {
        throw new Error(payload.error || "E-Mail-Historie konnte nicht gespeichert werden.");
      }
      const updatedLead = payload.lead;
      setData((current) => ({
        ...current,
        leads: current.leads.map((lead) => lead.id === updatedLead.id ? updatedLead : lead),
      }));
      setSelectedLead(updatedLead);
      setOutlookSubjectDraft("");
      setOutlookBodyDraft("");
      setNotice("✓ Outlook-E-Mail protokolliert");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "E-Mail-Historie fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }, [outlookBodyDraft, outlookSubjectDraft, outlookToDraft, selectedLead]);

  const controlCampaignList = useCallback(async (listId: string, action: "start" | "stop" | "delete", topic?: string, contactSelections?: CampaignContactSelection[]) => {
    if (action === "delete" && !window.confirm(
      "Diese Kampagne wirklich löschen? Zugehörige Interessenten werden entfernt. Bestehende Kunden und Anrufreports bleiben erhalten.",
    )) {
      return;
    }
    setBusy(true);
    setCampaignStartError("");
    try {
      const res = await fetch("/api/campaigns/lists", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, listId, ...(topic ? { topic } : {}), ...(contactSelections ? { contactSelections } : {}) }),
      });

      const result = (await res.json()) as {
        error?: string;
        lists?: CampaignListSummary[];
        firmLists?: FirmListSummary[];
        removedLeads?: number;
      };
      if (!res.ok) throw new Error(result.error || "Aktion fehlgeschlagen");
      if (action === "start") setCampaignStartListId(null);
      if (result.lists) setCampaignLists(result.lists);
      if (result.firmLists) setFirmLists(result.firmLists);
      setNotice(action === "delete"
        ? `✓ Kampagne gelöscht. ${result.removedLeads ?? 0} Interessenten entfernt; Kunden und Reports bleiben erhalten.`
        : `✓ Kampagne ${action === "start" ? "gestartet" : "gestoppt"}`);
      
      // Reload data
      await reloadLiveData();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unbekannt";
      if (action === "start" && listId.startsWith("crm-search-")) setCampaignStartError(message);
      setNotice(`✗ Fehler: ${message}`);
    } finally {
      setBusy(false);
    }
  }, [reloadLiveData]);

  const deleteTransferredFirmList = useCallback(async (list: FirmListSummary) => {
    const linkedCampaigns = campaignLists.filter((campaign) => campaign.sourceListId === list.listId);
    if (linkedCampaigns.some((campaign) => campaign.active || campaign.currentlyDialing)) {
      setNotice("✗ Bitte stoppen Sie zuerst die laufenden Kampagnen dieser Firmenliste.");
      return;
    }
    if (!window.confirm(
      `Die Firmenliste „${list.listName}“ und ihre ${list.total} Kontakte wirklich löschen? Zugehörige Kampagnenläufe und Interessenten werden ebenfalls entfernt. Bestehende Kunden und Anrufreports bleiben erhalten.`,
    )) return;

    setBusy(true);
    try {
      const response = await fetch("/api/campaigns/lists", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete_firm_list", listId: list.listId }),
      });
      const result = await response.json() as {
        error?: string;
        lists?: CampaignListSummary[];
        firmLists?: FirmListSummary[];
        removedLeads?: number;
      };
      if (!response.ok) throw new Error(result.error || "Firmenliste konnte nicht gelöscht werden.");
      if (result.lists) setCampaignLists(result.lists);
      if (result.firmLists) setFirmLists(result.firmLists);
      if (filterCampaignListId === list.listId) setFilterCampaignListId("");
      if (enrichmentDialogList?.listId === list.listId) setEnrichmentDialogList(null);
      setNotice(`✓ Firmenliste gelöscht. ${result.removedLeads ?? 0} Interessenten entfernt; Kunden und Anrufreports bleiben erhalten.`);
      await reloadLiveData();
    } catch (error) {
      setNotice(`✗ Fehler: ${error instanceof Error ? error.message : "Unbekannt"}`);
    } finally {
      setBusy(false);
    }
  }, [campaignLists, enrichmentDialogList, filterCampaignListId, reloadLiveData]);

  const startMissingDataResearch = useCallback(async (list: FirmListSummary, fieldsToResearch: CrmEnrichmentField[]) => {
    if (enrichmentProgress?.status === "running") return;
    const selectedFields = new Set(fieldsToResearch);
    if (selectedFields.size === 0) {
      setNotice("✗ Bitte wählen Sie mindestens ein Feld für die Recherche aus.");
      return;
    }
    const candidates = data.leads.filter((lead) =>
      lead.callSource === "crm"
      && lead.listId === list.listId
      && getMissingCrmFields(lead).some((field) => selectedFields.has(field.key)),
    );
    if (candidates.length === 0) {
      setEnrichmentProgress({
        listId: list.listId,
        status: "completed",
        current: 0,
        total: 0,
        updatedFieldCount: 0,
        results: [],
      });
      return;
    }

    const results: EnrichmentProgress["results"] = [];
    let updatedFieldCount = 0;
    setEnrichmentProgress({
      listId: list.listId,
      status: "running",
      current: 0,
      total: candidates.length,
      updatedFieldCount: 0,
      results: [],
    });

    for (let index = 0; index < candidates.length; index += 1) {
      const lead = candidates[index];
      setEnrichmentProgress((previous) => previous ? {
        ...previous,
        current: index,
        currentCompany: lead.company,
      } : previous);
      try {
        const response = await fetch("/api/campaigns/research", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ leadId: lead.id, fields: fieldsToResearch }),
        });
        const payload = await readResearchResponse(response);
        const fields = Array.isArray(payload.fields) ? payload.fields : [];
        updatedFieldCount += fields.length;
        results.push({
          company: payload.company || lead.company,
          fields,
          sources: Array.isArray(payload.sources) ? payload.sources : [],
          ...(payload.crmSyncError ? { crmSyncError: payload.crmSyncError } : {}),
        });
      } catch (error) {
        results.push({
          company: lead.company,
          fields: [],
          sources: [],
          error: error instanceof Error ? error.message : "Unbekannter Recherchefehler.",
        });
      }
      setEnrichmentProgress((previous) => previous ? {
        ...previous,
        current: index + 1,
        currentCompany: index + 1 < candidates.length ? candidates[index + 1].company : undefined,
        updatedFieldCount,
        results: [...results],
      } : previous);
    }

    setEnrichmentProgress((previous) => previous ? {
      ...previous,
      status: "completed",
      current: candidates.length,
      currentCompany: undefined,
    } : previous);
    try {
      const response = await fetch("/api/campaigns/lists", { credentials: "include", cache: "no-store" });
      if (!response.ok) throw new Error(`Firmenlisten konnten nach der Recherche nicht aktualisiert werden (HTTP ${response.status}).`);
      const payload = await response.json() as { lists?: CampaignListSummary[]; firmLists?: FirmListSummary[] };
      if (payload.lists) setCampaignLists(payload.lists);
      if (payload.firmLists) {
        setFirmLists(payload.firmLists);
        setEnrichmentDialogList(payload.firmLists.find((entry) => entry.listId === list.listId) || null);
      }
      await reloadLiveData();
    } catch (error) {
      setNotice(`✗ Recherche abgeschlossen, aber Listen konnten nicht aktualisiert werden: ${error instanceof Error ? error.message : "Unbekannt"}`);
    }
  }, [data.leads, enrichmentProgress?.status, reloadLiveData]);

  const analyzeFirmList = useCallback(async (list: FirmListSummary) => {
    setEnrichmentDialogList(list);
    setSelectedEnrichmentFields(list.missingFields.map((field) => field.key));
    setEnrichmentAnalysisLoading(list.listId);
    try {
      const response = await fetch("/api/campaigns/lists", {
        credentials: "include",
        cache: "no-store",
      });
      const payload = await response.json() as {
        error?: string;
        lists?: CampaignListSummary[];
        firmLists?: FirmListSummary[];
      };
      if (!response.ok) throw new Error(payload.error || `Firmenliste konnte nicht geprüft werden (HTTP ${response.status}).`);
      if (payload.lists) setCampaignLists(payload.lists);
      if (payload.firmLists) {
        setFirmLists(payload.firmLists);
        const freshList = payload.firmLists.find((entry) => entry.listId === list.listId);
        if (freshList) {
          setEnrichmentDialogList(freshList);
          setSelectedEnrichmentFields(freshList.missingFields.map((field) => field.key));
        }
      }
    } catch (error) {
      setNotice(`✗ Fehlende Felder konnten nicht ermittelt werden: ${error instanceof Error ? error.message : "Unbekannt"}`);
    } finally {
      setEnrichmentAnalysisLoading("");
    }
  }, []);

  async function startCampaignList(list: Pick<CampaignListSummary, "listId" | "listName">) {
    if (list.listId.startsWith("crm-search-")) {
      setRefreshing(true);
      try {
        const fresh = await reloadLiveData();
        const leads = fresh.leads.filter((lead) => lead.listId === list.listId && !isLeadCustomer(lead));
        if (!leads.length) throw new Error("Diese Firmenliste enthält keine Interessenten mehr.");
        setCampaignStartLeads(leads);
        setCampaignContactSelections({});
        setCampaignStartTopic("");
        setCampaignStartError("");
        setCampaignStartListId(list.listId);
      } catch (error) {
        setNotice(`✗ ${error instanceof Error ? error.message : "Firmenliste konnte nicht geladen werden."}`);
      } finally {
        setRefreshing(false);
      }
      return;
    }
    void controlCampaignList(list.listId, "start");
  }

  function confirmCampaignStart(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!campaignStartListId || !campaignStartTopic) return;
    const multiContactLeads = campaignStartLeads.filter((lead) => getCompanyContactPersons(lead).length > 1);
    if (multiContactLeads.some((lead) => !campaignContactSelections[lead.id]?.length)) {
      setCampaignStartError("Bitte für jede Firma mit mehreren Ansprechpartnern mindestens eine Person auswählen.");
      return;
    }
    void controlCampaignList(campaignStartListId, "start", campaignStartTopic,
      multiContactLeads.map((lead) => ({ leadId: lead.id, contactNames: campaignContactSelections[lead.id] || [] })));
  }

  // Initialization & Polling
  useEffect(() => {
    let cancelled = false;
    let pollInterval: NodeJS.Timeout;

    const refreshOutboundQueue = async () => {
      const response = await fetch("/api/calls/queue", { credentials: "include", cache: "no-store" });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(payload.error || `Telefon-Warteschlange konnte nicht geladen werden (HTTP ${response.status}).`);
      }
      const queue = await response.json() as OutboundCallQueueState;
      if (!cancelled) {
        setOutboundQueue(queue);
        setOutboundQueueError("");
      }
    };

    const load = async () => {
      try {
        const [dataRes, userRes, listsRes] = await Promise.all([
          fetch("/api/reports", { credentials: "include", cache: "no-store" }),
          fetch("/api/auth/me", { credentials: "include" }),
          fetch("/api/campaigns/lists", { credentials: "include", cache: "no-store" }),
        ]);

        if (!dataRes.ok) throw new Error(`CRM-Daten konnten nicht geladen werden (HTTP ${dataRes.status}).`);
        if (!cancelled) {
          const d = await dataRes.json() as DashboardData;
          setCalendarData(d);
          setData(getCallWorkspaceData(d, "crm"));
          
        }

        if (listsRes.ok && !cancelled) {
          const payload = (await listsRes.json()) as { lists?: CampaignListSummary[]; firmLists?: FirmListSummary[] };
          setCampaignLists(payload.lists || []);
          setFirmLists(payload.firmLists || []);
        }

        if (userRes.ok && !cancelled) {
          const u = await userRes.json() as { user?: SessionUser };
          if (!u.user) throw new Error("Benutzerdaten fehlen in der Antwort.");
          setCurrentUser(u.user);
        }

        if (!cancelled) {
          setNotice("");
          setLoading(false);
        }
      } catch (error) {
        if (!cancelled) {
          setNotice(`Fehler beim Laden: ${error instanceof Error ? error.message : "Unbekannt"}`);
          setLoading(false);
        }
      }
    };

    load();
    void refreshOutboundQueue().catch((error: unknown) => {
      if (!cancelled) setOutboundQueueError(error instanceof Error ? error.message : "Telefon-Warteschlange konnte nicht geladen werden.");
    });

    // Poll every 10 seconds for updates
    pollInterval = setInterval(() => {
      void refreshOutboundQueue().catch((error: unknown) => {
        if (!cancelled) setOutboundQueueError(error instanceof Error ? error.message : "Telefon-Warteschlange konnte nicht geladen werden.");
      });
      if (!cancelled) {
        fetch("/api/reports", { credentials: "include", cache: "no-store" })
          .then(r => {
            if (!r.ok) throw new Error(`CRM-Daten konnten nicht geladen werden (HTTP ${r.status}).`);
            return r.json() as Promise<DashboardData>;
          })
          .then(d => { if (!cancelled) { setCalendarData(d); setData(getCallWorkspaceData(d, "crm")); } })
          .catch((error: unknown) => {
            if (!cancelled) setNotice(`Live-Aktualisierung fehlgeschlagen: ${error instanceof Error ? error.message : "Netzwerkfehler"}`);
          });
      }
    }, 10000);

    return () => {
      cancelled = true;
      clearInterval(pollInterval);
    };
  }, []);

  useEffect(() => {
    void loadCrmPreferences();
  }, [loadCrmPreferences]);

  useEffect(() => {
    if (activeView !== "profile") return;
    let cancelled = false;
    void fetch("/api/integrations/crm/connection", { credentials: "include", cache: "no-store" })
      .then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || "Verbindungsstatus konnte nicht geladen werden.");
        if (!cancelled) {
          setCrmConnection({ connected: Boolean(payload.connected), apiUrl: typeof payload.apiUrl === "string" ? payload.apiUrl : "" });
          setCrmApiUrlDraft(typeof payload.apiUrl === "string" && payload.apiUrl
            ? payload.apiUrl
            : "https://versifon-crm-backend.onrender.com");
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) setCrmConnectionNotice(error instanceof Error ? error.message : "Verbindungsstatus konnte nicht geladen werden.");
      });
    return () => { cancelled = true; };
  }, [activeView]);

  async function connectCrmAccount() {
    setCrmConnectionBusy(true);
    setCrmConnectionNotice("");
    try {
      const response = await fetch("/api/integrations/crm/connection", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiUrl: crmApiUrlDraft, apiKey: crmApiKeyDraft }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "CRM-Verbindung konnte nicht hergestellt werden.");
      setCrmConnection({ connected: true, apiUrl: payload.apiUrl });
      setCrmApiKeyDraft("");
      setCrmConnectionNotice("CRM-Konto erfolgreich mit diesem Gloria-Benutzerkonto verbunden.");
    } catch (error) {
      setCrmConnectionNotice(error instanceof Error ? error.message : "CRM-Verbindung konnte nicht hergestellt werden.");
    } finally {
      setCrmConnectionBusy(false);
    }
  }

  async function disconnectCrmAccount() {
    if (!window.confirm("CRM-Verbindung wirklich trennen?")) return;
    setCrmConnectionBusy(true);
    setCrmConnectionNotice("");
    try {
      const response = await fetch("/api/integrations/crm/connection", {
        method: "DELETE",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: crmApiKeyDraft }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "CRM-Verbindung konnte nicht getrennt werden.");
      setCrmConnection({ connected: false, apiUrl: "" });
      setCrmApiUrlDraft("");
      setCrmApiKeyDraft("");
      setCrmConnectionNotice("CRM-Verbindung getrennt.");
    } catch (error) {
      setCrmConnectionNotice(error instanceof Error ? error.message : "CRM-Verbindung konnte nicht getrennt werden.");
    } finally {
      setCrmConnectionBusy(false);
    }
  }

  useEffect(() => {
    if (!crmPrefsReady || !currentUser?.role) return;

    const snapshot: CrmUiPreferences = {
      crmTab: activeCrmTab,
      crmWorkspace: activeView,
      crmCampaignTab: campaignTab,
      crmSearch: searchQuery,
      crmTypeFilter: currentUser?.role === "master" ? filterOwner : "",
      crmCustomerKindFilter: filterCustomerKind,
      crmContactFilter: filterContact,
    };
    const nextKey = JSON.stringify(snapshot);
    if (nextKey === crmPrefsLastSavedKeyRef.current) {
      return;
    }

    const timer = setTimeout(() => {
      crmPrefsAbortRef.current?.abort();
      const controller = new AbortController();
      crmPrefsAbortRef.current = controller;
      void persistCrmUiPreferences(snapshot, controller.signal)
        .then((saved) => {
          if (saved) {
            crmPrefsLastSavedKeyRef.current = nextKey;
          }
        })
        .catch(() => undefined);
    }, 800);

    return () => clearTimeout(timer);
  }, [activeCrmTab, activeView, campaignTab, crmPrefsReady, searchQuery, filterOwner, filterCustomerKind, filterContact, currentUser?.role]);

  useEffect(() => {
    setLeadNoteDraft("");
    setPendingNoteRequest(null);
    setCrmSyncPendingRequest(null);
    setLeadDetailsDraft(selectedLead ? {
      company: selectedLead.company || "",
      contactName: selectedLead.contactName || "",
      phone: selectedLead.phone || "",
      directDial: selectedLead.directDial || "",
      email: selectedLead.email || "",
      birthDate: normalizeLeadBirthDate(selectedLead.birthDate) || selectedLead.birthDate || "",
      website: selectedLead.website || "",
      industry: selectedLead.industry || "",
      address: selectedLead.address || "",
      addressStreet: selectedLead.addressStreet || "",
      addressPostalCode: selectedLead.addressPostalCode || "",
      addressCity: selectedLead.addressCity || "",
      addressCountry: selectedLead.addressCountry || "",
      registryNumber: selectedLead.registryNumber || "",
      registryCourt: selectedLead.registryCourt || "",
      foundedYear: selectedLead.foundedYear === undefined ? "" : String(selectedLead.foundedYear),
      employeeCount: selectedLead.employeeCount === undefined ? "" : String(selectedLead.employeeCount),
      vatId: selectedLead.vatId || "",
      bankDetails: selectedLead.bankDetails || { accountHolder: "", iban: "", bic: "", bankName: "" },
      customerKind: selectedLead.customerKind,
      customerOwner: selectedLead.customerOwner,
    } : null);
    const allProductDetails = selectedLead
      ? selectedLead.productDetails || (selectedLead.products || []).map((label, index) => ({
        id: `legacy-product-${selectedLead.id}-${index}`,
        category: label,
        label,
        createdAt: new Date(0).toISOString(),
      }))
      : [];
    const currentOffers = selectedLead?.offers || [];
    const currentOfferIds = new Set(currentOffers.map((offer) => offer.id));
    setProductDrafts(allProductDetails.filter((product) => !isLegacyLeadOfferProduct(product)));
    setOfferDrafts([
      ...currentOffers,
      ...allProductDetails.filter(isLegacyLeadOfferProduct)
        .map(migrateLegacyLeadOffer)
        .filter((offer) => !currentOfferIds.has(offer.id)),
    ]);
    setNewProductDraft(EMPTY_PRODUCT_DRAFT);
    setNewOfferDraft({
      category: "", label: "", premium: "", paymentMethod: "monatlich", valuationSum: "",
      expectedUnits: "", expectedCommissionEUR: "", startDate: "", endDate: "", status: "open",
    });
    setLeadTaskTitleDraft("");
    setLeadTaskDueAtDraft("");
    setLeadTaskAssignee("user");
    setOutlookSubjectDraft("");
    setOutlookBodyDraft("");
    setOutlookToDraft(selectedLead?.email || "");
  }, [selectedLead]);

  useEffect(() => {
    const validLeadIds = new Set(filteredLeads.map((lead) => lead.id));
    setSelectedLeadIds((current) => current.filter((id) => validLeadIds.has(id)));
  }, [filteredLeads]);

  useEffect(() => {
    setDetailTab("overview");
    setSelectedHistory({});
  }, [selectedLead?.id]);

  useEffect(() => {
    const customerKind = leadDetailsDraft?.customerKind ?? selectedLead?.customerKind;
    if (selectedLead && isLeadCustomer(selectedLead) && customerKind === "privat" && detailTab === "crm") {
      setDetailTab("overview");
    }
  }, [selectedLead?.id, selectedLead?.customerKind, leadDetailsDraft?.customerKind, detailTab]);

  // ========================================================================
  // RENDER FUNCTIONS
  // ========================================================================

  function renderProfile() {
    return (
      <section className="surface" aria-labelledby="crm-connection-title" style={{ maxWidth: 820, padding: 24 }}>
        <div className="section-heading">
          <div>
            <p className="section-eyebrow">Persönliche Integration</p>
            <h2 id="crm-connection-title">CRM-Konto verbinden</h2>
            <p>Die Verbindung gilt nur für Ihr CRM- und Gloria-Benutzerkonto. Importierte Listen sind ausschließlich Ihrem Gloria-Konto zugeordnet.</p>
          </div>
        </div>
        <div role="status" aria-live="polite" style={{
          margin: "16px 0",
          padding: 12,
          borderRadius: 10,
          background: crmConnection.connected ? "#ecfdf5" : "#f1f5f9",
          color: crmConnection.connected ? "#166534" : "#334155",
        }}>
          {crmConnection.connected
            ? `Verbunden mit ${crmConnection.apiUrl}`
            : "Noch kein CRM-Benutzerkonto verbunden."}
        </div>
        <form onSubmit={(event) => { event.preventDefault(); void connectCrmAccount(); }} style={{ display: "grid", gap: 14 }}>
          <label style={{ display: "grid", gap: 6 }}>
            <span>CRM-API-Adresse (Backend)</span>
            <input
              className="input"
              type="url"
              autoComplete="url"
              placeholder="https://crm.example.com"
              value={crmApiUrlDraft}
              onChange={(event) => setCrmApiUrlDraft(event.target.value)}
              required
            />
          </label>
          <label style={{ display: "grid", gap: 6 }}>
            <span>Persönlicher CRM-API-Schlüssel</span>
            <input
              className="input"
              type="password"
              autoComplete="off"
              value={crmApiKeyDraft}
              onChange={(event) => setCrmApiKeyDraft(event.target.value)}
              required={!crmConnection.connected}
            />
          </label>
          <p style={{ margin: 0, color: "#64748b", fontSize: 13, lineHeight: 1.5 }}>
            Der Schlüssel wird nur zur Prüfung beziehungsweise zum Trennen der Verbindung verwendet und nicht in Gloria gespeichert. Erstellen oder erneuern Sie ihn im CRM unter Profil → Gloria-Verbindung.
          </p>
          {crmConnectionNotice && <div role="status" aria-live="polite" className={crmConnectionNotice.toLowerCase().includes("nicht") ? "crm-notice error" : "crm-notice"}>{crmConnectionNotice}</div>}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
            <button type="submit" className="btn" disabled={crmConnectionBusy || !crmApiUrlDraft.trim() || !crmApiKeyDraft.trim()}>
              {crmConnectionBusy ? "Prüft Verbindung..." : crmConnection.connected ? "Verbindung aktualisieren" : "CRM-Konto verbinden"}
            </button>
            {crmConnection.connected && (
              <button type="button" className="btn-small ghost" disabled={crmConnectionBusy || !crmApiKeyDraft.trim()} onClick={() => void disconnectCrmAccount()}>
                Verbindung trennen
              </button>
            )}
          </div>
        </form>
      </section>
    );
  }

  function renderDashboard() {
    const today = toDateKey(new Date());
    const todaysEntries = calendarEntries.filter((entry) => toDateKey(new Date(entry.at)) === today);
    const upcoming = calendarEntries.filter((entry) => Date.parse(entry.at) >= Date.now()).slice(0, 5);
    const overdue = callbacks.filter((entry) => Date.parse(entry.at) < Date.now()).length;
    const openTasks = data.leads.flatMap((lead) => lead.tasks || []).filter((task) => task.status === "open").length;
    const shortcuts: Array<{ title: string; text: string; count: number; workspace: CrmWorkspace; tab?: CrmCampaignTab; icon: string }> = [
      { title: "Firmenlisten", text: "CRM-Firmenlisten für Kampagnen vorbereiten", count: firmLists.length, workspace: "campaigns", icon: "↗" },
      { title: "Termin-Interessenten", text: "Termine prüfen und Kunden übernehmen", count: appointmentProspects.length, workspace: "campaigns", tab: "prospects", icon: "✓" },
      { title: "Kunden", text: "Firmen- und Privatkunden verwalten", count: companyCustomers.length, workspace: "companies", icon: "▦" },
      { title: "Kalender", text: "Termine und Wiedervorlagen auf einen Blick", count: todaysEntries.length, workspace: "calendar", icon: "▤" },
      { title: "Follow-ups", text: "Offene Rückrufe und Gloria-Aufgaben", count: callbacks.length, workspace: "campaigns", tab: "followups", icon: "↻" },
    ];
    return (
      <div className="dashboard-view">
        <section aria-label="Schnellzugriffe" className="shortcut-grid">
          {shortcuts.map((shortcut) => (
            <button className="shortcut-card" key={shortcut.title} onClick={() => navigateWorkspace(shortcut.workspace, shortcut.tab)}>
              <span className="shortcut-icon">{shortcut.icon}</span>
              <span className="shortcut-body"><strong>{shortcut.title}</strong><span>{shortcut.text}</span></span>
              <span className="shortcut-count">{shortcut.count}</span>
            </button>
          ))}
        </section>
        <section className="dashboard-panels">
          <div className="surface">
            <div className="section-heading"><h3>Als Nächstes</h3><button className="btn-small ghost" onClick={() => navigateWorkspace("calendar")}>Zum Kalender →</button></div>
            {upcoming.length ? upcoming.map((entry) => renderCalendarEntry(entry)) : <p className="subtle">Keine kommenden Termine oder Wiedervorlagen geplant.</p>}
          </div>
          <div className="surface">
            <h3>Kampagnen-Ergebnisse</h3>
            <div className="stats-grid">
              <div className="stat"><span>Heute geplant</span><strong>{todaysEntries.length}</strong></div>
              <div className="stat"><span>Termin-Interessenten</span><strong>{appointmentProspects.length}</strong></div>
              <div className="stat"><span>Offene Aufgaben</span><strong>{openTasks}</strong></div>
              <div className="stat"><span>Überfällige Wiedervorlagen</span><strong>{overdue}</strong></div>
              <div className="stat"><span>Gespräche / Reports</span><strong>{reportingStats.total}</strong></div>
              <div className="stat"><span>Terminquote</span><strong>{reportingStats.appointmentRate}%</strong></div>
              <div className="stat"><span>Aktive Kampagnen</span><strong>{importedLists.filter((list) => list.active || list.currentlyDialing).length}</strong></div>
            </div>
            <p className="subtle">Die Terminquote misst vereinbarte Termine je erreichtem Kontakt, nicht gewonnene Kunden.</p>
            {data.leads.filter((lead) => isLeadCustomer(lead) && !lead.customerKind).map((lead) => (
              <button key={lead.id} className="btn-small ghost" onClick={() => setSelectedLead(lead)}>Kundentyp ergänzen: {lead.company}</button>
            ))}
          </div>
        </section>
      </div>
    );
  }

  function renderConversions() {
    return (
      <section className="contacts-view">
        <div className="view-header">
          <h3 style={{ margin: 0 }}>Termin-Interessenten</h3>
          <p className="subtle" style={{ marginBottom: 0 }}>
            Vereinbarte Termine werden erst nach Ihrer Bestätigung als Kunden geführt.
          </p>
        </div>
        {appointmentProspects.length === 0 ? (
          <div className="empty-state"><p>Keine offenen Termin-Interessenten.</p></div>
        ) : (
          <div className="contacts-list">
            <table className="contacts-table">
              <thead><tr><th>Firma / Interessent</th><th>Ansprechpartner</th><th>Telefon</th><th>Termin</th><th>Aktion</th></tr></thead>
              <tbody>
                {appointmentProspects.map(({ lead, appointmentAt }) => (
                  <tr key={lead.id}>
                    <td><strong>{lead.company}</strong></td>
                    <td>{lead.contactGroupNames || lead.contactName || "-"}</td>
                    <td>{lead.phone || lead.directDial || "-"}</td>
                    <td>{formatDate(appointmentAt)}</td>
                    <td>
                      <button className="btn-small" disabled={busy} onClick={() => void handleConvertProspect(lead)}>
                        Als Kunden übernehmen
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    );
  }

  function renderContacts() {
    const isCustomerWorkspace = activeView === "companies";
    const forecast = filteredLeads.flatMap((lead) => lead.offers || []);
    const legacyOffers = filteredLeads.flatMap((lead) => (lead.productDetails || []).filter(isLegacyLeadOfferProduct));
    const productCount = filteredLeads.reduce((count, lead) => count + getLeadProductCount(lead), 0);
    const sortValue = (lead: Lead, column: ContactSortColumn): string | number | undefined => {
      switch (column) {
        case "company": return lead.company;
        case "contacts": return lead.listId?.startsWith("crm-run-") ? lead.contactName : getCompanyContactPersons(lead).map((person) => person.name).join(" / ");
        case "phone": return lead.phone || lead.directDial;
        case "email": return lead.email;
        case "industry": return getCrmCompanyField(lead, "industry");
        case "employees": {
          const value = getCrmCompanyField(lead, "employee_count");
          return value ? Number(value) : undefined;
        }
        case "city": return lead.addressCity || getCrmCompanyField(lead, "city");
        case "topic": return lead.topic;
        case "status": return leadAmpelById.get(lead.id)?.label;
        case "products": return getLeadProductCount(lead);
        case "attempts": return lead.attempts;
      }
    };
    const sortedLeads = contactSort
      ? [...filteredLeads].sort((a, b) => compareCrmSortValues(sortValue(a, contactSort.column), sortValue(b, contactSort.column), contactSort.direction))
      : filteredLeads;
    const sortHeader = (column: ContactSortColumn, label: string) => {
      const active = contactSort?.column === column;
      return <th scope="col" aria-sort={active ? contactSort.direction === "asc" ? "ascending" : "descending" : "none"}>
        <button type="button" className="contact-sort-button"
          onClick={() => setContactSort((current) => ({ column, direction: current?.column === column && current.direction === "asc" ? "desc" : "asc" }))}
          aria-label={`${label} ${active && contactSort.direction === "asc" ? "absteigend" : "aufsteigend"} sortieren`}>
          {label} <span aria-hidden="true">{active ? contactSort.direction === "asc" ? "↑" : "↓" : "↕"}</span>
        </button>
      </th>;
    };
    return (
      <div className="contacts-view">
        <div className="view-header">
          {isCustomerWorkspace ? (
            <div className="workspace-heading">
              <div><div className="eyebrow">Kundenbestand</div><h2>Kunden</h2><p>Firmen- und Privatkunden, Ansprechpartner und Produkte verwalten.</p></div>
              <div className="customer-totals"><strong>{filteredLeads.length} Kunden</strong><span>{productCount} Produkte</span><span>{forecast.length + legacyOffers.length} Angebote</span><span>{[...forecast, ...legacyOffers].reduce((sum, item) => sum + (item.expectedCommissionEUR || 0), 0).toLocaleString("de-DE", { style: "currency", currency: "EUR" })} erwartete Provision</span></div>
            </div>
          ) : null}
          <div className="contacts-toolbar">
            <div className="subtle">{isCustomerWorkspace
              ? "Nur bestätigte Kunden. Kampagnenimporte erscheinen hier nicht automatisch."
              : isFirmListContacts ? "Übertragene Firmendaten dieser Firmenliste."
                : "Interessenten dieser Kampagnenliste."}</div>
            <div className="bulk-actions-row">
              {isCustomerWorkspace ? (
                <>
                  <button className="btn-small" onClick={() => {
                    setShowAddCustomerForm((value) => !value);
                    setShowCustomerImportForm(false);
                  }}>{showAddCustomerForm ? "Formular schließen" : "+ Kunde"}</button>
                  <button className="btn-small ghost" onClick={() => {
                    setShowCustomerImportForm((value) => !value);
                    setShowAddCustomerForm(false);
                  }}>{showCustomerImportForm ? "Import schließen" : "Excel-Import"}</button>
                </>
              ) : null}
              <button className="btn-small ghost" disabled={selectedVisibleLeadIds.length === 0} onClick={handleExportSelectedCustomers}>
                Export ({selectedVisibleLeadIds.length})
              </button>
            </div>
          </div>
          {showCustomerImportForm && isCustomerWorkspace ? (
            <section className="customer-import-panel top-gap" aria-label="Kunden aus Excel importieren">
              <div className="customer-import-intro">
                <h3>Kunden gesammelt übernehmen</h3>
                <p className="subtle">Wähle die passende Vorlage ohne Produktdaten und trage pro Zeile einen Kunden ein. Gib den jeweiligen Kundentyp in jeder Zeile an.</p>
                <div className="bulk-actions-row">
                  <a className="btn-small ghost" href="/api/crm/customer-template?type=privat">Vorlage für Privatkunden herunterladen</a>
                  <a className="btn-small ghost" href="/api/crm/customer-template?type=firma">Vorlage für Firmenkunden herunterladen</a>
                </div>
              </div>
              <div className="customer-import-controls">
                <label className="customer-import-file">
                  Excel- oder CSV-Datei
                  <input
                    className="input"
                    type="file"
                    accept=".xlsx,.xls,.csv"
                    onChange={(event) => setCustomerImportFile(event.target.files?.[0] || null)}
                  />
                </label>
                <button className="btn-small" disabled={!customerImportFile || busy} onClick={() => void handleCustomerImport()}>
                  {busy ? "Import läuft ..." : "Kunden importieren"}
                </button>
              </div>
            </section>
          ) : null}
          {showAddCustomerForm ? (
            <div className="add-customer-panel top-gap">
              <div className="add-customer-grid">
                <label>Kundentyp *
                  <select className="input" value={addCustomerDraft.customerKind} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, customerKind: event.target.value as ManualCustomerDraft["customerKind"] }))}>
                    <option value="firma">Firma</option>
                    <option value="privat">Privatkunde</option>
                  </select>
                </label>
                <label>{addCustomerDraft.customerKind === "firma" ? "Firmenname *" : "Vor- und Nachname *"}
                  <input className="input" aria-label={addCustomerDraft.customerKind === "firma" ? "Firmenname" : "Vor- und Nachname"} value={addCustomerDraft.company} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, company: event.target.value }))} />
                </label>
                {addCustomerDraft.customerKind === "firma" ? (
                  <label>Geschäftsführer / Ansprechpartner<input className="input" placeholder="Mehrere Namen mit / trennen" value={addCustomerDraft.contactName} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, contactName: event.target.value }))} /></label>
                ) : null}
                <label>Telefon<input className="input" type="tel" value={addCustomerDraft.phone} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, phone: event.target.value }))} /></label>
                <label>Direktwahl / Mobil<input className="input" type="tel" value={addCustomerDraft.directDial} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, directDial: event.target.value }))} /></label>
                <label>E-Mail<input className="input" type="email" value={addCustomerDraft.email} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, email: event.target.value }))} /></label>
                {addCustomerDraft.customerKind === "firma" ? (
                  <>
                    <label>Website<input className="input" type="url" value={addCustomerDraft.website} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, website: event.target.value }))} /></label>
                    <label>Branche<input className="input" value={addCustomerDraft.industry} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, industry: event.target.value }))} /></label>
                  </>
                ) : null}
                <label>Straße und Hausnummer<input className="input" value={addCustomerDraft.addressStreet} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, addressStreet: event.target.value }))} /></label>
                <label>PLZ<input className="input" value={addCustomerDraft.addressPostalCode} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, addressPostalCode: event.target.value }))} /></label>
                <label>Ort<input className="input" value={addCustomerDraft.addressCity} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, addressCity: event.target.value }))} /></label>
                <label>Land<input className="input" value={addCustomerDraft.addressCountry} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, addressCountry: event.target.value }))} /></label>
                <label>{addCustomerDraft.customerKind === "firma" ? "Geburtsdatum Ansprechpartner" : "Geburtsdatum"}<input className="input" type="date" value={addCustomerDraft.birthDate} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, birthDate: event.target.value }))} /></label>
                {addCustomerDraft.customerKind === "firma" ? (
                  <>
                    <label>Handelsregisternummer<input className="input" value={addCustomerDraft.registryNumber} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, registryNumber: event.target.value }))} /></label>
                    <label>Registergericht<input className="input" value={addCustomerDraft.registryCourt} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, registryCourt: event.target.value }))} /></label>
                    <label>Gründungsjahr<input className="input" type="number" min="1" step="1" value={addCustomerDraft.foundedYear} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, foundedYear: event.target.value }))} /></label>
                    <label>Mitarbeiterzahl<input className="input" type="number" min="0" step="1" value={addCustomerDraft.employeeCount} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, employeeCount: event.target.value }))} /></label>
                    <label>Umsatzsteuer-ID<input className="input" value={addCustomerDraft.vatId} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, vatId: event.target.value }))} /></label>
                  </>
                ) : null}
                {currentUser?.role === "master" ? <label>Vertriebseinheit<select className="input" value={addCustomerDraft.owner} onChange={(event) => setAddCustomerDraft((current) => ({ ...current, owner: event.target.value as ManualCustomerDraft["owner"] }))}>
                  <option value="Agentur-Duic">Agentur-Duic</option>
                  <option value="BarmeniaGothaer">BarmeniaGothaer</option>
                </select></label> : <label>Vertriebseinheit<input className="input" value="EIGENE" readOnly /></label>}
              </div>
              <textarea
                className="notes-input top-gap"
                placeholder="Notiz"
                value={addCustomerDraft.note}
                onChange={(event) => setAddCustomerDraft((current) => ({ ...current, note: event.target.value }))}
              />
              <div className="detail-actions-row">
                <button className="btn" disabled={busy} onClick={() => void handleAddCustomerManually()}>
                  Kunde speichern
                </button>
              </div>
            </div>
          ) : null}
          <div className="search-filters">
            <input
              type="text"
              placeholder={isCustomerWorkspace ? "Kunde, Ansprechpartner, Telefon oder E-Mail suchen …" : "Firma, Ansprechpartner, Telefon oder E-Mail suchen …"}
              aria-label="Kunden und Interessenten durchsuchen"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="search-input"
            />
            {!isFirmListContacts ? <select
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
              className="filter-select"
            >
              <option value="">Alle Status</option>
              <option value="neu">Neu</option>
              <option value="angerufen">Angerufen</option>
              <option value="termin">Termin</option>
              <option value="absage">Absage</option>
              <option value="wiedervorlage">Wiedervorlage</option>
            </select> : null}
            {isCustomerWorkspace ? <select
              value={filterCustomerKind}
              onChange={(e) => setFilterCustomerKind(e.target.value as typeof filterCustomerKind)}
              className="filter-select"
            >
              <option value="">Alle Kundentypen</option>
              <option value="firma">Firma</option>
              <option value="privat">Privatkunde</option>
            </select> : null}
            {!isFirmListContacts && !isCustomerWorkspace ? <select
              value={filterTopic}
              onChange={(e) => setFilterTopic(e.target.value)}
              className="filter-select"
            >
              <option value="">Alle Themen</option>
              {campaignTopics.map((t) => <option key={t} value={t}>{t}</option>)}
            </select> : null}
            {currentUser?.role === "master" ? <select value={filterOwner} onChange={(e) => setFilterOwner(e.target.value as typeof filterOwner)} className="filter-select">
              <option value="">Alle Owner</option>
              <option value="BarmeniaGothaer">BarmeniaGothaer</option>
              <option value="Agentur-Duic">Agentur-Duic</option>
            </select> : <select value="EIGENE" aria-label="Vertriebseinheit" className="filter-select" disabled><option value="EIGENE">EIGENE</option></select>}
            <select
              value={filterContact}
              onChange={(e) => setFilterContact(e.target.value as typeof filterContact)}
              className="filter-select"
            >
              <option value="">Alle Kontaktarten</option>
              <option value="mitEmail">Mit E-Mail</option>
              <option value="ohneEmail">Ohne E-Mail</option>
              <option value="mitTelefon">Mit Telefon</option>
            </select>
            <input
              type="text"
              placeholder="Suche speichern als..."
              value={crmViewNameDraft}
              onChange={(e) => setCrmViewNameDraft(e.target.value)}
              className="input"
            />
            <button className="btn-small ghost" onClick={() => void saveCurrentCrmSearch()}>
              Suche speichern
            </button>
          </div>
          {crmSavedViews.length > 0 ? (
            <div className="saved-views-row">
              {crmSavedViews.map((view) => (
                <button key={view.id} className="saved-view-chip" onClick={() => applySavedView(view)}>
                  {view.name}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <section className="contact-selection-toolbar" aria-label={isCustomerWorkspace ? "Kunden gemeinsam auswählen und löschen" : "Firmen und Kontakte gemeinsam auswählen und löschen"}>
          <div>
            <strong aria-live="polite">{selectedVisibleLeadIds.length} von {filteredLeads.length} Einträgen ausgewählt</strong>
            <p className="subtle">Einträge links in der Tabelle markieren oder alle gefilterten Einträge auswählen.</p>
          </div>
          <div className="bulk-actions-row">
            <button type="button" className="btn-small ghost" disabled={busy || filteredLeads.length === 0 || allFilteredSelected} onClick={() => toggleSelectAllFiltered(true)}>Alle angezeigten auswählen ({filteredLeads.length})</button>
            <button type="button" className="btn-small ghost" disabled={busy || selectedLeadIds.length === 0} onClick={() => setSelectedLeadIds([])}>Auswahl aufheben</button>
            <button type="button" className="btn-small danger" disabled={busy || selectedVisibleLeadIds.length === 0} onClick={() => void handleDeleteSelectedCustomers()}>Ausgewählte löschen ({selectedVisibleLeadIds.length})</button>
          </div>
        </section>
        <div className="contacts-list">
          {filteredLeads.length === 0 ? (
            <div className="empty-state">
              <p>{isCustomerWorkspace ? "Noch keine Kunden in dieser Auswahl." : "Keine Interessenten in dieser Auswahl."}</p>
              <p className="subtle">{isCustomerWorkspace ? "Kunden manuell anlegen oder im Kampagnen-Reiter „Termin-Interessenten“ übernehmen." : "Prüfen Sie die Filter oder importieren Sie eine Anrufliste."}</p>
            </div>
          ) : (
            <table className="contacts-table">
              <thead>
                <tr>
                  <th className="checkbox-col">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={allFilteredSelected}
                      onChange={(event) => toggleSelectAllFiltered(event.target.checked)}
                      aria-label="Alle gefilterten Kontakte auswählen"
                    />
                  </th>
                  {sortHeader("company", isCustomerWorkspace ? "Kunde" : "Firma")}
                  {isCustomerWorkspace ? <th scope="col">Kundentyp</th> : null}
                  {sortHeader("contacts", "Ansprechpartner")}
                  {sortHeader("phone", "Telefon")}
                  {sortHeader("email", "E-Mail")}
                  {isFirmListContacts ? <>{sortHeader("industry", "Branche")}{sortHeader("employees", "Mitarbeiter")}{sortHeader("city", "Ort")}</> : !isCustomerWorkspace ? sortHeader("topic", "Thema") : null}
                  {!isFirmListContacts ? sortHeader("status", isCustomerWorkspace ? "Letzter Kontakt" : "Status") : null}
                  {!isFirmListContacts ? sortHeader(isCustomerWorkspace ? "products" : "attempts", isCustomerWorkspace ? "Produkte" : "Anrufversuche") : null}
                  <th>Aktion</th>
                </tr>
              </thead>
              <tbody>
                {sortedLeads.map((lead) => {
                  const status = leadAmpelById.get(lead.id);
                  const contacts = isCustomerWorkspace && lead.customerKind === "privat"
                    ? []
                    : lead.listId?.startsWith("crm-run-")
                    ? (lead.contactName ? [{ name: lead.contactName, birthDate: lead.birthDate }] : [])
                    : getCompanyContactPersons(lead);
                  return (
                    <tr key={lead.id} className="lead-row">
                      <td className="checkbox-col" onClick={(event) => event.stopPropagation()}>
                        <input
                          type="checkbox"
                          disabled={busy}
                          checked={selectedLeadIds.includes(lead.id)}
                          onChange={(event) => toggleLeadSelection(lead.id, event.target.checked)}
                          aria-label={`Kontakt ${lead.company} auswählen`}
                        />
                      </td>
                      <td><strong>{lead.company}</strong></td>
                      {isCustomerWorkspace ? <td>
                        <span className={`customer-kind-badge ${lead.customerKind || "unknown"}`}>{lead.customerKind === "firma" ? "Firma" : lead.customerKind === "privat" ? "Privatkunde" : "Nicht festgelegt"}</span>
                        <span className="customer-sales-unit">Vertriebseinheit: {currentUser?.role === "master" ? lead.customerOwner || "Nicht festgelegt" : "EIGENE"}</span>
                      </td> : null}
                      <td>{contacts.length ? <ul className="company-contact-list">{contacts.map((person) => (
                        <li key={person.name}><strong>{person.name}</strong>{person.birthDate ? <small>Geburtsdatum: {person.birthDate}</small> : null}</li>
                      ))}</ul> : "–"}</td>
                      <td>{lead.phone || lead.directDial || "-"}</td>
                      <td>{lead.email || "-"}</td>
                      {isFirmListContacts ? <>
                        <td>{getCrmCompanyField(lead, "industry") || "-"}</td>
                        <td>{getCrmCompanyField(lead, "employee_count") || "-"}</td>
                        <td>{lead.addressCity || getCrmCompanyField(lead, "city") || "-"}</td>
                      </> : !isCustomerWorkspace ? <td>{lead.topic}</td> : null}
                      {!isFirmListContacts ? <td>
                        <span className={`status-badge ${status?.color}`}>
                          {status?.label}
                        </span>
                      </td> : null}
                      {!isFirmListContacts ? <td>{isCustomerWorkspace ? getLeadProductCount(lead) : lead.attempts}</td> : null}
                      <td>
                        <div className="task-actions">
                          <button
                            className="btn-small"
                            onClick={() => setSelectedLead(lead)}
                          >
                            Details
                          </button>
                          {data.reports.some((report) => reportMatchesLead(report, lead)) ? <button className="btn-small ghost" onClick={() => {
                            const report = data.reports.filter((candidate) => reportMatchesLead(candidate, lead)).sort((a, b) => Date.parse(b.conversationDate) - Date.parse(a.conversationDate))[0];
                            if (report) openReportDetail(report);
                          }}>Anrufdetails</button> : null}
                          <button
                            className="btn-small danger"
                            disabled={busy}
                            onClick={() => { if (confirm(`${lead.company} wirklich löschen?`)) void handleDeleteLeads([lead.id]); }}
                          >
                            Löschen
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    );
  }

  function renderLeadDetail() {
    if (!selectedLead) return null;
    
    const companyData = selectedLead?.crmCompanyData || {};
    const isCustomerRecord = Boolean(selectedLead && isLeadCustomer(selectedLead));
    const isPrivateCustomer = isCustomerRecord
      && (leadDetailsDraft?.customerKind ?? selectedLead?.customerKind) === "privat";
    const companyFields = Object.entries(companyData)
      .filter(([key, value]) => !crmRelationKeys.has(key) && value !== null && value !== undefined && value !== "");
    const crmContacts = getCrmRecords(companyData.contactPersons);
    const crmCustomFields = getCrmRecords(companyData.customFields);
    const crmNotes = getCrmRecords(companyData.notes);
    const crmCalls = getCrmRecords(companyData.calls);
    const crmEmails = getCrmRecords(companyData.emails);
    const crmDocuments = getCrmRecords(companyData.documents);
    const production = summarizeCustomerProduction(productDrafts, offerDrafts);
    const history = groupCustomerHistory(selectedLead.activities || [], data.reports.filter((report) => reportMatchesLead(report, selectedLead)));
    return (
      <div ref={contactPanelRef} className="contact-detail-panel full-page-detail" role="dialog" aria-modal="true" tabIndex={-1} aria-label={`Kontaktakte ${selectedLead.contactName || selectedLead.company}`}>
        <div className="detail-header">
          <div><div className="eyebrow">{isLeadCustomer(selectedLead) ? "Kundenakte" : "Interessentenakte"}</div><h3>{selectedLead.company}</h3></div>
          <button aria-label="Kontaktakte schließen" onClick={() => setSelectedLead(null)}>✕</button>
        </div>
        <div className="subnav" aria-label="Kontaktakte">
          {([
            ["overview", "Stammdaten"], ["products", "Produkte & Angebote"], ["tasks", "Aufgaben & Notizen"],
            ["history", "Historie"], ["communication", "Kommunikation"], ["crm", "CRM-Daten"],
          ] as const).filter(([tab]) => tab !== "crm" || (Object.keys(companyData).length > 0 && !isPrivateCustomer))
            .map(([tab, label]) => <button key={tab} className={detailTab === tab ? "active" : ""} aria-pressed={detailTab === tab} onClick={() => setDetailTab(tab)}>{label}</button>)}
        </div>
        <div className="detail-body">
          <div className="detail-section" hidden={detailTab !== "overview"}>
            {!isPrivateCustomer ? (
              <section className="crm-related-data">
                <h4>Geschäftsführer / Ansprechpartner</h4>
                {getCompanyContactPersons(selectedLead).length ? (
                  <div className="contacts-list">
                    <table className="contacts-table">
                      <thead><tr><th>Name</th><th>Funktion</th><th>Geburtsdatum</th></tr></thead>
                      <tbody>{getCompanyContactPersons(selectedLead).map((person) => (
                        <tr key={person.name}>
                          <td><strong>{person.name}</strong></td>
                          <td>{person.title || "–"}</td>
                          <td>{person.birthDate || "–"}</td>
                        </tr>
                      ))}</tbody>
                    </table>
                  </div>
                ) : <p className="subtle">Noch keine Ansprechpartner vorhanden.</p>}
                {selectedLead.listId?.startsWith("crm-run-") ? <p className="subtle">Anrufziel in diesem Kampagnenkontakt: <strong>{selectedLead.contactName || "Kein namentlicher Ansprechpartner"}</strong></p> : null}
              </section>
            ) : null}
            <h4>{isPrivateCustomer ? "Persönliche Stammdaten bearbeiten" : "Kundenstammdaten bearbeiten"}</h4>
            {leadDetailsDraft ? (
              <>
                <fieldset className="master-data-group"><legend>Allgemeine Angaben</legend><div className="add-customer-grid">
                      {isLeadCustomer(selectedLead) ? <label>Kundentyp<select className="input" value={leadDetailsDraft.customerKind || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? {
                        ...current,
                        customerKind: event.target.value as Lead["customerKind"],
                        contactName: event.target.value === "privat" ? current.company : event.target.value === "firma" ? "" : current.contactName,
                      } : current)}>
                        <option value="">Bitte auswählen</option><option value="firma">Firma</option><option value="privat">Privatkunde</option>
                      </select></label> : null}
                      <label>{leadDetailsDraft.customerKind === "privat" ? "Vor- und Nachname" : "Firmenname"}<input className="input" placeholder={leadDetailsDraft.customerKind === "privat" ? "Vor- und Nachname" : "Firmenname"} value={leadDetailsDraft.company} onChange={(event) => setLeadDetailsDraft((current) => current ? {
                        ...current,
                        company: event.target.value,
                        contactName: current.customerKind === "privat" ? event.target.value : current.contactName,
                      } : current)} /></label>
                      {!isPrivateCustomer ? <label>Namen bearbeiten (mit / trennen)<input className="input" placeholder="Mehrere Namen mit / trennen" value={leadDetailsDraft.contactName} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, contactName: event.target.value } : current)} /></label> : null}
                      {isPrivateCustomer || getCompanyContactPersons(selectedLead).length <= 1 || selectedLead.listId?.startsWith("crm-run-") ? <label>{isPrivateCustomer ? "Geburtsdatum" : "Geburtsdatum des Anrufziels"}<input className="input" type="date" value={leadDetailsDraft.birthDate || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, birthDate: event.target.value } : current)} />
                        {leadDetailsDraft.birthDate && !normalizeLeadBirthDate(leadDetailsDraft.birthDate) ? <span className="subtle">Gespeicherter Wert „{leadDetailsDraft.birthDate}“ ist nicht eindeutig. Bitte Geburtsdatum erneut auswählen.</span> : null}
                      </label> : null}
                      {currentUser?.role === "master" ? <label>Vertriebseinheit<select className="input" value={leadDetailsDraft.customerOwner || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, customerOwner: (event.target.value || undefined) as Lead["customerOwner"] } : current)}>
                        <option value="">Vertriebseinheit</option><option value="Agentur-Duic">Agentur-Duic</option><option value="BarmeniaGothaer">BarmeniaGothaer</option>
                      </select></label> : <label>Vertriebseinheit<input className="input" value="EIGENE" readOnly /></label>}
                </div></fieldset>
                <fieldset className="master-data-group"><legend>Kontakt</legend><div className="add-customer-grid">
                      <label>Telefon<input className="input" type="tel" value={leadDetailsDraft.phone} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, phone: event.target.value } : current)} /></label>
                      <label>Direktwahl / Mobil<input className="input" type="tel" value={leadDetailsDraft.directDial || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, directDial: event.target.value } : current)} /></label>
                      <label>E-Mail<input className="input" type="email" value={leadDetailsDraft.email || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, email: event.target.value } : current)} /></label>
                      {!isPrivateCustomer ? <label>Website<input className="input" type="url" value={leadDetailsDraft.website || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, website: event.target.value } : current)} /></label> : null}
                </div></fieldset>
                <fieldset className="master-data-group"><legend>Adresse</legend><div className="add-customer-grid">
                      <label>Straße und Hausnummer<input className="input" value={leadDetailsDraft.addressStreet || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, addressStreet: event.target.value } : current)} /></label>
                      <label>PLZ<input className="input" value={leadDetailsDraft.addressPostalCode || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, addressPostalCode: event.target.value } : current)} /></label>
                      <label>Ort<input className="input" value={leadDetailsDraft.addressCity || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, addressCity: event.target.value } : current)} /></label>
                      <label>Land<input className="input" value={leadDetailsDraft.addressCountry || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, addressCountry: event.target.value } : current)} /></label>
                </div></fieldset>
                      {!isPrivateCustomer ? <fieldset className="master-data-group"><legend>Unternehmensdaten</legend><div className="add-customer-grid">
                        <label>Branche<input className="input" value={leadDetailsDraft.industry || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, industry: event.target.value } : current)} /></label>
                        <label>Handelsregisternummer<input className="input" value={leadDetailsDraft.registryNumber || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, registryNumber: event.target.value } : current)} /></label>
                        <label>Registergericht<input className="input" value={leadDetailsDraft.registryCourt || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, registryCourt: event.target.value } : current)} /></label>
                        <label>Gründungsjahr<input className="input" type="number" min="1" step="1" value={leadDetailsDraft.foundedYear} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, foundedYear: event.target.value } : current)} /></label>
                        <label>Mitarbeiterzahl<input className="input" type="number" min="0" step="1" value={leadDetailsDraft.employeeCount} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, employeeCount: event.target.value } : current)} /></label>
                        <label>Umsatzsteuer-ID<input className="input" value={leadDetailsDraft.vatId || ""} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, vatId: event.target.value } : current)} /></label>
                      </div></fieldset> : null}
                <fieldset className="master-data-group"><legend>Bankverbindung</legend><div className="add-customer-grid">
                  <label>Kontoinhaber<input className="input" autoComplete="off" maxLength={140} value={leadDetailsDraft.bankDetails.accountHolder} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, bankDetails: { ...current.bankDetails, accountHolder: event.target.value } } : current)} /></label>
                  <label>Bank<input className="input" autoComplete="off" maxLength={140} value={leadDetailsDraft.bankDetails.bankName} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, bankDetails: { ...current.bankDetails, bankName: event.target.value } } : current)} /></label>
                  <label>IBAN<input className="input" autoComplete="off" maxLength={140} value={leadDetailsDraft.bankDetails.iban} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, bankDetails: { ...current.bankDetails, iban: event.target.value } } : current)} /></label>
                  <label>BIC<input className="input" autoComplete="off" maxLength={140} value={leadDetailsDraft.bankDetails.bic} onChange={(event) => setLeadDetailsDraft((current) => current ? { ...current, bankDetails: { ...current.bankDetails, bic: event.target.value } } : current)} /></label>
                </div></fieldset>
                <div className="detail-actions-row">
                  <button className="btn" disabled={busy} onClick={saveLeadStammdaten}>Stammdaten speichern</button>
                  {!isPrivateCustomer && selectedLead.callSource === "crm" && Number.isSafeInteger(selectedLead.crmCompanyId) ? (
                    <button className="btn ghost" disabled={busy || crmSyncing} onClick={() => void syncSelectedCompanyToCrm()}>
                      {crmSyncing ? "Abgleich läuft..." : "Firmendaten in CRM abgleichen"}
                    </button>
                  ) : null}
                </div>
              </>
            ) : null}
            {selectedLead.callSource === "crm" && !isPrivateCustomer ? (
              <details className="crm-related-data top-gap">
                <summary>Alle Stammdatenfelder aus der Firmendatenbank</summary>
                <dl className="report-facts crm-company-facts">
                  {crmCompanyStammdatenFields.map((key) => (
                    <div key={key}>
                      <dt>{formatCrmFieldLabel(key)}</dt>
                      <dd>{formatCrmFieldValue(companyData[key]) || "–"}</dd>
                    </div>
                  ))}
                </dl>
                {crmContacts.length ? (
                  <section className="crm-related-data"><h4>Geschäftsführer / Ansprechpartner</h4>
                    {crmContacts.map((person, index) => (
                      <article className="crm-related-card" key={`stammdaten-contact-${index}`}>
                        <strong>{formatCrmFieldValue(person.name) || "Kontakt"}</strong>
                        <span>{formatCrmFieldValue(person.title || person.position) || "–"}</span>
                        <span>Geburtsdatum: {formatCrmFieldValue(person.birthdate || person.birthDate) || "–"}</span>
                      </article>
                    ))}
                  </section>
                ) : null}
                {crmCustomFields.length ? (
                  <section className="crm-related-data"><h4>Zusätzliche Datenbankfelder</h4>
                    {crmCustomFields.map((field, index) => (
                      <article className="crm-related-card" key={`stammdaten-field-${index}`}>
                        <strong>{formatCrmFieldValue(field.field_name || field.fieldName)}</strong>
                        <span>{formatCrmFieldValue(field.field_value || field.fieldValue) || "–"}</span>
                      </article>
                    ))}
                  </section>
                ) : null}
              </details>
            ) : null}
          </div>

          <div className="detail-section" hidden={detailTab !== "crm" || isPrivateCustomer}>
            <h4>Übertragene Firmendaten</h4>
            <dl className="report-facts crm-company-facts">
              {companyFields.map(([key, value]) => {
                const formatted = formatCrmFieldValue(value);
                return <div key={key}><dt>{formatCrmFieldLabel(key)}</dt><dd>
                  {formatted.length > 240
                    ? <details><summary>Details anzeigen</summary><pre>{formatted}</pre></details>
                    : formatted}
                </dd></div>;
              })}
            </dl>
            {crmContacts.length ? <section className="crm-related-data"><h4>Ansprechpartner</h4>{crmContacts.map((person, index) => (
              <article className="crm-related-card" key={`contact-${index}`}>
                <strong>{formatCrmFieldValue(person.name) || "Kontakt"}</strong>
                <span>{formatCrmFieldValue(person.title || person.position)}</span>
                <span>Geburtsdatum: {formatCrmFieldValue(person.birthdate || person.birthDate) || "–"}</span>
                <span>{formatCrmFieldValue(person.phone || person.mobile)}</span>
                <span>{formatCrmFieldValue(person.email)}</span>
              </article>
            ))}</section> : null}
            {crmCustomFields.length ? <section className="crm-related-data"><h4>Individuelle Felder</h4>{crmCustomFields.map((field, index) => (
              <div className="crm-related-card" key={`field-${index}`}><strong>{formatCrmFieldValue(field.field_name || field.fieldName)}</strong><span>{formatCrmFieldValue(field.field_value || field.fieldValue)}</span></div>
            ))}</section> : null}
            {crmNotes.length ? <section className="crm-related-data"><h4>Firmennotizen</h4>{crmNotes.map((entry, index) => (
              <article className="crm-related-card" key={`note-${index}`}><p>{formatCrmFieldValue(entry.text || entry.note)}</p><span>{formatCrmFieldValue(entry.created_at || entry.createdAt)}</span></article>
            ))}</section> : null}
            {crmCalls.length ? <section className="crm-related-data"><h4>Frühere CRM-Anrufe</h4>{crmCalls.map((entry, index) => (
              <article className="crm-related-card" key={`call-${index}`}><strong>{formatCrmFieldValue(entry.outcome || entry.result || "Anruf")}</strong><span>{formatCrmFieldValue(entry.called_at || entry.created_at)}</span><p>{formatCrmFieldValue(entry.notes || entry.summary)}</p></article>
            ))}</section> : null}
            {crmEmails.length ? <section className="crm-related-data"><h4>CRM-E-Mails</h4>{crmEmails.map((entry, index) => (
              <article className="crm-related-card" key={`email-${index}`}><strong>{formatCrmFieldValue(entry.subject || "E-Mail")}</strong><span>{formatCrmFieldValue(entry.sent_at || entry.created_at)} · {formatCrmFieldValue(entry.to || entry.recipient)}</span><p>{formatCrmFieldValue(entry.body || entry.content)}</p></article>
            ))}</section> : null}
            {crmDocuments.length ? <section className="crm-related-data"><h4>Dokumente</h4>{crmDocuments.map((document, index) => {
              const content = typeof document.content === "string" ? document.content : "";
              const rawType = typeof document.content_type === "string" ? document.content_type : "application/octet-stream";
              const contentType = /^[\w.+-]+\/[\w.+-]+$/.test(rawType) ? rawType : "application/octet-stream";
              const fileName = formatCrmFieldValue(document.filename || document.name || `Dokument ${index + 1}`);
              return <article className="crm-related-card" key={`document-${index}`}>
                <strong>{fileName}</strong>
                <span>{formatCrmFieldValue(document.content_type)}</span>
                {content ? <a href={`data:${contentType};base64,${content}`} target="_blank" rel="noreferrer">Datei öffnen</a> : <span>Kein Dateiinhalt übertragen</span>}
              </article>;
            })}</section> : null}
          </div>

          <div className="detail-section" hidden={detailTab !== "products"}>
            <div className="portfolio-heading">
              <div className="portfolio-intro">
                <h4>Produkte &amp; Angebote</h4><p>Verträge und Angebote für diesen Kontakt verwalten.</p>
                <div className="portfolio-actions">
                  <button className="btn" disabled={busy} onClick={() => handleOpenProductModal()}>+ Produkt hinzufügen</button>
                  <button className="btn ghost" disabled={busy} onClick={() => handleOpenOfferModal()}>+ Angebot hinzufügen</button>
                </div>
              </div>
              <section className="production-summary" aria-label="Produktion beim Kunden">
                <div><h4>Produktion beim Kunden</h4><p>Summen der erfassten Ist-Werte aus Produkten und der erwarteten Werte aus policierten Angeboten; nicht erfasste Werte sind nicht enthalten.</p></div>
                <div className="production-metrics">
                  <div><span>Absatzeinheiten · Ist</span><strong>{production.actualUnits === undefined ? "–" : production.actualUnits.toLocaleString("de-DE", { maximumFractionDigits: 2 })}</strong></div>
                  <div><span>Provision · Ist</span><strong>{formatCurrencyEUR(production.actualCommission)}</strong></div>
                  <div><span>Absatzeinheiten · erwartet</span><strong>{production.expectedUnits === undefined ? "–" : production.expectedUnits.toLocaleString("de-DE", { maximumFractionDigits: 2 })}</strong></div>
                  <div><span>Provision · erwartet</span><strong>{formatCurrencyEUR(production.expectedCommission)}</strong></div>
                </div>
              </section>
            </div>
            <section className="crm-related-data portfolio-section">
              <div className="portfolio-section-heading">
                <div>
                  <h4>Bestehende Produkte</h4>
                  <p className="subtle">Hier stehen bereits laufende oder abgeschlossene Verträge. Der Gesamtbeitrag wird auf ein Jahr hochgerechnet.</p>
                </div>
                <span className="portfolio-count">{productDrafts.length}</span>
              </div>
              {productDrafts.length === 0 ? (
                <p className="subtle">Noch keine Produkte hinterlegt.</p>
              ) : (
                <div className="portfolio-table-wrap">
                  <table className="contacts-table portfolio-table">
                    <thead>
                      <tr>
                        <th>Kategorie</th>
                        <th>Produktname</th>
                        <th>Gesellschaft</th>
                        <th>Vertragsnummer</th>
                        <th>Beitrag (€)</th>
                        <th>Zahlungsweise</th>
                        <th>Jahresbeitrag</th>
                        <th>Beginn</th>
                        <th>Ablauf</th>
                        <th>PDF</th>
                        <th>Aktionen</th>
                      </tr>
                    </thead>
                    <tbody>
                      {productDrafts.map((product, index) => {
                        const annualContribution = calculateAnnualContribution(product.premium, product.paymentMethod);
                        return (
                          <tr key={product.id}>
                            <td><span className="category-label"><span aria-hidden="true">{PRODUCT_CATEGORIES.find((category) => category.value.toLowerCase() === product.category.toLowerCase())?.icon}</span>{product.category}</span></td>
                            <td><strong>{product.label}</strong></td>
                            <td>{product.insurer || "–"}</td>
                            <td>{product.contractNumber || "–"}</td>
                            <td>{formatCurrencyEUR(parseEuroAmount(product.premium) || 0)}</td>
                            <td>{PAYMENT_FREQUENCIES.find((f) => f.value === product.paymentMethod)?.label || product.paymentMethod}</td>
                            <td>{formatCurrencyEUR(annualContribution)}</td>
                            <td>{product.startDate ? new Date(product.startDate).toLocaleDateString("de-DE") : "–"}</td>
                            <td>{product.endDate ? new Date(product.endDate).toLocaleDateString("de-DE") : "–"}</td>
                            <td><button className="portfolio-document-button" disabled={busy} onClick={() => void openDocument("product", product.id, product.label)}>PDF</button></td>
                            <td><div className="portfolio-row-actions">
                              <button
                                className="portfolio-icon-button"
                                onClick={() => handleOpenProductModal(index)}
                                title="Bearbeiten"
                                aria-label={`${product.label} bearbeiten`}
                              >
                                ✎
                              </button>
                              <button
                                className="portfolio-icon-button delete"
                                onClick={() => handleDeleteProduct(index)}
                                title="Löschen"
                                aria-label={`${product.label} löschen`}
                              >
                                🗑
                              </button>
                            </div></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="crm-related-data portfolio-section">
              <div className="portfolio-section-heading">
                <div>
                  <h4>Angebote</h4>
                  <p className="subtle">Wird ein Angebot als policiert markiert, wird daraus automatisch ein bestehendes Produkt. Das Angebot bleibt hier als Verlauf erhalten.</p>
                </div>
                <span className="portfolio-count">{offerDrafts.length}</span>
              </div>
              {offerDrafts.length === 0 ? (
                <p className="subtle">Noch keine Angebote hinterlegt.</p>
              ) : (
                <div className="portfolio-table-wrap">
                  <table className="contacts-table portfolio-table">
                    <thead>
                      <tr>
                        <th>Kategorie</th>
                        <th>Produktname</th>
                        <th>Beitrag (€)</th>
                        <th>Zahlungsweise</th>
                        <th>Jahresbeitrag</th>
                        <th>Provision</th>
                        <th>Status</th>
                        <th>Beginn</th>
                        <th>Ablauf</th>
                        <th>PDF</th>
                        <th>Aktionen</th>
                      </tr>
                    </thead>
                    <tbody>
                      {offerDrafts.map((offer, index) => {
                        const locked = Boolean(offer.convertedProductId);
                        const annualContribution = calculateAnnualContribution(offer.premium, offer.paymentMethod);
                        const statusLabels: Record<LeadOfferDetail["status"], string> = {
                          "open": "Offen",
                          "accepted": "Angenommen",
                          "policied": "Policiert",
                          "rejected": "Abgelehnt",
                        };
                        return (
                          <tr key={offer.id}>
                            <td><span className="category-label"><span aria-hidden="true">{PRODUCT_CATEGORIES.find((category) => category.value.toLowerCase() === offer.category.toLowerCase())?.icon}</span>{offer.category}</span></td>
                            <td><strong>{offer.label}</strong></td>
                            <td>{offer.premium ? formatCurrencyEUR(parseEuroAmount(offer.premium) || 0) : "–"}</td>
                            <td>{PAYMENT_FREQUENCIES.find((f) => f.value === offer.paymentMethod)?.label || offer.paymentMethod}</td>
                            <td>{offer.premium ? formatCurrencyEUR(annualContribution) : "–"}</td>
                            <td>{offer.expectedCommissionEUR ? formatCurrencyEUR(offer.expectedCommissionEUR) : "–"}</td>
                            <td><strong>{statusLabels[offer.status]}</strong></td>
                            <td>{offer.startDate ? new Date(offer.startDate).toLocaleDateString("de-DE") : "–"}</td>
                            <td>{offer.endDate ? new Date(offer.endDate).toLocaleDateString("de-DE") : "–"}</td>
                            <td><button className="portfolio-document-button" disabled={busy} onClick={() => void openDocument("offer", offer.id, offer.label)}>PDF</button></td>
                            <td><div className="portfolio-row-actions">
                              {!locked && (
                                <>
                                  <button
                                    className="portfolio-icon-button"
                                    onClick={() => handleOpenOfferModal(index)}
                                    title="Bearbeiten"
                                    aria-label={`${offer.label} bearbeiten`}
                                  >
                                    ✎
                                  </button>
                                  <button
                                    className="portfolio-icon-button delete"
                                    onClick={() => handleDeleteOffer(index)}
                                    title="Löschen"
                                    aria-label={`${offer.label} löschen`}
                                  >
                                    🗑
                                  </button>
                                </>
                              )}
                            </div></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          <div className="detail-section" hidden={detailTab !== "history"}>
            <h4>Interaktionshistorie</h4>
            <p className="subtle">Änderungen mit mehreren Themen erscheinen in mehreren Kategorien und werden beim Löschen überall entfernt.</p>
            {HISTORY_CATEGORIES.map((category) => {
              const entries = history[category];
              const selected = selectedHistory[category] || [];
              const entryKey = (entry: HistoryEntry) => entry.kind === "activity" ? `activity:${entry.activity.id}` : `report:${entry.report.id}`;
              const selectedEntries = entries.filter((entry) => selected.includes(entryKey(entry)));
              return <section className="history-category" key={category}>
                <div className="history-category-heading">
                  <h4>{category} <span className="portfolio-count">{entries.length}</span></h4>
                  <div className="history-actions">
                    <button className="btn-small ghost" disabled={busy || !selectedEntries.length} onClick={() => void deleteHistoryEntries(category, selectedEntries)}>Markierte löschen</button>
                    <button className="btn-small danger" disabled={busy || !entries.length} onClick={() => void deleteHistoryEntries(category, entries)}>Alle löschen</button>
                  </div>
                </div>
                {!entries.length ? <p className="subtle">Keine Einträge vorhanden.</p> : <div className="activity-timeline">
                  {entries.map((entry) => {
                    const key = entryKey(entry);
                    return <div key={key} className="activity-item history-entry">
                      <label className="history-select">
                        <input type="checkbox" disabled={busy} checked={selected.includes(key)} aria-label={`${entry.kind === "activity" ? entry.activity.message : `Anruf: ${formatReportResult(entry.report)}`} in ${category} markieren`}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setSelectedHistory((current) => ({ ...current, [category]: checked
                              ? [...(current[category] || []), key]
                              : (current[category] || []).filter((id) => id !== key) }));
                          }} />
                        <span className="activity-date">{formatDate(entry.kind === "activity" ? entry.activity.createdAt : entry.report.conversationDate)}</span>
                      </label>
                      {entry.kind === "activity" ? <div className="activity-content">{entry.activity.message}</div> : <div className="activity-content">
                        <div className="activity-outcome">{formatReportResult(entry.report)}</div>
                        <div className="activity-summary">{entry.report.summary || "(Keine Notiz)"}</div>
                        {entry.report.appointmentAt ? <div className="activity-appointment">📅 Termin: {formatDate(entry.report.appointmentAt)}</div> : null}
                        {entry.report.nextCallAt ? <div className="subtle">Vereinbarter Rückruf: {formatDate(entry.report.nextCallAt)}</div> : null}
                        {!isPrivateCustomerReport(entry.report) ? <button className="btn-small ghost" onClick={() => openReportDetail(entry.report)}>Anrufdetails</button> : null}
                      </div>}
                    </div>;
                  })}
                </div>}
              </section>;
            })}
          </div>

          <div className="detail-section" hidden={detailTab !== "tasks"}>
            <h4>Notizen</h4>
            {selectedLead.note ? <div className="activity-item"><div className="activity-content">{selectedLead.note}</div></div> : null}
            {(selectedLead.notes || []).map((note) => (
              <div className="activity-item" key={note.id}>
                <div className="activity-date">{formatDate(note.createdAt)}</div>
                <div className="activity-content">{note.text}</div>
              </div>
            ))}
            <textarea
              placeholder="Neue Notiz hinzufügen..."
              className="notes-input"
              value={leadNoteDraft}
              onChange={(event) => setLeadNoteDraft(event.target.value)}
            />
            <div className="detail-actions-row">
              <button className="btn" disabled={busy || !leadNoteDraft.trim()} onClick={() => void handleSaveNote(selectedLead.id, leadNoteDraft)}>
                Notiz hinzufügen
              </button>
            </div>
          </div>

          <div className="detail-section" hidden={detailTab !== "tasks"}>
            <h4>Aufgaben</h4>
            <div className="task-form-grid">
              <input
                type="text"
                className="input"
                placeholder="Neue Aufgabe..."
                value={leadTaskTitleDraft}
                onChange={(event) => setLeadTaskTitleDraft(event.target.value)}
              />
              <input
                type="datetime-local"
                className="input"
                value={leadTaskDueAtDraft}
                onChange={(event) => setLeadTaskDueAtDraft(event.target.value)}
              />
              <select className="input" value={leadTaskAssignee} onChange={(event) => setLeadTaskAssignee(event.target.value as "user" | "gloria")}>
                <option value="user">Zuständig: Benutzer</option>
                <option value="gloria">Gloria einbeziehen</option>
              </select>
              <button className="btn" disabled={busy || !leadTaskTitleDraft.trim() || (leadTaskAssignee === "gloria" && !leadTaskDueAtDraft)} onClick={() => void handleAddLeadTask()}>
                Aufgabe anlegen
              </button>
            </div>
            {leadTaskAssignee === "gloria" ? <p className="subtle">Gloria ruft zum Fälligkeitszeitpunkt automatisch an. Bitte Datum und Uhrzeit festlegen.</p> : null}
            <div className="tasks-list top-gap">
              {(selectedLead.tasks || []).length === 0 ? (
                <p className="subtle">Keine Aufgaben vorhanden</p>
              ) : (
                (selectedLead.tasks || []).map((task) => (
                  <div key={task.id} className="task-card compact">
                    <div className="task-content">
                      <strong>{task.title}</strong>
                      <div className="subtle">Zuständig: {task.assignee === "gloria" ? "Gloria" : "Benutzer"}</div>
                      {task.scheduledAt ? <div className="subtle">Anruf von Gloria gestartet: {formatDate(task.scheduledAt)}</div> : null}
                      <div className="subtle">{task.dueAt ? `Fällig: ${formatDate(task.dueAt)}` : "Ohne Fälligkeitsdatum"}</div>
                      <div className="subtle">Status: {task.status === "done" ? "Erledigt" : "Offen"}</div>
                    </div>
                    {task.status !== "done" ? (
                      <div className="task-actions">
                        <button className="btn-small" disabled={busy} onClick={() => void handleCompleteLeadTask(task.id)}>
                          Erledigt
                        </button>
                      </div>
                    ) : null}
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="detail-section" hidden={detailTab !== "communication"}>
            <h4>Kommunikation</h4>
            <div className="task-form-grid">
              <input
                type="text"
                className="input"
                placeholder="Betreff"
                value={outlookSubjectDraft}
                onChange={(event) => setOutlookSubjectDraft(event.target.value)}
              />
              <input
                type="email"
                className="input"
                placeholder="Empfänger"
                value={outlookToDraft}
                onChange={(event) => setOutlookToDraft(event.target.value)}
              />
              <button className="btn" disabled={busy || !outlookSubjectDraft.trim()} onClick={() => void handleAddOutlookEmail()}>
                Mail protokollieren
              </button>
            </div>
            <textarea
              placeholder="Inhalt / Gesprächsnotiz zur E-Mail"
              className="notes-input top-gap"
              value={outlookBodyDraft}
              onChange={(event) => setOutlookBodyDraft(event.target.value)}
            />
            <div className="activity-timeline top-gap">
              {(selectedLead.emailHistory || []).length === 0 ? (
                <p className="subtle">Keine Kommunikationshistorie vorhanden</p>
              ) : (
                (selectedLead.emailHistory || []).map((entry) => (
                  <div key={entry.id} className="activity-item">
                    <div className="activity-date">{formatDate(entry.sentAt || entry.createdAt)}</div>
                    <div className="activity-content">
                      <div className="activity-outcome">{entry.source === "outlook" ? "Outlook" : "Gloria"}: {entry.subject}</div>
                      {entry.to ? <div className="activity-summary">An: {entry.to}</div> : null}
                      {entry.body ? <div className="activity-summary">{entry.body}</div> : null}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  function renderCalendarEntry(entry: CrmCalendarEntry) {
    const lead = data.leads.find((candidate) => candidate.id === entry.leadId);
    const overdue = entry.kind === "callback" && Date.parse(entry.at) < Date.now();
    return (
      <article key={entry.id} className={`agenda-entry ${entry.kind} ${overdue ? "overdue" : ""}`}>
        <div className="agenda-time">{new Date(entry.at).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}<small>{new Date(entry.at).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" })}</small></div>
        <div className="agenda-body">
          <span className={`event-label ${entry.kind}`}>{entry.kind === "appointment" ? "Termin" : entry.taskId ? "Gloria-Aufgabe" : "Wiedervorlage"}{overdue ? " · Überfällig" : ""}</span>
          <strong>{entry.company}</strong>
          {entry.contactName ? <span>{entry.contactName}</span> : null}
          <span className="subtle">{entry.topic}{entry.mode ? ` · ${entry.mode}` : ""}</span>
          {entry.taskId ? <span className="subtle">{entry.summary}</span> : null}
          {entry.phone ? <a href={`tel:${entry.phone}`}>{entry.phone}</a> : null}
        </div>
        <div className="task-actions">
          {entry.reportId ? <button className="btn-small ghost" onClick={() => {
            const report = data.reports.find((candidate) => candidate.id === entry.reportId);
            if (report) openReportDetail(report);
          }}>Anrufdetails</button> : null}
          {lead ? <button className="btn-small ghost" onClick={() => setSelectedLead(lead)}>Kontaktakte</button> : null}
          {entry.kind === "callback" && lead ? <>
            <button className="btn-small ghost" disabled={busy} onClick={() => openReschedule(entry)}>Verschieben</button>
            <button className="btn-small" disabled={busy} onClick={() => void handleCompleteCallback(entry)}>Erledigt</button>
          </> : null}
        </div>
      </article>
    );
  }

  function renderCalendar() {
    return (
      <div className="calendar-view">
        <div className="workspace-heading">
          <div><div className="eyebrow">Zeit für Ihre Kontakte</div><h2>Kalender</h2><p>Ihr gemeinsamer Kalender für CRM und manuelle Anrufe.</p></div>
        </div>
        <GloriaCalendar entries={sharedCalendarEntries} leads={calendarData.leads} onOpenReport={(entry) => {
          const report = calendarData.reports.find((candidate) => candidate.id === entry.reportId);
          if (report) openReportDetail(report);
          else setNotice("Der zugehörige Anrufreport ist nicht mehr verfügbar.");
        }} onOpenContact={setSelectedLead} onChanged={async () => { await reloadLiveData(); }} />
      </div>
    );
  }

  function openReportDetail(report: DashboardData["reports"][number]) {
    if (isPrivateCustomerReport(report)) return;
    setSelectedLead(null);
    setSelectedReport(report);
  }

  function isPrivateCustomerReport(report: DashboardData["reports"][number]) {
    return data.leads.some((lead) =>
      isLeadCustomer(lead) && lead.customerKind === "privat" && reportMatchesLead(report, lead),
    );
  }

  async function deleteCrmReport(report: DashboardData["reports"][number]) {
    const sourceLabel = getCallSource(report, calendarData.leads) === "manual" ? "Manueller Report" : "CRM-Report";
    if (!confirm(`${sourceLabel} für ${report.company} unwiderruflich löschen? Der Report und zugehörige Aufzeichnungen werden auch aus anderen Ansichten entfernt.`)) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/reports?reportId=${encodeURIComponent(report.id)}`, { method: "DELETE", credentials: "include" });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error || "CRM-Report konnte nicht gelöscht werden.");
      setSelectedReport(null);
      await reloadLiveData();
      setNotice(`✓ ${sourceLabel} gelöscht. Andere Anrufe bleiben unverändert.`);
    } catch (error) {
      setNotice(`✗ ${error instanceof Error ? error.message : "CRM-Report konnte nicht gelöscht werden."}`);
    } finally {
      setBusy(false);
    }
  }

  async function deleteAllCrmReports() {
    if (!confirm("Wirklich alle CRM-Gesprächsreports aus allen Kampagnen unwiderruflich löschen? Manuelle Einzelanrufe bleiben erhalten.")) return;
    setBusy(true);
    try {
      const response = await fetch("/api/reports?all=1&source=crm", { method: "DELETE", credentials: "include" });
      const payload = await response.json() as { error?: string; deletedReports?: number };
      if (!response.ok) throw new Error(payload.error || "CRM-Gesprächsreports konnten nicht gelöscht werden.");
      setSelectedReport(null);
      await reloadLiveData();
      setNotice(`✓ ${payload.deletedReports || 0} CRM-Gesprächsreports aus allen Kampagnen gelöscht.`);
    } catch (error) {
      setNotice(`✗ ${error instanceof Error ? error.message : "CRM-Gesprächsreports konnten nicht gelöscht werden."}`);
    } finally {
      setBusy(false);
    }
  }

  function renderCrmReports() {
    const listLeadIds = new Set(data.leads.filter((lead) => (lead.listId || "legacy") === filterCampaignListId).map((lead) => lead.id));
    const query = searchQuery.trim().toLowerCase();
    const reports = data.reports.filter((report) => {
      if (getCallSource(report, data.leads) !== "crm") return false;
      if (isPrivateCustomerReport(report)) return false;
      if (filterCampaignListId && (!report.leadId || !listLeadIds.has(report.leadId))) return false;
      return !query || `${report.company} ${report.contactName || ""} ${report.topic} ${report.summary}`.toLowerCase().includes(query);
    }).sort((a, b) => Date.parse(b.conversationDate) - Date.parse(a.conversationDate));
    return (
      <section className="surface">
        <div className="section-heading"><div><h3>CRM-Gesprächsreports</h3><p className="subtle">Anrufe aus Kampagnen, CRM-Wiedervorlagen und Gloria-Aufgaben. Manuelle Einzelanrufe bleiben im Bereich „Anrufe“.</p></div><div className="bulk-actions-row"><span className="subtle">{reports.length} Anrufe</span><button type="button" className="btn-small danger" disabled={busy || !data.reports.some((report) => getCallSource(report, calendarData.leads) === "crm" && !isPrivateCustomerReport(report))} onClick={() => void deleteAllCrmReports()}>Alle CRM-Reports löschen</button></div></div>
        <div className="contacts-toolbar">
          <input className="input" aria-label="CRM-Anrufe durchsuchen" placeholder="Kontakt, Thema oder Gespräch durchsuchen" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} />
          <select className="filter-select" aria-label="Anrufe nach Liste filtern" value={filterCampaignListId} onChange={(event) => setFilterCampaignListId(event.target.value)}>
            <option value="">Alle CRM-Anrufe</option>
            {importedLists.map((list) => <option value={list.listId} key={list.listId}>{list.listName}</option>)}
          </select>
        </div>
        {reports.length === 0 ? <p className="empty-state">Keine CRM-Anrufe in dieser Auswahl.</p> : <div className="contacts-list"><table className="contacts-table">
          <thead><tr><th>Kontakt</th><th>Ergebnis</th><th>Gespräch</th><th>Zusammenfassung</th><th>Aktion</th></tr></thead>
          <tbody>{reports.map((report) => <tr key={report.id}>
            <td><strong>{report.company}</strong><div className="subtle">{report.contactName || "Kein Ansprechpartner"}</div><div className="subtle">{report.topic}</div></td>
            <td title={formatOutcomeLabel(report.outcome)}>{formatReportResult(report)}</td><td>{formatDate(report.conversationDate)}</td>
            <td>{report.summary.replace(/---\s*GESPRAECHSPROTOKOLL[\s\S]*$/i, "").slice(0, 220) || "Noch keine Zusammenfassung"}</td>
            <td><div className="task-actions"><button className="btn-small" onClick={() => openReportDetail(report)}>Anrufdetails</button><button type="button" className="btn-small danger" disabled={busy} onClick={() => void deleteCrmReport(report)}>Löschen</button></div></td>
          </tr>)}</tbody>
        </table></div>}
      </section>
    );
  }

  function renderReportDetail() {
    if (!selectedReport || isPrivateCustomerReport(selectedReport)) return null;
    const manual = getCallSource(selectedReport, calendarData.leads) === "manual";
    const sourceLabel = manual ? "Manuelle Anrufdetails" : "CRM-Anrufdetails";
    const lead = calendarData.leads.find((candidate) => candidate.id === selectedReport.leadId)
      || data.leads.find((candidate) => candidate.id === selectedReport.leadId);
    return (
      <div className="detail-overlay" onClick={(event) => { if (event.target === event.currentTarget) setSelectedReport(null); }}>
        <div ref={reportPanelRef} className="contact-detail-panel" role="dialog" aria-modal="true" tabIndex={-1} aria-label={`${sourceLabel} ${selectedReport.company}`}>
          <div className="detail-header"><div><div className="eyebrow">{sourceLabel}</div><h3>{selectedReport.company}</h3></div><button aria-label="Anrufdetails schließen" onClick={() => setSelectedReport(null)}>✕</button></div>
          <div className="detail-body">
            <div className="detail-section"><h4>Gesprächsergebnis</h4>
              <dl className="report-facts"><div><dt>Ansprechpartner</dt><dd>{selectedReport.contactName || "-"}</dd></div><div><dt>Thema</dt><dd>{selectedReport.topic}</dd></div><div><dt>Angerufene Nummer</dt><dd>{selectedReport.calledPhone || selectedReport.directDial || lead?.phone || "-"}</dd></div><div><dt>Datum</dt><dd>{formatDate(selectedReport.conversationDate)}</dd></div><div><dt>Ergebnis</dt><dd title={formatOutcomeLabel(selectedReport.outcome)}>{formatReportResult(selectedReport)}</dd></div><div><dt>Versuche</dt><dd>{selectedReport.attempts}</dd></div></dl>
              {selectedReport.appointmentAt ? <p>Termin: {formatDate(selectedReport.appointmentAt)}{selectedReport.appointmentMode ? ` · ${selectedReport.appointmentMode}` : ""}</p> : null}
              {selectedReport.nextCallAt ? <p>Im Gespräch vereinbarter Rückruf: {formatDate(selectedReport.nextCallAt)}</p> : null}
              {lead?.status === "wiedervorlage" && lead.nextCallAt ? <p>Aktuelle Wiedervorlage: {formatDate(lead.nextCallAt)}</p> : null}
              {lead && !manual ? <button className="btn-small ghost" onClick={() => { setSelectedReport(null); setSelectedLead(lead); }}>Kontaktakte öffnen</button> : null}
            </div>
            <div className="detail-section"><h4>Zusammenfassung</h4><p className="report-summary">{selectedReport.summary.replace(/---\s*GESPRAECHSPROTOKOLL[\s\S]*$/i, "").trim() || "Noch keine Zusammenfassung vorhanden."}</p></div>
            <div className="detail-section"><h4>Gesprächsprotokoll</h4>
              {reportTranscriptLoading ? <p className="subtle">Protokoll wird geladen …</p> : null}
              {reportTranscriptError ? <p role="alert">{reportTranscriptError}</p> : null}
              {!reportTranscriptLoading && reportTranscript.length === 0 ? <p className="subtle">Noch kein Wort-für-Wort-Protokoll vorhanden.</p> : null}
              {reportTranscript.map((turn, index) => <div className="activity-item" key={index}><strong>{turn.speaker}</strong><p className="report-summary">{turn.text}</p>{turn.latencyMs !== undefined ? <small className="subtle">Reaktionszeit: {turn.latencyMs} ms</small> : null}</div>)}
            </div>
            {selectedReport.recordingUrl && selectedReport.recordingConsent ? <div className="detail-section"><h4>Aufnahme</h4><audio controls preload="none" src={`/api/reports/recording?url=${encodeURIComponent(selectedReport.recordingUrl)}`} /></div> : null}
            {selectedReport.outcome === "Termin" && selectedReport.callSid ? <div className="detail-section"><h4>Kundenterminbogen</h4><a className="btn-small ghost" href={`/api/export/appointment-form?callSid=${encodeURIComponent(selectedReport.callSid)}`} target="_blank" rel="noreferrer">PDF öffnen</a></div> : null}
            <p className="subtle">E-Mail-Report an: {selectedReport.emailedTo || "-"}</p>
            {selectedReport.callSid ? <p className="subtle">Anruf-ID: {selectedReport.callSid}</p> : null}
            <button className="btn-small danger" disabled={busy} onClick={() => void deleteCrmReport(selectedReport)}>{manual ? "Manuellen Report löschen" : "CRM-Report löschen"}</button>
          </div>
        </div>
      </div>
    );
  }

  function renderCampaigns() {
    const runningListIds = new Set(importedLists.filter((list) => list.active || list.currentlyDialing).map((list) => list.listId));
    const activeLists = importedLists.filter((list) => runningListIds.has(list.listId));
    const completedLists = importedLists.filter((list) => !runningListIds.has(list.listId));

    const renderCampaignList = (list: CampaignListSummary) => {
      const leads = (data.leads || []).filter((lead) => (lead.listId || "legacy") === list.listId);
      const isRunning = runningListIds.has(list.listId);
      const progress = list.total ? Math.round(((list.total - list.pending) / list.total) * 100) : 0;
      const sourceList = firmLists.find((entry) => entry.listId === list.sourceListId);
      return (
        <article key={list.listId} className={`campaign-item ${isRunning ? "campaign-running" : ""}`}>
          <div className="campaign-heading">
            <div>
              <span className="eyebrow">{list.sourceListId ? "Kampagnenlauf" : "Anrufkampagne"}</span>
              <strong>{list.campaignTopic || list.listName}</strong>
              {sourceList ? <span className="subtle">{sourceList.listName}</span> : null}
              <div className="subtle">{list.total} Kontakte | {list.pending} offen | {list.called} angerufen | {list.appointments} Termine</div>
            </div>
            <span className={`campaign-state ${isRunning ? "running" : "stopped"}`}>{isRunning ? (list.currentlyDialing ? "Gloria ruft an" : "Aktiv") : (list.pending === 0 ? "Beendet" : "Gestoppt")}</span>
          </div>
          <div className="campaign-progress" aria-label={`${progress}% bearbeitet`}><span style={{ width: `${progress}%` }} /></div>
          <div className="campaign-controls">
            <button className="btn-small" disabled={busy || refreshing || isRunning || list.pending === 0} onClick={() => void startCampaignList(list)}>{list.sourceListId ? "Fortsetzen" : "Starten"}</button>
            <button className="btn-small ghost" disabled={busy || !isRunning} onClick={() => void controlCampaignList(list.listId, "stop")}>Stoppen</button>
            <button className="btn-small ghost" onClick={() => { setSearchQuery(""); setFilterCampaignListId(list.listId); }}>Kontakte öffnen ({leads.length})</button>
            <button className="btn-small ghost" onClick={() => { setSearchQuery(""); setFilterCampaignListId(list.listId); setCampaignTab("calls"); }}>Anrufdetails</button>
            <button
              className="btn-small danger"
              disabled={busy || isRunning}
              title={isRunning ? "Bitte erst stoppen, bevor die Kampagne gelöscht wird." : "Kampagne löschen"}
              onClick={() => void controlCampaignList(list.listId, "delete")}
            >
              Kampagne löschen
            </button>
          </div>
        </article>
      );
    };

    const renderFirmList = (list: FirmListSummary) => {
      const progress = enrichmentProgress?.listId === list.listId ? enrichmentProgress : null;
      return (
        <article key={list.listId} className="firm-list-item">
          <div className="campaign-heading">
            <div>
              <span className="eyebrow">Firmenliste aus dem CRM</span>
              <strong>{list.listName}</strong>
              <div className="subtle">{list.total} Firmen · {list.withPhone} mit Telefonnummer · {list.withEmail} mit E-Mail</div>
              <div className="firm-list-missing-preview">
                {list.missingFields.length
                  ? `Fehlende Angaben: ${list.missingFields.slice(0, 3).map((field) => `${field.label} ${field.count}×`).join(" · ")}${list.missingFields.length > 3 ? " …" : ""}`
                  : "Alle prüfbaren Stammdaten sind vorhanden"}
              </div>
            </div>
            <span className={`campaign-state ${progress?.status === "running" ? "running" : "stopped"}`}>
              {progress?.status === "running" ? "Recherche läuft" : "Bereit"}
            </span>
          </div>
          {progress?.status === "running" ? (
            <div className="firm-list-progress" role="status" aria-live="polite">
              <div className="campaign-progress" aria-label={`${progress.current} von ${progress.total} Firmen recherchiert`}>
                <span style={{ width: `${progress.total ? Math.round((progress.current / progress.total) * 100) : 0}%` }} />
              </div>
              <span>{progress.current}/{progress.total} Firmen · {progress.currentCompany ? `Aktuell: ${progress.currentCompany}` : "Wird vorbereitet"}</span>
            </div>
          ) : null}
          <div className="campaign-controls">
            <button className="btn-small ghost" onClick={() => { setSearchQuery(""); setFilterCampaignListId(list.listId); }}>Liste öffnen ({list.total})</button>
            <button
              className="btn-small ghost"
              disabled={enrichmentAnalysisLoading === list.listId}
              onClick={() => void analyzeFirmList(list)}
            >
              {enrichmentAnalysisLoading === list.listId
                ? "Felder werden geprüft …"
                : progress?.status === "running" ? "Fortschritt ansehen" : "Fehlende Daten prüfen"}
            </button>
            <button className="btn-small" disabled={busy || refreshing} onClick={() => void startCampaignList(list)}>Kampagne starten</button>
            <button
              className="btn-small danger"
              disabled={busy || campaignLists.some((campaign) => campaign.sourceListId === list.listId && (campaign.active || campaign.currentlyDialing))}
              title={campaignLists.some((campaign) => campaign.sourceListId === list.listId && (campaign.active || campaign.currentlyDialing))
                ? "Bitte erst alle zugehörigen Kampagnen stoppen."
                : "Übertragene Firmenliste löschen"}
              onClick={() => void deleteTransferredFirmList(list)}
            >
              Firmenliste löschen
            </button>
          </div>
        </article>
      );
    };

    return (
      <div className="campaigns-view">
        <div className="workspace-heading">
          <div><div className="eyebrow">Von der Firmenliste zum Gespräch</div><h2>Firmenlisten & Kampagnen</h2><p>Firmenlisten bleiben themenfrei. Für jeden Kampagnenlauf wählen Sie ein eigenes Gesprächsthema.</p></div>
          <button className="btn" onClick={() => { setCampaignTab("lists"); setFilterCampaignListId(""); setShowImportForm((value) => !value); }}>{showImportForm ? "Import schließen" : "+ Anrufliste importieren"}</button>
        </div>
        <div className="subnav" aria-label="Kampagnenbereiche">
          {([
            ["lists", `Firmenlisten & Kampagnen (${firmLists.length + importedLists.length})`],
            ["prospects", `Termin-Interessenten (${appointmentProspects.length})`],
            ["followups", `Follow-ups (${callbacks.length})`],
            ["calls", `Gesprächsreports (${data.reports.length})`],
          ] as const).map(([tab, label]) => <button key={tab} className={campaignTab === tab ? "active" : ""} aria-pressed={campaignTab === tab} onClick={() => { setCampaignTab(tab); setSelectedLeadIds([]); }}>{label}</button>)}
        </div>
        {campaignTab === "lists" ? <>
        {showImportForm ? renderSettings() : null}
        {filterCampaignListId ? <>
          <div className="list-breadcrumb"><button className="btn-small ghost" onClick={() => { setFilterCampaignListId(""); setSearchQuery(""); }}>← Zur Übersicht</button><strong>{firmLists.find((list) => list.listId === filterCampaignListId)?.listName || (campaignLists.find((list) => list.listId === filterCampaignListId)?.campaignTopic ? `Kampagnenlauf: ${campaignLists.find((list) => list.listId === filterCampaignListId)?.campaignTopic}` : campaignLists.find((list) => list.listId === filterCampaignListId)?.listName) || "Firmenliste"}</strong></div>
          {renderContacts()}
        </> : <div className="surface">
        <section className="task-section">
          <div className="section-heading"><h3>Übertragene Firmenlisten</h3><span className="subtle">Eine Liste kann für mehrere Kampagnen verwendet werden.</span></div>
          {firmLists.length === 0 ? <p className="subtle">Noch keine Firmenliste aus dem CRM übertragen.</p> : <div className="campaign-list">{firmLists.map(renderFirmList)}</div>}
        </section>
        <section className="task-section">
          <div className="section-heading"><h3>Aktive Kampagnenläufe</h3><span className="subtle">Gloria arbeitet die gewählte Kampagne ab.</span></div>
          {activeLists.length === 0 ? <p className="subtle">Keine aktive Anrufliste.</p> : <div className="campaign-list">{activeLists.map(renderCampaignList)}</div>}
        </section>
        <section className="task-section">
          <div className="section-heading"><h3>Beendete & gestoppte Kampagnenläufe</h3><span className="subtle">Eine Firmenliste kann erneut mit einer anderen Kampagne gestartet werden.</span></div>
          {completedLists.length === 0 ? <p className="subtle">Keine beendeten oder gestoppten Kampagnenläufe.</p> : <div className="campaign-list">{completedLists.map(renderCampaignList)}</div>}
        </section>
        {firmLists.length === 0 && importedLists.length === 0 ? <div className="empty-state"><h3>Ihre erste Kampagne beginnt mit einer Firmenliste</h3><p>Übertragen Sie Firmen aus einer gespeicherten CRM-Suche oder importieren Sie eine Anrufliste.</p><button className="btn" onClick={() => setShowImportForm(true)}>Anrufliste importieren</button></div> : null}
        </div>}
        </> : null}
        {campaignTab === "prospects" ? renderConversions() : null}
        {campaignTab === "calls" ? renderCrmReports() : null}
        {campaignTab === "followups" ? <div className="surface">
        <section className="task-section">
        <div className="section-heading"><h3>Follow-ups & Wiedervorlagen</h3><span className="subtle">Nur offene Rückrufe und noch nicht gestartete Gloria-Aufgaben</span></div>
        {callbacks.length === 0 ? (
          <p className="subtle">Keine ausstehenden Follow-ups</p>
        ) : (
          <div className="tasks-list">
            {callbacks.map(renderCalendarEntry)}
          </div>
        )}
        </section>
        </div> : null}
      </div>
    );
  }

  function renderSettings() {
    return (
      <div className="settings-view">
        <section>
          <div className="settings-panel">
            <h3>Anrufliste importieren</h3>
            <p className="subtle">CSV, XLSX oder XLS mit Firma / Name, Telefonnummer und optionalen Kontaktdaten.</p>
            <label>Listenname
            <input
              type="text"
              placeholder="Listenname"
              value={importListName}
              onChange={(e) => setImportListName(e.target.value)}
              className="input"
            />
            </label>
            <label>Gesprächsthema<select className="input" value={importTopic} onChange={(event) => setImportTopic(event.target.value)}>{campaignTopics.map((topic) => <option value={topic} key={topic}>{topic}</option>)}</select></label>
            <label>Importdatei
            <input
              type="file"
              accept=".csv,.xlsx,.xls"
              onChange={(e) => setImportFile(e.target.files?.[0] || null)}
              className="input"
            />
            </label>
            <button className="btn" disabled={!importFile || !importListName || busy} onClick={() => void handleFileImport()}>
              Importieren
            </button>
          </div>

        </section>
      </div>
    );
  }

  // ========================================================================
  // RENDER
  // ========================================================================

  if (loading) {
    return withAppShell(
      <div className={`gloria-crm app-container ${embedded ? "embedded" : ""} loading`}>
        <div className="loading-spinner">
          <p>{notice}</p>
        </div>
      </div>,
    );
  }

  const crmWorkspace = (
    <div className={`gloria-crm app-container ${embedded ? "embedded" : ""}`}>
      {activeView === "dashboard" || activeView === "companies" ? <div className="crm-overview">
        <div className="workspace-intro"><h2>Ihr CRM-Arbeitsbereich</h2><p>Kampagnen und Kunden übersichtlich verwalten.</p></div>
        <div className="workspace-metrics four" aria-label="CRM-Übersicht">
          <div className="workspace-metric"><span className="workspace-metric-icon" aria-hidden="true">◫</span><div><strong>{companyCustomers.length}</strong><span>Kunden</span></div></div>
          <div className="workspace-metric"><span className="workspace-metric-icon purple" aria-hidden="true">▦</span><div><strong>{importedLists.filter((list) => list.active || list.currentlyDialing).length}</strong><span>Aktive Kampagnen</span></div></div>
          <div className="workspace-metric"><span className="workspace-metric-icon amber" aria-hidden="true">↻</span><div><strong>{callbacks.length}</strong><span>Offene Follow-ups</span></div></div>
          <div className="workspace-metric"><span className="workspace-metric-icon green" aria-hidden="true">✓</span><div><strong>{reportingStats.appointments}</strong><span>Termine in CRM-Reports</span></div></div>
        </div>
      </div> : null}
      <nav className={`app-nav ${embedded ? "embedded" : ""}`} aria-label="CRM-Arbeitsbereiche">
        {([
          ["dashboard", "Dashboard"], ["campaigns", "Kampagnen"], ["companies", "Kunden"],
          ["calendar", "Kalender"], ["profile", "Profil / CRM-Verbindung"],
        ] as const).map(([workspace, label]) => (
          <button key={workspace} className={`nav-btn ${activeView === workspace ? "active" : ""}`} aria-current={activeView === workspace ? "page" : undefined} onClick={() => navigateWorkspace(workspace)}>{label}</button>
        ))}
        <button className="nav-btn" disabled={refreshing || busy} aria-busy={refreshing} onClick={() => void refreshCrm()}>{refreshing ? "Wird aktualisiert …" : "Aktualisieren"}</button>
      </nav>
      {notice ? <div className={`crm-notice ${notice.startsWith("✗") ? "error" : ""} ${selectedLead ? "floating" : ""}`} role="status" aria-live="polite"><span>{notice}</span><button aria-label="Meldung schließen" onClick={() => setNotice("")}>✕</button></div> : null}
      {outboundQueueError ? <div className="crm-notice error" role="alert">{outboundQueueError}</div> : null}
      {outboundQueue ? <aside className="outbound-queue-status" role="status" aria-live="polite">
        <strong>Gloria arbeitet: {outboundQueue.active}/{MAX_CONCURRENT_OUTBOUND_CALLS} Anrufe laufen</strong>
        {outboundQueue.activeCalls.map((call) => <span key={call.id}> · {call.company}</span>)}
        {outboundQueue.queued.map((call) => <span key={call.id}> · {call.company} wartet auf Position {call.position}</span>)}
        {outboundQueue.failed.map((call) => <span className="queue-failure" key={call.id}> · {call.company}: Anrufstart fehlgeschlagen – {call.error}</span>)}
      </aside> : null}

      <main className={`app-main ${embedded ? "embedded" : ""}`}>
        {activeView === "dashboard" && renderDashboard()}
        {activeView === "campaigns" && renderCampaigns()}
        {activeView === "companies" && renderContacts()}
        {activeView === "calendar" && renderCalendar()}
        {activeView === "profile" && renderProfile()}
      </main>
      {renderLeadDetail()}
      {renderReportDetail()}
      {reschedulingEntry ? <div className="reschedule-overlay"><form ref={rescheduleDialogRef} role="dialog" aria-modal="true" aria-label="Wiedervorlage verschieben" tabIndex={-1} className="surface reschedule-dialog" onSubmit={(event) => { event.preventDefault(); void handleRescheduleCallback(); }}>
        <h3>Wiedervorlage verschieben</h3><p>{reschedulingEntry.company}</p>
        <label>Neuer Zeitpunkt<input className="input" type="datetime-local" required value={rescheduleAt} onChange={(event) => setRescheduleAt(event.target.value)} /></label>
        <div className="detail-actions-row"><button type="button" className="btn-small ghost" onClick={() => setReschedulingEntry(null)}>Abbrechen</button><button className="btn" disabled={busy || !rescheduleAt}>Speichern</button></div>
      </form></div> : null}
      {enrichmentDialogList ? (() => {
        const progress = enrichmentProgress?.listId === enrichmentDialogList.listId ? enrichmentProgress : null;
        const missingCount = enrichmentDialogList.missingFields.reduce((total, field) => total + field.count, 0);
        const researchErrors = progress?.results.filter((result) => result.error || result.crmSyncError).length || 0;
        const isAnalyzing = enrichmentAnalysisLoading === enrichmentDialogList.listId;
        return (
          <div className="reschedule-overlay enrichment-overlay" onClick={(event) => {
            if (event.target === event.currentTarget) setEnrichmentDialogList(null);
          }}>
            <section className="surface enrichment-dialog" role="dialog" aria-modal="true" aria-labelledby="enrichment-dialog-title">
              <header className="enrichment-dialog-header">
                <div>
                  <span className="eyebrow">Datenqualität der Firmenliste</span>
                  <h3 id="enrichment-dialog-title">Fehlende Angaben erkennen</h3>
                  <p>{enrichmentDialogList.listName} · {enrichmentDialogList.total} Firmen</p>
                </div>
                <button className="enrichment-close" aria-label="Popup schließen" onClick={() => setEnrichmentDialogList(null)}>✕</button>
              </header>

              {isAnalyzing ? (
                <div className="enrichment-checking" role="status" aria-live="polite">
                  <strong>Fehlende Angaben werden ermittelt …</strong>
                  <span>Gloria prüft die aktuellen Stammdaten dieser Firmenliste.</span>
                </div>
              ) : enrichmentDialogList.missingFields.length ? (
                <>
                  <div className="enrichment-selection-heading">
                    <strong>Welche Felder sollen recherchiert werden?</strong>
                    <div>
                      <button type="button" className="btn-small ghost" disabled={Boolean(progress?.status === "running")} onClick={() => setSelectedEnrichmentFields(enrichmentDialogList.missingFields.map((field) => field.key))}>Alle auswählen</button>
                      <button type="button" className="btn-small ghost" disabled={Boolean(progress?.status === "running")} onClick={() => setSelectedEnrichmentFields([])}>Auswahl aufheben</button>
                    </div>
                  </div>
                  <div className="enrichment-field-grid">
                    {enrichmentDialogList.missingFields.map((field) => (
                      <label className={`enrichment-field-card ${selectedEnrichmentFields.includes(field.key) ? "selected" : ""}`} key={field.key}>
                        <input
                          type="checkbox"
                          checked={selectedEnrichmentFields.includes(field.key)}
                          disabled={isAnalyzing || progress?.status === "running"}
                          onChange={(event) => setSelectedEnrichmentFields((current) => event.target.checked
                            ? [...current, field.key]
                            : current.filter((key) => key !== field.key))}
                        />
                        <span>{field.label}</span>
                        <strong>{field.count} <small>{field.count === 1 ? "Firma" : "Firmen"}</small></strong>
                      </label>
                    ))}
                  </div>
                </>
              ) : (
                <div className="enrichment-empty">
                  <strong>Keine fehlenden Stammdaten gefunden</strong>
                  <span>Die prüfbaren Felder dieser Liste sind bereits ausgefüllt.</span>
                </div>
              )}

              {progress ? (
                <section className="enrichment-progress-panel" aria-live="polite">
                  <div className="enrichment-progress-heading">
                    <strong>{progress.status === "running" ? "Gloria recherchiert im Web" : "Recherche abgeschlossen"}</strong>
                    <span>{progress.current} / {progress.total} Firmen</span>
                  </div>
                  <div className="campaign-progress" aria-label={`${progress.current} von ${progress.total} Firmen recherchiert`}>
                    <span style={{ width: `${progress.total ? Math.round((progress.current / progress.total) * 100) : 0}%` }} />
                  </div>
                  {progress.currentCompany ? <p>Aktuelle Firma: <strong>{progress.currentCompany}</strong></p> : null}
                  {progress.status === "completed" ? (
                    <p className="enrichment-summary">
                      {progress.updatedFieldCount} Feld(er) ergänzt
                      {researchErrors ? ` · ${researchErrors} Firma(n) mit Recherche- oder CRM-Synchronisierungshinweisen` : ""}
                    </p>
                  ) : <p className="subtle">Die Recherche läuft im Hintergrund. Sie können das Fenster schließen und den Fortschritt später wieder öffnen.</p>}
                  <div className="enrichment-results">
                    {progress.results.filter((result) => result.fields.length || result.sources.length || result.error || result.crmSyncError).map((result, index) => (
                      <article className="enrichment-result" key={`${result.company}-${index}`}>
                        <strong>{result.company}</strong>
                        {result.fields.length ? (
                          <ul>{result.fields.map((field) => <li key={`${field.label}-${field.value}`}><span>{field.label}:</span> {field.value}</li>)}</ul>
                        ) : result.error ? <p className="enrichment-error">{result.error}</p> : <p className="subtle">Keine belegbaren fehlenden Werte gefunden.</p>}
                        {result.crmSyncError ? <p className="enrichment-error">In Gloria gespeichert, aber nicht mit der Firmendatenbank abgeglichen: {result.crmSyncError}</p> : null}
                        {result.sources.length ? (
                          <div className="enrichment-sources">
                            <span>Quellen:</span>
                            {result.sources.map((source) => <a key={source.url} href={source.url} target="_blank" rel="noreferrer">{source.title}</a>)}
                          </div>
                        ) : null}
                      </article>
                    ))}
                  </div>
                </section>
              ) : null}

              <p className="enrichment-consent">
                Bei der Recherche werden Firmenname und vorhandene, nicht sensible Firmenstammdaten an OpenAI-Websuche übermittelt.
                Die OpenAI-Nutzung kann API-Kosten verursachen. Gloria ergänzt ausschließlich derzeit leere Felder.
                Gefundene Daten werden in Gloria gespeichert und mit der Firmendatenbank abgeglichen.
              </p>
              <footer className="detail-actions-row">
                <button className="btn-small ghost" onClick={() => setEnrichmentDialogList(null)}>Schließen</button>
                {isAnalyzing || progress?.status === "running" ? null : (
                  <button
                    className="btn"
                    disabled={missingCount === 0 || selectedEnrichmentFields.length === 0 || !enrichmentDialogList.missingFields.length}
                    onClick={() => void startMissingDataResearch(enrichmentDialogList, selectedEnrichmentFields)}
                  >
                    {progress?.status === "completed" ? "Ausgewählte Felder erneut recherchieren" : "Ausgewählte Felder recherchieren"}
                  </button>
                )}
              </footer>
            </section>
          </div>
        );
      })() : null}
      {campaignStartListId ? (
        <div className="reschedule-overlay">
          <form
            className="surface reschedule-dialog campaign-start-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="campaign-start-title"
            onSubmit={confirmCampaignStart}
          >
            <h3 id="campaign-start-title">Kampagne für diese Firmenliste wählen</h3>
            <p>{firmLists.find((list) => list.listId === campaignStartListId)?.listName || "Firmenliste"}</p>
            <label>
              Kampagne / Gesprächsthema
              <select
                className="input"
                required
                value={campaignStartTopic}
                disabled={busy}
                onChange={(event) => setCampaignStartTopic(event.target.value)}
              >
                <option value="">Bitte auswählen</option>
                {campaignTopics.map((topic) => <option value={topic} key={topic}>{topic}</option>)}
              </select>
            </label>
            <section className="campaign-contact-selection">
              <h4>Ansprechpartner für diesen Kampagnenlauf</h4>
              <p className="subtle">Firmen mit genau einem Ansprechpartner werden automatisch übernommen. Bei mehreren Personen wählen Sie mindestens eine aus. Nur ausgewählte Personen erhalten einen Kampagnenkontakt.</p>
              {campaignStartLeads.filter((lead) => getCompanyContactPersons(lead).length > 1).map((lead) => (
                <fieldset key={lead.id}>
                  <legend>{lead.company}</legend>
                  {getCompanyContactPersons(lead).map((person) => (
                    <label className="campaign-person-option" key={person.name}>
                      <input type="checkbox" disabled={busy} checked={(campaignContactSelections[lead.id] || []).includes(person.name)}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setCampaignContactSelections((current) => ({
                            ...current,
                            [lead.id]: checked ? [...(current[lead.id] || []), person.name] : (current[lead.id] || []).filter((name) => name !== person.name),
                          }));
                        }} />
                      <span><strong>{person.name}</strong><small>{person.title || "Ansprechpartner"} · Geburtsdatum: {person.birthDate || "–"}</small></span>
                    </label>
                  ))}
                </fieldset>
              ))}
            </section>
            {campaignStartError ? <p role="alert">{campaignStartError}</p> : null}
            <div className="detail-actions-row">
              <button type="button" className="btn-small ghost" disabled={busy} onClick={() => setCampaignStartListId(null)}>Abbrechen</button>
              <button className="btn" disabled={busy || !campaignStartTopic || campaignStartLeads.some((lead) => getCompanyContactPersons(lead).length > 1 && !campaignContactSelections[lead.id]?.length)}>Kampagne starten</button>
            </div>
          </form>
        </div>
      ) : null}

      {documentTarget && (
        <div className="modal-overlay">
          <div className="modal document-dialog" role="dialog" aria-modal="true" aria-labelledby="document-dialog-title">
            <div className="document-dialog-heading">
              <div><h3 id="document-dialog-title">PDF-Dokument</h3><p className="subtle">{documentTarget.label}</p></div>
              <button className="portfolio-icon-button" aria-label="Dokumentdialog schließen" disabled={documentBusy} onClick={() => setDocumentTarget(null)}>✕</button>
            </div>
            {documentInfo === null && !documentError ? <p className="subtle">Dokument wird geprüft …</p> : null}
            {documentInfo?.exists ? (
              <div className="document-current">
                <a href={`/api/crm/document?${new URLSearchParams({ leadId: documentTarget.leadId, kind: documentTarget.kind, itemId: documentTarget.itemId })}`} target="_blank" rel="noreferrer">📄 {documentInfo.fileName || "PDF öffnen"}</a>
                <button className="btn-small ghost" disabled={documentBusy} onClick={() => void deleteDocument()}>PDF löschen</button>
              </div>
            ) : documentInfo ? <p className="subtle">Noch keine PDF hinterlegt.</p> : null}
            <label>PDF auswählen (max. 4 MB)
              <input className="input" type="file" accept=".pdf,application/pdf" disabled={documentBusy || !documentInfo} onChange={(event) => {
                setDocumentFile(event.target.files?.[0] || null);
                event.target.value = "";
              }} />
            </label>
            {documentFile ? <p className="subtle">Ausgewählt: {documentFile.name}</p> : null}
            {documentError ? <p className="document-error" role="alert">{documentError}</p> : null}
            <div className="detail-actions-row">
              <button className="btn ghost" disabled={documentBusy} onClick={() => setDocumentTarget(null)}>Schließen</button>
              <button className="btn" disabled={documentBusy || !documentFile || !documentInfo} onClick={() => void saveDocument()}>{documentBusy ? "Wird gespeichert …" : documentInfo?.exists ? "PDF ersetzen" : "PDF hochladen"}</button>
            </div>
          </div>
        </div>
      )}

      {showProductModal && (
        <div className="modal-overlay">
          <div className="modal">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
              <h3 style={{ margin: 0 }}>{editingProductIndex !== null ? "Produkt bearbeiten" : "Neues Produkt"}</h3>
              <button className="btn-small ghost" onClick={handleCloseProductModal} style={{ fontSize: "1.5rem", lineHeight: 1, padding: "0.25rem 0.5rem" }}>✕</button>
            </div>
            <div className="add-customer-grid" style={{ gridTemplateColumns: "1fr", gap: "1rem" }}>
              <label>
                Produktkategorie *
                <select
                  className="input"
                  value={newProductDraft.category}
                  onChange={(event) => setNewProductDraft((current) => ({ ...current, category: event.target.value }))}
                  required
                >
                  <option value="">Kategorie auswählen</option>
                  {newProductDraft.category && !PRODUCT_CATEGORIES.some((category) => category.value === newProductDraft.category)
                    ? <option value={newProductDraft.category}>{newProductDraft.category} (bisherige Kategorie)</option> : null}
                  {PRODUCT_CATEGORIES.map((category) => <option key={category.value} value={category.value}>{category.icon} {category.value}</option>)}
                </select>
              </label>
              <label>
                Produktname *
                <input
                  className="input"
                  value={newProductDraft.label}
                  onChange={(event) => setNewProductDraft((current) => ({ ...current, label: event.target.value }))}
                  placeholder="z.B. Premium Versicherungspaket"
                />
              </label>
              <label>
                Gesellschaft
                <input
                  className="input"
                  value={newProductDraft.insurer}
                  onChange={(event) => setNewProductDraft((current) => ({ ...current, insurer: event.target.value }))}
                  placeholder="z.B. Allianz, AOK"
                />
              </label>
              <label>
                Vertragsnummer
                <input
                  className="input"
                  value={newProductDraft.contractNumber}
                  onChange={(event) => setNewProductDraft((current) => ({ ...current, contractNumber: event.target.value }))}
                  placeholder="z.B. 12345-67890"
                />
              </label>
              <label>
                Beitrag (€) *
                <input
                  className="input"
                  inputMode="decimal"
                  value={newProductDraft.premium}
                  onChange={(event) => setNewProductDraft((current) => ({ ...current, premium: event.target.value }))}
                  placeholder="z.B. 125,50"
                />
              </label>
              <label>
                Zahlungsweise *
                <select
                  className="input"
                  value={newProductDraft.paymentMethod}
                  onChange={(event) => setNewProductDraft((current) => ({ ...current, paymentMethod: event.target.value }))}
                >
                  {PAYMENT_FREQUENCIES.map((frequency) => (
                    <option key={frequency.value} value={frequency.value}>
                      {frequency.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="subtle">
                <strong>Gesamtbeitrag / Jahr</strong>
                <br />
                {formatCurrencyEUR(calculateAnnualContribution(newProductDraft.premium, newProductDraft.paymentMethod))}
              </div>
              <label>
                Absatzeinheiten (Ist)
                <input className="input" inputMode="decimal" value={newProductDraft.actualUnits} onChange={(event) => setNewProductDraft((current) => ({ ...current, actualUnits: event.target.value }))} placeholder="z.B. 2,5" />
              </label>
              <label>
                Provision (Ist, €)
                <input className="input" inputMode="decimal" value={newProductDraft.actualCommissionEUR} onChange={(event) => setNewProductDraft((current) => ({ ...current, actualCommissionEUR: event.target.value }))} placeholder="z.B. 250,00" />
              </label>
              <label>
                Vertragsbeginn
                <input
                  className="input"
                  type="date"
                  value={newProductDraft.startDate}
                  onChange={(event) => setNewProductDraft((current) => ({ ...current, startDate: event.target.value }))}
                />
              </label>
              <label>
                Vertragsende
                <input
                  className="input"
                  type="date"
                  value={newProductDraft.endDate}
                  onChange={(event) => setNewProductDraft((current) => ({ ...current, endDate: event.target.value }))}
                />
              </label>
              <label>
                Notizen
                <textarea
                  className="input"
                  value={newProductDraft.notes}
                  onChange={(event) => setNewProductDraft((current) => ({ ...current, notes: event.target.value }))}
                  placeholder="Optionale Notizen zum Produkt"
                  style={{ minHeight: "80px", resize: "vertical" }}
                />
              </label>
            </div>
            <div className="detail-actions-row" style={{ marginTop: "1.5rem", justifyContent: "flex-end", gap: "0.75rem" }}>
              <button className="btn ghost" onClick={handleCloseProductModal}>Abbrechen</button>
              <button className="btn" disabled={busy} onClick={handleSaveProductModal}>
                {editingProductIndex !== null ? "Änderungen speichern" : "Produkt hinzufügen"}
              </button>
            </div>
          </div>
        </div>
      )}

      {showOfferModal && (
        <div className="modal-overlay">
          <div className="modal">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
              <h3 style={{ margin: 0 }}>{editingOfferIndex !== null ? "Angebot bearbeiten" : "Neues Angebot"}</h3>
              <button className="btn-small ghost" onClick={handleCloseOfferModal} style={{ fontSize: "1.5rem", lineHeight: 1, padding: "0.25rem 0.5rem" }}>✕</button>
            </div>
            <div className="add-customer-grid" style={{ gridTemplateColumns: "1fr", gap: "1rem" }}>
              <label>
                Produktkategorie *
                <input
                  className="input"
                  value={newOfferDraft.category}
                  onChange={(event) => setNewOfferDraft((current) => ({ ...current, category: event.target.value }))}
                  placeholder="z.B. Betriebliche Krankenversicherung"
                />
              </label>
              <label>
                Produktname *
                <input
                  className="input"
                  value={newOfferDraft.label}
                  onChange={(event) => setNewOfferDraft((current) => ({ ...current, label: event.target.value }))}
                  placeholder="z.B. Premium Versicherungspaket"
                />
              </label>
              <label>
                Beitrag (€)
                <input
                  className="input"
                  inputMode="decimal"
                  value={newOfferDraft.premium}
                  onChange={(event) => setNewOfferDraft((current) => ({ ...current, premium: event.target.value }))}
                  placeholder="z.B. 125,50"
                />
              </label>
              <label>
                Zahlungsweise
                <select
                  className="input"
                  value={newOfferDraft.paymentMethod}
                  onChange={(event) => setNewOfferDraft((current) => ({ ...current, paymentMethod: event.target.value }))}
                >
                  {PAYMENT_FREQUENCIES.map((frequency) => (
                    <option key={frequency.value} value={frequency.value}>
                      {frequency.label}
                    </option>
                  ))}
                </select>
              </label>
              {newOfferDraft.premium && (
                <div className="subtle">
                  <strong>Gesamtbeitrag / Jahr</strong>
                  <br />
                  {formatCurrencyEUR(calculateAnnualContribution(newOfferDraft.premium, newOfferDraft.paymentMethod))}
                </div>
              )}
              {newOfferDraft.category.toLocaleLowerCase().includes("vorsorge") && (
                <label>
                  Wertungssumme (€) *
                  <input
                    className="input"
                    inputMode="decimal"
                    value={newOfferDraft.valuationSum}
                    onChange={(event) => setNewOfferDraft((current) => ({ ...current, valuationSum: event.target.value }))}
                    placeholder="z.B. 50000"
                  />
                </label>
              )}
              <label>
                Erwartete Einheiten
                <input
                  className="input"
                  type="number"
                  min="0"
                  step="1"
                  value={newOfferDraft.expectedUnits}
                  onChange={(event) => setNewOfferDraft((current) => ({ ...current, expectedUnits: event.target.value }))}
                  placeholder="z.B. 5"
                />
              </label>
              <label>
                Erwartete Provision (€)
                <input
                  className="input"
                  type="number"
                  min="0"
                  step="0.01"
                  value={newOfferDraft.expectedCommissionEUR}
                  onChange={(event) => setNewOfferDraft((current) => ({ ...current, expectedCommissionEUR: event.target.value }))}
                  placeholder="z.B. 500,00"
                />
              </label>
              <label>
                Angebotsbeginn
                <input
                  className="input"
                  type="date"
                  value={newOfferDraft.startDate}
                  onChange={(event) => setNewOfferDraft((current) => ({ ...current, startDate: event.target.value }))}
                />
              </label>
              <label>
                Angebotsende
                <input
                  className="input"
                  type="date"
                  value={newOfferDraft.endDate}
                  onChange={(event) => setNewOfferDraft((current) => ({ ...current, endDate: event.target.value }))}
                />
              </label>
              <label>
                Angebotsstatus
                <select
                  className="input"
                  value={newOfferDraft.status}
                  onChange={(event) =>
                    setNewOfferDraft((current) => ({ ...current, status: event.target.value as "open" | "accepted" | "policied" | "rejected" }))
                  }
                >
                  <option value="open">Offen</option>
                  <option value="accepted">Angenommen</option>
                  <option value="policied">Policiert</option>
                  <option value="rejected">Abgelehnt</option>
                </select>
              </label>
            </div>
            <div className="detail-actions-row" style={{ marginTop: "1.5rem", justifyContent: "flex-end", gap: "0.75rem" }}>
              <button className="btn ghost" onClick={handleCloseOfferModal}>Abbrechen</button>
              <button className="btn" disabled={busy} onClick={handleSaveOfferModal}>
                {editingOfferIndex !== null ? "Änderungen speichern" : "Angebot hinzufügen"}
              </button>
            </div>
          </div>
        </div>
      )}

      <style jsx global>{`
        .gloria-crm .contact-sort-button { display: inline-flex; align-items: center; gap: 0.4rem; border: 0; padding: 0.3rem 0; background: transparent; color: inherit; font: inherit; text-transform: inherit; letter-spacing: inherit; cursor: pointer; text-align: left; }
        .gloria-crm .contact-sort-button:hover { color: #155e9b; }
        .gloria-crm .contact-sort-button:focus-visible { outline: 2px solid #155e9b; outline-offset: 3px; border-radius: 3px; }
        .gloria-crm .contact-selection-toolbar { position: sticky; top: 0; z-index: 5; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 1rem; margin: 1rem 0; padding: 1rem; border: 1px solid #cbd9e8; border-radius: 12px; background: #f3f7fc; box-shadow: 0 3px 12px rgba(23,43,67,0.08); }
        .gloria-crm .contact-selection-toolbar p { margin: 0.3rem 0 0; }
        .gloria-crm .company-contact-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.6rem; }
        .gloria-crm .company-contact-list li { display: grid; gap: 0.2rem; }
        .gloria-crm .company-contact-list small { color: #64748b; }
        .gloria-crm .reschedule-dialog.campaign-start-dialog { width: min(680px, calc(100vw - 2rem)); max-height: 85vh; overflow-y: auto; }
        .gloria-crm .campaign-contact-selection { margin: 1.25rem 0; }
        .gloria-crm .campaign-contact-selection fieldset { border: 1px solid #dfe7f0; border-radius: 12px; margin: 1rem 0; padding: 1rem; }
        .gloria-crm .campaign-contact-selection legend { font-weight: 600; padding: 0 0.4rem; }
        .gloria-crm .campaign-start-dialog label.campaign-person-option { display: flex; flex-direction: row; align-items: center; gap: 0.75rem; padding: 0.6rem; cursor: pointer; }
        .gloria-crm .campaign-person-option span { display: grid; gap: 0.25rem; }
        .gloria-crm .campaign-person-option small { color: #64748b; }
        .gloria-crm.app-container {
          display: flex;
          flex-direction: column;
          height: 100vh;
          background: #f5f7fa;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        }

        .gloria-crm .outbound-queue-status {
          padding: 10px 18px;
          background: #edf7f1;
          color: #155e3b;
          border-bottom: 1px solid #cce8d7;
          font-size: 13px;
        }
        .gloria-crm .outbound-queue-status .queue-failure {
          display: block;
          color: #a12622;
          margin-top: 4px;
        }

        .gloria-crm .pipeline-toast {
          position: fixed;
          right: 18px;
          bottom: 18px;
          z-index: 110;
          display: flex;
          gap: 1rem;
          align-items: center;
          justify-content: space-between;
          background: #0f2d4d;
          color: #f3f8ff;
          border: 1px solid #355a83;
          border-radius: 10px;
          padding: 0.7rem 0.85rem;
          min-width: 340px;
          box-shadow: 0 14px 34px rgba(10, 24, 44, 0.34);
        }

        .gloria-crm .pipeline-toast-actions {
          display: flex;
          align-items: center;
          gap: 0.55rem;
        }

        .gloria-crm .pipeline-toast-timer {
          font-size: 0.8rem;
          color: #a9c0dc;
          min-width: 2rem;
          text-align: right;
        }

        .gloria-crm.app-container.embedded {
          height: auto;
          min-height: 100%;
          border-radius: 24px;
          overflow: hidden;
          border: 1px solid rgba(195, 208, 224, 0.9);
          box-shadow: 0 24px 60px rgba(17, 24, 39, 0.08);
        }

        .gloria-crm .embedded-hero {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 1rem;
          padding: 1.4rem 1.5rem 1rem;
          background: linear-gradient(135deg, #f9fbff, #eef4fb 60%, #f5f8fc);
          border-bottom: 1px solid #dde6f0;
        }

        .gloria-crm .embedded-kicker {
          font-size: 0.78rem;
          font-weight: 700;
          letter-spacing: 0.08em;
          text-transform: uppercase;
          color: #3b5f8a;
          margin-bottom: 0.4rem;
        }

        .gloria-crm .embedded-hero h2 {
          margin: 0;
          font-size: 1.55rem;
          color: #142235;
        }

        .gloria-crm .embedded-hero p {
          margin: 0.45rem 0 0;
          max-width: 42rem;
          color: #56708f;
          line-height: 1.5;
        }

        .gloria-crm .embedded-meta {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: flex-end;
          gap: 0.6rem;
        }

        .gloria-crm .embedded-chip {
          display: inline-flex;
          align-items: center;
          padding: 0.5rem 0.8rem;
          border-radius: 999px;
          background: rgba(255,255,255,0.86);
          border: 1px solid #d9e3ef;
          color: #234264;
          font-size: 0.82rem;
          font-weight: 700;
        }

        .gloria-crm .loading {
          align-items: center;
          justify-content: center;
        }

        .gloria-crm .loading-spinner {
          text-align: center;
        }

        .gloria-crm .app-header {
          background: white;
          border-bottom: 1px solid #e0e4e8;
          padding: 1rem 2rem;
          display: flex;
          justify-content: space-between;
          align-items: center;
          box-shadow: 0 2px 4px rgba(0,0,0,0.05);
        }

        .gloria-crm .app-header h1 {
          margin: 0;
          font-size: 1.5rem;
          color: #1f2937;
        }

        .gloria-crm .user-name {
          color: #6b7280;
          font-size: 0.9rem;
        }

        .gloria-crm .app-nav {
          background: white;
          border-bottom: 1px solid #e0e4e8;
          display: flex;
          gap: 0.5rem;
          padding: 0 2rem;
          overflow-x: auto;
        }

        .gloria-crm .app-nav.embedded {
          padding: 0.8rem 1.25rem;
          background: #f7fafd;
          border-bottom: 1px solid #e1e9f2;
          gap: 0.4rem;
        }

        .gloria-crm .nav-btn {
          padding: 1rem 1.5rem;
          border: none;
          background: none;
          cursor: pointer;
          color: #6b7280;
          font-weight: 500;
          border-bottom: 3px solid transparent;
          white-space: nowrap;
          transition: all 0.2s;
        }

        .gloria-crm .nav-btn:hover {
          color: #1f2937;
          background: #f3f4f6;
        }

        .gloria-crm .nav-btn.active {
          color: #2563eb;
          border-bottom-color: #2563eb;
        }

        .gloria-crm .app-nav.embedded .nav-btn {
          border-bottom: none;
          border: 1px solid transparent;
          border-radius: 999px;
          padding: 0.75rem 1.05rem;
          background: transparent;
        }

        .gloria-crm .app-nav.embedded .nav-btn.active {
          background: white;
          border-color: #d9e3ef;
          color: #163b68;
          box-shadow: 0 8px 18px rgba(23, 54, 93, 0.08);
        }

        .gloria-crm .app-main {
          flex: 1;
          overflow-y: auto;
          padding: 2rem;
        }

        .gloria-crm.app-container.embedded .app-main {
          min-height: 70vh;
          padding: 1.4rem;
          background: linear-gradient(180deg, #f6f9fc 0%, #f3f7fb 100%);
        }

        .gloria-crm .app-main.embedded {
          overflow-y: visible;
        }

        /* KPI Grid */
        .gloria-crm .kpi-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
          gap: 1rem;
          margin-bottom: 2rem;
        }

        .gloria-crm .kpi-card {
          background: white;
          border-radius: 8px;
          padding: 1.5rem;
          box-shadow: 0 1px 3px rgba(0,0,0,0.08);
        }

        .gloria-crm .kpi-card.primary {
          background: linear-gradient(135deg, #2563eb, #1d4ed8);
          color: white;
        }

        .gloria-crm .kpi-label {
          font-size: 0.85rem;
          color: #6b7280;
          margin-bottom: 0.5rem;
          text-transform: uppercase;
          letter-spacing: 0.5px;
        }

        .gloria-crm .kpi-card.primary .kpi-label {
          color: rgba(255,255,255,0.8);
        }

        .gloria-crm .kpi-value {
          font-size: 2.5rem;
          font-weight: bold;
          margin-bottom: 0.5rem;
        }

        .gloria-crm .kpi-sub {
          font-size: 0.85rem;
          color: #9ca3af;
        }

        .gloria-crm .kpi-card.primary .kpi-sub {
          color: rgba(255,255,255,0.7);
        }

        /* Contacts View */
        .gloria-crm .contacts-view {
          display: flex;
          flex-direction: column;
          gap: 1.5rem;
        }

        .gloria-crm .view-header {
          background: white;
          padding: 1.5rem;
          border-radius: 16px;
          box-shadow: 0 1px 3px rgba(0,0,0,0.08);
        }

        .gloria-crm .search-filters {
          display: flex;
          gap: 1rem;
          flex-wrap: wrap;
        }

        .gloria-crm .contacts-toolbar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 1rem;
          flex-wrap: wrap;
          margin-bottom: 1rem;
        }

        .gloria-crm .bulk-actions-row {
          display: flex;
          gap: 0.5rem;
          flex-wrap: wrap;
        }

        .gloria-crm .add-customer-panel {
          border: 1px solid #dbe4ef;
          border-radius: 10px;
          padding: 1rem;
          background: #f8fbff;
        }

        .gloria-crm .customer-import-panel {
          display: flex;
          justify-content: space-between;
          align-items: flex-end;
          gap: 1.25rem;
          flex-wrap: wrap;
          border: 1px solid #dbe4ef;
          border-radius: 10px;
          padding: 1rem;
          background: #f8fbff;
        }

        .gloria-crm .customer-import-intro { display: grid; gap: 0.4rem; }
        .gloria-crm .customer-import-intro h3, .gloria-crm .customer-import-intro p { margin: 0; }
        .gloria-crm .customer-import-controls { display: flex; align-items: flex-end; gap: 0.75rem; flex-wrap: wrap; }
        .gloria-crm .customer-import-file { display: flex; flex-direction: column; gap: 0.4rem; font-size: 0.82rem; color: #566e87; }
        .gloria-crm .customer-import-file input { max-width: 100%; }

        .gloria-crm .add-customer-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
          gap: 0.75rem;
        }

        .gloria-crm .search-input, .gloria-crm .filter-select, .gloria-crm .input {
          padding: 0.75rem;
          border: 1px solid #d1d5db;
          border-radius: 6px;
          font-size: 0.9rem;
        }

        .gloria-crm .search-input {
          flex: 1;
          min-width: 200px;
        }

        .gloria-crm .filter-select {
          min-width: 150px;
        }

        .gloria-crm .contacts-table {
          width: 100%;
          background: white;
          border-collapse: collapse;
          border-radius: 16px;
          overflow: hidden;
          box-shadow: 0 1px 3px rgba(0,0,0,0.08);
        }

        .gloria-crm .contacts-table thead {
          background: #f9fafb;
          border-bottom: 1px solid #e0e4e8;
        }

        .gloria-crm .contacts-table th {
          padding: 1rem;
          text-align: left;
          font-weight: 600;
          color: #6b7280;
          font-size: 0.85rem;
          text-transform: uppercase;
          letter-spacing: 0.5px;
        }

        .gloria-crm .contacts-table td {
          padding: 1rem;
          border-bottom: 1px solid #f0f0f0;
        }

        .gloria-crm .checkbox-col {
          width: 44px;
          text-align: center;
        }

        .gloria-crm .contacts-table tr:hover {
          background: #f9fafb;
        }

        .gloria-crm .status-badge {
          display: inline-block;
          padding: 0.35rem 0.75rem;
          border-radius: 999px;
          font-size: 0.8rem;
          font-weight: 600;
        }

        .gloria-crm .status-badge.success {
          background: #d1fae5;
          color: #065f46;
        }

        .gloria-crm .status-badge.danger {
          background: #fee2e2;
          color: #7f1d1d;
        }

        .gloria-crm .status-badge.warning {
          background: #fef3c7;
          color: #78350f;
        }

        .gloria-crm .status-badge.info {
          background: #dbeafe;
          color: #1e40af;
        }

        .gloria-crm .status-badge.neutral {
          background: #f3f4f6;
          color: #4b5563;
        }

        .gloria-crm .customer-kind-badge {
          display: inline-flex;
          align-items: center;
          border-radius: 999px;
          padding: 0.3rem 0.6rem;
          background: #eef2f6;
          color: #475569;
          font-size: 0.78rem;
          font-weight: 600;
          white-space: nowrap;
        }

        .gloria-crm .customer-kind-badge.firma { background: #e6f0fb; color: #1e4c7a; }
        .gloria-crm .customer-kind-badge.privat { background: #eaf5ee; color: #28603e; }
        .gloria-crm .customer-sales-unit { display: block; margin-top: 0.35rem; color: #61748a; font-size: 0.78rem; }

        .gloria-crm .btn-small {
          padding: 0.5rem 1rem;
          background: #2563eb;
          color: white;
          border: none;
          border-radius: 6px;
          cursor: pointer;
          font-size: 0.85rem;
          font-weight: 500;
          transition: background 0.2s;
        }

        .gloria-crm .btn-small:hover {
          background: #1d4ed8;
        }

        .gloria-crm .btn-small.ghost {
          background: #e5e7eb;
          color: #1f2937;
        }

        .gloria-crm .btn-small.ghost:hover {
          background: #d1d5db;
        }

        .gloria-crm .btn-small.danger {
          background: #dc2626;
        }

        .gloria-crm .btn-small.danger:hover {
          background: #b91c1c;
        }

        /* Contact Detail Panel */
        .gloria-crm .contact-detail-panel {
          position: fixed;
          right: 0;
          top: 0;
          height: 100vh;
          width: 400px;
          background: white;
          box-shadow: -4px 0 12px rgba(0,0,0,0.15);
          overflow-y: auto;
          z-index: 100;
        }

        @media (max-width: 900px) {
          .gloria-crm .embedded-hero {
            flex-direction: column;
          }

          .gloria-crm .embedded-meta {
            justify-content: flex-start;
          }
        }

        .gloria-crm .detail-header {
          padding: 1.5rem;
          border-bottom: 1px solid #e0e4e8;
          display: flex;
          justify-content: space-between;
          align-items: center;
        }

        .gloria-crm .detail-header h3 {
          margin: 0;
          font-size: 1.25rem;
        }

        .gloria-crm .detail-header button {
          background: none;
          border: none;
          font-size: 1.5rem;
          cursor: pointer;
          color: #9ca3af;
        }

        .gloria-crm .detail-body {
          padding: 1.5rem;
          display: flex;
          flex-direction: column;
          gap: 2rem;
        }

        .gloria-crm .detail-section h4 {
          margin: 0 0 1rem 0;
          color: #1f2937;
          font-size: 0.95rem;
        }

        .gloria-crm .detail-grid {
          display: grid;
          gap: 1rem;
        }

        .gloria-crm .detail-grid > div {
          display: flex;
          flex-direction: column;
        }

        .gloria-crm .detail-grid label {
          font-size: 0.8rem;
          color: #9ca3af;
          text-transform: uppercase;
          margin-bottom: 0.25rem;
          letter-spacing: 0.5px;
        }

        .gloria-crm .detail-grid p {
          margin: 0;
          color: #1f2937;
        }

        .gloria-crm .activity-timeline {
          display: flex;
          flex-direction: column;
          gap: 1rem;
        }

        .gloria-crm .activity-item {
          border-left: 2px solid #e0e4e8;
          padding-left: 1rem;
        }

        .gloria-crm .activity-date {
          font-size: 0.8rem;
          color: #9ca3af;
          margin-bottom: 0.25rem;
        }

        .gloria-crm .activity-outcome {
          font-weight: 600;
          color: #1f2937;
          margin-bottom: 0.25rem;
        }

        .gloria-crm .activity-summary {
          font-size: 0.9rem;
          color: #6b7280;
          margin-bottom: 0.25rem;
        }

        .gloria-crm .activity-appointment {
          font-size: 0.85rem;
          color: #2563eb;
          margin-top: 0.5rem;
        }

        .gloria-crm .notes-input {
          width: 100%;
          padding: 0.75rem;
          border: 1px solid #d1d5db;
          border-radius: 6px;
          min-height: 100px;
          font-family: inherit;
          font-size: 0.9rem;
          resize: vertical;
        }

        .gloria-crm .detail-actions-row {
          display: flex;
          justify-content: flex-end;
          margin-top: 0.75rem;
        }

        .gloria-crm .task-form-grid {
          display: grid;
          grid-template-columns: 1.6fr 1fr auto;
          gap: 0.75rem;
          align-items: center;
        }

        .gloria-crm .btn {
          padding: 0.75rem 1.5rem;
          background: #2563eb;
          color: white;
          border: none;
          border-radius: 6px;
          cursor: pointer;
          font-weight: 500;
          transition: background 0.2s;
        }

        .gloria-crm .btn:hover {
          background: #1d4ed8;
        }

        .gloria-crm .btn:disabled {
          background: #d1d5db;
          cursor: not-allowed;
        }

        /* Calendar */
        .gloria-crm .calendar-view {
          background: white;
          border-radius: 8px;
          padding: 2rem;
          box-shadow: 0 1px 3px rgba(0,0,0,0.08);
        }

        .gloria-crm .calendar-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-bottom: 2rem;
        }

        .gloria-crm .calendar-header button {
          background: none;
          border: none;
          font-size: 1.5rem;
          cursor: pointer;
          color: #6b7280;
          padding: 0.5rem;
        }

        .gloria-crm .calendar-header h3 {
          margin: 0;
          text-transform: capitalize;
        }

        .gloria-crm .calendar-weekdays {
          display: grid;
          grid-template-columns: repeat(7, 1fr);
          gap: 0.5rem;
          margin-bottom: 1rem;
        }

        .gloria-crm .weekday {
          text-align: center;
          font-weight: 600;
          color: #6b7280;
          padding: 0.75rem 0;
          font-size: 0.85rem;
        }

        .gloria-crm .calendar-grid {
          display: grid;
          grid-template-columns: repeat(7, 1fr);
          gap: 0.5rem;
          margin-bottom: 2rem;
        }

        .gloria-crm .calendar-day {
          aspect-ratio: 1;
          background: #f9fafb;
          border: 1px solid #e0e4e8;
          border-radius: 6px;
          padding: 0.5rem;
          cursor: pointer;
          transition: all 0.2s;
        }

        .gloria-crm .calendar-day:hover {
          background: #f3f4f6;
          border-color: #2563eb;
        }

        .gloria-crm .calendar-day.other-month {
          background: #fafbfc;
          color: #d1d5db;
        }

        .gloria-crm .calendar-day.has-appointments {
          border-color: #2563eb;
          background: #eff6ff;
        }

        .gloria-crm .day-number {
          font-weight: 600;
          margin-bottom: 0.25rem;
        }

        .gloria-crm .day-appointments {
          display: flex;
          gap: 0.25rem;
          flex-wrap: wrap;
        }

        .gloria-crm .apt-badge {
          font-size: 0.65rem;
          background: #2563eb;
          color: white;
          padding: 0.1rem 0.35rem;
          border-radius: 3px;
        }

        .gloria-crm .apt-badge.callback {
          background: #d97706;
        }

        .gloria-crm .calendar-legend {
          display: flex;
          gap: 1rem;
          margin: 0 0 1rem;
          color: #4b5563;
          font-size: 0.85rem;
        }

        .gloria-crm .calendar-legend span {
          display: inline-flex;
          align-items: center;
          gap: 0.4rem;
        }

        .gloria-crm .calendar-legend i {
          width: 0.7rem;
          height: 0.7rem;
          border-radius: 2px;
          background: #2563eb;
        }

        .gloria-crm .calendar-legend i.callback {
          background: #d97706;
        }

        .gloria-crm .calendar-detail {
          background: #f9fafb;
          padding: 1rem;
          border-radius: 6px;
        }

        .gloria-crm .calendar-detail h4 {
          margin: 0 0 1rem 0;
        }

        .gloria-crm .appointment-item {
          background: white;
          padding: 1rem;
          border-radius: 6px;
          margin-bottom: 0.75rem;
          border-left: 3px solid #2563eb;
        }

        .gloria-crm .appointment-item.callback {
          border-left-color: #d97706;
        }

        .gloria-crm .calendar-entry-kind {
          color: #2563eb;
          font-size: 0.75rem;
          font-weight: 700;
          text-transform: uppercase;
          margin-bottom: 0.35rem;
        }

        .gloria-crm .appointment-item.callback .calendar-entry-kind {
          color: #b45309;
        }

        .gloria-crm .appointment-item div {
          margin-bottom: 0.25rem;
        }

        /* Tasks */
        .gloria-crm .tasks-view {
          background: white;
          border-radius: 8px;
          padding: 1.5rem;
          box-shadow: 0 1px 3px rgba(0,0,0,0.08);
        }

        .gloria-crm .tasks-view h3 {
          margin-top: 0;
        }

        .gloria-crm .tasks-list {
          display: flex;
          flex-direction: column;
          gap: 1rem;
        }

        .gloria-crm .task-card {
          background: #f9fafb;
          border: 1px solid #e0e4e8;
          border-radius: 6px;
          padding: 1rem;
          display: grid;
          grid-template-columns: auto 1fr auto;
          gap: 1rem;
          align-items: start;
        }

        .gloria-crm .task-card.compact {
          padding: 0.9rem 1rem;
        }

        .gloria-crm .task-date {
          font-weight: 600;
          color: #2563eb;
          min-width: 100px;
        }

        .gloria-crm .task-content {
          display: flex;
          flex-direction: column;
          gap: 0.25rem;
        }

        .gloria-crm .task-summary {
          font-size: 0.9rem;
          color: #6b7280;
          margin-top: 0.5rem;
        }

        .gloria-crm .task-actions {
          display: flex;
          gap: 0.5rem;
        }

        .gloria-crm .pipeline-column.drop-target {
          border: 2px dashed #2563eb;
          border-radius: 10px;
          background: #eef5ff;
        }

        .gloria-crm .pipeline-card-wrap {
          display: flex;
          flex-direction: column;
          gap: 0.5rem;
          padding: 0.35rem;
          border: 1px solid #d8e2ee;
          border-radius: 8px;
          background: #ffffff;
          margin-bottom: 0.55rem;
        }

        .gloria-crm .pipeline-card-wrap.dragging {
          opacity: 0.55;
          transform: scale(0.98);
        }

        .gloria-crm .pipeline-card {
          width: 100%;
          text-align: left;
          border: 1px solid #d8e2ee;
          border-radius: 8px;
          background: #f8fbff;
          padding: 0.75rem;
          display: flex;
          flex-direction: column;
          gap: 0.25rem;
          cursor: pointer;
        }

        .gloria-crm .pipeline-quick-controls {
          display: grid;
          grid-template-columns: 1fr auto;
          gap: 0.5rem;
        }

        @media (max-width: 900px) {
          .gloria-crm .pipeline-toast {
            left: 12px;
            right: 12px;
            min-width: 0;
          }

          .gloria-crm .pipeline-quick-controls {
            grid-template-columns: 1fr;
          }

          .gloria-crm .task-form-grid {
            grid-template-columns: 1fr;
          }
        }

        /* Settings */
        .gloria-crm .settings-view {
          display: flex;
          flex-direction: column;
          gap: 1.5rem;
        }

        .gloria-crm .settings-panel {
          background: white;
          padding: 1.5rem;
          border-radius: 8px;
          box-shadow: 0 1px 3px rgba(0,0,0,0.08);
        }

        .gloria-crm .settings-panel h4 {
          margin-top: 0;
        }

        .gloria-crm .settings-panel input, .gloria-crm .settings-panel select {
          width: 100%;
          margin-bottom: 1rem;
        }

        .gloria-crm .campaign-list {
          display: flex;
          flex-direction: column;
          gap: 1rem;
        }

        .gloria-crm .campaign-item {
          display: flex;
          flex-direction: column;
          align-items: stretch;
          gap: 0.75rem;
          padding: 1rem;
          background: #f9fafb;
          border-radius: 6px;
          border-left: 3px solid #2563eb;
        }

        .gloria-crm .campaign-running { border-left-color: #16a34a; }

        .gloria-crm .campaign-heading, .gloria-crm .section-heading {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 1rem;
        }

        .gloria-crm .campaign-state { font-size: 0.8rem; font-weight: 600; }
        .gloria-crm .campaign-state.running { color: #15803d; }
        .gloria-crm .campaign-state.stopped { color: #6b7280; }

        .gloria-crm .campaign-controls {
          display: flex;
          gap: 0.5rem;
          flex-wrap: wrap;
        }

        .gloria-crm .campaign-leads {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
          gap: 0.5rem;
          border-top: 1px solid #e5e7eb;
          padding-top: 0.75rem;
        }

        .gloria-crm .campaign-lead {
          display: flex;
          justify-content: space-between;
          gap: 0.5rem;
          padding: 0.45rem 0.6rem;
          border: 1px solid #e5e7eb;
          border-radius: 4px;
          background: white;
          color: #374151;
          cursor: pointer;
          text-align: left;
        }

        .gloria-crm .campaign-lead:hover { border-color: #93c5fd; }
        .gloria-crm .task-section { margin-bottom: 2rem; }

        .gloria-crm .subtle {
          color: #9ca3af;
          font-size: 0.9rem;
        }

        .gloria-crm .empty-state {
          text-align: center;
          padding: 3rem;
          color: #9ca3af;
        }

        .gloria-crm .stats-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
          gap: 1rem;
        }

        .gloria-crm .stat {
          background: white;
          padding: 1rem;
          border-radius: 6px;
          text-align: center;
          box-shadow: 0 1px 3px rgba(0,0,0,0.08);
        }

        .gloria-crm .stat span {
          display: block;
          color: #6b7280;
          font-size: 0.85rem;
          margin-bottom: 0.5rem;
        }

        .gloria-crm .stat strong {
          display: block;
          font-size: 1.75rem;
          color: #2563eb;
        }

        .gloria-crm.app-container { height: auto; min-height: 0; color: #172b43; background: transparent; }
        .gloria-crm.app-container.loading { min-height: 260px; }
        .gloria-crm h1, .gloria-crm h2, .gloria-crm h3, .gloria-crm h4 { font-family: inherit; }
        .gloria-crm.app-container [hidden] { display: none !important; }
        .gloria-crm.app-container button, .gloria-crm.app-container input, .gloria-crm.app-container select, .gloria-crm.app-container textarea { font: inherit; }
        .gloria-crm.app-container button:focus-visible, .gloria-crm.app-container a:focus-visible, .gloria-crm.app-container input:focus-visible, .gloria-crm.app-container select:focus-visible { outline: 3px solid #60a5fa; outline-offset: 3px; }
        .gloria-crm.app-container button:disabled { cursor: not-allowed; opacity: 0.6; }
        .gloria-crm .app-main { width: min(100%, 1560px); box-sizing: border-box; margin: 0 auto; padding: clamp(1rem, 2.2vw, 2rem); overflow: visible; }
        .gloria-crm .workspace-heading { display: flex; justify-content: space-between; align-items: center; gap: 1.5rem; margin-bottom: 1.5rem; }
        .gloria-crm .workspace-heading h2 { font-size: 1.6rem; line-height: 1.25; margin: 0.3rem 0 0.5rem; letter-spacing: -0.04em; color: #122c49; }
        .gloria-crm .workspace-heading p { color: #62758b; margin: 0; line-height: 1.6; max-width: 48rem; }
        .gloria-crm .eyebrow { color: #557392; font-size: 0.72rem; font-weight: 750; letter-spacing: 0.09em; text-transform: uppercase; }
        .gloria-crm .date-chip { padding: 0.6rem 0.85rem; background: white; border: 1px solid #dce5ee; border-radius: 8px; font-size: 0.85rem; white-space: nowrap; color: #54697f; }
        .gloria-crm .subtle { color: #61748a; line-height: 1.5; }
        .gloria-crm .surface { background: white; border: 1px solid #dfe7f0; border-radius: 14px; padding: 1.5rem; box-shadow: 0 4px 18px rgba(23,43,67,0.03); }
        .gloria-crm .surface h3 { margin-top: 0; font-size: 1.05rem; }
        .gloria-crm .app-nav, .gloria-crm .app-nav.embedded { padding: 0.6rem 1.25rem; gap: 0.3rem; background: white; }
        .gloria-crm .nav-btn { white-space: nowrap; border-radius: 8px; padding: 0.8rem 1rem; border: none; color: #526780; font-weight: 600; font-size: 0.9rem; }
        .gloria-crm .nav-btn.active { color: #163e6c; background: #eaf1fb; border: none; }
        .gloria-crm .nav-btn:hover { background: #f0f4fa; }
        .gloria-crm .kpi-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 1rem; margin-bottom: 1.5rem; }
        .gloria-crm .kpi-card { border: 1px solid #dfe7f0; border-radius: 12px; box-shadow: none; padding: 1.25rem; }
        .gloria-crm .kpi-sub { color: #61748a; }
        .gloria-crm .kpi-card.primary { background: linear-gradient(130deg,#163e6c,#285b8c); color: white; }
        .gloria-crm .kpi-card.primary .kpi-label, .gloria-crm .kpi-card.primary .kpi-sub { color: #d3e4f5; }
        .gloria-crm .kpi-card.primary .kpi-value { color: white; }
        .gloria-crm .shortcut-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1rem; margin-bottom: 1.5rem; }
        .gloria-crm .shortcut-card { display: flex; align-items: center; gap: 1rem; padding: 1.25rem; border: 1px solid #dfe7f0; border-radius: 12px; background: white; text-align: left; cursor: pointer; transition: border-color 0.15s, box-shadow 0.15s; color: #172b43; }
        .gloria-crm .shortcut-card:hover { border-color: #8dabd1; box-shadow: 0 6px 20px rgba(23,43,67,0.07); }
        .gloria-crm .shortcut-icon { display: grid; place-items: center; width: 40px; height: 40px; flex-shrink: 0; border-radius: 10px; background: #edf3fc; color: #255386; font-size: 1.5rem; }
        .gloria-crm .shortcut-body { display: flex; flex-direction: column; gap: 0.35rem; flex: 1; }
        .gloria-crm .shortcut-body strong { font-size: 0.95rem; }
        .gloria-crm .shortcut-body > span { color: #65798e; font-size: 0.8rem; line-height: 1.5; }
        .gloria-crm .shortcut-count { font-size: 1.25rem; font-weight: 700; color: #3d5e83; }
        .gloria-crm .dashboard-panels { display: grid; grid-template-columns: 1.4fr 1fr; gap: 1.25rem; }
        .gloria-crm .stats-grid { grid-template-columns: repeat(auto-fit,minmax(120px,1fr)); }
        .gloria-crm .stat { box-shadow: none; border: 1px solid #edf0f5; background: #f9fbfd; }
        .gloria-crm .crm-notice { display: flex; justify-content: space-between; align-items: center; padding: 0.8rem 1.5rem; background: #edf7f1; color: #235c3e; border-bottom: 1px solid #cce7d7; gap: 1rem; }
        .gloria-crm .crm-notice.error { background: #fff0ee; color: #9f302c; border-color: #f4d0cc; }
        .gloria-crm .crm-notice button { border: none; background: transparent; cursor: pointer; color: inherit; }
        .gloria-crm .crm-notice.floating { position: fixed; z-index: 150; right: 1rem; bottom: 1rem; max-width: min(500px, calc(100vw - 2rem)); border: 1px solid #cce7d7; border-radius: 10px; box-shadow: 0 8px 25px rgba(13,32,53,0.16); }
        .gloria-crm .crm-notice.floating.error { border-color: #f4d0cc; }
        .gloria-crm .subnav { display: flex; flex-wrap: wrap; gap: 0.25rem; padding: 0.4rem; border: 1px solid #e0e7ef; background: #f5f8fc; border-radius: 10px; margin-bottom: 1.5rem; }
        .gloria-crm .subnav button { background: transparent; border: none; padding: 0.7rem 1rem; border-radius: 7px; color: #596f88; cursor: pointer; font-weight: 600; font-size: 0.85rem; }
        .gloria-crm .subnav button.active { background: white; color: #163e6c; box-shadow: 0 1px 5px rgba(23,43,67,0.1); }
        .gloria-crm .subnav.compact { margin: 0; flex-shrink: 0; }
        .gloria-crm .customer-totals { display: flex; flex-direction: column; align-items: flex-end; gap: 0.35rem; color: #61748a; font-size: 0.82rem; }
        .gloria-crm .customer-totals strong { font-size: 1.2rem; color: #173d67; }
        .gloria-crm .contacts-view { border: 1px solid #dfe7f0; border-radius: 14px; overflow: hidden; background: white; box-shadow: 0 4px 18px rgba(23,43,67,0.03); }
        .gloria-crm .view-header { border: 1px solid #dfe7f0; border-radius: 14px; box-shadow: 0 4px 18px rgba(23,43,67,0.03); }
        .gloria-crm .contacts-list { overflow-x: auto; }
        .gloria-crm .contacts-table th { font-size: 0.73rem; text-transform: uppercase; letter-spacing: 0.04em; color: #61748a; background: #f7f9fc; }
        .gloria-crm .contacts-table td { font-size: 0.88rem; }
        .gloria-crm .contacts-table tbody tr:hover { background: #f7faff; }
        .gloria-crm .input, .gloria-crm .filter-select, .gloria-crm .search-input, .gloria-crm .notes-input { border-color: #d8e2ed; border-radius: 8px; color: #20364e; background: white; min-height: 40px; }
        .gloria-crm .search-filters { gap: 0.65rem; }
        .gloria-crm .search-input { flex: 1; min-width: 240px; }
        .gloria-crm .add-customer-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .gloria-crm .add-customer-grid label, .gloria-crm .settings-panel label, .gloria-crm .reschedule-dialog label { font-size: 0.82rem; color: #566e87; display: flex; flex-direction: column; gap: 0.45rem; }
        .gloria-crm .add-customer-grid .input { width: 100%; box-sizing: border-box; }
        .gloria-crm .btn { background: #214f82; border-radius: 8px; font-weight: 600; }
        .gloria-crm .btn:hover { background: #173e6a; }
        .gloria-crm .btn-small { border-radius: 7px; font-size: 0.8rem; white-space: nowrap; }
        .gloria-crm .campaign-list { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 1rem; }
        .gloria-crm .campaign-item, .gloria-crm .firm-list-item { background: white; border: 1px solid #dfe7f0; border-left: 4px solid #90a6bd; border-radius: 12px; padding: 1.2rem; box-shadow: 0 3px 12px rgba(23,43,67,0.035); }
        .gloria-crm .campaign-running { border-left-color: #249767; }
        .gloria-crm .firm-list-item { border-left-color: #4678ad; }
        .gloria-crm .campaign-heading { align-items: flex-start; }
        .gloria-crm .campaign-heading strong { display: block; font-size: 1rem; margin-top: 0.25rem; }
        .gloria-crm .campaign-heading .subtle { font-size: 0.8rem; margin-top: 0.45rem; }
        .gloria-crm .campaign-state { white-space: nowrap; background: #edf1f5; border-radius: 6px; padding: 0.3rem 0.5rem; }
        .gloria-crm .campaign-state.running { background: #e8f6ee; }
        .gloria-crm .campaign-progress { height: 5px; background: #e8eef5; border-radius: 5px; overflow: hidden; }
        .gloria-crm .campaign-progress span { display: block; height: 100%; background: #7197c2; }
        .gloria-crm .crm-related-data { display: grid; gap: 0.65rem; margin-top: 1.25rem; }
        .gloria-crm .crm-related-data h4 { margin: 0; color: #284766; }
        .gloria-crm .crm-related-card { display: flex; flex-direction: column; gap: 0.25rem; padding: 0.8rem 0.9rem; border: 1px solid #e1e9f2; border-radius: 9px; background: #f8fafc; overflow-wrap: anywhere; }
        .gloria-crm .crm-related-card p { margin: 0.25rem 0; white-space: pre-wrap; }
        .gloria-crm .crm-company-facts pre { max-width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; }
        .gloria-crm .crm-company-facts summary { cursor: pointer; color: #285b8c; }
        .gloria-crm .list-breadcrumb { display: flex; align-items: center; gap: 1rem; padding: 0.5rem 0 1rem; }
        .gloria-crm .calendar-view { padding: 1.5rem; border: 1px solid #dfe7f0; border-radius: 14px; box-shadow: none; }
        .gloria-crm .calendar-header { margin-bottom: 1rem; gap: 1rem; flex-wrap: wrap; }
        .gloria-crm .calendar-controls { display: flex; align-items: center; gap: 0.5rem; }
        .gloria-crm .calendar-controls h3 { font-size: 1.15rem; min-width: 170px; text-align: center; }
        .gloria-crm .calendar-header .btn-small { font-size: 0.85rem; border: 1px solid #dfe7f0; }
        .gloria-crm .calendar-layout { display: grid; grid-template-columns: minmax(0,1fr) 310px; gap: 1.25rem; align-items: start; }
        .gloria-crm .calendar-month { min-width: 0; }
        .gloria-crm .calendar-weekdays { gap: 0; margin-bottom: 0; }
        .gloria-crm .calendar-grid { gap: 0; margin: 0; border: 1px solid #dde6ef; border-radius: 10px; overflow: hidden; }
        .gloria-crm .calendar-day { aspect-ratio: auto; min-height: 112px; border: none; border-right: 1px solid #e7edf4; border-bottom: 1px solid #e7edf4; border-radius: 0; background: white; padding: 0.5rem; text-align: left; color: #354d66; overflow: hidden; min-width: 0; }
        .gloria-crm .calendar-day.other-month { background: #f9fbfd; color: #98a7b8; }
        .gloria-crm .calendar-day:hover { background: #f5f8fd; }
        .gloria-crm .calendar-day.selected { box-shadow: inset 0 0 0 2px #719aca; background: #f3f7fd; }
        .gloria-crm .day-number { display: inline-flex; align-items: center; justify-content: center; width: 25px; height: 25px; font-size: 0.82rem; border-radius: 50%; }
        .gloria-crm .calendar-day.today .day-number { background: #214f82; color: white; }
        .gloria-crm .day-appointments { display: flex; flex-direction: column; gap: 3px; }
        .gloria-crm .calendar-event { font-size: 0.66rem; line-height: 1.5; border-radius: 3px; padding: 2px 4px; text-overflow: ellipsis; white-space: nowrap; overflow: hidden; display: block; border-left: 2px solid; }
        .gloria-crm .calendar-event.appointment { color: #1d4da0; background: #e8f0ff; border-color: #2563eb; }
        .gloria-crm .calendar-event.callback { color: #9c510a; background: #fff1db; border-color: #d97706; }
        .gloria-crm .calendar-period { display: grid; gap: 0.75rem; overflow-x: auto; padding-bottom: 0.5rem; }
        .gloria-crm .calendar-period-week { grid-template-columns: repeat(7, minmax(210px, 1fr)); }
        .gloria-crm .calendar-period-workweek { grid-template-columns: repeat(5, minmax(210px, 1fr)); }
        .gloria-crm .calendar-period-day { min-width: 0; background: #f8fafc; border: 1px solid #dde6ef; border-radius: 8px; padding: 0.75rem; }
        .gloria-crm .calendar-period-day h4 { margin: 0 0 1rem; }
        .gloria-crm .calendar-period-day h4.today { color: #2563eb; }
        .gloria-crm .calendar-period-week .agenda-entry, .gloria-crm .calendar-period-workweek .agenda-entry { flex-wrap: wrap; gap: 0.5rem; padding: 0.65rem; }
        .gloria-crm .calendar-period .agenda-body { min-width: 0; overflow-wrap: anywhere; }
        .gloria-crm .calendar-period .task-actions { width: 100%; justify-content: flex-start; }
        .gloria-crm .day-appointments small { color: #62758b; font-size: 0.64rem; }
        .gloria-crm .calendar-detail { background: #f7f9fc; border: 1px solid #e0e7ef; border-radius: 10px; padding: 1rem; }
        .gloria-crm .calendar-detail h4 { margin: 0.4rem 0 1rem; font-size: 0.95rem; }
        .gloria-crm .calendar-legend { flex-wrap: wrap; gap: 1rem; }
        .gloria-crm .agenda-entry { display: flex; align-items: flex-start; gap: 1rem; padding: 1rem; border: 1px solid #e2e9f2; border-left: 4px solid #2563eb; border-radius: 8px; background: white; margin-bottom: 0.7rem; }
        .gloria-crm .agenda-entry.callback { border-left-color: #d97706; }
        .gloria-crm .agenda-time { font-size: 0.95rem; font-weight: 700; color: #314e70; min-width: 46px; }
        .gloria-crm .agenda-time small { display: block; font-size: 0.7rem; font-weight: 400; color: #74869a; margin-top: 0.3rem; }
        .gloria-crm .agenda-body { display: flex; flex-direction: column; gap: 0.3rem; flex: 1; min-width: 0; font-size: 0.85rem; overflow-wrap: anywhere; }
        .gloria-crm .agenda-body > strong { color: #223c58; }
        .gloria-crm .agenda-body a { color: #336495; text-decoration: none; }
        .gloria-crm .event-label { font-size: 0.65rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.03em; color: #2563eb; }
        .gloria-crm .event-label.callback { color: #ad620e; }
        .gloria-crm .agenda-entry.overdue .event-label { font-weight: 800; }
        .gloria-crm .agenda-entry .task-actions { flex-wrap: wrap; justify-content: flex-end; }
        .gloria-crm .calendar-detail .agenda-entry { flex-wrap: wrap; padding: 0.85rem; gap: 0.6rem; }
        .gloria-crm .calendar-detail .task-actions { width: 100%; justify-content: flex-start; }
        .gloria-crm .calendar-agenda section { margin: 0 0 1.5rem; }
        .gloria-crm .calendar-agenda h4 { color: #556d85; padding-bottom: 0.75rem; border-bottom: 1px solid #e7edf4; }
        .gloria-crm .detail-overlay, .gloria-crm .reschedule-overlay { position: fixed; inset: 0; background: rgba(13,32,53,0.42); z-index: 120; display: flex; justify-content: flex-end; }
        .gloria-crm .contact-detail-panel { position: relative; height: 100%; width: min(780px,100%); max-width: 100vw; box-shadow: -12px 0 40px rgba(13,32,53,0.18); }
        .gloria-crm .contact-detail-panel.full-page-detail { position: fixed; inset: 0; width: 100%; max-width: 100vw; box-shadow: none; background: #ffffff; z-index: 130; }
        .gloria-crm .contact-detail-panel .subnav { margin: 1rem 1.5rem 0; }
        .gloria-crm .detail-header { background: #f8fafd; }
        .gloria-crm .detail-body { gap: 1.5rem; }
        .gloria-crm .full-page-detail { background: #f3f6fa !important; }
        .gloria-crm .full-page-detail .detail-header { padding: 1.75rem max(1.5rem, calc((100% - 1400px) / 2)); background: #fff; border-bottom: 1px solid #dfe7ef; }
        .gloria-crm .full-page-detail .detail-header h3 { margin-top: 0.35rem; color: #173a5d; font-size: 1.65rem; }
        .gloria-crm .full-page-detail .detail-header button { width: 42px; height: 42px; border: 1px solid #dce5ef; border-radius: 10px; color: #49627c; background: #fff; }
        .gloria-crm .full-page-detail .subnav { max-width: 1400px; margin: 1.25rem auto 0; padding: 0 1.5rem; box-sizing: content-box; }
        .gloria-crm .full-page-detail .detail-body { max-width: 1400px; margin: 0 auto; padding: 1.5rem; }
        .gloria-crm .full-page-detail .detail-section { min-width: 0; padding: 1.5rem; border: 1px solid #e0e8f1; border-radius: 16px; background: #fff; box-shadow: 0 8px 26px rgba(27, 55, 85, 0.05); }
        .gloria-crm .full-page-detail .detail-section h4 { color: #203f60; font-size: 1.05rem; }
        .gloria-crm .full-page-detail .activity-item { padding: 1rem; border: 1px solid #e3eaf2; border-left: 3px solid #91afd0; background: #f9fbfd; overflow-wrap: anywhere; }
        .gloria-crm .full-page-detail .activity-item button { margin: 0.65rem 0.5rem 0 0; }
        .gloria-crm .portfolio-heading, .gloria-crm .portfolio-section-heading { display: flex; justify-content: space-between; align-items: flex-start; gap: 1rem; }
        .gloria-crm .portfolio-heading { padding-bottom: 1.4rem; border-bottom: 1px solid #e4ebf3; }
        .gloria-crm .portfolio-heading h4, .gloria-crm .portfolio-section-heading h4 { margin: 0 0 0.35rem; }
        .gloria-crm .portfolio-heading p, .gloria-crm .portfolio-section-heading p { margin: 0; color: #647a91; line-height: 1.5; }
        .gloria-crm .portfolio-intro { align-self: stretch; display: flex; flex-direction: column; }
        .gloria-crm .portfolio-actions { display: flex; flex-wrap: wrap; justify-content: flex-start; gap: 0.65rem; margin-top: auto; padding-top: 1.25rem; }
        .gloria-crm .history-category { margin-top: 1.4rem; padding: 1.15rem; border: 1px solid #e2eaf3; border-radius: 12px; background: #fbfcfe; }
        .gloria-crm .history-category-heading { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.8rem; }
        .gloria-crm .history-category-heading h4 { margin: 0; }
        .gloria-crm .history-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
        .gloria-crm .history-category .activity-timeline { margin-top: 1rem; }
        .gloria-crm .history-select { display: flex; align-items: center; gap: 0.6rem; margin-bottom: 0.5rem; }
        .gloria-crm .history-select input { width: auto; margin: 0; }
        .gloria-crm .portfolio-section { margin-top: 1.4rem; padding: 1.25rem; border: 1px solid #e2eaf3; border-radius: 12px; background: #fbfcfe; }
        .gloria-crm .portfolio-count { flex: 0 0 auto; min-width: 2rem; padding: 0.3rem 0.55rem; border-radius: 999px; background: #e8f0f9; color: #285985; font-size: 0.8rem; font-weight: 700; text-align: center; }
        .gloria-crm .portfolio-section .contacts-table { background: #fff; }
        .gloria-crm .master-data-group { min-width: 0; margin: 1.25rem 0; padding: 1rem; border: 1px solid #e1e9f2; border-radius: 10px; }
        .gloria-crm .master-data-group legend { padding: 0 0.4rem; color: #284766; font-weight: 700; }
        .gloria-crm .production-summary { margin-top: 1.4rem; padding: 1.2rem; border-radius: 12px; background: #eef4fa; }
        .gloria-crm .production-summary h4 { margin: 0 0 0.3rem; }
        .gloria-crm .production-summary p { margin: 0; color: #647a91; font-size: 0.83rem; }
        .gloria-crm .production-metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0.7rem; margin-top: 1rem; }
        .gloria-crm .production-metrics > div { display: grid; gap: 0.3rem; padding: 0.8rem; border-radius: 9px; background: #fff; }
        .gloria-crm .production-metrics span { color: #60748a; font-size: 0.76rem; }
        .gloria-crm .production-metrics strong { color: #214f82; font-size: 1.1rem; }
        .gloria-crm .portfolio-table-wrap { max-width: 100%; overflow-x: auto; }
        .gloria-crm .portfolio-table { width: 100%; min-width: 860px; font-size: 0.8rem; }
        .gloria-crm .portfolio-section .portfolio-table th, .gloria-crm .portfolio-section .portfolio-table td { padding: 0.45rem 0.5rem; vertical-align: middle; }
        .gloria-crm .portfolio-section .portfolio-table td { font-size: 0.8rem; }
        .gloria-crm .category-label, .gloria-crm .portfolio-row-actions { display: inline-flex; align-items: center; gap: 0.3rem; white-space: nowrap; }
        .gloria-crm .portfolio-icon-button { display: inline-flex; align-items: center; justify-content: center; width: 29px; height: 29px; padding: 0; border: 1px solid #d5e0eb; border-radius: 6px; background: #fff; color: #31597e; cursor: pointer; font-size: 0.9rem; }
        .gloria-crm .portfolio-icon-button:hover { background: #eef4fa; }
        .gloria-crm .portfolio-icon-button.delete { color: #a63d38; }
        .gloria-crm .portfolio-document-button { padding: 0.25rem 0.45rem; border: 1px solid #d5e0eb; border-radius: 6px; background: #fff; color: #285b8c; cursor: pointer; font-size: 0.75rem; }
        .gloria-crm .document-dialog-heading, .gloria-crm .document-current { display: flex; justify-content: space-between; align-items: center; gap: 1rem; }
        .gloria-crm .document-dialog-heading p { margin: 0.4rem 0 1rem; }
        .gloria-crm .document-current { margin: 0 0 1rem; flex-wrap: wrap; }
        .gloria-crm .document-current a { color: #285b8c; overflow-wrap: anywhere; }
        .gloria-crm .document-error { color: #a33838; }
        .gloria-crm .activity-content { white-space: pre-wrap; }
        .gloria-crm .report-summary { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.6; }
        .gloria-crm .report-facts { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: 1rem; }
        .gloria-crm .report-facts dt { color: #61748a; font-size: 0.8rem; }
        .gloria-crm .report-facts dd { margin: 0.3rem 0 0; overflow-wrap: anywhere; }
        .gloria-crm audio { max-width: 100%; }
        .gloria-crm .activity-item { border-radius: 8px; }
        .gloria-crm .task-form-grid { grid-template-columns: repeat(2,minmax(0,1fr)); }
        .gloria-crm .reschedule-overlay { z-index: 130; align-items: center; justify-content: center; padding: 1rem; }
        .gloria-crm .reschedule-dialog { width: min(420px,100%); }
        .gloria-crm .enrichment-overlay { z-index: 140; align-items: center; justify-content: center; padding: 1rem; background: rgba(13,32,53,0.56); }
        .gloria-crm .enrichment-dialog { width: min(760px,100%); max-height: min(88vh,900px); overflow: auto; border: 1px solid #dfe7f0; border-radius: 18px; box-shadow: 0 24px 80px rgba(13,32,53,0.26); padding: 1.5rem; }
        .gloria-crm .enrichment-dialog-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; margin-bottom: 1.2rem; }
        .gloria-crm .enrichment-dialog-header h3 { margin: 0.25rem 0; color: #203b59; font-size: 1.35rem; }
        .gloria-crm .enrichment-dialog-header p { margin: 0; color: #718198; font-size: 0.85rem; }
        .gloria-crm .enrichment-close { flex: 0 0 auto; border: 1px solid #dbe4ed; border-radius: 10px; color: #536981; background: #fff; padding: 0.55rem 0.7rem; cursor: pointer; }
        .gloria-crm .enrichment-field-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(145px,1fr)); gap: 0.65rem; max-height: 230px; overflow-y: auto; padding: 1px; }
        .gloria-crm .enrichment-selection-heading { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; margin: 0.9rem 0 0.6rem; color: #304b68; font-size: 0.85rem; }
        .gloria-crm .enrichment-selection-heading > div { display: flex; flex-wrap: wrap; gap: 0.4rem; }
        .gloria-crm .enrichment-field-card { display: grid; grid-template-columns: auto 1fr; align-items: center; gap: 0.45rem 0.6rem; border: 1px solid #e3eaf2; border-radius: 12px; background: #f8fafd; padding: 0.75rem; cursor: pointer; }
        .gloria-crm .enrichment-field-card.selected { border-color: #9db8d3; background: #f1f6fb; }
        .gloria-crm .enrichment-field-card input { grid-row: span 2; accent-color: #2867a2; }
        .gloria-crm .enrichment-field-card span { color: #60758d; font-size: 0.75rem; }
        .gloria-crm .enrichment-field-card strong { color: #244c74; font-size: 1.05rem; }
        .gloria-crm .enrichment-field-card small { color: #75879b; font-size: 0.7rem; font-weight: 500; }
        .gloria-crm .enrichment-empty { display: flex; flex-direction: column; gap: 0.3rem; padding: 1.1rem; border: 1px solid #cfe7dc; border-radius: 12px; color: #216448; background: #f1faf5; }
        .gloria-crm .enrichment-empty span { color: #56796a; font-size: 0.83rem; }
        .gloria-crm .enrichment-checking { display: flex; flex-direction: column; gap: 0.35rem; padding: 1.1rem; border: 1px solid #dfe8f2; border-radius: 12px; color: #304b68; background: #f7f9fc; }
        .gloria-crm .enrichment-checking span { color: #64788e; font-size: 0.83rem; }
        .gloria-crm .enrichment-progress-panel { margin-top: 1.15rem; padding: 1rem; border: 1px solid #dfe8f2; border-radius: 12px; background: #fbfcfe; }
        .gloria-crm .enrichment-progress-heading { display: flex; justify-content: space-between; gap: 0.75rem; margin-bottom: 0.65rem; color: #2b4662; font-size: 0.86rem; }
        .gloria-crm .enrichment-progress-panel > p { margin: 0.65rem 0 0; color: #64788e; font-size: 0.82rem; }
        .gloria-crm .enrichment-summary { color: #226348 !important; font-weight: 700; }
        .gloria-crm .enrichment-results { display: grid; gap: 0.65rem; max-height: 250px; overflow-y: auto; margin-top: 0.8rem; }
        .gloria-crm .enrichment-result { border-top: 1px solid #e4eaf1; padding-top: 0.65rem; font-size: 0.8rem; }
        .gloria-crm .enrichment-result > strong { color: #304b68; }
        .gloria-crm .enrichment-result ul { display: grid; grid-template-columns: repeat(auto-fit,minmax(240px,1fr)); gap: 0.2rem 1rem; margin: 0.5rem 0; padding-left: 1.1rem; color: #586e84; }
        .gloria-crm .enrichment-result li span { color: #304b68; font-weight: 700; }
        .gloria-crm .enrichment-sources { display: flex; flex-wrap: wrap; gap: 0.4rem 0.8rem; margin-top: 0.5rem; color: #62768c; font-size: 0.74rem; }
        .gloria-crm .enrichment-sources a { color: #2867a2; overflow-wrap: anywhere; }
        .gloria-crm .enrichment-error { margin: 0.45rem 0; color: #a33838; font-size: 0.78rem; }
        .gloria-crm .enrichment-consent { margin: 1rem 0; padding: 0.8rem; border-radius: 10px; color: #64758a; background: #f3f6fa; font-size: 0.76rem; line-height: 1.5; }
        .gloria-crm .firm-list-missing-preview { margin-top: 0.35rem; color: #738399; font-size: 0.73rem; }
        .gloria-crm .firm-list-progress { display: grid; grid-template-columns: minmax(160px,1fr) auto; align-items: center; gap: 0.65rem; margin-top: 0.8rem; color: #60748a; font-size: 0.73rem; }
        .gloria-crm .firm-list-progress .campaign-progress { margin: 0; }
        .gloria-crm .detail-actions-row { gap: 0.75rem; }
        .gloria-crm .btn.ghost { background: transparent; color: #2867a2; border: 1px solid #c5d4e3; }
        .gloria-crm .btn.ghost:hover { background: #f7f9fc; border-color: #9db8d3; }
        @media (max-width: 1200px) {
          .gloria-crm .calendar-layout { grid-template-columns: minmax(0,1fr); }
          .gloria-crm .calendar-detail { display: block; }
          .gloria-crm .calendar-detail .agenda-entry { flex-wrap: nowrap; }
          .gloria-crm .calendar-detail .task-actions { width: auto; }
          .gloria-crm .shortcut-grid { grid-template-columns: repeat(2,minmax(0,1fr)); }
        }
        @media (max-width: 760px) {
          .gloria-crm .app-main, .gloria-crm .app-main.embedded { padding: 1rem; }
          .gloria-crm .workspace-heading { flex-direction: column; align-items: flex-start; gap: 1rem; }
          .gloria-crm .workspace-heading h2 { font-size: 1.3rem; }
          .gloria-crm .date-chip { display: none; }
          .gloria-crm .kpi-grid { grid-template-columns: repeat(2,minmax(0,1fr)); }
          .gloria-crm .shortcut-grid, .gloria-crm .dashboard-panels, .gloria-crm .campaign-list { grid-template-columns: minmax(0,1fr); }
          .gloria-crm .surface, .gloria-crm .calendar-view { padding: 1rem; }
          .gloria-crm .customer-totals { align-items: flex-start; }
          .gloria-crm .contacts-toolbar, .gloria-crm .section-heading { flex-wrap: wrap; }
          .gloria-crm .calendar-controls h3 { min-width: 0; font-size: 1rem; }
          .gloria-crm .calendar-day { min-height: 85px; padding: 3px; }
          .gloria-crm .calendar-event { font-size: 0; padding: 2px; border-left-width: 3px; }
          .gloria-crm .calendar-event b { font-size: 0.58rem; font-weight: 600; }
          .gloria-crm .calendar-weekdays .weekday { padding: 0.5rem 0; font-size: 0.75rem; }
          .gloria-crm .calendar-detail .agenda-entry, .gloria-crm .agenda-entry { flex-wrap: wrap; }
          .gloria-crm .agenda-entry .task-actions { width: 100%; justify-content: flex-start; }
          .gloria-crm .add-customer-grid, .gloria-crm .task-form-grid { grid-template-columns: minmax(0,1fr); }
          .gloria-crm .subnav button { padding: 0.6rem 0.7rem; font-size: 0.8rem; }
          .gloria-crm .detail-body, .gloria-crm .detail-header { padding: 1rem; }
          .gloria-crm .contact-detail-panel .subnav { margin: 1rem; }
          .gloria-crm .full-page-detail .detail-header { padding: 1rem; }
          .gloria-crm .full-page-detail .subnav { margin: 1rem 0 0; padding: 0 1rem; }
          .gloria-crm .full-page-detail .detail-body { padding: 1rem; }
          .gloria-crm .full-page-detail .detail-section { padding: 1rem; }
          .gloria-crm .portfolio-heading { flex-direction: column; }
          .gloria-crm .production-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
          .gloria-crm .search-input { min-width: 0; width: 100%; }
          .gloria-crm .enrichment-dialog { max-height: 92vh; padding: 1rem; }
          .gloria-crm .firm-list-progress { grid-template-columns: minmax(0,1fr); }
        }

        /* Modal Styles */
        .gloria-crm .modal-overlay {
          position: fixed;
          inset: 0;
          background: rgba(10, 20, 40, 0.55);
          backdrop-filter: blur(3px);
          z-index: 131;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 20px;
        }

        .gloria-crm .modal {
          background: #ffffff;
          border-radius: 18px;
          border: 1px solid rgba(32, 57, 93, 0.17);
          box-shadow: 0 24px 64px rgba(10, 20, 50, 0.25);
          padding: 28px;
          width: min(640px, 100%);
          max-height: 88vh;
          overflow-y: auto;
          position: relative;
        }

        .gloria-crm .modal h3 {
          font-size: 1.5rem;
          font-weight: 600;
          color: #1a2744;
        }

        .gloria-crm .modal label {
          display: flex;
          flex-direction: column;
          gap: 0.4rem;
          font-weight: 500;
          color: #2d3e54;
          font-size: 0.95rem;
        }

        .gloria-crm .modal .input {
          padding: 0.75rem;
          border: 1px solid #cbd9e8;
          border-radius: 6px;
          font-size: 0.95rem;
          background: white;
          color: #1a2744;
        }

        .gloria-crm .modal .input:focus {
          outline: none;
          border-color: #155e9b;
          box-shadow: 0 0 0 3px rgba(21, 94, 155, 0.1);
        }

        /* Table Styles for Products and Offers */
        .gloria-crm .contacts-table {
          width: 100%;
          border-collapse: collapse;
          font-size: 0.95rem;
        }

        .gloria-crm .contacts-table thead {
          background: #f3f7fc;
          border-top: 1px solid #cbd9e8;
          border-bottom: 2px solid #cbd9e8;
        }

        .gloria-crm .contacts-table th {
          padding: 0.75rem;
          text-align: left;
          font-weight: 600;
          color: #2d3e54;
          white-space: nowrap;
        }

        .gloria-crm .contacts-table td {
          padding: 0.75rem;
          border-bottom: 1px solid #e5e9f0;
          color: #1a2744;
        }

        .gloria-crm .contacts-table tbody tr:hover {
          background: #f9fafb;
        }

        .gloria-crm .contacts-table tbody tr:last-child td {
          border-bottom: none;
        }

        @media (max-width: 1024px) {
          .gloria-crm .contacts-table {
            font-size: 0.85rem;
          }

          .gloria-crm .contacts-table th,
          .gloria-crm .contacts-table td {
            padding: 0.5rem 0.3rem;
          }

          .gloria-crm .modal {
            padding: 20px;
          }
        }

        .gloria-crm.app-container.embedded {
          border: 0;
          border-radius: 0;
          box-shadow: none;
          overflow: visible;
        }
        .gloria-crm .crm-overview {
          display: grid;
          gap: 18px;
          margin-bottom: 18px;
        }
        .gloria-crm .app-nav,
        .gloria-crm .app-nav.embedded {
          border: 1px solid #e0e7f1;
          border-radius: 14px;
          padding: 0.6rem;
          background: #fff;
        }
        .gloria-crm .app-nav.embedded .nav-btn {
          border-radius: 8px;
        }
        .gloria-crm .app-nav.embedded .nav-btn.active {
          background: #edf2f9;
          border-color: transparent;
          box-shadow: none;
        }
        .gloria-crm.app-container.embedded .app-main {
          padding: 18px 0 0;
        }
        .gloria-crm .contacts-table thead {
          border: 0;
          background: #f8fafd;
        }
        .gloria-crm .contacts-table th {
          color: #647592;
          border-bottom: 1px solid #e8eef5;
        }
      `}</style>
    </div>
  );
  return withAppShell(crmWorkspace);
}
