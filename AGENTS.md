# Work with WhatsApp Dots Agent

- For installation or first pairing, follow [SETUP.md](SETUP.md). Initiate pairing in the console or with the CLI, then have the user scan the QR code personally. Verify the selected account shows **Connected** before reporting pairing complete.
- For WhatsApp tasks, read the [WhatsApp Baileys skill](.agents/skills/whatsapp-baileys/SKILL.md). It covers the local CLI, console pairing, and authorization for actions that affect WhatsApp. Resolve the intended account before taking account-specific actions.
- Launch the console on the user's Windows desktop for pairing and account management. If you only have the Cowork shell, use the Windows browser through desktop access or guide the user through the local steps.
- Use the local CLI or console for operational data. Keep `data/`, `.control/`, the Windows encryption key, QR codes, and downloaded attachments private. Share the source repository through Git or a source-only archive.
