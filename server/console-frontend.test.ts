import { expect, test } from "bun:test";

const dist = (name: string) => Bun.file(new URL(`../dist/${name}`, import.meta.url)).text();
const source = `${await dist("i18n.js")}\n${await dist("app.js")}`;
const textJson = (await dist("app/index.html")).match(/<script type="application\/json" id="text">(.*?)<\/script>/)![1]!;
const STR = (JSON.parse(textJson) as { app: Record<string, string> }).app;
const INSTALL = "https://github.com/apps/openci-runners/installations/new";

type Click = { currentTarget: El; target: El; button: number; defaultPrevented: boolean; preventDefault(): void };

// The part of the DOM the console uses.
class El {
  children: (El | string)[] = [];
  parent: El | null = null;
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  listeners: Record<string, ((event: Click) => unknown)[]> = {};
  className = "";
  value = "";
  disabled = false;
  open = false;
  scrollTop = 0;
  constructor(readonly tag: string) {}
  get id() { return this.attrs.id ?? ""; }
  get isConnected() { return true; }
  get textContent(): string { return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join(""); }
  set textContent(value: string) { this.children = [value]; }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
    if (name === "value") this.value = value;
    if (name === "disabled") this.disabled = true;
  }
  getAttribute(name: string) { return this.attrs[name] ?? null; }
  removeAttribute(name: string) { delete this.attrs[name]; }
  addEventListener(name: string, listener: (event: Click) => unknown) { (this.listeners[name] ??= []).push(listener); }
  append(...kids: (El | string)[]) { for (const kid of kids) { if (kid instanceof El) kid.parent = this; this.children.push(kid); } }
  prepend(...kids: (El | string)[]) { this.children.unshift(...kids); }
  replaceChildren(...kids: (El | string)[]) { this.children = []; this.append(...kids); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
  contains(other: El) { return this.find((el) => el === other) !== null; }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  find(match: (el: El) => boolean): El | null {
    if (match(this)) return this;
    for (const child of this.children) { const hit = typeof child === "string" ? null : child.find(match); if (hit) return hit; }
    return null;
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  /** Clicks, and says whether the browser would still follow a link. */
  async click(): Promise<boolean> {
    let follow = true;
    const event: Click = { currentTarget: this, target: this, button: 0, defaultPrevented: false, preventDefault() { follow = false; } };
    await Promise.all((this.listeners.click ?? []).map((listener) => listener(event)));
    return follow;
  }
}

async function openConsole(privateAllowed: boolean) {
  const body = new El("body");
  const ids: Record<string, El> = {};
  for (const id of ["app", "flash", "here", "text", "acct", "account"]) { ids[id] = new El("div"); ids[id].setAttribute("id", id); body.append(ids[id]); }
  ids.text!.textContent = textJson;
  const byId = (id: string) => body.find((el) => el.id === id);
  const opened: string[] = [];
  const posts: { path: string; body: unknown }[] = [];
  const shown = Promise.withResolvers<void>();
  const document = {
    documentElement: { lang: "en", dataset: { home: "/" } }, body, hidden: false, title: "", activeElement: body, addEventListener() {},
    createElement: (tag: string) => new El(tag), createElementNS: (_ns: string, tag: string) => new El(tag),
    getElementById: byId, querySelector: (selector: string) => (selector.startsWith("#") ? byId(selector.slice(1)) ?? new El("div") : new El("div")), querySelectorAll: () => [],
  };
  const repos = () => ({
    repos: [{ id: 70, fullName: "Acme/secret", defaultBranch: "main", approved: true, enabled: false, private: true, privateAllowed }],
    accounts: [{ login: "Acme", org: true, suspended: false, appUrl: "https://github.com/organizations/Acme/settings/installations/5", runners: false, runnersUrl: null }],
  });
  const fetch = async (path: string, init: { method: string; body?: string }) => {
    if (init.method === "POST") { posts.push({ path, body: JSON.parse(init.body!) }); return Response.json({}); }
    if (path === "/api/me") return Response.json({ ready: true, loggedIn: true, email: "a@b.test", csrf: "csrf", publicRepos: true, workerOnline: true, paused: false, runnersUrl: INSTALL, credits: null });
    return Response.json(path === "/api/repos" ? repos() : path === "/api/runs" ? { runs: [] } : { tokens: [] });
  };
  const window = { open: (url: string) => opened.push(url), scrollTo() {} };
  // The console schedules its next poll once the first page is drawn.
  const setTimeout = () => { shown.resolve(); return 0; };
  const names = { document, window, fetch, Node: El, location: { pathname: "/app/", search: "", hash: "", href: "https://openci.test/app/" }, history: { pushState() {}, replaceState() {} }, navigator: { language: "en", languages: ["en"] },
    localStorage: { getItem: () => null, setItem() {} }, addEventListener() {}, setInterval: () => 0, setTimeout, clearTimeout() {} };
  new Function(...Object.keys(names), source)(...Object.values(names));
  await shown.promise;
  return { body, byId, opened, posts, dialog: () => body.find((el) => el.tag === "dialog") };
}

test("installing the runner app opens GitHub only after the private repository warning is accepted", async () => {
  const page = await openConsole(false);
  for (const id of ["orgs-add-runners", "org-acme--add-runners"]) {
    page.opened.length = 0;
    expect(await page.byId(id)!.click()).toBe(false);
    expect(page.opened).toEqual([]);
    const dialog = page.dialog()!;
    expect(dialog.textContent).toContain(STR.privateWarnBody!);
    await dialog.find((el) => el.tag === "a")!.click();
    expect(page.opened).toEqual([INSTALL]);
    expect(page.dialog()).toBeNull();
  }
});

test("private runs are allowed only from the dialog that shows both risks, and cancelling saves nothing", async () => {
  const page = await openConsole(false);
  await page.byId("repo-70-private")!.click();
  expect(page.dialog()!.textContent).toContain(STR.privateWarnBody!);
  expect(page.byId("private-stop")).toBeNull();
  await page.dialog()!.find((el) => el.tag === "button" && el.textContent === STR.cancel)!.click();
  expect([page.dialog(), page.posts]).toEqual([null, []]);
  await page.byId("repo-70-private")!.click();
  await page.byId("private-allow")!.click();
  expect(page.posts).toEqual([{ path: "/api/private-runs", body: { repo: "Acme/secret", allow: true } }]);
  expect(page.dialog()).toBeNull();
});

test("an allowed repository can be stopped, and any repository can be decided by name", async () => {
  const page = await openConsole(true);
  await page.byId("repo-70-private")!.click();
  expect(page.byId("private-allow")).toBeNull();
  await page.byId("private-stop")!.click();
  await page.byId("private-runs")!.click();
  expect(page.dialog()!.textContent).toContain(STR.privateWarnBody!);
  page.byId("private-repo")!.value = " Acme/other ";
  await page.byId("private-allow")!.click();
  expect(page.posts.map((post) => post.body)).toEqual([{ repo: "Acme/secret", allow: false }, { repo: "Acme/other", allow: true }]);
});
