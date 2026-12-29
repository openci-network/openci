(() => {
'use strict';
const { text, relTime, duration, number: num } = i18n, STR = text.capacity;
const clock = i18n.date({ timeStyle: 'short' });
const ok = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function h(tag, cls, ...kids) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c);
  return el;
}
function mount(root) {
  let timer = 0, asOf = 0, ageTimer = 0, lastJobAt = null, changedAt = null, seq = 0, failed = false;
  const tickAgo = () => {
    clearTimeout(ageTimer);
    ageTimer = 0;
    const src = root.querySelector('.cap-src');
    if (document.hidden || !asOf || !src) return;
    src.textContent = [STR.note, STR.ago({ time: relTime(asOf) }), lastJobAt ? STR.lastJob({ time: relTime(lastJobAt) }) : null, changedAt ? STR.changed({ time: relTime(changedAt) }) : null].filter(Boolean).join(' · ');
    ageTimer = setTimeout(tickAgo, 30000);
  };
  const item = (label, value) => h('span', 'cap-i', h('b', null, value), label);
  root.replaceChildren(h('span', 'cap-k', STR.title), h('span', 'cap-src', STR.loading));
  async function load() {
    clearTimeout(timer);
    timer = 0;
    const mine = ++seq;
    try {
      const res = await fetch('/api/capacity', { cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(String(res.status));
      const d = await res.json();
      if (mine !== seq) return;
      if (![d.runnersOnline, d.vcpu, d.memoryGib, d.runningNow, d.buildsToday, d.asOf].every(ok)) throw new Error('shape');
      if (d.avgStartWaitSec !== null && !ok(d.avgStartWaitSec)) throw new Error('shape');
      const builds = d.buildsTodayAtLeast ? STR.atLeast({ n: d.buildsToday }) : num.format(d.buildsToday);
      const src = h('span', 'cap-src', '');
      root.replaceChildren(h('span', 'cap-k', STR.title),
        item(STR.runners, num.format(d.runnersOnline)), item('vCPU', num.format(d.vcpu)),
        item(STR.mem, `${num.format(Math.round(d.memoryGib))} GiB`), item(STR.running, num.format(d.runningNow)),
        item(STR.builds, builds), item(STR.wait, d.avgStartWaitSec === null ? STR.noWait : duration(Math.round(d.avgStartWaitSec))),
        src);
      src.title = `${STR.updated} ${clock.format(d.asOf)}`;
      asOf = d.asOf;
      lastJobAt = ok(d.lastJobAt) && d.lastJobAt > 0 ? d.lastJobAt : null;
      changedAt = ok(d.supplyChangedAt) && d.supplyChangedAt > 0 ? d.supplyChangedAt : null;
      failed = false;
      tickAgo();
    } catch {
      if (mine !== seq) return;
      failed = true;
      clearTimeout(ageTimer);
      ageTimer = 0;
      asOf = 0;
      root.replaceChildren(h('span', 'cap-k', STR.title), h('span', 'cap-src', STR.error));
    } finally {
      if (mine === seq && !document.hidden) timer = setTimeout(() => { if (!document.hidden) load(); }, failed ? 60000 : 600000);
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(timer);
      timer = 0;
      clearTimeout(ageTimer);
      ageTimer = 0;
    } else load();
  });
  load();
}
document.querySelectorAll('[data-capacity]').forEach(mount);
})();
