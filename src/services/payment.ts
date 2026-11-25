import { randomUUID } from "node:crypto";
import type { Conversation, CheckoutSession } from "../models/types.ts";
import { store } from "../models/store.ts";
import { cartTotal } from "./shop.ts";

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
