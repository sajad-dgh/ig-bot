import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { db, store, transaction } from "../models/store.ts";
import { historyDays, inboxHours, requestDays, windowMs } from "./policy.ts";

transaction(() => {
  db.exec(`CREATE TABLE IF NOT EXISTS dm_inbox (
    account TEXT NOT NULL, mid TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL DEFAULT 0, received INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account, mid))`);
  const inboxColumns = db.prepare("PRAGMA table_info(dm_inbox)").all();
  if (!inboxColumns.some(({ name }) => name === "received")) {
    db.exec("ALTER TABLE dm_inbox ADD COLUMN received INTEGER NOT NULL DEFAULT 0");
  }
  if (!inboxColumns.some(({ name }) => name === "scoped")) {
    db.exec(`ALTER TABLE dm_inbox ADD COLUMN scoped INTEGER NOT NULL DEFAULT 0;
      UPDATE dm_inbox SET state='expired',text='';`);
  }
  // On restart a claimed job might already have reached Meta. Do not send it twice.
  db.exec(`UPDATE dm_inbox SET state='abandoned',text='' WHERE state='processing';
    CREATE INDEX IF NOT EXISTS dm_inbox_sender ON dm_inbox(account,sender,state);
    CREATE TABLE IF NOT EXISTS privacy_fences (
      fingerprint TEXT PRIMARY KEY, cutoff INTEGER NOT NULL
    );`);
  const requestColumns = db.prepare("PRAGMA table_info(deletion_requests)").all();
  if (!requestColumns.some(({ name }) => name === "fingerprint")) {
    db.exec(`ALTER TABLE deletion_requests ADD COLUMN fingerprint TEXT;
      CREATE UNIQUE INDEX deletion_request_replay ON deletion_requests(fingerprint);
      UPDATE deletion_requests SET status='pending_review',subject=NULL
        WHERE subject IS NULL OR subject='unknown';
      UPDATE deletion_requests SET status='pending_review';`);
  }
});

export function numericId(value: unknown): value is string {
  return typeof value === "string" && /^\d{1,32}$/.test(value);
}

export function conversationId(account: string, sender: string) {
  return `ig/${account}/${sender}`;
}

export function registeredPage(entry: string) {
  const matches = store.getPages().filter((page) => numericId(page.instagramAccountId) &&
    (page.instagramAccountId === entry || page.pageId === entry));
  if (new Set(matches.map((page) => page.instagramAccountId)).size !== 1) return undefined;
  return matches.find((page) => page.pageId === entry) ?? matches[0];
}

function fingerprint(...parts: string[]) {
  const secret = process.env.DATA_FINGERPRINT_SECRET || process.env.META_APP_SECRET;
  if (!secret) throw new Error("Missing privacy fingerprint secret");
  return createHmac("sha256", secret).update(JSON.stringify(parts)).digest("hex");
}

const fence = db.prepare("SELECT cutoff FROM privacy_fences WHERE fingerprint=?");
const putFence = db.prepare(`INSERT INTO privacy_fences VALUES (?,?) ON CONFLICT(fingerprint)
  DO UPDATE SET cutoff=max(cutoff,excluded.cutoff)`);

export function wasUnsent(account: string, mid: string) {
  return !!fence.get(fingerprint("unsend", account, mid));
}

export function blockedByDeletion(account: string, sender: string, timestamp: number) {
  return timestamp <= Number(fence.get(fingerprint("delete", account, sender))?.cutoff ?? 0);
}

const removeCheckout = db.prepare("DELETE FROM checkouts WHERE conversation_id=?");
const removeConversation = db.prepare("DELETE FROM conversations WHERE id=?");

export function clearCheckouts(conversation: string) {
  removeCheckout.run(conversation);
}

function purgeScope(account: string, sender: string, now: number) {
  putFence.run(fingerprint("delete", account, sender), now);
  const inbox = db.prepare("DELETE FROM dm_inbox WHERE account=? AND sender=? AND scoped=?");
  inbox.run(account, sender, 1);
  inbox.run(account, sender, 0);
  for (const page of store.getPages()) {
    if (page.instagramAccountId === account && registeredPage(page.pageId)?.instagramAccountId === account) {
      inbox.run(page.pageId, sender, 0);
    }
  }
  const id = conversationId(account, sender);
  const zernioAccount = account.replace(/^zernio:/, "");
  const zernioThreads = db.prepare("SELECT conversation_id FROM zernio_conversations WHERE account_id=? AND sender_id=?")
    .all(zernioAccount, sender).map((row: any) => String(row.conversation_id));
  removeCheckout.run(id);
  removeConversation.run(id);
  // Zernio inbox rows use the same scoped conversation key but are held in
  // provider-specific metadata tables; erase them with the rest of the chat.
  db.prepare("DELETE FROM zernio_conversations WHERE account_id=? AND sender_id=?").run(zernioAccount, sender);
  const deleteZernioMessages = db.prepare("DELETE FROM zernio_messages WHERE account_id=? AND conversation_id=?");
  for (const conversation of zernioThreads) deleteZernioMessages.run(zernioAccount, conversation);
}

export function deleteFromDm(account: string, sender: string, received: number, mid: string, now: number) {
  transaction(() => {
    const command = fingerprint("delete-command", account, mid);
    if (fence.get(command) || wasUnsent(account, mid) || blockedByDeletion(account, sender, received)) return;
    putFence.run(command, now);
    purgeScope(account, sender, now);
  });
}

export function unsend(account: string, entry: string, mid: string, now: number) {
  transaction(() => {
    putFence.run(fingerprint("unsend", account, mid), now);
    db.prepare(`DELETE FROM dm_inbox WHERE mid=? AND ((account=? AND scoped=1)
      OR (account IN (?,?) AND scoped=0))`).run(mid, account, account, entry);
    const rows = db.prepare(`SELECT id,history FROM conversations AS c WHERE account=? AND EXISTS (
      SELECT 1 FROM json_each(c.history) WHERE json_extract(value,'$.mid')=?)`).all(account, mid);
    for (const row of rows) {
      const id = String(row.id);
      const history = JSON.parse(String(row.history)).filter((turn: any) => turn.mid !== mid);
      db.prepare(`UPDATE conversations SET history=?, cart='[]', revision=revision+1,
        state=CASE WHEN state IN ('human_requested','opted_out') THEN state ELSE 'idle' END WHERE id=?`)
        .run(JSON.stringify(history), id);
      removeCheckout.run(id);
    }
  });
}

export function verifySignedRequest(signed: string, secret: string) {
  const [signature, encoded, extra] = signed.split(".");
  if (!secret || extra !== undefined || !/^[\w-]{43}$/.test(signature) || !/^[\w-]+$/.test(encoded ?? "")) return null;
  const provided = Buffer.from(signature, "base64url");
  const expected = createHmac("sha256", secret).update(encoded).digest();
  if (provided.toString("base64url") !== signature || !timingSafeEqual(expected, provided)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return payload?.algorithm === "HMAC-SHA256" && numericId(payload.user_id) ? payload.user_id : null;
  } catch {
    return null;
  }
}

export function recordMetaRequest(subject: string, signed: string) {
  return transaction(() => {
    const key = fingerprint("callback", signed);
    const prior = db.prepare("SELECT code FROM deletion_requests WHERE fingerprint=?").get(key);
    if (prior) return String(prior.code);
    const code = randomUUID().replaceAll("-", "");
    db.prepare(`INSERT INTO deletion_requests(code,subject,status,fingerprint) VALUES (?,?,'pending_review',?)`)
      .run(code, subject, key);
    return code;
  });
}

export function deletionStatus(code: string) {
  return db.prepare("SELECT status,requested_at FROM deletion_requests WHERE code=?").get(code);
}

export function pendingDeletions() {
  return db.prepare(`SELECT code,subject,requested_at FROM deletion_requests WHERE status='pending_review' ORDER BY requested_at`).all();
}

export function resolveDeletion(code: string, body: any) {
  if (body?.verified !== true) return 400;
  const { account, sender, legacyConversationId, noMatchingRecords } = body;
  const noMatch = noMatchingRecords === true;
  if (noMatch ? account !== undefined || sender !== undefined || legacyConversationId !== undefined :
      !numericId(account) || !numericId(sender) ||
      (legacyConversationId !== undefined && (typeof legacyConversationId !== "string" || !legacyConversationId))) return 400;
  return transaction(() => {
    const request = deletionStatus(code);
    if (!request) return 404;
    if (request.status !== "pending_review") return 409;
    if (!noMatch) {
      const knownScope = db.prepare(`SELECT 1 FROM conversations WHERE account=? AND sender_id=?
        UNION ALL SELECT 1 FROM dm_inbox WHERE account=? AND sender=? AND scoped=1 LIMIT 1`).get(account, sender, account, sender) ||
        fence.get(fingerprint("delete", account, sender));
      if (legacyConversationId !== undefined) {
        const legacy = db.prepare("SELECT id FROM conversations WHERE id=? AND account IS NULL AND sender_id=?")
          .get(legacyConversationId, sender);
        if (!legacy || (!knownScope && registeredPage(account)?.instagramAccountId !== account)) return 400;
        removeCheckout.run(legacyConversationId);
        removeConversation.run(legacyConversationId);
      } else if (!knownScope) {
        return 400;
      }
      purgeScope(account, sender, Date.now());
    }
    db.prepare("UPDATE deletion_requests SET subject=NULL,status=? WHERE code=?")
      .run(noMatch ? "no_matching_records" : "completed", code);
    return 200;
  });
}

export function cleanup(now = Date.now()) {
  const cutoff = now - historyDays * windowMs;
  transaction(() => {
    db.prepare("DELETE FROM privacy_fences WHERE cutoff<=?").run(now - windowMs);
    db.prepare("DELETE FROM deletion_requests WHERE requested_at<=datetime(?/1000,'unixepoch')")
      .run(now - requestDays * windowMs);
    db.prepare("UPDATE dm_inbox SET state='expired',text='' WHERE state='pending' AND received<=?").run(now - windowMs);
    db.prepare("DELETE FROM dm_inbox WHERE received<=? AND state!='processing'").run(now - inboxHours * 3600000);
    db.prepare(`UPDATE zernio_events SET state='expired',payload=NULL WHERE state='pending' AND received_at<=?`)
      .run(now - windowMs);
    db.prepare("DELETE FROM zernio_events WHERE received_at<=?").run(now - requestDays * windowMs);
    db.prepare("DELETE FROM zernio_messages WHERE created_at<=?").run(now - inboxHours * 3600000);
    db.prepare("DELETE FROM zernio_conversations WHERE received_at<=?").run(now - windowMs);
    db.prepare("DELETE FROM checkouts WHERE created<=?").run(cutoff);
    const byAge = db.prepare(`SELECT id,state,updated,history,cart FROM conversations AS c WHERE updated<=? OR
      (account IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(c.history) WHERE json_extract(value,'$.at')<=?))`);
    for (const row of byAge.all(cutoff, cutoff)) {
      const id = String(row.id);
      removeCheckout.run(id);
      const held = row.state === "opted_out" || row.state === "human_requested";
      if (Number(row.updated) <= cutoff && !held) {
        removeConversation.run(id);
      } else {
        const history = Number(row.updated) <= cutoff ? [] :
          JSON.parse(String(row.history)).filter((turn: any) => turn.at > cutoff);
        if (row.history === "[]" && row.cart === "[]") continue;
        db.prepare(`UPDATE conversations SET history=?,cart='[]',revision=revision+1,
          state=CASE WHEN state IN ('human_requested','opted_out') THEN state ELSE 'idle' END WHERE id=?`)
          .run(JSON.stringify(history), id);
      }
    }
  });
}
