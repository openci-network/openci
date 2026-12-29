import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LOCALES } from "../server/locales";
import { MAX_ACTIVE_TOKENS } from "../server/api-tokens";
import { render } from "./build";
import { problems } from "./check";
import en from "./text/en.json";
import { creditPolicy } from "../server/credits";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");
const textOf = (code: string) => JSON.parse(read(`site/text/${code}.json`));

describe("text table", () => {
  test.each(LOCALES.map((locale) => [locale.code, locale.tag] as const))("%s has every text with the same placeholders, tags and plural forms", (code, tag) => {
    expect(problems(textOf(code), tag)).toEqual([]);
  });

  test("the checker reports missing text, changed placeholders, missing plural forms and translated code", () => {
    const broken = textOf("ru");
    delete broken.nav.start;
    broken.app.range = "{from}–{to} из {all}";
    delete broken.app.orgCount.few;
    broken.run.runsOnNote = broken.run.runsOnNote.replace("runs-on", "запуск-на");
    expect(problems(broken, "ru").map((problem) => problem.split(":")[0])).toEqual([".nav.start", ".run.runsOnNote", ".app.orgCount", ".app.range"]);
  });

  test("plural one is checked against source.one and other forms against source.other", () => {
    const source = { title: { one: "{a} single", other: "{b} many" } };
    expect(problems({ title: { one: "{b} single", other: "{b} many" } }, "en", source)).toEqual([
      ".title.one: 자리표시자·태그가 다름 [{a}] ≠ [{b}]",
    ]);
    expect(problems({ title: { one: "{a} single", other: "{a} many" } }, "en", source)).toEqual([
      ".title.other: 자리표시자·태그가 다름 [{b}] ≠ [{a}]",
    ]);
    expect(problems({ title: { one: "{a} single", other: "{b} many" } }, "en", source)).toEqual([]);
  });

  test("a source plural without one compares the one form against other", () => {
    const source = { title: { other: "{b} many" } };
    expect(problems({ title: { one: "{b} one", other: "{b} many" } }, "en", source)).toEqual([]);
    expect(problems({ title: { one: "{a} one", other: "{b} many" } }, "en", source)).toEqual([
      ".title.one: 자리표시자·태그가 다름 [{b}] ≠ [{a}]",
    ]);
  });

  test("keys inherited from Object.prototype are not treated as translated or source keys", () => {
    const source = JSON.parse('{"a":"x"}');
    expect(problems(JSON.parse('{"a":"x","constructor":"extra","toString":"extra"}'), "en", source)).toEqual([
      ".constructor: 원문에 없는 항목",
      ".toString: 원문에 없는 항목",
    ]);
    expect(problems(JSON.parse('{"a":"x","__proto__":"extra"}'), "en", source)).toEqual([".__proto__: 원문에 없는 항목"]);
    expect(problems(JSON.parse('{}'), "en", JSON.parse('{"constructor":"x"}'))).toEqual([".constructor: 번역이 빠짐"]);
  });

  test("the CLI rejects an unknown language code and still checks a known one", () => {
    const cli = join(import.meta.dir, "check.ts");
    const unknown = Bun.spawnSync([process.execPath, cli, "xx"], { stdout: "pipe", stderr: "pipe" });
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.stderr.toString()).toContain("알 수 없는 언어 코드: xx");
    expect(unknown.stdout.toString()).toBe("");
    const known = Bun.spawnSync([process.execPath, cli, "ko"], { stdout: "pipe", stderr: "pipe" });
    expect(known.exitCode).toBe(0);
    expect(known.stdout.toString()).toContain("ko: 이상 없음");
  });

  test("scripts use only texts that exist", () => {
    const uses = (file: string, pattern: RegExp, known: object) => {
      const names = [...read(`dist/${file}`).matchAll(pattern)].map((match) => match[1]!);
      expect(names.length, file).toBeGreaterThan(0);
      expect(names.filter((name) => !(name in known)), file).toEqual([]);
    };
    uses("app.js", /\bSTR\.(\w+)/g, en.app);
    uses("app.js", /\bRUN\.(\w+)/g, en.run);
    uses("activity.js", /\bSTR\.(\w+)/g, en.live);
    uses("activity.js", /\bRUN\.(\w+)/g, en.run);
    uses("capacity.js", /\bSTR\.(\w+)/g, en.capacity);
    uses("credits.js", /\bSTR\.(\w+)/g, en.credits);
    uses("main.js", /\bD\.(\w+)/g, en.demo);
    uses("network.js", /\bD\.(\w+)/g, en.demo);
  });

  test("every translated error is a message the server still sends", () => {
    const server = ["app.ts", "store.ts", "credits.ts"].map((name) => read(`server/${name}`)).join("\n").replaceAll("${MAX_ACTIVE_TOKENS}", String(MAX_ACTIVE_TOKENS));
    expect(Object.keys(en.errors).filter((message) => !server.includes(message))).toEqual([]);
  });
});

describe("homepage ledger note", () => {
  type Node = { className: string; kids: (Node | string)[]; append(...kids: (Node | string)[]): void; replaceChildren(...kids: (Node | string)[]): void; addEventListener(): void };
  const node = (): Node => ({ className: "", kids: [], append(...kids) { this.kids.push(...kids); }, replaceChildren(...kids) { this.kids = kids; }, addEventListener() {} });
  const textIn = (n: Node | string): string => typeof n === "string" ? n : n.kids.map(textIn).join("");
  const find = (n: Node | string, cls: string): Node[] => typeof n === "string" ? [] : [...(n.className === cls ? [n] : []), ...n.kids.flatMap((kid) => find(kid, cls))];

  async function ledger(home: string, tag: string, env: Record<string, string>) {
    const page = render().get(`${home}index.html`.slice(1))!;
    const root = node();
    const document = {
      documentElement: { lang: tag, dataset: { home } }, querySelector: () => null, querySelectorAll: () => [root], createElement: node,
      getElementById: () => ({ textContent: page.match(/<script type="application\/json" id="text">(.*?)<\/script>/)![1] }),
    };
    const reply = { ...creditPolicy(env), accounts: 1, backOfQueue_accounts: 0, refused_accounts: 0, board: [] };
    new Function("document", "fetch", `${read("dist/i18n.js")}\n${read("dist/credits.js")}`)(document, async () => ({ ok: true, json: async () => reply }));
    await Bun.sleep(0);
    return { note: textIn(find(root, "ledger-note")[0]!), stats: find(root, "ledger-stat").length };
  }

  test.each(LOCALES.map((l) => [l.code, l.tag, l.home] as const))("%s: the note follows the server's credit policy (#411)", async (code, tag, home) => {
    const t = textOf(code).credits;
    const queue = t.queueLine.split("{queue}")[1], refuse = t.refuseLine.split("{refuse}")[1];
    const cases = [
      [{}, { free: true, queue: false, refuse: false, stats: 1 }],
      [{ OPENCI_CREDIT_BACK_OF_QUEUE: "-500" }, { free: true, queue: true, refuse: false, stats: 2 }],
      [{ OPENCI_CREDIT_REFUSE: "-1000" }, { free: false, queue: false, refuse: true, stats: 2 }],
      [{ OPENCI_CREDIT_BACK_OF_QUEUE: "-500", OPENCI_CREDIT_REFUSE: "-1000" }, { free: false, queue: true, refuse: true, stats: 3 }],
    ] as const;
    for (const [env, expected] of cases) {
      const { note, stats } = await ledger(home, tag, env);
      expect(note.startsWith(t.note)).toBe(true);
      expect({ free: note.includes(t.free), queue: note.includes(queue), refuse: note.includes(refuse), stats }).toEqual(expected);
    }
  });
});

describe("generated pages", () => {
  test("activity h1 is visible and console main does not spam aria-live", () => {
    const pages = render();
    for (const { home } of LOCALES) {
      const activityHtml = pages.get(`${home}activity/index.html`.slice(1))!;
      expect(activityHtml).toContain('<h1 class="act-h">');
      expect(activityHtml).not.toContain('<h1 class="dash-h">');
      const consoleHtml = pages.get(`${home}app/index.html`.slice(1))!;
      expect(consoleHtml).toContain('<main class="wrap" id="app">');
      expect(consoleHtml).not.toContain('<main class="wrap" id="app" aria-live="polite">');
    }
  });

  test("dist matches the text table (run `bun site/build.ts`)", () => {
    const stale = [...render()].filter(([path, content]) => read(`dist/${path}`) !== content).map(([path]) => path);
    expect(stale).toEqual([]);
  });

  test("every script and stylesheet URL carries the hash of its content, so a changed file is never served from an old cache (openci#534)", () => {
    for (const [path, html] of render()) {
      if (!path.endsWith(".html")) continue;
      const urls = [...html.matchAll(/(?:src|href)="\/([\w.-]+\.(?:js|css))([^"]*)"/g)];
      expect(urls.length).toBeGreaterThan(0);
      for (const [, name, query] of urls) {
        expect(`${path} ${name}${query}`).toBe(`${path} ${name}?v=${createHash("sha256").update(read(`dist/${name}`)).digest("hex").slice(0, 8)}`);
      }
    }
  });

  test("each language page names itself and links every other language", () => {
    const pages = render();
    for (const { tag, home } of LOCALES) {
      for (const path of ["", "activity/", "app/"]) {
        const html = pages.get(`${home}${path}index.html`.slice(1))!;
        expect(html).toContain(`<html lang="${tag}" data-home="${home}">`);
        const alternates = [...html.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)">/g)].map((match) => [match[1], match[2]]);
        expect(alternates).toEqual([...LOCALES.map((l) => [l.tag, `https://openci.network${l.home}${path}`]), ["x-default", `https://openci.network/${path}`]]);
        const menu = [...html.matchAll(/data-code="([^"]+)"/g)].map((match) => match[1]);
        expect(menu).toEqual(["en", "zh", "ja", "es", "pt-br", "ru", "de", "fr", "ko"]);
      }
      expect(pages.get(`${home}index.html`.slice(1))).toContain(`<link rel="canonical" href="https://openci.network${home}">`);
    }
  });

  test("nginx serves the console of every language", () => {
    const codes = LOCALES.slice(1).map(({ code }) => code).join("|");
    const conf = read("deploy/nginx.conf");
    expect(conf).toContain(`location ~ ^/(${codes})/app/ {`);
    expect(conf).toContain(`"^/((?:${codes})/)?index\\.html(?:\\?|$)"`);
  });

  test("nginx proxies every worker path the server accepts, including release", () => {
    const conf = read("deploy/nginx.conf");
    const server = read("server/app.ts");
    const workerPaths = "claim|heartbeat|complete|release";
    expect(server).toContain(`/^\\/internal\\/(${workerPaths})$/`);
    expect(conf).toContain(`internal/(${workerPaths})$`);
  });

  test("nginx enforces HSTS and API rate limiting without blocking /internal/* behind Cloudflare", () => {
    const conf = read("deploy/nginx.conf");
    expect(conf).toMatch(/add_header\s+Strict-Transport-Security\s+"max-age=300"\s+always;/);
    expect(conf).toMatch(/limit_req_zone\s+\$binary_remote_addr\s+zone=openci_api:20m\s+rate=1800r\/m;/);
    const apiBlock = conf.match(/location \^~ \/api\/ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(apiBlock).toContain("limit_req zone=openci_api");
    const internalBlock = conf.match(/location ~ \^\/internal\/\(claim\|heartbeat\|complete\|release\)\$ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(internalBlock).toContain("limit_req zone=openci_api");
    expect(conf).not.toContain("allow 127.0.0.1;");
    expect(conf).not.toContain("deny all;");
  });

  test("console warns about third-party machine source code exposure when connecting repositories", () => {
    const appJs = read("dist/app.js");
    expect(appJs).toContain("function confirmConnect(url)");
    expect(appJs).toContain("STR.privateWarnTitle");
    expect(appJs).toContain("STR.privateWarnBody");
    expect(appJs).toContain("STR.privateWarnContinue");
    expect(appJs).toContain("STR.privateBadge");
    expect(appJs).toContain("connectLink('orgs-add-runners'");
    expect(appJs).toContain("connectLink('orgs-add-personal'");
    expect(appJs).toContain("connectLink(`${id}--add-runners`");
    expect(appJs).toContain("connectLink(`${id}--manage-runners`");
  });

  test("llms.txt describes the real credit ledger instead of a simulated credit demo", () => {
    const source = read("site/llms.txt");
    const built = render().get("llms.txt")!;
    expect(read("dist/llms.txt")).toBe(built);
    for (const text of [source, built]) {
      expect(text).not.toContain("credits shown on the homepage are a simulated concept demo");
      expect(text).not.toContain("The beta does not issue credits");
      expect(text).toContain("credit ledger are real");
      expect(text).toContain("1 credit per billed runner second");
      expect(text).toContain("a negative balance is recorded but does not delay or block runs");
      expect(text).not.toContain("refused");
    }
  });
});
