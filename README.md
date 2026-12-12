# WhatsApp Dots Agent

Run multiple WhatsApp accounts on your Windows PC. The local console lets you search stored chats, manage contacts, request older messages, and download individual attachments. Each chat preview shows its latest stored message, and opening a chat takes you to the newest message.

Direct chats use saved contact names when WhatsApp supplies a matching contact or identity link. A contact synced later can name a chat already in the list. Chats with no name or matching phone number show **Unknown contact**.

## Console and automations

- **Accounts** starts pairing in a single dialog. Scan the code with WhatsApp on your phone. The account becomes visible when the linked session reaches Connected.
- **Messages** and global search use the stored history for your linked accounts. Contacts, groups, media and the Outbox are scoped to the account you choose.
- **Automations** runs local command receivers for subscribed WhatsApp events. Choose the account, chats and senders. Write a command with `{{event.file}}` to receive the saved JSON in a file, or read the JSON from stdin. **WhatsApp events** shows the payload and receiver results for each event.

The service listens on `127.0.0.1:3211` on the Windows PC.

Account credentials and history are stored in encrypted SQLite at `data/whatsapp.sqlite`. Cached attachments live in `data/media/`. Git ignores both the data folder and the private `.control/` folder.

Use the [WhatsApp CLI skill](.agents/skills/whatsapp-baileys/SKILL.md) from Codex or another local agent to control the service, manage linked accounts, page through messages and contacts, send messages, and configure command receivers.

Incoming attachments from contacts set to **Always Download** are downloaded before receivers run. Each event attachment includes its `status`, a local `url` for cached media, and a message `ref`. Use Chats to download a deferred attachment while the account is connected.

**Application activity** records operations by the console, sync service and integrations. **WhatsApp events** records the account events available to command receivers. Archive export and related legacy screens remain available from `/legacy`.

Pause rules to stop new matches and defer queued runs. Review failed and uncertain executions from Automations. A timeout or interrupted command can already have acted. The service records that outcome for review. Check the event run before retrying a command that may already have acted.

Execution history records timestamps, status and exit codes. To troubleshoot a trusted command, set `"diagnostics": true` in its rule. This stores up to 2,048 characters of stderr per attempt in the encrypted database for 24 hours. Programs can log sensitive data, so keep diagnostics off for routine use.

Run `npm.cmd test` for the isolated encrypted fixture tests. They use synthetic data and a fake WhatsApp socket. The fixture also measures search and context on 100,000 messages and exercises a resumed export above 50,000 rows.

## Start here

1. Extract the repository ZIP into a folder on your PC, or open your existing checkout.
2. To set it up with Claude Cowork, open Claude Desktop on this PC, give Cowork access to the project folder, and paste the prompt below. For manual setup, follow [SETUP.md](SETUP.md).

> Read SETUP.md and AGENTS.md in this folder. Follow SETUP.md to start WhatsApp Dots Agent on my Windows PC and open the local console. Ask me to add my account and scan the QR code myself, then check that the console shows Connected.

Use [SETUP.md](SETUP.md) for troubleshooting and the [WhatsApp skill](.agents/skills/whatsapp-baileys/SKILL.md) for console workflows.
