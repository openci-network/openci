import type { Locale } from "../server/locales";
import type en from "./text/en.json";

export type Text = typeof en;
type Page = { locale: Locale; t: Text; languages: string; scripts: string };

const SITE = "https://openci.network";
const titleGap = (code: string) => (code === "zh" || code === "ja" ? "" : " ");
const minutes = (tag: string, value: number) => new Intl.NumberFormat(tag, { style: "unit", unit: "minute", unitDisplay: "short", maximumFractionDigits: 3 }).format(value);
const GLOBE =
  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 12a10 10 0 1 0-20 0a10 10 0 1 0 20 0 M2 12H22 M12 2C6 8 6 16 12 22C18 16 18 8 12 2Z"/></svg>';

export const attr = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const link = (text: string, href: string, cls = "") => text.replace("<a>", `<a ${cls ? `class="${cls}" ` : ""}href="${href}">`);
const brand = (href: string, t: Text) =>
  `<a class="brand" href="${href}" aria-label="${attr(t.common.homeLabel)}"><svg viewBox="0 0 38 36" width="36" height="35" fill="none" aria-hidden="true"><path d="M2 10L19 1L36 10L19 19Z" fill="#72c7ff"/><path d="M2 14L19 23L36 14V21L19 30L2 21Z" fill="#409aff"/><path d="M2 25L19 34L36 25" stroke="#2564fa" stroke-width="3"/></svg>OpenCI</a>`;

/** 언어 선택 목록. 자바스크립트가 없어도 열리고 이동한다. */
export function languageMenu(current: Locale, t: Text, path: string, all: { locale: Locale; viewIn: string }[]): string {
  const items = all.map(({ locale, viewIn }) =>
    `<li><a href="${locale.home}${path}" hreflang="${locale.tag}" lang="${locale.tag}" data-code="${locale.code}" data-view="${attr(viewIn)}"${locale === current ? ' aria-current="true"' : ""}>${locale.name}</a></li>`);
  return `<details class="langs"><summary aria-label="${attr(t.common.language)}: ${current.name}">${GLOBE}<span lang="${current.tag}">${current.name}</span></summary><ul>${items.join("")}</ul></details>`;
}

type Head = { title: string; description: string; path: string; locales: readonly Locale[]; indexed: boolean; imageAlt?: string; styles: string };

export function head(locale: Locale, { title, description, path, locales, indexed, imageAlt, styles }: Head): string {
  const url = `${SITE}${locale.home}${path}`;
  const alternates = [
    ...locales.map((other) => `<link rel="alternate" hreflang="${other.tag}" href="${SITE}${other.home}${path}">`),
    `<link rel="alternate" hreflang="x-default" href="${SITE}${locales[0]!.home}${path}">`,
  ].join("");
  const name = attr(title), about = attr(description);
  const social = `<meta property="og:type" content="website"><meta property="og:site_name" content="OpenCI"><meta property="og:title" content="${name}"><meta property="og:description" content="${about}"><meta property="og:url" content="${url}"><meta property="og:locale" content="${locale.og}">${locales.filter((other) => other !== locale).map((other) => `<meta property="og:locale:alternate" content="${other.og}">`).join("")}<meta property="og:image" content="${SITE}/og-image.png">`;
  const card = imageAlt === undefined ? "" : `<meta property="og:image:type" content="image/png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="${attr(imageAlt)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${name}"><meta name="twitter:description" content="${about}"><meta name="twitter:image" content="${SITE}/og-image.png"><meta name="twitter:image:alt" content="${attr(imageAlt)}">
`;
  return `<!doctype html>
<html lang="${locale.tag}" data-home="${locale.home}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#080b11">
<title>${attr(title)}</title>
<meta name="description" content="${about}">
${indexed ? `<link rel="canonical" href="${url}">` : '<meta name="robots" content="noindex">'}
${alternates}
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="32x32"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
${indexed ? `${social}\n${card}` : ""}<link rel="preload" href="/Inter_700Bold.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/Inter_400Regular.woff2" as="font" type="font/woff2" crossorigin>
${styles}`;
}

export function structuredData(locale: Locale, about: string, aboutEnglish: string): string {
  const organization = `${SITE}/#organization`;
  return JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "Organization", "@id": organization, name: "OpenCI", url: `${SITE}/`, logo: { "@type": "ImageObject", url: `${SITE}/logo.png`, width: 512, height: 512 }, description: aboutEnglish },
      { "@type": "WebSite", "@id": `${SITE}/#website`, url: `${SITE}/`, name: "OpenCI", description: about, inLanguage: locale.tag, publisher: { "@id": organization } },
    ],
  }).replace(/</g, "\\u003c");
}

export const homeBody = ({ locale: { home, code, tag }, t, languages, scripts }: Page) => `<body id="top"><header><div class="wrap row">${brand("#top", t)}
<nav class="nav" id="nav"><a href="#start">${t.nav.start}</a><a href="#network">${t.nav.network}</a><a href="#how">${t.nav.how}</a><a href="#credits">${t.nav.credits}</a><a href="#faq">FAQ</a><a class="navlive" href="${home}activity/">${t.nav.activity}</a><a class="navapp" href="${home}app/">${t.common.betaApp}</a></nav>
<div class="tools">${languages}<button class="demo" id="watch"><i data-i="play"></i><span>${t.demo.open}</span></button><button aria-label="${attr(t.common.menu)}" class="hamburger" aria-expanded="false" aria-controls="nav"><i data-i="menu"></i></button></div></div></header>
<main><section class="hero">
<div class="intro wrap">
<h1><span>${t.home.title1}</span>${titleGap(code)}<em>${t.home.title2}</em></h1>
<p><span>${t.home.lead1}</span> <span>${t.home.lead2}</span></p>
<div class="actions"><a href="${home}app/" class="btn primary"><i data-i="terminal"></i><span>${t.home.tryBeta}</span></a><a href="#credits" data-mode="earn" class="btn"><i data-i="cpu"></i><span>${t.home.creditDemo}</span></a></div>

</div>
<div id="network">
<div class="atlas" id="atlas"><canvas id="world" aria-hidden="true"></canvas><div id="pins" role="group" aria-label="${attr(t.demo.pins)}"></div><aside id="bubble" hidden></aside></div><div class="cap-strip" data-capacity aria-label="${attr(t.capacity.title)}"></div>
<div class="wrap panel">
<div class="activity">
<div class="pill"><span class="signal"></span><span>${t.home.simulated}</span></div>
<div class="project"><i data-i="branch"></i><span>sample-repo</span><span class="muted">/</span><span>tests</span></div>
<div class="progress" id="segments"></div><span id="state"></span>
<button id="pause" aria-label="${attr(t.demo.pause)}"></button>
</div>
<div id="jobList" hidden></div>
</div></div><div class="wrap hero-live"><p class="notice" role="note">${t.home.notice}</p><section class="live-box" data-live="strip" data-all="${home}activity/" aria-label="${attr(t.live.live)}"><noscript><div class="live-msg">${link(t.home.liveNoscript, `${home}activity/`, "link")}</div></noscript></section></div></section>
<section class="wrap section" id="start"><div class="kicker">${t.nav.start}</div><h2>${t.home.startTitle}</h2>
<div class="steps">
<article><i data-i="server"></i><h3>${t.home.step1Title}</h3><p>${t.home.step1}</p></article>
<article><i data-i="branch"></i><h3>${t.home.step2Title}</h3><p>${t.home.step2}</p><pre>- runs-on: ubuntu-latest
+ runs-on: openci-2vcpu</pre></article>
<article><i data-i="check"></i><h3>${t.home.step3Title}</h3><p>${t.home.step3}</p></article>
</div></section>
<section class="wrap section" id="how"><div class="kicker">${t.home.conceptKicker}</div><h2>${t.home.conceptTitle}</h2>
<div class="steps">
<article><i data-i="server"></i><h3>${t.home.concept1Title}</h3><p>${t.home.concept1}</p></article>
<article><i data-i="check"></i><h3>${t.home.concept2Title}</h3><p>${t.home.concept2}</p></article>
<article><i data-i="branch"></i><h3>${t.home.concept3Title}</h3><p>${t.home.concept3}</p></article>
</div></section>
<section class="dark section" id="credits"><div class="wrap split"><div><div class="kicker">${t.home.calcKicker}</div><h2>${t.home.calcTitle}</h2><p>${t.home.calc}</p><p class="demo-tag">${t.home.calcTag}</p></div>
<div class="controls"><div class="switch"><button data-mode="earn" aria-pressed="true">${t.demo.earn}</button><button data-mode="spend" aria-pressed="false">${t.demo.spend}</button></div>
<label for="cores"><span>${t.home.cores}</span><b id="nc">8</b></label><input id="cores" type="range" min="1" max="32" value="8">
<label for="mins"><span id="duration">${t.demo.verifiedRuntime}</span><b id="nm">${minutes(tag, 30)}</b></label><input id="mins" type="range" min="5" max="120" step="5" value="30">
<div class="row balance"><span id="delta"></span><output id="amount" for="cores mins"></output></div><p id="total" aria-live="polite"></p></div></div><div class="wrap"><section class="ledger" data-ledger aria-label="${attr(t.credits.title)}"></section></div></section>
<section class="wrap section split faq" id="faq"><div><div class="kicker">FAQ</div><h2>${t.home.faqTitle}</h2></div>
<div>
<details open><summary>${t.home.faq1Q}</summary><p>${link(t.home.faq1, `${home}activity/`)}</p></details>
<details><summary>${t.home.faq2Q}</summary><p>${t.home.faq2}</p></details>
<details><summary>${t.home.faq3Q}</summary><p>${t.home.faq3}</p></details>
<details><summary>${t.home.faq4Q}</summary><p>${t.home.faq4}</p></details>
<details><summary>${t.home.faq5Q}</summary><p>${t.home.faq5}</p></details>
<details><summary>${t.home.faq6Q}</summary><p>${t.home.faq6}</p></details>
</div></section></main>

<footer><div class="wrap row">${brand("#top", t)}<span class="small">${t.home.footer}</span></div></footer>
${scripts}</body></html>
`;

export const activityBody = ({ locale: { home, code }, t, languages, scripts }: Page) => `<body class="app full"><header><div class="wrap row">${brand(home, t)}
<div class="tools"><nav class="top" aria-label="OpenCI"><a href="${home}activity/" aria-current="page">${t.common.activity}</a><a class="navapp" href="${home}app/">${t.common.betaApp}</a></nav>${languages}</div></div></header>
<main class="wrap">
<div class="kicker">${t.activity.kicker}</div>
<h1 class="act-h">${t.activity.title1}${titleGap(code)}<em>${t.activity.title2}</em></h1>
<p class="lead">${t.activity.lead}</p>
<section class="live-box" data-live="full" aria-label="${attr(t.activity.kicker)}"><noscript><p class="live-msg">${t.activity.needsJs}</p></noscript></section>
<section class="card about" aria-labelledby="about-h"><h2 id="about-h">${t.activity.aboutTitle}</h2><ul class="policy"><li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5L10 17L19 7"/></svg><span>${t.activity.about1}</span></li><li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5L10 17L19 7"/></svg><span>${t.activity.about2}</span></li><li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5L10 17L19 7"/></svg><span>${t.activity.about3}</span></li><li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5L10 17L19 7"/></svg><span>${t.activity.about4}</span></li></ul></section>
</main>
<footer><div class="wrap row">${brand(home, t)}<span class="small">${t.activity.footer}</span></div></footer>
${scripts}</body></html>
`;

export const consoleBody = ({ locale: { home }, t, languages, scripts }: Page) => `<body class="app"><header><div class="wrap row"><div class="row">${brand(home, t)}<span class="here" id="here"></span><span class="badge">${t.common.beta}</span></div>
<div class="tools"><a class="navlive" href="${home}activity/">${t.common.activity}</a>${languages}<div class="who" id="who"></div></div></div></header>
<main class="wrap" id="app"><noscript><p class="alert warn">${t.console.needsJs}</p></noscript></main>
<div id="flash" aria-live="polite"></div>
<footer><div class="wrap row">${brand(home, t)}<span class="small">${t.console.footer}</span></div></footer>
${scripts}</body></html>
`;
