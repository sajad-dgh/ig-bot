import { store } from "./models/store.ts";
import { graph, subscribe } from "./services/meta.ts";

const token = process.env.ACCESS_TOKEN;
if (!token) throw new Error("Set ACCESS_TOKEN to the linked Facebook Page access token");
const page = await graph("me?fields=id,instagram_business_account{id,username}", token);
const ig = page.instagram_business_account;
const username = process.env.INSTAGRAM_USERNAME || "penguin.132550";
if (!page.id || !ig?.id || ig.username?.toLowerCase() !== username.toLowerCase()) {
  throw new Error("Page token does not identify the linked professional account for @" + username);
}
const projectId = "instagram:" + ig.id;
if (!store.getProject(projectId)) store.setProject({
  id: projectId, name: "@" + username, character: "a friendly, concise Instagram assistant", catalog: [],
});
store.setPage({ pageId: page.id, pageAccessToken: token, instagramAccountId: ig.id, projectId });
await subscribe(page.id, token);
console.log("Subscribed @" + username + " to messages");
