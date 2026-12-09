import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Project, Conversation, CheckoutSession, CartItem } from "./types.ts";

const dbPath = join(process.cwd(), "ig-bot.db");
export const db = new DatabaseSync(process.env.DB_PATH || dbPath);

db.exec("PRAGMA busy_timeout = 5000");
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    character TEXT NOT NULL,
    catalog TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pages (
    id TEXT PRIMARY KEY,
    page_id TEXT UNIQUE NOT NULL,
    page_access_token TEXT NOT NULL,
    instagram_account_id TEXT,
    project_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'idle',
    cart TEXT NOT NULL DEFAULT '[]',
    history TEXT NOT NULL DEFAULT '[]',
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );

  CREATE TABLE IF NOT EXISTS checkouts (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    step TEXT NOT NULL DEFAULT 'review',
    total REAL NOT NULL DEFAULT 0,
    payment_url TEXT,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id)
  );
`);

const upsertProject = db.prepare(
  `INSERT OR REPLACE INTO projects (id, name, character, catalog) VALUES (@id, @name, @character, @catalog)`
);
const getProjectStmt = db.prepare(`SELECT * FROM projects WHERE id = @id`);
const getAllProjectsStmt = db.prepare(`SELECT * FROM projects`);

const upsertPage = db.prepare(
  `INSERT OR REPLACE INTO pages (id, page_id, page_access_token, instagram_account_id, project_id, updated_at) VALUES (@id, @pageId, @pageAccessToken, @instagramAccountId, @projectId, datetime('now'))`
);
const getPageByPageIdStmt = db.prepare(`SELECT * FROM pages WHERE page_id = @pageId`);
const getPageStmt = db.prepare(`SELECT * FROM pages WHERE id = @id`);
const getAllPagesStmt = db.prepare(`SELECT * FROM pages`);
const deletePageStmt = db.prepare(`DELETE FROM pages WHERE page_id = @pageId`);

const upsertConversation = db.prepare(
  `INSERT OR REPLACE INTO conversations (id, project_id, sender_id, state, cart, history) VALUES (@id, @projectId, @senderId, @state, @cart, @history)`
);
const getConversationStmt = db.prepare(`SELECT * FROM conversations WHERE id = @id`);

const upsertCheckout = db.prepare(
  `INSERT OR REPLACE INTO checkouts (id, conversation_id, step, total, payment_url) VALUES (@id, @conversationId, @step, @total, @paymentUrl)`
);
const getCheckoutStmt = db.prepare(`SELECT * FROM checkouts WHERE id = @id`);

function rowToProject(row: any): Project {
  return {
    id: row.id,
    name: row.name,
    character: row.character,
    catalog: JSON.parse(row.catalog),
  };
}

function rowToPage(row: any) {
  return {
    id: row.id,
    pageId: row.page_id,
    pageAccessToken: row.page_access_token,
    instagramAccountId: row.instagram_account_id,
    projectId: row.project_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToConversation(row: any): Conversation {
  return {
    id: row.id,
    projectId: row.project_id,
    senderId: row.sender_id,
    state: row.state,
    cart: JSON.parse(row.cart),
    history: JSON.parse(row.history),
  };
}

function rowToCheckout(row: any): CheckoutSession {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    step: row.step,
    total: row.total,
    paymentUrl: row.payment_url ?? undefined,
  };
}

export const store = {
  getProject(id: string): Project | undefined {
    const row = getProjectStmt.get({ id });
    return row ? rowToProject(row) : undefined;
  },

  setProject(project: Project): Project {
    upsertProject.run({
      id: project.id,
      name: project.name,
      character: project.character,
      catalog: JSON.stringify(project.catalog),
    });
    return project;
  },

  getAllProjects(): Project[] {
    return getAllProjectsStmt.all().map(rowToProject);
  },

  getPage(pageId: string): any | undefined {
    const row = getPageByPageIdStmt.get({ pageId });
    return row ? rowToPage(row) : undefined;
  },

  getPageById(id: string): any | undefined {
    const row = getPageStmt.get({ id });
    return row ? rowToPage(row) : undefined;
  },

  setPage(page: {
    id?: string;
    pageId: string;
    pageAccessToken: string;
    instagramAccountId?: string;
    projectId?: string;
  }): any {
    upsertPage.run({
      id: page.id ?? randomUUID(),
      pageId: page.pageId,
      pageAccessToken: page.pageAccessToken,
      instagramAccountId: page.instagramAccountId ?? null,
      projectId: page.projectId ?? null,
    });
    return this.getPage(page.pageId);
  },

  getPages(): any[] {
    return getAllPagesStmt.all().map(rowToPage);
  },

  deletePage(pageId: string): boolean {
    const info = deletePageStmt.run({ pageId });
    return (info.changes ?? 0) > 0;
  },

  getConversation(id: string): Conversation | undefined {
    const row = getConversationStmt.get({ id });
    return row ? rowToConversation(row) : undefined;
  },

  setConversation(c: Conversation): Conversation {
    upsertConversation.run({
      id: c.id,
      projectId: c.projectId,
      senderId: c.senderId,
      state: c.state,
      cart: JSON.stringify(c.cart),
      history: JSON.stringify(c.history),
    });
    return c;
  },

  getCheckout(id: string): CheckoutSession | undefined {
    const row = getCheckoutStmt.get({ id });
    return row ? rowToCheckout(row) : undefined;
  },

  setCheckout(c: CheckoutSession): CheckoutSession {
    upsertCheckout.run({
      id: c.id,
      conversationId: c.conversationId,
      step: c.step,
      total: c.total,
      paymentUrl: c.paymentUrl ?? null,
    });
    return c;
  },
};

process.on("exit", () => db.close());
