// 문구 표(site/text)와 페이지 틀(site/pages.ts)로 dist 의 HTML·sitemap·llms.txt 를 만든다.
//   bun site/build.ts
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LOCALES, type Locale } from "../server/locales";
import { activityBody, consoleBody, head, homeBody, languageMenu, structuredData, type Text } from "./pages";

const DIST = join(import.meta.dir, "..", "dist");
const SITE = "https://openci.network";
const LASTMOD = "2026-12-26";

const texts = new Map(LOCALES.map((locale) => [locale, JSON.parse(readFileSync(join(import.meta.dir, "text", `${locale.code}.json`), "utf8")) as Text]));
const english = texts.get(LOCALES[0])!;
const all = LOCALES.map((locale) => ({ locale: locale as Locale, viewIn: texts.get(locale)!.common.viewIn }));

// 파일 내용이 바뀌면 주소도 바뀌어 브라우저가 새 파일을 받는다.
const asset = (name: string) => `/${name}?v=${createHash("sha256").update(readFileSync(join(DIST, name))).digest("hex").slice(0, 8)}`;
const styles = ["style.css", "app.css"].map((name) => `<link rel="stylesheet" href="${asset(name)}">`).join("");

/** 스크립트가 쓰는 문구는 실행되지 않는 JSON 으로 페이지에 넣는다. */
function scripts(t: Text, sections: (keyof Text)[], files: string[]): string {
  const data = Object.fromEntries(["common", ...sections].map((name) => [name, t[name as keyof Text]]));
  return `<script type="application/json" id="text">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>\n${["i18n.js", ...files].map((name) => `<script defer src="${asset(name)}"></script>`).join("")}`;
}

const pages = [
  { path: "", meta: "home", indexed: true, body: homeBody, sections: ["demo", "live", "run", "capacity", "credits"], files: ["land.js", "main.js", "network.js", "activity.js", "capacity.js", "credits.js"] },
  { path: "activity/", meta: "activity", indexed: true, body: activityBody, sections: ["live", "run"], files: ["activity.js"] },
  { path: "app/", meta: "console", indexed: false, body: consoleBody, sections: ["app", "run", "errors"], files: ["app.js"] },
] as const;

function sitemap(): string {
  const urls = pages.filter((page) => page.indexed).flatMap(({ path }) => {
    const alternates = [...LOCALES.map((l) => [l.tag, l.home]), ["x-default", LOCALES[0].home]]
      .map(([tag, home]) => `<xhtml:link rel="alternate" hreflang="${tag}" href="${SITE}${home}${path}"/>`).join("");
    return LOCALES.map(({ home }) => `<url><loc>${SITE}${home}${path}</loc><lastmod>${LASTMOD}</lastmod>${alternates}</url>`);
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join("\n")}\n</urlset>\n`;
}

function llms(): string {
  const links = LOCALES.flatMap(({ name, home }) => pages.map(({ path }) => `- [${name}: ${{ "": "homepage", "activity/": "live activity", "app/": "beta app" }[path]}](${SITE}${home}${path})`));
  return readFileSync(join(import.meta.dir, "llms.txt"), "utf8").replace("{{pages}}", links.join("\n"));
}

/** dist 기준 경로 → 내용. */
export function render(): Map<string, string> {
  const out = new Map<string, string>();
  for (const locale of LOCALES) {
    const t = texts.get(locale)!;
    for (const page of pages) {
      const { metaTitle: title, metaDescription: description } = t[page.meta];
      const top = head(locale, { title, description, path: page.path, locales: LOCALES, indexed: page.indexed, imageAlt: page.meta === "home" ? t.home.imageAlt : undefined, styles });
      const data = page.meta === "home" ? `<script type="application/ld+json">${structuredData(locale, description, english.home.metaDescription)}</script>` : "";
      const body = page.body({ locale, t, languages: languageMenu(locale, t, page.path, all), scripts: scripts(t, [...page.sections], [...page.files]) });
      out.set(`${locale.home}${page.path}index.html`.slice(1), `${top}${data}</head>\n${body}`);
    }
  }
  return out.set("sitemap.xml", sitemap()).set("llms.txt", llms());
}

if (import.meta.main) {
  const files = render();
  for (const [path, content] of files) await Bun.write(join(DIST, path), content);
  console.log(`dist: ${files.size}개 파일 생성`);
}
