// Remote control (the phone button on the top bar, and Settings › Phone): messages from Jimmy to your phone (an export
// finished or failed, Claude finished a task or needs you), and from the phone back to Claude, through your own relay
// (relay/ in the repository: a free Cloudflare Worker you deploy once). Off: Jimmy sends nothing (it only asks every
// 30 s whether the phone wants it on, if that is allowed).
// Each Claude account has its own mailbox, so a phone paired with one account only gets that account's projects. Claude
// Duet can use the same mailbox as a custom connector.
import { html, Modal, Button, Icon, IconButton, Toggle } from './common.js';
import { useEffect, useRef, useState } from 'preact/hooks';
import { get, post, put, socket } from '../core/api.js';
import { openDialog, notify } from '../core/notify.js';

const ago = (t) => {
  if (!t) return 'never';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
};
const fmtCode = (c) => (c?.length > 4 ? `${c.slice(0, 4)}-${c.slice(4)}` : c || '');

// the code and QR for one account; waits for a new phone to show up
function Pairing({ account, before, onDone, onCancel }) {
  const [pair, setPair] = useState(null);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const make = async () => {
    setError('');
    try { setPair(await post('/api/phone/pair', { account: account.dir })); } catch (e) { setError(e.message); }
  };
  useEffect(() => { make(); }, []);
  useEffect(() => {
    if (!pair) return undefined;
    const t = setInterval(async () => {
      setNow(Date.now());
      try {
        const { phones } = await post('/api/phone/phones', { account: account.dir });
        const fresh = phones.find((p) => !before.includes(p.id));
        if (fresh) { clearInterval(t); onDone(fresh); }
      } catch { /* try again */ }
    }, 3000);
    return () => clearInterval(t);
  }, [pair]);
  const left = pair ? Math.max(0, Math.round((pair.expires - now) / 1000)) : 0;
  return html`<div class="phone-pair">
    ${error ? html`<div class="error-box">${error}</div>` : null}
    ${pair ? html`<div class="phone-qr" dangerouslySetInnerHTML=${{ __html: pair.qr }}></div>
      <div class="phone-pair-text">
        <div><b>Scan this with your phone's camera.</b> It opens Jimmy on the phone and pairs it with the <b>${account.label}</b> account.</div>
        <div class="muted">Or open <code>${pair.url.replace(/\/\?pair=.*$/, '')}</code> on the phone and type <b class="phone-code">${fmtCode(pair.code)}</b></div>
        <div class="muted">${left ? `The code works for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} more, for one phone.` : 'The code has expired.'} On an iPhone, add the page to the Home Screen when it asks (notifications only work there).</div>
        <div class="phone-pair-actions">${!left ? html`<${Button} icon="refresh" onClick=${make}>New code</${Button}>` : html`<span class="spinner spinner-xs"></span><span class="muted">Waiting for the phone…</span>`}
          <${Button} kind="ghost" onClick=${onCancel}>Cancel</${Button}></div>
      </div>` : !error ? html`<div class="muted"><span class="spinner spinner-xs"></span> Making a code…</div>` : html`<${Button} kind="ghost" onClick=${onCancel}>Close</${Button}>`}
  </div>`;
}

const copy = (text, what) => { navigator.clipboard?.writeText(text); notify(`${what} copied`, 'success'); };

// Claude Duet: the relay as a custom connector (Claude › Customize › Connectors › Add custom connector), for every
// account (`all`: one key, each task runs on the account of the project it names) or for one account
function Connector({ account, all, connected, onChange }) {
  const target = all ? { all: true } : { account: account.dir };
  const [c, setC] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const make = async (fresh) => {
    setBusy(true); setError('');
    try { setC(await post('/api/phone/connector', { ...target, fresh })); onChange?.(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const remove = async () => {
    setBusy(true); setError('');
    try { await post('/api/phone/connector/remove', target); setC(null); onChange?.(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  if (!c) {
    return html`<div class="phone-duet">
      ${error ? html`<div class="error-box">${error}</div>` : null}
      <${Button} icon="link" kind=${all ? 'primary' : undefined} disabled=${busy} onClick=${() => make(false)}>${connected ? 'Show the Claude Duet connector' : all ? 'Connect Claude Duet' : 'Connect Claude Duet to this account only'}</${Button}>
      <span class="muted">${connected ? 'Connected' : all ? 'One connector for every account: each task runs on the Claude account of its project.' : "Only this account's projects."}</span>
    </div>`;
  }
  return html`<div class="phone-duet is-open">
    ${error ? html`<div class="error-box">${error}</div>` : null}
    <div class="dialog-hint">In Claude (the account you use with Duet): <b>Customize › Connectors › + › Add custom connector</b>. Name it Jimmy, paste the URL, and under the advanced settings add the request header below (no sign-in needed). ${all ? html`This one connector reaches the projects of every account here (${(c.accounts || []).join(', ')}): Jimmy runs each task on the Claude account of the project it names. ` : ''}Duet can read the messages any time; it can only tell Jimmy to do something while remote control is on.</div>
    <div class="phone-copy"><span>URL</span><code>${c.url}</code><${IconButton} icon="copy" title="Copy" onClick=${() => copy(c.url, 'URL')} /></div>
    <div class="phone-copy"><span>Header</span><code>Authorization: ${c.header.replace(/(Bearer \S{8})\S+/, '$1…')}</code><${IconButton} icon="copy" title="Copy the header value (Bearer …)" onClick=${() => copy(c.header, 'Header value')} /></div>
    <div class="dialog-hint">If headers can't be added, use this URL instead (the key is in it, so keep it private):</div>
    <div class="phone-copy"><span>URL with key</span><code>${c.urlWithKey.replace(/(\/mcp\/\S{14})\S+/, '$1…')}</code><${IconButton} icon="copy" title="Copy" onClick=${() => copy(c.urlWithKey, 'URL')} /></div>
    <div class="phone-pair-actions">
      <${Button} kind="ghost" icon="refresh" disabled=${busy} title="The old key stops working" onClick=${() => make(true)}>New key</${Button}>
      <${Button} kind="ghost" disabled=${busy} title="The connector stops working" onClick=${remove}>Disconnect</${Button}>
      <${Button} kind="ghost" onClick=${() => setC(null)}>Hide</${Button}>
    </div>
  </div>`;
}

export function PhoneDialog({ close, onBack }) {
  const [st, setSt] = useState(null);
  const [relay, setRelay] = useState('');
  const [setupKey, setSetupKey] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [pairing, setPairing] = useState(null); // account key
  const loaded = useRef(false);
  const load = async (refresh) => {
    try {
      const s = await get(`/api/phone${refresh ? '?refresh=1' : ''}`);
      setSt(s);
      if (!loaded.current) { setRelay(s.relay || ''); loaded.current = true; }
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(true); }, []);
  const done = () => { close(null); onBack?.(); };
  const change = async (patch) => {
    setError('');
    try { setSt(await put('/api/phone', patch)); } catch (e) { setError(e.message); }
  };
  const saveRelay = async () => {
    setBusy('relay'); setError('');
    try {
      const address = relay.trim().replace(/\/+$/, '');
      if (address) await post('/api/phone/check', { relay: address });
      if (address && st?.relay && address !== st.relay && st.accounts.some((a) => a.paired)) notify('Another relay: pair your phones again', 'info');
      setSt(await put('/api/phone', { relay: address, setupKey }));
      setRelay(address); setSetupKey('');
      notify(address ? 'Relay saved' : 'Relay removed: nothing goes to the phone', 'success');
    } catch (e) { setError(e.message); } finally { setBusy(''); }
  };
  const act = async (key, fn, okText) => {
    setBusy(key); setError('');
    try { const r = await fn(); if (okText) notify(typeof okText === 'function' ? okText(r) : okText, 'success'); await load(false); } catch (e) { setError(e.message); } finally { setBusy(''); }
  };
  const ready = !!st?.relay && st?.hasSetupKey;
  const ev = st?.events || {};
  return html`<${Modal} title="Phone" onClose=${done} width=${600} class="phone-dialog"
    footer=${html`<div class="dialog-hint">${st?.queued ? `${st.queued} message${st.queued > 1 ? 's' : ''} waiting for the relay` : ''}</div><div class="spacer"></div><${Button} kind="primary" onClick=${done}>${onBack ? 'Back to Settings' : 'Done'}</${Button}>`}>
    <div class="form">
      <div class="dialog-hint">While remote control is on, Jimmy sends a message to your phone when an export finishes or fails, when Claude finishes a task, and when Claude needs you, and from the phone you can send Claude a task, answer it, see what Jimmy is doing, ask for a project's details or frames, and export with a share link. Everything goes through your own relay (a small free service on your Cloudflare account) to Jimmy's phone app, which you add to the phone's home screen. Nothing on this computer is opened to the internet. While it is off, Jimmy sends nothing.</div>
      ${error ? html`<div class="error-box">${error}</div>` : null}
      <div class="field"><span>Relay</span>
        <input class="input" placeholder="https://jimmy-relay.<your name>.workers.dev" value=${relay} onInput=${(e) => setRelay(e.target.value)} onKeyDown=${(e) => e.stopPropagation()} />
        <div class="field-row phone-key-row">
          <input class="input" type="password" autocomplete="off" placeholder=${st?.hasSetupKey ? 'Setup key saved (paste a new one to change it)' : 'Setup key'} value=${setupKey} onInput=${(e) => setSetupKey(e.target.value)} onKeyDown=${(e) => e.stopPropagation()} />
          <${Button} icon="check" disabled=${busy === 'relay' || (relay.trim().replace(/\/+$/, '') === (st?.relay || '') && !setupKey.trim())} onClick=${saveRelay}>${busy === 'relay' ? 'Checking…' : 'Save'}</${Button}>
        </div>
        <div class="dialog-hint">Set it up once: <code>npx wrangler login</code>, then <code>node relay/deploy.mjs</code> in Jimmy's folder (see relay/README.md). It writes the address and the setup key to a text file to paste here. The free Cloudflare plan is plenty: while remote control is on, Jimmy checks in every 5 seconds, for all accounts at once (about 17,000 requests a day if it stays on all day, of the 100,000 the free plan allows); while it is off but the phone may turn it on, every 30 seconds (about 2,900 a day).</div>
      </div>
      ${st ? html`
      <div class="field"><span>Remote control</span>
        <${Toggle} checked=${st.remote} onChange=${(v) => change({ remote: v })} label=${st.remote ? (st.auto ? 'On (turned itself on while you were away)' : 'On') : 'Off'} />
        <${Toggle} checked=${st.phoneOn} onChange=${(v) => change({ phoneOn: v })} label="The phone can turn it on (Jimmy asks every 30 seconds while it is off)" />
        <${Toggle} checked=${st.autoAway} onChange=${(v) => change({ autoAway: v })} label=${`Turn on by itself after ${st.awayMin} minutes away from Jimmy (and off when I'm back)`} />
        <div class="dialog-hint">Also on the top bar: the phone button. Away means no click or key in Jimmy. With the phone allowed to turn it on, the phone app shows Turn on, or says the laptop looks off when Jimmy hasn't been heard from.</div>
      </div>
      <div class="field"><span>What</span>
        <${Toggle} checked=${ev.exports} onChange=${(v) => change({ events: { exports: v } })} label="An export finished or failed" />
        <${Toggle} checked=${ev.chatDone} onChange=${(v) => change({ events: { chatDone: v } })} label="Claude finished a task (a short summary; the whole reply and its progress when opened)" />
        <${Toggle} checked=${ev.ask} onChange=${(v) => change({ events: { ask: v } })} label="Claude needs you: a question or a permission" />
      </div>
      <div class="field"><span>Claude Duet</span>
        ${ready ? html`<${Connector} all connected=${st.duetAll} onChange=${() => load(false)} />` : html`<div class="muted">Save the relay address and setup key first.</div>`}
        <div class="dialog-hint">Tell Claude Duet (on any one Claude account) what to do, and the Claude in Jimmy that the project uses does it. Duet can also read a project's details and its Review tab, look at frames, add comments (from Frame.io, say) to the Review tab, and export with a share link to post on Slack or upload. A connector for one account only is under that account below.</div>
      </div>
      <div class="field"><span>Phones, per Claude account</span>
        ${!ready ? html`<div class="muted">Save the relay address and setup key first.</div>` : null}
        ${st.accounts.map((a) => html`<div class="phone-account ${a.paired ? 'is-paired' : ''}">
          <div class="phone-account-head">
            <${Icon} name="phone" size=${15} />
            <div class="phone-account-name"><b>${a.label}</b><div class="muted">${a.missing ? 'This account is no longer on this computer' : a.dir}</div></div>
            ${ready && !a.missing ? html`<${Button} icon="plus" disabled=${!!pairing} onClick=${() => setPairing(a.key)}>${a.phones.length ? 'Pair another phone' : 'Pair a phone'}</${Button}>` : null}
            ${a.paired && a.phones.length ? html`<${Button} icon="send" disabled=${busy === `test-${a.key}`} onClick=${() => act(`test-${a.key}`, () => post('/api/phone/test', { account: a.dir }), (r) => (r.pushed ? 'Test sent: it should show on the phone now' : 'Test sent. No phone has notifications on yet: open Jimmy on the phone to see it'))}>Send a test</${Button}>` : null}
          </div>
          ${a.error ? html`<div class="error-box">${a.error}</div>` : null}
          ${a.phones.map((p) => html`<div class="phone-row">
            <span>${p.name}</span>
            <span class="muted">${p.push ? 'notifications on' : 'notifications off'} · seen ${ago(p.lastSeen)}</span>
            <button class="link-btn" title="Unpair this phone: it stops getting this account's messages" onClick=${() => act(`rm-${p.id}`, () => post('/api/phone/remove', { account: a.dir, phoneId: p.id }), `${p.name} removed`)}>Remove</button>
          </div>`)}
          ${a.paired && !a.phones.length && pairing !== a.key ? html`<div class="muted phone-row">No phone paired yet.${' '}
            <button class="link-btn" title="Delete this account's mailbox on the relay" onClick=${() => act(`forget-${a.key}`, () => post('/api/phone/forget', { account: a.dir }))}>Forget the mailbox</button></div>` : null}
          ${ready && !a.missing ? html`<${Connector} account=${a} connected=${a.connector} onChange=${() => load(false)} />` : null}
          ${pairing === a.key ? html`<${Pairing} account=${a} before=${a.phones.map((p) => p.id)} onCancel=${() => { setPairing(null); load(false); }}
            onDone=${(p) => { setPairing(null); notify(`${p.name} paired with ${a.label}`, 'success'); load(false); }} />` : null}
        </div>`)}
      </div>` : html`<div class="muted"><span class="spinner spinner-xs"></span> Loading…</div>`}
    </div>
  </${Modal}>`;
}

export const openPhone = (onBack) => openDialog(PhoneDialog, { onBack });

// The top bar's phone button: remote control on or off (set up first: it opens Settings › Phone)
export function RemoteButton() {
  const [st, setSt] = useState(null);
  useEffect(() => {
    get('/api/phone/remote').then(setSt).catch(() => {});
    return socket.on((m) => { if (m.type === 'remote') setSt({ remote: m.remote, auto: m.auto, ready: m.ready }); });
  }, []);
  if (!st) return null;
  const toggle = async () => {
    if (!st.ready) { openPhone(); return; }
    try {
      const r = await post('/api/phone/remote', { on: !st.remote });
      setSt(r);
      notify(r.remote ? 'Remote control on: messages go to your phone, and it can send Claude work' : 'Remote control off: nothing goes to or comes from the phone', r.remote ? 'success' : 'info');
    } catch (e) { notify(e.message, 'error'); }
  };
  const title = !st.ready ? 'Remote control: set up your phone (Settings › Phone)'
    : st.remote ? `Remote control is on${st.auto ? ' (turned itself on while you were away)' : ''}: messages go to your phone and it can send Claude work. Click to turn it off.`
    : 'Remote control is off: click to handle Jimmy from your phone';
  return html`<button class="icon-btn remote-btn ${st.remote ? 'is-on' : ''}" title=${title} onClick=${toggle}
    onContextMenu=${(e) => { e.preventDefault(); openPhone(); }}><${Icon} name="phone" size=${15} />${st.remote ? html`<span class="remote-label">Remote</span>` : null}</button>`;
}
