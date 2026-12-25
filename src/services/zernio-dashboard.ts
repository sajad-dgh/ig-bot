import { createHash, randomBytes } from "node:crypto";
import { db, store, transaction } from "../models/store.ts";
import { withinWindow } from "./policy.ts";
import { resolveAuthenticatedCustomer } from "./auth.ts";
import { connectionStatus, disconnectAccount, finishConnection, startConnection, zRequest, ZernioError } from "./zernio.ts";

// One customer owns one existing project. Neither demo OTPs nor the global operator
// token identify an individual customer. Only an operator can issue enrollment codes.
db.exec(`CREATE TABLE IF NOT EXISTS zernio_access (
  project_id TEXT PRIMARY KEY REFERENCES projects(id), invite_hash TEXT UNIQUE,
  invite_until INTEGER, session_hash TEXT UNIQUE, session_until INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS zernio_message_writes (
  operation_hash TEXT PRIMARY KEY, request_hash TEXT NOT NULL, state TEXT NOT NULL,
  response_json TEXT, created_at INTEGER NOT NULL
)`);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const cookieName = '__Host-zernio';
const cookie = (token: string, seconds: number) => `${cookieName}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`;

export function issueInvite(projectId: string) {
  if (!store.getProject(projectId)) return null;
  const code = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + 15 * 60000;
  db.prepare(`INSERT INTO zernio_access(project_id,invite_hash,invite_until) VALUES (?,?,?) ON CONFLICT(project_id)
    DO UPDATE SET invite_hash=excluded.invite_hash,invite_until=excluded.invite_until,session_hash=NULL,session_until=NULL`)
    .run(projectId, hash(code), expiresAt);
  return { code, expiresAt };
}

class RouteError extends Error {
  status: number;
  constructor(status: number, code: string) { super(code); this.status = status; }
}
function id(v: unknown): string {
  if (typeof v !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(v)) throw new RouteError(400, 'invalid_id');
  return v;
}
const deny = () => new RouteError(404, 'not_found');
function activeAccount(projectId: string, accountId: string) {
  if (!db.prepare(`SELECT 1 FROM zernio_accounts WHERE project_id=? AND account_id=? AND status='connected'`)
    .get(projectId, accountId)) throw deny();
}

export async function customerApi(req: any, res: any, url: URL, origin: string, readBody: (req: any, limit: number) => Promise<string>) {
  const reply = (status: number, data: unknown, setCookie?: string) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      ...(setCookie ? { 'Set-Cookie': setCookie } : {}) });
    res.end(JSON.stringify(data));
  };
  try {
    const path = url.pathname.slice('/api/zernio'.length);
    const write = req.method !== 'GET';
    if (write && (req.headers.origin !== origin || req.headers['content-type']?.split(';')[0] !== 'application/json')) {
      throw new RouteError(403, 'same_origin_json_required');
    }
    const body = write ? JSON.parse(await readBody(req, 16 * 1024)) : {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RouteError(400, 'invalid_request');
    if (req.method === 'POST' && path === '/session') {
      if (typeof body.code !== 'string' || !/^[\w-]{43}$/.test(body.code)) throw new RouteError(401, 'invalid_code');
      const token = randomBytes(32).toString('base64url');
      const count = db.prepare(`UPDATE zernio_access SET invite_hash=NULL,invite_until=NULL,session_hash=?,session_until=?
        WHERE invite_hash=? AND invite_until>?`).run(hash(token), Date.now() + 8 * 3600000, hash(body.code), Date.now());
      if (!count.changes) throw new RouteError(401, 'invalid_code');
      return reply(200, { ok: true }, cookie(token, 8 * 3600));
    }
    const authenticated = resolveAuthenticatedCustomer(req);
    const token = /(?:^|;\s*)__Host-zernio=([\w-]{43})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    if (req.method === 'DELETE' && path === '/session') {
      if (token) db.prepare('UPDATE zernio_access SET session_hash=NULL,session_until=NULL WHERE session_hash=?').run(hash(token));
      return reply(200, { ok: true }, cookie('', 0));
    }
    const projectId = authenticated?.projectId ?? (token && db.prepare('SELECT project_id FROM zernio_access WHERE session_hash=? AND session_until>?')
      .get(hash(token), Date.now())?.project_id);
    if (typeof projectId !== 'string') throw new RouteError(401, 'customer_session_required');
    if (url.searchParams.has('projectId') || 'projectId' in body || 'profileId' in body || url.searchParams.has('profileId')) {
      throw new RouteError(400, 'scope_is_server_assigned');
    }
    if (!write && path === '/status') return reply(200, { ...connectionStatus(projectId), authenticated: Boolean(authenticated) });
    if (req.method === 'POST' && path === '/complete') return reply(200, await finishConnection(projectId, id(body.connectionId)));
    const operation = () => {
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key)) {
        throw new RouteError(400, 'idempotency_key_required');
      }
      return JSON.stringify(['customer', projectId, path, key]);
    };
    if (req.method === 'POST' && path === '/connect') return reply(200, await startConnection(projectId,
      `${origin}/instagram?provider=zernio`, operation(), body.accountId === undefined ? undefined : id(body.accountId)));
    if (req.method === 'POST' && path === '/disconnect') return reply(200, await disconnectAccount(projectId, id(body.accountId), operation()));

    const cursor = url.searchParams.get('cursor');
    if (cursor && cursor.length > 4096) throw new RouteError(400, 'invalid_cursor');
    const params = new URLSearchParams({ limit: '100' });
    if (cursor) params.set('cursor', cursor);
    if (!write && path === '/conversations') {
      const { profileId } = connectionStatus(projectId);
      if (!profileId) return reply(200, { data: [], pagination: { nextCursor: null, hasMore: false } });
      params.set('profileId', profileId);
      params.set('platform', 'instagram');
      const page = await zRequest(`/conversations?${params}`);
      const owned = new Set(connectionStatus(projectId).accounts.filter(a => a.status === 'connected').map(a => a.accountId));
      return reply(200, { data: page.data.filter((c: any) => c.platform === 'instagram' && owned.has(c.accountId)),
        pagination: page.pagination, partial: Number(page.meta?.accountsFailed) > 0 });
    }
    const match = /^\/conversations\/([\w-]{1,128})\/messages$/.exec(path);
    if (!match || (write && req.method !== 'POST')) throw deny();
    const accountId = id(write ? body.accountId : url.searchParams.get('accountId'));
    const conversationId = match[1];
    const check = () => activeAccount(projectId, accountId);
    check();
    const base = `/conversations/${conversationId}`;
    const conversation = await zRequest(`${base}?accountId=${encodeURIComponent(accountId)}`, { beforeSend: check });
    if (conversation.id !== conversationId || conversation.accountId !== accountId || conversation.platform !== 'instagram') throw deny();
    params.set('sort', 'sent-desc');
    params.set('accountId', accountId);
    if (write) params.delete('cursor'); // Never use a client-selected page as window evidence.
    const key = write ? operation() : undefined;
    if (write && (typeof body.message !== 'string' || !body.message.trim() || Buffer.byteLength(body.message) > 1000)) {
      throw new RouteError(400, 'invalid_message');
    }
    const history = await zRequest(`${base}/messages?${params}`, { beforeSend: check });
    check();
    const messages = history.data.filter((m: any) => m.accountId === accountId && m.conversationId === conversationId && m.platform === 'instagram');
    if (!write) return reply(200, { data: messages, pagination: history.pagination });
    const inbound = messages.filter((m: any) => m.direction === 'incoming' && !m.isDeleted && m.senderId !== accountId &&
      typeof m.senderId === 'string' && m.senderId === conversation.participantId)
      .map((m: any) => Date.parse(m.sentAt ?? m.createdAt)).filter((t: number) => withinWindow(t));
    const guard = () => {
      check();
      if (!inbound.some((t: number) => withinWindow(t))) throw new RouteError(409, 'messaging_window_closed_or_unverified');
    };
    guard();
    const requestHash = hash(JSON.stringify({ accountId, conversationId, message: body.message }));
    const opHash = hash(key!);
    const prior = transaction(() => {
      const existing = db.prepare("SELECT request_hash,state,response_json FROM zernio_message_writes WHERE operation_hash=?").get(opHash);
      if (existing) return existing;
      db.prepare(`INSERT INTO zernio_message_writes(operation_hash,request_hash,state,created_at)
        VALUES (?,?,'pending',?)`).run(opHash, requestHash, Date.now());
      return undefined;
    });
    if (prior) {
      if (prior.request_hash !== requestHash) throw new RouteError(409, 'idempotency_key_reused');
      if (prior.state === 'sent' && typeof prior.response_json === 'string') return reply(200, JSON.parse(prior.response_json));
      throw new RouteError(409, 'message_write_outcome_unknown_or_failed');
    }
    try {
      const sent = await zRequest('/messages', { method: 'POST', body: { conversationId, message: body.message }, operation: key, beforeSend: guard });
      const response = { messageId: sent?.data?.messageId ?? sent?.messageId ?? null, conversationId };
      db.prepare("UPDATE zernio_message_writes SET state='sent',response_json=? WHERE operation_hash=? AND state='pending'")
        .run(JSON.stringify(response), opHash);
      return reply(200, response);
    } catch (error) {
      db.prepare("UPDATE zernio_message_writes SET state='failed' WHERE operation_hash=? AND state='pending'").run(opHash);
      throw error;
    }
  } catch (e) {
    if (e instanceof RouteError) return reply(e.status, { error: e.message });
    if (e instanceof ZernioError) return reply(e.status, { error: e.code });
    if (e instanceof SyntaxError) return reply(400, { error: 'invalid_json' });
    if (e instanceof Error && e.name === 'BodyTooLarge') return reply(413, { error: 'too_large' });
    return reply(502, { error: 'zernio_request_failed' });
  }
}
