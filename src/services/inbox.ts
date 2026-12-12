import { db, transaction } from "../models/store.ts";
import { handleIncomingDm } from "./conversation.ts";
import { blockedByDeletion, deleteFromDm, numericId, registeredPage, unsend, wasUnsent } from "./privacy.ts";
import { withinWindow } from "./policy.ts";

const insert = db.prepare(`INSERT OR IGNORE INTO dm_inbox(account,mid,sender,text,received,scoped)
  SELECT ?,?,?,?,?,1 WHERE NOT EXISTS (SELECT 1 FROM dm_inbox WHERE scoped=0 AND account IN (?,?) AND mid=?)`);
const deletionCommand = /^\s*delete my data[.!]*\s*$/i;

export function enqueue(payload: any) {
  if (payload?.object !== "instagram" || !Array.isArray(payload.entry)) return;
  for (const entry of payload.entry) {
    if (!numericId(entry?.id) || !Array.isArray(entry.messaging)) continue;
    const page = registeredPage(entry.id);
    if (!page) {
      console.warn("Ignoring unregistered or ambiguous Instagram account");
      continue;
    }
    const account = page.instagramAccountId as string;
    for (const event of entry.messaging) {
      const message = event?.message;
      const sender = event?.sender?.id;
      const recipient = event?.recipient?.id;
      const mid = message?.mid;
      if (!numericId(sender) || !numericId(recipient) || typeof mid !== "string" || !mid || mid.length > 1024) continue;
      const fromAccount = sender === account || sender === page.pageId;
      const toAccount = recipient === account || recipient === page.pageId;
      if (fromAccount === toAccount) continue;
      const now = Date.now();
      if (message.is_deleted === true) {
        unsend(account, entry.id, mid, now);
      } else if (!fromAccount && !message.is_echo && typeof message.text === "string" &&
                 message.text.trim() && withinWindow(event.timestamp, now)) {
        if (deletionCommand.test(message.text)) {
          deleteFromDm(account, sender, event.timestamp, mid, now);
        } else {
          transaction(() => {
            if (!wasUnsent(account, mid) && !blockedByDeletion(account, sender, event.timestamp)) {
              insert.run(account, mid, sender, message.text, event.timestamp, account, page.pageId, mid);
            }
          });
        }
      }
    }
  }
}

const next = db.prepare(`SELECT rowid,* FROM dm_inbox AS job WHERE state='pending' AND scoped=1 AND due<=?
  AND NOT EXISTS(SELECT 1 FROM dm_inbox AS prior WHERE prior.account=job.account
    AND prior.sender=job.sender AND prior.state='pending' AND prior.rowid<job.rowid)
  ORDER BY rowid LIMIT 1`);
const isProcessing = db.prepare("SELECT 1 FROM dm_inbox WHERE account=? AND mid=? AND state='processing'");
const setState = db.prepare("UPDATE dm_inbox SET state=?,text='' WHERE account=? AND mid=? AND state='processing'");
let working = false;
export async function drain() {
  if (working) return;
  working = true;
  try {
    for (;;) {
      const job = transaction(() => {
        const row = next.get(Date.now());
        if (row) db.prepare("UPDATE dm_inbox SET state='processing' WHERE rowid=?").run(row.rowid);
        return row;
      });
      if (!job) break;
      const account = String(job.account), sender = String(job.sender), mid = String(job.mid);
      if (!withinWindow(job.received)) {
        setState.run("expired", account, mid);
        continue;
      }
      let attemptedSend = false;
      try {
        const page = registeredPage(account);
        if (!page?.projectId || page.instagramAccountId !== account) throw new Error("Account has no project");
        const result = await handleIncomingDm(account, page.projectId, sender, String(job.text), {
          pageId: page.pageId, pageAccessToken: page.pageAccessToken, mid, receivedAt: job.received,
          isCurrent: () => !!isProcessing.get(account, mid),
          onAttempt: () => { attemptedSend = true; },
        });
        setState.run(result, account, mid);
      } catch {
        const attempts = Number(job.attempts) + 1;
        if (attemptedSend || attempts >= 5) setState.run("failed", account, mid);
        else db.prepare(`UPDATE dm_inbox SET state='pending',attempts=?,due=?
          WHERE account=? AND mid=? AND state='processing'`)
          .run(attempts, Date.now() + 5000 * 2 ** attempts, account, mid);
        console.error("Inbox processing attempt failed", attempts);
      }
    }
  } finally {
    working = false;
  }
}
