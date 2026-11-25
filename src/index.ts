import { createServer } from "node:http";
import { readFileSync } from "node:fs";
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

store.projects.set("p1", {
  id: "p1",
  name: "Demo Shop",
  character: "friendly and concise sales assistant",
  catalog: [
    { id: "a", name: "T-Shirt", price: 20 },
    { id: "b", name: "Mug", price: 12 },
  ],
});

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url?.startsWith("/webhook/instagram")) {
    const url = new URL(req.url, "http://localhost");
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

  if (req.method === "POST" && req.url === "/webhook/instagram") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      try {
        const payload = JSON.parse(body);
        await handleIncomingDm(payload.projectId, payload.senderId, payload.text);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400);
        res.end(String(e));
      }
    });
    return;
  }
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200);
    res.end("ok");
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

server.listen(3001, () => console.log("ig-bot listening on 3001"));
