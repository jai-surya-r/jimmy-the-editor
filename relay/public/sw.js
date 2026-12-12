// The phone app's service worker. A push carries no message (see src/webpush.js): it only says "something new",
// and the new messages are fetched from the relay here and shown as notifications.
importScripts('/store.js');

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('push', function (e) { e.waitUntil(onPush()); });

async function onPush() {
  const pairings = (await jimmyStore.get('pairings')) || [];
  const notified = (await jimmyStore.get('notified')) || {};
  const fresh = [];
  for (const p of pairings) {
    try {
      const r = await fetch('/api/phone/messages?after=' + (notified[p.mailbox] || 0), { headers: { authorization: 'Bearer ' + p.phoneId + '.' + p.key }, cache: 'no-store' });
      if (!r.ok) continue;
      const j = await r.json();
      for (const m of j.messages) fresh.push(Object.assign({}, m, { mailbox: p.mailbox, label: pairings.length > 1 ? j.label : '' }));
      if (j.messages.length) notified[p.mailbox] = Math.max.apply(null, j.messages.map(function (m) { return m.id; }));
    } catch (err) { /* offline: the generic notification below */ }
  }
  await jimmyStore.set('notified', notified);
  // an open app shows the new message at once
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const w of wins) w.postMessage({ type: 'new' });
  const reg = self.registration;
  // every push must show something (an iPhone stops the pushes of an app that doesn't)
  if (!fresh.length) return reg.showNotification('Jimmy', { body: 'Something new: open Jimmy to see it.', tag: 'jimmy', icon: '/icon-192.png', data: {} });
  if (fresh.length > 3) {
    return reg.showNotification('Jimmy: ' + fresh.length + ' new messages', {
      body: fresh.slice(-4).map(function (m) { return m.title; }).join('\n'), tag: 'jimmy', icon: '/icon-192.png', data: { mailbox: fresh[fresh.length - 1].mailbox },
    });
  }
  for (const m of fresh) {
    await reg.showNotification(m.title, {
      body: [m.label, m.project, m.body].filter(Boolean).join(' · ').slice(0, 300),
      tag: 'jimmy-' + m.mailbox + '-' + m.id, icon: '/icon-192.png', timestamp: m.at, data: { mailbox: m.mailbox, id: m.id },
    });
  }
}

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  const data = e.notification.data || {};
  e.waitUntil((async function () {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      w.postMessage({ open: data });
      if ('focus' in w) return w.focus();
    }
    return self.clients.openWindow('/' + (data.mailbox ? '#m=' + data.mailbox : ''));
  })());
});
