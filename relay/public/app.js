// Jimmy on the phone: the messages Jimmy sends (an export finished or failed, Claude finished a task or needs you),
// one list per Jimmy account this phone is paired with, and notifications when something new arrives. While remote
// control is on in Jimmy, a message can be sent on to Claude (with what to do), and Claude's questions answered.
(function () {
  'use strict';
  var store = self.jimmyStore;
  var root = document.getElementById('app');
  var ua = navigator.userAgent;
  var IOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  var STANDALONE = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  var PUSH_OK = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  var S = {
    pairings: [], active: null, boxes: {}, // boxes[mailbox] = { label, lastSeen, remote, messages, commands, error, gone }
    pairCode: null, pairError: '', pairing: false, notif: 'unknown', notifError: '', menu: false, typed: '',
    compose: null, draft: '', busy: null, toast: '', // compose: id of the message whose "Send to Claude" box is open
  };

  // ------------------------------------------------------------------ helpers
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmtCode(c) { c = String(c || ''); return c.length > 4 ? c.slice(0, 4) + '-' + c.slice(4) : c; }
  function cleanCode(c) { return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  function ago(t) {
    if (!t) return '';
    var s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 45) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    var d = new Date(t);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ', ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  function deviceName() {
    if (/iPad/.test(ua) || (IOS && !/iPhone/.test(ua))) return 'iPad';
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
    return 'Browser';
  }
  function b64uBytes(s) {
    var str = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
    var out = new Uint8Array(str.length);
    for (var i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
    return out;
  }
  function api(path, opts, pairing) {
    opts = opts || {};
    var headers = { 'content-type': 'application/json' };
    if (pairing) headers.authorization = 'Bearer ' + pairing.phoneId + '.' + pairing.key;
    return fetch(path, { method: opts.method || 'GET', headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined, cache: 'no-store' })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok) { var e = new Error(j.error || ('The relay answered ' + r.status)); e.status = r.status; throw e; }
          return j;
        });
      });
  }
  function box(id) { return S.boxes[id] || (S.boxes[id] = { messages: [], commands: [], lastSeen: 0 }); }
  function cur() { return S.pairings.find(function (p) { return p.mailbox === S.active; }) || S.pairings[0] || null; }
  function toast(t) { S.toast = t; render(); clearTimeout(toast.timer); toast.timer = setTimeout(function () { S.toast = ''; render(); }, 3500); }

  // ------------------------------------------------------------------ pairing
  function pairWith(code) {
    code = cleanCode(code);
    if (code.length < 6) { S.pairError = 'Type the 8-letter code Jimmy shows.'; render(); return Promise.resolve(); }
    S.pairing = true; S.pairError = ''; render();
    return api('/api/pair', { method: 'POST', body: { code: code, name: deviceName() } }).then(function (r) {
      var p = { mailbox: r.mailbox, label: r.label, phoneId: r.phoneId, key: r.key };
      S.pairings = S.pairings.filter(function (x) { return x.mailbox !== p.mailbox; }).concat([p]);
      S.active = p.mailbox;
      S.pairCode = null; S.typed = '';
      return store.get('notified').then(function (n) {
        n = n || {}; n[p.mailbox] = r.last || 0; // only what comes after pairing becomes a notification
        return store.set('notified', n);
      }).then(function () { return store.set('pairings', S.pairings); })
        .then(function () { history.replaceState(null, '', '/'); return refresh(); })
        .then(function () { if (S.notif === 'on') return subscribe(false); });
    }).catch(function (e) { S.pairError = e.message; }).then(function () { S.pairing = false; render(); });
  }

  function unpair(p) {
    if (!confirm('Remove this phone from "' + (p.label || 'Jimmy') + '"? It stops getting its messages. You can pair again from Jimmy.')) return;
    api('/api/phone', { method: 'DELETE' }, p).catch(function () {}).then(function () {
      S.pairings = S.pairings.filter(function (x) { return x !== p; });
      delete S.boxes[p.mailbox];
      S.active = S.pairings[0] ? S.pairings[0].mailbox : null;
      S.menu = false;
      return store.set('pairings', S.pairings);
    }).then(render);
  }

  // ------------------------------------------------------------------ notifications
  function notifState() {
    if (!PUSH_OK) { S.notif = IOS && !STANDALONE ? 'install' : 'unsupported'; return Promise.resolve(); }
    if (Notification.permission === 'denied') { S.notif = 'denied'; return Promise.resolve(); }
    return navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); })
      .then(function (sub) { S.notif = sub && Notification.permission === 'granted' ? 'on' : 'off'; })
      .catch(function () { S.notif = 'off'; });
  }

  // ask (from a tap: an iPhone only asks then), subscribe, and give the subscription to every paired mailbox
  function subscribe(ask) {
    S.notifError = '';
    var perm = ask ? Notification.requestPermission() : Promise.resolve(Notification.permission);
    return Promise.resolve(perm).then(function (p) {
      if (p !== 'granted') { S.notif = p === 'denied' ? 'denied' : 'off'; return; }
      return Promise.all([navigator.serviceWorker.ready, api('/api/vapid')]).then(function (a) {
        var reg = a[0], key = a[1].key;
        return reg.pushManager.getSubscription().then(function (sub) {
          return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uBytes(key) });
        });
      }).then(function (sub) {
        var j = sub.toJSON();
        return Promise.all(S.pairings.map(function (pr) { return api('/api/phone/push', { method: 'PUT', body: { endpoint: j.endpoint, keys: j.keys } }, pr); }));
      }).then(function () { S.notif = 'on'; });
    }).catch(function (e) { S.notifError = 'Notifications could not be turned on: ' + e.message; }).then(render);
  }

  // ------------------------------------------------------------------ messages and commands
  var refreshing = null;
  function refresh() {
    if (refreshing) return refreshing;
    refreshing = Promise.all(S.pairings.map(function (p) {
      var b = box(p.mailbox);
      return api('/api/phone/messages', {}, p).then(function (r) {
        b.label = r.label; b.lastSeen = r.desk.lastSeen; b.remote = r.remote; b.error = ''; b.gone = false;
        b.messages = r.messages; b.commands = r.commands || [];
        if (r.label && r.label !== p.label) { p.label = r.label; store.set('pairings', S.pairings); }
      }).catch(function (e) { b.error = e.message; b.gone = e.status === 401; });
    })).then(function () {
      refreshing = null;
      if (S.compose == null) render(); else renderKeepingDraft();
      updateBadge();
    });
    return refreshing;
  }
  function updateBadge() {
    if (!navigator.setAppBadge) return;
    var n = 0;
    S.pairings.forEach(function (p) { n += box(p.mailbox).messages.filter(function (m) { return !m.read; }).length; });
    (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(function () {});
  }
  // after a command: look often for a while, to show how it went
  var fastUntil = 0;
  function soon() { fastUntil = Date.now() + 60000; }

  function markRead(ids, all) {
    var p = cur();
    var b = box(p.mailbox);
    b.messages.forEach(function (m) { if (all || ids.indexOf(m.id) >= 0) m.read = true; });
    render(); updateBadge();
    return api('/api/phone/read', { method: 'POST', body: all ? { all: true } : { ids: ids } }, p).catch(function (e) { toast(e.message); });
  }

  function command(body, okText) {
    var p = cur();
    S.busy = body.mid || 'cmd'; render();
    return api('/api/phone/commands', { method: 'POST', body: body }, p).then(function () {
      S.compose = null; S.draft = '';
      toast(okText); soon();
      return refresh();
    }).catch(function (e) { toast(e.message); }).then(function () { S.busy = null; render(); });
  }

  // ------------------------------------------------------------------ screens
  var ICON = { done: '✓', failed: '✕', ask: '?', chat: '✦', test: '•', info: 'i' };
  var CMD_LABEL = { send: 'Sent to Claude', allow: 'Allow', deny: 'Deny', answer: 'Answer', 'remote-off': 'Turn off remote control' };

  function welcome() {
    var code = S.pairCode;
    if (code && IOS && !STANDALONE) {
      return '<div class="card"><h2>Add Jimmy to your Home Screen</h2>' +
        '<ol class="steps"><li>Tap <b>Share</b> <span class="share">⇧</span> at the bottom of Safari.</li>' +
        '<li>Tap <b>Add to Home Screen</b>, then <b>Add</b>.</li>' +
        '<li>Open <b>Jimmy</b> from your Home Screen: it pairs by itself.</li></ol>' +
        '<p class="muted">On an iPhone, notifications only work in the Home Screen app. If it asks for a code, type <b class="code">' + esc(fmtCode(code)) + '</b> (it works for 10 minutes).</p>' +
        '<button class="link" data-act="pair-here">Pair in Safari instead (no notifications)</button></div>';
    }
    return '<div class="card"><h2>Pair this phone with Jimmy</h2>' +
      '<p>In Jimmy on your computer, open <b>Settings › Phone</b> and click <b>Pair a phone</b> next to the account. Scan the code with this phone’s camera, or type the code here:</p>' +
      '<form class="pair-form" data-act="pair-form"><input id="code" class="input code-input" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="9" placeholder="ABCD-2345" value="' + esc(S.typed) + '">' +
      '<button class="btn primary" ' + (S.pairing ? 'disabled' : '') + '>' + (S.pairing ? 'Pairing…' : 'Pair') + '</button></form>' +
      (S.pairError ? '<div class="error">' + esc(S.pairError) + '</div>' : '') +
      '</div>';
  }

  function notifCard() {
    if (S.notif === 'on') return '';
    var body;
    if (S.notif === 'install') body = '<p>To get notifications on an iPhone, add Jimmy to your Home Screen (Share <span class="share">⇧</span> › Add to Home Screen) and open it from there. iOS 16.4 or newer.</p>';
    else if (S.notif === 'unsupported') body = '<p>This browser can’t show notifications from a web app. On Android, use Chrome.</p>';
    else if (S.notif === 'denied') body = '<p>Notifications are blocked for Jimmy. Allow them in the phone’s settings (Notifications › Jimmy, or the browser’s site settings), then open Jimmy again.</p>';
    else body = '<p>Get a notification when Jimmy sends something.</p><button class="btn primary" data-act="notif">Turn on notifications</button>';
    return '<div class="card notif">' + body + (S.notifError ? '<div class="error">' + esc(S.notifError) + '</div>' : '') + '</div>';
  }

  // the buttons under one message
  function actions(m, b) {
    var remote = !!b.remote;
    var busy = S.busy === m.id;
    var out = '';
    var ref = m.ref || {};
    var cmds = b.commands.filter(function (c) { return c.mid === m.id; });
    var last = cmds[0];
    if (m.state) out += '<div class="state">✓ ' + esc(m.state) + '</div>';
    else if (last && (last.status === 'queued' || last.status === 'taken')) out += '<div class="state wait">' + esc(CMD_LABEL[last.type] || last.type) + ': waiting for Jimmy…</div>';
    else if (last && last.status === 'failed') out += '<div class="state bad">' + esc(last.result || 'It did not work') + '</div>';
    else if (last && last.status === 'dropped') out += '<div class="state bad">' + esc(last.result || 'Jimmy did not pick it up') + '</div>';
    var btns = [];
    if (remote && m.kind === 'ask' && ref.rid && !m.state) {
      if (ref.tool === 'AskUserQuestion') {
        (ref.options || []).forEach(function (o, i) { btns.push('<button class="chip primary" data-act="answer" data-id="' + m.id + '" data-opt="' + i + '"' + (busy ? ' disabled' : '') + '>' + esc(o) + '</button>'); });
      } else {
        btns.push('<button class="chip primary" data-act="allow" data-id="' + m.id + '"' + (busy ? ' disabled' : '') + '>Allow</button>');
        btns.push('<button class="chip" data-act="deny" data-id="' + m.id + '"' + (busy ? ' disabled' : '') + '>Deny</button>');
      }
    }
    if (remote && m.pid) btns.push('<button class="chip" data-act="compose" data-id="' + m.id + '">' + (m.kind === 'ask' && ref.tool === 'AskUserQuestion' && !m.state ? 'Answer…' : 'Send to Claude…') + '</button>');
    if (!m.read) btns.push('<button class="chip ghost" data-act="read" data-id="' + m.id + '">Mark as read</button>');
    if (btns.length) out += '<div class="actions">' + btns.join('') + '</div>';
    if (S.compose === m.id) {
      var answering = m.kind === 'ask' && ref.tool === 'AskUserQuestion' && !m.state;
      out += '<form class="compose" data-act="send" data-id="' + m.id + '"><textarea id="draft" class="input" rows="3" placeholder="' +
        (answering ? 'Your answer' : 'What should Claude do? (optional: the message goes with it)') + '">' + esc(S.draft) + '</textarea>' +
        '<div class="compose-row"><button type="button" class="link" data-act="cancel">Cancel</button><div class="spacer"></div>' +
        '<button class="btn primary"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Sending…' : answering ? 'Answer' : 'Send to Claude') + '</button></div></form>';
    }
    return out;
  }

  function main() {
    var p = cur();
    var b = box(p.mailbox);
    var tabs = S.pairings.length > 1 ? '<div class="tabs">' + S.pairings.map(function (x) {
      var unread = x.mailbox !== p.mailbox && box(x.mailbox).messages.some(function (m) { return !m.read; });
      return '<button class="tab' + (x.mailbox === p.mailbox ? ' on' : '') + '" data-act="tab" data-box="' + esc(x.mailbox) + '">' + esc(x.label || 'Jimmy') + (unread ? '<i class="dot"></i>' : '') + '</button>';
    }).join('') + '</div>' : '';
    var online = b.remote && b.lastSeen && Date.now() - b.lastSeen < 7 * 60000;
    var status = b.gone ? '<div class="status bad">This phone was removed in Jimmy. Pair it again from Settings › Phone.</div>'
      : b.error ? '<div class="status bad">Can’t reach the relay: ' + esc(b.error) + '</div>'
      : b.remote ? '<div class="status remote"><i class="led on"></i><span>Remote control is on' + (online ? '' : ' (Jimmy not heard from since ' + esc(ago(b.lastSeen)) + ')') + '</span><div class="spacer"></div><button class="link" data-act="remote-off">Turn off</button></div>'
      : '<div class="status"><i class="led"></i>Remote control is off in Jimmy: messages and replies resume when it is turned on there.</div>';
    var list = b.messages.length ? b.messages.slice().reverse().map(function (m) {
      return '<div class="msg k-' + esc(m.kind) + (m.read ? '' : ' new') + '"><div class="ico">' + (ICON[m.kind] || 'i') + '</div><div class="txt">' +
        '<div class="title">' + esc(m.title) + '</div>' +
        (m.body ? '<div class="body">' + esc(m.body) + '</div>' : '') +
        '<div class="meta">' + (m.project ? esc(m.project) + ' · ' : '') + esc(ago(m.at)) + '</div>' + actions(m, b) + '</div></div>';
    }).join('') : '<div class="empty muted">No messages yet. While remote control is on, Jimmy sends one when an export finishes or fails, when Claude finishes a task, or when Claude needs you.</div>';
    var unreadCount = b.messages.filter(function (m) { return !m.read; }).length;
    var menu = S.menu ? '<div class="menu-card card">' +
      (unreadCount ? '<button class="row-btn" data-act="read-all">Mark all as read (' + unreadCount + ')</button>' : '') +
      '<button class="row-btn" data-act="add">Pair with another Jimmy account…</button>' +
      '<button class="row-btn danger" data-act="unpair">Remove this phone from "' + esc(p.label || 'Jimmy') + '"</button></div>' : '';
    return tabs + status + notifCard() + menu + '<div class="list">' + list + '</div>';
  }

  function render() {
    var paired = S.pairings.length && !S.adding && !(S.pairCode && IOS && !STANDALONE);
    var head = '<header><img src="/icon-192.png" alt=""><h1>Jimmy</h1><div class="spacer"></div>' +
      (paired ? '<button class="icon-btn" data-act="refresh" title="Refresh">⟳</button><button class="icon-btn" data-act="menu" title="More">⋯</button>'
        : S.pairings.length ? '<button class="link" data-act="back">Back</button>' : '') + '</header>';
    var focused = document.activeElement && document.activeElement.id;
    root.innerHTML = head + '<main>' + (paired ? main() : welcome()) + '</main>' + (S.toast ? '<div class="toast">' + esc(S.toast) + '</div>' : '');
    if (focused === 'code' || focused === 'draft') { var el = document.getElementById(focused); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }
  }
  // a refresh while a reply is being typed keeps it (and the focus)
  function renderKeepingDraft() { var d = document.getElementById('draft'); if (d) S.draft = d.value; render(); }

  root.addEventListener('click', function (e) {
    var t = e.target.closest('[data-act]');
    if (!t || t.tagName === 'FORM') return;
    var act = t.getAttribute('data-act');
    var id = Number(t.getAttribute('data-id')) || null;
    var b = cur() && box(cur().mailbox);
    var m = id && b ? b.messages.find(function (x) { return x.id === id; }) : null;
    if (act === 'tab') { S.active = t.getAttribute('data-box'); S.menu = false; S.compose = null; render(); refresh(); }
    else if (act === 'notif') subscribe(true);
    else if (act === 'refresh') refresh();
    else if (act === 'menu') { S.menu = !S.menu; render(); }
    else if (act === 'add') { S.adding = true; S.menu = false; render(); }
    else if (act === 'back') { S.adding = false; S.pairCode = null; history.replaceState(null, '', '/'); render(); }
    else if (act === 'unpair') unpair(cur());
    else if (act === 'pair-here') { var c = S.pairCode; S.pairCode = null; pairWith(c); }
    else if (act === 'read' && m) markRead([m.id]);
    else if (act === 'read-all') { S.menu = false; markRead([], true); }
    else if (act === 'compose' && m) { S.compose = m.id; S.draft = ''; render(); var d = document.getElementById('draft'); if (d) d.focus(); }
    else if (act === 'cancel') { S.compose = null; S.draft = ''; render(); }
    else if (act === 'allow' && m) command({ type: 'allow', mid: m.id }, 'Allowed: Claude carries on');
    else if (act === 'deny' && m) command({ type: 'deny', mid: m.id }, 'Denied');
    else if (act === 'answer' && m) command({ type: 'answer', mid: m.id, text: (m.ref.options || [])[Number(t.getAttribute('data-opt'))] }, 'Answered');
    else if (act === 'remote-off') { if (confirm('Turn off remote control in Jimmy? Jimmy stops sending messages and taking commands until it is turned on again at the computer.')) command({ type: 'remote-off' }, 'Remote control is being turned off'); }
  });
  root.addEventListener('submit', function (e) {
    e.preventDefault();
    var f = e.target;
    if (f.getAttribute('data-act') === 'send') {
      var id = Number(f.getAttribute('data-id'));
      var m = box(cur().mailbox).messages.find(function (x) { return x.id === id; });
      var text = (document.getElementById('draft') || {}).value || '';
      if (!m) return;
      var answering = m.kind === 'ask' && m.ref && m.ref.tool === 'AskUserQuestion' && !m.state;
      if (answering && !text.trim()) { toast('Type an answer first'); return; }
      command(answering ? { type: 'answer', mid: m.id, text: text } : { type: 'send', mid: m.id, text: text }, answering ? 'Answered' : 'Sent to Claude in Jimmy');
      return;
    }
    var el = document.getElementById('code');
    S.adding = false;
    pairWith(el ? el.value : '');
  });
  root.addEventListener('input', function (e) {
    if (e.target.id === 'code') S.typed = e.target.value;
    if (e.target.id === 'draft') S.draft = e.target.value;
  });

  // ------------------------------------------------------------------ start
  function start() {
    var reg = 'serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js').catch(function () {}) : Promise.resolve();
    // the service worker got a push (or a notification was tapped): show it now
    if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', function (e) {
      if (e.data && e.data.open && e.data.open.mailbox) S.active = e.data.open.mailbox;
      if (S.pairings.length) refresh();
    });
    if ('serviceWorker' in navigator && navigator.serviceWorker.startMessages) navigator.serviceWorker.startMessages();
    var hashBox = /#m=([a-f0-9]+)/.exec(location.hash);
    var code = cleanCode(new URLSearchParams(location.search).get('pair'));
    Promise.all([store.get('pairings'), reg]).then(function (a) {
      S.pairings = a[0] || [];
      S.active = hashBox ? hashBox[1] : (S.pairings[0] && S.pairings[0].mailbox);
      return notifState();
    }).then(function () {
      if (code && !(IOS && !STANDALONE)) return pairWith(code);
      if (code) S.pairCode = code;
      render();
      return refresh();
    }).then(function () {
      // the push subscription can change (the browser renews it): give the current one to every mailbox again
      if (S.notif === 'on' && S.pairings.length) subscribe(false);
    }).catch(function (e) { root.innerHTML = '<div class="center error">Jimmy could not start: ' + esc(e.message) + '</div>'; });
    // every 15 s while open (every 3 s for a minute after sending something), and at once when the app comes back
    var lastPoll = 0;
    setInterval(function () {
      if (document.visibilityState !== 'visible' || !S.pairings.length) return;
      var every = Date.now() < fastUntil ? 3000 : 15000;
      if (Date.now() - lastPoll >= every) { lastPoll = Date.now(); refresh(); }
    }, 1000);
    var back = function () { if (document.visibilityState === 'visible' && S.pairings.length) { lastPoll = Date.now(); refresh(); } };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    window.addEventListener('pageshow', back);
  }
  start();
})();
