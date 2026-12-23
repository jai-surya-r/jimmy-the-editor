# Jimmy - The Editor

A video editor for Windows and macOS that you edit **together with an AI agent**. You get a normal editor (timeline, viewer, inspector, motion graphics, review), and next to it a chat with **Claude Code** or **OpenAI Codex** working on the same project. Ask for "remove the silences" or "add a lower third at 12 seconds", watch the timeline change live, and fix the details by hand. Ctrl+Z undoes the agent's edits too.

- **Free and open source** (GPL-3.0).
- **Your media stays on your computer.** Projects are ordinary folders and Jimmy uploads no footage. Only what you and the agent use in a chat (text, checked frames) goes to Anthropic or OpenAI.
- **Works without AI too.** The editor, review and exports need no account.

**[Download the latest version](https://github.com/jai-surya-r/jimmy-the-editor/releases/latest)**

## Contents

1. [Install](#1-install)
2. [Your first edit in 5 minutes](#2-your-first-edit-in-5-minutes)
3. [The Home screen and projects](#3-the-home-screen-and-projects)
4. [Edit: bin, viewer, inspector, timeline](#4-edit)
5. [Working with Claude or Codex](#5-working-with-claude-or-codex)
6. [Motion: animated graphics](#6-motion-animated-graphics)
7. [Review: comments on exact frames](#7-review-comments-on-exact-frames)
8. [Export](#8-export)
9. [Browser tab and After Effects](#9-browser-tab-and-after-effects)
10. [Settings and performance](#10-settings-and-performance)
11. [Keyboard shortcuts](#11-keyboard-shortcuts)
12. [Troubleshooting](#12-troubleshooting)
13. [For developers](#13-for-developers)
14. [Licence](#licence)

## 1. Install

### What you need

| | Minimum | Recommended |
|---|---|---|
| System | Windows 10 (22H2) or 11, 64-bit · macOS 12 | Windows 11 · macOS 14 or later |
| Processor | 4 cores / 8 threads, or Apple M1 | 8 cores or more, or an Apple Pro chip |
| Memory | 8 GB (HD, one export at a time) | 16 GB for HD, 32 GB for 4K |
| Graphics | Any with DirectX 12 or Metal | One with a hardware video encoder |
| Disk | 10 GB free | An SSD with 50 GB or more free |

More detail: [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md). ffmpeg and the browser engine come with the app; there is nothing else to install for editing.

### Windows

1. From [Releases](https://github.com/jai-surya-r/jimmy-the-editor/releases/latest), download `Jimmy-The-Editor-Setup-<version>.exe` and run it. (Prefer no installer? Unzip `…-win-x64.zip` and run the app inside.)
2. The app isn't signed, so Windows may say it protected your PC. Click **More info › Run anyway**.
3. Open **Jimmy - The Editor** from the Start menu.

### macOS

1. Download the dmg for your Mac: `-mac-arm64` for Apple silicon (M1 and later), `-mac-x64` for Intel. Apple menu › **About This Mac** tells you which you have.
2. Open it and drag **Jimmy - The Editor** to **Applications**.
3. The app isn't notarized by Apple, so the first launch is blocked. Click **Done**, go to **System Settings › Privacy & Security**, scroll down and click **Open Anyway**. After that it opens normally.

### Set up the AI agent (optional)

On first start Jimmy checks for Claude Code and Codex. You can reopen this any time from **Settings › Claude Code & Codex setup…**.

1. **Install** the agent you want, if it's missing: Jimmy runs the maker's own installer. You can also install [Claude Code](https://claude.com/claude-code) or the Codex CLI yourself.
2. **Sign in.** Your browser opens the agent's own sign-in page, and Jimmy's window updates when you're done. If no page appears, click **Open it here** in that window. Jimmy never sees your email or password.

You need an account with Anthropic or OpenAI that includes the agent, and its usage limits apply.

### Updating

Download the new version and install it over the old one. Your projects and settings are kept. Jimmy doesn't update itself.

## 2. Your first edit in 5 minutes

1. On Home, click **New project**. Choose where to save it, a name, and which agent and account it uses.
2. Add footage: drag files into the **Project bin** on the left. Jimmy uses them where they are, without copying, so keep them there.
3. Drag a clip onto the **timeline**. Press **Space** to play.
4. Press **C** and click to cut, **V** to go back to selecting. Drag clip edges to trim. **Shift+Delete** removes a clip and closes the gap.
5. In the panel on the right, start a chat and ask: *"Cut the pauses out of this clip and add a title with the name Asha at 3 seconds."*
6. Watch it happen. Don't like it? **Ctrl+Z**.
7. Press **Ctrl+E**, choose H.264, and click **Export**.

Jimmy also has a short built-in tour: **Settings › Show the tour**. On a Mac, use Cmd where this guide says Ctrl.

## 3. The Home screen and projects

- **New project** makes a folder for one job. You can start it with Jimmy's template: ready-made folders for assets, audio, exports, footage and project files.
- **Open folder…** opens any folder as a project.
- **IP kits** hold what belongs to one brand or show: its skills and design references. Projects made with a kit give them to the agent, so every video follows the same look.
- **Tabs:** press **+** to have several projects open, each with its own chat. A tab's dot shows when its agent is running.
- **Snapshots:** Jimmy keeps copies of a project's edit when you open it, every 10 minutes while it changes, and before a chat edits it. Right-click in the bin › **Project snapshots…** to go back to one. Restoring can itself be undone.
- **Moving a project** to another drive or computer? If footage isn't found, Jimmy asks you to locate one file and finds the rest from there.

A project is a folder with a `project.json` in it. That file is the whole timeline, in plain text, which is how an agent can edit it.

## 4. Edit

### Project bin (left)

- **Import** by dragging files in or with the link button: they stay where they are. The upload button copies them into the project instead.
- Double-click a clip to preview it and mark in and out points before you use it.
- View as a list, tiles or a gallery; move the mouse over a thumbnail to scrub through it.
- **Organise** sorts media into folders such as A-Roll, B-Roll and Music. The agent can tag your footage first for better results.
- **Replace footage…** swaps a file and keeps every cut, effect and keyframe, for example when a VFX shot comes back.
- **Import and export:** captions as SRT or VTT, and timelines as XML to and from Premiere Pro, DaVinci Resolve and Final Cut (Final Cut 7 XML).

### Viewer (centre)

- Click a layer to select it. Drag to move, drag a corner to scale, drag the top handle to rotate. Layers snap to the frame's centre and edges.
- Turn on rulers, guides, safe margins, and overlays showing what Instagram Reels or YouTube Shorts cover with their own buttons.
- What you see is what you export: both use the same drawing code.

### Inspector (right)

- Everything about the selected clip: position, scale, crop, blend mode, text style, colour and effects, transitions, speed and audio.
- **Drag a number** to change it (Shift for bigger steps, Alt for finer), or click it and type.
- **The clock icon animates a property.** Move the playhead and change the value to add keyframes. **Shift+G** opens the graph editor to shape the easing.
- **LUTs:** put `.cube` files anywhere in the project folder and pick them under **Color & effects › LUT**. LUTs that come with Premiere are listed too, if it's installed.

### Timeline (bottom)

- Tools that work as in Premiere: selection, track select, ripple, rolling, rate stretch, razor, slip, slide and pen.
- **Several sequences** per project, and sequences inside sequences: select clips, right-click, **Nest…**.
- **Adjustment layers, text and colour mattes:** right-click an empty spot.
- **Speed / Duration…** (Ctrl+R) retimes clips by percentage or by length.
- **Synchronize…** lines up cameras and separate sound by their audio, timecode, start or end.
- **Reframe with Claude…** makes a copy in another shape, such as 16:9 to 9:16, with the agent framing each shot.
- **Review comments** show as dots on the ruler: pink is open, green is resolved.
- **The thin line under the ruler** is green where the sequence is already rendered and amber where it isn't. Right-click a sequence › **Pre-render this sequence** to have that done in the background, which makes exports much quicker.

## 5. Working with Claude or Codex

The panel on the far right is a real Claude Code or Codex session running in the project's folder. Show or hide it with **Ctrl+J**.

### Things to ask

- "Cut the dead air out of the A-roll and add captions from this SRT."
- "Make a 30-second vertical version of this sequence."
- "Look at the frame at 12 seconds. Is the title readable?"
- "Make a lower third for each speaker in this list."
- "Fix my open review comments."

The agent knows which sequence is open, where the playhead is and what's selected, so "this clip" and "here" work. It checks its work by looking at real frames. It can still get things wrong, so check the result. It is told to export only when you ask.

### Choose the agent, account and model

- **Claude or Codex, per project.** Pick it when you create the project, or switch in the panel.
- **Several accounts.** Add work and personal accounts for either agent in **Settings**. Each project uses the one you pick for it.
- **Models and effort** are in menus under the message box.
- **New models appear by themselves.** Jimmy asks the installed agent which models your account has: Claude every 30 minutes, Codex every 10, and again soon after the agent updates. If Claude Code updates while a chat is open, Jimmy offers **Restart chat**, and the conversation is kept.

### How much it may do on its own

| Mode | What happens |
|---|---|
| **Ask** | Asks before file changes and commands |
| **Edits** | File changes go through; commands still ask |
| **Auto** | Works on its own. Claude asks for risky actions only. **Codex runs with full access and doesn't ask** |
| **Plan** | Makes a plan and changes nothing |

In **Ask** and **Edits**, a card shows each command with **Allow** and **Deny**. The agent treats some read-only commands as safe and may run them without a card.

### Several chats at once

- Link a chat to a sequence, and messages about that sequence go to it. Chats on different sequences can work side by side.
- Past chats are in the history list, for both agents.
- A chat keeps working when you switch to another one.

### Keep usage down

A long chat costs more, because the agent re-reads it at every step. Under the message box you can see the chat's size and your account's limits.

- **Compact** replaces the chat with a summary. **Auto compact** does it for you when the chat gets long.
- **New chat** is best when you start something different.
- **Chat tools** (the sliders icon) turns off MCP servers, connectors, skills and plugins you don't need: Claude's per account, and Codex's MCP servers and ChatGPT apps.

### The `vedit` command

Agents use `vedit` to talk to Jimmy, and you can too in the panel's terminal:

```
vedit status                         overview of media, sequences, tracks and clips
vedit frame <seconds…>               render frames to PNG
vedit render [--final | --draft]     export a new review version
vedit comments --open                review comments (--frames: with frame grabs)
vedit reply <id> "text" --resolve    answer and resolve a comment
vedit import <files> [--folder Name]
vedit transcript <media>             a clip's saved transcript
vedit motion new|set|frame|render|batch|list
vedit validate                       check project.json
vedit help                           everything else
```

Jimmy has no speech-to-text of its own. When an agent transcribes a clip, Jimmy saves the transcript, so no later chat has to do it again.

## 6. Motion: animated graphics

A motion graphic is a small web page (HTML with CSS, GSAP, canvas, three.js, Lottie and so on) that Jimmy renders into a **transparent video clip**. The page stays in your project, so you can always change the text or timing later.

**Make one**

- Ask the agent: *"Make a lower third with name and role, in our brand colours."*
- Or click the ✦ button in the bin for a starter lower third, or to use your own `.html` file.

**Change one**

- Select the clip. Its texts and colours are fields in the Inspector.
- Open the **Motion** tab for more. It works like After Effects: pick a layer, move it, recolour it, change its text, add keyframes, or add new text, shapes and images. It opens the graphic you selected, or the one at the playhead.
- Agents are told to build simple graphics so every part is adjustable here. Complex ones (3D, particles, simulations) may offer fewer controls.

**Good to know**

- Graphics re-render by themselves after a change, and exports wait for them.
- For a set, such as one title per speaker, use `vedit motion batch <graphic> rows.csv`: one graphic per row.
- Pages can load local files, and libraries from cdnjs, jsDelivr, unpkg, esm.sh and Google Fonts. Everything else on the network is blocked.

## 7. Review: comments on exact frames

The **Review** tab works like Frame.io, on your own computer.

- **Review the live timeline** without exporting anything, or review an export: H.264 and H.265 exports can be added as versions (v1, v2…).
- **Comment** on a frame or a range (press **C**). Draw arrows, boxes or freehand, and attach reference images or links.
- **Compare** two versions side by side or with a wipe.
- Reply, resolve, and set a version's status: In review, Changes requested or Approved.
- Comments follow their moment when the timeline changes.
- **Send to Claude** (or **Send to Codex**) hands the open comments to the project's agent. It fixes them one at a time, replies and resolves.
- **Auto-fix** sends timeline comments in batches as you write them. Turn it on or off in the Review tab.
- Export the comments as CSV or text to share them.

## 8. Export

Press **Ctrl+E**.

| Format | Good for |
|---|---|
| **H.264** | Sharing, uploads and review |
| **H.265 (HEVC)** | The same picture at about half the size |
| **ProRes 422** (HQ, standard, LT, Proxy) | Handing over to Premiere or Resolve |
| **ProRes 4444**, with or without transparency | Graphics with a transparent background |
| **Audio only** | AAC, MP3, FLAC or WAV of the sequence's mix |

- Choose the resolution, frame rate, range, quality or a target bitrate, and save your choices as a preset. **Draft** quality is for quick checks.
- **If the file name is taken**, Jimmy asks: **Replace**, or **Don't replace** to save a numbered copy.
- **The background work button** at the top lists what's running in three tabs: Videos, Graphics and Proxies. Its number is how much is pending. Keep editing while it works.
- Unchanged parts aren't rendered again, so the second export is usually much faster.
- Phone footage exports the right way up, and HDR footage (HLG and PQ) keeps the colours you see in the player. Exports are standard range (SDR), not HDR.

## 9. Browser tab and After Effects

**Browser.** The desktop app has a browser tab you share with the agent: find a reference together, or let it look something up on a site you've signed in to. Its logins are separate from your normal browser. Ads are blocked, and the shield button turns blocking off for a site.

**After Effects.** If Adobe After Effects is installed, right-click a motion graphic and choose **convert to AE project** to have Claude rebuild it as an After Effects project. This works best with the MotionPilot panel installed.

## 10. Settings and performance

- **Power profile.** Jimmy tests your computer once and picks how hard to work it. Choose a lighter profile if other apps feel slow.
- **How much of this computer** exports may use: 25, 50, 70 or 100%.
- **Hardware acceleration** uses your graphics card for exports. Set it separately for drafts, high quality and battery.
- **Preview proxies.** Formats a browser can't play (HEVC, ProRes) get a light preview copy. Exports always use the originals.
- **Cache folder.** Move previews and rendered pieces to a bigger drive. **Storage & cache** shows what they take up and clears them.
- **Keyboard shortcuts.** See every key and change any of them.
- **Themes, default accounts** and the built-in tour are here too.

## 11. Keyboard shortcuts

These are the defaults. Change them from the keyboard button in the top bar.

| Key | Action | Key | Action |
|---|---|---|---|
| Space | play / stop | J K L | shuttle back / stop / forward |
| ← → | one frame (Shift: one second) | ↑ ↓ | previous / next edit |
| Home / End | start / end | Ctrl+K | split at the playhead |
| V / C | select / razor | S | snapping on / off |
| A / Shift+A | track select forward / backward | B / N | ripple / rolling edit |
| R / Y / U | rate stretch / slip / slide | P / H / Z | pen / hand / zoom |
| Q / W | ripple trim to the playhead, left / right | Del / Shift+Del | delete / ripple delete |
| I / O | mark in / out (Alt+X clears) | M | add a marker |
| T | add text | Ctrl+R | speed / duration |
| F9 | easy ease | Shift+G | graph editor |
| = / − / \ | zoom in / out / fit | Ctrl+Shift+D | duplicate the sequence |
| Ctrl+Z / Ctrl+Shift+Z | undo / redo | Ctrl+E | export |
| Ctrl+J | show / hide the AI panel | C, [ and ] (in Review) | comment, previous / next comment |

## 12. Troubleshooting

- **Windows or macOS won't open the app:** it isn't signed or notarized. Follow the steps in [Install](#1-install).
- **The agent isn't found or signed in:** open **Settings › Claude Code & Codex setup…**.
- **Codex sign-in doesn't finish:** cancel it and try again. Codex waits for your browser on port 1455 of your own computer, so another Codex sign-in left open elsewhere can get in the way.
- **A new model isn't in the menu:** open a project and wait a few seconds. The list is what the agent offers your account, so accounts can differ. Jimmy doesn't update the agent itself: if Claude Code or Codex is old, update it.
- **Media offline:** click the red *offline* badge in the bin and locate one file. The others in the same folder follow.
- **"project.json can't be read":** the file has a mistake, usually from a half-finished edit. Click **Ask Claude to fix** or **Restore last good version**.
- **The editor feels slow:** pick a lighter power profile, set proxies to **Always**, or lower how much exports may use.
- **Chats are missing on another computer:** chats stay on the computer they were made on. The project itself moves.
- **Found a bug?** [Open an issue](https://github.com/jai-surya-r/jimmy-the-editor/issues) with your system, Jimmy's version and the steps. Leave out anything private.

## 13. For developers

### Run it from the source

You need Node.js 20 or later and git.

```
git clone https://github.com/jai-surya-r/jimmy-the-editor.git
cd jimmy-the-editor
npm install
npm run fetch-ffmpeg     # Windows; on a Mac: brew install ffmpeg
npm run app              # the desktop app
```

`npm start` runs only the server, to open in a browser. `npm run dist` builds the installers.

### How it works

- `electron/` is the desktop app: the window, dialogs, Browser tab and export workers.
- `server/` is a Node server on 127.0.0.1 only. It stores projects, watches them for outside edits, reads media, runs the chats and exports.
- `public/` is the editor (Preact, no build step). `public/js/core/compositor.js` draws every frame, for the viewer and exports alike.
- `bin/vedit.mjs` is the command agents use.
- **Exports:** ffmpeg decodes the originals, a browser engine draws the frames, ffmpeg encodes them. The timeline is rendered in pieces of about two seconds, and only changed pieces are rendered again.
- **Motion graphics:** the page's clock is replaced, so each frame is captured at its exact time.
- **How agents learn the format:** Jimmy writes a `CLAUDE.md` or `AGENTS.md` into each project folder.

### Tests

Each file in `tests/` runs on its own, on port 4455 with a scratch data folder:

```
node tests/export-options.mjs
JIMMY_APP=electron node tests/timeline-ui.mjs     # in the desktop app
```

Set `JIMMY_TEST_PORT` to run several side by side. `.github/workflows/mac.yml` runs the suite on GitHub's Macs and builds the releases. On a real Mac, open Claude Code in the repo and type `/mac-check` to run the suite there; see [`.claude/commands/mac-check.md`](.claude/commands/mac-check.md).

## Licence

Jimmy - The Editor is free software: you can redistribute it and/or modify it under the terms of the
[GNU General Public License](LICENSE), version 3 or (at your option) any later version. It comes with no warranty.
Copyright © 2026 Jai Surya R.

The software bundled with it, and the licences it comes under, are listed in [THIRD_PARTY.md](THIRD_PARTY.md).
The name "Jimmy - The Editor" and its logo are not covered by the GPL: forks are welcome, under a name and logo of
their own.

Jimmy is an independent project, not made by or affiliated with Anthropic or OpenAI. Claude and Claude Code are
trademarks of Anthropic, PBC. Codex and ChatGPT are trademarks of OpenAI.
