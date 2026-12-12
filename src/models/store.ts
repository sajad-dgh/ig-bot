import { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { defaultBusiness, defaultPersonality, type Project, type Conversation, type CheckoutSession, type CartItem } from "./types.ts";

const dbPath = join(process.cwd(), "ig-bot.db");
const configuredPath = process.env.DB_PATH || dbPath;
const inMemory = configuredPath === ":memory:";

function pathExists(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export const existingDatabase = !inMemory && [configuredPath, `${configuredPath}-wal`, `${configuredPath}-shm`]
  .some(pathExists);

if (existingDatabase && process.env.ALLOW_EXISTING_DB_MIGRATIONS !== "1") {
  throw new Error("Refusing to open an existing database without ALLOW_EXISTING_DB_MIGRATIONS=1");
}

export const retentionEnabled = !existingDatabase || process.env.ALLOW_EXISTING_DB_CLEANUP === "1";
export const db = new DatabaseSync(configuredPath);

db.exec("PRAGMA busy_timeout = 5000");
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");
db.exec("PRAGMA secure_delete = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    character TEXT NOT NULL,
    catalog TEXT NOT NULL,
    personality TEXT NOT NULL DEFAULT '{}',
    business TEXT NOT NULL DEFAULT '{}'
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

  CREATE TABLE IF NOT EXISTS deletion_requests (
    code TEXT PRIMARY KEY,
    subject TEXT,
    status TEXT NOT NULL DEFAULT 'received',
    requested_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

export function transaction<T>(work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

transaction(() => {
  const projectColumns = db.prepare("PRAGMA table_info(projects)").all();
  if (!projectColumns.some(({ name }) => name === "personality")) {
    db.exec("ALTER TABLE projects ADD COLUMN personality TEXT NOT NULL DEFAULT '{}'");
  }
  if (!projectColumns.some(({ name }) => name === "business")) {
    db.exec("ALTER TABLE projects ADD COLUMN business TEXT NOT NULL DEFAULT '{}'");
  }

  const columns = db.prepare("PRAGMA table_info(conversations)").all();
  if (!columns.some(({ name }) => name === "account")) {
    // Project-only rows have no verified receiving account. Do not attach them to a new chat.
    db.exec(`ALTER TABLE conversations ADD COLUMN account TEXT;
      ALTER TABLE conversations ADD COLUMN updated INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE conversations ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;`);
    db.prepare("UPDATE conversations SET updated=?").run(Date.now());
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS conversation_scope ON conversations(account,sender_id);
    CREATE INDEX IF NOT EXISTS checkout_conversation ON checkouts(conversation_id);`);
  if (!db.prepare("PRAGMA table_info(checkouts)").all().some(({ name }) => name === "created")) {
    db.exec("ALTER TABLE checkouts ADD COLUMN created INTEGER NOT NULL DEFAULT 0");
    db.prepare("UPDATE checkouts SET created=?").run(Date.now());
  }
});

const upsertProject = db.prepare(
  `INSERT INTO projects (id, name, character, catalog, personality, business)
   VALUES (@id, @name, @character, @catalog, @personality, @business)
   ON CONFLICT(id) DO UPDATE SET name=excluded.name, character=excluded.character, catalog=excluded.catalog,
     personality=excluded.personality, business=excluded.business`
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
  `INSERT INTO conversations (id, account, project_id, sender_id, state, cart, history, updated)
   VALUES (@id, @account, @projectId, @senderId, @state, @cart, @history, @updated)
   ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id, state=excluded.state,
     cart=excluded.cart, history=excluded.history, updated=excluded.updated, revision=revision+1`
);
const getConversationStmt = db.prepare(`SELECT * FROM conversations WHERE id = @id`);

const upsertCheckout = db.prepare(
  `INSERT INTO checkouts (id, conversation_id, step, total, payment_url, created)
   VALUES (@id, @conversationId, @step, @total, @paymentUrl, @created)
   ON CONFLICT(id) DO UPDATE SET step=excluded.step,total=excluded.total,payment_url=excluded.payment_url`
);
const getCheckoutStmt = db.prepare(`SELECT * FROM checkouts WHERE id = @id`);

function rowToProject(row: any): Project {
  const storedBusiness = JSON.parse(row.business || "{}");
  const business = {
    ...defaultBusiness,
    ...storedBusiness,
    products: (storedBusiness.products ?? defaultBusiness.products).map((product: any) => ({
      ...product,
      price: typeof product.price === "string"
        ? product.price
        : typeof product.price === "number" && Number.isFinite(product.price) ? String(product.price) : "",
    })),
  };
  return {
    id: row.id,
    name: row.name,
    character: row.character,
    catalog: JSON.parse(row.catalog),
    personality: { ...defaultPersonality, ...JSON.parse(row.personality || "{}") },
    business,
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
    account: row.account,
    projectId: row.project_id,
    senderId: row.sender_id,
    state: row.state,
    cart: JSON.parse(row.cart),
    history: JSON.parse(row.history),
    revision: row.revision,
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
      personality: JSON.stringify(project.personality),
      business: JSON.stringify(project.business),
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
      account: c.account,
      projectId: c.projectId,
      senderId: c.senderId,
      state: c.state,
      cart: JSON.stringify(c.cart),
      history: JSON.stringify(c.history),
      updated: Date.now(),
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
      created: Date.now(),
    });
    return c;
  },
};

process.on("exit", () => db.close());
