(() => {
'use strict';
const WALLET = '0xf90a49766D1eC86324e5E886CF02ab35e16E1cc0';
const { lang, text, number: num } = i18n, STR = text.credits;
const int = v => typeof v === 'number' && Number.isSafeInteger(v);
// The server's value for a line that is switched off (server/credits.ts).
const NO_LIMIT = -1e12;

function h(tag, cls, ...kids) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c);
  return el;
}

function mount(root) {
  const body = h('div', 'ledger-body', h('p', 'ledger-msg', STR.loading));
  const copy = h('button', 'btn ledger-copy', STR.copy);
  copy.type = 'button';
  let copyTimer = 0, failed = false, inflight = false;
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(WALLET);
      copy.textContent = STR.copied;
      if (typeof clearTimeout === 'function') clearTimeout(copyTimer);
      if (typeof setTimeout === 'function') copyTimer = setTimeout(() => { copy.textContent = STR.copy; }, 2000);
    } catch { copy.textContent = STR.copy; }
  });
  root.replaceChildren(
    h('div', 'ledger-head', h('h3', 'ledger-h', STR.title), h('span', 'ledger-anon', STR.anon)),
    body,
    h('div', 'ledger-wallet', h('span', null, STR.wallet), h('code', null, WALLET), copy));
  function load() {
    if (inflight) return;
    inflight = true;
    fetch('/api/credits', { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(d => {
        if (![d.backOfQueue, d.refuse, d.accounts, d.backOfQueue_accounts, d.refused_accounts].every(int) || !Array.isArray(d.board)) throw new Error('shape');
        failed = false;
        const rows = d.board.filter(r => [r.rank, r.earned, r.spent, r.balance].every(int));
        const stat = (v, label) => h('div', 'ledger-stat', h('b', null, num.format(v)), h('span', null, label));
        // Accounts at the refusal line are refused, so a queue line only matters above it.
        const refuses = d.refuse > NO_LIMIT, delays = d.backOfQueue > d.refuse;
        const note = [STR.note, delays ? STR.queueLine({ queue: d.backOfQueue }) : null, refuses ? STR.refuseLine({ refuse: d.refuse }) : STR.free];
        body.replaceChildren(
          h('p', 'ledger-note', note.filter(Boolean).join(/^(zh|ja)/.test(lang) ? '' : ' ')),
          h('div', 'ledger-stats', stat(d.accounts, STR.accounts),
            delays ? stat(d.backOfQueue_accounts, STR.back) : null, refuses ? stat(d.refused_accounts, STR.refused) : null),
          rows.length
            ? h('table', 'ledger-table',
              h('thead', null, h('tr', null, STR.cols.map(c => h('th', null, c)))),
              h('tbody', null, rows.map(r => h('tr', r.balance < 0 ? 'neg' : null,
                h('td', null, STR.who({ n: r.rank })), h('td', null, num.format(r.earned)), h('td', null, num.format(r.spent)), h('td', null, num.format(r.balance))))))
            : h('p', 'ledger-msg', STR.empty));
      })
      .catch(() => {
        failed = true;
        const kids = [h('span', null, STR.error)];
        if (text.live && typeof text.live.retry === 'string') {
          const btn = h('button', 'btn ledger-copy', text.live.retry);
          btn.type = 'button';
          btn.addEventListener('click', () => load());
          kids.push(' ', btn);
        }
        body.replaceChildren(h('p', 'ledger-msg', ...kids));
      })
      .finally(() => { inflight = false; });
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && failed) load();
    });
  }
  load();
}
document.querySelectorAll('[data-ledger]').forEach(mount);
})();
