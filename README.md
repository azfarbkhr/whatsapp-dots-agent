# WhatsApp Dots Agent

WhatsApp Dots Agent allows you to work with multiple WhatsApp accounts and automate recurring tasks. I built it on top of the [Baileys](https://github.com/WhiskeySockets/Baileys) project.

## What you can do

- Link whatsapp accounts, search stored conversations and inspect attachments using a browser UI.
- Send messages and check their status in the Outbox.
- Run a script when a message arrives, is sent, changes, gets a reaction or is deleted. I setup an example Codex script that passes your message + prompt to integrate AI. The starter examples use that integration.

See the [illustrated demo](docs/DEMO.md) for examples and expected results.

## Get started

1. Clone or extract the project. Follow the [setup guide](docs/SETUP.md) or ask your local agent to follow it.
2. With Node.js and npm installed, open **Start WhatsApp.cmd**. The launcher installs dependencies and opens the [local console](http://127.0.0.1:3211/).
3. Choose **Accounts → Add account**, scan the QR with your phone and wait for **Connected**.

Keep the PC online for live automations.

For more detail, see the [design](docs/DESIGN.md), [developer guide](docs/DEVELOPMENT.md) and [WhatsApp operations skill](.agents/skills/whatsapp-baileys/SKILL.md).
