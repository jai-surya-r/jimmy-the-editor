# Jimmy's phone relay

A small service on **your own Cloudflare account** for Jimmy's remote control: it carries Jimmy's messages to your
phone (an export finished or failed, Claude finished a task, Claude needs you, review comments came in) and your
answers back (send Claude a task or a message to act on, Allow or Deny, answer Claude's question, ask for a project's
details or frames, export with a share link). Jimmy only ever calls out to it, so nothing on
your computer is opened to the internet. The phone side is a web app served by the relay: open it on the phone, add it
to the home screen, and it gets notifications. No app store and no other messaging app. Claude Duet can use it too, as
a custom connector.

Remote control is switched on and off in Jimmy (the phone button on the top bar, or Settings › Phone; it can also turn
itself on after a few minutes away) or from the phone app. **Off, Jimmy sends nothing** and the relay refuses commands;
if the phone may turn it on (Settings › Phone, on by default), Jimmy only asks every 30 seconds whether it should. When
the relay hasn't heard from Jimmy for a few minutes, the phone says the laptop looks off or offline.

- **Free:** Cloudflare's free Workers plan. While remote control is on, Jimmy checks in every 5 seconds for all its
  accounts at once (commands, and what it is doing when that changed): about 17,000 requests a day if it stays on all
  day, of 100,000. While it is off but the phone may turn it on: about 2,900 a day. Storage stays small, apart from share
  links. With no card on the account, the worst case is the relay pausing until midnight UTC.
- **Share links:** an export asked for with a share link (from the phone or Duet) is kept on the relay for 3 days at an
  unguessable address (at most 500 MB a file, 2 GB in all), then deleted. Anyone with the link can download it.
- **Private:** a push to the phone carries no text (it only wakes the app, which fetches the message from your relay),
  so the messages never pass through Apple's, Google's or Microsoft's push servers. They are kept 30 days.
- **One mailbox per Claude account:** a phone paired with your work account only gets the work account's projects.

## Set it up (once)

1. A free Cloudflare account (cloudflare.com, no card needed).
2. In Jimmy's folder: `npx wrangler login` (opens the browser to sign in to Cloudflare).
3. `node relay/deploy.mjs`. It deploys the relay and writes its address and a setup key to
   `Documents/Jimmy phone relay - setup.txt` (or `--out <file>`).
4. In Jimmy: **Settings › Phone**, paste the address and the setup key, Save. Then delete the text file.
5. Click **Pair a phone** next to a Claude account and scan the code with the phone's camera.
   - **iPhone** (iOS 16.4 or newer): in Safari, Share › Add to Home Screen, then open Jimmy from the Home Screen: it
     pairs by itself. Notifications only work in the Home Screen app.
   - **Android:** open the link in Chrome; Add to Home Screen is optional.
6. Tap **Turn on notifications** in the phone app. **Send a test** in Settings › Phone shows if it works.

7. Turn on remote control: the phone button on Jimmy's top bar.

Running `node relay/deploy.mjs` again updates the relay and makes a new setup key; paired phones keep working.

## The phone app

- **Needs you:** Claude's questions and permissions, with the answers as buttons.
- **Updates**, **Reviews**, **Exports:** a short line each; tap one for all of it (Claude's whole reply, what it was
  asked, its to-do progress and how long it took). **Send to Claude to do it…** hands the message to that project's
  Claude with what you type; an export with a share link has Open and Copy link.
- **Activity:** what Jimmy is doing now: exports with progress, Claude working or waiting (and its background tasks),
  preview files, motion graphics, pre-rendering.
- **Chat:** pick a project and tell its Claude what to do; **Details**, **Show frames** and **Export and share** answer
  in the chat.
- **Duet:** notes for Claude Duet (it reads them with `jimmy_notes` the next time it runs) and what Duet sent back.

## Claude Duet (a custom connector)

In Jimmy, **Settings › Phone › Claude Duet › Connect Claude Duet** shows a URL and a key. In Claude (whichever one
account you use with Duet): **Customize › Connectors › + › Add custom connector**, name it Jimmy, paste the URL
(`https://<your relay>/mcp`) and add the request header `Authorization: Bearer <key>` (or use the URL with the key in
it, when headers can't be set). Duet then has these tools:

- `jimmy_status`, `jimmy_messages`, `jimmy_mark_read`, `jimmy_activity` (what Jimmy is doing), `jimmy_notes` (your notes
  from the phone), `jimmy_notify_phone` (a message to your phone);
- `jimmy_tell_claude` (hand Claude in Jimmy a task on a project) and `jimmy_answer`;
- `jimmy_project` (sequences, durations, clip counts, markers, media, review counts), `jimmy_frames` (frames as
  images), `jimmy_review`, `jimmy_review_add` (comments, from Frame.io say, into the Review tab; run again, it adds only
  the new ones) and `jimmy_review_reply`;
- `jimmy_export` (with `share: true`, a 3-day download link for Slack, Frame.io or Drive), `jimmy_job` and `jimmy_result`.

Duet does the outside work itself (reading Frame.io, posting on Slack, uploading to Frame.io or Drive) with its own
connectors; Jimmy only gives it the project, the comments and the file.

That one connector reaches the projects of every Claude account in Jimmy, and a task for a project runs on the Claude
account that project uses (a work project on the work account, and so on): Duet only passes the task on. Reading works
any time; asking Jimmy for anything only while remote control is on and the laptop is online. **New key** in Jimmy stops the old one.

A connector for one account only (it reaches only that account's projects) is under each account in Settings › Phone,
for keeping separate Duet connectors per account.

## What's here

- `src/worker.js`: the relay (a Worker and one SQLite Durable Object: mailboxes, phones, messages, commands, notes,
  share links).
- `src/mcp.js`: the Claude Duet connector (MCP over HTTP).
- `src/webpush.js`: Web Push with VAPID signatures and no payload.
- `public/`: the phone app (`app.js`, `sw.js` for notifications, `store.js`).
- `deploy.mjs`: deploy, push keys (made once), setup key.
- Tests: `tests/phone.mjs` runs the relay locally (`wrangler dev`), nothing on Cloudflare.
