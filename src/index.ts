import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { enqueue, drain } from "./services/inbox.ts";
import { version, subscribe } from "./services/meta.ts";
import { randomUUID } from "node:crypto";

import { store } from "./models/store.ts";

for (const key of ["VERIFY_TOKEN", "META_APP_SECRET", "OPENAI_API_KEY"]) {
  if (!process.env[key]) throw new Error("Missing " + key);
}
setInterval(() => void drain().catch(console.error), 1000).unref();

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

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname;

  if ((path.startsWith("/api/") || path === "/auth/meta") &&
      (!process.env.ADMIN_TOKEN || req.headers.authorization !== "Bearer " + process.env.ADMIN_TOKEN)) {
    json(res, 403, { error: "forbidden" });
    return;
  }

  // ---------- Webhook GET verification ----------
  if (req.method === "GET" && path === "/webhook/instagram") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (mode === "subscribe" && challenge && token === process.env.VERIFY_TOKEN) {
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
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) { json(res, 413, { error: "too_large" }); return; }
        chunks.push(Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      const expected = createHmac("sha256", process.env.META_APP_SECRET!).update(body).digest();
      const signature = req.headers["x-hub-signature-256"];
      if (typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature) ||
          !timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) {
        json(res, 403, { error: "invalid_signature" }); return;
      }
      enqueue(JSON.parse(body.toString("utf8")));
      json(res, 200, { ok: true });
      void drain().catch(console.error);
    } catch (error) {
      json(res, error instanceof SyntaxError ? 400 : 500, { error: "webhook_failed" });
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
    res.writeHead(302, { Location: `https://www.facebook.com/${version}/dialog/oauth?${params}` });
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
        `https://graph.facebook.com/${version}/oauth/access_token?` +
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
        `https://graph.facebook.com/${version}/oauth/access_token?` +
        `grant_type=fb_exchange_token&` +
        `client_id=${encodeURIComponent(appId)}&` +
        `client_secret=${encodeURIComponent(appSecret)}&` +
        `fb_exchange_token=${encodeURIComponent(tokenData.access_token)}`
      );
      const llData = await llRes.json();

      const pagesRes = await fetch(
        `https://graph.facebook.com/${version}/me/accounts?fields=id,name,access_token,instagram_business_account&access_token=${encodeURIComponent(llData.access_token)}`
      );
      const pagesData = await pagesRes.json();

      json(res, 200, {
        userId: llData.id ?? tokenData.id,
        longLivedUserToken: llData.access_token,
        pages: (pagesData.data ?? []).map((p: any) => ({
          id: p.id,
          name: p.name,
          accessToken: p.access_token,
          instagramAccountId: p.instagram_business_account?.id,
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
      if (!pageId || !pageAccessToken || !instagramAccountId) {
        json(res, 400, { error: "pageId, instagramAccountId and pageAccessToken required" });
        return;
      }
      const page = store.setPage({
        pageId,
        pageAccessToken,
        instagramAccountId: instagramAccountId ?? undefined,
        projectId: projectId ?? "p1",
      });
      await subscribe(pageId, pageAccessToken);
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

const port = Number(process.env.PORT || 3001);
server.listen(port, () => console.log("ig-bot listening on", port));
