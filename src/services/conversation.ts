import { randomUUID } from "node:crypto";
import { store } from "../models/store.js";
import { buildPrompt, detectPurchaseIntent } from "./ai.js";
import { addToCart, formatCart } from "./shop.js";
import { createCheckout, advanceToPayment, reviewUrl } from "./payment.js";
import { sendDm } from "./messenger.js";
import { Project } from "../models/types.js";

export async function handleIncomingDm(projectId: string, senderId: string, text: string) {
  const project = store.getProject(projectId);
  if (!project) {
    await sendDm(senderId, "Project not configured.");
    return;
  }

  const convId = `${projectId}:${senderId}`;
  let conv = store.getConversation(convId);
  if (!conv) {
    conv = { id: convId, projectId, senderId, state: "idle", cart: [], history: [] };
    store.setConversation(conv);
  }

  conv.history.push({ role: "user", text });

  if (/agree|yes.*pay|checkout|pay now/i.test(text) && conv.state === "cart_review") {
    const session = createCheckout(conv);
    advanceToPayment(session);
    const msg = `Review your bag: ${reviewUrl(session)}\nThen pay: ${session.paymentUrl}`;
    conv.history.push({ role: "assistant", text: msg });
    conv.state = "payment_pending";
    store.setConversation(conv);
    await sendDm(senderId, msg);
    return;
  }

  if (detectPurchaseIntent(text)) {
    // naive: add first catalog item as demo
    const item = project.catalog[0];
    if (item) addToCart(conv, item.id, item.name, item.price);
    conv.state = "browsing";
  }

  const prompt = buildPrompt(project, conv, text);
  const reply = `AI(${project.name}): ${prompt.split("\n").slice(-1)[0]}`;
  if (conv.cart.length) {
    const bag = formatCart(conv);
    const full = `${reply}\n\nShop bag:\n${bag}\nReply "agree" to proceed to payment.`;
    conv.history.push({ role: "assistant", text: full });
    conv.state = "cart_review";
    store.setConversation(conv);
    await sendDm(senderId, full);
    return;
  }

  conv.history.push({ role: "assistant", text: reply });
  store.setConversation(conv);
  await sendDm(senderId, reply);
}
