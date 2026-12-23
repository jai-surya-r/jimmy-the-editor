// Codex accounts: see which are signed in, sign in or out, add another or remove one. Each account is a Codex home
// folder (~/.codex, ~/.codex-work…). Signing in is Codex's own browser sign-in, started by the server
// for the chosen folder; nothing is typed into this app.
import { html, Modal, Button, Icon } from './common.js';
import { useEffect, useRef, useState } from 'preact/hooks';
import { get, post } from '../core/api.js';
import { app } from '../core/app.js';
import { openDialog, notify, dialogCaller } from '../core/notify.js';
import { confirmDialog } from './dialogs.js';

const PLAN = { plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu', free: 'Free' };
const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

// signIn: an account folder to start signing in to right away (e.g. the one a chat just failed on), or 'default'
export function CodexAccountsDialog({ close, onBack, signIn }) {
  const [accounts, setAccounts] = useState(null);
  const [login, setLogin] = useState(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const started = useRef(false);
  const load = (fresh) => get(`/api/codex-accounts${fresh ? '?fresh=1' : ''}`).then((r) => { setAccounts(r.accounts); return r.accounts; })
    .catch((e) => { notify(e.message, 'error'); setAccounts((a) => a || []); return []; });
  const refreshApp = async () => { try { app.set({ server: await get('/api/state') }); } catch { /* offline */ } };

  const begin = async (dir) => {
    try { setLogin((await post('/api/codex-accounts/login', { dir })).login); } catch (err) { notify(err.message, 'error'); }
  };
  useEffect(() => {
    load(true).then((list) => {
      if (!signIn || started.current) return;
      started.current = true;
      const a = (list || []).find((x) => (signIn === 'default' ? x.isDefault : norm(x.dir) === norm(signIn)));
      if (a && !a.loggedIn) begin(a.dir);
    });
  }, []);

  // follow a running sign-in until Codex reports the result
  useEffect(() => {
    if (login?.state !== 'waiting') return undefined;
    const t = setInterval(async () => {
      try {
        const l = (await get(`/api/codex-accounts/login/${login.id}`)).login;
        if (l.state === 'waiting') { if (l.url !== login.url) setLogin(l); return; }
        setLogin(l);
        if (l.state === 'done') { notify(`Signed in to ${l.account?.name || 'Codex'}.`, 'success'); setLogin(null); }
        await load(true);
        refreshApp();
      } catch { /* the server went away: the socket banner says so */ }
    }, 1000);
    return () => clearInterval(t);
  }, [login?.id, login?.state, login?.url]);

  const cancel = async () => {
    if (login?.state === 'waiting') await post(`/api/codex-accounts/login/${login.id}/cancel`).catch(() => {});
    setLogin(null);
  };
  const add = async () => {
    if (busy || notInstalled || !name.trim()) return;
    setBusy(true);
    try {
      const r = await post('/api/codex-accounts', { name });
      setName('');
      await load(true);
      await refreshApp();
      await begin(r.account.dir);
    } catch (err) { notify(err.message, 'error'); }
    setBusy(false);
  };
  const signOut = async (a) => {
    setBusy(true);
    try { await post('/api/codex-accounts/logout', { dir: a.dir }); notify(`Signed out of ${a.name}`, 'info'); await load(true); } catch (err) { notify(err.message, 'error'); }
    setBusy(false);
  };
  // the confirmation takes this window's place (one dialog at a time), then this window opens again
  const remove = async (a) => {
    const caller = dialogCaller();
    const bin = /Win/.test(navigator.platform || '') ? 'Recycle Bin' : 'Trash';
    const yes = await confirmDialog(`Remove the Codex account "${a.name}"?`,
      `${a.loggedIn ? 'It is signed out, and its' : 'Its'} folder ${a.dir}, with this account's Codex chat history, goes to the ${bin}. Codex chats running on it stop, and projects that used it switch to the default Codex account.`,
      'Remove account');
    if (yes) {
      try {
        await post('/api/codex-accounts/remove', { dir: a.dir });
        notify(`Removed ${a.name}. Its folder is in the ${bin}.`, 'success');
        await refreshApp();
      } catch (err) { notify(err.message, 'error'); }
    }
    openDialog(CodexAccountsDialog, { onBack }).then(caller);
  };
  const done = async () => { await cancel(); close(null); onBack?.(); };
  const waitingFor = login?.state === 'waiting' ? accounts?.find((a) => a.dir === login.dir) : null;
  const notInstalled = accounts?.length && accounts.every((a) => a.installed === false);

  return html`<${Modal} title="Codex accounts" onClose=${done} width=${560}
    footer=${html`<span class="muted">Each project uses the Codex account picked for it in the Codex panel.</span><div class="spacer"></div><${Button} onClick=${done}>Done</${Button}>`}>
    ${!accounts ? html`<div class="loading-inline"><span class="spinner"></span> Checking accounts…</div>` : html`<div class="form accounts">
      ${notInstalled ? html`<div class="error-box">Codex isn't installed on this computer (the <code>codex</code> command was not found). Install it from Settings › Claude Code & Codex setup, then open this again.</div>` : null}
      ${accounts.map((a) => html`<div class="acct-row" key=${a.dir}>
        <span class=${`acct-dot${a.loggedIn ? ' is-on' : ''}`}></span>
        <span class="acct-text"><b>${a.name}</b>
          <span class="muted">${a.loggedIn ? `Signed in${a.method ? ` with ${a.method}` : ''}${a.plan ? ` · ${PLAN[a.plan] || a.plan}` : ''}` : 'Not signed in'}</span>
          <span class="acct-path" title=${a.dir}>${a.dir}</span></span>
        <span class="acct-actions">
          ${a.loggedIn
            ? html`<${Button} disabled=${busy || !!waitingFor} onClick=${() => signOut(a)}>Sign out</${Button}>`
            : html`<${Button} kind="primary" disabled=${busy || !!waitingFor || a.installed === false} onClick=${() => begin(a.dir)}>Sign in</${Button}>`}
          ${a.isDefault ? null : html`<${Button} icon="trash" class="acct-remove" disabled=${busy || !!waitingFor} title=${`Remove ${a.name} from this computer`} onClick=${() => remove(a)}>Remove</${Button}>`}
        </span>
      </div>`)}

      ${waitingFor ? html`<div class="acct-login">
        <div class="acct-login-head"><span class="spinner spinner-xs"></span><b>Signing in to ${waitingFor.name}…</b></div>
        <div>OpenAI's sign-in page opens in your browser. Sign in with the ChatGPT account for ${waitingFor.name} and this window updates by itself.</div>
        ${login.url ? html`<div><button class="link-btn" onClick=${() => window.open(login.url, '_blank', 'noopener')}><${Icon} name="external" size=${12} /> The page didn't open? Open it here</button></div>` : null}
        <div><${Button} onClick=${cancel}>Cancel sign-in</${Button}></div>
      </div>` : null}
      ${login?.state === 'error' ? html`<div class="error-box">${login.message} <button class="link-btn" onClick=${() => begin(login.dir)}>Try again</button></div>` : null}

      <div class="storage-head">Add another Codex account</div>
      <div class="field-row" style=${{ gap: '6px', alignItems: 'center' }}>
        <input class="input" placeholder="Name it, e.g. work or personal" value=${name} disabled=${!!waitingFor} onInput=${(e) => setName(e.target.value)}
          onKeyDown=${(e) => { e.stopPropagation(); if (e.key === 'Enter') add(); }} />
        <span style=${{ flex: 'none' }}><${Button} icon="plus" disabled=${busy || !name.trim() || !!waitingFor || notInstalled} onClick=${add}>Add and sign in</${Button}></span>
      </div>
      <div class="dialog-hint">Each Codex account is its own folder (<code>~/.codex-name</code>) with its own sign-in, chat history and usage limits. A project only uses the one you pick for it; a chat continued on another account is copied over. If you're already signed in to ChatGPT in your browser, sign out there first (or use a private window) to sign in to a different account. Signing in happens on OpenAI's own page; nothing is entered here.</div>
    </div>`}
  </${Modal}>`;
}

export const openCodexAccounts = (opts = {}) => openDialog(CodexAccountsDialog, opts);
