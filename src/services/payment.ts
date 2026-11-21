import { randomUUID } from "node:crypto";
import { Conversation, CheckoutSession } from "../models/types.js";
import { store } from "../models/store.js";
import { cartTotal } from "./shop.js";

export function createCheckout(conv: Conversation): CheckoutSession {
  const session: CheckoutSession = {
    id: randomUUID(),
    conversationId: conv.id,
    step: "review",
    total: cartTotal(conv),
  };
  store.setCheckout(session);
  return session;
}

export function advanceToPayment(session: CheckoutSession) {
  session.step = "payment";
  session.paymentUrl = `https://pay.example.com/${session.id}`;
  store.setCheckout(session);
  return session;
}

export function reviewUrl(session: CheckoutSession) {
  return `https://shop.example.com/review/${session.id}`;
}
