import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { db, transaction } from "../models/store.ts";
import { handleIncomingDm } from "./conversation.ts";
import { withinWindow } from "./policy.ts";
import { zRequest, ZernioError } from "./zernio.ts";
import { blockedByDeletion, deleteFromDm } from "./privacy.ts";

db.exec(`CREATE TABLE IF NOT EXISTS zernio_events (
  event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL, payload TEXT, state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL DEFAULT 0, received_at INTEGER NOT NULL,
  send_attempted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS zernio_events_pending ON zernio_events(state,due_at);
CREATE TABLE IF NOT EXISTS zernio_conversations (
  project_id TEXT NOT NULL, account_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  sender_id TEXT NOT NULL, received_at INTEGER NOT NULL, PRIMARY KEY(account_id,conversation_id)
);
CREATE TABLE IF NOT EXISTS zernio_messages (
  account_id TEXT NOT NULL, message_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  direction TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, event_id TEXT, PRIMARY KEY(account_id,message_id)
);`);
const eventColumns = db.prepare("PRAGMA table_info(zernio_events)").all();
if (!eventColumns.some(({ name }) => name === "send_attempted")) db.exec("ALTER TABLE zernio_events ADD COLUMN send_attempted INTEGER NOT NULL DEFAULT 0");
const messageColumns = db.prepare("PRAGMA table_info(zernio_messages)").all();
if (!messageColumns.some(({ name }) => name === "event_id")) db.exec("ALTER TABLE zernio_messages ADD COLUMN event_id TEXT");
db.prepare(`UPDATE zernio_events SET state=CASE WHEN send_attempted=1 THEN 'failed' ELSE 'pending' END,
  attempts=attempts+1 WHERE state='processing'`).run();

const signatureValid = (headers: IncomingHttpHeaders, raw: Buffer) => {
  const secret = process.env.ZERNIO_WEBHOOK_SECRET;
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signatures = headers["webhook-signature"];
  if (!secret || typeof id !== "string" || !/^[\w.-]{1,200}$/.test(id) || typeof timestamp !== "string" ||
      !/^\d{1,12}$/.test(timestamp) || typeof signatures !== "string") return false;
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return false;
  let key: Buffer;
  if (secret.startsWith("whsec_")) {
    const encoded = secret.slice(6);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
    key = Buffer.from(encoded, "base64");
    if (key.length !== 32) return false;
  } else key = Buffer.from(secret);
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(raw).digest();
  return signatures.split(/\s+/).some((part) => {
    const value = part.replace(/^v1,/, "");
    if (!value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
    const received = Buffer.from(value, "base64");
    return received.length === expected.length && timingSafeEqual(received, expected);
  });
};

export function receiveZernio(headers: IncomingHttpHeaders, raw: Buffer): number {
  if (!signatureValid(headers, raw)) return 401;
  let event: any;
  try { event = JSON.parse(raw.toString("utf8")); } catch { return 400; }
  const headerId = headers["webhook-id"];
  if (!event || event.id !== headerId || typeof event.type !== "string" || event.apiVersion !== 2 || !event.data?.object) return 400;
  // Never hand synthetic/sample test envelopes to automation.
  if (event.type === "webhook.test" || event.test === true) return 204;
  try {
    transaction(() => db.prepare(`INSERT OR IGNORE INTO zernio_events(event_id,event_type,payload,state,received_at)
      VALUES (?,?,?,'pending',?)`).run(event.id, event.type, raw.toString("utf8"), Date.now()));
  } catch {
    return 503;
  }
  return 204;
}

const eventLookup = db.prepare("SELECT rowid,* FROM zernio_events WHERE state='pending' AND due_at<=? ORDER BY rowid LIMIT 1");
let working = false;
function ownedProject(accountId: string) {
  return db.prepare("SELECT project_id,status,platform_user_id FROM zernio_accounts WHERE account_id=?").get(accountId);
}

async function processEvent(event: any) {
  const object = event.data.object;
  if (["account.connected", "account.disconnected"].includes(event.type)) {
    const { accountEvent } = await import("./zernio.ts");
    await accountEvent(event.type, object, event.createdAt);
    return;
  }
  if (!["message.received", "message.sent", "message.failed"].includes(event.type)) return;
  const msg = object.message && typeof object.message === "object" ? object.message : object;
  const accountId = object.accountId ?? object.account?.accountId;
  const conversationId = msg.conversationId ?? object.conversationId ?? object.conversation?.id;
  const messageId = msg.id ?? object.id;
  const platform = msg.platform ?? object.platform ?? object.account?.platform;
  if (platform !== "instagram" || typeof accountId !== "string" || typeof messageId !== "string" || typeof conversationId !== "string") return;
  const owner = ownedProject(accountId);
  if (!owner || owner.status !== "connected") return;
  const account = accountId as string;
  const eventMessageId = String(messageId);
  const createdAt = Date.parse(msg.sentAt ?? object.sentAt ?? msg.createdAt ?? object.createdAt ?? event.createdAt);
  const at = Number.isFinite(createdAt) ? createdAt : Date.now();
  if (event.type === "message.received") {
    const sender = msg.senderId ?? msg.sender?.id ?? object.senderId ?? object.sender?.id ?? object.conversation?.participantId;
    const text = typeof msg.text === "string" ? msg.text : typeof object.message === "string" ? object.message : "";
    if (typeof sender !== "string" || !sender || sender === owner.platform_user_id || msg.direction !== "incoming") return;
    if (msg.metadata?.standby === true || object.metadata?.standby === true) return;
    if (!text.trim()) return;
    const scopedAccount = `zernio:${account}`;
    if (blockedByDeletion(scopedAccount, sender, at)) return;
    if (/^\s*delete my data[.!]*\s*$/i.test(text)) {
      deleteFromDm(scopedAccount, sender, at, eventMessageId, Date.now());
      return;
    }
    const existingMessage = db.prepare("SELECT event_id,status FROM zernio_messages WHERE account_id=? AND message_id=?")
      .get(account, eventMessageId);
    if (existingMessage && (existingMessage.event_id !== event.id || existingMessage.status !== "received")) return;
    const inserted = transaction(() => {
      const row = db.prepare(`INSERT OR IGNORE INTO zernio_messages(account_id,message_id,conversation_id,direction,status,created_at,event_id)
        VALUES (?,?,?,'incoming','received',?,?)`).run(account, eventMessageId, conversationId, at, event.id);
      if (!row.changes) return false;
      db.prepare(`INSERT INTO zernio_conversations(project_id,account_id,conversation_id,sender_id,received_at) VALUES (?,?,?,?,?)
        ON CONFLICT(account_id,conversation_id) DO UPDATE SET sender_id=excluded.sender_id,received_at=max(received_at,excluded.received_at)`)
        .run(owner.project_id, account, conversationId, sender, at);
      return true;
    });
    if ((!inserted && !existingMessage) || !withinWindow(at)) return;
    const projectId = String(owner.project_id);
    const active = () => !!db.prepare(`SELECT 1 FROM zernio_events WHERE event_id=? AND state='processing'`).get(event.id) &&
      !!db.prepare(`SELECT 1 FROM zernio_accounts WHERE project_id=? AND account_id=? AND status='connected'`).get(projectId, account) && withinWindow(at);
    await handleIncomingDm(`zernio:${account}`, projectId, sender, text, {
      pageId: "", pageAccessToken: "", receivedAt: at, mid: eventMessageId, isCurrent: active,
      onAttempt: () => {},
      send: async (_recipientId, text, opts) => {
        if (!active()) return { state: "suppressed" as const };
        opts.onAttempt();
        const sent = await zRequest("/messages", { method: "POST",
          body: { conversationId, message: text }, operation: `ai-reply:${account}:${eventMessageId}`,
          beforeSend: () => {
            if (!active()) throw new ZernioError(409, "inbound_no_longer_eligible");
            db.prepare("UPDATE zernio_events SET send_attempted=1 WHERE event_id=? AND state='processing'").run(event.id);
          } });
        const sentMessageId = sent?.data?.messageId ?? sent?.messageId;
        if (typeof sentMessageId === "string") {
          db.prepare(`INSERT OR IGNORE INTO zernio_messages(account_id,message_id,conversation_id,direction,status,created_at)
            VALUES (?,?,?,'outgoing','accepted',?)`).run(account, sentMessageId, conversationId, Date.now());
          return { state: "sent" as const, mid: sentMessageId };
        }
        return { state: "failed" as const };
      },
    });
    db.prepare("UPDATE zernio_messages SET status='processed' WHERE account_id=? AND message_id=? AND event_id=?")
      .run(account, eventMessageId, event.id);
    return;
  }
  const nextStatus = event.type === "message.sent" ? "sent" : "failed";
  db.prepare(`INSERT INTO zernio_messages(account_id,message_id,conversation_id,direction,status,created_at) VALUES (?,?,?,'outgoing',?,?)
    ON CONFLICT(account_id,message_id) DO UPDATE SET status=excluded.status`)
    .run(account, eventMessageId, conversationId, nextStatus, at);
}

export async function drainZernio() {
  if (working) return;
  working = true;
  try {
    for (;;) {
      const row = transaction(() => {
        const pending = eventLookup.get(Date.now());
        if (!pending) return undefined;
        db.prepare("UPDATE zernio_events SET state='processing' WHERE rowid=? AND state='pending'").run(pending.rowid);
        return pending;
      });
      if (!row) break;
      try {
        const event = JSON.parse(String(row.payload));
        await processEvent(event);
        db.prepare("UPDATE zernio_events SET state='processed',payload=NULL WHERE event_id=? AND state='processing'").run(row.event_id);
      } catch {
        const current = db.prepare("SELECT attempts,send_attempted FROM zernio_events WHERE event_id=? AND state='processing'").get(row.event_id);
        const attempts = Number(current?.attempts ?? 0) + 1;
        const sent = Number(current?.send_attempted ?? 0) === 1;
        const exhausted = attempts >= 5;
        const state = sent || exhausted ? "failed" : "pending";
        db.prepare(`UPDATE zernio_events SET state=?,attempts=?,due_at=?,payload=CASE WHEN ? THEN NULL ELSE payload END
          WHERE event_id=? AND state='processing'`).run(state, attempts,
          Date.now() + Math.min(300_000, 5000 * 2 ** attempts), sent || exhausted ? 1 : 0, row.event_id);
        console.error("Zernio webhook processing failed", row.event_type, state);
      }
    }
  } finally { working = false; }
}
