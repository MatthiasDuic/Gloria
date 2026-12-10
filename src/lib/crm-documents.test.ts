import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import type { SessionUser } from "./session";

let handle: typeof import("./crm-documents").handleCrmDocumentRequest;
let cleanup: typeof import("./crm-documents");
let dir: string;
const originalDirectory = process.cwd();
const originalEnvironment = { DATABASE_URL: process.env.DATABASE_URL, NODE_ENV: process.env.NODE_ENV, VERCEL: process.env.VERCEL };
const alice = { id: "alice", username: "a", role: "user", realName: "A", companyName: "", gesellschaft: "" } as SessionUser;
const bob = { ...alice, id: "bob", username: "b" } as SessionUser;
const pdf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const url = "http://localhost/api/crm/document";
const query = (leadId: string, kind: string, itemId: string, extra = "") =>
  `${url}?leadId=${leadId}&kind=${kind}&itemId=${itemId}${extra}`;

function upload(leadId: string, kind: string, itemId: string, content: Buffer | string, name = "../Angebot.pdf") {
  const form = new FormData();
  form.set("leadId", leadId); form.set("kind", kind); form.set("itemId", itemId);
  form.set("file", new File([new Uint8Array(Buffer.from(content))], name, { type: "application/pdf" }));
  return new Request(url, { method: "POST", body: form });
}
const del = (leadId: string, kind: string, itemId: string) =>
  new Request(url, { method: "DELETE", body: JSON.stringify({ leadId, kind, itemId }), headers: { "content-type": "application/json" } });

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "gloria-crm-documents-"));
  process.chdir(dir);
  delete process.env.DATABASE_URL;
  delete process.env.VERCEL;
  process.env.NODE_ENV = "test";
  await mkdir(path.join(dir, "data"));
  const base = { phone: "+492339555100", topic: "bKV", status: "neu", attempts: 0, lifecycle: "customer" };
  await writeFile(path.join(dir, "data", "leads.json"), JSON.stringify([
    { ...base, id: "lead-a", userId: "alice", company: "A GmbH", productDetails: [{ id: "p1", category: "x", label: "P", createdAt: "2026-01-01" }], offers: [{ id: "o1", category: "x", label: "O", status: "open", createdAt: "2026-01-01" }] },
    { ...base, id: "legacy", company: "Alt GmbH", products: ["Hausrat"] },
    { ...base, id: "lead-c", userId: "alice", company: "C", products: ["Alt-String"], productDetails: [{ id: "old1", category: "x", label: "Alt", documentName: "alt.pdf", documentUrl: "https://example.invalid/alt.pdf", createdAt: "2020-01-01" }] },
    { ...base, id: "legacy-product", userId: "alice", company: "D", products: ["Hausrat"] },
    { ...base, id: "legacy-offer", userId: "alice", company: "E", productDetails: [{ id: "application", category: "KFZ", label: "Auto", applicationStatus: "interested", createdAt: "2020-01-01" }] },
    { ...base, id: "lead-b", userId: "bob", company: "B GmbH", productDetails: [{ id: "pb", category: "x", label: "P", createdAt: "2026-01-01" }] },
  ]));
  cleanup = await import("./crm-documents.ts");
  handle = cleanup.handleCrmDocumentRequest;
});

after(async () => {
  process.chdir(originalDirectory);
  for (const [key, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
});

test("upload, metadata, inline download, replace and delete", async () => {
  let res = await handle(new Request(query("lead-a", "product", "p1", "&metadata=1")), alice);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { exists: false });
  assert.equal((await handle(new Request(query("lead-a", "product", "p1")), alice)).status, 404);
  assert.equal((await handle(del("lead-a", "product", "p1"), alice)).status, 404);

  res = await handle(upload("lead-a", "product", "p1", pdf), alice);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { exists: true, fileName: "Angebot.pdf" });

  res = await handle(new Request(query("lead-a", "product", "p1", "&metadata=1")), alice);
  assert.deepEqual(await res.json(), { exists: true, fileName: "Angebot.pdf" });
  res = await handle(new Request(query("lead-a", "product", "p1")), alice);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.match(res.headers.get("content-disposition") || "", /^inline/);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), pdf);

  assert.equal((await handle(upload("lead-a", "product", "p1", pdf, "neu.pdf"), alice)).status, 200);
  res = await handle(new Request(query("lead-a", "product", "p1", "&metadata=1")), alice);
  assert.deepEqual(await res.json(), { exists: true, fileName: "neu.pdf" });

  assert.equal((await handle(del("lead-a", "product", "p1"), alice)).status, 200);
  assert.equal((await handle(del("lead-a", "product", "p1"), alice)).status, 404);
  res = await handle(new Request(query("lead-a", "product", "p1", "&metadata=1")), alice);
  assert.deepEqual(await res.json(), { exists: false });
});

test("tenant isolation and item ownership", async () => {
  assert.equal((await handle(upload("lead-a", "offer", "o1", pdf), alice)).status, 200);
  assert.equal((await handle(new Request(query("lead-a", "offer", "o1", "&metadata=1")), bob)).status, 404);
  assert.equal((await handle(upload("lead-a", "offer", "o1", pdf), bob)).status, 404);
  assert.equal((await handle(del("lead-a", "offer", "o1"), bob)).status, 404);
  assert.equal((await handle(upload("lead-a", "product", "pb", pdf), alice)).status, 404);
  assert.equal((await handle(upload("lead-a", "product", "o1", pdf), alice)).status, 404);
  assert.equal((await handle(upload("lead-b", "product", "p1", pdf), bob)).status, 404);
  assert.equal((await handle(new Request(query("lead-a", "offer", "o1")), alice)).status, 200);
});

test("validation", async () => {
  const { GET } = await import("../app/api/crm/document/route");
  assert.equal((await GET(new Request(query("lead-a", "product", "p1")))).status, 401);
  assert.equal((await handle(upload("lead-a", "product", "p1", "not a pdf at all"), alice)).status, 415);
  assert.equal((await handle(upload("lead-a", "product", "p1", "%PDF-1.4 truncated no end"), alice)).status, 415);
  assert.equal((await handle(upload("lead-a", "product", "p1", Buffer.alloc(0)), alice)).status, 400);
  const big = Buffer.concat([pdf.subarray(0, 8), Buffer.alloc(4 * 1024 * 1024), Buffer.from("%%EOF")]);
  assert.equal((await handle(upload("lead-a", "product", "p1", big), alice)).status, 413);
  assert.equal((await handle(new Request(query("lead-a", "contract", "p1")), alice)).status, 400);
  assert.equal((await handle(new Request(`${url}?kind=product&itemId=p1`), alice)).status, 400);
  assert.equal((await handle(new Request(url, { method: "DELETE", body: "{" }), alice)).status, 400);
  assert.equal((await handle(new Request(url, { method: "POST", body: "x" }), alice)).status, 400);
});

test("Vercel does not fall back to ephemeral document storage without a database", async () => {
  process.env.VERCEL = "1";
  try {
    assert.equal((await handle(upload("lead-a", "product", "p1", pdf), alice)).status, 500);
  } finally {
    delete process.env.VERCEL;
  }
});
test("legacy leads and products", async () => {
  // lead without userId is not reachable for any tenant
  assert.equal((await handle(upload("legacy", "product", "Hausrat", pdf), alice)).status, 404);
  // legacy string products have no id and cannot be addressed
  assert.equal((await handle(upload("lead-c", "product", "Alt-String", pdf), alice)).status, 404);
  // legacy product with old documentUrl metadata still gets a stored PDF; bob cannot read it
  assert.equal((await handle(upload("lead-c", "product", "old1", pdf, "neu.pdf"), alice)).status, 200);
  assert.equal((await handle(new Request(query("lead-c", "product", "old1")), alice)).status, 200);
  assert.equal((await handle(new Request(query("lead-c", "product", "old1")), bob)).status, 404);
});

test("legacy products and offers can be persisted before attaching a PDF", async () => {
  const storage = await import("./storage.ts");
  const { migrateLegacyLeadOffer } = await import("./crm-helpers.ts");
  const { POST } = await import("../app/api/campaigns/lists/route");
  const { createSessionToken, SESSION_COOKIE_NAME } = await import("./session");
  const cookie = `${SESSION_COOKIE_NAME}=${createSessionToken(alice)}`;
  const save = (leadId: string, updates: object) => POST(new Request("http://localhost/api/campaigns/lists", {
    method: "POST", headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "update_lead_details", leadId, updates }),
  }));
  const product = { id: "legacy-product-legacy-product-0", category: "Hausrat", label: "Hausrat", createdAt: new Date(0).toISOString() };
  assert.equal((await save("legacy-product", { productDetails: [product], products: [product.label] })).status, 200);
  assert.equal((await handle(upload("legacy-product", "product", product.id, pdf), alice)).status, 200);

  const lead = await storage.getLeadById("legacy-offer", "alice");
  assert.ok(lead?.productDetails?.[0]);
  const offer = migrateLegacyLeadOffer(lead.productDetails[0]);
  assert.equal((await save("legacy-offer", { offers: [offer] })).status, 200);
  assert.equal((await handle(upload("legacy-offer", "offer", offer.id, pdf), alice)).status, 200);
});

test("orphan cleanup is scoped to user and lead", async () => {
  await handle(upload("lead-a", "product", "p1", pdf), alice);
  await handle(upload("lead-a", "offer", "o1", pdf), alice);
  await handle(upload("lead-b", "product", "pb", pdf), bob);
  const exists = async (user: SessionUser, lead: string, kind: string, item: string) =>
    (await (await handle(new Request(query(lead, kind, item, "&metadata=1")), user)).json()).exists;

  await assert.rejects(cleanup.pruneCrmDocumentsForLead("", "lead-a", { productIds: [], offerIds: [] }), TypeError);
  await assert.rejects(cleanup.pruneCrmDocumentsForLead("alice", "lead-a", {} as never), TypeError);
  assert.equal(await exists(alice, "lead-a", "product", "p1"), true);

  assert.equal(await cleanup.pruneCrmDocumentsForLead("alice", "lead-a", { productIds: ["p1"], offerIds: [] }), 1);
  assert.equal(await exists(alice, "lead-a", "product", "p1"), true);
  assert.equal(await exists(alice, "lead-a", "offer", "o1"), false);
  assert.equal(await cleanup.pruneCrmDocumentsForLead("alice", "lead-a", { productIds: ["p1"], offerIds: [] }), 0);

  // wrong user id never touches another tenant's documents
  assert.equal(await cleanup.deleteCrmDocumentsForLead("alice", "lead-b"), 0);
  assert.equal(await exists(bob, "lead-b", "product", "pb"), true);

  assert.equal(await cleanup.deleteCrmDocumentsForLead("alice", "lead-a"), 1);
  assert.equal(await exists(alice, "lead-a", "product", "p1"), false);
  assert.equal(await exists(alice, "lead-c", "product", "old1"), true);
  assert.equal(await cleanup.deleteCrmDocumentsForLead("bob", "lead-b"), 1);
});

test("deleting products and customers removes their stored documents", async () => {
  const storage = await import("./storage.ts");
  assert.equal((await handle(upload("lead-a", "product", "p1", pdf), alice)).status, 200);
  assert.equal((await handle(upload("lead-a", "offer", "o1", pdf), alice)).status, 200);
  await storage.updateLeadDetails("lead-a", { productDetails: [], products: [] }, "alice");
  assert.equal(await cleanup.pruneCrmDocumentsForLead("alice", "lead-a", { productIds: [], offerIds: ["o1"] }), 0);
  assert.equal((await handle(new Request(query("lead-a", "offer", "o1")), alice)).status, 200);
  assert.equal((await storage.deleteLeads(["lead-a"], "alice")).removed, 1);
  assert.equal(await cleanup.deleteCrmDocumentsForLead("alice", "lead-a"), 0);
});

test("Postgres document writes and reads preserve PDF bytes and tenant keys", async () => {
  process.env.DATABASE_URL = "postgres://localhost/gloria-test";
  let stored: { file_name: string; content: Buffer } | undefined;
  mock.method(Pool.prototype, "query", async (sql: string, values: unknown[] = []) => {
    if (sql.includes("FROM gloria_leads")) return { rows: [{
      id: "pg-lead", user_id: "alice", company: "Test", contact_name: "", phone: "",
      product_details: [{ id: "p1", category: "KFZ", label: "Auto", createdAt: "" }],
      topic: "", status: "neu", attempts: 0,
    }], rowCount: 1 };
    if (sql.includes("INSERT INTO crm_documents")) {
      assert.deepEqual(values.slice(0, 4), ["alice", "pg-lead", "product", "p1"]);
      stored = { file_name: String(values[4]), content: values[6] as Buffer };
    }
    if (sql.includes("FROM crm_documents")) return { rows: stored ? [stored] : [], rowCount: stored ? 1 : 0 };
    return { rows: [], rowCount: 0 };
  });
  try {
    assert.equal((await handle(upload("pg-lead", "product", "p1", pdf), alice)).status, 200);
    const response = await handle(new Request(query("pg-lead", "product", "p1")), alice);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
  } finally {
    mock.restoreAll();
    delete process.env.DATABASE_URL;
  }
});