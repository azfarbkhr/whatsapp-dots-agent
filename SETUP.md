# Set up WhatsApp on Windows

You need Windows, internet access, and your phone with WhatsApp installed. Use the same Windows user for setup and later launches.

1. **Start WhatsApp.** Double-click **Start WhatsApp.cmd** in File Explorer. If it offers to open the Node.js download page, select a **24.x LTS** release and install the **Windows Installer (.msi)** for your PC. Leave npm enabled and double-click **Start WhatsApp.cmd** again. The first launch installs the locked dependencies.
2. **Open the console.** The launcher opens a **WhatsApp Dots Agent** command window and your Windows browser. If it prints an address, open [the local console](http://127.0.0.1:3211/) there. Keep the WhatsApp Dots Agent window open while you use WhatsApp. Press Ctrl+C in that window to stop the service. Double-clicking again opens the console for the running installation.
3. **Add your account manually.** In the console, click **Add account**, enter a name such as **Personal**, and click **Continue to QR code**. The same dialog shows the QR code when WhatsApp makes it available. Closing the dialog cancels an unfinished pairing.
4. **Scan with your phone.** In WhatsApp, open **Linked Devices → Link a Device** and scan the QR code. The account appears in Accounts after WhatsApp connects. You can open its Chats while history is syncing.

To link another account, repeat **Add account** with a distinct name such as **Work**.

The launcher, CLI, and sign-in task use the checkout's encrypted `data/whatsapp.sqlite` archive and `data/media/` attachment folder. Git ignores `data/` and `.control/`. Use the same Windows profile to open the archive. The launcher prints the storage paths, and the CLI includes them in `status`.

For an installation with a legacy `.control/storage.json` override, prepare the repo-local archive before removing the override. For a fresh setup with disposable test data, stop the service and clear the test database from `data/whatsapp.sqlite` before the first repo-local launch. Once the archive has been initialized, the service reports a missing or unreadable archive during startup. Restore the expected file under the same Windows profile.

Local agents can start or stop the service with the [WhatsApp CLI](.agents/skills/whatsapp-baileys/SKILL.md). The CLI can start pairing and return the local browser URL for the user to scan.

## Start at Windows sign-in

For optional startup at Windows sign-in, run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-sign-in-task.ps1` after completing normal setup once. Task Scheduler starts the launcher under the current Windows profile with restart-on-failure and without opening a browser. Run the same command with `-Unregister` to remove the task. Live automation requires the PC to be awake and online.

## For Cowork

Use Claude Desktop on the same Windows PC. With host computer access, open **Start WhatsApp.cmd** from Windows File Explorer, then open the local console in the Windows browser. Ask the colleague to manually add their account and scan the QR on their phone. After they finish, check the account status in the console. A reachable page alone confirms startup. Report setup complete when you see **Connected** or when the colleague confirms that exact status if you cannot see the browser.

If host computer access is unavailable, say: “On Windows, double-click Start WhatsApp.cmd in the project folder. In the browser, click Add account, enter a name, and click Next. In the modal, scan the QR code from WhatsApp → Linked Devices → Link a Device. Tell me when the account shows Connected.” Walk them through those steps in chat. Cowork’s isolated shell and its localhost are separate from the Windows desktop. [Claude Cowork setup guide](https://support.claude.com/en/articles/13345190-get-started-with-claude-cowork)

## If something gets stuck

- **Node.js prompt appears again.** Confirm you installed Node.js 24.x LTS, close the old launcher window, and reopen it from File Explorer. Use the official MSI for your Windows architecture. [Node.js downloads](https://nodejs.org/en/download)
- **Dependency installation fails.** Check your internet connection and reopen the launcher to retry. If it still fails, share the npm error shown in the launcher with Cowork.
- **Port 3211 is in use.** Close any other copy of the launcher or app that uses port 3211, then reopen this copy. If you cannot identify the other app, share the exact error with Cowork.
- **An old setup page says Forbidden or Reopen WhatsApp setup.** Open the project folder and run **Start WhatsApp.cmd**, then use [the current local console](http://127.0.0.1:3211/) to add the account again.
- **The browser did not open.** With the launcher still running, open [the local console](http://127.0.0.1:3211/) in your Windows browser.
- **WhatsApp is disconnected.** The service retries temporary disconnects automatically. Use **Reconnect** to retry immediately. For **Logged Out** or **Recovery Required**, choose **Pair again** on the saved account and scan the new QR code. Its existing history stays under that account.
- **Messages are missing.** Wait for history sync, then use the older-history action in the chat if needed. WhatsApp may supply only part of your older history.
