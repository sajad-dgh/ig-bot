# Instagram DM bot

The launcher detects the account route from `ACCESS_TOKEN`. Instagram Login tokens (`IG…`) use `graph.instagram.com` with `INSTAGRAM_ACCOUNT_ID`. Facebook Login tokens (`EAA…`) use `graph.facebook.com`, either through the linked Facebook Page when one is visible, or directly through the Instagram account id (`INSTAGRAM_ACCOUNT_ID`) for system-user and Business Manager tokens that have `instagram_basic` and `instagram_manage_messages` but no visible Pages. Every route stores the Instagram professional account ID, subscribes it to `messages`, and sends the AI reply to the original sender.

Run `node --env-file=.env src/subscribe.ts --inspect` to see, without printing the token, the token type, granted scopes, visible Pages, whether the Instagram node is reachable, and whether messages are readable. `--check` and `--inspect` do not import or open the writable database store; their Meta requests are read-only.

On this host, run `bash start-penguin.sh` from `/root/sajad-workspace`. It ignores stale shell copies of the token, verifies the token against Meta, subscribes the account, starts the backend, and waits for `http://localhost:3001/health`. Use it instead of the branch-switching `start-mode.sh`. At 6ft.ir, route HTTPS GET and POST for `/webhook/instagram` to port 3001 with the body and signature header intact; `/auth/meta/callback` is only for OAuth.

1. Pick one login flow. For Instagram Login, generate the token in **API setup with Instagram Login** and grant `instagram_business_basic` and `instagram_business_manage_messages`. For Facebook Login, link the professional account to a Facebook Page, grant `instagram_basic`, `instagram_manage_messages`, `pages_read_engagement`, `pages_show_list` and `pages_manage_metadata`, and use a token for the Facebook user who manages that Page. Enable access to Instagram messages from connected tools either way.
2. Use Node 24+ and put `OPENAI_API_KEY`, `ACCESS_TOKEN` (the Page token), `VERIFY_TOKEN` (a private value you choose), and `META_APP_SECRET` (from the Facebook app's Basic settings) in `/root/sajad-workspace/ig-bot/.env`. The bot reads `OPENAI_API_KEY` server-side; never put it in the dashboard `.env`, a `VITE_*` variable, or browser code. Dashboard profile-write endpoints additionally require a strong private `ADMIN_TOKEN`; live AI preview is non-persisting and rate-limited, so it works without that token. No package installation is required to run. The default OpenAI model is `gpt-4o-mini`; set `OPENAI_MODEL` to override.
3. From the project directory, run `node --env-file=.env src/index.ts`. Expose port 3001 (or `PORT`) through a public HTTPS host or tunnel. In Meta's dashboard, verify the callback `https://YOUR-HOST/webhook/instagram` with the same `VERIFY_TOKEN` and subscribe to **messages** on the **Instagram** webhook object.
4. Rerun `node --env-file=.env src/subscribe.ts --check` after rotating the token. It is read-only and prints which flow the token belongs to; drop `--check` to store the account and subscribe it to messages. The bot and the subscription command must use the same `DB_PATH` (default: `ig-bot.db` in the current directory). Existing databases require the separate migration/recovery opt-in below before the normal subscription command opens them.
5. In development mode, use a **different account with an accepted app role** to send a new text DM such as “Hello” to @penguin.132550. Look for the reply in that same conversation. The dashboard's sample webhook does not prove delivery to an Instagram user.

## Zernio v2 (opt-in)

Meta remains the default provider. Zernio is enabled only when `INSTAGRAM_PROVIDER=zernio` is set on the backend and `VITE_INSTAGRAM_PROVIDER=zernio` is set when building the dashboard. The backend keeps all provider keys, OAuth verification, webhook verification and message writes server-side. The Zernio inbox APIs are `GET /api/zernio/conversations`, `GET /api/zernio/conversations/{conversationId}/messages?accountId=…`, and `POST /api/zernio/conversations/{conversationId}/messages` with `{ "accountId": "…", "message": "…" }` plus a stable UUID `Idempotency-Key`. The API checks project ownership and a recent incoming message before sending.

Required backend environment:

| Variable | Purpose |
| --- | --- |
| `ZERNIO_API_KEY` | Server-only API v2 bearer credential. Never set a `VITE_` equivalent. |
| `ZERNIO_WEBHOOK_SECRET` | `whsec_…` signing secret returned by the v2 webhook create endpoint. |
| `INSTAGRAM_PROVIDER` | `meta` (default) or `zernio`; controls which webhook worker can send replies. |
| `ZERNIO_DASHBOARD_ORIGIN` | Optional exact HTTPS origin for the SPA and OAuth return. Defaults to `PUBLIC_BASE_URL`; HTTP localhost is allowed only for local development. |
| `ADMIN_TOKEN` | Existing backend operator credential; server-side only, for optional administrator project invitations. |
| `PUBLIC_BASE_URL` | Existing trusted HTTPS origin; Zernio webhook URL is this origin plus `/api/webhooks/zernio`. |
| `AUTH_DEMO_MODE` | Optional `true` forces the dummy-code login (`12345`); `false` disables it. If omitted, demo login is automatically enabled when real SMS OTP credentials are incomplete. It accepts any valid Iranian phone number. |
| `AUTH_OTP_SECRET` | Optional for demo mode. For real OTP mode, a stable secret of at least 32 characters for OTP and IP-rate-limit hashes. |
| `KAVENEGAR_API_KEY` | Optional backend-only Kavenegar VerifyLookup key for real SMS OTP mode. |
| `KAVENEGAR_OTP_TEMPLATE` | Optional approved Kavenegar verification template containing the `%token` placeholder. |
| `TRUST_PROXY_HEADERS` | Set to `1` only when a trusted reverse proxy overwrites `X-Forwarded-For`; enables client-IP throttling behind that proxy. |

Configure the Zernio workspace and webhook before enabling the feature:

1. Back up the SQLite database and prepare the normal rollback procedure. The migration below only creates new tables; no deployment or destructive schema operation is performed by this change.
2. Create one v2 endpoint once, with a fresh UUID idempotency key (generate it once with `uuidgen` and reuse it if the create call needs retrying). Subscribe only to the events handled here. Protect the response because it contains the signing secret:

   ```sh
   curl -X POST 'https://api.zernio.com/v2/webhooks' \
     -H "Authorization: Bearer $ZERNIO_API_KEY" \
     -H 'Content-Type: application/json' \
     -H "Idempotency-Key: $WEBHOOK_CREATE_IDEMPOTENCY_KEY" \
     -d '{"name":"6ft Instagram inbox","url":"https://6ft.ir/api/webhooks/zernio","events":["message.received","message.sent","message.failed","account.connected","account.disconnected"]}'
   ```

3. Store the returned `secret` as `ZERNIO_WEBHOOK_SECRET` in the backend service secret store. Do not paste it into the dashboard build or logs. Verify the created endpoint reports `payloadVersion: 2`.
4. For a private demo, no SMS credentials are needed. The dummy-code mode is selected automatically when any of the real OTP settings are missing; backend `AUTH_DEMO_MODE=true` forces it, while `AUTH_DEMO_MODE=false` disables it. Set `INSTAGRAM_PROVIDER=zernio` and frontend `VITE_USE_MOCK_API=true`, `VITE_USE_BOT_CONFIG_API=true`, `VITE_INSTAGRAM_PROVIDER=zernio`. The Persian login page displays the fixed demo code `12345`; it sends no SMS. Successful demo login creates a real HttpOnly backend session and server-owned project, so the Zernio OAuth callback is still bound to that session/project. This mode is not customer authentication and must not be used on a public production deployment; anyone who knows the code can create a demo project.
5. Customers in demo mode can proceed directly from the dashboard to **Connect Instagram** and authorize any account through Zernio OAuth. If an administrator needs the verified phone bound to an existing project, they can optionally call `POST /api/auth/invitations` with `Authorization: Bearer $ADMIN_TOKEN` and JSON `{ "phoneNumber": "09…", "projectId": "…" }`. The project ID is accepted only on this administrator endpoint; the browser never uses it as proof of identity. The legacy project-bound Zernio access-code route remains an optional administrator fallback.
6. Set the backend provider flag to `zernio` only in the opt-in test environment and build the dashboard with `VITE_INSTAGRAM_PROVIDER=zernio`. The dashboard uses same-origin `/api` requests and the HttpOnly customer session, with a SPA fallback for `/instagram?provider=zernio`. Test connect, reconnect, disconnect, inbox history and sending within Instagram's 24-hour messaging window. Send signed webhook test/sample events and confirm they are acknowledged but never cause AI replies. Monitor Zernio delivery logs and backend event states. Only after this end-to-end check, keep/set `INSTAGRAM_PROVIDER=zernio`; rollback to Meta by setting it to `meta` and rebuilding the frontend with `VITE_INSTAGRAM_PROVIDER=meta`.

`ADMIN_TOKEN` and `ZERNIO_API_KEY` are backend/operator credentials only. The customer dashboard no longer asks for or sends an admin bearer token; business, personality, settings, page-list and connection requests use the HttpOnly customer session, with the server deriving and enforcing the project scope.

Additive SQLite tables are created with `CREATE TABLE IF NOT EXISTS` for customer accounts, phone-to-project invitations, hashed OTP challenges and rate limits, opaque login sessions, Zernio profiles/accounts/pending OAuth, API idempotency records, optional Zernio access-code sessions, manual-send outcome fences, webhook events and inbox metadata. The auth migration adds an `is_demo` flag to its new session table if needed; the webhook worker adds nullable `event_id` and `send_attempted` columns only to its newly introduced tables. No existing application table is dropped or rewritten. As with current startup behavior, an existing database is not opened without the explicit `ALLOW_EXISTING_DB_MIGRATIONS=1` approval; take and verify a backup before using that existing safety gate. `ALLOW_EXISTING_DB_CLEANUP=1` remains a separate opt-in for retention cleanup on existing databases.

If no reply arrives, check the dashboard's webhook deliveries and the server logs. HTTP 403 on POST means the webhook signature didn't match the configured app secret. “Ignoring unregistered or ambiguous Instagram account” means the subscription command and bot need to use the same account and database, with an unambiguous account registration. Processing failures before a Send API attempt retry up to five times within the messaging window; an attempted send is not retried because Meta might already have accepted it. A successful Send API call means Meta accepted the message; it does not prove the recipient read it. Run one bot worker per database. Keep the database private: it contains the Page token and conversation history. Admin endpoints are disabled unless you set `ADMIN_TOKEN` and supply it as a bearer token; the non-persisting preview endpoint is separately rate-limited and does not require it.

## Meta app review material

Public HTTPS pages the dashboard needs, all routed to the backend by `Caddyfile`:

| App setting | URL |
| --- | --- |
| Privacy policy URL | `https://6ft.ir/privacy` |
| Terms of service URL | `https://6ft.ir/terms` |
| Data deletion instructions URL | `https://6ft.ir/data-deletion` |
| Data deletion callback URL | `https://6ft.ir/data-deletion` (POST, receives `signed_request`) |
| Webhook callback URL | `https://6ft.ir/webhook/instagram` |
| OAuth redirect URI | `https://6ft.ir/auth/meta/callback` |

Set `CONTACT_EMAIL=sajad.dgh75@gmail.com` in the service's environment and monitor it. The privacy, terms and deletion pages show this public address. Set `PUBLIC_BASE_URL=https://6ft.ir` to the trusted HTTPS origin used for deletion status links, not a request header or URL path. Verify all three public pages are reachable and that the proxy forwards the `POST /data-deletion` body unchanged and serves its `/data-deletion/status/…` links. These setup steps are not part of the local test suite.

## Privacy and operations

| Environment variable | Default | Effect |
| --- | --- | --- |
| `DM_RETENTION_DAYS` | `30` | Ages out individual history messages, inactive chat content and checkout records. Open handoff and opt-out flags remain until closed, resumed or deleted. |
| `INBOX_RETENTION_HOURS` | `48` | Ages out durable delivery/dedupe rows; cannot be configured below 24. Finished rows are cleared of text earlier. |
| `DELETION_REQUEST_RETENTION_DAYS` | `90` | Removes Meta callback receipts and unresolved IDs after this many days from submission. |
| `CLEANUP_INTERVAL_MINUTES` | `15` | On a new database, cleanup runs on bot startup and at this interval. Existing databases require the separate cleanup opt-in below. |
| `DATA_FINGERPRINT_SECRET` | `META_APP_SECRET` | Key for deletion/unsend replay fences and callback dedupe. Set a stable independent secret before first use; do not log it. Changing it invalidates existing fingerprints. |
| `ALLOW_EXISTING_DB_MIGRATIONS` | unset | Must be exactly `1` to open an existing database. Authorizes schema migration and legacy recovery writes; without it startup refuses before SQLite open, PRAGMAs, migration or recovery SQL. |
| `ALLOW_EXISTING_DB_CLEANUP` | unset | Must be exactly `1` separately to run retention cleanup on an existing database. Without it, startup and periodic cleanup are both skipped even if migration/recovery is authorized. |

Existing-database migration/recovery and retention cleanup are independent approvals. Do not set either opt-in without explicit authorization for that database and the reviewed backup/restore plan. Newly created databases and `:memory:` databases initialize normally without these flags; an existing file, WAL file or SHM file is treated as an existing database.

Automation requires Meta's signed raw webhook body and an integer millisecond timestamp that is not in the future and is strictly less than 24 hours old. The bot checks again immediately before sending, including after AI work. It deduplicates by receiving Instagram account and message ID, including Page aliases. Incoming and outgoing unsend events remove the matching message ID in that account and suppress replays. Unsend cannot undo provider processing or already delivered replies.

### Deletion

- **Verified DM:** The sender sends `delete my data` from the chat they want removed. The signed Instagram webhook supplies the receiving account and Instagram-scoped sender. The bot removes the local inbox, conversation, cart and checkout data for that pair even if the chat is paused, without a DM acknowledgement. A 24-hour replay fence prevents earlier events from recreating the data. A fresh DM sent afterwards can start a new chat.
- **Meta callback:** The signed app-scoped Meta `user_id` is not an Instagram DM sender ID. The callback creates a pending receipt, including when the two IDs happen to have identical digits. A repeated delivery of the same signed payload returns the same receipt while it is retained. The public status link does not expose the subject or the chat.
- **Manual verification:** Monitor the support mailbox and authenticated `GET /api/deletion-requests` before receipts expire. Verify control of the affected chat through the native Instagram inbox (for example, have the requester respond to a fresh challenge from that chat) before attributing records to them. Do not accept a displayed username, emailed ID, public receipt link or numeric equality alone as proof. Confirm the Meta request corresponds to that requester before linking its receipt; if that link cannot be established, keep it pending and direct the user to the verified DM command. Never ask for credentials.
- **Resolution:** `POST /api/deletion-requests/{code}/resolve` with JSON `{"verified":true,"account":"<Instagram professional account ID>","sender":"<Instagram-scoped sender ID>"}` once the association is verified. A verified absence can instead be closed with `{"verified":true,"noMatchingRecords":true}`. `verified` is the operator's attestation, not an identity lookup. The subject ID is removed on closure. Do not use the absence option just because the Meta ID did not match a DM ID.
- **Older data:** Project-only history is not attributed to an account automatically, and pre-upgrade inbox work is expired and redacted rather than sent using untrusted timestamps. Once an operator has independently verified an exact legacy row belongs to the same sender and account, include `"legacyConversationId":"<exact legacy ID>"` in the scoped resolution request to purge that row and its checkouts. Otherwise it remains subject to local retention. Review any migrated pending deletion receipts and pre-existing pauses before launch. Deletion from the active store does not erase Meta's native inbox, provider copies or older snapshots; apply the operating backup retention policy and protect access to backups.

### Human handoff

`human` pauses automation and creates a durable handoff visible in `GET /api/handoffs`. The operator must monitor that queue and the native Instagram or Meta Business Suite inbox, identify the thread for the given receiving account and sender, and reply there manually. This does not transfer Conversation Routing ownership, send push notifications, or send a tagged human-agent reply. When the team is ready to return future messages to automation, call `POST /api/handoffs/{account}/{sender}/resolve`; this does not send any message. `stop` separately turns off automated replies until `start` or a verified deletion clears the chat state.

## Local verification

Run `npm test` and `npm run typecheck` on Node 24+. The regression suite uses a disposable SQLite database, seeds a pre-upgrade schema, invokes the HTTP handler in-process, and stubs every OpenAI and Meta request. It does not read `.env`, start a listener, or test live delivery. Before authorizing rollout, configure the callback/contact and assign operators to review deletion and handoff queues. Validate a fresh real-account DM, `human`, and a signed Meta deletion callback only in an approved testing window.
