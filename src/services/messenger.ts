import { graph, isInstagramToken } from "./meta.ts";
import { withinWindow } from "./policy.ts";

type SendResult = { state: "sent"; mid: string } | { state: "expired" | "suppressed" | "failed" };

export interface SendOpts {
  pageId: string;
  pageAccessToken: string;
  receivedAt: number;
  isCurrent: () => boolean;
  onAttempt: () => void;
  send?: (recipientId: string, text: string, opts: SendOpts) => Promise<SendResult>;
}

export async function sendDm(recipientId: string, text: string, opts: SendOpts): Promise<SendResult> {
  if (Buffer.byteLength(text) >= 1000) {
    let shortened = "";
    for (const char of text) {
      if (Buffer.byteLength(shortened + char) > 996) break;
      shortened += char;
    }
    text = shortened.trimEnd() + "…";
  }
  if (opts.send) return opts.send(recipientId, text, opts);
  if (!opts.pageId || !opts.pageAccessToken) return { state: "failed" };
  const path = isInstagramToken(opts.pageAccessToken) ? "me/messages" : opts.pageId + "/messages";
  if (!opts.isCurrent()) return { state: "suppressed" };
  if (!withinWindow(opts.receivedAt)) return { state: "expired" };
  opts.onAttempt();
  try {
    const result = await graph(path, opts.pageAccessToken, {
      recipient: { id: recipientId }, message: { text },
    });
    if (typeof result.message_id === "string" && result.message_id) return { state: "sent", mid: result.message_id };
  } catch {
    // A timeout can follow acceptance by Meta. Do not automatically resend.
  }
  return { state: "failed" };
}
