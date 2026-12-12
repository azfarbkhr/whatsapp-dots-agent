# WhatsApp Dots Agent

WhatsApp Dots Agent is a local Windows console built on [Baileys](https://github.com/WhiskeySockets/Baileys). Baileys gave me APIs for accessing WhatsApp programmatically. I built this console on top so I could see incoming messages, find the direct chats and groups I was working with, and set up automations without writing each WhatsApp integration from scratch.

I originally set out to build a bot-style agent. The project is still at the console and automation stage. Its core feature is the **command receiver**, which runs a local program when a WhatsApp event matches a rule you configure. You can connect an external agent by writing a receiver script for it.

The screenshots below show the actual console with a synthetic account, chats, and messages.

## How automations work

1. Open **Automations → Add receiver** and select a linked WhatsApp account and the events to listen for, such as **Message received**.
2. Use **Chat and sender filters** to limit where the rule applies. **Message starts with** matches a case-sensitive prefix, so `/guide please` matches `/guide`, while `Please send /guide` does not.
3. Set **Command to run**. The service runs the command from the project directory and sends event JSON on stdin. Put `{{event.file}}` in the command if your script takes a JSON file instead.
4. Save and enable the receiver. Each command has up to 90 seconds to finish. Use **WhatsApp events** to inspect the event payload and the receiver's result. If your script sends a message, check the **Outbox** for the send status.

## Example 1. Reply with a link when someone asks for a guide

Share your WhatsApp number and tell people to send `/guide`. When a message starts with that phrase, the receiver sends a fixed link back to the same chat.

1. Save the script below as `reply-guide.mjs` in the project folder and replace the example URL with your own.
2. Add a receiver named **Send the guide link**. Select your linked account, choose **Message received**, and enter `/guide` in **Message starts with**. Select a test chat first. Leave chat and sender filters empty when you're ready to accept requests across the account. The example script replies only in direct chats.
3. Enter `node.exe reply-guide.mjs {{event.file}}` as the command. Save and enable the receiver, then send `/guide` from another WhatsApp account.

```js
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const event = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const message = event.data.message

if (event.eventType === 'message.received' && message.chat?.type === 'direct'
    && message.text?.startsWith('/guide')) {
    const output = execFileSync(process.execPath, [
        '.agents/skills/whatsapp-baileys/scripts/whatsapp.mjs',
        'send', '--account', event.account.id, '--chat', message.chat.id,
        '--text', 'Here’s the guide: https://example.com/getting-started',
        '--request-id', `guide-${event.eventId}`,
    ], { encoding: 'utf8' })

    if (JSON.parse(output).status !== 'sent') {
        throw new Error('Reply was not confirmed. Check the Outbox.')
    }
}
```

The request ID is tied to the triggering event so rerunning the same event reuses the same send request.

![Receiver editor showing the demo account, Guide requests chat, /guide prefix, and reply command](docs/screenshots/guide-receiver.png)

![Chats console showing an incoming /guide request and the outgoing guide link](docs/screenshots/guide-chat.png)

## Example 2. Send a request to your agent from a WhatsApp group

Create a WhatsApp group called **Project Workshop**, add the account linked to Dots Agent, and invite the people you want to collaborate with. Have a participant send `/agent Draft a release note for the CSV export improvement.`

1. Add a receiver for the linked account and select **Project Workshop** in the chat filter. Choose **Message received** for requests from other group members. If you also want to send requests from the linked account's phone, select **Message sent** as well.
2. Set **Message starts with** to `/agent ` with a trailing space. Use the sender filter to limit the rule to people you trust to submit requests.
3. Point the receiver at your own adapter, for example `node.exe group-agent.mjs {{event.file}}`. The adapter reads `event.data.message.text`, removes the prefix, and passes the remaining text as input to your Codex, Claude Code, or Antigravity setup. Use a scoped agent workspace and pass the message as data.
4. To return a result to the group, have the adapter call the WhatsApp CLI's `send` command with `event.account.id` and `event.data.message.chat.id`. Use a stable request ID based on `event.eventId` and start the reply with text such as `Release note draft` so it falls outside the trigger prefix.

The screenshot shows a simulated agent response. The adapter and agent setup are yours to supply. The [WhatsApp CLI skill](.agents/skills/whatsapp-baileys/SKILL.md) documents the send command and receiver settings.

![Chats console showing a Project Workshop group request and a simulated release-note response](docs/screenshots/project-workshop.png)

## Start on Windows

1. Clone the repository or extract a source ZIP.
2. Follow [SETUP.md](SETUP.md) to start the service and open the console at [127.0.0.1:3211](http://127.0.0.1:3211/).
3. Open **Accounts**, choose **Add account**, and scan the QR code with WhatsApp on your phone. Wait for the console to show **Connected**.

You can also open the project folder in Claude Cowork and use this prompt.

> Read SETUP.md and AGENTS.md in this folder. Follow SETUP.md to start WhatsApp Dots Agent on my Windows PC and open the local console. Ask me to add my account and scan the QR code myself, then check that the console shows Connected.

## Console and local data

- **Chats** shows each conversation's latest stored message and opens at the newest message. **Messages** and global search let you search stored history. Contacts, groups, media, and the Outbox are scoped to the selected account.
- Direct chats use saved contact names when WhatsApp supplies a matching contact or identity link. If neither a name nor a matching phone number is available, the chat shows **Unknown contact**.
- Contacts set to **Always Download** have incoming attachments downloaded before receivers run. Attachment data in an event includes the download status, the local URL for cached media, and a message reference. Use **Chats** to download deferred attachments while the account is connected.
- **Application activity** records console, sync, and integration operations. **WhatsApp events** records the events available to receivers. Archive exports are available at `/legacy`.
- Account credentials and message history are stored in encrypted SQLite at `data/whatsapp.sqlite`. Cached attachments are stored in `data/media/`. Git ignores the data folder and the private `.control/` folder.

Pause a receiver to stop new matches and cancel queued runs. Review failed and uncertain executions before retrying. A command that timed out or was interrupted may already have acted.

Run `npm.cmd test` to exercise the isolated encrypted fixture tests with synthetic data and a fake WhatsApp socket. The suite also measures search and message context on 100,000 messages and tests a resumed export above 50,000 rows.
