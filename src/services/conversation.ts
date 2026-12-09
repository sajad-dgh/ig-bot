import { randomUUID } from "node:crypto";
import { store } from "../models/store.ts";
import { buildPrompt, detectPurchaseIntent, askAI } from "./ai.ts";
import { addToCart, formatCart } from "./shop.ts";
import { createCheckout, advanceToPayment, reviewUrl } from "./payment.ts";
import { sendDm, type SendOpts } from "./messenger.ts";
import type { Project } from "../models/types.ts";

export async function handleIncomingDm(
  projectId: string,
  senderId: string,
  text: string,
  opts: { pageId?: string; pageAccessToken?: string } = {}
) {
  const project = store.getProject(projectId);
  if (!project) {
    await sendDm(senderId, "Project not configured.", opts);
    return;
  }

  const convId = `${projectId}:${senderId}`;
  let conv = store.getConversation(convId);
  if (!conv) {
    conv = { id: convId, projectId, senderId, state: "idle", cart: [], history: [] };
    store.setConversation(conv);
  }

  const prompt = buildPrompt(project, conv, text);
  conv.history.push({ role: "user", text });

  if (/agree|yes.*pay|checkout|pay now/i.test(text) && conv.state === "cart_review") {
    const session = createCheckout(conv);
    advanceToPayment(session);
    const msg = `Review your bag: ${reviewUrl(session)}\nThen pay: ${session.paymentUrl}`;
    conv.history.push({ role: "assistant", text: msg });
    conv.state = "payment_pending";
    await sendDm(senderId, msg, opts);
    store.setConversation(conv);
    return;
  }

  if (detectPurchaseIntent(text)) {
    const item = project.catalog[0];
    if (item) addToCart(conv, item.id, item.name, item.price);
    conv.state = "browsing";
  }

  const reply = await askAI(prompt);
  if (conv.cart.length) {
    const bag = formatCart(conv);
    const full = `${reply}\n\nShop bag:\n${bag}\nReply "agree" to proceed to payment.`;
    conv.history.push({ role: "assistant", text: full });
    conv.state = "cart_review";
    await sendDm(senderId, full, opts);
    store.setConversation(conv);
    return;
  }

  conv.history.push({ role: "assistant", text: reply });
  await sendDm(senderId, reply, opts);
  store.setConversation(conv);
}
