import { Project, Conversation } from "../models/types.js";

export function buildPrompt(project: Project, conv: Conversation, userText: string) {
  return [
    `You are ${project.name}'s AI admin. Character: ${project.character}`,
    `Catalog: ${project.catalog.map((p) => `${p.name} (${p.id}) $${p.price}`).join(", ")}`,
    `Conversation history: ${conv.history.map((h) => `${h.role}: ${h.text}`).join(" | ")}`,
    `User said: ${userText}`,
    "Reply helpfully. If user wants to buy, propose adding items to shop bag.",
  ].join("\n");
}

export function detectPurchaseIntent(text: string) {
  return /buy|purchase|order|shop|bag|cart/i.test(text);
}
