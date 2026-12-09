import { graph } from "./meta.ts";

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
    if (!opts.pageId || !opts.pageAccessToken) throw new Error("Missing linked Page credentials");
    if (Buffer.byteLength(text) >= 1000) {
      let shortened = "";
      for (const char of text) {
        if (Buffer.byteLength(shortened + char) > 996) break;
        shortened += char;
      }
      text = shortened.trimEnd() + "…";
    }
    const result = await graph(opts.pageId + "/messages", opts.pageAccessToken, {
      recipient: { id: recipientId }, message: { text },
    });
    if (!result.message_id) throw new Error("Meta did not confirm delivery to the Send API");
    return { ok: true };
  }
}

export const messenger = new MetaMessenger();
export const sendDm = messenger.sendDm.bind(messenger);
