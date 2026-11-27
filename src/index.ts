import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { handleIncomingDm } from "./services/conversation.ts";
import { store } from "./models/store.ts";

try {
  const env = readFileSync(new URL("../.env", import.meta.url), "utf8");
  for (const line of env.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) process.env[key] = val;
  }
} catch {}

// ---------- OAuth state store (10 min expiry) ----------
const oauthStates = new Map<string, { expiresAt: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of oauthStates.entries()) {
    if (now > val.expiresAt) oauthStates.delete(key);
  }
}, 60000);

function json(res: any, status: number, data: any) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(data));
}

function readBody(req: any): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c: string) => (body += c));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

// ---------- Seed default project (idempotent) ----------
store.setProject({
  id: "p1",
  name: "Demo Shop",
  character: "friendly and concise sales assistant",
  catalog: [
    { id: "a", name: "T-Shirt", price: 20 },
    { id: "b", name: "Mug", price: 12 },
  ],
});

// ---------- Meta subscribe helper ----------
async function subscribePageToWebhook(pageId: string, pageAccessToken: string): Promise<boolean> {
  try {
    const res = await fetch(
      `https://graph.facebook.com/v19.0/${pageId}/subscribed_apps?access_token=${encodeURIComponent(pageAccessToken)}`,
      { method: "POST" }
    );
    return res.ok;
  } catch (e) {
    console.error("subscribePageToWebhook failed:", e);
    return false;
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname;

  // ---------- Webhook GET verification ----------
  if (req.method === "GET" && path.startsWith("/webhook/instagram")) {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (mode === "subscribe" && token === process.env.VERIFY_TOKEN) {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(challenge ?? "");
      return;
    }
    res.writeHead(403);
    res.end("forbidden");
    return;
  }

  // ---------- Webhook POST (multi-page) ----------
  if (req.method === "POST" && path === "/webhook/instagram") {
    try {
      const body = await readBody(req);
      const payload = JSON.parse(body);

      if (payload.object === "instagram") {
        for (const entry of payload.entry ?? []) {
          const pageId = entry.id;
          const page = store.getPage(pageId);
          if (!page) {
            console.error("[WEBHOOK] no registered page for pageId:", pageId);
            continue;
          }
          for (const msg of entry.messaging ?? []) {
            const senderId = msg.sender?.id;
            const text = msg.message?.text;
            if (!senderId || !text) continue;
            console.error("[WEBHOOK] DM from", senderId, "on page", pageId, ":", text);
            await handleIncomingDm(page.project_id, senderId, text, {
              pageId,
              pageAccessToken: page.pageAccessToken,
            });
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      // Legacy custom payload
      const projectId = payload.projectId;
      const senderId = payload.senderId;
      const text = payload.text;
      await handleIncomingDm(projectId, senderId, text);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    } catch (e) {
      console.error("[WEBHOOK] error:", e);
      res.writeHead(400);
      res.end(String(e));
    }
    return;
  }

  // ---------- OAuth: initiate ----------
  if (req.method === "GET" && path === "/auth/meta") {
    const appId = process.env.META_APP_ID;
    const callbackUrl = process.env.META_CALLBACK_URL;
    if (!appId || !callbackUrl) {
      json(res, 500, { error: "META_APP_ID or META_CALLBACK_URL not configured" });
      return;
    }
    const state = randomUUID();
    oauthStates.set(state, { expiresAt: Date.now() + 600000 });
    const params = new URLSearchParams({
      client_id: appId,
      redirect_uri: callbackUrl,
      scope: "pages_show_list,pages_read_engagement,instagram_manage_messages,instagram_basic,pages_manage_metadata",
      response_type: "code",
      state,
    });
    res.writeHead(302, { Location: `https://www.facebook.com/v19.0/dialog/oauth?${params}` });
    res.end();
    return;
  }

  // ---------- OAuth: callback ----------
  if (req.method === "GET" && path === "/auth/meta/callback") {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const error = url.searchParams.get("error");

    if (error || !code || !state || !oauthStates.has(state)) {
      json(res, 400, { error: "auth_failed" });
      return;
    }
    oauthStates.delete(state);

    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    const callbackUrl = process.env.META_CALLBACK_URL;
    if (!appId || !appSecret || !callbackUrl) {
      json(res, 500, { error: "OAuth env vars not configured" });
      return;
    }

    try {
      const tokenRes = await fetch(
        `https://graph.facebook.com/v19.0/oauth/access_token?` +
        `client_id=${encodeURIComponent(appId)}&` +
        `client_secret=${encodeURIComponent(appSecret)}&` +
        `redirect_uri=${encodeURIComponent(callbackUrl)}&` +
        `code=${encodeURIComponent(code)}`
      );
      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) {
        json(res, 400, { error: "token_exchange_failed", details: tokenData });
        return;
      }

      const llRes = await fetch(
        `https://graph.facebook.com/v19.0/oauth/access_token?` +
        `grant_type=fb_exchange_token&` +
        `client_id=${encodeURIComponent(appId)}&` +
        `client_secret=${encodeURIComponent(appSecret)}&` +
        `fb_exchange_token=${encodeURIComponent(tokenData.access_token)}`
      );
      const llData = await llRes.json();

      const pagesRes = await fetch(
        `https://graph.facebook.com/v19.0/me/accounts?access_token=${encodeURIComponent(llData.access_token)}`
      );
      const pagesData = await pagesRes.json();

      json(res, 200, {
        userId: llData.id ?? tokenData.id,
        longLivedUserToken: llData.access_token,
        pages: (pagesData.data ?? []).map((p: any) => ({
          id: p.id,
          name: p.name,
          accessToken: p.access_token,
          instagramAccountId: p.instagram_business_account,
        })),
      });
      return;
    } catch (e) {
      json(res, 500, { error: "callback_error", details: String(e) });
      return;
    }
  }

  // ---------- API: list pages ----------
  if (req.method === "GET" && path === "/api/pages") {
    json(res, 200, { pages: store.getPages() });
    return;
  }

  // ---------- API: create/update page ----------
  if (req.method === "POST" && path === "/api/pages") {
    try {
      const body = JSON.parse(await readBody(req));
      const { pageId, pageAccessToken, instagramAccountId, projectId } = body;
      if (!pageId || !pageAccessToken) {
        json(res, 400, { error: "pageId and pageAccessToken required" });
        return;
      }
      const page = store.setPage({
        pageId,
        pageAccessToken,
        instagramAccountId: instagramAccountId ?? undefined,
        projectId: projectId ?? undefined,
      });
      await subscribePageToWebhook(pageId, pageAccessToken);
      json(res, 200, { ok: true, page });
      return;
    } catch (e) {
      json(res, 400, { error: String(e) });
      return;
    }
  }

  // ---------- API: delete page ----------
  if (req.method === "DELETE" && path.startsWith("/api/pages/")) {
    const pageId = path.split("/").pop();
    if (!pageId) {
      json(res, 400, { error: "pageId required" });
      return;
    }
    const deleted = store.deletePage(pageId);
    json(res, 200, { ok: deleted });
    return;
  }

  // ---------- API: list projects ----------
  if (req.method === "GET" && path === "/api/projects") {
    json(res, 200, { projects: store.getAllProjects() });
    return;
  }

  // ---------- API: create/update project ----------
  if (req.method === "POST" && path === "/api/projects") {
    try {
      const body = JSON.parse(await readBody(req));
      const { id, name, character, catalog } = body;
      if (!id || !name || !character) {
        json(res, 400, { error: "id, name, character required" });
        return;
      }
      const project = store.setProject({
        id,
        name,
        character,
        catalog: catalog ?? [],
      });
      json(res, 200, { ok: true, project });
      return;
    } catch (e) {
      json(res, 400, { error: String(e) });
      return;
    }
  }

  // ---------- API: get project ----------
  if (req.method === "GET" && path.startsWith("/api/projects/")) {
    const id = path.split("/").pop();
    if (!id) {
      json(res, 400, { error: "project id required" });
      return;
    }
    const project = store.getProject(id);
    if (!project) {
      json(res, 404, { error: "project not found" });
      return;
    }
    json(res, 200, { project });
    return;
  }

  // ---------- Health ----------
  if (req.method === "GET" && path === "/health") {
    res.writeHead(200);
    res.end("ok");
    return;
  }

  res.writeHead(404);
  res.end("not found");
});

server.listen(3001, () => console.log("ig-bot listening on 3001"));
