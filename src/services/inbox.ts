import { db, store } from "../models/store.ts";
import { handleIncomingDm } from "./conversation.ts";

db.exec(`CREATE TABLE IF NOT EXISTS dm_inbox (
  account TEXT NOT NULL, mid TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  due INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account, mid))`);
const pageLookup = db.prepare("SELECT page_id FROM pages WHERE instagram_account_id = ?");
const insert = db.prepare("INSERT OR IGNORE INTO dm_inbox(account,mid,sender,text) VALUES(?,?,?,?)");

export function enqueue(payload: any) {
  if (payload?.object !== "instagram") return;
  for (const entry of payload.entry ?? []) {
    if (typeof entry?.id !== "string") continue;
    if (!pageLookup.get(entry.id)) {
      console.warn("Ignoring unregistered Instagram account", entry.id);
      continue;
    }
    for (const event of entry.messaging ?? []) {
      const message = event?.message;
      const sender = event?.sender?.id;
      if (!message || message.is_echo || message.is_deleted || sender === entry.id ||
          event.recipient?.id !== entry.id || typeof sender !== "string" ||
          typeof message.mid !== "string" || !message.mid ||
          typeof message.text !== "string" || !message.text.trim()) continue;
      insert.run(entry.id, message.mid, sender, message.text);
    }
  }
}

const next = db.prepare(`SELECT rowid,* FROM dm_inbox AS job WHERE state='pending' AND due<=?
  AND NOT EXISTS(SELECT 1 FROM dm_inbox AS prior WHERE prior.account=job.account
    AND prior.sender=job.sender AND prior.state='pending' AND prior.rowid<job.rowid)
  ORDER BY rowid LIMIT 1`);
let working = false;
export async function drain() {
  if (working) return;
  working = true;
  try {
    for (;;) {
      const job = next.get(Date.now());
      if (!job) break;
      try {
        const row = pageLookup.get(job.account);
        const page = row && store.getPage(String(row.page_id));
        if (!page?.projectId) throw new Error("Account has no project");
        await handleIncomingDm(page.projectId, String(job.sender), String(job.text), page);
        db.prepare("UPDATE dm_inbox SET state='sent',text='' WHERE rowid=?").run(job.rowid);
      } catch (error) {
        const attempts = Number(job.attempts) + 1;
        db.prepare("UPDATE dm_inbox SET state=?, attempts=?, due=? WHERE rowid=?")
          .run(attempts >= 5 ? "failed" : "pending", attempts, Date.now() + 5000 * 2 ** attempts, job.rowid);
        console.error("DM attempt", attempts, "for inbox row", job.rowid, error instanceof Error ? error.message : "failed");
      }
    }
  } finally {
    working = false;
  }
}
