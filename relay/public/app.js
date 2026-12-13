// Jimmy on the phone: what Jimmy sends (exports, Claude finishing a task or needing you, review comments), sorted
// into sections, one set per Jimmy account this phone is paired with, with notifications when something new arrives.
// While remote control is on, a message can be sent to Claude to act on, Claude's questions answered, a project's
// Claude given a task (Chat), and its details, frames or an export asked for; Activity shows what Jimmy is doing.
// Notes left under Duet are read by Claude Duet (its jimmy_notes tool) the next time it runs.
(function () {
  'use strict';
  var store = self.jimmyStore;
  var root = document.getElementById('app');
  var ua = navigator.userAgent;
  var IOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  var STANDALONE = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  var PUSH_OK = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  var S = {
    pairings: [], active: null, boxes: {}, // boxes[mailbox] = { label, lastSeen, remote, standby, online, messages, commands, activity, projects, notes, error, gone }
    pairCode: null, pairError: '', pairing: false, notif: 'unknown', notifError: '', menu: false, typed: '',
    tab: null, // needs | updates | reviews | exports | activity | chat | duet
    compose: null, draft: '', busy: null, toast: '', // compose: id of the message whose "Send to Claude" box is open
    open: null, details: {}, // open: the message shown whole; details[id] = its whole text (fetched once)
    chatPid: null, results: {}, // results[command id] = { text, frames } (project details, frames)
  };
  var TABS = [
    { id: 'needs', label: 'Needs you' }, { id: 'updates', label: 'Updates' }, { id: 'reviews', label: 'Reviews' },
    { id: 'exports', label: 'Exports' }, { id: 'activity', label: 'Activity' }, { id: 'chat', label: 'Chat' }, { id: 'duet', label: 'Duet' },
  ];
  // which section a message goes in (messages from older Jimmys have no category)
  function section(m) {
    var c = m.cat || (m.kind === 'ask' ? 'needs' : m.kind === 'done' || (m.kind === 'failed' && /^Export/.test(m.title)) ? 'export' : m.kind === 'duet' ? 'duet' : 'claude');
    return c === 'needs' ? 'needs' : c === 'review' ? 'reviews' : c === 'export' ? 'exports' : c === 'duet' ? 'duet' : 'updates';
  }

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
  // a little Markdown (what Claude's replies use): headings, bold, lists, rules, links
  function md(text) {
    var out = [], list = false;
    String(text || '').split('\n').forEach(function (line) {
      var l = esc(line)
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
        .replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,;:!?]|$)/g, '$1<i>$2</i>')
        .replace(/(https?:\/\/[^\s<)]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
      var li = /^\s*(?:[-*+•]|\d+[.)])\s+(.*)$/.exec(l);
      if (li) { if (!list) { out.push('<ul>'); list = true; } out.push('<li>' + li[1] + '</li>'); return; }
      if (list) { out.push('</ul>'); list = false; }
      var h = /^#{1,6}\s+(.*)$/.exec(l);
      if (h) out.push('<h3>' + h[1] + '</h3>');
      else if (/^\s*-{3,}\s*$/.test(line)) out.push('<hr>');
      else if (!line.trim()) out.push('<div class="gap"></div>');
      else out.push('<p>' + l + '</p>');
    });
    if (list) out.push('</ul>');
    return out.join('');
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
  function box(id) { return S.boxes[id] || (S.boxes[id] = { messages: [], commands: [], notes: [], projects: [], lastSeen: 0 }); }
  function cur() { return S.pairings.find(function (p) { return p.mailbox === S.active; }) || S.pairings[0] || null; }
  function toast(t) { S.toast = t; render(); clearTimeout(toast.timer); toast.timer = setTimeout(function () { S.toast = ''; render(); }, 3500); }
  function needsYou(m) { return section(m) === 'needs' && !m.state; }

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
        b.label = r.label; b.lastSeen = r.desk.lastSeen; b.remote = r.remote; b.standby = !!r.standby; b.online = r.online !== false;
        b.error = ''; b.gone = false; b.loaded = true;
        b.messages = r.messages; b.commands = r.commands || []; b.notes = r.notes || []; b.projects = r.projects || [];
        b.activity = r.activity || null; b.activityAt = r.activityAt || null;
        if (r.label && r.label !== p.label) { p.label = r.label; store.set('pairings', S.pairings); }
      }).catch(function (e) { b.error = e.message; b.gone = e.status === 401; });
    })).then(function () {
      refreshing = null;
      fetchResults();
      renderKeepingDraft();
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

  // the answers to "Details" and "Frames" (fetched once each, when they are ready)
  function fetchResults() {
    var p = cur();
    if (!p) return;
    box(p.mailbox).commands.forEach(function (c) {
      if (c.more && c.status !== 'queued' && c.status !== 'taken' && !S.results[c.id] && (c.type === 'info' || c.type === 'frames')) {
        S.results[c.id] = { loading: true };
        api('/api/phone/commands/' + c.id, {}, p).then(function (r) { S.results[c.id] = r.data || { text: r.result }; renderKeepingDraft(); })
          .catch(function () { delete S.results[c.id]; });
      }
    });
  }

  function markRead(ids, all) {
    var p = cur();
    var b = box(p.mailbox);
    b.messages.forEach(function (m) { if (all || ids.indexOf(m.id) >= 0) m.read = true; });
    render(); updateBadge();
    return api('/api/phone/read', { method: 'POST', body: all ? { all: true } : { ids: ids } }, p).catch(function (e) { toast(e.message); });
  }

  function command(body, okText) {
    var p = cur();
    S.busy = body.mid || body.type; render();
    return api('/api/phone/commands', { method: 'POST', body: body }, p).then(function (r) {
      S.compose = null; S.draft = '';
      toast(r.already ? 'It is already on' : okText); soon();
      return refresh();
    }).catch(function (e) { toast(e.message); }).then(function () { S.busy = null; render(); });
  }

  function openMessage(m) {
    S.open = m.id; render(); window.scrollTo(0, 0);
    if (!m.read) markRead([m.id]);
    if (m.more && S.details[m.id] == null) {
      api('/api/phone/messages/' + m.id, {}, cur()).then(function (r) { S.details[m.id] = r.detail || ''; render(); })
        .catch(function (e) { S.details[m.id] = ''; toast(e.message); });
    }
  }

  // ------------------------------------------------------------------ screens
  var ICON = { done: '✓', failed: '✕', ask: '?', chat: '✦', test: '•', info: 'i', duet: 'D' };
  var CMD_LABEL = { send: 'Sent to Claude', allow: 'Allow', deny: 'Deny', answer: 'Answer', 'remote-off': 'Turn off remote control', 'remote-on': 'Turn on remote control', info: 'Details', frames: 'Frames', export: 'Export', 'review-add': 'Review comments', 'review-reply': 'Review reply', 'review-list': 'Review', job: 'Export status' };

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

  function statusLine(b) {
    if (b.gone) return '<div class="status bad">This phone was removed in Jimmy. Pair it again from Settings › Phone.</div>';
    if (b.error) return '<div class="status bad">Can’t reach the relay: ' + esc(b.error) + '</div>';
    if (!b.loaded) return '';
    var busy = S.busy === 'remote-on';
    if (b.remote && b.online) return '<div class="status remote"><i class="led on"></i><span>Remote control is on</span><div class="spacer"></div><button class="link" data-act="remote-off">Turn off</button></div>';
    if (b.remote || (b.standby && !b.online)) {
      return '<div class="status bad"><i class="led bad"></i><span>Your laptop looks off or offline: Jimmy was last heard from ' + esc(ago(b.lastSeen)) + '. Remote control works again once the laptop is on and Jimmy is open.</span></div>';
    }
    if (b.standby) return '<div class="status"><i class="led"></i><span>Remote control is off</span><div class="spacer"></div><button class="chip primary" data-act="remote-on"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Turning on…' : 'Turn on') + '</button></div>';
    return '<div class="status"><i class="led"></i><span>Remote control is off in Jimmy. To turn it on from here, allow it in Jimmy’s Settings › Phone.</span></div>';
  }

  // the buttons under one message
  function actions(m, b, full) {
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
    if (m.more && !full) btns.push('<button class="chip" data-act="open" data-id="' + m.id + '">More</button>');
    if (remote && m.kind === 'ask' && ref.rid && !m.state) {
      if (ref.tool === 'AskUserQuestion') {
        (ref.options || []).forEach(function (o, i) { btns.push('<button class="chip primary" data-act="answer" data-id="' + m.id + '" data-opt="' + i + '"' + (busy ? ' disabled' : '') + '>' + esc(o) + '</button>'); });
      } else {
        btns.push('<button class="chip primary" data-act="allow" data-id="' + m.id + '"' + (busy ? ' disabled' : '') + '>Allow</button>');
        btns.push('<button class="chip" data-act="deny" data-id="' + m.id + '"' + (busy ? ' disabled' : '') + '>Deny</button>');
      }
    }
    if (ref.url) {
      btns.push('<a class="chip primary" href="' + esc(ref.url) + '" target="_blank" rel="noopener">Open</a>');
      btns.push('<button class="chip" data-act="copy" data-url="' + esc(ref.url) + '">Copy link</button>');
    }
    if (remote && m.pid) btns.push('<button class="chip" data-act="compose" data-id="' + m.id + '">' + (m.kind === 'ask' && ref.tool === 'AskUserQuestion' && !m.state ? 'Answer…' : 'Send to Claude to do it…') + '</button>');
    if (!m.read) btns.push('<button class="chip ghost" data-act="read" data-id="' + m.id + '">Mark as read</button>');
    if (btns.length) out += '<div class="actions">' + btns.join('') + '</div>';
    if (S.compose === m.id) {
      var answering = m.kind === 'ask' && ref.tool === 'AskUserQuestion' && !m.state;
      out += '<form class="compose" data-act="send" data-id="' + m.id + '"><textarea id="draft" class="input" rows="3" placeholder="' +
        (answering ? 'Your answer' : 'What should Claude do? Claude in Jimmy does it (this message goes with it)') + '">' + esc(S.draft) + '</textarea>' +
        '<div class="compose-row"><button type="button" class="link" data-act="cancel">Cancel</button><div class="spacer"></div>' +
        '<button class="btn primary"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Sending…' : answering ? 'Answer' : 'Send to Claude') + '</button></div></form>';
    }
    return out;
  }

  function msgRow(m, b) {
    return '<div class="msg k-' + esc(m.kind) + (m.read ? '' : ' new') + '"><div class="ico">' + (ICON[m.kind] || 'i') + '</div><div class="txt">' +
      '<div class="title"' + (m.more ? ' data-act="open" data-id="' + m.id + '"' : '') + '>' + esc(m.title) + '</div>' +
      (m.body ? '<div class="body"' + (m.more ? ' data-act="open" data-id="' + m.id + '"' : '') + '>' + esc(m.body) + '</div>' : '') +
      '<div class="meta">' + (m.project ? esc(m.project) + ' · ' : '') + esc(ago(m.at)) + '</div>' + actions(m, b, false) + '</div></div>';
  }

  // one message, whole (tapped from a list)
  function detailView(m, b) {
    var d = S.details[m.id];
    var text = !m.more ? m.body : d == null ? '<p class="muted">Loading…</p>' : md(d || m.body);
    return '<div class="detail"><button class="link" data-act="close">‹ Back</button>' +
      '<div class="msg k-' + esc(m.kind) + '"><div class="ico">' + (ICON[m.kind] || 'i') + '</div><div class="txt"><div class="title">' + esc(m.title) + '</div>' +
      '<div class="meta">' + (m.project ? esc(m.project) + ' · ' : '') + esc(ago(m.at)) + '</div></div></div>' +
      '<div class="prose">' + (m.more ? text : md(m.body)) + '</div>' + actions(m, b, true) + '</div>';
  }

  var EMPTY = {
    needs: 'Nothing needs you. When Claude asks a question or needs a permission, it shows here.',
    updates: 'No updates yet. When Claude finishes a task, a short note shows here: tap it for the whole reply and how far it got.',
    reviews: 'No review news yet. Review fixes Claude finished and comments added from Frame.io show here.',
    exports: 'No exports yet. Finished and failed exports show here, with a link when one was shared.',
    duet: '',
  };
  function list(b, sec) {
    var ms = b.messages.filter(function (m) { return section(m) === sec; }).reverse();
    if (!ms.length) return '<div class="empty muted">' + esc(EMPTY[sec]) + '</div>';
    return '<div class="list">' + ms.map(function (m) { return msgRow(m, b); }).join('') + '</div>';
  }

  function activityView(b) {
    if (!b.remote) return '<div class="empty muted">Activity shows while remote control is on.</div>';
    var items = (b.activity && b.activity.items) || [];
    var when = b.activityAt ? '<div class="meta center-meta">As of ' + esc(ago(b.activityAt)) + (b.online ? '' : ' (the laptop looks offline)') + '</div>' : '';
    if (!items.length) return '<div class="empty muted">Nothing running in Jimmy right now.</div>' + when;
    return '<div class="list">' + items.map(function (x) {
      var pct = x.progress != null ? Math.round(x.progress * 100) : null;
      return '<div class="act"><div class="title">' + esc(x.text) + (pct != null ? ' <span class="muted">' + pct + '%</span>' : '') + '</div>' +
        (pct != null ? '<div class="bar"><i style="width:' + pct + '%"></i></div>' : '') +
        '<div class="meta">' + esc([x.project, x.detail].filter(Boolean).join(' · ')) + '</div></div>';
    }).join('') + '</div>' + when;
  }

  // Chat: a project's Claude, given tasks from here; and its details, frames or an export
  function chatView(b) {
    var projects = b.projects || [];
    if (!projects.length) return '<div class="empty muted">Jimmy hasn’t listed its projects yet: they show once remote control is on.</div>';
    if (!S.chatPid || !projects.some(function (x) { return x.id === S.chatPid; })) {
      var lastMsg = b.messages.slice().reverse().find(function (m) { return m.pid; });
      S.chatPid = (lastMsg && projects.some(function (x) { return x.id === lastMsg.pid; }) ? lastMsg.pid : projects[0].id);
    }
    var pid = S.chatPid;
    var pick = '<select id="chat-pid" class="input select">' + projects.map(function (x) { return '<option value="' + esc(x.id) + '"' + (x.id === pid ? ' selected' : '') + '>' + esc(x.name) + '</option>'; }).join('') + '</select>';
    var items = [];
    b.commands.forEach(function (c) {
      if (c.pid !== pid || ['send', 'info', 'frames', 'export'].indexOf(c.type) < 0) return;
      items.push({ at: c.at, me: true, c: c });
    });
    b.messages.forEach(function (m) { if (m.pid === pid && (section(m) !== 'duet')) items.push({ at: m.at, m: m }); });
    items.sort(function (x, y) { return x.at - y.at; });
    var convo = items.slice(-40).map(function (it) {
      if (it.me) {
        var c = it.c;
        var said = c.type === 'send' ? (c.text || (c.mid ? 'Take this over' : '')) : c.type === 'info' ? 'Project details' : c.type === 'frames' ? 'Show frames' : 'Export and share';
        var st = c.status === 'queued' || c.status === 'taken' ? '<span class="wait">waiting for Jimmy…</span>' : c.status === 'failed' || c.status === 'dropped' ? '<span class="bad">' + esc(c.result || 'It did not work') + '</span>' : esc(c.result || 'Done');
        var who = c.src === 'duet' ? 'Duet' : 'You';
        var answer = '';
        var r = S.results[c.id];
        if (r && !r.loading) {
          answer = '<div class="bubble">' + (r.text ? '<div class="prose small">' + md(r.text) + '</div>' : '') +
            (r.frames || []).map(function (f) { return '<figure><img alt="" src="data:image/jpeg;base64,' + f.jpeg + '"><figcaption>' + esc(f.label) + '</figcaption></figure>'; }).join('') + '</div>';
        }
        return '<div class="bubble me"><div class="who">' + who + ' · ' + esc(ago(c.at)) + '</div>' + esc(said) + '<div class="meta">' + st + '</div></div>' + answer;
      }
      var m = it.m;
      return '<div class="bubble" data-act="open" data-id="' + m.id + '"><div class="who">' + esc(m.title) + ' · ' + esc(ago(m.at)) + '</div>' + esc(m.body || '') + (m.more ? '<div class="meta link-ish">More ›</div>' : '') + '</div>';
    }).join('');
    var off = !b.remote || !b.online;
    var busy = S.busy === 'send' || S.busy === 'info' || S.busy === 'frames' || S.busy === 'export';
    return '<div class="chat-head">' + pick + '</div>' +
      '<div class="quick"><button class="chip" data-act="q-info"' + (off ? ' disabled' : '') + '>Details</button><button class="chip" data-act="q-frames"' + (off ? ' disabled' : '') + '>Show frames</button><button class="chip" data-act="q-export"' + (off ? ' disabled' : '') + '>Export and share</button></div>' +
      '<div class="convo">' + (convo || '<div class="empty muted">Tell this project’s Claude what to do. It works in Jimmy on the computer and its reply comes back here.</div>') + '</div>' +
      '<form class="compose" data-act="chat"><textarea id="draft" class="input" rows="2" placeholder="' + (off ? 'Remote control is off' : 'What should Claude do in this project?') + '"' + (off ? ' disabled' : '') + '>' + esc(S.draft) + '</textarea>' +
      '<div class="compose-row"><div class="spacer"></div><button class="btn primary"' + (off || busy ? ' disabled' : '') + '>' + (busy ? 'Sending…' : 'Send to Claude') + '</button></div></form>';
  }

  // Duet: notes for Claude Duet (it reads them with jimmy_notes) and what Duet sent back
  function duetView(b) {
    var items = b.notes.map(function (n) { return { at: n.at, n: n }; })
      .concat(b.messages.filter(function (m) { return section(m) === 'duet'; }).map(function (m) { return { at: m.at, m: m }; }))
      .sort(function (x, y) { return x.at - y.at; });
    var convo = items.slice(-60).map(function (it) {
      if (it.n) return '<div class="bubble me"><div class="who">You · ' + esc(ago(it.n.at)) + '</div>' + esc(it.n.text) + '<div class="meta">' + (it.n.read ? 'Duet has read it' : 'Duet reads it when it next runs') + '</div></div>';
      var m = it.m;
      return '<div class="bubble"' + (m.more ? ' data-act="open" data-id="' + m.id + '"' : '') + '><div class="who">Duet · ' + esc(ago(m.at)) + (m.project ? ' · ' + esc(m.project) : '') + '</div><b>' + esc(m.title) + '</b>' + (m.body ? '<div>' + esc(m.body) + '</div>' : '') + (m.more ? '<div class="meta link-ish">More ›</div>' : '') + '</div>';
    }).join('');
    return '<p class="hint muted">Notes for Claude Duet: it reads them (with its Jimmy connector) the next time it runs, for example when you ask it to “check my Jimmy notes”. What Duet sends back shows here too.</p>' +
      '<div class="convo">' + (convo || '<div class="empty muted">No notes yet.</div>') + '</div>' +
      '<form class="compose" data-act="note"><textarea id="draft" class="input" rows="2" placeholder="A note for Duet">' + esc(S.draft) + '</textarea>' +
      '<div class="compose-row"><div class="spacer"></div><button class="btn primary"' + (S.busy === 'note' ? ' disabled' : '') + '>Leave the note</button></div></form>';
  }

  function main() {
    var p = cur();
    var b = box(p.mailbox);
    var accounts = S.pairings.length > 1 ? '<div class="tabs">' + S.pairings.map(function (x) {
      var unread = x.mailbox !== p.mailbox && box(x.mailbox).messages.some(function (m) { return !m.read; });
      return '<button class="tab' + (x.mailbox === p.mailbox ? ' on' : '') + '" data-act="account" data-box="' + esc(x.mailbox) + '">' + esc(x.label || 'Jimmy') + (unread ? '<i class="dot"></i>' : '') + '</button>';
    }).join('') + '</div>' : '';
    var unreadCount = b.messages.filter(function (m) { return !m.read; }).length;
    var menu = S.menu ? '<div class="menu-card card">' +
      (unreadCount ? '<button class="row-btn" data-act="read-all">Mark all as read (' + unreadCount + ')</button>' : '') +
      '<button class="row-btn" data-act="add">Pair with another Jimmy account…</button>' +
      '<button class="row-btn danger" data-act="unpair">Remove this phone from "' + esc(p.label || 'Jimmy') + '"</button></div>' : '';
    var open = S.open && b.messages.find(function (m) { return m.id === S.open; });
    if (open) return accounts + statusLine(b) + menu + detailView(open, b);
    if (!S.tab) { S.tab = b.messages.some(needsYou) ? 'needs' : 'updates'; S.jump = true; }
    var counts = {};
    b.messages.forEach(function (m) { var s = section(m); if (s === 'needs' ? needsYou(m) : !m.read) counts[s] = (counts[s] || 0) + 1; });
    var running = b.remote && b.activity && b.activity.items ? b.activity.items.length : 0;
    var secs = '<div class="tabs sections">' + TABS.map(function (t) {
      var n = t.id === 'activity' ? running : counts[t.id] || 0;
      return '<button class="tab' + (S.tab === t.id ? ' on' : '') + (t.id === 'needs' && n ? ' hot' : '') + '" data-act="section" data-tab="' + t.id + '">' + esc(t.label) + (n ? ' <span class="count">' + n + '</span>' : '') + '</button>';
    }).join('') + '</div>';
    var body = S.tab === 'activity' ? activityView(b) : S.tab === 'chat' ? chatView(b) : S.tab === 'duet' ? duetView(b) : list(b, S.tab);
    return accounts + statusLine(b) + notifCard() + menu + secs + body;
  }

  function render() {
    var paired = S.pairings.length && !S.adding && !(S.pairCode && IOS && !STANDALONE);
    var head = '<header><img src="/icon-192.png" alt=""><h1>Jimmy</h1><div class="spacer"></div>' +
      (paired ? '<button class="icon-btn" data-act="refresh" title="Refresh">⟳</button><button class="icon-btn" data-act="menu" title="More">⋯</button>'
        : S.pairings.length ? '<button class="link" data-act="back">Back</button>' : '') + '</header>';
    var focused = document.activeElement && document.activeElement.id;
    var tabsEl = root.querySelector('.sections');
    var tabsScroll = tabsEl ? tabsEl.scrollLeft : 0;
    root.innerHTML = head + '<main>' + (paired ? main() : welcome()) + '</main>' + (S.toast ? '<div class="toast">' + esc(S.toast) + '</div>' : '');
    var t2 = root.querySelector('.sections');
    if (t2) t2.scrollLeft = tabsScroll;
    // a section just chosen: its tab in view; Chat and Duet open at the newest
    if (S.jump && t2) {
      S.jump = false;
      var on = t2.querySelector('.tab.on');
      if (on) t2.scrollLeft = Math.max(0, on.offsetLeft - (t2.clientWidth - on.offsetWidth) / 2);
      if (S.tab === 'chat' || S.tab === 'duet') window.scrollTo(0, document.body.scrollHeight); else window.scrollTo(0, 0);
    }
    if (focused === 'code' || focused === 'draft') { var el = document.getElementById(focused); if (el && !el.disabled) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }
  }
  // a refresh while a reply is being typed keeps it (and the focus)
  function renderKeepingDraft() { var d = document.getElementById('draft'); if (d) S.draft = d.value; render(); }

  root.addEventListener('click', function (e) {
    var t = e.target.closest('[data-act]');
    if (!t || t.tagName === 'FORM') return;
    if (e.target.closest('a[href]')) return;
    var act = t.getAttribute('data-act');
    var id = Number(t.getAttribute('data-id')) || null;
    var b = cur() && box(cur().mailbox);
    var m = id && b ? b.messages.find(function (x) { return x.id === id; }) : null;
    if (act === 'account') { S.active = t.getAttribute('data-box'); S.menu = false; S.compose = null; S.open = null; S.tab = null; S.chatPid = null; render(); refresh(); }
    else if (act === 'section') { S.tab = t.getAttribute('data-tab'); S.compose = null; S.draft = ''; S.jump = true; render(); }
    else if (act === 'notif') subscribe(true);
    else if (act === 'refresh') refresh();
    else if (act === 'menu') { S.menu = !S.menu; render(); }
    else if (act === 'add') { S.adding = true; S.menu = false; render(); }
    else if (act === 'back') { S.adding = false; S.pairCode = null; history.replaceState(null, '', '/'); render(); }
    else if (act === 'unpair') unpair(cur());
    else if (act === 'pair-here') { var c = S.pairCode; S.pairCode = null; pairWith(c); }
    else if (act === 'open' && m) openMessage(m);
    else if (act === 'close') { S.open = null; S.compose = null; render(); }
    else if (act === 'read' && m) markRead([m.id]);
    else if (act === 'read-all') { S.menu = false; markRead([], true); }
    else if (act === 'copy') {
      var url = t.getAttribute('data-url');
      (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject(new Error('no clipboard'))).then(function () { toast('Link copied'); }, function () { prompt('Copy the link:', url); });
    }
    else if (act === 'compose' && m) { S.compose = m.id; S.draft = ''; render(); var d = document.getElementById('draft'); if (d) d.focus(); }
    else if (act === 'cancel') { S.compose = null; S.draft = ''; render(); }
    else if (act === 'allow' && m) command({ type: 'allow', mid: m.id }, 'Allowed: Claude carries on');
    else if (act === 'deny' && m) command({ type: 'deny', mid: m.id }, 'Denied');
    else if (act === 'answer' && m) command({ type: 'answer', mid: m.id, text: (m.ref.options || [])[Number(t.getAttribute('data-opt'))] }, 'Answered: Claude carries on');
    else if (act === 'remote-on') command({ type: 'remote-on' }, 'Turning remote control on…');
    else if (act === 'remote-off') { if (confirm('Turn off remote control in Jimmy? Jimmy stops sending messages and taking commands until it is turned on again.')) command({ type: 'remote-off' }, 'Remote control is being turned off'); }
    else if (act === 'q-info') command({ type: 'info', pid: S.chatPid }, 'Asking Jimmy for the details…');
    else if (act === 'q-frames') command({ type: 'frames', pid: S.chatPid, args: { count: 4, size: 720 } }, 'Jimmy is rendering 4 frames…');
    else if (act === 'q-export') {
      var name = ((b.projects || []).find(function (x) { return x.id === S.chatPid; }) || {}).name || 'this project';
      if (confirm('Export "' + name + '" (high quality) and make a share link for 3 days?')) command({ type: 'export', pid: S.chatPid, args: { quality: 'high', share: true } }, 'Export started: the link comes under Exports');
    }
  });
  root.addEventListener('change', function (e) {
    if (e.target.id === 'chat-pid') { S.chatPid = e.target.value; S.draft = ''; S.jump = true; render(); }
  });
  root.addEventListener('submit', function (e) {
    e.preventDefault();
    var f = e.target;
    var act = f.getAttribute('data-act');
    var text = (document.getElementById('draft') || {}).value || '';
    if (act === 'send') {
      var id = Number(f.getAttribute('data-id'));
      var m = box(cur().mailbox).messages.find(function (x) { return x.id === id; });
      if (!m) return;
      var answering = m.kind === 'ask' && m.ref && m.ref.tool === 'AskUserQuestion' && !m.state;
      if (answering && !text.trim()) { toast('Type an answer first'); return; }
      command(answering ? { type: 'answer', mid: m.id, text: text } : { type: 'send', mid: m.id, text: text }, answering ? 'Answered: Claude carries on' : 'Sent to Claude: it’s working on it');
      return;
    }
    if (act === 'chat') {
      if (!text.trim()) { toast('Type what Claude should do'); return; }
      command({ type: 'send', pid: S.chatPid, text: text }, 'Sent to Claude: it’s working on it');
      return;
    }
    if (act === 'note') {
      if (!text.trim()) { toast('Type a note first'); return; }
      S.busy = 'note'; render();
      api('/api/phone/notes', { method: 'POST', body: { text: text } }, cur()).then(function () { S.draft = ''; toast('Left for Duet'); return refresh(); })
        .catch(function (err) { toast(err.message); }).then(function () { S.busy = null; render(); });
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
      if (e.data && e.data.open && e.data.open.mailbox) { S.active = e.data.open.mailbox; S.open = null; S.tab = null; }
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
    // every 15 s while open (every 3 s for a minute after sending something, and every 5 s on Activity), and at once
    // when the app comes back
    var lastPoll = 0;
    setInterval(function () {
      if (document.visibilityState !== 'visible' || !S.pairings.length) return;
      var every = Date.now() < fastUntil ? 3000 : S.tab === 'activity' ? 5000 : 15000;
      if (Date.now() - lastPoll >= every) { lastPoll = Date.now(); refresh(); }
    }, 1000);
    var back = function () { if (document.visibilityState === 'visible' && S.pairings.length) { lastPoll = Date.now(); refresh(); } };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    window.addEventListener('pageshow', back);
  }
  start();
})();
