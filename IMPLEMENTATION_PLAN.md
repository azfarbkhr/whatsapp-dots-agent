# WhatsApp Dots Agent implementation plan

Planning only · 12 December 2026 · Local Windows installation

## Recommendation

Keep one running Node.js service responsible for every linked account. Extend the local console into a searchable archive with bulk exports and a rule editor. A saved rule can match a WhatsApp event and launch a local executable with selected data and instructions.

The first useful automation is a trusted sender asking a question in one direct chat. The system should run one command, present its proposed reply with the original message, and send a quoted reply after approval. Prove this with a small test executable before connecting a real agent. No provider SDK, agent registry, model configuration or conversation orchestration belongs in the platform.

## Technical choices

| # | Option | Decision and trade-off |
|---|---|---|
| 1 | [Baileys](https://github.com/WhiskeySockets/Baileys) | Keep the existing linked-device implementation. It is unofficial, so protocol changes, account restrictions and incomplete data remain risks. Isolate provider-specific mapping in the account manager and test upgrades separately. |
| 2 | [Meta WhatsApp Cloud API](https://www.postman.com/meta/whatsapp-business-platform/collection/wlk6lh4/whatsapp-cloud-api) | Reconsider for a business-only deployment. Meta hosts this API and requires business assets. It would change the current personal linked-account setup and would require separate validation of history coverage. |
| 3 | [whatsapp-web.js](https://docs.wwebjs.dev/) | Another linked-device option. Its Puppeteer browser dependency adds runtime and session management work without solving the archive or automation gaps. |
| 4 | Local HTTP and events | The console and local API share one loopback listener. The service stores event delivery state and runs local command receivers. |
| 5 | [SQLite FTS5](https://sqlite.org/fts5.html) and SQLite jobs | Use the existing encrypted database. Verify FTS5 in the installed cipher build first. A single process can claim and resume jobs without Redis, a separate search server or a message broker. |

## Starting point in this checkout

| # | Existing component | What to change |
|---|---|---|
| 1 | [Service](src/service.js) and [launcher](src/launch.mjs) start a loopback server on 127.0.0.1 and restore configured accounts. | Add worker startup, shutdown and optional Windows sign-in startup. Keep one socket owner. |
| 2 | [Account manager](src/accounts/account-manager.js) handles history, incoming batches, edits, reactions, deletes, reconnects with backoff, individual media and a send outbox. | Classify live events before persistence, add quoted replies and bring reactions under the same outcome tracking as sends. |
| 3 | [Store](src/storage/store.js) uses encrypted SQLite, account-specific identities, LIKE search and a bounded export. | Add migrations, full-text search, durable jobs and full-key lookup. Record which messages are new before the existing upsert overwrites event type. |
| 4 | [Console and API](src/http/control-server.js) support account-specific reads, exports and actions. | Add a shared archive, export jobs, rules, run review and scoped integration access. |
| 5 | [WhatsApp skill](.agents/skills/whatsapp-baileys/SKILL.md) defines approval and privacy expectations. | Enforce them at the service boundary for new integrations. Update skill and setup instructions alongside each shipped feature. |

## Delivery sequence

Each phase should be independently demonstrable. The archive and automation work can proceed independently after phase 1. If agent integration is the immediate priority, deliver phases 1, 2, 4, 5 and 6 before bulk media.

### 1. Establish reliable identity and recovery

- Add versioned, transactional migrations and a restore rehearsal using a disposable encrypted fixture. Keep the existing database, Windows key protection and directory permissions. Verify the locked Baileys 7.0.0-rc14 behavior against fixtures before adopting examples from newer documentation.
- Carry the complete stored key through every operation — account ID, chat JID, message ID and participant JID, including the empty participant value. Resolve aliases within an account only. Use opaque message references in tools and recheck scope on lookup. Reject ambiguous targets.
- Keep connection and sync state separate. Show last connection, last received message, last sync batch, oldest and newest stored timestamps, last error, next reconnect and any outstanding history request. A completed batch does not prove complete history.
- Preserve bounded reconnect backoff with jitter. Stop on logout, flag repeated permanent errors for review and ignore callbacks from superseded sockets. Offer opt-in Windows Task Scheduler startup at user sign-in under the same Windows profile, with restart on failure and a single-instance check. The PC must be awake and online for live processing.
- Add automated tests with synthetic accounts and a fake socket, including reconnect, duplicate delivery, logout and recovery. Keep real pairing manual.

**Exit test.** Two accounts can contain identical chat and message IDs. Reconnecting one leaves the other connected. Restart preserves both archives. Logout prompts for pairing without a retry loop.

### 2. Build the archive and read-only tools

- Add an Archive page with an explicit account selector, including All authorized accounts. Search conversation titles, contacts and phone numbers alongside message text and captions. Filter by chat, sender, date range, direction and media type. Show account, chat, sender, time and match excerpt. Open surrounding messages in the existing conversation view.
- Build the FTS5 index in short batches within the encrypted database. Maintain it on insert, edit, deletion and account removal. Exclude deleted content from results, previews and exports. Keep name and partial-number lookup separate. Preserve a bounded literal substring search for partial words and as a fallback during indexing. Test English, Urdu, punctuation and phone numbers.
- Apply permitted account and chat filters in SQL before counting, ranking or paging. Use a stable cursor with timestamp and full key as tie-breakers. Return only public fields. Keep local search and reading usable offline.
- Share search and context logic between the console and the local HTTP API. Provide cursor pagination, small default limits and structured errors.


**Exit test.** A search across two accounts opens the correct source message. Account filters apply to counts, snippets and cursors. Editing or deleting a message updates search. Benchmark first-page and context latency on a synthetic 100,000-message archive and record the Windows hardware used.

### 3. Deliver bulk downloads with visible coverage

The current NDJSON endpoint defaults to 10,000 rows, caps at 50,000 and assembles the response in memory. Retain it for compatibility. Add an export job from the current archive selection.

1. Preview selected accounts, chats, date range, message count, locally available files and missing attachments. Default to stored messages only. Offer separate choices to include cached files, retrieve missing files or request older history. Show which choices need a connected account.
2. For requested backfill, fetch older pages per chat from the oldest known message. Wait for the matching sync response. Stop on the requested boundary, no progress, timeout or a configurable request budget. Record partial coverage and allow export of available data. [Baileys history sync](https://baileys.wiki/advanced/history-sync) describes initial batches and on-demand requests.
3. Freeze the selected message keys after backfill and record selection time. Stream bounded pages to numbered NDJSON parts in a chosen local folder, grouped by account. Include account identity on each row. Optional spreadsheet-safe CSV can follow. Recheck deletions and permissions before writing each part. This freezes membership, while later edits may change exported values.
4. Copy or retrieve selected media with low concurrency, safe generated filenames, disk-space checks and per-file progress. Preserve existing deferred-media defaults outside this job. Write temporary parts and atomically rename completed files. Resume from validated parts after interruption.
5. Provide pause, resume, cancel and retry-failed controls. Include a manifest with filters, actual time coverage, counts, skipped records, relative file references and failure reasons. Show that exported files are plaintext outside the encrypted store. Never include session data, raw provider records, keys or internal paths.

**Exit test.** Export over 50,000 messages across two accounts, interrupt midway and resume. Reconcile unique keys and manifest totals. An unavailable file produces a partial result with a retry option. New messages remain searchable during export.

### 4. Add event rules and a durable command runner

Start with incoming messages and account connection transitions. Add edits, reactions, deletions and sync completion once each has a tested identity and replay policy. Use the [Baileys event definitions](https://baileys.wiki/concepts/events) as the mapping reference.

- Process every item in a batch. For incoming messages require a first-seen inbound notify, excluding history, append, edits, own sends, broadcasts and protocol bookkeeping. A history-first duplicate remains searchable without triggering a later command. This conservative default can skip delayed messages delivered only as backfill. Offer manual review of missed messages. Avoid replaying an entire archive on reconnect.
- For connection events, emit only real state changes and debounce repeated disconnects. For future edits and reactions, identify distinct changes using the target, actor and provider revision or persisted state transition. Repeated identical updates should have no effect.
- In the same SQLite transaction as the source change, insert a uniquely keyed event and one run per matching rule, unique on event and stable rule ID. Save the rule version, selected input snapshot and stable run ID. Retain deduplication evidence independently of short-lived logs. No external process runs inside the transaction.
- In the console, support create, test, enable, pause and disable. Filter by account, chat, verified sender identity, group participant, message type, prefix and age. Show a sample payload and match reason without executing anything. Require an explicit local test to launch a command. Pause queued work when disabled and require review before resuming changed commands.

**Illustrative configuration** — fictional IDs and paths. The operator chooses the executable. This is a proposed contract.

```json
{
  "event": "message.received",
  "match": {
    "accountId": "work",
    "chatId": "trusted-direct-chat",
    "senderId": "trusted-sender",
    "prefix": "/ask ",
    "maxAgeSeconds": 300
  },
  "command": {
    "executable": "C:\\Tools\\assistant.exe",
    "args": ["--stdin"],
    "timeoutSeconds": 90
  },
  "fields": ["messageRef", "text", "sentAt"],
  "instructions": "Draft a brief answer to the question following /ask.",
  "result": "draft_reply",
  "retry": "manual"
}
```

**Command contract.** Write one UTF-8 JSON object containing schema version, event ID, run ID, event type, instructions and selected data to stdin, then close stdin. For CLIs expecting plain text, allow a fixed stdin template or an operator-owned wrapper. Support exit-status-only actions and plain stdout as a draft. Keep stderr separate. Use exit-status-only mode for commands that do not produce a draft.

- Use [Node child processes](https://nodejs.org/api/child_process.html) with an absolute executable, fixed argument array, controlled working directory, minimal environment and shell disabled. For Windows script shims use the actual runtime with a fixed script path. Message data must never determine the program, options, working directory or recipient. Bound output, enforce timeout and verify descendant cleanup on Windows.
- Begin with one asynchronous worker, FIFO within a chat, bounded backlog and per-rule rate limits. Expire stale requests before launch. Keep slow commands and large file operations off the socket callback path. A paused or overloaded queue must be visible.
- Track queued, running, retry scheduled, succeeded, failed, expired, cancelled and uncertain runs. Persist attempt number, timestamps, next attempt, exit code and redacted error. Retry known pre-launch transient failures with backoff. Permit bounded retries after launch only for explicitly idempotent commands using the same run ID. An interrupted process may already have acted. Mark it uncertain for review.

**Exit test.** Replay a batch via notify, append and restart. Only one run per matching rule exists. Quotes, newlines, Unicode and shell characters arrive unchanged. A hung command times out without stopping message capture. A crash after launch cannot silently repeat an external action.

### 5. Close the reply and reaction loop

- Provide direct send, quoted reply and reaction in the local console. Resolve quoted replies and reactions from the stored original key, including group participant. Derive account and destination from the message reference. A new outbound message requires an authorized account and exact recipient.
- Use the local draft approval inbox for commands configured to return proposed replies. The operator reviews the account, destination, source message and exact draft text before dispatch. Follow the [WhatsApp skill](.agents/skills/whatsapp-baileys/SKILL.md) for authorization when acting for the user.
- Route approved actions through a shared outbox. Extend existing send idempotency to quoted replies and reactions. Reject reuse of a key with different content. Return a proposal or action ID for status lookup. Distinguish provider acceptance from delivery. Require a provider message ID for confirmed send success. Keep uncertain outcomes visible and require separate authorization for a retry.

**Exit test.** A trusted inbound question produces one reviewable draft. Approval sends one quoted reply to the original chat. Rejection sends nothing. A repeated action with the same request ID returns the existing result. Own replies cannot retrigger the rule.

### 6. Operational review and rollout

- Extend the dashboard with sync gaps, queue depth, oldest pending run, failed downloads, recent failures and uncertain sends. Link event → rule version → attempts → proposal → outbox result. Give every grid a numbered or ID first column. Include pause-all and filtered retry controls.
- Keep logs metadata-only by default. Store pending payloads and drafts in the encrypted database, purge them after their review window and keep diagnostic output opt-in, truncated and short-lived. On account removal cancel its work, revoke access and clear indexes, queued data and cached media. Explain separately exported copies remain.
- Treat all message content as untrusted, including forwarded text. Require explicit trusted sources for task execution. An allowlisted sender alone cannot make agent tool use safe. Restrict the external agent's own capabilities and disclose when selected text may leave the PC. A command running as the same Windows user can access that user's files. For untrusted programs use OS isolation before granting access.
- Run a synthetic soak test with two accounts, a large export, a slow command, simulated disconnects, process restarts and disk pressure. Then enable one dry-run rule and finally one approved reply in a designated test chat. Verify disable and rollback before enabling more accounts.

## Release boundary

The first release is complete when the owner can find and export stored conversations across accounts, configure an external command entirely in the console, inspect every execution and approve a response through the same local service. No public endpoint, cloud dependency for the platform itself, agent-specific integration, workflow designer or separate infrastructure is required. External agents may have their own connectivity requirements.

Two limits should stay visible throughout the product. WhatsApp controls which historical messages and attachments are available. SQLite can prevent duplicate scheduling, but an arbitrary external command cannot guarantee exactly-once effects across a crash without cooperation from that command.
