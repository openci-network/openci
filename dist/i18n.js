// Every page carries its own text table (#text). This file reads it and formats numbers, times and plurals for the page language.
const i18n = (() => {
'use strict';
const lang = document.documentElement.lang, home = document.documentElement.dataset.home;
const plural = new Intl.PluralRules(lang), number = new Intl.NumberFormat(lang, { maximumFractionDigits: 2 });
const relative = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
const units = new Map();

const fill = (text, values) => text.replace(/\{(\w+)\}/g, (_, key) => typeof values[key] === 'number' ? number.format(values[key]) : values[key]);
// Text without placeholders stays a string; text with placeholders and plural sets become functions of their values.
function compile(entry) {
  if (typeof entry === 'string') return /\{\w+\}/.test(entry) ? values => fill(entry, values) : entry;
  if (Array.isArray(entry)) return entry.map(compile);
  if ('other' in entry) return values => fill(entry[plural.select(values.n)] || entry.other, values);
  return Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, compile(value)]));
}
// German, Spanish, French and Japanese narrow units mix abbreviations or languages; their short units are consistent.
const SHORT_UNITS = new Set(['de', 'es', 'fr', 'ja']);
function unit(value, name, display = SHORT_UNITS.has(lang.slice(0, 2)) ? 'short' : 'narrow') {
  const key = `${name} ${display}`;
  if (!units.has(key)) units.set(key, new Intl.NumberFormat(lang, { style: 'unit', unit: name, unitDisplay: display, maximumFractionDigits: 3 }));
  return units.get(key).format(value);
}
function duration(seconds) {
  const t = Math.max(0, Math.floor(seconds)), hr = Math.floor(t / 3600), min = Math.floor(t % 3600 / 60), sec = t % 60;
  return (hr ? [unit(hr, 'hour'), unit(min, 'minute')] : min ? [unit(min, 'minute'), unit(sec, 'second')] : [unit(sec, 'second')]).join(' ');
}
function relTime(ms) {
  const s = Math.round((ms - Date.now()) / 1000), a = Math.abs(s);
  if (a < 45) return relative.format(0, 'second');
  if (a < 2700) return relative.format(Math.round(s / 60), 'minute');
  if (a < 79200) return relative.format(Math.round(s / 3600), 'hour');
  return relative.format(Math.round(s / 86400), 'day');
}

const text = compile(JSON.parse(document.getElementById('text').textContent));

// How much of the repository's CI a passed or failed run covered. A pass can be green and still have left jobs out, so this is always shown (openci#560).
function coverageText(run) {
  const c = run.coverage;
  if (!c || typeof c !== 'object') return '';
  if (c.unknown === true) return text.run.coverageUnknown;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const part = count(c.jobs) && count(c.total) ? (c.more === true ? text.run.coveragePartMore : text.run.coveragePart)({ jobs: c.jobs, total: c.total }) : '';
  return [part && typeof c.job === 'string' && c.job ? `${part}: ${c.job}` : part, c.uncounted === true ? text.run.coverageUncounted : ''].filter(Boolean).join(' · ');
}
// The part that ran, to stand in the badge of a pass that left jobs out: `1/12`, with `+` when there are more than the known ones and empty when the part
// is not known. Null for any other run: the badge of a whole pass must not look the same (openci#560).
function partialPass(run) {
  const c = run.coverage;
  if (run.status !== 'passed' || !coverageText(run)) return null;
  if (c.unknown === true) return '';
  return Number.isSafeInteger(c.jobs) && Number.isSafeInteger(c.total) && (c.jobs < c.total || c.more === true) ? `${number.format(c.jobs)}/${number.format(c.total)}${c.more === true ? '+' : ''}` : null;
}

const KEY = 'openci-language';
const remember = code => { try { localStorage.setItem(KEY, code); } catch { /* Storage is blocked: the choice lasts for this page only. */ } };
const remembered = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
const menu = document.querySelector('.langs');
if (menu) {
  const links = [...menu.querySelectorAll('a')], current = links.find(a => a.getAttribute('aria-current'));
  menu.addEventListener('click', e => { const a = e.target.closest('a'); if (a) remember(a.dataset.code); });
  document.addEventListener('click', e => { if (!menu.contains(e.target)) menu.open = false; });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && menu.open) { menu.open = false; menu.querySelector('summary').focus(); } });
  // The remembered language is only offered; the address the visitor opened is never changed for them.
  const wanted = links.find(a => a.dataset.code === remembered());
  if (wanted && wanted !== current) {
    const bar = document.createElement('p'), go = document.createElement('a'), close = document.createElement('button');
    bar.className = 'lang-offer'; go.textContent = wanted.dataset.view; go.lang = wanted.lang;
    go.addEventListener('focus', () => { go.href = wanted.href; }); go.addEventListener('pointerenter', () => { go.href = wanted.href; });
    go.href = wanted.href;
    close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', text.common.dismiss);
    close.addEventListener('click', () => { remember(current.dataset.code); bar.remove(); });
    bar.append(go, close); document.body.prepend(bar);
  }
}
return { lang, home, text, number, unit, duration, relTime, coverageText, partialPass, date: options => new Intl.DateTimeFormat(lang, options) };
})();
