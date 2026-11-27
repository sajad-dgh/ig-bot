export async function sendDm(recipientId: string, text: string) {
  const token = process.env.ACCESS_TOKEN;
  if (!token) {
    console.log(`[DM -> ${recipientId}] ${text}`);
    return { ok: true, mocked: true };
  }
  const res = await fetch(`https://graph.facebook.com/v19.0/me/messages?access_token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ recipient: { id: recipientId }, message: { text } }),
  });
  if (!res.ok) {
    const err = await res.text();
    console.error("sendDm failed:", err);
    return { ok: false, error: err };
  }
  return { ok: true };
}
