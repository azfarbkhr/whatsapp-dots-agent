# Application design

WhatsApp Dots Agent runs as a local Node.js 24 service. The browser and CLI share the same accounts, archive and automation worker. Closing the browser leaves the service running.

```text
Windows launcher → Node service ← browser dashboard / local CLI
                       │
             account manager ↔ Baileys ↔ WhatsApp
                       │
             SQLite archive + media cache
                       │
             event queue → local receiver process
```

## Console and control server

[The service](../src/service.js) reserves the loopback listener at `127.0.0.1:3211`. [Hono](../src/http/control-server.js) serves the dashboard, API and local media. Dashboard mutations use origin checks. The CLI uses installation-specific tokens for read, send and management operations. Keep the listener local.

The [dashboard](../src/web/index.html) uses plain JavaScript, CSS and Lucide icons. [api.js](../src/web/api.js) handles HTTP, [dashboard.js](../src/web/dashboard.js) coordinates navigation, search, pairing and receivers, and [workspace.js](../src/web/workspace.js) renders account and conversation views.

- **Accounts** provides account-specific navigation and connection actions. **Chats** keeps the conversation list beside the selected thread and composer.
- **Contacts** controls identity and media preferences. **Messages** and global search help locate a stored message and reopen its context.
- **Automations** defines rules. **WhatsApp events** shows payloads and execution attempts. **Application activity** tracks operations such as sync. **Outbox** tracks sends separately because a successful command alone cannot establish delivery.

## Storage and identity

[The store](../src/storage/store.js) opens `data/whatsapp.sqlite` using `better-sqlite3-multiple-ciphers` in SQLCipher mode. Windows DPAPI protects the database key for the current user. Setup stores the protected key in the Windows registry. During recovery, `.control/archive-key.dpapi` can hold the matching DPAPI-protected key for this installation. When present, this file takes precedence over the registry value. Keep it private and preserve it with the matching archive backup. Control credentials also live in `.control/`. Media and receiver-created files are outside database encryption. The [archive export page](http://127.0.0.1:3211/archive) writes plaintext exports, so choose a private destination.

- An account owns Baileys credentials and auth keys, contacts, phone and LID aliases, chats, group participants and history sync state. Aliases help resolve the same contact across WhatsApp address formats.
- Messages are identified by account, chat, message ID and participant. Reactions and receipts refer to that identity. [Search](../src/archive/search.js) exposes opaque message references so consumers can request context without reconstructing keys.
- Outbox entries associate a send request with an account, idempotency key, destination, status and provider ID. Repeated identical requests can return the existing entry.
- [Archive tables](../src/storage/archive-schema.js) hold events, versioned rules, runs and attempts, plus search indexing, exports and access records. [The event ledger](../src/archive/event-ledger.js) stores payload snapshots and receiver names for later inspection.

## WhatsApp and media

[AccountManager](../src/accounts/account-manager.js) maintains Baileys sockets with [persistent auth](../src/baileys/auth-store.js). It handles pairing, reconnects, contact updates, history batches, live messages and provider updates. History fills the archive without firing a new-message receiver for each historical row. Newly inserted live messages can produce incoming or sent events.

Attachment metadata stays with the message. Files are cached under `data/media/`. **Always Download** uses the contact's identity, including the sender for live incoming group messages. **Download on Request** defers retrieval. Concurrent downloads of the same message share work.

When incoming media is scheduled for automatic download, the worker waits for that attempt to settle. The snapshot records the resulting status, including failure. A receiver must check availability before using a local URL.

## Event processing

1. [Automation capture](../src/archive/automation.js) deduplicates events, snapshots the payload and matches enabled rules in a transaction. Each event and rule pair can have one run with multiple attempts.
2. Matching requires the account and event type, any selected chat and sender restrictions, and a case-sensitive prefix if configured. Incoming messages older than five minutes are ineligible.
3. [The worker](../src/archive/runtime.js) processes one receiver at a time. Queued work expires after five minutes measured from incoming message time or other event capture time. Limits of 1,000 waiting runs and 30 runs per rule per minute bound the backlog. A long command can cause later runs to expire.
4. The [receiver contract](DEVELOPMENT.md#receiver-contract) separates event data from executable arguments. Editing increments the rule version and cancels waiting runs. Pausing also cancels waiting runs.
5. Interrupted executions become uncertain because an external action may already have happened. The worker clears attempt output and diagnostics after about 24 hours. Durable effects need their own verification.
