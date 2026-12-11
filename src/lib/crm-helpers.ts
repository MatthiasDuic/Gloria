import type { CallReport, CallSource, DashboardData, Lead, LeadActivity, LeadOfferDetail, LeadOfferStatus, LeadProductDetail, LeadTask } from "./types";

export type CrmWorkspace = "dashboard" | "campaigns" | "companies" | "private" | "calendar" | "profile";
export type CrmCampaignTab = "lists" | "prospects" | "followups" | "calls";

export const HISTORY_CATEGORIES = ["Stammdaten", "Produkte", "Aufgaben", "Gloria"] as const;
export type HistoryCategory = typeof HISTORY_CATEGORIES[number];
export type HistoryEntry = { kind: "activity"; activity: LeadActivity } | { kind: "report"; report: CallReport };

export function getActivityHistoryCategories(activity: LeadActivity): HistoryCategory[] {
  if (activity.type === "task_created" || activity.type === "task_completed") return ["Aufgaben"];
  if (activity.type === "email_logged") return ["Gloria"];
  if (activity.type !== "details_updated") return ["Stammdaten"];
  const prefix = "Kundendaten aktualisiert: ";
  if (!activity.message.startsWith(prefix)) return ["Stammdaten"];
  const fields = activity.message.slice(prefix.length).split(",").map((field) => field.trim()).filter(Boolean);
  const productFields = new Set(["products", "productDetails", "offers"]);
  const categories: HistoryCategory[] = [];
  if (!fields.length || fields.some((field) => !productFields.has(field))) categories.push("Stammdaten");
  if (fields.some((field) => productFields.has(field))) categories.push("Produkte");
  return categories;
}

export function groupCustomerHistory(activities: LeadActivity[], reports: CallReport[]): Record<HistoryCategory, HistoryEntry[]> {
  const groups: Record<HistoryCategory, HistoryEntry[]> = { Stammdaten: [], Produkte: [], Aufgaben: [], Gloria: [] };
  for (const activity of activities) {
    for (const category of getActivityHistoryCategories(activity)) groups[category].push({ kind: "activity", activity });
  }
  for (const report of reports) groups.Gloria.push({ kind: "report", report });
  for (const category of HISTORY_CATEGORIES) {
    groups[category].sort((a, b) => {
      const date = (entry: HistoryEntry) => Date.parse(entry.kind === "activity" ? entry.activity.createdAt : entry.report.conversationDate) || 0;
      return date(b) - date(a);
    });
  }
  return groups;
}

export function getCallSource(report: Pick<CallReport, "callSource" | "leadId" | "summary">, leads: Lead[] = []): CallSource {
  if (report.callSource) return report.callSource;
  if (/Testanruf ohne CRM-Zuordnung|Manuell im Dashboard/i.test(report.summary)) return "manual";
  if (report.leadId) return leads.find((lead) => lead.id === report.leadId)?.callSource || "crm";
  if (/Kampagnenanruf gestartet|Automatischer Gloria-Aufgabenanruf|Automatischer Wiedervorlage-Anruf/i.test(report.summary)) return "crm";
  return "manual";
}

export function getCallWorkspaceData(data: DashboardData, source: CallSource): DashboardData {
  return {
    ...data,
    leads: data.leads.filter((lead) => (lead.callSource || "crm") === source),
    reports: data.reports.filter((report) => getCallSource(report, data.leads) === source),
  };
}

export function isCampaignCallReport(report: CallReport, leads: Lead[]): boolean {
  if (report.callOrigin) return report.callOrigin === "campaign";
  if (getCallSource(report, leads) === "manual") return false;
  if (/^(?:Automatischer\s+)?Kampagnenanruf gestartet\b/im.test(report.summary)) return true;
  if (/^(?:Privatkundenanruf|Firmenkundenanruf|Automatischer Gloria-Aufgabenanruf|Automatischer Wiedervorlage-Anruf) gestartet\b/im.test(report.summary)) return false;
  const lead = leads.find((entry) => entry.id === report.leadId);
  return Boolean(lead?.listId && !isLeadCustomer(lead));
}

export function getCrmWorkspaceLeads(leads: Lead[], workspace: CrmWorkspace): Lead[] {
  leads = leads.filter((lead) => lead.callSource !== "manual");
  if (workspace === "companies") return leads.filter((lead) => isLeadCustomer(lead));
  if (workspace === "private") return leads.filter((lead) => isLeadCustomer(lead) && lead.customerKind === "privat");
  leads = leads.filter((lead) => lead.customerKind !== "privat");
  if (workspace === "campaigns") return leads.filter((lead) => !isLeadCustomer(lead) && !isCrmFirmListLead(lead));
  leads = leads.filter((lead) => !isCrmFirmListLead(lead));
  return leads;
}

export function isCrmFirmListLead(lead: Pick<Lead, "callSource" | "listId">): boolean {
  return lead.callSource === "crm" && Boolean(lead.listId?.startsWith("crm-search-"));
}

export interface CompanyContactPerson {
  name: string;
  birthDate?: string;
  title?: string;
}

export interface CampaignContactSelection {
  leadId: string;
  contactNames: string[];
}

export class CampaignContactSelectionError extends Error {}

const crmSortCollator = new Intl.Collator("de", { numeric: true, sensitivity: "base" });

export function compareCrmSortValues(
  left: string | number | undefined,
  right: string | number | undefined,
  direction: "asc" | "desc",
): number {
  const a = typeof left === "string" ? left.trim() : left;
  const b = typeof right === "string" ? right.trim() : right;
  const aEmpty = a === undefined || a === "" || (typeof a === "number" && !Number.isFinite(a));
  const bEmpty = b === undefined || b === "" || (typeof b === "number" && !Number.isFinite(b));
  if (aEmpty || bEmpty) return aEmpty === bEmpty ? 0 : aEmpty ? 1 : -1;
  const result = typeof a === "number" && typeof b === "number"
    ? a - b
    : crmSortCollator.compare(String(a), String(b));
  return direction === "asc" ? result : -result;
}

export function getCompanyContactPersons(lead: Lead): CompanyContactPerson[] {
  const contacts = new Map<string, CompanyContactPerson>();
  const data = lead.crmCompanyData || {};
  const records = Array.isArray(data.contactPersons) ? data.contactPersons : [];
  for (const record of records) {
    if (!record || typeof record !== "object" || typeof record.name !== "string" || !record.name.trim()) continue;
    const name = record.name.trim();
    const birthDate = record.birthdate || record.birthDate;
    const title = record.title || record.position;
    contacts.set(name, {
      name,
      birthDate: typeof birthDate === "string" ? birthDate : undefined,
      title: typeof title === "string" ? title : undefined,
    });
  }
  const names = lead.contactNames?.length ? lead.contactNames : (lead.contactName || "").split(/\s*\/\s*/);
  for (const value of names) {
    const name = value.trim();
    if (!name || /^empfang$/i.test(name) || contacts.has(name)) continue;
    contacts.set(name, { name });
  }
  const primaryName = typeof data.contact_person === "string"
    ? data.contact_person.split(/\s*\/\s*/)[0]?.trim()
    : undefined;
  const primary = primaryName ? contacts.get(primaryName) : contacts.size === 1 ? [...contacts.values()][0] : undefined;
  if (primary && !primary.birthDate) {
    const birthDate = data.contact_birthdate || lead.birthDate;
    if (typeof birthDate === "string") primary.birthDate = birthDate;
  }
  return [...contacts.values()];
}

export interface CrmCalendarEntry {
  id: string;
  callSource?: CallSource;
  leadId?: string;
  reportId?: string;
  taskId?: string;
  company: string;
  contactName?: string;
  phone?: string;
  topic: string;
  at: string;
  endAt?: string;
  calendarEventId?: string;
  kind: "appointment" | "callback" | "block";
  mode?: string;
  summary?: string;
}

export function buildCrmCalendarEntries(leads: Lead[], reports: CallReport[]): CrmCalendarEntry[] {
  const hiddenPrivateLeadIds = new Set(leads
    .filter((lead) => lead.customerKind === "privat" && isLeadCustomer(lead))
    .map((lead) => lead.id));
  reports = reports.filter((report) => !report.leadId || !hiddenPrivateLeadIds.has(report.leadId));
  leads = leads.filter((lead) => !(lead.customerKind === "privat" && isLeadCustomer(lead)));
  const entries = new Map<string, CrmCalendarEntry>();
  const byId = new Map(leads.map((lead) => [lead.id, lead]));
  const contactDisplayName = (lead: Lead) => lead.customerKind === "privat" ? lead.contactName || lead.company : lead.company;
  const normalizeIdentity = (value?: string) => (value || "").trim().toLocaleLowerCase("de-DE");
  const orderedReports = [...reports].sort((a, b) => (Date.parse(b.conversationDate) || 0) - (Date.parse(a.conversationDate) || 0));
  const unmatchedCallbacks = new Set<string>();
  const latestReportByLead = new Map<string, CallReport>();
  for (const report of orderedReports) {
    const candidates = report.leadId ? [] : leads.filter((lead) => {
      if (normalizeIdentity(lead.company) !== normalizeIdentity(report.company) || lead.topic !== report.topic) return false;
      const phone = (report.calledPhone || report.directDial || "").replace(/\D/g, "");
      const samePhone = phone && [lead.phone, lead.directDial].some((value) => (value || "").replace(/\D/g, "") === phone);
      return samePhone || (report.contactName && normalizeIdentity(lead.contactName) === normalizeIdentity(report.contactName));
    });
    const lead = report.leadId ? byId.get(report.leadId) : candidates.length === 1 ? candidates[0] : undefined;
    if (lead && !latestReportByLead.has(lead.id)) latestReportByLead.set(lead.id, report);
    const identity = lead?.id || report.leadId || `${normalizeIdentity(report.company)}|${normalizeIdentity(report.contactName)}|${report.topic}`;
    const isAppointment = report.outcome === "Termin";
    const at = isAppointment ? report.appointmentAt : report.nextCallAt;
    const isLatestOutcome = !unmatchedCallbacks.has(identity);
    unmatchedCallbacks.add(identity);
    if (!isAppointment && (lead || report.leadId || !isLatestOutcome || report.outcome !== "Wiedervorlage")) continue;
    if (!at || !Number.isFinite(Date.parse(at))) continue;
    const key = `${isAppointment ? "appointment" : "callback"}|${identity}|${new Date(at).toISOString()}`;
    if (entries.has(key)) continue;
    entries.set(key, {
      id: report.id, reportId: report.id, leadId: lead?.id,
      company: lead ? contactDisplayName(lead) : report.company,
      contactName: lead?.contactName || report.contactName,
      phone: lead?.directDial || lead?.phone || report.calledPhone || report.directDial,
      topic: report.topic, at, kind: isAppointment ? "appointment" : "callback",
      mode: isAppointment ? report.appointmentMode : undefined, summary: report.summary,
    });
  }
  for (const lead of leads) {
    if (lead.status === "wiedervorlage" && lead.nextCallAt && Number.isFinite(Date.parse(lead.nextCallAt))) {
      entries.set(`callback|${lead.id}`, {
        id: `callback-${lead.id}`, leadId: lead.id, reportId: latestReportByLead.get(lead.id)?.id, company: contactDisplayName(lead),
        contactName: lead.contactName, phone: lead.directDial || lead.phone,
        topic: lead.topic, at: lead.nextCallAt, kind: "callback",
      });
    }
    for (const task of lead.tasks || []) {
      if (task.assignee !== "gloria" || task.status !== "open" || task.scheduledAt
        || !task.dueAt || !Number.isFinite(Date.parse(task.dueAt))) continue;
      entries.set(`task|${lead.id}|${task.id}`, {
        id: `task-${lead.id}-${task.id}`, taskId: task.id, leadId: lead.id, company: contactDisplayName(lead),
        contactName: lead.contactName, phone: lead.directDial || lead.phone,
        topic: task.topic || lead.topic, at: task.dueAt, kind: "callback", summary: task.title,
      });
    }
  }
  return [...entries.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function buildUnifiedCalendarEntries(data: DashboardData, userId?: string): CrmCalendarEntry[] {
  const scoped = {
    ...data,
    leads: data.leads.filter((lead) => !userId || !lead.userId || lead.userId === userId),
    reports: data.reports.filter((report) => !userId || !report.userId || report.userId === userId),
  };
  const callEntries = (["crm", "manual"] as const).flatMap((callSource) => {
    const workspace = getCallWorkspaceData(scoped, callSource);
    return buildCrmCalendarEntries(workspace.leads, workspace.reports).map((entry) => ({ ...entry, callSource }));
  });
  const ownEntries: CrmCalendarEntry[] = (data.calendarEvents || [])
    .filter((event) => !userId || event.userId === userId)
    .map((event) => ({
      id: event.id, calendarEventId: event.id, callSource: "manual",
      company: event.title, topic: event.type === "block" ? "Sperrzeit" : "Folgetermin",
      at: event.startAt, endAt: event.endAt, kind: event.type === "block" ? "block" : "appointment",
      summary: event.note,
    }));
  return [...callEntries, ...ownEntries].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function isLeadCustomer(lead: Pick<Lead, "lifecycle" | "listName">): boolean {
  return lead.lifecycle === "customer" || (
    lead.lifecycle === undefined && (lead.listName || "").toLowerCase().includes("manuell hinzugefügt")
  );
}

export function isDueGloriaTask(task: Pick<LeadTask, "assignee" | "status" | "dueAt" | "scheduledAt">, now = Date.now()): boolean {
  const dueAt = Date.parse(task.dueAt || "");
  return task.assignee === "gloria"
    && task.status === "open"
    && !task.scheduledAt
    && Number.isFinite(dueAt)
    && dueAt <= now;
}

export type LeadAffiliationRole =
  | "Mitarbeiter"
  | "Geschäftsführer"
  | "Inhaber"
  | "Vorstand"
  | "Beirat"
  | "Kontakt"
  | "Sonstige";

export interface LeadAffiliation {
  id: string;
  companyId?: string;
  companyName: string;
  role: LeadAffiliationRole | string;
  createdAt: string;
}

export interface LeadPersonData {
  customerKind?: "privat" | "firma";
  company?: string;
  contactName?: string;
  birthDate?: string;
  affiliations?: LeadAffiliation[];
}

export function buildEffectiveLeadCompanyName(lead: LeadPersonData): string {
  const trimmedCompany = (lead.company || "").trim();
  if (lead.customerKind === "privat") {
    const trimmedContact = (lead.contactName || "").trim();
    if (trimmedCompany) return trimmedCompany;
    if (trimmedContact) return trimmedContact;
    return "Privatperson";
  }

  return trimmedCompany || "Neue Firma";
}

export function resolveLeadCompanyValue(lead: LeadPersonData): string {
  if (lead.customerKind === "privat") {
    return buildEffectiveLeadCompanyName(lead);
  }
  return (lead.company || "").trim() || "Neue Firma";
}

export function normalizeLeadAffiliationRole(rawRole?: string): LeadAffiliationRole | string {
  const cleaned = (rawRole || "").trim();
  if (!cleaned) return "Mitarbeiter";

  const lower = cleaned.toLowerCase();
  if (lower.includes("geschaeftsfuehrer") || lower.includes("geschäftsführer") || lower.includes("ceo") || lower.includes("leiter")) {
    return "Geschäftsführer";
  }
  if (lower.includes("inhaber") || lower.includes("eigentuemer") || lower.includes("owner")) {
    return "Inhaber";
  }
  if (lower.includes("vorstand")) return "Vorstand";
  if (lower.includes("beirat")) return "Beirat";
  if (lower.includes("kontakt")) return "Kontakt";
  if (lower.includes("mitarbeiter")) return "Mitarbeiter";
  return cleaned;
}

export function normalizeLeadBirthDate(rawValue?: string): string | undefined {
  const value = (rawValue || "").trim();
  if (!value) return undefined;

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const german = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(value);
  const parts = iso ? [iso[1], iso[2], iso[3]] : german ? [german[3], german[2], german[1]] : undefined;
  if (!parts) return undefined;
  const [year, month, day] = parts.map(Number);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1]) return undefined;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function buildLeadProductRecord(input: Partial<LeadProductDetail> & { category: string; label?: string }): LeadProductDetail {
  const category = String(input.category || "").trim() || "Sonstige";
  const label = String(input.label || category).trim() || category;
  return {
    id: input.id || `product-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    category,
    label,
    insurer: input.insurer?.trim() || undefined,
    contractNumber: input.contractNumber?.trim() || undefined,
    premium: input.premium?.trim() || undefined,
    paymentMethod: input.paymentMethod?.trim() || "monatlich",
    valuationSum: input.valuationSum?.trim() || undefined,
    productType: input.productType?.trim() || undefined,
    energyType: input.energyType?.trim() || undefined,
    startDate: input.startDate?.trim() || undefined,
    endDate: input.endDate?.trim() || undefined,
    applicationStatus: input.applicationStatus,
    expectedUnits: typeof input.expectedUnits === "number" && Number.isFinite(input.expectedUnits)
      ? Math.max(0, input.expectedUnits)
      : undefined,
    expectedCommissionEUR: typeof input.expectedCommissionEUR === "number" && Number.isFinite(input.expectedCommissionEUR)
      ? Math.max(0, input.expectedCommissionEUR)
      : undefined,
    actualUnits: typeof input.actualUnits === "number" && Number.isFinite(input.actualUnits) ? Math.max(0, input.actualUnits) : undefined,
    actualCommissionEUR: typeof input.actualCommissionEUR === "number" && Number.isFinite(input.actualCommissionEUR) ? Math.max(0, input.actualCommissionEUR) : undefined,
    notes: input.notes?.trim() || undefined,
    documentName: input.documentName?.trim() || undefined,
    documentUrl: input.documentUrl?.trim() || undefined,
    createdAt: input.createdAt || new Date().toISOString(),
  };
}

export function normalizeLeadProductDetails(input: unknown): LeadProductDetail[] | undefined {
  const source = Array.isArray(input) ? input : [];
  const next = source
    .map((entry) => {
      if (typeof entry === "string") {
        return buildLeadProductRecord({ category: entry, label: entry });
      }
      if (!entry || typeof entry !== "object") {
        return null;
      }
      const product = entry as Partial<LeadProductDetail> & { category?: string; label?: string };
      const category = String(product.category || product.label || "").trim();
      if (!category) {
        return null;
      }
      return buildLeadProductRecord({
        ...product,
        category,
        label: product.label || category,
      });
    })
    .filter((entry): entry is LeadProductDetail => Boolean(entry));

  return next.length ? next : undefined;
}

export function isLegacyLeadOfferProduct(product: LeadProductDetail): boolean {
  return product.applicationStatus === "interested"
    || product.applicationStatus === "application_submitted"
    || product.applicationStatus === "rejected";
}

export function migrateLegacyLeadOffer(product: LeadProductDetail): LeadOfferDetail {
  return {
    id: `legacy-offer-${product.id}`,
    category: product.category,
    label: product.label,
    premium: product.premium,
    paymentMethod: product.paymentMethod,
    valuationSum: product.valuationSum,
    expectedUnits: product.expectedUnits,
    expectedCommissionEUR: product.expectedCommissionEUR,
    startDate: product.startDate,
    endDate: product.endDate,
    status: product.applicationStatus === "rejected" ? "rejected" : "open",
    createdAt: product.createdAt,
  };
}

export const PAYMENT_FREQUENCIES = [
  { value: "monatlich", label: "Monatlich", paymentsPerYear: 12 },
  { value: "vierteljährlich", label: "Vierteljährlich", paymentsPerYear: 4 },
  { value: "halbjährlich", label: "Halbjährlich", paymentsPerYear: 2 },
  { value: "jährlich", label: "Jährlich", paymentsPerYear: 1 },
  { value: "einmalig", label: "Einmalig", paymentsPerYear: 1 },
] as const;

export function parseEuroAmount(value: string | number | undefined): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  const raw = value?.trim().replace(/[€\s]/g, "") || "";
  if (!raw) return undefined;
  const normalized = raw.includes(",") ? raw.replace(/\./g, "").replace(",", ".") : raw;
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : undefined;
}

export function calculateAnnualContribution(premium?: string, paymentMethod?: string): number | undefined {
  const amount = parseEuroAmount(premium);
  const frequency = PAYMENT_FREQUENCIES.find((item) => item.value === paymentMethod);
  if (amount === undefined || amount < 0 || !frequency) return undefined;
  return Math.round(amount * 100) * frequency.paymentsPerYear / 100;
}

export function summarizeCustomerProduction(products: LeadProductDetail[], offers: LeadOfferDetail[]) {
  const sum = (values: Array<number | undefined>) => {
    const present = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    return present.length ? present.reduce((total, value) => total + value, 0) : undefined;
  };
  const policied = offers.filter((offer) => offer.status === "policied");
  return {
    actualUnits: sum(products.map((product) => product.actualUnits)),
    actualCommission: sum(products.map((product) => product.actualCommissionEUR)),
    expectedUnits: sum(policied.map((offer) => offer.expectedUnits)),
    expectedCommission: sum(policied.map((offer) => offer.expectedCommissionEUR)),
  };
}

export function validateLeadProducts(input: unknown): string | undefined {
  if (!Array.isArray(input)) return "Die Produktdaten sind ungültig.";
  for (const [index, rawProduct] of input.entries()) {
    if (!rawProduct || typeof rawProduct !== "object" || Array.isArray(rawProduct)) {
      return `Produkt ${index + 1} ist ungültig.`;
    }
    const product = rawProduct as Partial<LeadProductDetail>;
    if (typeof product.category !== "string" || !product.category.trim()
      || typeof product.label !== "string" || !product.label.trim()) {
      return `Produkt ${index + 1}: Produktkategorie und Produktname sind erforderlich.`;
    }
    for (const [field, value] of Object.entries(product)) {
      if (value !== undefined && ["id", "insurer", "contractNumber", "premium", "paymentMethod", "valuationSum", "productType", "energyType", "startDate", "endDate", "notes", "documentName", "documentUrl", "createdAt"].includes(field) && typeof value !== "string") {
        return `Produkt ${index + 1}: Das Feld ${field} ist ungültig.`;
      }
    }
    if (product.premium !== undefined && product.premium !== "") {
      const amount = parseEuroAmount(product.premium);
      if (amount === undefined || amount < 0) return `Produkt ${index + 1}: Der Beitrag muss eine gültige nichtnegative Summe sein.`;
    }
    for (const [field, value] of [["Absatzeinheiten", product.actualUnits], ["Provision", product.actualCommissionEUR]] as const) {
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
        return `Produkt ${index + 1}: ${field} muss eine gültige nichtnegative Zahl sein.`;
      }
    }
    const startDate = typeof product.startDate === "string" ? product.startDate : "";
    const endDate = typeof product.endDate === "string" ? product.endDate : "";
    if (startDate && !Number.isFinite(Date.parse(startDate))) return `Produkt ${index + 1}: Der Beginn ist ungültig.`;
    if (endDate && !Number.isFinite(Date.parse(endDate))) return `Produkt ${index + 1}: Der Ablauf ist ungültig.`;
    if (startDate && endDate && endDate < startDate) return `Produkt ${index + 1}: Der Ablauf muss nach dem Beginn liegen.`;
  }
  return undefined;
}

export function validateLeadOffers(input: unknown): string | undefined {
  if (!Array.isArray(input)) return "Die Angebotsdaten sind ungültig.";
  const seenIds = new Set<string>();
  for (const [index, rawOffer] of input.entries()) {
    if (!rawOffer || typeof rawOffer !== "object" || Array.isArray(rawOffer)) {
      return `Angebot ${index + 1} ist ungültig.`;
    }
    const offer = rawOffer as Partial<LeadOfferDetail>;
    const category = typeof offer.category === "string" ? offer.category.trim() : "";
    const label = typeof offer.label === "string" ? offer.label.trim() : "";
    const id = typeof offer.id === "string" ? offer.id.trim() : "";
    if (!id || seenIds.has(id)) return `Angebot ${index + 1} hat keine eindeutige Kennung.`;
    seenIds.add(id);
    if (!category || !label) return `Angebot ${index + 1}: Produktkategorie und Produktname sind erforderlich.`;
    if (!["open", "accepted", "policied", "rejected"].includes(String(offer.status))) {
      return `Angebot ${index + 1}: Der Status ist ungültig.`;
    }
    for (const [field, value] of Object.entries(offer)) {
      if (value !== undefined && ["premium", "paymentMethod", "valuationSum", "startDate", "endDate", "convertedProductId", "createdAt"].includes(field) && typeof value !== "string") {
        return `Angebot ${index + 1}: Das Feld ${field} ist ungültig.`;
      }
    }
    for (const [field, value] of [["Beitrag", offer.premium], ["Wertungssumme", offer.valuationSum]] as const) {
      if (value !== undefined && value !== "") {
        const amount = parseEuroAmount(value);
        if (amount === undefined || amount < 0) return `Angebot ${index + 1}: ${field} muss eine gültige nichtnegative Summe sein.`;
      }
    }
    for (const [field, value] of [["Erwartete Einheiten", offer.expectedUnits], ["Erwartete Provision", offer.expectedCommissionEUR]] as const) {
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
        return `Angebot ${index + 1}: ${field} muss eine gültige nichtnegative Zahl sein.`;
      }
    }
    const startDate = typeof offer.startDate === "string" ? offer.startDate : "";
    const endDate = typeof offer.endDate === "string" ? offer.endDate : "";
    if (startDate && !Number.isFinite(Date.parse(startDate))) return `Angebot ${index + 1}: Der Beginn ist ungültig.`;
    if (endDate && !Number.isFinite(Date.parse(endDate))) return `Angebot ${index + 1}: Der Ablauf ist ungültig.`;
    if (startDate && endDate && endDate < startDate) return `Angebot ${index + 1}: Der Ablauf muss nach dem Beginn liegen.`;
    if (offer.status === "policied") {
      const premium = parseEuroAmount(offer.premium);
      if (premium === undefined || premium <= 0) return `Angebot ${index + 1}: Für die Policierung ist ein Beitrag größer als 0 erforderlich.`;
      if (!PAYMENT_FREQUENCIES.some((item) => item.value === offer.paymentMethod)) {
        return `Angebot ${index + 1}: Bitte eine gültige Zahlungsweise auswählen.`;
      }
      if (category.toLocaleLowerCase().includes("vorsorge")) {
        const valuationSum = parseEuroAmount(offer.valuationSum);
        if (valuationSum === undefined || valuationSum <= 0) {
          return `Angebot ${index + 1}: Für Vorsorge ist zur Policierung eine Wertungssumme erforderlich.`;
        }
      }
    }
  }
  return undefined;
}

export function normalizeLeadOffers(input: unknown): LeadOfferDetail[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const next = input
    .map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
      const offer = entry as Partial<LeadOfferDetail>;
      const category = typeof offer.category === "string" ? offer.category.trim() : "";
      const label = typeof offer.label === "string" ? offer.label.trim() : "";
      if (!category || !label) return null;
      const status: LeadOfferStatus = ["open", "accepted", "policied", "rejected"].includes(String(offer.status))
        ? offer.status as LeadOfferStatus
        : "open";
      const finiteNonnegative = (value: unknown) =>
        typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
      return {
        id: typeof offer.id === "string" && offer.id.trim()
          ? offer.id.trim()
          : `offer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        category,
        label,
        premium: typeof offer.premium === "string" ? offer.premium.trim() || undefined : undefined,
        paymentMethod: typeof offer.paymentMethod === "string" ? offer.paymentMethod.trim() || undefined : undefined,
        valuationSum: typeof offer.valuationSum === "string" ? offer.valuationSum.trim() || undefined : undefined,
        expectedUnits: finiteNonnegative(offer.expectedUnits),
        expectedCommissionEUR: finiteNonnegative(offer.expectedCommissionEUR),
        startDate: typeof offer.startDate === "string" ? offer.startDate.trim() || undefined : undefined,
        endDate: typeof offer.endDate === "string" ? offer.endDate.trim() || undefined : undefined,
        status,
        convertedProductId: typeof offer.convertedProductId === "string" ? offer.convertedProductId.trim() || undefined : undefined,
        createdAt: typeof offer.createdAt === "string" && offer.createdAt ? offer.createdAt : new Date().toISOString(),
      };
    })
    .filter((entry) => entry !== null);
  return next.length ? next : undefined;
}

export function getLeadCustomerKindFormConfig(customerKind: "privat" | "firma") {
  if (customerKind === "privat") {
    return {
      companyLabel: "Privatperson / Firma (optional)",
      companyPlaceholder: "optional – wird aus Name abgeleitet",
      requireCompany: false,
      showBirthDate: true,
    };
  }

  return {
    companyLabel: "Firma",
    companyPlaceholder: "Musterbau GmbH",
    requireCompany: true,
    showBirthDate: false,
  };
}

export function resolveExclusiveDetailModal<TLead = unknown, TReport = unknown>(options: {
  lead?: TLead | null;
  report?: TReport | null;
}): { lead: TLead | null; report: TReport | null } {
  if (options.lead !== undefined) {
    return { lead: options.lead ?? null, report: null };
  }

  if (options.report !== undefined) {
    return { lead: null, report: options.report ?? null };
  }

  return { lead: null, report: null };
}
