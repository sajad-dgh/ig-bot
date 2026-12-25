import { createServer } from "node:http";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { enqueue, drain } from "./services/inbox.ts";
import { version, subscribe } from "./services/meta.ts";
import { db, retentionEnabled, store } from "./models/store.ts";
import { cleanup, deletionStatus, pendingDeletions, recordMetaRequest, resolveDeletion, verifySignedRequest } from "./services/privacy.ts";
import { cleanupMinutes, historyDays, inboxHours, requestDays } from "./services/policy.ts";
import { askAI, buildPrompt } from "./services/ai.ts";
import { defaultBusiness, defaultPersonality, type AssistantPersonality, type BusinessProfile } from "./models/types.ts";
import { customerApi, issueInvite } from "./services/zernio-dashboard.ts";
import { receiveZernio, drainZernio } from "./services/zernio-webhooks.ts";
import { createCustomerInvitation, handleAuthRequest, isTrustedDashboardOrigin, resolveAuthenticatedCustomer } from "./services/auth.ts";

for (const key of ["VERIFY_TOKEN", "META_APP_SECRET", "OPENAI_API_KEY"]) {
  if (!process.env[key]) throw new Error("Missing " + key);
}
const publicUrl = new URL(process.env.PUBLIC_BASE_URL || "https://6ft.ir");
if (publicUrl.protocol !== "https:" || publicUrl.username || publicUrl.password ||
    publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash) {
  throw new Error("PUBLIC_BASE_URL must be an HTTPS origin");
}
const zernioDashboardUrl = new URL(process.env.ZERNIO_DASHBOARD_ORIGIN || publicUrl.origin);
if ((zernioDashboardUrl.protocol !== "https:" &&
     !(zernioDashboardUrl.protocol === "http:" && ["localhost", "127.0.0.1"].includes(zernioDashboardUrl.hostname))) ||
    zernioDashboardUrl.username || zernioDashboardUrl.password || zernioDashboardUrl.pathname !== "/" ||
    zernioDashboardUrl.search || zernioDashboardUrl.hash) {
  throw new Error("ZERNIO_DASHBOARD_ORIGIN must be an HTTPS origin (HTTP localhost allowed for development)");
}
const listening = process.env.SKIP_LISTEN !== "1";
if (listening) {
  if (retentionEnabled) cleanup();
  if (process.env.INSTAGRAM_PROVIDER !== "zernio") {
    setInterval(() => void drain().catch(() => console.error("Inbox drain failed")), 1000).unref();
  }
  if (process.env.INSTAGRAM_PROVIDER === "zernio") {
    setInterval(() => void drainZernio().catch(() => console.error("Zernio inbox drain failed")), 500).unref();
  }
  if (retentionEnabled) {
    setInterval(() => {
      try { cleanup(); } catch { console.error("Retention cleanup failed"); }
    }, cleanupMinutes * 60000).unref();
  }
}

// ---------- OAuth state store (10 min expiry) ----------
const oauthStates = new Map<string, { expiresAt: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of oauthStates.entries()) {
    if (now > val.expiresAt) oauthStates.delete(key);
  }
}, 60000).unref();

class BodyTooLarge extends Error {}

function json(res: any, status: number, data: any) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  });
  res.end(JSON.stringify(data));
}

async function readBody(req: any, limit = 64 * 1024): Promise<string> {
  return (await readRawBody(req, limit)).toString("utf8");
}

async function readRawBody(req: any, limit = 64 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new BodyTooLarge();
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function html(res: any, status: number, title: string, content: string) {
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>body{margin:0;font:16px/1.6 system-ui,-apple-system,Segoe UI,sans-serif;color:#12141a;background:#f6f7f9}
main{max-width:720px;margin:0 auto;padding:40px 24px}h1{font-size:1.6rem;margin:0 0 4px}
h2{font-size:1.1rem;margin:28px 0 6px}p,li{color:#333}ul{padding-left:20px}
.muted{color:#667085;font-size:.9rem}footer{margin-top:36px;border-top:1px solid #e4e7ec;padding-top:14px}
a{color:#1a56db}</style></head>
<body><main>${content}
<footer class="muted">Last updated 2026-12-12 · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/data-deletion">Data deletion</a></footer>
</main></body></html>`;
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(page);
}

function contactLine() {
  const email = (process.env.CONTACT_EMAIL || "").trim();
  return /^[a-z\d._+-]+@[a-z\d.-]+\.[a-z]{2,}$/i.test(email)
    ? `<p>Contact: <a href="mailto:${email}">${email}</a></p>`
    : `<p>For support, contact the team in the Instagram inbox for @penguin.132550.</p>`;
}

// ---------- Seed default project (idempotent) ----------
if (!store.getProject("p1")) store.setProject({
  id: "p1",
  name: "Instagram assistant",
  character: "friendly and concise sales assistant",
  catalog: [
    { id: "a", name: "T-Shirt", price: 20 },
    { id: "b", name: "Mug", price: 12 },
  ],
  personality: defaultPersonality,
  business: defaultBusiness,
});

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number): string | undefined {
  return typeof value === "string" && value.length <= maxLength ? value.trim() : undefined;
}

function parsePersonality(value: unknown): AssistantPersonality | undefined {
  if (!isRecord(value)) return;
  const textFields = ["assistantName", "greetingBehavior", "customInstructions"] as const;
  const maxLengths = { assistantName: 120, greetingBehavior: 1000, customInstructions: 4000 };
  const texts = Object.fromEntries(textFields.map((key) => [key, boundedText(value[key], maxLengths[key])])) as
    Record<(typeof textFields)[number], string | undefined>;
  if (textFields.some((key) => texts[key] === undefined)) return;
  if (!(Number.isInteger(value.formality) && value.formality >= 1 && value.formality <= 5 &&
      Number.isInteger(value.friendliness) && value.friendliness >= 1 && value.friendliness <= 5)) return;
  if (!["warm_friendly", "professional_respectful", "luxury_refined", "energetic_creative"].includes(value.tone) ||
      !["concise", "balanced", "detailed"].includes(value.responseLength) ||
      !["none", "subtle", "moderate"].includes(value.emojiUsage) ||
      !["empathetic_escalate", "collect_order_details", "apologize_and_guide"].includes(value.complaintHandling) ||
      !["handoff_to_human", "request_phone_number", "state_limitation_politely"].includes(value.unknownQuestionHandling)) return;
  return { ...texts, tone: value.tone, formality: value.formality, friendliness: value.friendliness,
    responseLength: value.responseLength, emojiUsage: value.emojiUsage,
    complaintHandling: value.complaintHandling, unknownQuestionHandling: value.unknownQuestionHandling } as AssistantPersonality;
}

function parseBusiness(value: unknown): BusinessProfile | undefined {
  if (!isRecord(value)) return;
  const fields = ["businessName", "category", "description", "targetAudience", "contactPhone", "websiteOrAddress",
    "workingHours", "shippingPolicy", "returnPolicy"] as const;
  const maxLengths: Record<(typeof fields)[number], number> = {
    businessName: 160, category: 160, description: 3000, targetAudience: 1500, contactPhone: 100,
    websiteOrAddress: 500, workingHours: 500, shippingPolicy: 2000, returnPolicy: 2000,
  };
  const texts = Object.fromEntries(fields.map((key) => [key, boundedText(value[key], maxLengths[key])])) as
    Record<(typeof fields)[number], string | undefined>;
  if (fields.some((key) => texts[key] === undefined) || !Array.isArray(value.products) || value.products.length > 100 ||
      !Array.isArray(value.faqs) || value.faqs.length > 100) return;
  const products = value.products.map((item: unknown) => {
    if (!isRecord(item)) return;
    const id = boundedText(item.id, 100), name = boundedText(item.name, 200);
    const rawPrice = typeof item.price === "number" && Number.isFinite(item.price) ? String(item.price) : item.price ?? "";
    const price = boundedText(rawPrice, 100), summary = boundedText(item.summary, 1500);
    return id !== undefined && name !== undefined && price !== undefined && summary !== undefined
      ? { id, name, price, summary }
      : undefined;
  });
  const faqs = value.faqs.map((item: unknown) => {
    if (!isRecord(item)) return;
    const id = boundedText(item.id, 100), question = boundedText(item.question, 1000), answer = boundedText(item.answer, 1500);
    return id !== undefined && question !== undefined && answer !== undefined ? { id, question, answer } : undefined;
  });
  if (products.includes(undefined) || faqs.includes(undefined)) return;
  return { ...texts, products, faqs } as BusinessProfile;
}

function parsePreviewHistory(value: unknown): { role: "user" | "assistant"; text: string }[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8 || value.length % 2 !== 0) return;
  let totalLength = 0;
  const history = value.map((item: unknown, index: number) => {
    if (!isRecord(item)) return;
    const expectedRole = index % 2 === 0 ? "user" : "assistant";
    const text = boundedText(item.text, 2000);
    if (item.role !== expectedRole || !text) return;
    totalLength += text.length;
    return { role: expectedRole, text };
  });
  if (history.includes(undefined) || totalLength > 12_000) return;
  return history as { role: "user" | "assistant"; text: string }[];
}

function dashboardProjectId(url?: URL): string | undefined {
  const projectIds = new Set(store.getPages().map((page) => page.projectId).filter(Boolean));
  const requestedProjectId = url?.searchParams.get("projectId");
  if (requestedProjectId) {
    return projectIds.has(requestedProjectId) || (projectIds.size === 0 && requestedProjectId === "p1")
      ? requestedProjectId
      : undefined;
  }
  if (projectIds.size > 1) return;
  return projectIds.values().next().value ?? "p1";
}

function scopedProjectId(customer: ReturnType<typeof resolveAuthenticatedCustomer>, url: URL): string | undefined {
  if (!customer) return dashboardProjectId(url);
  const requested = url.searchParams.getAll("projectId");
  if (requested.length > 1 || (requested.length === 1 && requested[0] !== customer.projectId)) return;
  return customer.projectId;
}

function customerApiPath(method: string, path: string): boolean {
  return (method === "GET" && ["/api/pages", "/api/projects", "/api/assistant/personality", "/api/business/profile",
    "/api/assistant/settings", "/api/instagram/connection"].includes(path)) ||
    (method === "GET" && /^\/api\/projects\/[\w-]{1,128}$/.test(path)) ||
    (["PUT", "POST"].includes(method) && ["/api/assistant/personality", "/api/business/profile", "/api/assistant/settings",
      "/api/assistant/preview"].includes(path));
}

db.exec(`CREATE TABLE IF NOT EXISTS project_settings (
  project_id TEXT PRIMARY KEY REFERENCES projects(id), settings TEXT NOT NULL, updated_at INTEGER NOT NULL
)`);
const defaultRuntimeSettings = { isActive: false, respondToDms: true, respondToStoryReplies: true, offHoursAutoNotice: true };

const previewQuota = { minuteStarted: 0, minuteCount: 0, dayStarted: 0, dayCount: 0, inFlight: 0 };

function takePreviewSlot(now = Date.now()): boolean {
  if (now - previewQuota.minuteStarted >= 60_000) {
    previewQuota.minuteStarted = now;
    previewQuota.minuteCount = 0;
  }
  if (now - previewQuota.dayStarted >= 86_400_000) {
    previewQuota.dayStarted = now;
    previewQuota.dayCount = 0;
  }
  if (previewQuota.minuteCount >= 20 || previewQuota.dayCount >= 60 || previewQuota.inFlight >= 2) return false;
  previewQuota.minuteCount++;
  previewQuota.dayCount++;
  return true;
}

export async function handleRequest(req: any, res: any) {
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname;

  if (req.method === "OPTIONS" && path.startsWith("/api/")) {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    });
    res.end();
    return;
  }

  if (req.method === "POST" && path === "/api/webhooks/zernio") {
    if (process.env.INSTAGRAM_PROVIDER !== "zernio") { json(res, 404, { error: "provider_disabled" }); return; }
    try {
      const raw = await readRawBody(req, 1024 * 1024);
      const status = receiveZernio(req.headers, raw);
      if (status === 204) {
        res.writeHead(204, { "Cache-Control": "no-store" });
        res.end();
        void drainZernio().catch(() => console.error("Zernio inbox drain failed"));
      } else json(res, status, { error: status === 401 ? "invalid_signature_or_timestamp" : status === 503 ? "event_persistence_failed" : "invalid_event" });
    } catch (error) {
      json(res, error instanceof BodyTooLarge ? 413 : 400, { error: "invalid_event" });
    }
    return;
  }

  if (path.startsWith("/api/zernio/")) {
    if (process.env.INSTAGRAM_PROVIDER !== "zernio") { json(res, 404, { error: "provider_disabled" }); return; }
    if (req.method === "POST" && path === "/api/zernio/invite") {
      if (!process.env.ADMIN_TOKEN || req.headers.authorization !== "Bearer " + process.env.ADMIN_TOKEN) {
        json(res, 403, { error: "forbidden" }); return;
      }
      try {
        const body = JSON.parse(await readBody(req, 16 * 1024));
        if (typeof body?.projectId !== "string" || !store.getProject(body.projectId)) { json(res, 404, { error: "project_not_found" }); return; }
        json(res, 200, issueInvite(body.projectId));
      } catch (error) {
        json(res, error instanceof BodyTooLarge ? 413 : error instanceof SyntaxError ? 400 : 500, { error: "invite_failed" });
      }
      return;
    }
    if (["POST", "DELETE"].includes(req.method) && !isTrustedDashboardOrigin(req, zernioDashboardUrl.origin)) {
      json(res, 403, { error: "same_origin_required" }); return;
    }
    await customerApi(req, res, url, zernioDashboardUrl.origin, readBody);
    return;
  }

  if (path.startsWith("/api/auth/") || path === "/api/account/profile") {
    if (req.method === "POST" && path === "/api/auth/invitations") {
      if (!process.env.ADMIN_TOKEN || req.headers.authorization !== "Bearer " + process.env.ADMIN_TOKEN) {
        json(res, 403, { error: "forbidden" }); return;
      }
      if (!isTrustedDashboardOrigin(req, zernioDashboardUrl.origin) || req.headers["content-type"]?.split(";")[0] !== "application/json") {
        json(res, 403, { error: "same_origin_json_required" }); return;
      }
      try {
        const body = JSON.parse(await readBody(req, 16 * 1024));
        json(res, 200, createCustomerInvitation(body?.phoneNumber, body?.projectId));
      } catch (error) {
        json(res, error instanceof BodyTooLarge ? 413 : error instanceof SyntaxError ? 400 :
          typeof (error as any)?.status === "number" ? (error as any).status : 500,
          { error: typeof (error as any)?.code === "string" ? (error as any).code : "invitation_failed" });
      }
      return;
    }
    await handleAuthRequest(req, res, url, zernioDashboardUrl.origin, readBody);
    return;
  }

  const publicPreview = req.method === "POST" && path === "/api/assistant/preview";
  const authenticatedCustomer = resolveAuthenticatedCustomer(req);
  const adminAuthorized = !!process.env.ADMIN_TOKEN && req.headers.authorization === "Bearer " + process.env.ADMIN_TOKEN;
  const customerScoped = !!authenticatedCustomer && customerApiPath(req.method, path);
  if (!publicPreview && (path.startsWith("/api/") || path === "/auth/meta") && !adminAuthorized && !customerScoped) {
    json(res, 403, { error: "forbidden" });
    return;
  }

  if (req.method === "GET" && path === "/api/assistant/personality") {
    const projectId = scopedProjectId(authenticatedCustomer, url);
    if (!projectId) { json(res, 409, { error: "select_one_instagram_project" }); return; }
    json(res, 200, store.getProject(projectId)?.personality ?? defaultPersonality);
    return;
  }
  if (req.method === "PUT" && path === "/api/assistant/personality") {
    try {
      const body = JSON.parse(await readBody(req, 128 * 1024));
      if (authenticatedCustomer && body && "projectId" in body) { json(res, 400, { error: "project_scope_is_server_assigned" }); return; }
      const personality = parsePersonality(body);
      if (!personality) { json(res, 400, { error: "invalid_personality" }); return; }
      const projectId = scopedProjectId(authenticatedCustomer, url);
      if (!projectId) { json(res, 409, { error: "select_one_instagram_project" }); return; }
      const project = store.getProject(projectId);
      if (!project) { json(res, 500, { error: "project_not_configured" }); return; }
      store.setProject({ ...project, personality });
      json(res, 200, personality);
    } catch (error) {
      json(res, error instanceof BodyTooLarge ? 413 : 400, { error: "invalid_personality" });
    }
    return;
  }

  if (req.method === "GET" && path === "/api/business/profile") {
    const projectId = scopedProjectId(authenticatedCustomer, url);
    if (!projectId) { json(res, 409, { error: "select_one_instagram_project" }); return; }
    json(res, 200, store.getProject(projectId)?.business ?? defaultBusiness);
    return;
  }
  if (req.method === "PUT" && path === "/api/business/profile") {
    try {
      const body = JSON.parse(await readBody(req, 128 * 1024));
      if (authenticatedCustomer && body && "projectId" in body) { json(res, 400, { error: "project_scope_is_server_assigned" }); return; }
      const business = parseBusiness(body);
      if (!business || !business.businessName) { json(res, 400, { error: "invalid_business_profile" }); return; }
      const projectId = scopedProjectId(authenticatedCustomer, url);
      if (!projectId) { json(res, 409, { error: "select_one_instagram_project" }); return; }
      const project = store.getProject(projectId);
      if (!project) { json(res, 500, { error: "project_not_configured" }); return; }
      store.setProject({ ...project, name: business.businessName, business });
      json(res, 200, business);
    } catch (error) {
      json(res, error instanceof BodyTooLarge ? 413 : 400, { error: "invalid_business_profile" });
    }
    return;
  }

  if (req.method === "GET" && path === "/api/instagram/connection") {
    const projectId = scopedProjectId(authenticatedCustomer, url);
    if (!projectId) { json(res, 409, { error: "select_one_instagram_project" }); return; }
    if (process.env.INSTAGRAM_PROVIDER === "zernio") {
      const account = db.prepare(`SELECT username,status,updated_at FROM zernio_accounts
        WHERE project_id=? AND status='connected' ORDER BY updated_at DESC LIMIT 1`).get(projectId);
      json(res, 200, { username: account?.username ?? "", status: account ? "connected" : "disconnected", isSimulated: false,
        ...(account ? { connectedAt: new Date(Number(account.updated_at)).toISOString() } : {}) });
    } else {
      const page = store.getPages().find((item) => item.projectId === projectId && item.instagramAccountId);
      json(res, 200, { username: "", status: page ? "connected" : "disconnected", metaPageName: page?.pageId, isSimulated: false });
    }
    return;
  }

  if (req.method === "GET" && path === "/api/assistant/settings") {
    const projectId = scopedProjectId(authenticatedCustomer, url);
    if (!projectId) { json(res, 409, { error: "select_one_instagram_project" }); return; }
    const row = db.prepare("SELECT settings FROM project_settings WHERE project_id=?").get(projectId);
    let settings = defaultRuntimeSettings;
    try { if (row) settings = { ...defaultRuntimeSettings, ...JSON.parse(String(row.settings)) }; } catch { /* retain defaults */ }
    json(res, 200, settings);
    return;
  }

  if (req.method === "PUT" && path === "/api/assistant/settings") {
    try {
      const body = JSON.parse(await readBody(req, 8 * 1024));
      if (authenticatedCustomer && body && "projectId" in body) { json(res, 400, { error: "project_scope_is_server_assigned" }); return; }
      const keys = Object.keys(defaultRuntimeSettings) as (keyof typeof defaultRuntimeSettings)[];
      if (!body || keys.some((key) => typeof body[key] !== "boolean")) { json(res, 400, { error: "invalid_settings" }); return; }
      const settings = Object.fromEntries(keys.map((key) => [key, body[key]]));
      const projectId = scopedProjectId(authenticatedCustomer, url);
      if (!projectId) { json(res, 409, { error: "select_one_instagram_project" }); return; }
      db.prepare(`INSERT INTO project_settings(project_id,settings,updated_at) VALUES (?,?,?)
        ON CONFLICT(project_id) DO UPDATE SET settings=excluded.settings,updated_at=excluded.updated_at`)
        .run(projectId, JSON.stringify(settings), Date.now());
      json(res, 200, settings);
    } catch (error) {
      json(res, error instanceof BodyTooLarge ? 413 : error instanceof SyntaxError ? 400 : 500, { error: "invalid_settings" });
    }
    return;
  }

  if (req.method === "POST" && path === "/api/assistant/preview") {
    if (!takePreviewSlot()) { json(res, 429, { error: "preview_rate_limited" }); return; }
    previewQuota.inFlight++;
    try {
      const body = JSON.parse(await readBody(req, 128 * 1024));
      const personality = parsePersonality(body?.personality);
      const business = parseBusiness(body?.business);
      const question = boundedText(body?.question, 2000);
      const history = parsePreviewHistory(body?.history);
      if (!personality || !business || !question || !history) { json(res, 400, { error: "invalid_preview_request" }); return; }
      const projectId = scopedProjectId(authenticatedCustomer, url);
      if (!projectId) { json(res, 409, { error: "select_one_instagram_project" }); return; }
      const project = store.getProject(projectId);
      if (!project) { json(res, 500, { error: "project_not_configured" }); return; }
      const previewProject = { ...project, name: business.businessName || project.name, personality, business };
      const reply = await askAI(buildPrompt(previewProject, {
        id: "preview", account: "", projectId: previewProject.id, senderId: "", state: "idle",
        cart: [], history: history.map((message, index) => ({ ...message, mid: `preview:${index}`, at: Date.now() })), revision: 0,
      }, question), 350);
      json(res, 200, { reply });
    } catch (error) {
      if (error instanceof BodyTooLarge) { json(res, 413, { error: "preview_too_large" }); return; }
      if (error instanceof SyntaxError) { json(res, 400, { error: "invalid_preview_request" }); return; }
      if (error instanceof Error && error.message === "Missing OPENAI_API_KEY") {
        json(res, 503, { error: "ai_not_configured" });
        return;
      }
      json(res, 502, { error: "ai_provider_error" });
    } finally {
      previewQuota.inFlight--;
    }
    return;
  }

  if (req.method === "GET" && path === "/api/deletion-requests") {
    json(res, 200, { pending: pendingDeletions() });
    return;
  }
  const deletion = /^\/api\/deletion-requests\/([a-f0-9]{16}|[a-f0-9]{32})\/resolve$/.exec(path);
  if (req.method === "POST" && deletion) {
    try {
      const status = resolveDeletion(deletion[1], JSON.parse(await readBody(req)));
      json(res, status, { ok: status === 200 });
    } catch (error) {
      const status = error instanceof BodyTooLarge ? 413 : error instanceof SyntaxError ? 400 : 500;
      json(res, status, { error: "resolve_failed" });
    }
    return;
  }

  if (req.method === "GET" && path === "/api/handoffs") {
    const pending = db.prepare(`SELECT account,sender_id AS sender,updated,
      json_extract(history,'$[#-1].text') AS request FROM conversations
      WHERE account IS NOT NULL AND state='human_requested' ORDER BY updated`).all();
    json(res, 200, { pending });
    return;
  }
  const handoff = /^\/api\/handoffs\/(\d{1,32})\/(\d{1,32})\/resolve$/.exec(path);
  if (req.method === "POST" && handoff) {
    const result = db.prepare(`UPDATE conversations SET state='idle', cart='[]', revision=revision+1, updated=?
      WHERE account=? AND sender_id=? AND state='human_requested'`).run(Date.now(), handoff[1], handoff[2]);
    json(res, result.changes ? 200 : 404, { ok: !!result.changes });
    return;
  }

  // ---------- Webhook GET verification ----------
  if (req.method === "GET" && path === "/webhook/instagram") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (mode === "subscribe" && challenge && token === process.env.VERIFY_TOKEN) {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(challenge ?? "");
      return;
    }
    res.writeHead(403);
    res.end("forbidden");
    return;
  }

  // ---------- Webhook POST (multi-page) ----------
  if (req.method === "POST" && path === "/webhook/instagram") {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 1024 * 1024) { json(res, 413, { error: "too_large" }); return; }
        chunks.push(Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      const expected = createHmac("sha256", process.env.META_APP_SECRET!).update(body).digest();
      const signature = req.headers["x-hub-signature-256"];
      if (typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature) ||
          !timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) {
        json(res, 403, { error: "invalid_signature" }); return;
      }
      if (process.env.INSTAGRAM_PROVIDER !== "zernio") enqueue(JSON.parse(body.toString("utf8")));
      json(res, 200, { ok: true });
      if (process.env.INSTAGRAM_PROVIDER !== "zernio") void drain().catch(() => console.error("Inbox drain failed"));
    } catch (error) {
      json(res, error instanceof SyntaxError ? 400 : 500, { error: "webhook_failed" });
    }
    return;
  }

  // ---------- OAuth: initiate ----------
  if (req.method === "GET" && path === "/auth/meta") {
    const appId = process.env.META_APP_ID;
    const callbackUrl = process.env.META_CALLBACK_URL;
    if (!appId || !callbackUrl) {
      json(res, 500, { error: "META_APP_ID or META_CALLBACK_URL not configured" });
      return;
    }
    const state = randomUUID();
    oauthStates.set(state, { expiresAt: Date.now() + 600000 });
    const params = new URLSearchParams({
      client_id: appId,
      redirect_uri: callbackUrl,
      scope: "pages_show_list,pages_read_engagement,instagram_manage_messages,instagram_basic,pages_manage_metadata",
      response_type: "code",
      state,
    });
    res.writeHead(302, { Location: `https://www.facebook.com/${version}/dialog/oauth?${params}` });
    res.end();
    return;
  }

  // ---------- OAuth: callback ----------
  if (req.method === "GET" && path === "/auth/meta/callback") {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const error = url.searchParams.get("error");

    if (error || !code || !state || !oauthStates.has(state)) {
      json(res, 400, { error: "auth_failed" });
      return;
    }
    oauthStates.delete(state);

    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    const callbackUrl = process.env.META_CALLBACK_URL;
    if (!appId || !appSecret || !callbackUrl) {
      json(res, 500, { error: "OAuth env vars not configured" });
      return;
    }

    try {
      const tokenRes = await fetch(
        `https://graph.facebook.com/${version}/oauth/access_token?` +
        `client_id=${encodeURIComponent(appId)}&` +
        `client_secret=${encodeURIComponent(appSecret)}&` +
        `redirect_uri=${encodeURIComponent(callbackUrl)}&` +
        `code=${encodeURIComponent(code)}`
      );
      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) {
        json(res, 400, { error: "token_exchange_failed", details: tokenData });
        return;
      }

      const llRes = await fetch(
        `https://graph.facebook.com/${version}/oauth/access_token?` +
        `grant_type=fb_exchange_token&` +
        `client_id=${encodeURIComponent(appId)}&` +
        `client_secret=${encodeURIComponent(appSecret)}&` +
        `fb_exchange_token=${encodeURIComponent(tokenData.access_token)}`
      );
      const llData = await llRes.json();

      const pagesRes = await fetch(
        `https://graph.facebook.com/${version}/me/accounts?fields=id,name,access_token,instagram_business_account&access_token=${encodeURIComponent(llData.access_token)}`
      );
      const pagesData = await pagesRes.json();

      json(res, 200, {
        userId: llData.id ?? tokenData.id,
        longLivedUserToken: llData.access_token,
        pages: (pagesData.data ?? []).map((p: any) => ({
          id: p.id,
          name: p.name,
          accessToken: p.access_token,
          instagramAccountId: p.instagram_business_account?.id,
        })),
      });
      return;
    } catch (e) {
      json(res, 500, { error: "callback_error", details: String(e) });
      return;
    }
  }

  // ---------- API: list pages ----------
  if (req.method === "GET" && path === "/api/pages") {
    const pages = authenticatedCustomer
      ? (() => {
        const project = store.getProject(authenticatedCustomer.projectId);
        if (!project) return [];
        if (process.env.INSTAGRAM_PROVIDER === "zernio") {
          const account = db.prepare(`SELECT account_id FROM zernio_accounts WHERE project_id=? AND status='connected'
            ORDER BY updated_at DESC LIMIT 1`).get(authenticatedCustomer.projectId);
          return [{ pageId: `zernio:${authenticatedCustomer.projectId}`, instagramAccountId: account?.account_id,
            projectId: authenticatedCustomer.projectId, projectName: project.name }];
        }
        const ownedPages = store.getPages().filter((page) => page.projectId === authenticatedCustomer.projectId);
        return ownedPages.length ? ownedPages.map(({ pageId, instagramAccountId, projectId }) => ({
          pageId, instagramAccountId, projectId: authenticatedCustomer.projectId, projectName: project.name,
        })) : [{ pageId: `customer:${authenticatedCustomer.projectId}`, projectId: authenticatedCustomer.projectId, projectName: project.name }];
      })()
      : store.getPages().filter((page) => page.projectId).map(({ pageId, instagramAccountId, projectId }) => ({
        pageId, instagramAccountId, projectId, projectName: projectId ? store.getProject(projectId)?.name ?? pageId : pageId,
      }));
    json(res, 200, { pages });
    return;
  }

  // ---------- API: create/update page ----------
  if (req.method === "POST" && path === "/api/pages") {
    try {
      const body = JSON.parse(await readBody(req));
      const { pageId, pageAccessToken, instagramAccountId, projectId } = body;
      if (!pageId || !pageAccessToken || !instagramAccountId) {
        json(res, 400, { error: "pageId, instagramAccountId and pageAccessToken required" });
        return;
      }
      const page = store.setPage({
        pageId,
        pageAccessToken,
        instagramAccountId: instagramAccountId ?? undefined,
        projectId: projectId ?? "p1",
      });
      await subscribe(pageId, pageAccessToken);
      json(res, 200, { ok: true, page: {
        pageId: page.pageId,
        instagramAccountId: page.instagramAccountId,
        projectId: page.projectId,
        projectName: page.projectId ? store.getProject(page.projectId)?.name ?? page.pageId : page.pageId,
      } });
      return;
    } catch (e) {
      json(res, 400, { error: String(e) });
      return;
    }
  }

  // ---------- API: delete page ----------
  if (req.method === "DELETE" && path.startsWith("/api/pages/")) {
    const pageId = path.split("/").pop();
    if (!pageId) {
      json(res, 400, { error: "pageId required" });
      return;
    }
    const deleted = store.deletePage(pageId);
    json(res, 200, { ok: deleted });
    return;
  }

  // ---------- API: list projects ----------
  if (req.method === "GET" && path === "/api/projects") {
    json(res, 200, { projects: authenticatedCustomer
      ? [store.getProject(authenticatedCustomer.projectId)].filter(Boolean)
      : store.getAllProjects() });
    return;
  }

  // ---------- API: create/update project ----------
  if (req.method === "POST" && path === "/api/projects") {
    try {
      const body = JSON.parse(await readBody(req));
      const { id, name, character, catalog } = body;
      if (!id || !name || !character) {
        json(res, 400, { error: "id, name, character required" });
        return;
      }
      const existing = store.getProject(id);
      const project = store.setProject({
        id,
        name,
        character,
        catalog: catalog ?? [],
        personality: parsePersonality(body.personality) ?? existing?.personality ?? defaultPersonality,
        business: parseBusiness(body.business) ?? existing?.business ?? defaultBusiness,
      });
      json(res, 200, { ok: true, project });
      return;
    } catch (e) {
      json(res, 400, { error: String(e) });
      return;
    }
  }

  // ---------- API: get project ----------
  if (req.method === "GET" && path.startsWith("/api/projects/")) {
    const id = path.split("/").pop();
    if (!id) {
      json(res, 400, { error: "project id required" });
      return;
    }
    const project = store.getProject(id);
    if (authenticatedCustomer && id !== authenticatedCustomer.projectId) {
      json(res, 404, { error: "project not found" });
      return;
    }
    if (!project) {
      json(res, 404, { error: "project not found" });
      return;
    }
    json(res, 200, { project });
    return;
  }

  // ---------- Health ----------
  if (req.method === "GET" && path === "/health") {
    res.writeHead(200);
    res.end("ok");
    return;
  }

  // ---------- Privacy policy (public, required by Meta app review) ----------
  if (req.method === "GET" && (path === "/privacy" || path === "/privacy/")) {
    html(res, 200, "Privacy policy", `<h1>Privacy policy</h1>
<p class="muted">Instagram assistant for @penguin.132550</p>
<p>This assistant answers direct messages sent to the Instagram account @penguin.132550.</p>
<h2>What we collect</h2>
<ul>
<li>The receiving account, Instagram-scoped sender ID, message IDs, timestamps, message text and reply history</li>
<li>Cart and checkout state when you use shopping features, and opt-out or human-review flags</li>
<li>A Meta app-scoped user ID while we review a deletion callback, and a confirmation record</li>
</ul>
<h2>How we use it</h2>
<p>Our server processes and stores these records to answer DMs, operate the inbox, and honor your choices. For AI replies we send message text and recent conversation context to the OpenAI API. Meta delivers DMs and processes them under its own policies. We do not sell this data or use it for advertising.</p>
<h2>How long we keep it</h2>
<p>We periodically remove chat history and cart or checkout data after ${historyDays} days and inbox records after ${inboxHours} hours. Processed inbox rows have their message text cleared. Open handoff and opt-out flags and the IDs that identify their chats can remain after the content expires. Deletion-callback records are kept for ${requestDays} days. Temporary keyed records for deleted chats and unsent message IDs prevent webhook replay during the 24-hour messaging window.</p>
<h2>Your choices</h2>
<ul>
<li>Reply <strong>stop</strong> in the chat to switch off automated replies at any time</li>
<li>Reply <strong>human</strong> to pause automation and flag the chat for the team</li>
<li>Use Instagram's unsend feature to remove an individual message; when Meta sends the event we remove the matching message from our local inbox and history</li>
<li>See <a href="/data-deletion">how to request deletion of your chat data</a></li>
</ul>
${contactLine()}`);
    return;
  }

  // ---------- Terms of service (public, required by Meta app review) ----------
  if (req.method === "GET" && (path === "/terms" || path === "/terms/")) {
    html(res, 200, "Terms of service", `<h1>Terms of service</h1>
<p class="muted">Instagram assistant for @penguin.132550</p>
<p>By messaging this Instagram account you agree to these terms.</p>
<h2>What the service does</h2>
<p>The assistant reads your direct messages and answers them automatically, sometimes with the help of an AI language model. Replies are generated automatically, may be incomplete or wrong, and are not professional advice.</p>
<h2>Your responsibilities</h2>
<ul>
<li>Do not send unlawful, abusive, or third-party confidential content through the chat</li>
<li>Do not attempt to break, overload, or misuse the service</li>
</ul>
<h2>Acceptable use and moderation</h2>
<p>Automated replies are only sent within 24 hours of an eligible incoming message. Reply <strong>human</strong> to pause automated replies and flag your chat for review by the account's team. This is not a guaranteed or immediate human response.</p>
<h2>Opting out</h2>
<p>Reply <strong>stop</strong> to turn off automated replies or <strong>start</strong> to undo an opt-out. To delete your chat data instead, follow the <a href="/data-deletion">data deletion instructions</a>.</p>
<h2>Changes</h2>
<p>We may update these terms; the version published at this URL applies.</p>
${contactLine()}`);
    return;
  }

  // ---------- Data deletion instructions (public URL for Meta) ----------
  if (req.method === "GET" && (path === "/data-deletion" || path === "/data-deletion/")) {
    html(res, 200, "Data deletion", `<h1>Data deletion</h1>
<p class="muted">Instagram assistant for @penguin.132550</p>
<p>You can request removal of the records this assistant stores for your Instagram chat.</p>
<h2>How to ask</h2>
<ul>
<li>Send the exact message <strong>delete my data</strong> from the Instagram chat you want deleted. The signed message identifies that chat. It is processed without an automated reply. Repeat in each chat you want deleted.</li>
<li>If you used Meta's deletion flow, keep your confirmation link. Its ID does not identify your Instagram chat, so a request stays pending until we can verify which chat belongs to you. Contact us with your confirmation code so we can arrange verification.</li>
<li>Contact us if you cannot use the DM command or want us to review older records not yet linked to a chat. Do not send passwords, access tokens, or payment details. <strong>Stop</strong> turns off automation and is not a deletion request.</li>
</ul>
<h2>What is deleted</h2>
<p>We remove the verified chat's local inbox entries, sender ID, history, flags, and cart and checkout state. This does not erase messages in Instagram, data already sent to providers, or immediately remove backup copies. It cannot retract a reply already submitted to Meta. Legacy records without a verified chat association require manual review.</p>
<h2>What is kept</h2>
<p>A keyed replay marker is kept for 24 hours. Meta callback requests have a status record for ${requestDays} days; their app-scoped ID is removed when review is closed. A new DM sent after deletion can start a new conversation.</p>
${contactLine()}`);
    return;
  }

  // ---------- Data deletion callback (Meta posts signed_request here) ----------
  if (req.method === "POST" && (path === "/data-deletion" || path === "/data-deletion/")) {
    try {
      const signed = new URLSearchParams(await readBody(req, 16 * 1024)).getAll("signed_request");
      if (signed.length !== 1 || !signed[0]) {
        json(res, 400, { error: "signed_request required" });
        return;
      }
      const subject = verifySignedRequest(signed[0], process.env.META_APP_SECRET || "");
      if (!subject) {
        json(res, 403, { error: "invalid_signed_request" });
        return;
      }
      const code = recordMetaRequest(subject, signed[0]);
      json(res, 200, {
        url: publicUrl.origin + "/data-deletion/status/" + code,
        confirmation_code: code,
      });
    } catch (error) {
      json(res, error instanceof BodyTooLarge ? 413 : 500, { error: "deletion_failed" });
    }
    return;
  }

  // ---------- Data deletion status ----------
  if (req.method === "GET" && path.startsWith("/data-deletion/status/")) {
    const code = path.slice("/data-deletion/status/".length);
    const request = /^[a-f0-9]{16}(?:[a-f0-9]{16})?$/.test(code) ? deletionStatus(code) : undefined;
    if (!request) {
      html(res, 404, "Deletion request not found", "<h1>Deletion request not found</h1><p>The code is unknown or the status record has expired.</p>");
      return;
    }
    const message = request.status === "completed"
      ? "Completed: the verified chat's local records have been removed."
      : request.status === "no_matching_records"
        ? "Review complete: no matching records were found after verification."
        : "Pending verification: the Meta ID does not establish which Instagram chat is yours. No chat has been deleted by this callback yet.";
    html(res, 200, "Deletion request status", `<h1>Deletion request status</h1>
<p>Confirmation code: <code>${code}</code></p>
<p>${message}</p>
<p><a href="/data-deletion">Deletion and contact instructions</a></p>`);
    return;
  }

  res.writeHead(404);
  res.end("not found");
}

const port = Number(process.env.PORT || 3001);
if (listening) {
  createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else json(res, 500, { error: "request_failed" });
    });
  }).listen(port, () => console.log("ig-bot listening on", port));
}
