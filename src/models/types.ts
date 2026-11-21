export type Project = {
  id: string;
  name: string;
  character: string;
  catalog: { id: string; name: string; price: number }[];
};

export type ConversationState = "idle" | "browsing" | "cart_review" | "payment_pending";

export type CartItem = { productId: string; name: string; price: number; qty: number };

export type Conversation = {
  id: string;
  projectId: string;
  senderId: string;
  state: ConversationState;
  cart: CartItem[];
  history: { role: "user" | "assistant"; text: string }[];
};

export type CheckoutSession = {
  id: string;
  conversationId: string;
  step: "review" | "payment";
  total: number;
  paymentUrl?: string;
};
