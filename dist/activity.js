(() => {
'use strict';
const { text, relTime, duration, unit, number, coverageText, partialPass } = i18n, STR = text.live, RUN = text.run;
const POLL = 15000, REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, SHA_RE = /^[0-9a-f]{7,40}$/i;
const clock = i18n.date({ timeStyle: 'medium' });
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const isTime = v => isNum(v) && v > 0;

function h(tag, cls, ...kids) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c);
  return el;
}
function link(href, cls, text) { const a = h('a', cls, text); a.href = href; return a; }

function minutes(sec) { const m = sec / 60; return unit(m >= 10 ? Math.round(m) : Math.round(m * 10) / 10, 'minute', 'short'); }

function parse(d) {
  if (!d || !isNum(d.runningNow) || !isNum(d.secondsToday) || !isTime(d.asOf) || !Array.isArray(d.recent)) throw new Error('shape');
  const recent = d.recent.filter(r => r && r.internal === true && typeof r.repo === 'string' && typeof r.runner === 'string'
    && Object.prototype.hasOwnProperty.call(RUN.status, r.status) && isTime(r.startedAt) && isNum(r.seconds) && r.seconds >= 0);
  return { runningNow: Math.max(0, Math.round(d.runningNow)), secondsToday: Math.max(0, d.secondsToday), asOf: d.asOf, recent };
}

// The runner reports why a run could not start as an English line; its beginning is stable.
const UNSUPPORTED = 'no supported test layout', NESTED = `${UNSUPPORTED}: this runner cannot start a sandbox`, TOO_LARGE = 'repository is too large for OpenCI: ';
const DISK = /^(?:no supported test layout: needs a bigger runner \([^)]*\bdisk\b|not enough free disk on this OpenCI runner\b)/;
const REASONS = [
  ['no runner of this size', RUN.sizeNote],
  [NESTED, RUN.reasonNested],
  [`${UNSUPPORTED}: openci-8vcpu`, STR.reasonEight],
  [`${UNSUPPORTED}: no OpenCI runner of this size`, STR.reasonBusy],
  [UNSUPPORTED, RUN.runsOnNote],
  ['source archive exceeds the download size cap', STR.reasonArchive]
];
function reasonText(run) {
  const reason = run.reason, billed = isNum(run.billedSeconds) && run.billedSeconds > 0;
  if (typeof run.closed === 'string' && Object.prototype.hasOwnProperty.call(RUN.closed, run.closed)) return `${RUN.closed[run.closed]} ${billed ? RUN.closedCharged : RUN.closedFree}`;
  if (reason.startsWith(TOO_LARGE)) return STR.reasonTooLarge({ detail: reason.slice(TOO_LARGE.length) });
  if (DISK.test(reason)) return billed ? STR.reasonDiskCharged : run.biggerNext ? STR.reasonDiskFirst : STR.reasonDiskFree;
  if (reason.startsWith(`${UNSUPPORTED}: needs a bigger runner`)) return `${RUN.reasonBigger} ${billed ? RUN.closedCharged : RUN.closedFree}`;
  const known = REASONS.find(([start]) => reason.startsWith(start));
  return known ? known[1] : reason;
}

function rerunNote(rerun) {
  if (!rerun || typeof rerun.status !== 'string' || !Object.prototype.hasOwnProperty.call(RUN.status, rerun.status)) return null;
  return h('span', `rerun ${rerun.status}`, STR.rerun({ status: RUN.status[rerun.status] }));
}

function row(run, received) {
  const repo = REPO_RE.test(run.repo) ? link(`https://github.com/${run.repo}`, 'feed-repo', run.repo) : h('span', 'feed-repo', run.repo);
  if (repo.href) repo.rel = 'noopener';
  const sha = SHA_RE.test(run.sha || '') ? run.sha.slice(0, 7) : '';
  const ref = Number.isInteger(run.pr) && run.pr > 0 ? `PR #${run.pr}` : STR.branch;
  const when = h('time', null, relTime(run.startedAt));
  when.dateTime = new Date(run.startedAt).toISOString(); when.dataset.rel = run.startedAt; when.title = clock.format(run.startedAt);
  const dur = h('span', 'dur', duration(run.seconds));
  if (run.status === 'running') { dur.dataset.base = run.seconds; dur.dataset.at = received; }
  const gray = run.status === 'error' && run.noTests === true, key = gray ? 'notests' : run.status, part = partialPass(run);
  const noSize = run.status === 'error' && typeof run.reason === 'string' && run.reason.startsWith('no runner of this size');
  const useRunsOn = (run.status === 'error' || run.status === 'cancelled') && run.closed === 'use-runs-on';
  const unsupported = run.status === 'error' && typeof run.reason === 'string' && run.reason.startsWith(UNSUPPORTED) && !run.reason.startsWith(NESTED);
  return h('li', 'feed-row',
    useRunsOn ? h('span', 'st unsupported', 'runs-on')
      : noSize || unsupported ? h('span', 'st unsupported', RUN.unsupported)
        : h('span', `st ${key}${part === null ? '' : ' partial'}`, RUN.status[key], part && ` ${part}`),
    h('span', 'what', repo, h('span', 'meta', [ref, sha].filter(Boolean).join(' · '), ' · ', h('span', 'runner', `${STR.runner} ${run.runner}`)),
      gray ? h('span', 'reason', RUN.noTestsNote)
        : run.status === 'error' && typeof run.reason === 'string' && run.reason ? h('span', 'reason', reasonText(run))
          : coverageText(run) ? h('span', 'reason', coverageText(run)) : null,
      rerunNote(run.rerun)),
    when, dur);
}

function mount(root) {
  const full = root.dataset.live === 'full', limit = full ? Infinity : 4;
  const head = h('div', 'live-head',
    h('h2', 'live-h', h('span', 'dot live'), STR.live), h('span', 'chip order', STR.order),
    full ? null : link(root.dataset.all, 'link live-all', `${STR.all} →`));
  const running = h('dd', null, '—'), today = h('dd', null, '—'), stamp = h('span', 'live-stamp');
  const nums = h('dl', 'live-nums',
    h('div', null, h('dt', null, STR.running), running),
    h('div', null, h('dt', null, STR.today, h('small', null, STR.todayHint)), today));
  const body = h('div', 'live-body', h('div', 'live-msg', h('span', 'skeleton-line'), STR.loading));
  body.setAttribute('aria-busy', 'true');
  root.replaceChildren(head, nums, body, stamp);
  let data = null, timer = 0, seq = 0;

  // Rows shown from the last successful load are only frozen once a later refresh fails.
  const markStale = stale => {
    if (stale) root.dataset.stale = 'true'; else delete root.dataset.stale;
    for (const el of root.querySelectorAll('.dur[data-base]')) {
      if (stale) el.dataset.stale = 'true'; else delete el.dataset.stale;
    }
  };

  const paint = received => {
    markStale(false);
    running.replaceChildren(number.format(data.runningNow));
    today.replaceChildren(minutes(data.secondsToday));
    stamp.textContent = `${STR.updated} ${clock.format(data.asOf)}`;
    body.removeAttribute('aria-busy');
    if (!data.recent.length) { body.replaceChildren(h('div', 'live-msg empty', h('strong', null, STR.empty), STR.emptyHint)); return; }
    const runs = [...data.recent].sort((a, b) => (b.status === 'running') - (a.status === 'running') || b.startedAt - a.startedAt);
    // Operator check runs stay listed, folded under one closed row so they do not read as customer failures.
    const checks = runs.filter(r => r.check === true), shown = runs.filter(r => r.check !== true).slice(0, limit).map(r => row(r, received));
    if (checks.length) shown.push(h('li', 'feed-fold', h('details', null, h('summary', null, STR.checks({ n: checks.length })), h('ul', 'feed', checks.map(r => row(r, received))))));
    body.replaceChildren(h('ul', 'feed', shown));
  };
  const fail = () => {
    body.removeAttribute('aria-busy');
    const retry = h('button', 'ghost', STR.retry); retry.type = 'button'; retry.onclick = () => load();
    const box = h('div', 'alert bad live-err', h('span', null, STR.error), retry); box.setAttribute('role', 'alert');
    body.querySelector('.live-err')?.remove();
    if (data) {
      // The last figures stay visible but stale: their durations freeze and the stamp keeps the last successful update time.
      markStale(true);
      body.prepend(box);
      stamp.textContent = `${STR.updated} ${clock.format(data.asOf)}`;
    } else {
      running.textContent = today.textContent = '—'; body.replaceChildren(box);
      stamp.textContent = '';
    }
  };
  const schedule = () => { clearTimeout(timer); if (!document.hidden) timer = setTimeout(load, POLL); };
  async function load() {
    // The newest load wins: returning to the tab must not wait for a poll that started before it (openci#533).
    const mine = ++seq; clearTimeout(timer);
    try {
      const res = await fetch('/api/activity', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(String(res.status));
      const next = parse(await res.json());
      if (mine !== seq) return;
      data = next; paint(performance.now());
    } catch { if (mine === seq) fail(); }
    finally { if (mine === seq) schedule(); }
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearTimeout(timer); else load(); });
  load();
}

function tick() {
  if (document.hidden) return;
  for (const el of document.querySelectorAll('[data-live] time[data-rel]')) el.textContent = relTime(+el.dataset.rel);
  for (const el of document.querySelectorAll('[data-live] .dur[data-base]')) {
    if (el.dataset.stale) continue;
    el.textContent = duration(+el.dataset.base + (performance.now() - +el.dataset.at) / 1000);
  }
}
document.querySelectorAll('[data-live]').forEach(mount);
setInterval(tick, 1000);
})();
