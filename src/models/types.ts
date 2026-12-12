export type AssistantPersonality = {
  assistantName: string;
  tone: "warm_friendly" | "professional_respectful" | "luxury_refined" | "energetic_creative";
  formality: number;
  friendliness: number;
  responseLength: "concise" | "balanced" | "detailed";
  greetingBehavior: string;
  emojiUsage: "none" | "subtle" | "moderate";
  complaintHandling: "empathetic_escalate" | "collect_order_details" | "apologize_and_guide";
  unknownQuestionHandling: "handoff_to_human" | "request_phone_number" | "state_limitation_politely";
  customInstructions: string;
};

export type BusinessProfile = {
  businessName: string;
  category: string;
  description: string;
  products: { id: string; name: string; price: string; summary: string }[];
  targetAudience: string;
  contactPhone: string;
  websiteOrAddress: string;
  workingHours: string;
  shippingPolicy: string;
  returnPolicy: string;
  faqs: { id: string; question: string; answer: string }[];
};

export const defaultPersonality: AssistantPersonality = {
  assistantName: "",
  tone: "warm_friendly",
  formality: 3,
  friendliness: 4,
  responseLength: "balanced",
  greetingBehavior: "",
  emojiUsage: "subtle",
  complaintHandling: "empathetic_escalate",
  unknownQuestionHandling: "state_limitation_politely",
  customInstructions: "",
};

export const defaultBusiness: BusinessProfile = {
  businessName: "",
  category: "",
  description: "",
  products: [],
  targetAudience: "",
  contactPhone: "",
  websiteOrAddress: "",
  workingHours: "",
  shippingPolicy: "",
  returnPolicy: "",
  faqs: [],
};

export type Project = {
  id: string;
  name: string;
  character: string;
  catalog: { id: string; name: string; price: number }[];
  personality: AssistantPersonality;
  business: BusinessProfile;
};

export type ConversationState =
  | "idle"
  | "browsing"
  | "cart_review"
  | "payment_pending"
  | "opted_out"
  | "human_requested";

export type CartItem = { productId: string; name: string; price: number; priceText?: string; qty: number };

export type Conversation = {
  id: string;
  account: string;
  projectId: string;
  senderId: string;
  state: ConversationState;
  cart: CartItem[];
  history: { role: "user" | "assistant"; text: string; mid: string; at: number }[];
  revision: number;
};

export type CheckoutSession = {
  id: string;
  conversationId: string;
  step: "review" | "payment";
  total: number;
  paymentUrl?: string;
};
