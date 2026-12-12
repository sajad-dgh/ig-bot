import type { Conversation, CartItem } from "../models/types.ts";

export function addToCart(conv: Conversation, productId: string, name: string, price: number, qty = 1, priceText?: string) {
  const existing = conv.cart.find((c) => c.productId === productId);
  if (existing) existing.qty += qty;
  else conv.cart.push({ productId, name, price, priceText, qty });
}

export function cartTotal(conv: Conversation) {
  return conv.cart.reduce((s, i) => s + i.price * i.qty, 0);
}

export function formatCart(conv: Conversation) {
  if (!conv.cart.length) return "Your bag is empty.";
  const lines = conv.cart.map((item) => item.priceText
    ? `${item.name} x${item.qty} = ${item.priceText}${item.qty > 1 ? ` x${item.qty}` : ""}`
    : `${item.name} x${item.qty} = $${item.price * item.qty}`);
  const hasTextPrices = conv.cart.every((item) => item.priceText);
  const currencies = conv.cart.map((item) => item.priceText?.replace(/[\d۰-۹٠-٩\s.,٬٫]/g, "").trim() ?? "");
  const currency = currencies.every((item) => item === currencies[0]) ? currencies[0] : "";
  const formattedTotal = new Intl.NumberFormat("en-US").format(cartTotal(conv));
  const total = hasTextPrices
    ? `${formattedTotal}${currency ? ` ${currency}` : ""}`
    : `$${cartTotal(conv)}`;
  return `${lines.join("\n")}\nTotal: ${total}`;
}
