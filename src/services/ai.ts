import type { Project, Conversation } from "../models/types.ts";

export function buildPrompt(project: Project, conv: Conversation, userText: string) {
  return [
    { role: "system", content: `You are ${project.name}'s Instagram assistant. Character: ${project.character}.
Reply in the user's language in one or two short sentences. Use only the supplied catalog for product and price information.
Catalog: ${JSON.stringify(project.catalog)}` },
    ...conv.history.slice(-12).map(({ role, text }) => ({ role, content: text })),
    { role: "user", content: userText },
  ];
}

export function detectPurchaseIntent(text: string) {
  return /buy|purchase|order|shop|bag|cart/i.test(text);
}

export async function askAI(messages: ReturnType<typeof buildPrompt>): Promise<string> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("Missing OPENAI_API_KEY");
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      messages,
    }),
  });
  if (!res.ok) throw new Error("OpenAI HTTP " + res.status);
  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content?.trim();
  if (!reply) throw new Error("OpenAI returned an empty reply");
  return reply;
}
