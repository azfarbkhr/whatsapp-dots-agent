# A walkthrough of WhatsApp Dots Agent

This walkthrough uses fictional accounts and conversations. The starter screenshots show sample inputs and results.

## Connect and explore

1. After [setup](SETUP.md), open **Accounts → Add account**, enter a unique name and select **Continue to QR code**. On your phone open **Linked Devices → Link a Device** and scan. Wait for **Connected**.
2. Use the account's **More actions** menu to sync contacts or reconnect. Add another account with a distinct name to keep work and personal conversations separate.
3. Open **Chats** and select **Project Workshop**. The list shows the latest message. The thread shows Jordan's update about CSV exports and Maya's request for a release note.

![Accounts page with three fictional WhatsApp accounts](screenshots/feature-demo/01-accounts.png)

![Project Workshop group with a CSV export update and a request for release notes](screenshots/project-workshop.png)

Try **Search in conversation** with `CSV`. Use **Search messages** (Ctrl+K) to find the same discussion across stored history. Open **Messages** to review individual records and **Contacts** to find a sender.

For a contact set to **Download on Request**, open an attachment in **Chats** while connected to retrieve it. Choose **Always Download** in Contacts to cache future incoming attachments from that person automatically.

## Create an automation

Open **Automations → Add receiver**. Choose a starter or enter a local command. Select the account and events, then scope the receiver to the chats and senders you want. Use **Show payload** to preview what the command receives.

Save the receiver and select **Enable** after reviewing its settings. Check **WhatsApp events → Run details** for the result and **Outbox** for any sends. Use **Pause** to cancel waiting runs.

![Automations page with enabled and paused receivers](screenshots/feature-demo/07-automations.png)

## Starter examples

1. Open **Automations → Add receiver** and select a card under **Starter examples**.
2. Choose the WhatsApp account and test chat. Review the prefilled command, message prefix, and subscribed events. Choose specific senders if needed. Empty filters apply broadly.
3. Save and enable the receiver, then send the example input in the selected chat.

![Add receiver dialog showing the three starter cards](screenshots/starter-examples/select-starter.png)

**All three prompts can send messages.** The [runner](DEVELOPMENT.md#integrate-an-agent) requires a signed-in Codex CLI on PATH and bypasses approvals and sandboxing. Check that the runner and [prompt files](../scripts/run-agent/prompts) are present. Voice processing uses `uv` and the [speech helper](../.agents/skills/whatsapp-baileys/SKILL.md#inspect-attachments-and-speech).

### Record an invoice

Capture key invoice details from WhatsApp in a local Excel workbook.

- **Example input.** In **Studio Finance**, send the Beacon Print Co. invoice photo with the caption `/invoice Record this under Riverside Launch.`
- **Example output.** A row is added to the workbook and the same chat receives a confirmation.

> Recorded Beacon Print Co. invoice BP-1048, dated 13 December 2026, for USD 486.00 in printing and signage.

![Studio Finance chat showing the invoice photo, its /invoice caption and the confirmation](screenshots/starter-examples/invoice-chat.png)

### Summarize the conversation

- **Example input.** Send `/summary` in **Riverside Launch** after the team has discussed gallery access, vinyl delivery and the crew list.
- **Example output.** The group receives a summary of the preceding 24 hours.

> **Last 24 hours**
>
> - Maya will meet the installation team at the loading bay at 8:30 AM Tuesday.
> - The vinyl arrives Monday by 4 PM. Daniel will check it against the approved artwork.
> - The venue needs the final crew list by 3 PM.

![Riverside Launch chat showing the /summary command and the 24-hour summary](screenshots/starter-examples/summary-chat.png)

### Respond to a message

- **Example input.** In **New Business**, send `/draft Confirm Thursday at 11 and ask who will join the proposal review.`
- **Example output.** The starter sends the response in the same chat.

> Thursday at 11 works for us. Who should we include in the proposal review?

![New Business chat showing the /draft request followed by the reply sent to the group](screenshots/starter-examples/response-chat.png)

### Check the receiver result

1. Open **WhatsApp events** and find the row for the command you sent. Check the chat and time to identify the right event.
2. Under **Resulting automations**, select the **Run details** icon beside the receiver. The panel shows the run status and any command output.
3. Check **Chats** for the posted reply or **Outbox** for its send status. For the invoice starter, also check the workbook for the new row.

![Successful summary run open in WhatsApp events](screenshots/starter-examples/run-details.png)

## Explore more features

For more screenshots of account management, messaging, attachments and automation runs, see the [feature demo README](screenshots/feature-demo/README.md).
