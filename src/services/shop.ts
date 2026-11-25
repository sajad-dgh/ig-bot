import type { Conversation, CartItem } from "../models/types.ts";

export function addToCart(conv: Conversation, productId: string, name: string, price: number, qty = 1) {
  const existing = conv.cart.find((c) => c.productId === productId);
  if (existing) existing.qty += qty;
  else conv.cart.push({ productId, name, price, qty });
}

export function cartTotal(conv: Conversation) {
  return conv.cart.reduce((s, i) => s + i.price * i.qty, 0);
}

export function formatCart(conv: Conversation) {
  if (!conv.cart.length) return "Your bag is empty.";
  return conv.cart.map((i) => `${i.name} x${i.qty} = $${i.price * i.qty}`).join("\n") + `\nTotal: $${cartTotal(conv)}`;
}
