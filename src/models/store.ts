import type { Project, Conversation, CheckoutSession } from "./types.ts";

const projects = new Map<string, Project>();
const conversations = new Map<string, Conversation>();
const checkouts = new Map<string, CheckoutSession>();

export const store = {
  projects,
  conversations,
  checkouts,
  getProject(id: string) { return projects.get(id); },
  getConversation(id: string) { return conversations.get(id); },
  setConversation(c: Conversation) { conversations.set(c.id, c); return c; },
  getCheckout(id: string) { return checkouts.get(id); },
  setCheckout(c: CheckoutSession) { checkouts.set(c.id, c); return c; },
};
