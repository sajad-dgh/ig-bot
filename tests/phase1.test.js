import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { after, beforeEach, mock, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "ig-bot-phase1-"));
delete process.env.ALLOW_EXISTING_DB_CLEANUP;
Object.assign(process.env, {
  DB_PATH: join(directory, "fixture.db"), SKIP_LISTEN: "1", ALLOW_EXISTING_DB_MIGRATIONS: "1", VERIFY_TOKEN: "fake-verify",
  META_APP_SECRET: "fake-signing-secret", ADMIN_TOKEN: "fake-admin", OPENAI_API_KEY: "fake-openai",
  DATA_FINGERPRINT_SECRET: "fake-fingerprint", PUBLIC_BASE_URL: "https://support.example.test",
  CONTACT_EMAIL: "support@example.test", DM_RETENTION_DAYS: "1", INBOX_RETENTION_HOURS: "36",
  DELETION_REQUEST_RETENTION_DAYS: "2", CLEANUP_INTERVAL_MINUTES: "5", META_GRAPH_VERSION: "v25.0",
});

// Exercise schema migration without opening an existing workspace database.
const fixture = new DatabaseSync(process.env.DB_PATH);
fixture.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, character TEXT, catalog TEXT);
  INSERT INTO projects VALUES ('old','Old','Old','[]');
  CREATE TABLE conversations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), sender_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'idle', cart TEXT NOT NULL DEFAULT '[]', history TEXT NOT NULL DEFAULT '[]');
  INSERT INTO conversations(id,project_id,sender_id,history) VALUES ('old:300','old','300','[{"role":"user","text":"legacy"}]');
  CREATE TABLE checkouts (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
    step TEXT NOT NULL, total REAL NOT NULL, payment_url TEXT);
  INSERT INTO checkouts VALUES('legacy-checkout','old:300','review',10,NULL);
  CREATE TABLE deletion_requests (code TEXT PRIMARY KEY, subject TEXT, status TEXT, requested_at TEXT DEFAULT (datetime('now')));
  INSERT INTO deletion_requests(code,subject,status) VALUES('1234567890123456','300','no_matching_records');
  CREATE TABLE dm_inbox (account TEXT NOT NULL, mid TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(account,mid));
  INSERT INTO dm_inbox(account,mid,sender,text) VALUES ('10','old-mid','300','legacy inbox');`);
fixture.close();

const { handleRequest } = await import("../src/index.ts");
const { db, store } = await import("../src/models/store.ts");
const { defaultBusiness, defaultPersonality } = await import("../src/models/types.ts");
const { cleanup, conversationId } = await import("../src/services/privacy.ts");
const { windowMs } = await import("../src/services/policy.ts");
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));

const realNow = Date.now.bind(Date);
let now = realNow();
mock.method(Date, "now", () => now);
const requests = [], sends = [], unexpected = [];
let ai, meta;
mock.method(globalThis, "fetch", async (url, options) => {
  const target = new URL(url);
  if (target.href === "https://api.openai.com/v1/chat/completions") {
    requests.push(JSON.parse(options.body));
    await ai?.();
    return Response.json({ choices: [{ message: { content: "Stub reply" } }] });
  }
  if (target.origin === "https://graph.facebook.com" && /\/v25\.0\/\d+\/messages$/.test(target.pathname)) {
    assert.equal(options.method, "POST");
    const messageId = `out-${sends.length + 1}`;
    sends.push({ target: target.pathname, messageId, ...JSON.parse(options.body) });
    if (meta) return meta(messageId);
    return Response.json({ message_id: messageId });
  }
  unexpected.push(target.origin);
  throw new Error("Unexpected provider; network disabled");
});
after(() => {
  assert.deepEqual(unexpected, []);
  mock.restoreAll();
});

beforeEach(() => {
  now = realNow();
  ai = meta = undefined;
  sends.length = requests.length = 0;
  db.exec(`DELETE FROM dm_inbox WHERE scoped=1; DELETE FROM privacy_fences;
    DELETE FROM deletion_requests WHERE fingerprint IS NOT NULL;
    DELETE FROM checkouts WHERE conversation_id LIKE 'ig/%'; DELETE FROM conversations WHERE account IS NOT NULL;
    DELETE FROM pages;`);
  store.setPage({ pageId: "10", instagramAccountId: "100", projectId: "p1", pageAccessToken: "EAA-fake" });
  store.setPage({ pageId: "20", instagramAccountId: "200", projectId: "p1", pageAccessToken: "EAA-fake" });
  store.setProject({ ...store.getProject("p1"), personality: defaultPersonality, business: defaultBusiness });
});

const admin = { authorization: "Bearer fake-admin" };
const sign = (body, secret = process.env.META_APP_SECRET) => createHmac("sha256", secret).update(body);
const payload = (entry, ...messaging) => ({ object: "instagram", entry: [{ id: entry, messaging }] });
const event = (mid, text, account = "100", sender = "300") => ({
  sender: { id: sender }, recipient: { id: account }, timestamp: now, message: { mid, text },
});
const unsend = (mid, account = "100", sender = "300", outbound = false) => ({
  ...event(mid, undefined, outbound ? sender : account, outbound ? account : sender), message: { mid, is_deleted: true },
});
const signedRequest = (data) => {
  const encoded = Buffer.from(JSON.stringify(data)).toString("base64url");
  return sign(encoded).digest("base64url") + "." + encoded;
};

async function request(method, url, body = "", headers = {}) {
  const bytes = Buffer.from(body);
  const req = Object.assign(Readable.from([bytes.subarray(0, 1), bytes.subarray(1)]), { method, url, headers });
  const res = { writeHead(code) { this.status = code; }, end(body = "") { this.body = body; } };
  await handleRequest(req, res);
  return res;
}

async function webhook(body, { signature, wait = true } = {}) {
  const raw = JSON.stringify(body);
  const response = await request("POST", "/webhook/instagram", raw, signature === null ? {} : {
    "x-hub-signature-256": signature ?? `sha256=${sign(raw).digest("hex")}`,
  });
  if (wait) {
    for (let i = 0; i < 100; i++) {
      await setImmediate();
      if (!db.prepare("SELECT 1 FROM dm_inbox WHERE state='processing' OR (state='pending' AND due<=?)").get(now)) return response;
    }
    assert.fail("Inbox did not settle");
  }
  return response;
}

const conversation = (account = "100", sender = "300") => store.getConversation(conversationId(account, sender));
const callback = (signed) => request("POST", "/data-deletion", new URLSearchParams({ signed_request: signed }).toString(), {
  "x-forwarded-host": "untrusted.example.test", "x-forwarded-proto": "http",
});

test("legacy ambiguous data is not attached, and stale inbox text is redacted", async () => {
  assert.equal(db.prepare("SELECT account FROM conversations WHERE id='old:300'").get().account, null);
  assert.equal(db.prepare("SELECT text FROM dm_inbox WHERE mid='old-mid'").get().text, "");
  assert.equal(db.prepare("SELECT status FROM deletion_requests WHERE code='1234567890123456'").get().status, "pending_review");
  await webhook(payload("100", event("fresh-migration", "fresh chat")));
  assert.equal(requests[0].messages.length, 2);
  assert.equal(conversation().history.length, 2);
});

test("raw HMAC, strict timestamp admission and dedupe across Facebook Page aliases", async () => {
  const accepted = event("once", "hello \u00e9");
  assert.equal((await webhook(payload("100", accepted), { signature: null })).status, 403);
  assert.equal((await webhook(payload("100", accepted), { signature: `sha256=${"0".repeat(64)}` })).status, 403);
  assert.equal(db.prepare("SELECT count(*) AS count FROM dm_inbox WHERE scoped=1").get().count, 0);
  const invalid = [undefined, null, String(now), now + 1, now - windowMs, now - windowMs - 1, 0, 1.5];
  await webhook(payload("100", ...invalid.map((timestamp, i) => ({ ...event(`invalid-${i}`, "ignored"), timestamp }))));
  assert.equal(requests.length, 0);
  assert.equal((await webhook(payload("100", accepted, accepted))).status, 200);
  await webhook(payload("10", accepted));
  await webhook(payload("10", event("wrong-account", "ignored", "200")));
  assert.equal(sends.length, 1);
  assert.equal(sends[0].target, "/v25.0/10/messages");
  assert.equal(sends[0].recipient.id, "300");
  assert.equal(conversation().history[0].text, "hello \u00e9");
});

test("direct Facebook Login account sends through its Instagram account node", async () => {
  store.setPage({ pageId: "500", instagramAccountId: "500", projectId: "p1", pageAccessToken: "EAA-fake" });
  await webhook(payload("500", event("direct-facebook", "hello", "500")));
  assert.equal(sends.length, 1);
  assert.equal(sends[0].target, "/v25.0/500/messages");
  assert.equal(sends[0].recipient.id, "300");
});

test("Send API rejects the exact 24-hour boundary reached during AI work", async () => {
  ai = () => { now++; };
  await webhook(payload("100", { ...event("almost-late", "slow"), timestamp: now - windowMs + 1 }));
  assert.equal(requests.length, 1);
  assert.equal(sends.length, 0);
  assert.equal(conversation(), undefined);
  assert.equal(db.prepare("SELECT state FROM dm_inbox WHERE mid='almost-late'").get().state, "expired");
});

test("a Send API failure is terminal and replay does not trigger another send", async () => {
  meta = () => { throw new Error("simulated timeout"); };
  const message = event("timeout", "hello");
  await webhook(payload("100", message));
  await webhook(payload("100", message));
  assert.equal(sends.length, 1);
  assert.equal(conversation(), undefined);
  assert.deepEqual({ ...db.prepare("SELECT state,text FROM dm_inbox WHERE mid='timeout'").get() }, { state: "failed", text: "" });
});

test("unsend is scoped, uses message IDs for both directions, and prevents out-of-order replay", async () => {
  await webhook(payload("100", unsend("unsent-first"), event("unsent-first", "do not process")));
  assert.equal(requests.length, 0);
  await webhook(payload("100", event("same-mid", "buy one")));
  await webhook(payload("200", event("same-mid", "unrelated chat", "200")));
  await webhook(payload("100", event("same-text", "buy one")));
  const firstReply = sends[0].messageId;
  await webhook(payload("10", unsend("same-mid"), unsend(firstReply, "100", "300", true)));
  await webhook(payload("100", event("same-mid", "buy one")));
  assert.deepEqual(conversation().history.map(({ mid }) => mid), ["same-text", sends[2].messageId]);
  assert.equal(conversation("200").history[0].mid, "same-mid");
  assert.equal(sends.length, 3);
});

test("unsend and verified deletion invalidate work in flight before send or re-save", async () => {
  ai = async () => { await webhook(payload("100", unsend("processing")), { wait: false }); };
  await webhook(payload("100", event("processing", "will be unsent")));
  assert.equal(sends.length, 0);
  assert.equal(conversation(), undefined);
  ai = undefined;
  meta = async (id) => {
    await webhook(payload("100", event("delete-during-send", "delete my data")), { wait: false });
    return Response.json({ message_id: id });
  };
  await webhook(payload("100", event("already-submitted", "to Meta")));
  assert.equal(sends.length, 1);
  assert.equal(conversation(), undefined);
  assert.equal(db.prepare("SELECT count(*) AS count FROM dm_inbox WHERE scoped=1").get().count, 0);
});

test("verified DM deletion purges only its inbox, chat and checkouts, including after opt-out", async () => {
  const first = event("old-content", "buy shirt");
  await webhook(payload("100", first, event("pay", "agree")));
  await webhook(payload("200", event("keep", "hello", "200")));
  const id = conversation().id;
  assert.equal(db.prepare("SELECT count(*) AS count FROM checkouts WHERE conversation_id=?").get(id).count, 1);
  const command = event("delete-now", "delete my data");
  await webhook(payload("10", command));
  assert.equal(conversation(), undefined);
  assert.equal(db.prepare("SELECT count(*) AS count FROM dm_inbox WHERE account IN ('100','10')").get().count, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM checkouts WHERE conversation_id=?").get(id).count, 0);
  assert.ok(conversation("200"));
  assert.equal(sends.length, 3);
  now++;
  await webhook(payload("100", event("fresh", "stop"), first, { ...command, timestamp: now }));
  assert.equal(conversation().state, "opted_out");
  now++;
  await webhook(payload("100", event("delete-opt-out", "delete my data")));
  assert.equal(conversation(), undefined);
});

test("Meta callback does not trust ID equality and has a protected verified resolution path", async () => {
  await webhook(payload("100", event("keep-until-verified", "buy shirt"), event("callback-pay", "agree")));
  await webhook(payload("200", event("keep-forever", "hello", "200")));
  for (const data of [{ algorithm: "NONE", user_id: "300" }, { algorithm: "HMAC-SHA256", id: "300" }]) {
    assert.equal((await callback(signedRequest(data))).status, 403);
  }
  const signed = signedRequest({ algorithm: "HMAC-SHA256", user_id: "300", issued_at: 100 });
  assert.equal((await callback(`!${signed}`)).status, 403);
  const accepted = await callback(signed);
  assert.equal(accepted.status, 200);
  const receipt = JSON.parse(accepted.body);
  assert.equal(receipt.url, `https://support.example.test/data-deletion/status/${receipt.confirmation_code}`);
  assert.deepEqual(JSON.parse((await callback(signed)).body), receipt);
  assert.ok(conversation());
  assert.ok(conversation("200"));
  const path = new URL(receipt.url).pathname;
  assert.match((await request("GET", path)).body, /Pending verification/);
  assert.doesNotMatch((await request("GET", path)).body, />300</);
  assert.equal((await request("GET", "/api/deletion-requests")).status, 403);
  const queue = JSON.parse((await request("GET", "/api/deletion-requests", "", admin)).body).pending;
  assert.equal(queue.find(({ code }) => code === receipt.confirmation_code).subject, "300");
  const resolve = `/api/deletion-requests/${receipt.confirmation_code}/resolve`;
  assert.equal((await request("POST", resolve, '{"account":"100","sender":"300"}', admin)).status, 400);
  assert.equal((await request("POST", resolve, '{"verified":true,"account":"999","sender":"300"}', admin)).status, 400);
  assert.equal((await request("POST", resolve, '{"verified":true,"account":"100","sender":"200","legacyConversationId":"old:300"}', admin)).status, 400);
  assert.equal((await request("POST", resolve, '{"verified":true,"account":"100","sender":"300","legacyConversationId":"old:300"}', admin)).status, 200);
  assert.equal(conversation(), undefined);
  assert.ok(conversation("200"));
  assert.equal(store.getCheckout("legacy-checkout"), undefined);
  assert.equal(db.prepare("SELECT subject FROM deletion_requests WHERE code=?").get(receipt.confirmation_code).subject, null);
  assert.match((await request("GET", path)).body, /Completed/);
  assert.equal((await request("GET", "/data-deletion/status/%ZZ")).status, 404);
});

test("only a verified administrator can close a receipt as no matching records", async () => {
  const signed = signedRequest({ algorithm: "HMAC-SHA256", user_id: "997" });
  const { confirmation_code: code, url } = JSON.parse((await callback(signed)).body);
  const resolve = `/api/deletion-requests/${code}/resolve`;
  const body = '{"verified":true,"noMatchingRecords":true}';
  assert.equal((await request("POST", resolve, body)).status, 403);
  assert.equal((await request("POST", resolve, body, admin)).status, 200);
  assert.equal((await request("POST", resolve, body, admin)).status, 409);
  assert.match((await request("GET", new URL(url).pathname)).body, /no matching records were found after verification/);
  assert.equal(JSON.parse((await callback(signed)).body).confirmation_code, code);
});

test("operator handoff remains visible, pauses AI, and can be closed without sending", async () => {
  await webhook(payload("100", event("handoff", "human"), event("followup", "do not send to AI")));
  assert.equal(requests.length, 0);
  assert.equal(sends.length, 1);
  assert.equal((await request("GET", "/api/handoffs")).status, 403);
  const response = JSON.parse((await request("GET", "/api/handoffs", "", admin)).body);
  assert.deepEqual(response.pending, [{ account: "100", sender: "300", updated: now, request: "human" }]);
  assert.equal((await request("POST", "/api/handoffs/100/300/resolve", "", admin)).status, 200);
  assert.equal(sends.length, 1);
  await webhook(payload("100", event("resume", "hello")));
  assert.equal(requests.length, 1);
});

test("configured cleanup expires content and receipts without undoing opt-out or handoff", async () => {
  await webhook(payload("100", event("retained-history", "buy shirt"), event("retained-pay", "agree"), event("stop", "stop", "100", "301")));
  await webhook(payload("200", event("staff", "human", "200")));
  const signed = signedRequest({ algorithm: "HMAC-SHA256", user_id: "901" });
  const receipt = JSON.parse((await callback(signed)).body);
  now += windowMs + 5;
  await webhook(payload("100", event("new-history", "hello")));
  cleanup(now);
  assert.deepEqual(conversation().history.map(({ mid }) => mid), ["new-history", sends.at(-1).messageId]);
  assert.equal(db.prepare("SELECT count(*) AS count FROM checkouts").get().count, 0);
  assert.deepEqual(conversation("200").history, []);
  assert.equal(conversation("200").state, "human_requested");
  assert.equal(conversation("100", "301").state, "opted_out");
  now += windowMs + 1000;
  cleanup(now);
  assert.equal(conversation(), undefined);
  assert.equal(db.prepare("SELECT count(*) AS count FROM dm_inbox WHERE scoped=1").get().count, 1);
  assert.equal((await request("GET", new URL(receipt.url).pathname)).status, 404);
});

test("dashboard profile routes target the selected page project and redact page tokens", async () => {
  const base = store.getProject("p1");
  store.setProject({ ...base, id: "project-a", name: "Page A", business: { ...defaultBusiness, businessName: "Brand A" } });
  store.setProject({ ...base, id: "project-b", name: "Page B", business: { ...defaultBusiness, businessName: "Brand B" } });
  store.setPage({ pageId: "10", instagramAccountId: "100", projectId: "project-a", pageAccessToken: "secret-a" });
  store.setPage({ pageId: "20", instagramAccountId: "200", projectId: "project-b", pageAccessToken: "secret-b" });

  assert.equal((await request("GET", "/api/business/profile", "", admin)).status, 409);
  const pageList = JSON.parse((await request("GET", "/api/pages", "", admin)).body).pages;
  assert.deepEqual(pageList.map(({ projectId }) => projectId), ["project-a", "project-b"]);
  assert.equal(JSON.stringify(pageList).includes("secret-a"), false);
  assert.equal(JSON.stringify(pageList).includes("pageAccessToken"), false);

  const businessA = { ...defaultBusiness, businessName: "Brand A", products: [
    { id: "a-item", name: "Page A item", price: "100", summary: "A only" },
  ] };
  const businessB = { ...defaultBusiness, businessName: "Brand B", products: [
    { id: "b-item", name: "Page B item", price: "200", summary: "B only" },
  ] };
  assert.equal((await request("PUT", "/api/business/profile?projectId=project-a", JSON.stringify(businessA), admin)).status, 200);
  assert.equal((await request("PUT", "/api/business/profile?projectId=project-b", JSON.stringify(businessB), admin)).status, 200);
  assert.equal(JSON.parse((await request("GET", "/api/business/profile?projectId=project-a", "", admin)).body).products[0].name, "Page A item");
  assert.equal(JSON.parse((await request("GET", "/api/business/profile?projectId=project-b", "", admin)).body).products[0].name, "Page B item");
  const personalityA = { ...defaultPersonality, assistantName: "Assistant A" };
  const personalityB = { ...defaultPersonality, assistantName: "Assistant B" };
  assert.equal((await request("PUT", "/api/assistant/personality?projectId=project-a", JSON.stringify(personalityA), admin)).status, 200);
  assert.equal((await request("PUT", "/api/assistant/personality?projectId=project-b", JSON.stringify(personalityB), admin)).status, 200);
  assert.equal(JSON.parse((await request("GET", "/api/assistant/personality?projectId=project-a", "", admin)).body).assistantName, "Assistant A");
  assert.equal(JSON.parse((await request("GET", "/api/assistant/personality?projectId=project-b", "", admin)).body).assistantName, "Assistant B");
  assert.equal((await request("GET", "/api/business/profile?projectId=not-connected", "", admin)).status, 409);
});

test("dashboard products can be selected for a cart by the matching page-specific product", async () => {
  const project = store.getProject("p1");
  store.setProject({
    ...project,
    catalog: [],
    business: {
      ...defaultBusiness,
      businessName: "North Star Studio",
      products: [
        { id: "blue-cup", name: "Blue cup", price: "۴۵۰٬۰۰۰ تومان", summary: "Hand-painted ceramic." },
        { id: "red-mug", name: "Red mug", price: "۲۱۰٬۰۰۰ تومان", summary: "Red ceramic mug." },
      ],
    },
  });

  await webhook(payload("100", event("buy-dashboard-product", "I want to buy the Blue cup")));
  assert.deepEqual(conversation().cart, [{
    productId: "blue-cup", name: "Blue cup", price: 450000, priceText: "۴۵۰٬۰۰۰ تومان", qty: 1,
  }]);
  assert.match(sends[0].message.text, /Blue cup x1 = ۴۵۰٬۰۰۰ تومان/);
  assert.match(sends[0].message.text, /Total: 450,000 تومان/);

  await webhook(payload("100", event("checkout-dashboard-product", "agree")));
  assert.equal(db.prepare("SELECT total FROM checkouts WHERE conversation_id=?").get(conversation().id).total, 450000);
});

test("legal pages show configured contact and explain real choices", async () => {
  for (const path of ["/privacy", "/terms", "/data-deletion"]) {
    const response = await request("GET", path);
    assert.equal(response.status, 200);
    assert.match(response.body, /mailto:support@example\.test/);
  }
  assert.match((await request("GET", "/privacy")).body, /36 hours/);
  assert.match((await request("GET", "/data-deletion")).body, /delete my data/);
  assert.doesNotMatch((await request("GET", "/data-deletion")).body, /within 30 days/);
});

test("dashboard profiles persist into DM prompts and live preview uses unsaved drafts", async () => {
  assert.equal((await request("GET", "/api/assistant/personality")).status, 403);

  const personality = {
    ...defaultPersonality,
    assistantName: "Ava",
    tone: "professional_respectful",
    formality: 5,
    responseLength: "detailed",
    greetingBehavior: "Hello, welcome.",
    customInstructions: "Never claim a product is available unless the profile says so.",
  };
  const business = {
    ...defaultBusiness,
    businessName: "North Star Studio",
    category: "Handmade ceramics",
    description: "Small-batch ceramics made in Tehran.",
    products: [{ id: "cup", name: "Blue cup", price: "450,000 toman", summary: "Hand-painted ceramic." }],
    shippingPolicy: "Ships in three business days.",
    faqs: [{ id: "shipping", question: "When does it ship?", answer: "Within three business days." }],
  };
  store.setProject({
    ...store.getProject("p1"),
    catalog: [
      { id: "cup", name: "Blue cup", price: 400000 },
      { id: "vase", name: "Green vase", price: 800000 },
    ],
  });
  assert.equal((await request("PUT", "/api/business/profile", JSON.stringify(business), admin)).status, 200);
  assert.equal((await request("PUT", "/api/assistant/personality", JSON.stringify(personality), admin)).status, 200);
  assert.equal(JSON.parse((await request("GET", "/api/business/profile", "", admin)).body).businessName, "North Star Studio");

  await webhook(payload("100", event("profile-backed-dm", "When will the blue cup ship?")));
  const dmSystemPrompt = requests[0].messages[0].content;
  assert.match(dmSystemPrompt, /North Star Studio/);
  assert.match(dmSystemPrompt, /This is the first reply/);
  assert.match(dmSystemPrompt, /Hello, welcome/);
  assert.match(dmSystemPrompt, /Do not add generic closing offers or filler/);
  assert.match(dmSystemPrompt, /Do not append a question or invitation after a complete answer/);
  assert.match(dmSystemPrompt, /Hand-painted ceramic/);
  assert.match(dmSystemPrompt, /450,000 toman/);
  assert.match(dmSystemPrompt, /800000/);
  assert.doesNotMatch(dmSystemPrompt, /400000/);
  assert.match(dmSystemPrompt, /Never claim a product is available/);
  assert.match(dmSystemPrompt, /three business days/);
  assert.equal((await request("PUT", "/api/assistant/personality", JSON.stringify(personality), admin)).status, 200);
  assert.ok(conversation());
  assert.equal(store.getProject("p1").business.products[0].price, "450,000 toman");

  const draftPersonality = { ...personality, customInstructions: "Use the preview-only voice." };
  const draftBusiness = { ...business, businessName: "Unsaved Preview Brand" };
  const previewBody = JSON.stringify({
    personality: draftPersonality,
    business: draftBusiness,
    question: "What can you tell me about the blue cup?",
  });
  const preview = await request("POST", "/api/assistant/preview?projectId=p1", previewBody);
  assert.equal(preview.status, 200);
  assert.equal(JSON.parse(preview.body).reply, "Stub reply");
  const previewSystemPrompt = requests[1].messages[0].content;
  assert.match(previewSystemPrompt, /Unsaved Preview Brand/);
  assert.match(previewSystemPrompt, /Use the preview-only voice/);
  assert.equal(store.getProject("p1").business.businessName, "North Star Studio");
  assert.equal(sends.length, 1);
  const continuation = await request("POST", "/api/assistant/preview?projectId=p1", JSON.stringify({
    personality: draftPersonality,
    business: draftBusiness,
    question: "And what is the return policy?",
    history: [
      { role: "user", text: "What can you tell me about the blue cup?" },
      { role: "assistant", text: "Stub reply" },
    ],
  }));
  assert.equal(continuation.status, 200);
  assert.deepEqual(requests[2].messages.slice(1).map(({ role, content }) => ({ role, content })), [
    { role: "user", content: "What can you tell me about the blue cup?" },
    { role: "assistant", content: "Stub reply" },
    { role: "user", content: "And what is the return policy?" },
  ]);
  assert.match(requests[2].messages[0].content, /450,000 toman/);
  assert.match(requests[2].messages[0].content, /800000/);
  assert.doesNotMatch(requests[2].messages[0].content, /400000/);
  assert.match(requests[2].messages[0].content, /ongoing conversation/);
  assert.doesNotMatch(requests[2].messages[0].content, /Hello, welcome/);
  for (let i = 2; i < 20; i++) {
    assert.equal((await request("POST", "/api/assistant/preview", previewBody)).status, 200);
  }
  assert.equal((await request("POST", "/api/assistant/preview", previewBody)).status, 429);
});

await import("./authorization.test.js");
