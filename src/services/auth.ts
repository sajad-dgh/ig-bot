import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { db, store, transaction } from "../models/store.ts";
import { defaultBusiness, defaultPersonality } from "../models/types.ts";

const SESSION_COOKIE = "__Host-6ft-session";
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const OTP_SECONDS = 5 * 60;
const OTP_COOLDOWN_MS = 60_000;
const OTP_MAX_ATTEMPTS = 5;
const DEMO_CODE = "12345";
const sessionHash = (token: string) => createHash("sha256").update(token).digest("hex");
function hash(value: string) {
  const secret = process.env.AUTH_OTP_SECRET;
  if (!secret || secret.length < 32) throw new AuthError(503, "auth_secret_not_configured");
  return createHmac("sha256", secret).update(value).digest("hex");
}

db.exec(`CREATE TABLE IF NOT EXISTS customer_accounts (
  id TEXT PRIMARY KEY, phone_number TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL UNIQUE REFERENCES projects(id),
  full_name TEXT NOT NULL, role_title TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS customer_project_invites (
  phone_number TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_otp_challenges (
  phone_hash TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_otp_limits (
  phone_hash TEXT PRIMARY KEY, last_sent_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  session_hash TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES customer_accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, is_demo INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS auth_sessions_customer ON auth_sessions(customer_id);
CREATE TABLE IF NOT EXISTS auth_rate_limits (
  scope TEXT NOT NULL, subject_hash TEXT NOT NULL, window_start INTEGER NOT NULL, request_count INTEGER NOT NULL,
  PRIMARY KEY(scope,subject_hash)
 );`);
const sessionColumns = db.prepare("PRAGMA table_info(auth_sessions)").all();
if (!sessionColumns.some(({ name }) => name === "is_demo")) db.exec("ALTER TABLE auth_sessions ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0");

class AuthError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) { super(code); this.status = status; this.code = code; this.name = "AuthError"; }
}

function mobile(value: unknown): string {
  if (typeof value !== "string") throw new AuthError(400, "invalid_phone_number");
  const normalized = value.replace(/[\s-]/g, "");
  if (!/^09\d{9}$/.test(normalized)) throw new AuthError(400, "invalid_phone_number");
  return normalized;
}

function tokenFromCookie(req: any, name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|;\\s*)${escaped}=([\\w-]{43})(?:;|$)`).exec(req.headers.cookie || "")?.[1];
}

const cookie = (token: string, maxAge: number) => `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

export function isTrustedDashboardOrigin(req: any, expectedOrigin: string) {
  const origin = req.headers.origin;
  if (origin === expectedOrigin) return true;
  if (typeof origin !== "string" || typeof req.headers.host !== "string") return false;
  try {
    const parsed = new URL(origin);
    const configured = [new URL(expectedOrigin), new URL(process.env.PUBLIC_BASE_URL || expectedOrigin)];
    const allowedHosts = new Set(configured.flatMap(({ hostname, port }) => {
      const bare = hostname.replace(/^www\./i, "");
      const hosts = [bare, `www.${bare}`];
      return hosts.map((host) => port ? `${host}:${port}` : host);
    }));
    const requestHost = req.headers.host.toLowerCase();
    return parsed.protocol === new URL(expectedOrigin).protocol && parsed.host.toLowerCase() === requestHost &&
      allowedHosts.has(requestHost);
  } catch { return false; }
}

function userFromRow(row: any) {
  return { id: String(row.id), fullName: String(row.full_name), phoneNumber: String(row.phone_number),
    roleTitle: String(row.role_title || ""), avatarUrl: "", createdAt: new Date(Number(row.created_at)).toISOString() };
}

function sessionPayload(row: any) {
  return { token: "", user: userFromRow(row), isSimulated: Boolean(row.is_demo) };
}

export function resolveAuthenticatedCustomer(req: any) {
  const token = tokenFromCookie(req, SESSION_COOKIE);
  if (!token) return undefined;
  const row = db.prepare(`SELECT c.id,c.phone_number,c.project_id,c.full_name,c.role_title,c.created_at,s.is_demo
    FROM auth_sessions s JOIN customer_accounts c ON c.id=s.customer_id
    WHERE s.session_hash=? AND s.expires_at>?`).get(sessionHash(token), Date.now());
  return row ? { ...userFromRow(row), customerId: String(row.id), projectId: String(row.project_id) } : undefined;
}

async function sendOtp(phone: string, code: string) {
  const apiKey = process.env.KAVENEGAR_API_KEY;
  const template = process.env.KAVENEGAR_OTP_TEMPLATE;
  if (!apiKey || !template || !process.env.AUTH_OTP_SECRET) throw new AuthError(503, "sms_auth_not_configured");
  const url = new URL(`https://api.kavenegar.com/v1/${encodeURIComponent(apiKey)}/verify/lookup.json`);
  url.searchParams.set("receptor", phone);
  url.searchParams.set("token", code);
  url.searchParams.set("template", template);
  let response: Response;
  try { response = await fetch(url, { signal: AbortSignal.timeout(10_000) }); }
  catch { throw new AuthError(503, "otp_delivery_failed"); }
  if (!response.ok) throw new AuthError(503, "otp_delivery_failed");
  let payload: any;
  try { payload = await response.json(); } catch { throw new AuthError(503, "otp_delivery_failed"); }
  if (payload?.return?.status !== 200) throw new AuthError(503, "otp_delivery_failed");
}

function rateLimitIp(req: any) {
  let address = String(req.socket?.remoteAddress || "unknown");
  if (process.env.TRUST_PROXY_HEADERS === "1") {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.split(",")[0].trim()) address = forwarded.split(",")[0].trim();
  }
  const subjectHash = hash(`ip:${address}`);
  const now = Date.now();
  db.prepare("DELETE FROM auth_rate_limits WHERE window_start<?").run(now - 24 * 60 * 60_000);
  const allowed = transaction(() => {
    const current = db.prepare("SELECT window_start,request_count FROM auth_rate_limits WHERE scope='otp-ip' AND subject_hash=?")
      .get(subjectHash);
    if (!current || now - Number(current.window_start) >= 15 * 60_000) {
      db.prepare(`INSERT INTO auth_rate_limits(scope,subject_hash,window_start,request_count) VALUES ('otp-ip',?,?,1)
        ON CONFLICT(scope,subject_hash) DO UPDATE SET window_start=excluded.window_start,request_count=1`).run(subjectHash, now);
      return true;
    }
    const count = Number(current.request_count) + 1;
    db.prepare("UPDATE auth_rate_limits SET request_count=? WHERE scope='otp-ip' AND subject_hash=?").run(count, subjectHash);
    return count <= 10;
  });
  if (!allowed) throw new AuthError(429, "otp_rate_limited");
}

function adminInvitation(phone: string, projectId: string, expiresAt: number) {
  if (!store.getProject(projectId)) throw new AuthError(404, "project_not_found");
  const customer = db.prepare("SELECT project_id FROM customer_accounts WHERE phone_number=?").get(phone);
  if (customer && customer.project_id !== projectId) throw new AuthError(409, "customer_already_assigned");
  const owner = db.prepare("SELECT phone_number FROM customer_accounts WHERE project_id=?").get(projectId);
  if (owner && owner.phone_number !== phone) throw new AuthError(409, "project_already_assigned");
  const otherInvite = db.prepare("SELECT phone_number FROM customer_project_invites WHERE project_id=? AND phone_number<>? AND expires_at>? LIMIT 1")
    .get(projectId, phone, Date.now());
  if (otherInvite) throw new AuthError(409, "project_invitation_already_exists");
  db.prepare(`INSERT INTO customer_project_invites(phone_number,project_id,expires_at,created_at) VALUES (?,?,?,?)
    ON CONFLICT(phone_number) DO UPDATE SET project_id=excluded.project_id,expires_at=excluded.expires_at,created_at=excluded.created_at`)
    .run(phone, projectId, expiresAt, Date.now());
}

function findOrCreateCustomer(phone: string, now: number) {
  let customer = db.prepare("SELECT * FROM customer_accounts WHERE phone_number=?").get(phone);
  if (customer) return customer;
  const invite = db.prepare("SELECT project_id,expires_at FROM customer_project_invites WHERE phone_number=?").get(phone);
  let projectId: string;
  if (invite && Number(invite.expires_at) > now && store.getProject(String(invite.project_id))) {
    projectId = String(invite.project_id);
  } else {
    if (invite) db.prepare("DELETE FROM customer_project_invites WHERE phone_number=?").run(phone);
    projectId = randomUUID();
    store.setProject({ id: projectId, name: "پروژه کسب‌وکار", character: "a friendly, concise Instagram assistant",
      catalog: [], personality: defaultPersonality, business: defaultBusiness });
  }
  const id = randomUUID();
  db.prepare(`INSERT INTO customer_accounts(id,phone_number,project_id,full_name,role_title,created_at,updated_at)
    VALUES (?,?,?,'کاربر جدید','',?,?)`).run(id, phone, projectId, now, now);
  if (invite) db.prepare("DELETE FROM customer_project_invites WHERE phone_number=?").run(phone);
  customer = db.prepare("SELECT * FROM customer_accounts WHERE id=?").get(id);
  if (!customer) throw new Error("customer provisioning failed");
  return customer;
}

function createSession(customer: any, now: number, isDemo: boolean) {
  const token = randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO auth_sessions(session_hash,customer_id,created_at,expires_at,is_demo) VALUES (?,?,?,?,?)")
    .run(sessionHash(token), customer.id, now, now + SESSION_SECONDS * 1000, isDemo ? 1 : 0);
  db.prepare("DELETE FROM auth_sessions WHERE expires_at<=?").run(now);
  return { customer: { ...customer, is_demo: isDemo ? 1 : 0 }, token };
}

function demoAuthEnabled() {
  if (process.env.AUTH_DEMO_MODE === "true") return true;
  if (process.env.AUTH_DEMO_MODE === "false") return false;
  return !(process.env.KAVENEGAR_API_KEY && process.env.KAVENEGAR_OTP_TEMPLATE &&
    process.env.AUTH_OTP_SECRET && process.env.AUTH_OTP_SECRET.length >= 32);
}

function createDemoSession(phone: string) {
  return transaction(() => createSession(findOrCreateCustomer(phone, Date.now()), Date.now(), true));
}

function rateLimitDemo(req: any) {
  let address = String(req.socket?.remoteAddress || "unknown");
  if (process.env.TRUST_PROXY_HEADERS === "1") {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.split(",")[0].trim()) address = forwarded.split(",")[0].trim();
  }
  const subjectHash = createHash("sha256").update(`demo-ip:${address}`).digest("hex");
  const now = Date.now();
  const allowed = transaction(() => {
    const current = db.prepare("SELECT window_start,request_count FROM auth_rate_limits WHERE scope='demo-ip' AND subject_hash=?")
      .get(subjectHash);
    if (!current || now - Number(current.window_start) >= 15 * 60_000) {
      db.prepare(`INSERT INTO auth_rate_limits(scope,subject_hash,window_start,request_count) VALUES ('demo-ip',?,?,1)
        ON CONFLICT(scope,subject_hash) DO UPDATE SET window_start=excluded.window_start,request_count=1`).run(subjectHash, now);
      return true;
    }
    const count = Number(current.request_count) + 1;
    db.prepare("UPDATE auth_rate_limits SET request_count=? WHERE scope='demo-ip' AND subject_hash=?").run(count, subjectHash);
    return count <= 30;
  });
  if (!allowed) throw new AuthError(429, "demo_login_rate_limited");
}

function consumeOtp(phone: string, code: string) {
  const phoneHash = hash(`phone:${phone}`);
  const candidate = Buffer.from(hash(`otp:${phone}:${code}`), "hex");
  const now = Date.now();
  return transaction(() => {
    const challenge = db.prepare("SELECT code_hash,expires_at,attempts FROM auth_otp_challenges WHERE phone_hash=?").get(phoneHash);
    if (!challenge || Number(challenge.expires_at) <= now || Number(challenge.attempts) >= OTP_MAX_ATTEMPTS) {
      db.prepare("DELETE FROM auth_otp_challenges WHERE phone_hash=?").run(phoneHash);
      return { error: "invalid_or_expired_otp" };
    }
    db.prepare("UPDATE auth_otp_challenges SET attempts=attempts+1 WHERE phone_hash=?").run(phoneHash);
    const stored = Buffer.from(String(challenge.code_hash), "hex");
    if (candidate.length !== stored.length || !timingSafeEqual(candidate, stored)) return { error: "invalid_or_expired_otp" };
    db.prepare("DELETE FROM auth_otp_challenges WHERE phone_hash=?").run(phoneHash);

    const customer = findOrCreateCustomer(phone, now);
    return createSession(customer, now, false);
  });
}

export async function handleAuthRequest(req: any, res: any, url: URL, expectedOrigin: string,
  readBody: (req: any, limit: number) => Promise<string>) {
  const send = (status: number, body: unknown, setCookies?: string[]) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store",
      ...(setCookies ? { "Set-Cookie": setCookies } : {}) });
    res.end(JSON.stringify(body));
  };
  try {
    const write = req.method !== "GET";
    if (write && (!isTrustedDashboardOrigin(req, expectedOrigin) || req.headers["content-type"]?.split(";")[0] !== "application/json")) {
      throw new AuthError(403, "same_origin_json_required");
    }
    const path = url.pathname;
    if (req.method === "GET" && path === "/api/auth/session") {
      const customer = resolveAuthenticatedCustomer(req);
      if (!customer) throw new AuthError(401, "customer_session_required");
      const row = db.prepare("SELECT * FROM customer_accounts WHERE id=?").get(customer.customerId);
      return send(200, sessionPayload(row));
    }
    if (req.method === "POST" && path === "/api/auth/otp/request") {
      const body = JSON.parse(await readBody(req, 8 * 1024));
      if (body && ("projectId" in body || "customerId" in body)) throw new AuthError(400, "scope_is_server_assigned");
      const phone = mobile(body?.phoneNumber);
      if (demoAuthEnabled()) {
        rateLimitDemo(req);
        return send(200, { phoneNumber: phone, expiresInSeconds: OTP_SECONDS, demoOtpCode: DEMO_CODE, isSimulated: true });
      }
      rateLimitIp(req);
      const now = Date.now();
      const phoneHash = hash(`phone:${phone}`);
      const code = String(randomInt(10_000, 100_000));
      const reserved = transaction(() => {
        db.prepare("DELETE FROM auth_otp_challenges WHERE expires_at<=?").run(now);
        db.prepare("DELETE FROM auth_otp_limits WHERE last_sent_at<?").run(now - 24 * 60 * 60_000);
        const prior = db.prepare("SELECT last_sent_at FROM auth_otp_limits WHERE phone_hash=?").get(phoneHash);
        if (prior && now - Number(prior.last_sent_at) < OTP_COOLDOWN_MS) return false;
        db.prepare(`INSERT INTO auth_otp_limits(phone_hash,last_sent_at) VALUES (?,?)
          ON CONFLICT(phone_hash) DO UPDATE SET last_sent_at=excluded.last_sent_at`).run(phoneHash, now);
        db.prepare(`INSERT INTO auth_otp_challenges(phone_hash,code_hash,expires_at,attempts,sent_at) VALUES (?,?,?,0,?)
          ON CONFLICT(phone_hash) DO UPDATE SET code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0,sent_at=excluded.sent_at`)
          .run(phoneHash, hash(`otp:${phone}:${code}`), now + OTP_SECONDS * 1000, now);
        return true;
      });
      if (!reserved) throw new AuthError(429, "otp_rate_limited");
      try { await sendOtp(phone, code); }
      catch (error) {
        db.prepare("DELETE FROM auth_otp_challenges WHERE phone_hash=? AND sent_at=?").run(phoneHash, now);
        throw error;
      }
      return send(200, { phoneNumber: phone, expiresInSeconds: OTP_SECONDS, isSimulated: false });
    }
    if (req.method === "POST" && path === "/api/auth/otp/verify") {
      const body = JSON.parse(await readBody(req, 8 * 1024));
      if (body && ("projectId" in body || "customerId" in body)) throw new AuthError(400, "scope_is_server_assigned");
      const phone = mobile(body?.phoneNumber);
      const code = typeof body?.code === "string" ? body.code : "";
      if (demoAuthEnabled()) {
        rateLimitDemo(req);
        const entered = Buffer.from(code);
        const expected = Buffer.from(DEMO_CODE);
        if (entered.length !== expected.length || !timingSafeEqual(entered, expected)) throw new AuthError(401, "invalid_demo_code");
        const result = createDemoSession(phone);
        return send(200, sessionPayload(result.customer), [cookie(result.token, SESSION_SECONDS)]);
      }
      if (!/^\d{5}$/.test(code)) throw new AuthError(401, "invalid_or_expired_otp");
      const outcome = consumeOtp(phone, code);
      if ("error" in outcome) throw new AuthError(401, outcome.error);
      return send(200, sessionPayload(outcome.customer), [cookie(outcome.token, SESSION_SECONDS)]);
    }
    if (req.method === "POST" && path === "/api/auth/demo-login") {
      if (!demoAuthEnabled()) throw new AuthError(404, "not_found");
      const body = JSON.parse(await readBody(req, 8 * 1024));
      if (body && ("projectId" in body || "customerId" in body)) throw new AuthError(400, "scope_is_server_assigned");
      const phone = mobile(body?.phoneNumber);
      const code = typeof body?.code === "string" ? body.code : "";
      const expected = DEMO_CODE;
      const enteredBytes = Buffer.from(code);
      const expectedBytes = Buffer.from(expected);
      rateLimitDemo(req);
      if (enteredBytes.length !== expectedBytes.length || !timingSafeEqual(enteredBytes, expectedBytes)) {
        throw new AuthError(401, "invalid_demo_code");
      }
      const result = createDemoSession(phone);
      return send(200, sessionPayload(result.customer), [cookie(result.token, SESSION_SECONDS)]);
    }
    if (req.method === "POST" && path === "/api/auth/logout") {
      const token = tokenFromCookie(req, SESSION_COOKIE);
      if (token) db.prepare("DELETE FROM auth_sessions WHERE session_hash=?").run(sessionHash(token));
      const zernioToken = tokenFromCookie(req, "__Host-zernio");
      if (zernioToken) db.prepare("UPDATE zernio_access SET session_hash=NULL,session_until=NULL WHERE session_hash=?")
        .run(createHash("sha256").update(zernioToken).digest("hex"));
      return send(200, { ok: true }, [cookie("", 0), "__Host-zernio=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0"]);
    }
    if (req.method === "PATCH" && path === "/api/account/profile") {
      const customer = resolveAuthenticatedCustomer(req);
      if (!customer) throw new AuthError(401, "customer_session_required");
      const body = JSON.parse(await readBody(req, 8 * 1024));
      if (typeof body?.fullName !== "string" || body.fullName.trim().length < 2 || body.fullName.length > 120 ||
          typeof body?.roleTitle !== "string" || body.roleTitle.length > 120) throw new AuthError(400, "invalid_profile");
      db.prepare("UPDATE customer_accounts SET full_name=?,role_title=?,updated_at=? WHERE id=?")
        .run(body.fullName.trim(), body.roleTitle.trim(), Date.now(), customer.customerId);
      const updated = db.prepare("SELECT * FROM customer_accounts WHERE id=?").get(customer.customerId);
      return send(200, userFromRow(updated));
    }
    throw new AuthError(404, "not_found");
  } catch (error) {
    if (error instanceof AuthError) return send(error.status, { error: error.code, code: error.code });
    if (error instanceof SyntaxError) return send(400, { error: "invalid_json", code: "invalid_json" });
    if (error instanceof Error && error.name === "BodyTooLarge") return send(413, { error: "too_large", code: "too_large" });
    return send(502, { error: "authentication_failed", code: "authentication_failed" });
  }
}

export function createCustomerInvitation(phoneValue: unknown, projectId: unknown) {
  const phone = mobile(phoneValue);
  if (typeof projectId !== "string") throw new AuthError(400, "invalid_project_id");
  const expiresAt = Date.now() + 7 * 24 * 60 * 60_000;
  transaction(() => adminInvitation(phone, projectId, expiresAt));
  return { phoneNumber: phone, expiresAt };
}
