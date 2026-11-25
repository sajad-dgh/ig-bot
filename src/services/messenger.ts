// Chat transport abstraction.

// Independent local provider by default; Meta/IG provider kept for later.

export interface SendResult {
  ok: boolean;
  mocked?: boolean;
  error?: string;
}

export interface Messenger {
  sendDm(recipientId: string, text: string): Promise<SendResult>;
}

export class ConsoleMessenger implements Messenger {
  async sendDm(recipientId: string, text: string): Promise<SendResult> {
    console.log("[DM -> " + recipientId + "] " + text);
    return { ok: true, mocked: true };
  }
}

export class MetaMessenger implements Messenger {
  async sendDm(recipientId: string, text: string): Promise<SendResult> {
    const token = process.env.ACCESS_TOKEN;
    if (!token) {
      console.log("[DM -> " + recipientId + "] " + text);
      return { ok: true, mocked: true };
    }
    const res = await fetch(
      "https://graph.facebook.com/v19.0/me/messages?access_token=" + encodeURIComponent(token),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recipient: { id: recipientId }, message: { text } }),
      },
    );
    if (!res.ok) {
      const err = await res.text();
      console.error("sendDm failed:", err);
      return { ok: false, error: err };
    }
    return { ok: true };
  }
}

export type ProviderName = "console" | "instagram";

export function createMessenger(name: ProviderName = (process.env.CHAT_PROVIDER as ProviderName) || "console"): Messenger {
  switch (name) {
    case "instagram":
      return new MetaMessenger();
    case "console":
    default:
      return new ConsoleMessenger();
  }
}

export const messenger: Messenger = createMessenger();

export async function sendDm(recipientId: string, text: string): Promise<SendResult> {
  return messenger.sendDm(recipientId, text);
}
