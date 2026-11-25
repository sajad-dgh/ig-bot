import type { Project, Conversation } from "../models/types.ts";

export function buildPrompt(project: Project, conv: Conversation, userText: string) {
  return [
    "You are " + project.name + " AI admin. Character: " + project.character,
    "Catalog: " + project.catalog.map((p) => p.name + " (" + p.id + ") $" + p.price).join(", "),
    "Conversation history: " + conv.history.map((h) => h.role + ": " + h.text).join(" | "),
    "User said: " + userText,
    "Reply helpfully. If user wants to buy, propose adding items to shop bag.",
  ].join("\n");
}

export function detectPurchaseIntent(text: string) {
  return /buy|purchase|order|shop|bag|cart/i.test(text);
}

export async function askAI(prompt: string): Promise<string> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return "AI not configured.";
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) return "AI error: " + (await res.text());
  const data = await res.json();
  return data?.choices?.[0]?.message?.content ?? "";
}
