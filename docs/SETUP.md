# Set up WhatsApp Dots Agent on Windows

Perform setup on the user's Windows desktop under the profile that will run the service. Use PowerShell in a writable project folder. If your shell is isolated from Windows, use host desktop access. Ask the user to perform only steps you cannot reach, approve an installer if prompted and scan their QR personally.

## Prepare and launch

1. Clone or extract the source into a stable folder. Confirm internet access, a phone running WhatsApp and the presence of `package-lock.json` and `Start WhatsApp.cmd`.
2. Check `node.exe --version` and `npm.cmd --version`. If needed, install the [official Node.js 24.x Windows MSI](https://nodejs.org/en/download) for the PC's architecture with npm enabled. Reopen PowerShell and verify both commands.
3. Follow the [WhatsApp skill](../.agents/skills/whatsapp-baileys/SKILL.md) to check service status. If needed, run `& '.\Start WhatsApp.cmd'`. The launcher runs `npm.cmd ci` when dependencies need installation and checks Windows key protection. Keep its service window open.
4. Open the [console](http://127.0.0.1:3211/) in the Windows browser if it did not open automatically. Check the service status and storage paths against this checkout.

## Link and verify

Use the skill's [account procedure](../.agents/skills/whatsapp-baileys/SKILL.md#service-and-accounts) to identify the requested account, initiate pairing if needed and verify the connection. Leave the QR visible locally while the user scans it.

Confirm the selected account shows **Connected** and opens in **Chats**. An empty chat list during sync is possible. A working page alone proves only that the service is reachable. If you cannot inspect the desktop or CLI, ask the user to confirm the exact account status. No test send is needed.

## Choose whether to start at Windows sign-in

Check `Get-ScheduledTask -TaskName 'WhatsApp Dots Agent' -ErrorAction SilentlyContinue`. Honor the user's stated preference. If unclear, ask whether they want automatic startup for live automations and leave the current setting unchanged pending their answer.

After a successful launch, register startup if requested.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-sign-in-task.ps1
```

To remove startup, append `-Unregister` to that command. Check the task again and verify it is absent or points to this checkout's `src\launch.mjs` with `--no-browser` under the current user. It starts at interactive sign-in and retries failures. The PC must be awake and online.

Report the account name, connection state, sync limitations and sign-in setting. Optional [Codex starters](DEMO.md#starter-examples) require additional tools and separate configuration.

## Optional starter tools

If the user requested starters, verify that `scripts/run-agent/codex.mjs` and its prompts are present. Check `Get-Command codex` under the service profile and have the user complete sign-in if needed. For voice tasks check `uv` and Python 3.10–3.13 support. The speech script declares its own dependencies. For video inspection check `ffmpeg` and `ffprobe`. Restart the service after PATH changes when safe.

## Troubleshooting

- **Launcher exits or npm fails.** Check `Get-Command node.exe,npm.cmd`, Node's major version and network access. Reopen the launcher to see the npm or native dependency error. Keep optional dependencies enabled for `@primno/dpapi`.
- **Port 3211 is occupied or access is denied.** Inspect `Get-NetTCPConnection -LocalPort 3211 -State Listen` and its owning process. Check the installation and profile before stopping anything. Reopen the console from the correct checkout.
- **Archive missing or unreadable.** Check the original Windows profile and [storage paths](DESIGN.md#storage-and-identity). Preserve the archive and keys. Recover the matching backup if available, or report the exact blocker.
- **QR expired or account offline.** Follow the skill's pairing and reconnect steps. For incomplete history, try **Load older messages** in Chats. WhatsApp may provide only part of the history.
- **Media or automation failed.** Check account connectivity, **Application activity** and **WhatsApp events → Run details**. Follow the skill's recovery checks before retrying.
