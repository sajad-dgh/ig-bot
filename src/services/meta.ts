export const version = process.env.META_GRAPH_VERSION || "v25.0";

export async function graph(path: string, token: string, body?: object) {
  const response = await fetch(`https://graph.facebook.com/${version}/${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const result = await response.json();
  if (!response.ok || result.error) {
    throw new Error(`Meta HTTP ${response.status}, code ${result.error?.code ?? "unknown"}, subcode ${result.error?.error_subcode ?? "-"}`);
  }
  return result;
}

export async function subscribe(pageId: string, token: string) {
  const result = await graph(pageId + "/subscribed_apps?subscribed_fields=messages", token, {});
  if (result.success !== true) throw new Error("Meta did not confirm the messages subscription");
}
