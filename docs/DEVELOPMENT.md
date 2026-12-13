# Developing WhatsApp Dots Agent

## Local development

Use Windows, Node.js 24.x and npm. Follow [SETUP.md](SETUP.md) for desktop installation and pairing. For a development checkout, run from the repository root in PowerShell.

```powershell
npm.cmd ci
npm.cmd start
```

The start script runs `src/service.js` in the foreground. Open [the console](http://127.0.0.1:3211/) manually. Only one service can own the port. Check the [operations skill](../.agents/skills/whatsapp-baileys/SKILL.md) before changing a running installation. Use a separate test checkout and synthetic fixtures for experiments.

There is no build or watch script. The server runs ES modules and serves browser assets directly. Reload the browser after client changes and restart the development service after server changes.

## Where to make changes

- `src/launch.mjs` and `src/service.js` handle installation checks and process lifecycle.
- `src/accounts/`, `src/baileys/` and `src/messages/` handle sockets, session state, contact sync and message normalization.
- `src/storage/` and `src/archive/` own persistence, search, exports, event capture and receiver execution.
- `src/http/` and `src/web/` contain routes and dashboard assets. The [CLI](../.agents/skills/whatsapp-baileys/scripts/whatsapp.mjs) consumes local API routes.
- `scripts/` contains Windows sign-in support and optional agent and speech helpers. `test/` contains Node test fixtures.

Preserve account scoping, opaque message references and existing authorization checks. Use bound SQL parameters and versioned schema changes. Escape user content in HTML. Keep CLI help aligned with parser options. See [DESIGN.md](DESIGN.md) for data ownership and queue behavior.

## Receiver contract

A dashboard receiver runs a fixed executable from the repository root without a shell. Quote paths containing spaces. Use `node.exe` or `python.exe` with a script argument. Batch files, shell pipelines and environment expansion are unsuitable. Only selected Windows, profile, temporary directory and PATH variables are forwarded.

The process receives one UTF-8 JSON object on stdin. An argument containing `{{event.file}}` also receives a temporary file path for the same JSON. Read it before exit. **Show payload** previews an example. See [event-ledger.js](../src/archive/event-ledger.js) for the exact shape.

- Version 1 includes `schemaVersion`, `eventId`, `eventType`, `occurredAt`, `account` and `data.message`. Message fields include `ref`, `chat`, `sender`, `direction`, `sentAt`, `text` and `attachments`. Some fields can be null.
- `message.received` and `message.sent` carry the message. `message.edited` adds `data.edit`, `message.reaction` adds `data.reaction` and `message.deleted` adds `data.deletion`.
- Exit zero for success. Successful stdout appears in **Run details** and does not send a reply. Keep stdout within 64 KiB. Use brief, sanitized stderr for failures. The service captures up to 2,048 diagnostic characters. Commands exceeding 60 minutes or the output limit can leave uncertain effects.

## Write a receiver

For a local example, save this as `scripts/inspect.mjs` and set **Command to run** to `node.exe scripts/inspect.mjs`.

```js
import { readFileSync } from 'node:fs'

const event = JSON.parse(readFileSync(0, 'utf8'))
if (event.schemaVersion !== 1) throw new Error('Unsupported event version')
const message = event.data.message
console.log(JSON.stringify({
    event: event.eventType,
    attachments: message.attachments?.length ?? 0,
}))
```

Try a synthetic event offline in PowerShell.

```powershell
'{"schemaVersion":1,"eventType":"message.received","data":{"message":{"attachments":[]}}}' | node.exe scripts/inspect.mjs
```

Expect `{"event":"message.received","attachments":0}`. For a receiver that writes or sends, deduplicate each action by event ID and check the destination before retrying.

## Integrate an agent

The [Codex runner](../scripts/run-agent/codex.mjs) passes a trusted prompt and the event file path to a signed-in `codex` executable on PATH. For example, create your own `scripts/review.md` instructing the agent to print a proposed reply only, then configure this command.

```text
node.exe scripts/run-agent/codex.mjs --prompt-file scripts/review.md --event-file {{event.file}} --reasoning-effort low
```

**The runner bypasses Codex approvals and sandboxing.** A prompt alone cannot enforce read-only execution. Restrict trusted senders and chats and use a constrained adapter when permissions must be enforced. For another agent, write an adapter that validates the envelope, shares only authorized fields, checks the result and implements explicit side effects. Never interpolate message content into a command line.

## Test and debug

```powershell
npm.cmd run check
npm.cmd test
node --test test/receivers.test.mjs
```

`check` syntax-checks selected entry points. The suite covers archive search and exports, dashboard routes, receivers and session recovery. Extend the nearest isolated fixture with synthetic messages and a fake socket. For UI changes, exercise the actual view with a dummy account.

Trace a missed trigger from **WhatsApp events** through filters, media status and queue age. For a failed process check **Run details**, executable resolution and the service's PATH. Confirm any send separately in **Outbox**.
