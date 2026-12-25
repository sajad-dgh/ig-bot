import { db, store, transaction } from "../models/store.ts";
import { buildPrompt, detectPurchaseIntent, askAI } from "./ai.ts";
import { addToCart, formatCart } from "./shop.ts";
import { createCheckout, advanceToPayment, reviewUrl } from "./payment.ts";
import { sendDm, type SendOpts } from "./messenger.ts";
import type { Conversation, CheckoutSession } from "../models/types.ts";
import { clearCheckouts, conversationId, wasUnsent } from "./privacy.ts";

// Instagram messaging policy: honour opt-out requests, stop automated replies
// once a human is requested, and never answer outside the 24 hour window.
const optOut = /^\s*(stop|unsubscribe|opt[\s-]?out|leave me alone|do not (message|contact) me|don'?t (message|contact) me)\s*[.!]*\s*$/i;
const optIn = /^\s*(start|resume|subscribe|opt[\s-]?in)\s*[.!]*\s*$/i;
const humanRequest = /\b(human|agent|real person|support team|speak to someone)\b/i;

const optOutReply = "Understood — automated replies are off. Send \"start\" if you want them back.";
const optInReply = "Automated replies are on again.";
const handoffReply = "I've paused automated replies and flagged this chat for the account's team to review.";

function numericPrice(price: string): number | undefined {
  const normalizedDigits = price
    .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
    .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)));
  const digits = normalizedDigits.replace(/[^\d]/g, "");
  if (!digits) return;
  const value = Number(digits);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export async function handleIncomingDm(
  account: string,
  projectId: string,
  senderId: string,
  text: string,
  opts: SendOpts & { mid: string },
) {
  const id = conversationId(account, senderId);
  const previous = store.getConversation(id);
  const legacyPause = previous ? undefined : db.prepare(`SELECT state FROM conversations
    WHERE id=? AND account IS NULL AND state IN ('opted_out','human_requested')`).get(`${projectId}:${senderId}`)?.state;
  const conv: Conversation = previous ?? {
    id, account, projectId, senderId, state: legacyPause === "opted_out" || legacyPause === "human_requested"
      ? legacyPause : "idle", cart: [], history: [], revision: 0,
  };
  conv.projectId = projectId;
  let revision = previous?.revision;
  const isCurrent = () => opts.isCurrent() && store.getConversation(id)?.revision === revision;
  const send = (reply: string) => (opts.send ?? sendDm)(senderId, reply, { ...opts, isCurrent });
  const save = (checkout?: CheckoutSession, clear = false) => transaction(() => {
    if (!isCurrent()) return false;
    if (clear) clearCheckouts(id);
    store.setConversation(conv);
    if (checkout) store.setCheckout(checkout);
    revision = store.getConversation(id)?.revision;
    return true;
  });

  const incoming = text.trim();
  const userTurn = { role: "user" as const, text, at: opts.receivedAt, mid: opts.mid };

  if (conv.state === "opted_out") {
    if (!optIn.test(incoming)) return "suppressed";
    conv.state = "idle";
    if (!save()) return "suppressed";
    return (await send(optInReply)).state;
  }

  if (optOut.test(incoming)) {
    conv.state = "opted_out";
    conv.cart = [];
    conv.history = [];
    if (!save(undefined, true)) return "suppressed";
    return (await send(optOutReply)).state;
  }

  if (conv.state === "human_requested") {
    if (!previous) save(); // Preserve a legacy pause without importing its unscoped content.
    return "suppressed";
  }

  if (humanRequest.test(incoming)) {
    conv.state = "human_requested";
    conv.history.push(userTurn);
    if (!save()) return "suppressed";
    return (await send(handoffReply)).state;
  }

  const project = store.getProject(projectId);
  if (!project) throw new Error("Project not configured");
  const prompt = buildPrompt(project, conv, text);
  conv.history.push(userTurn);
  let checkout: CheckoutSession | undefined;
  let reply: string;
  if (/agree|yes.*pay|checkout|pay now/i.test(text) && conv.state === "cart_review") {
    checkout = advanceToPayment(createCheckout(conv));
    reply = `Review your bag: ${reviewUrl(checkout)}\nThen pay: ${checkout.paymentUrl}`;
    conv.state = "payment_pending";
  } else {
    if (detectPurchaseIntent(text)) {
      if (project.business.products.length) {
        const searchText = [...conv.history.slice(-4).map((message) => message.text), text].join(" ").toLocaleLowerCase();
        const product = project.business.products.find((candidate) =>
          searchText.includes(candidate.name.trim().toLocaleLowerCase())) ??
          (project.business.products.length === 1 ? project.business.products[0] : undefined);
        if (product) {
          const catalogItem = project.catalog.find((item) =>
            item.name.trim().toLocaleLowerCase() === product.name.trim().toLocaleLowerCase());
          const price = product.price ? numericPrice(product.price) : catalogItem?.price;
          if (price) {
            addToCart(conv, product.id, product.name, price, 1, product.price || undefined);
            conv.state = "browsing";
          }
        }
      } else {
        const item = project.catalog[0];
        if (item) {
          addToCart(conv, item.id, item.name, item.price);
          conv.state = "browsing";
        }
      }
    }
    reply = await askAI(prompt);
    if (conv.cart.length) {
      reply = `${reply}\n\nShop bag:\n${formatCart(conv)}\nReply "agree" to proceed to payment.`;
      conv.state = "cart_review";
    }
  }

  const result = await send(reply);
  if (result.state === "sent" && !wasUnsent(account, result.mid)) {
    conv.history.push({ role: "assistant", text: reply, at: Date.now(), mid: result.mid });
    save(checkout);
  }
  return result.state;
}
