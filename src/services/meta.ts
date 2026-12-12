export const version = process.env.META_GRAPH_VERSION || "v25.0";

export function isInstagramToken(token: string) {
  return /^IG/i.test(token.trim());
}

export async function graph(path: string, token: string, body?: object) {
  const host = isInstagramToken(token) ? "graph.instagram.com" : "graph.facebook.com";
  const response = await fetch(`https://${host}/${version}/${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const result = await response.json();
  if (!response.ok || result.error) {
    const detail = String(result.error?.message || "No error detail").replaceAll(token, "[redacted]")
      .replace(/(?:EAA|IGAA|IGQV)[\w-]+/g, "[redacted]").replace(/[\r\n]+/g, " ").slice(0, 400);
    throw new Error(`Meta HTTP ${response.status}, code ${result.error?.code ?? "unknown"}, subcode ${result.error?.error_subcode ?? "-"}: ${detail}`);
  }
  return result;
}

export async function subscribe(accountId: string, token: string) {
  const result = await graph(accountId + "/subscribed_apps?subscribed_fields=messages", token, {});
  if (result.success !== true) throw new Error("Meta did not confirm the messages subscription");
}
