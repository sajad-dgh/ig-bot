import { graph, subscribe, isInstagramToken } from "./services/meta.ts";
import { defaultBusiness, defaultPersonality } from "./models/types.ts";

let token = (process.env.ACCESS_TOKEN || "").trim();
if (!token) throw new Error("Set ACCESS_TOKEN in ig-bot/.env");
const username = (process.env.INSTAGRAM_USERNAME || "penguin.132550").trim().replace(/^@/, "");
const configuredIgId = (process.env.INSTAGRAM_ACCOUNT_ID || "").trim();
const configuredPageId = (process.env.PAGE_ID || "").trim();
const check = process.argv.includes("--check");
const inspect = process.argv.includes("--inspect");
const store = check || inspect ? undefined : (await import("./models/store.ts")).store;
const instagramLogin = isInstagramToken(token);

function pruneStalePages(igId: string, keepPageId: string) {
  for (const existing of store!.getPages()) {
    if (String(existing.pageId) === keepPageId) continue;
    const sameAccount = String(existing.instagramAccountId || "") === igId;
    const staleEnvPage = !existing.instagramAccountId && configuredPageId && String(existing.pageId) === configuredPageId;
    if (sameAccount || staleEnvPage) store!.deletePage(existing.pageId);
  }
}

function registerProject(igId: string, pageId: string, pageAccessToken: string) {
  const projectId = "instagram:" + igId;
  if (!store!.getProject(projectId)) store!.setProject({
    id: projectId, name: "@" + username, character: "a friendly, concise Instagram assistant", catalog: [],
    personality: defaultPersonality, business: defaultBusiness,
  });
  store!.setPage({ pageId, pageAccessToken, instagramAccountId: igId, projectId });
}

async function subscribeMessages(targets: string[]) {
  let firstError: unknown;
  for (const target of targets) {
    try {
      await subscribe(target, token);
      return;
    } catch (error) {
      if (!firstError) firstError = error;
    }
  }
  throw firstError;
}

async function setupInstagramLogin() {
  if (configuredIgId && !/^\d+$/.test(configuredIgId)) {
    throw new Error("INSTAGRAM_ACCOUNT_ID must be the numeric Instagram professional account ID");
  }
  const account = await graph("me?fields=user_id,username", token);
  const igId = configuredIgId || String(account.user_id || account.id || "");
  if (!igId) throw new Error("Meta did not return an Instagram account ID for this token");
  if (String(account.username || "").toLowerCase() !== username.toLowerCase()) {
    throw new Error("Instagram token belongs to @" + (account.username || "unknown") + ", not @" + username);
  }
  if (configuredIgId && ![String(account.user_id || ""), String(account.id || "")].includes(configuredIgId)) {
    throw new Error("Instagram token identity does not match INSTAGRAM_ACCOUNT_ID " + configuredIgId);
  }
  if (check) {
    console.log("Instagram Login access check passed for @" + username + " (" + igId + ")");
    return;
  }
  await subscribeMessages([igId, "me"]);
  pruneStalePages(igId, igId);
  registerProject(igId, igId, token);
  console.log("Subscribed @" + username + " to messages via Instagram Login");
}

async function setupFacebookLogin() {
  let visible = 0, linked = 0, named = 0;
  const observe = (candidate: any) => {
    visible++;
    if (candidate?.instagram_business_account?.id) linked++;
    if (candidate?.instagram_business_account?.username) named++;
  };
  const fields = "id,instagram_business_account{id,username}";
  let page: any;
  try {
    page = await graph("me?fields=" + fields, token);
    observe(page);
  } catch (error) {
    if (!(error instanceof Error) || !/code 100,.*nonexisting field \(instagram_business_account\)/i.test(error.message)) throw error;
    let after: string | undefined;
    const seen = new Set<string>();
    do {
      const path = "me/accounts?fields=" + (check ? "" : "access_token,") + fields + (after ? "&after=" + encodeURIComponent(after) : "");
      const result = await graph(path, token);
      for (const candidate of result.data ?? []) observe(candidate);
      page = result.data?.find((candidate: any) => candidate.instagram_business_account?.username?.toLowerCase() === username.toLowerCase());
      if (page && check) break;
      if (page) {
        if (!page.access_token) throw new Error("Meta did not return a Facebook Page token for @" + username);
        break;
      }
      after = result.paging?.next && result.paging?.cursors?.after;
      if (after && seen.has(after)) throw new Error("Meta repeated its Page-list cursor");
      if (after) seen.add(after);
    } while (after);
  }
  const ig = page?.instagram_business_account;
  if (page?.id && ig?.id && ig.username?.toLowerCase() === username.toLowerCase()) {
    if (check) {
      console.log("Facebook Login access check passed for @" + username + " via Facebook Page " + page.id);
      return;
    }
    token = String(page.access_token);
    await subscribeMessages([String(page.id)]);
    pruneStalePages(String(ig.id), String(page.id));
    registerProject(String(ig.id), String(page.id), token);
    console.log("Subscribed @" + username + " to messages via Facebook Page " + page.id);
    return;
  }

  let directError = "";
  if (configuredIgId) {
    try {
      const account = await graph(configuredIgId + "?fields=id,username", token);
      if (String(account.id) === configuredIgId && String(account.username || "").toLowerCase() === username.toLowerCase()) {
        if (check) {
          console.log("Access check passed for @" + username + " via Instagram account " + configuredIgId);
          return;
        }
        try {
          await subscribeMessages([configuredIgId, "me"]);
        } catch (error) {
          console.warn("Subscription call failed; relying on the app-level Instagram webhook subscription: " + (error instanceof Error ? error.message : "unknown error"));
        }
        pruneStalePages(configuredIgId, configuredIgId);
        registerProject(configuredIgId, configuredIgId, token);
        console.log("Registered @" + username + " as Instagram account " + configuredIgId);
        return;
      }
      directError = "Instagram account " + configuredIgId + " returned @" + (account.username || "unknown");
    } catch (error) {
      directError = error instanceof Error ? error.message : "unknown error";
    }
  }

  const reason = !visible ? "No Facebook Pages visible and no direct access to Instagram account " + (configuredIgId || "(unset)")
    : !linked ? "No Instagram professional account visible on the accessible Page(s)"
    : !named ? "Instagram account ID visible but username unavailable"
    : "No visible Instagram username matches @" + username;
  throw new Error(reason + " [Pages seen: " + visible + ", Instagram IDs: " + linked + ", usernames: " + named +
    (directError ? ", direct lookup: " + directError : "") + "]");
}

async function inspectLogin() {
  console.log("detected flow: " + (instagramLogin ? "Instagram Login (IG token)" : "Facebook Login (non-IG token)"));
  console.log("configured instagram account: " + (configuredIgId || "(not set)"));
  if (process.env.META_APP_ID && process.env.META_APP_SECRET) {
    try {
      const appToken = process.env.META_APP_ID + "|" + process.env.META_APP_SECRET;
      const debug = (await graph("debug_token?input_token=" + encodeURIComponent(token), appToken)).data ?? {};
      console.log("valid: " + debug.is_valid + ", type: " + (debug.type || "unknown") + ", app: " + (debug.app_id || "unknown") + ", profile: " + (debug.profile_id || "unknown"));
      console.log("expires: " + (debug.expires_at ? new Date(debug.expires_at * 1000).toISOString() : "long-lived or unknown"));
      console.log("scopes: " + ((debug.scopes || []).join(" ") || "(none reported)"));
    } catch (error) {
      console.log("debug_token failed: " + (error instanceof Error ? error.message : "unknown error"));
    }
  } else {
    console.log("debug_token skipped: META_APP_ID or META_APP_SECRET not set");
  }
  if (instagramLogin) {
    const me = await graph("me?fields=user_id,username", token);
    console.log("instagram account: @" + (me.username || "unknown") + " (" + (me.user_id || me.id || "unknown") + ")");
    return;
  }
  try {
    const permissions = await graph("me/permissions", token);
    const granted = (permissions.data || []).filter((item: any) => item.status === "granted").map((item: any) => item.permission);
    console.log("granted: " + (granted.join(" ") || "(none)"));
  } catch (error) {
    console.log("me/permissions failed: " + (error instanceof Error ? error.message : "unknown error"));
  }
  try {
    const pages = await graph("me/accounts?fields=id,name,instagram_business_account{id,username}&limit=100", token);
    const rows = (pages.data || []).map((item: any) => item.id + " " + (item.name || "?") + " ig=" + (item.instagram_business_account?.username || "-"));
    console.log("pages visible: " + (rows.join(" | ") || "(none)"));
  } catch (error) {
    console.log("me/accounts failed: " + (error instanceof Error ? error.message : "unknown error"));
  }
  if (!configuredIgId) {
    console.log("hint: set INSTAGRAM_ACCOUNT_ID in ig-bot/.env to probe the Instagram account directly");
    return;
  }
  try {
    const account = await graph(configuredIgId + "?fields=id,username,name", token);
    console.log("instagram node: @" + (account.username || "unknown") + " (" + account.id + ") name=" + (account.name || "-"));
  } catch (error) {
    console.log("instagram node " + configuredIgId + " failed: " + (error instanceof Error ? error.message : "unknown error"));
  }
  try {
    const subscriptions = await graph(configuredIgId + "/subscribed_apps", token);
    const apps = (subscriptions.data || []).map((item: any) => item.name || item.id);
    console.log("instagram subscribed apps: " + (apps.join(" | ") || "(none)"));
  } catch (error) {
    console.log("subscribed_apps failed: " + (error instanceof Error ? error.message : "unknown error"));
  }
  try {
    const conversations = await graph(configuredIgId + "/conversations?platform=instagram&limit=1", token);
    console.log("messages readable: yes, sample conversations=" + (conversations.data || []).length);
  } catch (error) {
    console.log("conversations failed: " + (error instanceof Error ? error.message : "unknown error"));
  }
}

if (inspect) await inspectLogin();
else if (instagramLogin) await setupInstagramLogin();
else await setupFacebookLogin();
