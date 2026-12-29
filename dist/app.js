(() => {
'use strict';
const { text, home: HOME, relTime, unit, coverageText, partialPass } = i18n, BASE = `${HOME}app`;
const TITLE_SEP = /^(zh|ja)/.test(i18n.lang) ? '' : ' ';
const ACTIVE = new Set(['queued', 'running']);

const STR = text.app, RUN = text.run;

const ICON = {
  check: 'M5 12.5L10 17L19 7', back: 'M15 5L8 12L15 19', arrow: 'M9 5L16 12L9 19', play: 'M7 4L19 12L7 20Z',
  branch: 'M6 7V17 M6 7A2.5 2.5 0 1 0 6 2A2.5 2.5 0 1 0 6 7 M6 22A2.5 2.5 0 1 0 6 17A2.5 2.5 0 1 0 6 22 M18 7A2.5 2.5 0 1 0 18 2A2.5 2.5 0 1 0 18 7 M18 7Q18 14 6 14',
  lock: 'M5 11H19V21H5Z M8 11V7A4 4 0 0 1 16 7V11', alert: 'M12 3L22 20H2Z M12 10V14 M12 17V17.5', info: 'M12 2A10 10 0 1 0 12 22A10 10 0 1 0 12 2 M12 11V16 M12 7.5V8',
  trash: 'M4 7H20 M9 7V4H15V7 M6 7L7 21H17L18 7', copy: 'M8 8H20V20H8Z M4 16V4H16', ext: 'M14 4H20V10 M20 4L11 13 M18 14V20H4V6H10',
  plus: 'M12 5V19 M5 12H19', prompt: 'M4 6L10 12L4 18 M12 19H20', down: 'M5 9L12 16L19 9',
  go: 'M3 12H21 M3 7H14 M3 17H11', mail: 'M3 5H21V19H3Z M3 6L12 13L21 6', clock: 'M12 2A10 10 0 1 0 12 22A10 10 0 1 0 12 2 M12 6V12L16 14',
  shield: 'M12 2L20 5V11C20 16 16.5 20 12 22C7.5 20 4 16 4 11V5Z', file: 'M6 2H14L19 7V22H6Z M14 2V7H19',
  globe: 'M22 12a10 10 0 1 0-20 0a10 10 0 1 0 20 0 M2 12H22 M12 2C6 8 6 16 12 22C18 16 18 8 12 2Z', server: 'M2 3H22V10H2Z M2 14H22V21H2Z M6 6.5H7 M6 17.5H7'
};
const GH = 'M12 .5C5.7.5.5 5.7.5 12c0 5.1 3.3 9.4 7.9 10.9.6.1.8-.2.8-.6v-2c-3.2.7-3.9-1.4-3.9-1.4-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.7 1.3 3.4 1 .1-.8.4-1.3.7-1.5-2.6-.3-5.2-1.3-5.2-5.7 0-1.3.4-2.3 1.2-3.1-.1-.3-.5-1.5.1-3 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.6 1.6.2 2.8.1 3 .7.8 1.2 1.8 1.2 3.1 0 4.4-2.7 5.4-5.3 5.7.4.4.8 1.1.8 2.1v3.2c0 .3.2.7.8.6A11.5 11.5 0 0 0 23.5 12C23.5 5.7 18.3.5 12 .5z';

const NS = 'http://www.w3.org/2000/svg';
function icon(name) {
  const svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
  if (name === 'github') { svg.setAttribute('fill', 'currentColor'); path.setAttribute('d', GH); }
  else {
    for (const [k, v] of [['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.9'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) svg.setAttribute(k, v);
    path.setAttribute('d', ICON[name]);
  }
  svg.append(path); return svg;
}

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

const $ = s => document.querySelector(s);
const view = $('#app');
const nf = i18n.date({ dateStyle: 'medium', timeStyle: 'medium' });
const duration = ms => ms > 0 && ms < 10000 ? unit(ms / 1000, 'second') : i18n.duration(ms / 1000);
const isTime = v => typeof v === 'number' && Number.isFinite(v) && v > 0;
function timeEl(ms, rel) {
  if (!isTime(ms)) return h('span', { class: 'dim' }, '—');
  const d = new Date(ms);
  const el = h('time', { datetime: d.toISOString(), title: nf.format(d) }, rel ? relTime(ms) : nf.format(d));
  if (rel) el.dataset.rel = String(ms);
  return el;
}
function durEl(run) {
  const el = h('span', { class: 'dur' });
  if (isTime(run.startedAt)) { el.dataset.from = run.startedAt; if (isTime(run.finishedAt)) el.dataset.to = run.finishedAt; }
  else if (run.status === 'queued' && isTime(run.createdAt)) { el.dataset.from = run.createdAt; el.dataset.wait = '1'; }
  paintDur(el); return el;
}
function paintDur(el) {
  if (!el.dataset.from) { el.textContent = '—'; return; }
  const end = el.dataset.to ? +el.dataset.to : Date.now(), txt = duration(end - +el.dataset.from);
  el.textContent = el.dataset.wait ? `${STR.waiting} ${txt}` : txt;
}
function tick() {
  if (document.hidden) return;
  for (const el of document.querySelectorAll('[data-rel]')) el.textContent = relTime(+el.dataset.rel);
  for (const el of document.querySelectorAll('.dur[data-from]:not([data-to])')) paintDur(el);
}
setInterval(tick, 1000);

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, SHA_RE = /^[0-9a-f]{7,40}$/i;
const ghRepo = full => REPO_RE.test(full || '') ? `https://github.com/${full}` : null;
const safeInstall = url => typeof url === 'string' && /^https:\/\/github\.com\//.test(url) ? url : null;
const stripAnsi = s => String(s).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\r(?!\n)/g, '\n');

class ApiError extends Error { constructor(msg, status) { super(msg); this.status = status; } }
// The API answers in English; the text table holds the page-language version of every message the console can meet.
const errorText = message => typeof message !== 'string' ? null : Object.hasOwn(text.errors, message) ? text.errors[message] : i18n.lang === 'en' ? message : null;
let me = null, meErr = null, session = 0;
async function api(path, body, method) {
  const s = session;
  const opt = { method: method || (body ? 'POST' : 'GET'), credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } };
  if (body) { opt.headers['Content-Type'] = 'application/json'; opt.headers['X-CSRF-Token'] = (me && me.csrf) || ''; opt.body = JSON.stringify(body); }
  let res;
  try { res = await fetch(path, opt); } catch { throw new ApiError(STR.network, 0); }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const err = new ApiError(errorText(data && data.error) || STR.httpError({ status: String(res.status) }), res.status);
    if (res.status === 401 && s === session && me && me.loggedIn) { resetSession(); me = { ...me, loggedIn: false, email: undefined, csrf: undefined }; paintHeader(); render(); }
    throw err;
  }
  return data || {};
}

function alertBox(kind, msg) {
  return h('div', { class: `alert ${kind}`, role: kind === 'bad' ? 'alert' : 'status' }, icon(kind === 'info' ? 'info' : kind === 'ok' ? 'check' : 'alert'), h('span', null, msg));
}
let flashTimer = 0;
function flash(msg, kind = 'ok') {
  const box = $('#flash'); box.replaceChildren(alertBox(kind, msg));
  clearTimeout(flashTimer); flashTimer = setTimeout(() => box.replaceChildren(), 6000);
}
function busy(btn, on) { btn.disabled = on; btn.setAttribute('aria-busy', String(on)); }

function route() {
  const p = location.pathname.replace(/\/+$/, '');
  const rest = p.startsWith(BASE) ? p.slice(BASE.length) : null;
  if (rest === '' || rest === '/') return { name: 'dash' };
  const m = rest && rest.match(/^\/runs\/([^/]+)$/);
  if (m) { try { return { name: 'run', id: decodeURIComponent(m[1]) }; } catch { return { name: 'missing' }; } }
  return { name: 'missing' };
}
const runHref = id => `${BASE}/runs/${encodeURIComponent(id)}`;
function navigate(href) { history.pushState(null, '', href); render(); window.scrollTo(0, 0); }
document.addEventListener('click', e => {
  const a = e.target.closest && e.target.closest('a[data-nav]');
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault(); navigate(a.getAttribute('href'));
});
addEventListener('popstate', () => render());

function paintHeader() {
  for (const a of document.querySelectorAll('.langs a, .lang-offer a')) a.href = a.getAttribute('href').replace(/app\/.*$/, `app/${location.pathname.slice(BASE.length + 1)}`);
  $('#here').textContent = me && me.loggedIn ? STR.here[route().name] : '';
  const slot = $('#who');
  // Sign out is the only focusable node in the slot; keep the keyboard where the user left it
  // across the poll repaint, and never pull focus back once it has moved elsewhere (openci#408).
  const keepFocus = !!document.activeElement && slot.contains(document.activeElement);
  slot.replaceChildren();
  if (me && me.loggedIn) {
    const out = h('button', { class: 'ghost', type: 'button', onclick: logout }, STR.signOut);
    slot.append(h('span', { class: 'mail', title: me.email || '' }, me.email || ''), out);
    if (keepFocus) out.focus({ preventScroll: true });
  }
}

let timers = [], gen = 0, routeGen = 0, routeKey = '';
function clearTimers() { timers.forEach(clearTimeout); timers = []; }
function later(fn, ms, g) { timers.push(setTimeout(() => { if (g === gen) fn(); }, ms)); }
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshOnReturn(); });
addEventListener('pageshow', e => { if (e.persisted) refreshOnReturn(); });
let refreshNow = null, meRetry = null, signedInDrawn = false;
function refreshOnReturn() {
  if (refreshNow) return refreshNow();
  // A failed first /api/me leaves the gate disabled until the tab returns (openci#302).
  if (me && !me.loggedIn && !me.ready) return retryMe();
}
function retryMe() {
  if (meRetry) return meRetry;
  meRetry = start().finally(() => { meRetry = null; });
  return meRetry;
}

async function render() {
  const g = ++gen; clearTimers(); refreshNow = null;
  paintHeader();
  const r = route();
  const key = r.name === 'run' ? `run:${r.id}` : r.name;
  if (key !== routeKey) { routeKey = key; routeGen += 1; }
  if (!me) {
    closeDialog();
    if (meErr) return unreachableView(g);
    view.replaceChildren(h('div', { class: 'skeleton', 'aria-label': STR.loading }));
    return;
  }
  signedInDrawn = me.loggedIn;
  if (!me.loggedIn || r.name !== 'dash') { state.newToken = null; closeDialog(); }
  if (!me.loggedIn) return gateView(r);
  if (r.name === 'dash') return dashView(g);
  if (r.name === 'run') return runView(r.id, g);
  return missingView();
}

// Not knowing who is signed in is not a sign-out: keep asking instead of showing the sign-in gate.
function unreachableView(g) {
  refreshNow = start;
  view.replaceChildren(alertBox('bad', meErr),
    h('button', { class: 'btn', type: 'button', onclick: e => { busy(e.currentTarget, true); start(); } }, h('span', null, STR.retry)));
  later(start, 5000, g);
}

function gateView(r) {
  document.title = `${STR.title} — OpenCI`;
  const next = r.name === 'run' ? location.pathname.replace(/\/+$/, '') : BASE + '/';
  const href = `/auth/github?next=${encodeURIComponent(next)}`;
  const ready = me.ready;
  const cta = ready
    ? h('a', { class: 'btn primary lg', href }, icon('github'), h('span', null, STR.signIn))
    : h('a', { class: 'btn primary lg', 'aria-disabled': 'true', role: 'link', tabindex: '-1' }, icon('github'), h('span', null, STR.signIn));
  view.replaceChildren(h('section', { class: 'gate' },
    h('div', null,
      r.name === 'run' ? alertBox('info', STR.gateRun) : null,
      !ready ? alertBox('warn', me.error ? `${STR.unavailable} ${me.error}` : STR.unavailable) : null,
      me.paused ? alertBox('warn', STR.paused) : null,
      h('div', { class: 'kicker' }, STR.gateKicker),
      h('h1', null, `${STR.gateTitle[0]}${TITLE_SEP}`, h('em', null, STR.gateTitle[1])),
      h('p', { class: 'lead' }, STR.gateLead),
      h('div', { class: 'actions' }, cta),
      h('ul', { class: 'terms' }, modeTerms().map(t => h('li', null, icon('check'), h('span', null, t))))),
    h('aside', { class: 'card grid', 'aria-labelledby': 'privacy-h' },
      h('h2', { id: 'privacy-h' }, STR.privacyTitle), policyList(),
      h('p', { class: 'consent' }, STR.consent))));
}
function modeTerms() {
  const [label, secrets] = STR.terms;
  return [me.publicRepos ? STR.open : STR.closed, label, me.publicRepos ? STR.limits : null, STR.capacity, secrets].filter(Boolean);
}
function policyList() {
  const icons = ['mail', 'clock', 'file', 'shield', 'globe'];
  return h('ul', { class: 'policy' }, STR.policy.map((t, i) => h('li', null, icon(icons[i]), h('span', null, t))));
}

function missingView() {
  document.title = `${STR.notFound} — ${STR.title}`;
  view.replaceChildren(h('div', { class: 'card empty' }, h('strong', null, STR.notFound), STR.notFoundHint, h('br'),
    h('a', { class: 'btn', href: BASE + '/', 'data-nav': '' }, icon('back'), h('span', null, STR.toDash))));
}

const state = { repos: null, accounts: null, runs: null, reposErr: null, runsErr: null, tokens: null, tokensErr: null, newToken: null, open: {}, page: {} };

const creditLine = c => STR.creditLine({ balance: c.balance, earned: c.earned, used: c.spent });
function creditAlert(c) {
  if (c && c.standing === 'refused') return alertBox('bad', `${STR.creditRefused(c)} ${STR.repay}`);
  if (c && c.standing === 'back') return alertBox('warn', `${STR.creditBack(c)} ${STR.repay}`);
  return null;
}

async function copyText(value, done) { try { await navigator.clipboard.writeText(value); flash(done); } catch { flash(STR.copyFailed, 'bad'); } }
const outLink = (cls, href, ...kids) => h('a', { class: cls, href, target: '_blank', rel: 'noopener' }, ...kids);
// An id lets a repaint find the same link again and keep focus on it.
const namedLink = (id, ...link) => { const a = outLink(...link); a.setAttribute('id', id); return a; };
function confirmConnect(url) {
  const go = h('a', { class: 'btn primary', href: url, target: '_blank', rel: 'noopener', onclick: e => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault(); window.open(url, '_blank', 'noopener'); closeDialog();
  } }, icon('ext'), h('span', null, STR.privateWarnContinue));
  openDialog(STR.privateWarnTitle, alertBox('warn', STR.privateWarnBody),
    h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onclick: closeDialog }, STR.cancel), go));
}
function connectLink(id, cls, href, ...kids) {
  return h('a', { ...(id ? { id } : {}), class: cls, href, target: '_blank', rel: 'noopener', onclick: e => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault(); confirmConnect(href);
  } }, ...kids);
}

// Saves or withdraws the consent the server needs before it takes a private repository's jobs.
function privateRunsDialog(repo) {
  const name = h('input', { id: 'private-repo', value: repo ? repo.fullName : null, readonly: !!repo, placeholder: 'owner/name', autocomplete: 'off', spellcheck: 'false' });
  const err = h('div');
  const send = (allow, cls, label) => h('button', { class: `btn ${cls}`, type: 'button', id: allow ? 'private-allow' : 'private-stop', onclick: async e => {
    const btn = e.currentTarget; busy(btn, true);
    try {
      await api('/api/private-runs', { repo: name.value.trim(), allow });
      closeDialog(); flash(allow ? STR.privateAllowed : STR.privateStopped); if (dashView.reload) dashView.reload();
    } catch (e) { err.replaceChildren(alertBox('bad', e.message)); busy(btn, false); }
  } }, h('span', null, label));
  const allowed = repo && repo.privateAllowed;
  openDialog(STR.privateRunsTitle, allowed ? null : alertBox('warn', STR.privateWarnBody), h('p', { class: 'small' }, STR.privateRunsHow),
    h('label', { for: 'private-repo' }, STR.privateRunsRepo), name, err,
    h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onclick: closeDialog }, STR.cancel),
      !repo || allowed ? send(false, 'danger', STR.privateStop) : null, allowed ? null : send(true, 'primary', STR.privateAgree)));
  if (!repo) name.focus();
}

function showSpecs() {
  openDialog(STR.specsTitle, h('p', { class: 'small' }, STR.specsNote),
    h('dl', { class: 'specs' }, [[2, 4], [4, 8], [8, 16]].map(([cpu, gb]) => h('div', null,
      h('dt', null, `openci-${cpu}vcpu`), h('dd', null, STR.specRow({ cpu, gb }), cpu === 8 ? h('span', { class: 'chip' }, STR.soon) : null)))),
    closeRow());
}
function showTerms() {
  openDialog(STR.termsTitle, h('ul', { class: 'terms' }, modeTerms().map(t => h('li', null, icon('check'), h('span', null, t)))), closeRow());
}

function paintSummary(box) {
  const runs = state.runs || [], n = status => runs.filter(r => r.status === status).length;
  const line = (key, ...v) => h('div', null, h('dt', null, key), h('dd', null, ...v));
  replaceKeepingFocus(box,
    h('div', { class: 'sum-top' }, h('span', { class: 'mono dim' }, 'runs-on:'),
      h('button', { class: 'label', type: 'button', id: 'sum-label', title: STR.copyLabel, 'aria-label': `${STR.copyLabel}: openci-2vcpu`, onclick: () => copyText('openci-2vcpu', STR.labelCopied) }, 'openci-2vcpu', icon('copy')),
      h('span', { class: 'dim' }, STR.size),
      h('button', { class: 'btn mini', type: 'button', id: 'sum-specs', onclick: showSpecs }, icon('info'), h('span', null, STR.specs)),
      h('button', { class: 'btn mini', type: 'button', id: 'sum-terms', onclick: showTerms }, h('span', null, STR.termsBtn))),
    h('dl', { class: 'sum' },
      line(STR.keyLimits, me.publicRepos ? STR.limits : STR.closed),
      me.credits ? line(STR.keyCredits, creditLine(me.credits)) : null,
      line(STR.keyRunner, h('span', { class: `dot ${me.workerOnline ? 'ok' : 'bad'}` }), `${me.workerOnline ? STR.online : STR.offline} · ${STR.activeN({ n: n('running') })} · ${STR.queuedN({ n: n('queued') })}`)));
}

// Rebuild a box in place without dropping keyboard focus from a stable, still-present control,
// and without scrolling back to it when the user has scrolled away (openci#487).
const replaceKeepingFocus = (box, ...kids) => paintKeepingFocus(box, () => box.replaceChildren(...kids));
function paintKeepingFocus(box, paint) {
  const active = document.activeElement;
  const focused = active && active.id && box.contains(active) ? active.id : null;
  paint();
  if (focused) { const el = document.getElementById(focused); if (el) el.focus({ preventScroll: true }); }
}

function agentStrip() {
  const url = safeInstall(me.runnersUrl);
  if (!url) return h('section', { class: 'card agent', 'aria-labelledby': 'agent-h' }, h('h2', { id: 'agent-h' }, icon('prompt'), STR.agentTitle), h('p', { class: 'dim' }, STR.howSoon));
  const icons = ['server', 'clock', 'file'];
  return h('section', { class: 'card agent', 'aria-labelledby': 'agent-h' },
    h('h2', { id: 'agent-h' }, icon('prompt'), STR.agentTitle),
    h('button', { class: 'btn', type: 'button', onclick: () => copyText(STR.agentPrompt({ runnersUrl: url, consoleUrl: `https://openci.network${BASE}/` }), STR.agentCopied) }, icon('copy'), h('span', null, STR.agentCopy)),
    h('details', null, h('summary', null, STR.agentManual),
      h('div', { class: 'manual' },
        h('div', null, h('p', null, STR.howBody), h('p', null, STR.howChange),
          h('div', { class: 'mono small' }, h('div', { class: 'dim' }, '- runs-on: ubuntu-latest'), h('div', null, '+ runs-on: openci-2vcpu')),
          alertBox('warn', STR.privateWarnBody),
          connectLink(null, 'btn primary', url, icon('github'), h('span', null, STR.howInstall)),
          h('p', { class: 'small' }, STR.howSelect)),
        h('div', null, h('ul', { class: 'policy' }, STR.howPerms.map((t, i) => h('li', null, icon(icons[i]), h('span', null, t)))),
          h('p', { class: 'small dim' }, STR.howLimits), h('p', { class: 'small dim' }, STR.howLink), h('p', { class: 'small dim' }, me.personalRunnersUrl ? STR.orgAddPersonal : STR.howPersonal)))));
}

async function dashView(g) {
  document.title = `${STR.title} — OpenCI`;
  const banner = h('div'), summary = h('section', { 'aria-label': STR.labelTitle }), orgsBox = h('div'), runsBox = h('div'), tokensBox = h('div');
  view.replaceChildren(h('h1', { class: 'dash-h' }, STR.dashTitle), summary, banner, agentStrip(), orgsBox,
    h('section', { class: 'sect', 'aria-labelledby': 'runs-h' },
      h('header', null, h('h2', { id: 'runs-h' }, STR.runs),
        h('span', { class: 'small dim inline' }, h('span', { class: 'dot live' }), STR.autoRefresh, h('a', { class: 'link', href: `${HOME}activity/` }, text.common.activity))),
      runsBox),
    h('div', { class: 'dash' },
      h('section', { class: 'sect', 'aria-labelledby': 'tokens-h' },
        h('header', null, h('h2', { id: 'tokens-h' }, STR.tokens)),
        h('p', { class: 'small dim' }, STR.tokensHint), tokensBox),
      h('section', { class: 'sect', 'aria-labelledby': 'acct-h' },
        h('header', null, h('h2', { id: 'acct-h' }, STR.privacy)),
        h('div', { class: 'card' }, policyList(),
          h('div', { class: 'account' }, h('span', { class: 'small dim mono' }, me.email || ''),
            h('button', { class: 'btn danger', type: 'button', onclick: confirmDelete }, icon('trash'), h('span', null, STR.deleteAcct)))))));

  let painted = null;
  const paint = () => {
    banner.replaceChildren(...[
      !me.ready ? alertBox('warn', me.error ? `${STR.notReady} ${me.error}` : STR.notReady) : me.error ? alertBox('bad', me.error) : null,
      me.paused ? alertBox('warn', STR.paused) : null,
      creditAlert(me.credits),
      me.ready && !me.paused && !me.workerOnline ? alertBox('info', STR.offlineNote) : null].filter(Boolean));
    paintSummary(summary);
    // The poll repaints every few seconds; rebuild the cards only when they change, and keep focus when they do (openci#490).
    const key = JSON.stringify([state.repos, state.accounts, state.reposErr, me.ready, me.paused, me.runnersUrl, me.personalRunnersUrl]);
    if (key !== painted) { painted = key; paintKeepingFocus(orgsBox, () => paintOrgs(orgsBox)); }
    paintRuns(runsBox);
  };
  if (state.repos == null && state.runs == null) { orgsBox.append(h('div', { class: 'skeleton' })); runsBox.append(h('div', { class: 'skeleton' })); paintSummary(summary); }
  else paint();

  const paintTokensBox = () => {
    if (g !== gen) { if (me && me.loggedIn && route().name === 'dash') render(); return; }
    if (state.tokens == null) { if (state.tokensErr) tokensBox.replaceChildren(alertBox('bad', state.tokensErr)); return; }
    paintTokens(tokensBox, paintTokensBox);
  };
  if (state.tokens) paintTokensBox();

  let lastMe = Date.now(), wantRepos = true, inflight = null;
  const fetchAll = async () => {
    const s = session;
    const jobs = [api('/api/runs').then(d => { if (s !== session || g !== gen) return; state.runs = Array.isArray(d.runs) ? d.runs : []; state.runsErr = null; }, e => { if (s === session && g === gen) state.runsErr = e.message; })];
    if (state.repos == null || wantRepos || state.reposErr) jobs.push(api('/api/repos').then(d => { if (s !== session || g !== gen) return; setRepos(d); state.reposErr = null; }, e => { if (s === session && g === gen) state.reposErr = e.message; }));
    let tokensTried = false;
    if (state.tokens == null) { tokensTried = true; jobs.push(api('/api/tokens').then(d => { if (s !== session || g !== gen) return; state.tokens = Array.isArray(d.tokens) ? d.tokens : []; state.tokensErr = null; }, e => { if (s === session && g === gen) state.tokensErr = e.message; })); }
    if (wantRepos || Date.now() - lastMe > 30000) { lastMe = Date.now(); jobs.push(loadMe()); }
    wantRepos = false;
    await Promise.all(jobs);
    if (g !== gen || s !== session) return;
    if (!me.loggedIn) { resetSession(); render(); return; }
    paint(); paintHeader();
    if (tokensTried) paintTokensBox();
    clearTimers();
    later(load, (state.runs || []).some(r => ACTIVE.has(r.status)) ? 4000 : 15000, g);
  };
  const load = () => inflight || (inflight = fetchAll().finally(() => { inflight = null; }));
  refreshNow = dashView.reload = () => { wantRepos = true; return inflight ? inflight.then(load) : load(); };
  await load();
}

function queuePositions(runs) {
  const pos = new Map();
  runs.filter(r => r.status === 'queued').sort((a, b) => a.createdAt - b.createdAt).forEach((r, i) => pos.set(r.id, i + 1));
  return pos;
}

const PAGE = 10;
const ownerOf = repo => String(repo.fullName || '').split('/')[0];
function setRepos(d) {
  state.repos = Array.isArray(d.repos) ? d.repos : [];
  state.accounts = Array.isArray(d.accounts) ? d.accounts : [];
}
// The latest push first, then the name: a total order, so a repository never repeats or goes missing across pages.
const byUse = (a, b) => (b.pushedAt || 0) - (a.pushedAt || 0) || String(a.fullName).localeCompare(String(b.fullName), 'en');

function orgCards() {
  const cards = new Map((state.accounts || []).map(a => [a.login.toLowerCase(), { ...a, repos: [] }]));
  for (const repo of state.repos || []) {
    const login = ownerOf(repo), key = login.toLowerCase();
    if (!cards.has(key)) cards.set(key, { login, org: true, suspended: false, appUrl: null, runners: false, runnersUrl: null, repos: [] });
    cards.get(key).repos.push(repo);
  }
  return [...cards.values()].map(c => ({ ...c, repos: c.repos.sort(byUse) })).sort((a, b) => a.login.localeCompare(b.login, 'en'));
}

function paintOrgs(box) {
  const runners = safeInstall(me.runnersUrl), personal = safeInstall(me.personalRunnersUrl);
  if (state.reposErr && state.repos == null) { box.replaceChildren(alertBox('bad', state.reposErr)); return; }
  const cards = orgCards(), repaint = focusId => { paintOrgs(box); const el = document.getElementById(focusId); if (el) el.focus(); };
  box.replaceChildren(h('section', { class: 'sect orgs', 'aria-labelledby': 'orgs-h' },
    h('header', null, h('h2', { id: 'orgs-h' }, STR.orgs), h('span', { class: 'small dim mono' }, STR.orgCount({ n: cards.length }))),
    state.reposErr ? alertBox('bad', state.reposErr) : null,
    runners || personal ? alertBox('warn', STR.privateWarnBody) : null,
    cards.map(c => orgCard(c, cards.length === 1, c.org ? runners : personal, repaint)),
    h('div', { class: 'org add' }, h('span', { class: 'avatar' }, icon('plus')),
      h('div', { class: 'org-text' }, h('h3', null, STR.orgAdd), h('p', { class: 'small' }, runners ? STR.orgAddHint : STR.noReposNoInstall), personal ? h('p', { class: 'small' }, STR.orgAddPersonal) : null),
      h('div', { class: 'org-acts' },
        runners ? connectLink('orgs-add-runners', `btn${cards.length ? '' : ' primary'}`, runners, h('span', null, STR.howInstall), icon('ext')) : null,
        personal ? connectLink('orgs-add-personal', 'btn', personal, h('span', null, STR.installPersonal), icon('ext')) : null)),
    runners || personal ? h('div', { class: 'org add' }, h('span', { class: 'avatar' }, icon('lock')),
      h('div', { class: 'org-text' }, h('h3', null, STR.privateRunsTitle), h('p', { class: 'small' }, STR.privateRunsHow)),
      h('div', { class: 'org-acts' }, h('button', { class: 'btn', type: 'button', id: 'private-runs', onclick: () => privateRunsDialog(null) }, h('span', null, STR.privateManage)))) : null));
}

function avatar(login) {
  const box = h('span', { class: 'avatar', 'aria-hidden': 'true' }, login.slice(0, 1).toUpperCase());
  box.append(h('img', { src: `https://avatars.githubusercontent.com/${encodeURIComponent(login)}?s=96`, alt: '', width: '48', height: '48', onerror: e => e.currentTarget.remove() }));
  return box;
}

// The install link is the app that serves this kind of account. GitHub lets only an admin of the repository connect it.
function orgCard(c, only, install, repaint) {
  const canInstall = install && !c.runners && !c.suspended && (c.org || c.repos.length > 0);
  const id = `org-${c.login.toLowerCase()}`, open = state.open[id] ?? only;
  const [badge, kind, about] = c.suspended ? [STR.badgeSuspended, ' warn', STR.orgSuspended]
    : c.runners ? [STR.badgeRunners, ' on', c.org ? STR.orgRunners : STR.orgPersonalReady]
    : c.org ? [STR.badgeNoRunners, '', STR.orgNoRunners] : [STR.badgePersonal, '', !install ? STR.orgPersonal : canInstall ? STR.orgPersonalInstall : STR.orgPersonalNotAdmin];
  const appUrl = safeInstall(c.appUrl), runnersUrl = safeInstall(c.runnersUrl), listed = !c.suspended && (appUrl || c.repos.length > 0);
  const toggle = () => { state.open[id] = !open; repaint(`${id}-toggle`); };
  return h('section', { class: 'org', 'aria-labelledby': id },
    avatar(c.login),
    h('div', { class: 'org-text' },
      h('div', { class: 'org-name' }, h('h3', { id }, c.login), h('span', { class: `chip${kind}` }, badge)),
      h('p', { class: 'small' }, about)),
    h('div', { class: 'org-links' },
      appUrl && !c.suspended ? namedLink(`${id}--manage-app`, 'link small', appUrl, STR.manageApp) : null,
      runnersUrl ? connectLink(`${id}--manage-runners`, 'link small', runnersUrl, STR.manageRunners) : null),
    h('div', { class: 'org-side' },
      canInstall ? connectLink(`${id}--add-runners`, 'btn primary', install, h('span', null, c.org ? STR.howInstall : STR.installPersonal), icon('ext')) : null,
      listed ? h('button', { class: 'btn', type: 'button', id: `${id}-toggle`, 'aria-expanded': String(open), 'aria-controls': `${id}-repos`, onclick: toggle }, h('span', null, open ? STR.hideRepos : STR.showRepos), icon('down'))
        : c.suspended && appUrl ? namedLink(`${id}--manage-app`, 'btn', appUrl, h('span', null, STR.manageApp), icon('ext')) : null),
    listed && open ? h('div', { class: 'org-repos', id: `${id}-repos` }, repoPage(c.repos, id, repaint)) : null);
}

function repoPage(repos, id, repaint) {
  if (!repos.length) return h('div', { class: 'empty' }, h('strong', null, STR.orgNoRepos), STR.orgNoReposHint);
  const last = Math.ceil(repos.length / PAGE) - 1, page = Math.min(state.page[id] || 0, last), from = page * PAGE;
  const go = (n, by) => () => {
    state.page[id] = n;
    // Keep focus on a button that stays enabled at either end instead of the one that just disabled.
    const target = by === 'next' && n === last ? 'prev' : by === 'prev' && n === 0 ? 'next' : by;
    repaint(`${id}-${target}`);
  };
  return [h('p', { class: 'small dim' }, STR.repoNote),
    h('ul', { class: 'repos' }, repos.slice(from, from + PAGE).map(repoRow)),
    last ? h('nav', { class: 'pager', 'aria-label': STR.pages },
      h('span', { class: 'small dim', role: 'status' }, STR.range({ from: from + 1, to: Math.min(from + PAGE, repos.length), total: repos.length })),
      h('button', { class: 'btn mini', type: 'button', id: `${id}-prev`, disabled: page === 0, onclick: go(page - 1, 'prev') }, STR.prev),
      h('span', { class: 'small mono' }, `${page + 1} / ${last + 1}`),
      h('button', { class: 'btn mini', type: 'button', id: `${id}-next`, disabled: page === last, onclick: go(page + 1, 'next') }, STR.next)) : null];
}

function repoRow(repo) {
  const url = ghRepo(repo.fullName);
  return h('li', null,
    h('span', { class: 'name' },
      url ? h('a', { id: `repo-${repo.id}-link`, href: url, rel: 'noopener', title: repo.fullName }, repo.fullName.split('/')[1]) : String(repo.fullName || repo.id),
      repo.private ? h('span', { class: 'chip warn', title: STR.privateWarnBody }, icon('lock'), h('span', null, STR.privateBadge)) : null,
      repo.private ? h('button', { class: 'btn mini', type: 'button', id: `repo-${repo.id}-private`, onclick: () => privateRunsDialog(repo) }, repo.privateAllowed ? STR.privateStop : STR.privateAllow) : null),
    h('span', { class: 'chip branch' }, icon('branch'), h('span', null, String(repo.defaultBranch || STR.defaultBranch))),
    h('span', { class: 'when', title: STR.pushed }, isTime(repo.pushedAt) ? timeEl(repo.pushedAt, true) : null));
}

const prText = n => `PR #${n}`;
function refLabel(run) {
  const sha = SHA_RE.test(run.sha || '') ? run.sha.slice(0, 7) : String(run.sha || '').slice(0, 12);
  const ref = Number.isInteger(run.pr) && run.pr > 0 ? prText(run.pr) : typeof run.ref === 'string' && run.ref ? run.ref : '';
  return ref ? `${ref} · ${sha || '—'}` : (sha || '—');
}

function paintRuns(box) {
  if (state.runsErr && state.runs == null) { replaceKeepingFocus(box, alertBox('bad', state.runsErr)); return; }
  const runs = [...(state.runs || [])].sort((a, b) => (ACTIVE.has(b.status) - ACTIVE.has(a.status)) || b.createdAt - a.createdAt);
  if (!runs.length) { replaceKeepingFocus(box, state.runsErr ? alertBox('bad', state.runsErr) : '', h('div', { class: 'list' }, h('div', { class: 'empty' }, h('strong', null, STR.noRuns), STR.noRunsHint))); return; }
  const pos = queuePositions(runs);
  replaceKeepingFocus(box, state.runsErr ? alertBox('bad', state.runsErr) : '', h('ul', { class: 'list' }, runs.map(run => h('li', null,
    h('a', { id: `run-link-${run.id}`, class: 'run', href: runHref(run.id), 'data-nav': '' },
      statusChip(run),
      h('span', { class: 'what' }, h('b', null, String(run.repo || run.repoId)),
        h('span', null, refLabel(run), pos.has(run.id) ? ` · ${STR.queuePos({ n: pos.get(run.id) })}` : '', coverageText(run) ? ` · ${coverageText(run)}` : ''),
        h('span', { class: 'chips' }, runChips(run))),
      timeEl(run.createdAt, true), durEl(run), icon('arrow'))))));
}

function execution(run) {
  const x = run.execution;
  return x && x.provider === 'openci' && x.internal === true && typeof x.runner === 'string' && isTime(x.startedAt) ? x : null;
}
const capacityLimited = run => run.capacityLimited === true && run.status === 'queued';
const startsLimited = run => run.startsLimited === true && run.status === 'queued';
const isJit = run => typeof run.runnerLabel === 'string' && /^openci-[a-z0-9-]{1,40}$/.test(run.runnerLabel);
function runChips(run) {
  const x = execution(run);
  return [isJit(run) ? h('span', { class: 'chip', title: STR.labelTitle }, icon('server'), run.runnerLabel) : null,
    x ? h('span', { class: 'chip exec', title: `${STR.runner}: ${x.runner}` }, icon('server'), STR.ranOn) : null,
    capacityLimited(run) ? h('span', { class: 'chip warn' }, icon('clock'), STR.capacityChip) : null,
    startsLimited(run) ? h('span', { class: 'chip warn' }, icon('clock'), STR.limitChip) : null];
}

const UNSUPPORTED = run => run && run.status === 'error' && typeof run.reason === 'string' && run.reason.startsWith('no supported test layout');
const NO_SIZE = run => run && run.status === 'error' && typeof run.reason === 'string' && run.reason.startsWith('no runner of this size');
// The runner machine refused to start the job's sandbox: an OpenCI problem, not an unsupported project.
const NESTED = run => UNSUPPORTED(run) && run.reason.startsWith('no supported test layout: this runner cannot start a sandbox');
const DISK = /^(?:no supported test layout: needs a bigger runner \([^)]*\bdisk\b|not enough free disk on this OpenCI runner\b)/;
const MEMORY = /^no supported test layout: needs a bigger runner\b/; // disk notes can begin the same way: test DISK first
const billedRun = run => typeof run.billedSeconds === 'number' && run.billedSeconds > 0;
// Why OpenCI closed the run, as a code from the server; the words are ours in every language.
const CLOSED = run => run && (run.status === 'error' || run.status === 'cancelled') && typeof run.closed === 'string' && Object.prototype.hasOwnProperty.call(RUN.closed, run.closed);
function errorNote(run) {
  if (CLOSED(run)) return `${RUN.closed[run.closed]} ${billedRun(run) ? RUN.closedCharged : RUN.closedFree}`;
  const reason = typeof run.reason === 'string' ? run.reason : '';
  if (DISK.test(reason)) return billedRun(run) ? RUN.diskChargedNote : run.biggerNext ? RUN.diskFirstNote : RUN.diskFreeNote;
  if (MEMORY.test(reason)) return `${RUN.reasonBigger} ${billedRun(run) ? RUN.closedCharged : RUN.closedFree}`;
  if (billedRun(run)) return RUN.chargedNote;
  return reason.includes('dependencies must be downloaded') ? STR.depsNote : reason.includes('openci-8vcpu') || reason.includes('runner of this size') ? RUN.sizeNote : RUN.runsOnNote;
}
function statusChip(run, big) {
  if (NESTED(run)) return h('span', { class: `st error${big ? ' big' : ''}`, title: RUN.reasonNested }, RUN.status.error);
  if (NO_SIZE(run)) return h('span', { class: `st unsupported${big ? ' big' : ''}`, title: RUN.sizeNote }, STR.sizeUnavailable);
  if (CLOSED(run) && run.closed === 'use-runs-on') return h('span', { class: `st unsupported${big ? ' big' : ''}`, title: errorNote(run) }, 'runs-on');
  if (CLOSED(run)) return h('span', { class: `st ${run.status}${big ? ' big' : ''}`, title: errorNote(run) }, RUN.status[run.status]);
  if (UNSUPPORTED(run)) return h('span', { class: `st unsupported${big ? ' big' : ''}`, title: errorNote(run) }, RUN.unsupported);
  const status = run.noTests === true && run.status === 'error' ? 'notests' : run.status;
  const known = Object.prototype.hasOwnProperty.call(RUN.status, status);
  const part = partialPass(run);
  return h('span', { class: `st ${known ? status : 'error'}${part === null ? '' : ' partial'}${big ? ' big' : ''}` }, known ? RUN.status[status] : String(status), part ? ` ${part}` : '');
}

function paintTokens(box, repaint) {
  const tokens = state.tokens || [];
  const name = h('input', { id: 'tok-name', maxlength: '64', autocomplete: 'off', spellcheck: 'false', placeholder: STR.tokenName, 'aria-label': STR.tokenName });
  const make = h('button', { class: 'btn primary', type: 'button', disabled: tokens.length >= 5, onclick: async e => {
    const btn = e.currentTarget, s = session; busy(btn, true);
    try {
      const d = await api('/api/tokens', { name: name.value.trim() });
      if (s !== session) return;
      state.tokens = [...(state.tokens || []), { id: d.id, name: d.name, hint: d.hint, createdAt: d.createdAt, lastUsedAt: d.lastUsedAt }];
      state.newToken = { id: d.id, token: d.token }; flash(STR.tokenMade); repaint();
    } catch (err) { if (s !== session) return; flash(err.message, 'bad'); busy(btn, false); }
  } }, STR.tokenCreate);
  const fresh = state.newToken ? h('div', { class: 'alert ok', role: 'status' }, icon('check'),
    h('span', null, STR.tokenNew, h('br'), h('code', { class: 'mono', id: 'tok-new' }, state.newToken.token), ' ',
      h('button', { class: 'ghost', type: 'button', onclick: () => copyText(state.newToken.token, STR.tokenCopied) }, STR.copy))) : null;
  const list = tokens.length
    ? h('ul', { class: 'list' }, tokens.map(t => h('li', { class: 'repo' },
      h('span', { class: 'name' }, t.name || STR.tokenUnnamed),
      h('div', { class: 'meta' }, h('span', { class: 'chip mono' }, `oci_…${t.hint}`),
        h('span', { class: 'small dim' }, isTime(t.lastUsedAt) ? STR.tokenUsed({ time: relTime(t.lastUsedAt) }) : STR.tokenNever)),
      h('div', { class: 'act' }, h('button', { class: 'btn danger', type: 'button', onclick: async e => {
        if (!confirm(STR.tokenRevokeAsk)) return;
        const btn = e.currentTarget, s = session; busy(btn, true);
        try {
          await api(`/api/tokens/${encodeURIComponent(t.id)}`, {}, 'DELETE');
          if (s !== session) return;
          state.tokens = (state.tokens || []).filter(x => x.id !== t.id);
          if (state.newToken && state.newToken.id === t.id) state.newToken = null;
          flash(STR.tokenGone); repaint();
        } catch (err) { if (s !== session) return; flash(err.message, 'bad'); busy(btn, false); }
      } }, icon('trash'), h('span', null, STR.tokenRevoke))))))
    : h('div', { class: 'list' }, h('div', { class: 'empty' }, h('strong', null, STR.tokenNone)));
  box.replaceChildren(fresh || '', list, h('div', { class: 'tokform' }, name, make));
}

async function runView(id, g) {
  const s = session;
  document.title = `${STR.run} ${id} — ${STR.title}`;
  const head = h('div'), facts = h('dl', { class: 'facts' }), live = h('span'), pre = h('pre', { tabindex: '0', 'data-empty': STR.logEmpty, 'aria-label': STR.log });
  const copyBtn = h('button', { class: 'ghost', type: 'button', onclick: () => copyText(pre.textContent, STR.copied) }, STR.copy);
  const msg = h('div');
  view.replaceChildren(
    h('a', { class: 'crumb', href: BASE + '/', 'data-nav': '' }, icon('back'), STR.back),
    msg, head, facts,
    h('section', { class: 'term', 'aria-label': STR.log }, h('header', null, h('span', null, icon('file'), STR.log, live), copyBtn), pre));
  head.append(h('div', { class: 'skeleton' }));
  let lastLog = null;
  const paint = run => {
    const url = ghRepo(run.repo), sha = String(run.sha || '');
    const shaNode = url && SHA_RE.test(sha) ? h('a', { id: 'run-commit-link', class: 'link', href: `${url}/commit/${sha}`, rel: 'noopener' }, sha.slice(0, 12)) : (sha.slice(0, 12) || '—');
    const pr = Number.isInteger(run.pr) && run.pr > 0 ? run.pr : null;
    const refNode = pr && url ? h('a', { id: 'run-ref-link', class: 'link', href: `${url}/pull/${pr}`, rel: 'noopener' }, prText(pr)) : pr ? prText(pr) : (typeof run.ref === 'string' && run.ref ? run.ref : (sha.slice(0, 12) || '—'));
    const pos = run.status === 'queued' && state.runs ? queuePositions(state.runs.some(r => r.id === run.id) ? state.runs : [...state.runs, run]).get(run.id) : null;
    replaceKeepingFocus(head, h('div', { class: 'runhead' },
      h('h1', null, url ? h('a', { id: 'run-repo-link', href: url, rel: 'noopener' }, run.repo) : String(run.repo || run.repoId)), statusChip(run, true), runChips(run)),
      h('p', { class: 'small dim mono' }, `${STR.job}: ${isJit(run) ? STR.actionsJob : STR.detect} · ${STR.run} ${run.id}`),
      capacityLimited(run) ? alertBox('warn', STR.capacityNote) : startsLimited(run) ? alertBox('warn', STR.limitNote) : '',
      run.noTests === true && run.status === 'error' ? alertBox('info', RUN.noTestsNote) : '',
      coverageText(run) ? alertBox('info', coverageText(run)) : '',
      NESTED(run) ? alertBox('info', RUN.reasonNested) :
        CLOSED(run) || run.status === 'error' && typeof run.reason === 'string' && (DISK.test(run.reason) || MEMORY.test(run.reason) || billedRun(run)) ? alertBox('info', errorNote(run)) : '');
    const x = execution(run);
    const f = (k, v) => h('div', null, h('dt', null, k), h('dd', null, v));
    replaceKeepingFocus(facts,
      f(STR.ref, refNode), f(STR.commit, shaNode), f(STR.duration, durEl(run)),
      x ? f(STR.runner, x.runner)
        : f(pos ? STR.position : STR.worker, pos ? STR.queuePos({ n: pos }) : h('span', { class: 'inline' }, h('span', { class: `dot ${me.workerOnline ? 'ok' : 'bad'}` }), me.workerOnline ? STR.online : STR.offline)),
      f(STR.created, timeEl(run.createdAt)), f(STR.started, timeEl(run.startedAt)), f(STR.finished, timeEl(run.finishedAt)),
      f(STR.age, timeEl(run.createdAt, true)));
    live.replaceChildren(ACTIVE.has(run.status) ? h('span', { class: 'dot live', title: STR.logLive }) : '');
    const text = typeof run.log === 'string' ? stripAnsi(run.log) : '';
    if (text !== lastLog) {
      const stick = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
      pre.textContent = text; lastLog = text;
      if (stick) pre.scrollTop = pre.scrollHeight;
    }
  };
  let seq = 0, runsSeq = 0, runsInflight = null, latest = null, runsLoaded = false;
  const remember = run => { if (state.runs) state.runs = state.runs.map(r => r.id === run.id ? { ...r, ...run, log: undefined } : r); };
  // The queue position comes from the run list, so a queued run refreshes the list on every poll
  // tick (and retries a failed first load) without delaying the paint or the next poll (#361).
  // At most one refresh is in flight, so a stalled /api/runs is never queued up by later ticks;
  // it clears when it answers or fails and the tick after that tries again (openci#409).
  const refreshRuns = () => {
    if (runsInflight) return;
    const rn = ++runsSeq;
    runsInflight = api('/api/runs').then(rd => {
      if (rn !== runsSeq || g !== gen || s !== session) return;
      if (Array.isArray(rd.runs)) state.runs = rd.runs;
      remember(latest); paint(latest);
    }).catch(() => { /* keep the previous run list; the next poll tick tries again */ })
      .finally(() => { runsInflight = null; });
  };
  const load = async () => {
    const n = ++seq;
    try {
      const d = await api(`/api/runs/${encodeURIComponent(id)}`);
      if (n !== seq || g !== gen || s !== session) return;
      if (!d.run) throw new ApiError(STR.notFoundHint, 404);
      const fresh = runsLoaded; runsLoaded = false;
      latest = d.run;
      msg.replaceChildren(); paint(d.run);
      remember(d.run);
      clearTimers();
      if (ACTIVE.has(d.run.status)) later(load, 3000, g);
      if (!fresh && (d.run.status === 'queued' || !state.runs)) refreshRuns();
    } catch (e) {
      if (n !== seq || g !== gen || s !== session || !me.loggedIn) return;
      if (e.status === 404) return missingView();
      msg.replaceChildren(alertBox('bad', e.message));
      clearTimers(); later(load, 8000, g);
    }
  };
  refreshNow = load;
  const side = [];
  if (!state.repos) side.push(api('/api/repos').then(d => { if (s === session && g === gen) setRepos(d); }, () => {}));
  if (!state.runs) side.push(api('/api/runs').then(d => { if (s === session && g === gen) { state.runs = Array.isArray(d.runs) ? d.runs : []; runsLoaded = true; } }, () => {}));
  await Promise.all(side);
  if (g === gen && s === session) await load();
}

async function logout(e) {
  const btn = e.currentTarget; busy(btn, true);
  try { await api('/api/logout', {}); } catch (err) { flash(err.message, 'bad'); busy(btn, false); return; }
  resetSession(); await loadMe(); render(); flash(STR.signedOut, 'info');
}
function resetSession() { dialogOpener = null; closeDialog(); session += 1; state.repos = state.accounts = state.runs = state.tokens = state.newToken = null; state.reposErr = state.runsErr = state.tokensErr = null; state.open = {}; state.page = {}; }

let dialog = null, dialogOpener = null;
function restoreOpener() {
  const opener = dialogOpener; dialogOpener = null;
  if (!opener) return;
  const target = opener.isConnected !== false ? opener : (opener.id ? document.getElementById(opener.id) : null);
  if (target && typeof target.focus === 'function') target.focus();
}
function closeDialog() {
  if (!dialog) return;
  const dlg = dialog; dialog = null;
  if (dlg.open) dlg.close();
  dlg.remove();
  restoreOpener();
}
function openDialog(title, ...kids) {
  closeDialog();
  const opener = document.activeElement;
  const dlg = h('dialog', { 'aria-labelledby': 'dlg-h' }, h('h2', { id: 'dlg-h' }, title), ...kids);
  dlg.addEventListener('close', () => { if (dialog === dlg) { dialog = null; restoreOpener(); } dlg.remove(); });
  dialogOpener = opener;
  document.body.append(dlg); dlg.showModal(); dlg.scrollTop = 0; dialog = dlg;
}
const closeRow = () => h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onclick: closeDialog }, STR.close));

function confirmDelete() {
  const input = h('input', { id: 'del-confirm', autocomplete: 'off', spellcheck: 'false' });
  const go = h('button', { class: 'btn danger', type: 'button', disabled: true }, icon('trash'), h('span', null, STR.deleteGo));
  const err = h('div');
  input.addEventListener('input', () => { go.disabled = input.value.trim().toLowerCase() !== STR.deleteWord; });
  go.addEventListener('click', async () => {
    busy(go, true);
    try {
      await api('/api/delete-account', {});
      resetSession(); await loadMe(); navigate(BASE + '/'); flash(STR.deleted);
    } catch (e) { err.replaceChildren(alertBox('bad', e.message)); busy(go, false); }
  });
  openDialog(STR.deleteTitle, h('p', null, STR.deleteBody),
    h('label', { for: 'del-confirm' }, STR.deleteType({ word: STR.deleteWord })), input, err,
    h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onclick: closeDialog }, STR.cancel), go));
  input.focus();
}

function credits(c) {
  const n = v => typeof v === 'number' && Number.isSafeInteger(v);
  return c && n(c.balance) && n(c.earned) && n(c.spent) && ['ok', 'back', 'refused'].includes(c.standing) ? c : null;
}

let meSession = -1, meReq = 0, meResolved = 0;
async function loadMe() {
  const s = session, n = ++meReq;
  try {
    const d = await api('/api/me');
    if (s !== session || n < meResolved) return;
    meResolved = n;
    me = { ready: d.ready === true, loggedIn: d.loggedIn === true, email: d.email, csrf: d.csrf, installUrl: d.installUrl, runnersUrl: d.runnersUrl, personalRunnersUrl: d.personalRunnersUrl, workerOnline: d.workerOnline === true, publicRepos: d.publicRepos === true, paused: d.paused === true, error: errorText(d.error), credits: credits(d.credits) };
    meSession = s;
  } catch (e) {
    if (s !== session || n < meResolved) return;
    meResolved = n;
    // Only an explicit loggedIn:false response or 401 ends the session; a transient
    // /api/me failure keeps the signed-in session and its data (issue #112).
    if (e.status === 401 && me) return;
    if (me && me.loggedIn && meSession === s) { me = { ...me, error: e.message }; return; }
    if (!me && e.status !== 401) { meErr = e.message; return; }
    me = { ready: e.status === 401, loggedIn: false, workerOnline: false, publicRepos: false, paused: false, error: e.message };
  }
}

// Overlapping retries each answer; only the first may draw the signed-in view (openci#532).
const start = () => loadMe().then(() => { if (!signedInDrawn || !me.loggedIn) render(); });
render();
start();
})();
