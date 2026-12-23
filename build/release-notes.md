A video editor you edit together with Claude or Codex.

**New in 0.1.6**

- **New models appear by themselves**, for Claude and Codex, per account. If Claude Code updates while a chat is open, Jimmy offers to restart it on the new version.
- **Codex asks first:** in Ask and Edits modes it shows a permission card for each command, instead of running read-only. Its MCP servers, ChatGPT apps and compacting are now controlled from the chat, like Claude's.
- **Signing in to Codex works with any default browser.** Jimmy now opens the sign-in page itself; before, nothing appeared if your browser came from the Microsoft Store. **Install** uses OpenAI's own installer, so it no longer needs Node.js. (Added on 24 December: if you downloaded 0.1.6 before then, download it again.)
- **Exports:** HDR phone footage keeps the player's colours, rotated phone footage comes out upright, and a taken file name asks Replace or Don't replace. Exports with only text or graphics no longer stop at 99%.
- **Background work** is sorted into Videos, Graphics and Proxies, with how many are pending.
- **Editing:** review dots are back on the timeline, and the Motion tab opens the graphic at the playhead.
- **Agents** take shorter routes, keep simple graphics adjustable in the Motion tab, and export only when you ask.
- **Removed:** the phone remote control and its relay. Stay on 0.1.5 if you use it.

How everything works: the [README](https://github.com/jai-surya-r/jimmy-the-editor#readme).

Pick the file for your computer below (under **Assets**).

| Computer | File |
| --- | --- |
| Windows 10 / 11 | `Jimmy-The-Editor-Setup-<version>.exe` (installer), or `…-win-x64.zip` (portable: unzip and run) |
| Mac with Apple silicon (M1 and later) | `Jimmy-The-Editor-<version>-mac-arm64.dmg` |
| Mac with an Intel processor | `Jimmy-The-Editor-<version>-mac-x64.dmg` |

Not sure which Mac you have? Apple menu › **About This Mac**: "Chip: Apple M…" means Apple silicon.

**Windows:** run the installer. The app isn't signed, so Windows may show "Windows protected your PC": click
**More info › Run anyway**. Jimmy then opens from the Start menu.

**Mac:** open the dmg and drag **Jimmy - The Editor** to **Applications**. The app isn't notarized by Apple, so the
first time you open it macOS says it can't check it. Click **Done** (not Move to Trash), then go to **System Settings ›
Privacy & Security**, scroll down and click **Open Anyway** next to Jimmy, and confirm. After that it opens normally.

**Claude and Codex:** for the built-in chats, open Settings › Claude Code & Codex setup in Jimmy to install and
sign in to either one. The editor itself works without them.

Free software under the GPL-3.0; the bundled software and its licences are listed in THIRD_PARTY.md.
