// Chat transport abstraction.

export interface SendResult {
  ok: boolean;
  mocked?: boolean;
  error?: string;
}

export interface Messenger {
  sendDm(recipientId: string, text: string, opts?: SendOpts): Promise<SendResult>;
}

export interface SendOpts {
  pageId?: string;
  pageAccessToken?: string;
}

export class ConsoleMessenger implements Messenger {
  async sendDm(recipientId: string, text: string, _opts?: SendOpts): Promise<SendResult> {
    console.log("[DM -> " + recipientId + "] " + text);
    return { ok: true, mocked: true };
  }
}

export class MetaMessenger implements Messenger {
  async sendDm(recipientId: string, text: string, opts: SendOpts = {}): Promise<SendResult> {
    const token = opts.pageAccessToken || process.env.ACCESS_TOKEN;
    const pageId = opts.pageId || process.env.PAGE_ID || "me";
    if (!token) {
      console.log("[DM -> " + recipientId + "] " + text);
      return { ok: true, mocked: true };
    }
    const res = await fetch(
      "https://graph.facebook.com/v19.0/" + pageId + "/messages?access_token=" + encodeURIComponent(token),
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

export async function sendDm(recipientId: string, text: string, opts?: SendOpts): Promise<SendResult> {
  return messenger.sendDm(recipientId, text, opts);
}
