import { createHash, randomUUID } from "node:crypto";
import { db, store, transaction } from "../models/store.ts";

export class ZernioError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) { super(code); this.status = status; this.code = code; this.name = "ZernioError"; }
}

db.exec(`CREATE TABLE IF NOT EXISTS zernio_profiles (
  project_id TEXT PRIMARY KEY REFERENCES projects(id), profile_id TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS zernio_accounts (
  account_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  status TEXT NOT NULL, username TEXT, platform_user_id TEXT, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS zernio_connections (
  connection_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS zernio_idempotency (
  operation_hash TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
);`);

const operationHash = (value: string) => createHash("sha256").update(value).digest("hex");
function idempotencyKey(operation: string) {
  const key = transaction(() => {
    const found = db.prepare("SELECT idempotency_key FROM zernio_idempotency WHERE operation_hash=?")
      .get(operationHash(operation));
    if (found) return String(found.idempotency_key);
    const next = randomUUID();
    db.prepare("INSERT INTO zernio_idempotency(operation_hash,idempotency_key,created_at) VALUES (?,?,?)")
      .run(operationHash(operation), next, Date.now());
    return next;
  });
  return key;
}

let nextRequestAt = 0;
async function rateGate() {
  const now = Date.now();
  const wait = Math.max(0, nextRequestAt - now);
  nextRequestAt = Math.max(now, nextRequestAt) + 120;
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
}

export async function zRequest(path: string, opts: { method?: string; body?: unknown; operation?: string; beforeSend?: () => void } = {}): Promise<any> {
  const key = process.env.ZERNIO_API_KEY;
  if (!key) throw new ZernioError(503, "zernio_not_configured");
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("#")) throw new ZernioError(400, "invalid_provider_path");
  const method = opts.method ?? "GET";
  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, Accept: "application/json" };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET") {
    if (!opts.operation) throw new ZernioError(400, "idempotency_operation_required");
    headers["Idempotency-Key"] = idempotencyKey(opts.operation);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    await rateGate();
    opts.beforeSend?.();
    let response: Response;
    try {
      response = await fetch(`https://api.zernio.com/v2${path}`, {
        method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // Network failures on writes are ambiguous. Never issue a fresh write automatically.
      throw new ZernioError(502, "zernio_network_error");
    }
    const retryAfter = response.headers.get("retry-after");
    if (response.status === 429 && attempt < 2) {
      const seconds = retryAfter === null ? Number.NaN : Number(retryAfter);
      const retryAt = retryAfter && !Number.isFinite(seconds) ? Date.parse(retryAfter) : Number.NaN;
      const delay = Number.isFinite(seconds) && seconds >= 0 ? Math.min(60_000, seconds * 1000)
        : Number.isFinite(retryAt) ? Math.min(60_000, Math.max(0, retryAt - Date.now())) : 1000 * (attempt + 1);
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    let payload: any = null;
    try { payload = await response.json(); } catch { /* empty or malformed provider response */ }
    if (!response.ok) throw new ZernioError(response.status, payload?.error?.code || `zernio_http_${response.status}`);
    return payload;
  }
  throw new ZernioError(429, "zernio_rate_limited");
}

function profile(projectId: string) {
  const stored = db.prepare("SELECT profile_id FROM zernio_profiles WHERE project_id=?").get(projectId);
  if (!stored) return undefined;
  const row = store.getProject(projectId);
  if (!row) throw new ZernioError(404, "project_not_found");
  return String(stored.profile_id);
}

async function ensureProfile(projectId: string, operation: string) {
  const found = profile(projectId);
  if (found) return found;
  const project = store.getProject(projectId);
  if (!project) throw new ZernioError(404, "project_not_found");
  let created: any;
  try {
    const label = `${project.business.businessName || project.name} (${projectId.slice(0, 8)})`.slice(0, 100);
    created = await zRequest("/profiles", { method: "POST", body: { name: label, externalId: projectId }, operation });
  } catch (error) {
    if (!(error instanceof ZernioError) || error.status !== 409) throw error;
    const result = await zRequest(`/profiles?externalId=${encodeURIComponent(projectId)}`);
    const existing = Array.isArray(result?.data) ? result.data[0] : result;
    if (!existing?.id) throw error;
    created = existing;
  }
  if (typeof created?.id !== "string") throw new ZernioError(502, "invalid_profile_response");
  db.prepare("INSERT INTO zernio_profiles(project_id,profile_id) VALUES (?,?) ON CONFLICT(project_id) DO NOTHING")
    .run(projectId, created.id);
  return profile(projectId)!;
}

export function connectionStatus(projectId: string) {
  return {
    profileId: profile(projectId) ?? null,
    accounts: db.prepare(`SELECT account_id AS accountId,username,status FROM zernio_accounts WHERE project_id=? ORDER BY updated_at DESC`)
      .all(projectId).map((row: any) => ({ accountId: String(row.accountId), username: row.username ?? null,
        status: row.status === "connected" ? "connected" as const : "disconnected" as const })),
  };
}

function hasMessagingPermission(account: any) {
  const permissions = Array.isArray(account?.permissions) ? account.permissions : [];
  return account?.platform === "instagram" && account?.status === "connected" &&
    permissions.some((p: any) => ["instagram_business_manage_messages", "instagram_manage_messages", "messaging"].includes(typeof p === "string" ? p : p?.name));
}

async function verifyAccount(projectId: string, accountId: string) {
  const expectedProfile = profile(projectId);
  const account = await zRequest(`/accounts/${encodeURIComponent(accountId)}?include=permissions`);
  if (!expectedProfile || account?.id !== accountId || account?.profileId !== expectedProfile || !hasMessagingPermission(account)) {
    throw new ZernioError(403, "account_ownership_or_messaging_scope_invalid");
  }
  return account;
}

function assertAccountScope(projectId: string, accountId: string) {
  const prior = db.prepare("SELECT project_id FROM zernio_accounts WHERE account_id=?").get(accountId);
  if (prior && prior.project_id !== projectId) throw new ZernioError(409, "account_already_bound_to_another_customer");
}

export async function startConnection(projectId: string, redirectUrl: string, operation: string, reconnectId?: string) {
  const profileId = await ensureProfile(projectId, `${operation}:profile`);
  const body: Record<string, unknown> = { platform: "instagram", profileId, redirectUrl, scopes: ["messaging"] };
  if (reconnectId) {
    const owned = db.prepare(`SELECT 1 FROM zernio_accounts WHERE project_id=? AND account_id=?`).get(projectId, reconnectId);
    if (!owned) throw new ZernioError(404, "account_not_found");
    body.reconnectAccountId = reconnectId;
  }
  const result = await zRequest("/connections", { method: "POST", body, operation });
  if (typeof result?.id !== "string") throw new ZernioError(502, "invalid_connection_response");
  db.prepare("INSERT INTO zernio_connections(connection_id,project_id,created_at) VALUES (?,?,?)").run(result.id, projectId, Date.now());
  if (result.status === "connected") {
    for (const accountId of result.accountIds ?? []) {
      const account = await verifyAccount(projectId, accountId);
      assertAccountScope(projectId, accountId);
      db.prepare(`INSERT INTO zernio_accounts(account_id,project_id,status,username,platform_user_id,updated_at) VALUES (?,?, 'connected',?,?,?)
        ON CONFLICT(account_id) DO UPDATE SET status='connected',username=excluded.username,platform_user_id=excluded.platform_user_id,updated_at=excluded.updated_at`)
        .run(accountId, projectId, account.username ?? null, account.platformUserId ?? null, Date.now());
    }
    return { connectionId: result.id, authUrl: null, status: "connected" as const };
  }
  if (typeof result.authUrl !== "string" || !/^https:\/\/(?:www\.)?instagram\.com\//.test(result.authUrl) && !/^https:\/\/zernio\.com\//.test(result.authUrl)) {
    throw new ZernioError(502, "invalid_authorization_url");
  }
  return { connectionId: result.id, authUrl: result.authUrl, status: "awaiting_authorization" as const };
}

export async function finishConnection(projectId: string, connectionId: string) {
  const pending = db.prepare("SELECT 1 FROM zernio_connections WHERE project_id=? AND connection_id=?").get(projectId, connectionId);
  if (!pending) throw new ZernioError(404, "connection_not_found");
  const result = await zRequest(`/connections/${encodeURIComponent(connectionId)}`);
  const expectedProfile = profile(projectId);
  if (!expectedProfile || result.profileId !== expectedProfile || !["connected", "awaiting_authorization"].includes(result.status)) {
    throw new ZernioError(409, "connection_not_completed");
  }
  if (result.status !== "connected" || !Array.isArray(result.accountIds) || !result.accountIds.length) {
    throw new ZernioError(409, "connection_not_verified");
  }
  for (const accountId of result.accountIds) {
    const account = await verifyAccount(projectId, accountId);
    assertAccountScope(projectId, accountId);
    db.prepare(`INSERT INTO zernio_accounts(account_id,project_id,status,username,platform_user_id,updated_at) VALUES (?,?, 'connected',?,?,?)
      ON CONFLICT(account_id) DO UPDATE SET project_id=excluded.project_id,status='connected',username=excluded.username,
      platform_user_id=excluded.platform_user_id,updated_at=excluded.updated_at`)
      .run(accountId, projectId, account.username ?? result.username ?? null, account.platformUserId ?? null, Date.now());
  }
  db.prepare("DELETE FROM zernio_connections WHERE connection_id=?").run(connectionId);
  return connectionStatus(projectId);
}

export async function disconnectAccount(projectId: string, accountId: string, operation: string) {
  const owned = db.prepare("SELECT 1 FROM zernio_accounts WHERE project_id=? AND account_id=?").get(projectId, accountId);
  if (!owned) throw new ZernioError(404, "account_not_found");
  await zRequest(`/accounts/${encodeURIComponent(accountId)}`, { method: "DELETE", operation });
  db.prepare("UPDATE zernio_accounts SET status='disconnected',updated_at=? WHERE project_id=? AND account_id=?")
    .run(Date.now(), projectId, accountId);
  return connectionStatus(projectId);
}

export async function accountEvent(type: string, object: any, createdAt: string) {
  const accountObject = object?.account && typeof object.account === "object" ? object.account : object;
  const accountId = accountObject?.accountId ?? accountObject?.id;
  if (typeof accountId !== "string" || typeof accountObject?.profileId !== "string") return;
  const projectId = db.prepare("SELECT project_id FROM zernio_profiles WHERE profile_id=?").get(accountObject.profileId)?.project_id;
  if (typeof projectId !== "string") return;
  if (type === "account.disconnected") {
    db.prepare("UPDATE zernio_accounts SET status='disconnected',updated_at=? WHERE project_id=? AND account_id=?")
      .run(Date.now(), projectId, accountId);
    return;
  }
  if (type !== "account.connected") return;
  const account = await verifyAccount(projectId, accountId);
  assertAccountScope(projectId, accountId);
  db.prepare(`INSERT INTO zernio_accounts(account_id,project_id,status,username,platform_user_id,updated_at) VALUES (?,?, 'connected',?,?,?)
    ON CONFLICT(account_id) DO UPDATE SET project_id=excluded.project_id,status='connected',username=excluded.username,
    platform_user_id=excluded.platform_user_id,updated_at=excluded.updated_at`)
    .run(accountId, projectId, account.username ?? accountObject.username ?? null, account.platformUserId ?? null,
      Number.isFinite(Date.parse(createdAt)) ? Date.parse(createdAt) : Date.now());
}

export function verifiedZernioInbound(projectId: string, accountId: string, conversationId: string): { receivedAt: number; senderId: string } | undefined {
  const account = db.prepare(`SELECT platform_user_id FROM zernio_accounts WHERE project_id=? AND account_id=? AND status='connected'`)
    .get(projectId, accountId);
  if (!account || typeof account.platform_user_id !== "string") return;
  const record = db.prepare(`SELECT received_at,sender_id FROM zernio_conversations WHERE project_id=? AND account_id=? AND conversation_id=?`)
    .get(projectId, accountId, conversationId);
  if (!record) return;
  return { receivedAt: Number(record.received_at), senderId: String(record.sender_id) };
}
