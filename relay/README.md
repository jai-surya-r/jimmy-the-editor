# Jimmy's phone relay

A small service on **your own Cloudflare account** that carries Jimmy's messages to your phone: an export finished or
failed, Claude finished a task, Claude needs you (a question or a permission). Jimmy only ever calls out to it, so
nothing on your computer is opened to the internet. The phone side is a web app served by the relay: open it on the
phone, add it to the home screen, and it gets notifications. No app store and no other messaging app.

- **Free:** Cloudflare's free Workers plan. 100 messages a day is about 4,000 requests (of 100,000 a day) and well
  under 1 MB of storage. With no card on the account, the worst case is the relay pausing until midnight UTC.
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

Running `node relay/deploy.mjs` again updates the relay and makes a new setup key; paired phones keep working.

## What's here

- `src/worker.js`: the relay (a Worker and one SQLite Durable Object: mailboxes, phones, messages).
- `src/webpush.js`: Web Push with VAPID signatures and no payload.
- `public/`: the phone app (`app.js`, `sw.js` for notifications, `store.js`).
- `deploy.mjs`: deploy, push keys (made once), setup key.
- Tests: `tests/phone.mjs` runs the relay locally (`wrangler dev`), nothing on Cloudflare.
