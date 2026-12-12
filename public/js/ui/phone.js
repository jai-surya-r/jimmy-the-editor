// Settings › Phone: messages from Jimmy to your phone (an export finished or failed, Claude finished a task or needs
// you), through your own relay (relay/ in the repository: a free Cloudflare Worker you deploy once). Each Claude
// account has its own mailbox, so a phone paired with one account only gets that account's projects.
import { html, Modal, Button, Icon, Toggle, Segmented } from './common.js';
import { useEffect, useRef, useState } from 'preact/hooks';
import { get, post, put } from '../core/api.js';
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
      <div class="dialog-hint">Jimmy sends a message to your phone when an export finishes or fails, when Claude finishes a task, and when Claude needs you. The messages go through your own relay (a small free service on your Cloudflare account) to Jimmy's phone app, which you add to the phone's home screen. Nothing on this computer is opened to the internet, and no other app is needed.</div>
      ${error ? html`<div class="error-box">${error}</div>` : null}
      <div class="field"><span>Relay</span>
        <input class="input" placeholder="https://jimmy-relay.<your name>.workers.dev" value=${relay} onInput=${(e) => setRelay(e.target.value)} onKeyDown=${(e) => e.stopPropagation()} />
        <div class="field-row phone-key-row">
          <input class="input" type="password" autocomplete="off" placeholder=${st?.hasSetupKey ? 'Setup key saved (paste a new one to change it)' : 'Setup key'} value=${setupKey} onInput=${(e) => setSetupKey(e.target.value)} onKeyDown=${(e) => e.stopPropagation()} />
          <${Button} icon="check" disabled=${busy === 'relay' || (relay.trim().replace(/\/+$/, '') === (st?.relay || '') && !setupKey.trim())} onClick=${saveRelay}>${busy === 'relay' ? 'Checking…' : 'Save'}</${Button}>
        </div>
        <div class="dialog-hint">Set it up once: <code>npx wrangler login</code>, then <code>node relay/deploy.mjs</code> in Jimmy's folder (see relay/README.md). It writes the address and the setup key to a text file to paste here. The free Cloudflare plan is plenty (about 4,000 requests a day for 100 messages, of 100,000).</div>
      </div>
      ${st ? html`
      <label class="field"><span>When</span>
        <${Segmented} value=${st.when} onChange=${(v) => change({ when: v })} options=${[{ value: 'away', label: `Only while I'm away` }, { value: 'always', label: 'Always' }]} />
      </label>
      <div class="dialog-hint">${st.when === 'away' ? `Away: no click or key in Jimmy for ${st.awayMin} minutes. While you work in Jimmy, nothing goes to the phone.` : 'Every message goes to the phone, even while you work in Jimmy (Claude replies only when they took a minute or more).'}</div>
      <div class="field"><span>What</span>
        <${Toggle} checked=${ev.exports} onChange=${(v) => change({ events: { exports: v } })} label="An export finished or failed" />
        <${Toggle} checked=${ev.chatDone} onChange=${(v) => change({ events: { chatDone: v } })} label="Claude finished a task (with the start of its reply)" />
        <${Toggle} checked=${ev.ask} onChange=${(v) => change({ events: { ask: v } })} label="Claude needs you: a question or a permission" />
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
          ${pairing === a.key ? html`<${Pairing} account=${a} before=${a.phones.map((p) => p.id)} onCancel=${() => { setPairing(null); load(false); }}
            onDone=${(p) => { setPairing(null); notify(`${p.name} paired with ${a.label}`, 'success'); load(false); }} />` : null}
        </div>`)}
      </div>` : html`<div class="muted"><span class="spinner spinner-xs"></span> Loading…</div>`}
    </div>
  </${Modal}>`;
}

export const openPhone = (onBack) => openDialog(PhoneDialog, { onBack });
