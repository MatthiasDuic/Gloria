import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { getDatabasePool, isDatabaseUrlConfigured } from "./report-db";
import { getLeadById } from "./storage";
import type { SessionUser } from "./session";

export const CRM_DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;
const MAX_ID_LENGTH = 200;
const MAX_FILE_NAME_LENGTH = 120;

export type CrmDocumentKind = "product" | "offer";

type StoredDocument = { fileName: string; content: Buffer };
type DocumentRef = { userId: string; leadId: string; kind: CrmDocumentKind; itemId: string };

function documentDirectory() {
  if (process.env.VERCEL && !isDatabaseUrlConfigured()) {
    throw new Error("PDF-Dokumente benötigen eine konfigurierte Datenbank.");
  }
  return path.join(process.cwd(), "data", "crm-documents");
}

// Hash keeps user-supplied ids out of file system paths.
function fileBase(ref: DocumentRef) {
  const key = createHash("sha256").update(JSON.stringify([ref.userId, ref.leadId, ref.kind, ref.itemId])).digest("hex");
  return path.join(documentDirectory(), key);
}

let tableReady: Promise<void> | null = null;

async function postgresPool() {
  const pool = await getDatabasePool();
  tableReady ??= pool
    .query(`CREATE TABLE IF NOT EXISTS crm_documents (
      user_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      item_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      content BYTEA NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, lead_id, kind, item_id)
    )`)
    .then(() => undefined)
    .catch((error) => {
      tableReady = null;
      throw error;
    });
  await tableReady;
  return pool;
}

async function readDocument(ref: DocumentRef, withContent: boolean): Promise<StoredDocument | null> {
  if (isDatabaseUrlConfigured()) {
    const pool = await postgresPool();
    const result = await pool.query(
      `SELECT file_name${withContent ? ", content" : ""} FROM crm_documents
       WHERE user_id = $1 AND lead_id = $2 AND kind = $3 AND item_id = $4`,
      [ref.userId, ref.leadId, ref.kind, ref.itemId],
    );
    const row = result.rows[0];
    return row ? { fileName: String(row.file_name), content: withContent ? (row.content as Buffer) : Buffer.alloc(0) } : null;
  }

  const base = fileBase(ref);
  try {
    const meta = JSON.parse(await readFile(`${base}.json`, "utf8")) as { fileName?: string };
    const content = withContent ? await readFile(`${base}.pdf`) : Buffer.alloc(0);
    return { fileName: meta.fileName || "dokument.pdf", content };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeDocument(ref: DocumentRef, document: StoredDocument) {
  if (isDatabaseUrlConfigured()) {
    const pool = await postgresPool();
    await pool.query(
      `INSERT INTO crm_documents (user_id, lead_id, kind, item_id, file_name, size_bytes, content, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (user_id, lead_id, kind, item_id)
       DO UPDATE SET file_name = EXCLUDED.file_name, size_bytes = EXCLUDED.size_bytes,
                     content = EXCLUDED.content, updated_at = NOW()`,
      [ref.userId, ref.leadId, ref.kind, ref.itemId, document.fileName, document.content.length, document.content],
    );
    return;
  }

  await mkdir(documentDirectory(), { recursive: true });
  const base = fileBase(ref);
  await writeFile(`${base}.pdf`, document.content);
  await writeFile(`${base}.json`, JSON.stringify({ fileName: document.fileName, userId: ref.userId, leadId: ref.leadId, kind: ref.kind, itemId: ref.itemId }));
}

async function removeDocument(ref: DocumentRef): Promise<boolean> {
  if (isDatabaseUrlConfigured()) {
    const pool = await postgresPool();
    const result = await pool.query(
      "DELETE FROM crm_documents WHERE user_id = $1 AND lead_id = $2 AND kind = $3 AND item_id = $4",
      [ref.userId, ref.leadId, ref.kind, ref.itemId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  const base = fileBase(ref);
  const existing = await readDocument(ref, false);
  await rm(`${base}.pdf`, { force: true });
  await rm(`${base}.json`, { force: true });
  return Boolean(existing);
}

function jsonError(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { "Cache-Control": "private, no-store" } });
}

export function sanitizePdfFileName(raw: string | undefined): string {
  const base = (raw || "").split(/[\\/]/).pop() || "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f"<>:*?|]/g, "").trim();
  const withoutExtension = cleaned.replace(/\.pdf$/i, "").trim().slice(0, MAX_FILE_NAME_LENGTH - 4);
  return `${withoutExtension || "dokument"}.pdf`;
}

export function isPdfContent(content: Buffer): boolean {
  return content.length > 8 && content.subarray(0, 5).toString("latin1") === "%PDF-"
    && content.subarray(Math.max(0, content.length - 1024)).toString("latin1").includes("%%EOF");
}

type ParsedRef = { leadId: string; kind: CrmDocumentKind; itemId: string };

function parseRef(input: { leadId?: unknown; kind?: unknown; itemId?: unknown }): ParsedRef | NextResponse {
  const { leadId, kind, itemId } = input;
  if (typeof leadId !== "string" || !leadId.trim() || leadId.length > MAX_ID_LENGTH) return jsonError("Ungültige leadId.", 400);
  if (kind !== "product" && kind !== "offer") return jsonError("Ungültiger Typ (kind muss product oder offer sein).", 400);
  if (typeof itemId !== "string" || !itemId.trim() || itemId.length > MAX_ID_LENGTH) return jsonError("Ungültige itemId.", 400);
  return { leadId, kind, itemId };
}

// Resolves the lead only within the session user's tenant and checks the item belongs to it.
async function authorize(user: SessionUser, parsed: ParsedRef): Promise<DocumentRef | NextResponse> {
  const lead = await getLeadById(parsed.leadId, user.id);
  if (!lead || lead.userId !== user.id) return jsonError("Kunde nicht gefunden.", 404);
  const items = parsed.kind === "product" ? lead.productDetails : lead.offers;
  if (!items?.some((item) => item.id === parsed.itemId)) {
    return jsonError(parsed.kind === "product" ? "Produkt gehört nicht zu diesem Kunden." : "Angebot gehört nicht zu diesem Kunden.", 404);
  }
  return { userId: user.id, ...parsed };
}

function inlineDisposition(fileName: string) {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, "_");
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

export async function handleCrmDocumentRequest(request: Request, user: SessionUser): Promise<NextResponse> {
  try {
    if (request.method === "GET") return await handleGet(request, user);
    if (request.method === "POST") return await handlePost(request, user);
    if (request.method === "DELETE") return await handleDelete(request, user);
    return jsonError("Methode nicht erlaubt.", 405);
  } catch (error) {
    console.error("CRM-Dokument-Fehler:", error instanceof Error ? error.message : "unbekannt");
    return jsonError("Dokument konnte nicht verarbeitet werden.", 500);
  }
}

async function handleGet(request: Request, user: SessionUser) {
  const params = new URL(request.url).searchParams;
  const parsed = parseRef({ leadId: params.get("leadId"), kind: params.get("kind"), itemId: params.get("itemId") });
  if (parsed instanceof NextResponse) return parsed;
  const ref = await authorize(user, parsed);
  if (ref instanceof NextResponse) return ref;

  if (params.get("metadata") === "1") {
    const document = await readDocument(ref, false);
    return NextResponse.json(
      document ? { exists: true, fileName: document.fileName } : { exists: false },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const document = await readDocument(ref, true);
  if (!document) return jsonError("Kein Dokument vorhanden.", 404);
  return new NextResponse(new Uint8Array(document.content), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(document.content.length),
      "Content-Disposition": inlineDisposition(document.fileName),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
    },
  });
}

async function handlePost(request: Request, user: SessionUser) {
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > CRM_DOCUMENT_MAX_BYTES + 64 * 1024) {
    return jsonError("Die PDF ist zu groß (maximal 4 MB).", 413);
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return jsonError("Ungültige Formulardaten.", 400);
  }
  const parsed = parseRef({ leadId: form.get("leadId"), kind: form.get("kind"), itemId: form.get("itemId") });
  if (parsed instanceof NextResponse) return parsed;

  const file = form.get("file");
  if (!file || typeof file === "string") return jsonError("Es wurde keine Datei übermittelt.", 400);
  if (file.size === 0) return jsonError("Die Datei ist leer.", 400);
  if (file.size > CRM_DOCUMENT_MAX_BYTES) return jsonError("Die PDF ist zu groß (maximal 4 MB).", 413);

  const ref = await authorize(user, parsed);
  if (ref instanceof NextResponse) return ref;

  const content = Buffer.from(await file.arrayBuffer());
  if (!isPdfContent(content)) return jsonError("Die Datei ist keine gültige PDF.", 415);

  const fileName = sanitizePdfFileName(file.name);
  await writeDocument(ref, { fileName, content });
  return NextResponse.json({ exists: true, fileName }, { headers: { "Cache-Control": "private, no-store" } });
}

async function handleDelete(request: Request, user: SessionUser) {
  let body: Record<string, unknown>;
  try {
    const value = await request.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid");
    body = value as Record<string, unknown>;
  } catch {
    return jsonError("Ungültiger JSON-Body.", 400);
  }
  const parsed = parseRef(body);
  if (parsed instanceof NextResponse) return parsed;
  const ref = await authorize(user, parsed);
  if (ref instanceof NextResponse) return ref;

  const removed = await removeDocument(ref);
  if (!removed) return jsonError("Kein Dokument vorhanden.", 404);
  return NextResponse.json({ exists: false, removed: true }, { headers: { "Cache-Control": "private, no-store" } });
}
type StoredMeta = Partial<DocumentRef>;

async function listFileDocuments(userId: string, leadId: string): Promise<{ base: string; meta: StoredMeta }[]> {
  let names: string[];
  try {
    names = await readdir(documentDirectory());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const found: { base: string; meta: StoredMeta }[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const base = path.join(documentDirectory(), name.slice(0, -5));
    try {
      const meta = JSON.parse(await readFile(`${base}.json`, "utf8")) as StoredMeta;
      if (meta.userId === userId && meta.leadId === leadId) found.push({ base, meta });
    } catch (error) {
      throw new Error("Dokumentmetadaten konnten nicht gelesen werden.", { cause: error });
    }
  }
  return found;
}

function requireId(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${name} ist erforderlich.`);
  return value;
}

/**
 * Deletes all documents of one lead (call after the lead was removed).
 * Resolves with the number of removed documents; rejects on storage errors
 * (callers should treat cleanup as best effort) and with TypeError for empty ids.
 */
export async function deleteCrmDocumentsForLead(userId: string, leadId: string): Promise<number> {
  return pruneCrmDocumentsForLead(userId, leadId, { productIds: [], offerIds: [] });
}

/**
 * Deletes documents of the lead whose product/offer id is not in the allowed lists.
 * Only touches documents of exactly this user and lead. Both lists are required so
 * a missing list can never be mistaken for "keep everything" or "delete everything":
 * pass the ids currently stored on the lead. Resolves with the number of removed
 * documents; rejects on storage errors and with TypeError for empty ids or non-iterable lists.
 */
export async function pruneCrmDocumentsForLead(
  userId: string,
  leadId: string,
  allowed: { productIds: Iterable<string>; offerIds: Iterable<string> },
): Promise<number> {
  requireId(userId, "userId");
  requireId(leadId, "leadId");
  if (!allowed || typeof allowed.productIds?.[Symbol.iterator] !== "function" || typeof allowed.offerIds?.[Symbol.iterator] !== "function") {
    throw new TypeError("productIds und offerIds müssen Listen sein.");
  }
  const keep = { product: new Set(allowed.productIds), offer: new Set(allowed.offerIds) };

  if (isDatabaseUrlConfigured()) {
    const pool = await postgresPool();
    const result = await pool.query(
      `DELETE FROM crm_documents
       WHERE user_id = $1 AND lead_id = $2
         AND NOT (
           (kind = 'product' AND item_id = ANY($3::text[]))
           OR (kind = 'offer' AND item_id = ANY($4::text[]))
         )`,
      [userId, leadId, [...keep.product], [...keep.offer]],
    );
    return result.rowCount ?? 0;
  }

  let removed = 0;
  for (const { base, meta } of await listFileDocuments(userId, leadId)) {
    const kind = meta.kind === "product" || meta.kind === "offer" ? meta.kind : null;
    if (kind && meta.itemId !== undefined && keep[kind].has(meta.itemId)) continue;
    await rm(`${base}.pdf`, { force: true });
    await rm(`${base}.json`, { force: true });
    removed += 1;
  }
  return removed;
}