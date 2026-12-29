// Regression tests for dist/app.js (openci#117): a response that was already in
// flight when the browser signed out (or deleted the account) must never write
// the session state again — a pre-sign-out /api/me must not bring the dashboard
// back.
//
// The app is hand-written browser JavaScript, so the tests run the real file
// against a minimal DOM, a controllable fetch and the page's own entry points
// (visibilitychange, the Sign out / Delete account buttons, popstate).
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NEEDS_BIGGER, NO_NESTED_SANDBOX, outOfMemory } from "../runner/src/batch-job.ts";
import { closeReasonText, errorReason } from "../server/activity.ts";

const APP_SOURCE = ["i18n.js", "app.js"].map((name) => readFileSync(join(import.meta.dir, name), "utf8")).join("\n");
const PAGE = readFileSync(join(import.meta.dir, "app/index.html"), "utf8");
const TEXT = { textContent: PAGE.match(/<script type="application\/json" id="text">(.*?)<\/script>/)![1]! };

type Listener = (event: any) => unknown;
type Reply = Record<string, any>;

class El {
  readonly tag: string;
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  kids: (El | string)[] = [];
  parent: El | null = null;
  className = "";
  dataset: Record<string, string> = {};
  disabled = false;
  value = "";
  href = "";
  title = "";
  open = false;
  scrollHeight = 0;
  scrollTop = 0;
  clientHeight = 0;
  private text = "";

  constructor(tag: string) {
    this.tag = tag;
  }
  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  get textContent(): string {
    return this.text + this.kids.map((kid) => (typeof kid === "string" ? kid : kid.textContent)).join("");
  }
  set textContent(value: string) {
    this.text = String(value);
    this.kids = [];
  }
  append(...kids: unknown[]): this {
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      if (kid instanceof El) {
        kid.parent = this;
        this.kids.push(kid);
      } else {
        this.kids.push(String(kid));
      }
    }
    return this;
  }
  replaceChildren(...kids: unknown[]): this {
    const doc = (globalThis as any).document;
    if (doc?.activeElement && this.contains(doc.activeElement)) doc.activeElement = doc.body;
    this.text = "";
    this.kids = [];
    return this.append(...kids);
  }
  setAttribute(name: string, value: unknown): void {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) as string) : null;
  }
  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  emit(type: string, event: Record<string, unknown> = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      void listener({ currentTarget: this, target: this, button: 0, defaultPrevented: false, preventDefault() {}, ...event });
    }
  }
  closest(): El | null {
    return null;
  }
  querySelectorAll(sel: string): El[] {
    if (sel === ".dur[data-base]") return walk(this).filter((el) => el.className.split(/\s+/).includes("dur") && "base" in el.dataset);
    return [];
  }
  contains(node: El | null): boolean {
    return !!node && (node === this || walk(this).includes(node));
  }
  focus(options?: { preventScroll?: boolean }): void {
    const doc = (globalThis as any).document;
    if (!doc) return;
    doc.activeElement = this;
    // A browser scrolls a focused element into view unless told not to.
    if (!options?.preventScroll) doc.scrolledTo = this;
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
    this.emit("close");
  }
  remove(): void {
    if (this.parent) this.parent.kids = this.parent.kids.filter((kid) => kid !== this);
    this.parent = null;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type Handler = (call: { index: number; body: any }) => Reply | Promise<Reply>;
interface Call {
  method: string;
  path: string;
  body: any;
}

function makeServer(routes: Map<string, Handler>) {
  const counters = new Map<string, number>();
  const calls: Call[] = [];
  return {
    calls,
    async fetch(input: string, init?: { method?: string; body?: string }): Promise<unknown> {
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: input, body });
      const key = `${method} ${input}`;
      const handler = routes.get(key);
      if (!handler) throw new Error(`unexpected request: ${key}`);
      const index = (counters.get(key) ?? 0) + 1;
      counters.set(key, index);
      const data = await handler({ index, body });
      const status = typeof data.__status === "number" ? data.__status : 200;
      return { ok: status >= 200 && status < 300, status, json: async () => data };
    },
  };
}

const SIGNED_IN = { loggedIn: true, ready: true, email: "dev@example.test", csrf: "csrf-1", workerOnline: true, publicRepos: true };
const SIGNED_OUT = { loggedIn: false, ready: true, workerOnline: false, publicRepos: true };
const DASH = "Your beta workspace";
const GATE_CTA = "Continue with GitHub";
const UNAVAILABLE = "temporarily unavailable";

const saved = new Map<string, PropertyDescriptor | undefined>();

function setGlobal(name: string, value: unknown): void {
  if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: false });
}

function restoreGlobals(): void {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as any)[name];
  }
  saved.clear();
}

function walk(el: El | string, out: El[] = []): El[] {
  if (typeof el === "string") return out;
  out.push(el);
  for (const kid of el.kids) walk(kid, out);
  return out;
}

function boot(options: { me: Handler; pathname?: string; extra?: Array<[string, Handler]> }) {
  const slots = new Map<string, El>([
    ["#app", new El("main")],
    ["#who", new El("header")],
    ["#here", new El("span")],
    ["#lang", new El("a")],
    ["#flash", new El("div")],
  ]);
  const documentListeners = new Map<string, Listener[]>();
  const windowListeners = new Map<string, Listener[]>();
  const bodyEl = new El("body");
  const documentStub: any = {
    documentElement: { lang: "en", dataset: { home: "/" } },
    title: "",
    hidden: false,
    body: bodyEl,
    activeElement: bodyEl,
    querySelector: (selector: string) => slots.get(selector) ?? null,
    querySelectorAll: () => [],
    getElementById: (id: string) => id === "text" ? TEXT : walk(slots.get("#app") as El).find((el) => el.getAttribute("id") === id) ?? null,
    createElement: (tag: string) => new El(tag),
    createElementNS: (_namespace: string, tag: string) => new El(tag),
    addEventListener: (type: string, listener: Listener) => {
      const list = documentListeners.get(type) ?? [];
      list.push(listener);
      documentListeners.set(type, list);
    },
  };
  const location = { pathname: options.pathname ?? "/app/" };
  const routes = new Map<string, Handler>([
    ["GET /api/me", options.me],
    ["GET /api/tokens", () => ({ tokens: [] })],
    ["GET /api/runs", () => ({ runs: [] })],
    ["GET /api/repos", () => ({ repos: [] })],
    ["POST /api/logout", () => ({})],
    ["POST /api/delete-account", () => ({})],
  ]);
  for (const [key, handler] of options.extra ?? []) routes.set(key, handler);
  const server = makeServer(routes);

  setGlobal("document", documentStub);
  setGlobal("Node", El);
  setGlobal("location", location);
  setGlobal("history", { pushState: (_state: unknown, _title: string, url: string) => void (location.pathname = url) });
  setGlobal("window", { scrollTo() {} });
  setGlobal("fetch", server.fetch);
  setGlobal("addEventListener", (type: string, listener: Listener) => {
    const list = windowListeners.get(type) ?? [];
    list.push(listener);
    windowListeners.set(type, list);
  });
  setGlobal("setInterval", () => 0);
  let timerId = 0, clock = 0;
  const timerQueue = new Map<number, { fn: () => unknown; at: number; ms: number }>();
  setGlobal("setTimeout", (fn: () => unknown, ms?: number) => {
    const id = ++timerId, delay = Number(ms) || 0;
    timerQueue.set(id, { fn, at: clock + delay, ms: delay });
    return id;
  });
  setGlobal("clearTimeout", (id: number) => { timerQueue.delete(id); });

  new Function(APP_SOURCE)();

  const view = slots.get("#app") as El;
  const who = slots.get("#who") as El;
  const env = {
    document: documentStub,
    server,
    location,
    view,
    who,
    body: documentStub.body as El,
    async flush(times = 40): Promise<void> {
      for (let i = 0; i < times; i += 1) await Promise.resolve();
    },
    appText: () => view.textContent,
    whoText: () => who.textContent,
    find(text: string, tag?: string): El | null {
      for (const el of walk(view)) if (el.tag === tag && el.textContent.trim() === text) return el;
      return null;
    },
    findIn(root: El, text: string, tag?: string): El | null {
      for (const el of walk(root)) if (el.tag === tag && el.textContent.trim() === text) return el;
      return null;
    },
    byId(id: string): El | null {
      for (const root of [view, documentStub.body as El]) {
        for (const el of walk(root)) if (el.getAttribute("id") === id) return el;
      }
      return null;
    },
    click(el: El | null): void {
      if (!el) throw new Error("click target not found");
      el.emit("click");
    },
    signOut(): void {
      const button = env.findIn(who, "Sign out", "button");
      if (!button) throw new Error("Sign out button not rendered");
      button.emit("click");
    },
    fire(type: "visibilitychange" | "popstate" | "pageshow"): void {
      const list = type === "visibilitychange" ? documentListeners.get(type) : windowListeners.get(type);
      const event = type === "pageshow" ? { persisted: true } : {};
      for (const listener of list ?? []) void listener(event);
    },
    async advance(ms: number): Promise<void> {
      clock += ms;
      for (;;) {
        let nextId: number | null = null, nextAt = Infinity;
        for (const [id, timer] of timerQueue) if (timer.at <= clock && timer.at < nextAt) { nextAt = timer.at; nextId = id; }
        if (nextId == null) break;
        const timer = timerQueue.get(nextId)!;
        timerQueue.delete(nextId);
        timer.fn();
      }
      await env.flush();
    },
  };
  return env;
}

function called(server: { calls: Call[] }, method: string, path: string): boolean {
  return server.calls.some((call) => call.method === method && call.path === path);
}

afterEach(restoreGlobals);

describe("signed-out session stays signed out", () => {
  test("a /api/me response that was in flight before sign-out does not bring the dashboard back", async () => {
    const stale = deferred<Reply>();
    const env = boot({
      me: ({ index }) => {
        if (index === 1) return SIGNED_IN; // first paint
        if (index === 2) return SIGNED_IN; // dashboard refresh while signed in
        if (index === 3) return stale.promise; // refresh in flight when signing out
        return SIGNED_OUT; // the /api/me the sign-out itself makes
      },
    });
    await env.flush();
    expect(env.appText()).toContain(DASH);

    env.fire("visibilitychange"); // tab becomes visible: dashboard refresh starts
    await env.flush();

    env.signOut();
    await env.flush();
    expect(env.appText()).toContain(GATE_CTA);
    expect(env.whoText()).not.toContain("Sign out");

    stale.resolve(SIGNED_IN); // the pre-sign-out response finally arrives
    await env.flush();

    env.fire("popstate");
    // Render must not have entered the signed-in dashboard at any point.
    expect(env.appText()).not.toContain(DASH);
    expect(env.whoText()).not.toContain("Sign out");
    await env.flush();
    expect(env.appText()).not.toContain(DASH);
    expect(env.appText()).toContain(GATE_CTA);
  });

  test("a pre-sign-out /api/me that fails after sign-out does not make the gate look unavailable", async () => {
    const stale = deferred<Reply>();
    const env = boot({
      me: ({ index }) => {
        if (index === 1) return SIGNED_IN;
        if (index === 2) return SIGNED_IN;
        if (index === 3) return stale.promise;
        return SIGNED_OUT;
      },
    });
    await env.flush();
    expect(env.appText()).toContain(DASH);

    env.fire("visibilitychange");
    await env.flush();
    env.signOut();
    await env.flush();

    stale.reject(new Error("network down"));
    await env.flush();
    env.fire("popstate");
    await env.flush();

    expect(env.appText()).toContain(GATE_CTA);
    expect(env.appText()).not.toContain(UNAVAILABLE);
  });
});

const RUN = { id: "run-1", repo: "acme/demo", repoId: "r1", sha: "abcdef1234567", status: "passed", createdAt: 1_700_000_000_000, startedAt: 1_700_000_001_000, finishedAt: 1_700_000_002_000 };
const REPO = { id: "r1", fullName: "acme/demo", defaultBranch: "main", approved: true, enabled: true };
const DASH_DATA: Array<[string, Handler]> = [
  ["GET /api/runs", () => ({ runs: [RUN] })],
  ["GET /api/repos", () => ({ repos: [REPO] })],
];

describe("an older /api/me response does not overwrite a newer same-session snapshot (openci#360)", () => {
  test("an older /api/me response resolving after a newer one leaves the newer paused snapshot", async () => {
    const oldMe = deferred<Reply>();
    const freshPending = deferred<Reply>();
    const env = boot({
      me: ({ index }) => {
        if (index <= 2) return SIGNED_IN;
        if (index === 3) return oldMe.promise;
        if (index === 4) return { ...SIGNED_IN, paused: true };
        return freshPending.promise;
      },
      extra: DASH_DATA,
    });
    await env.flush();
    expect(env.appText()).toContain(DASH);

    env.fire("visibilitychange"); // starts old /api/me call #3
    await env.flush();

    env.fire("popstate"); // new dashboard render resolves newer /api/me call #4
    await env.flush();
    expect(env.appText()).toContain("paused by the operator");

    oldMe.resolve({ ...SIGNED_IN, paused: false }); // older response arrives late
    await env.flush();

    env.fire("popstate"); // renders before the still-pending newer /api/me resolves
    await env.flush();
    expect(env.appText()).toContain("paused by the operator");
  });

  test("an older /api/me error resolving after a newer snapshot does not add an error to it", async () => {
    const oldMe = deferred<Reply>();
    const freshPending = deferred<Reply>();
    const env = boot({
      me: ({ index }) => {
        if (index <= 2) return SIGNED_IN;
        if (index === 3) return oldMe.promise;
        if (index === 4) return { ...SIGNED_IN, paused: true };
        return freshPending.promise;
      },
      extra: DASH_DATA,
    });
    await env.flush();
    expect(env.appText()).toContain(DASH);

    env.fire("visibilitychange");
    await env.flush();

    env.fire("popstate");
    await env.flush();
    expect(env.appText()).toContain("paused by the operator");

    oldMe.reject(new Error("network down")); // older failure arrives late
    await env.flush();

    env.fire("popstate");
    await env.flush();
    expect(env.appText()).toContain("paused by the operator");
    expect(env.appText()).not.toContain("Could not reach OpenCI");
  });
});

describe("transient /api/me failures keep the signed-in session (openci#112)", () => {
  test("a network failure on a /api/me refresh keeps the dashboard and its data", async () => {
    const env = boot({
      me: ({ index }) => {
        if (index === 3) throw new Error("network down");
        return SIGNED_IN;
      },
      extra: DASH_DATA,
    });
    await env.flush();
    expect(env.appText()).toContain(DASH);
    expect(env.appText()).toContain("acme/demo");

    env.fire("visibilitychange");
    await env.flush();

    expect(env.appText()).toContain(DASH);
    expect(env.appText()).toContain("acme/demo");
    expect(env.appText()).toContain("Could not reach OpenCI");
    expect(env.appText()).not.toContain(GATE_CTA);
    expect(env.whoText()).toContain("dev@example.test");
    expect(env.findIn(env.who, "Sign out", "button")).not.toBeNull();
  });

  test("a 500 response from a /api/me refresh keeps the dashboard and surfaces the error", async () => {
    const env = boot({
      me: ({ index }) => (index === 3 ? { __status: 500, error: "upstream unavailable" } : SIGNED_IN),
      extra: DASH_DATA,
    });
    await env.flush();
    expect(env.appText()).toContain("acme/demo");

    env.fire("visibilitychange");
    await env.flush();

    expect(env.appText()).toContain(DASH);
    expect(env.appText()).toContain("acme/demo");
    expect(env.appText()).toContain("upstream unavailable");
    expect(env.appText()).not.toContain(GATE_CTA);
    expect(env.findIn(env.who, "Sign out", "button")).not.toBeNull();
  });

  test("a transient /api/me failure keeps already-loaded runs and repos when their polls also fail", async () => {
    const env = boot({
      me: ({ index }) => (index === 3 ? { __status: 500, error: "upstream unavailable" } : SIGNED_IN),
      extra: [
        ["GET /api/runs", ({ index }) => (index === 2 ? { __status: 500, error: "runs unavailable" } : { runs: [RUN] })],
        ["GET /api/repos", ({ index }) => (index === 2 ? { __status: 500, error: "repos unavailable" } : { repos: [REPO] })],
      ],
    });
    await env.flush();
    expect(env.appText()).toContain("acme/demo");

    env.fire("visibilitychange");
    await env.flush();

    expect(env.appText()).toContain(DASH);
    expect(env.appText()).toContain("acme/demo");
    expect(env.appText()).toContain("runs unavailable");
    expect(env.appText()).toContain("repos unavailable");
    expect(env.appText()).not.toContain(GATE_CTA);
    expect(env.findIn(env.who, "Sign out", "button")).not.toBeNull();
  });

  test("a later successful /api/me refresh clears the transient error and keeps the data", async () => {
    const env = boot({
      me: ({ index }) => (index === 3 ? { __status: 500, error: "upstream unavailable" } : SIGNED_IN),
      extra: DASH_DATA,
    });
    await env.flush();

    env.fire("visibilitychange");
    await env.flush();
    expect(env.appText()).toContain("upstream unavailable");

    env.fire("visibilitychange");
    await env.flush();
    expect(env.appText()).toContain(DASH);
    expect(env.appText()).toContain("acme/demo");
    expect(env.appText()).not.toContain("upstream unavailable");
    expect(env.appText()).not.toContain(GATE_CTA);
  });

  test("an explicit loggedIn:false response still signs out", async () => {
    const env = boot({
      me: ({ index }) => (index === 3 ? SIGNED_OUT : SIGNED_IN),
      extra: DASH_DATA,
    });
    await env.flush();
    expect(env.appText()).toContain(DASH);

    env.fire("visibilitychange");
    await env.flush();

    expect(env.appText()).toContain(GATE_CTA);
    expect(env.appText()).not.toContain(DASH);
    expect(env.findIn(env.who, "Sign out", "button")).toBeNull();
  });

  test("a 401 response from /api/me signs out", async () => {
    const env = boot({
      me: ({ index }) => (index === 3 ? { __status: 401, error: "session expired" } : SIGNED_IN),
      extra: DASH_DATA,
    });
    await env.flush();
    expect(env.appText()).toContain(DASH);

    env.fire("visibilitychange");
    await env.flush();

    expect(env.appText()).toContain(GATE_CTA);
    expect(env.appText()).not.toContain(DASH);
    expect(env.findIn(env.who, "Sign out", "button")).toBeNull();
  });
});

describe("a failed first /api/me after a page reload is not a sign-out", () => {
  test("the page retries by itself and opens the dashboard without showing the gate", async () => {
    const env = boot({ me: ({ index }) => (index <= 2 ? { __status: 502, error: "Bad gateway" } : SIGNED_IN) });
    await env.flush();
    expect(env.appText()).not.toContain(GATE_CTA);
    expect(env.appText()).toContain("Bad gateway");
    await env.advance(5000);
    expect(env.appText()).not.toContain(GATE_CTA);
    await env.advance(5000);
    expect(env.appText()).toContain(DASH);
  });

  test("Try again reloads right away", async () => {
    const env = boot({
      me: ({ index }) => {
        if (index === 1) throw new Error("network down");
        return SIGNED_IN;
      },
    });
    await env.flush();
    env.click(env.find("Try again", "button"));
    await env.flush();
    expect(env.appText()).toContain(DASH);
  });

  test("a 401 on the first load shows a working sign-in button", async () => {
    const env = boot({ me: () => ({ __status: 401, error: "Sign in required" }) });
    await env.flush();
    expect(env.appText()).toContain(GATE_CTA);
    expect(env.appText()).not.toContain(UNAVAILABLE);
  });
});

describe("initial /api/me failures retry on tab return (openci#302)", () => {
  test("a failed first /api/me is retried on visibilitychange and opens the gate", async () => {
    let meCalls = 0;
    const env = boot({
      me: () => {
        meCalls += 1;
        if (meCalls === 1) throw new Error("network down");
        return SIGNED_OUT;
      },
    });
    await env.flush();
    expect(env.appText()).not.toContain(GATE_CTA);
    expect(env.appText()).toContain("Try again");

    env.fire("visibilitychange");
    await env.flush();

    expect(meCalls).toBe(2);
    expect(env.appText()).not.toContain(UNAVAILABLE);
    const cta = env.find(GATE_CTA, "a");
    expect(cta?.getAttribute("aria-disabled")).toBeNull();
    expect(cta?.getAttribute("href")).toContain("/auth/github");
  });

  test("a failed first /api/me is retried on pageshow from the back-forward cache", async () => {
    let meCalls = 0;
    const env = boot({
      me: () => {
        meCalls += 1;
        if (meCalls === 1) throw new Error("network down");
        return SIGNED_OUT;
      },
    });
    await env.flush();
    expect(env.appText()).not.toContain(GATE_CTA);
    expect(env.appText()).toContain("Try again");

    env.fire("pageshow");
    await env.flush();

    expect(meCalls).toBe(2);
    expect(env.appText()).not.toContain(UNAVAILABLE);
    expect(env.find(GATE_CTA, "a")?.getAttribute("aria-disabled")).toBeNull();
  });

  test("a failing retry keeps the retry view and the next tab return retries again", async () => {
    let meCalls = 0;
    const env = boot({
      me: () => {
        meCalls += 1;
        if (meCalls < 3) throw new Error("network down");
        return SIGNED_OUT;
      },
    });
    await env.flush();
    env.fire("visibilitychange");
    await env.flush();
    expect(meCalls).toBe(2);
    expect(env.appText()).not.toContain(GATE_CTA);
    expect(env.appText()).toContain("Try again");

    env.fire("visibilitychange");
    await env.flush();
    expect(meCalls).toBe(3);
    expect(env.appText()).not.toContain(UNAVAILABLE);
    expect(env.find(GATE_CTA, "a")?.getAttribute("aria-disabled")).toBeNull();
  });
});

describe("unchanged login, sign-out and account delete", () => {
  test("a normal signed-in load shows the dashboard", async () => {
    const env = boot({ me: () => SIGNED_IN });
    await env.flush();
    expect(env.appText()).toContain(DASH);
    expect(env.whoText()).toContain("dev@example.test");
    expect(env.findIn(env.who, "Sign out", "button")).not.toBeNull();
  });

  test("signing out shows the gate and revokes the session", async () => {
    const env = boot({
      me: ({ index }) => (index <= 2 ? SIGNED_IN : SIGNED_OUT),
    });
    await env.flush();
    env.signOut();
    await env.flush();
    expect(called(env.server, "POST", "/api/logout")).toBe(true);
    expect(env.appText()).toContain(GATE_CTA);
    expect(env.appText()).not.toContain(DASH);
    expect(env.findIn(env.who, "Sign out", "button")).toBeNull();
  });

  test("deleting the account shows the gate", async () => {
    const env = boot({
      me: ({ index }) => (index <= 2 ? SIGNED_IN : SIGNED_OUT),
    });
    await env.flush();
    env.click(env.find("Delete account", "button"));
    const dialog = env.body.kids.find((kid): kid is El => kid instanceof El && kid.tag === "dialog");
    expect(dialog).toBeDefined();
    expect(dialog!.open).toBe(true);
    const input = dialog!.kids.find((kid): kid is El => kid instanceof El && kid.tag === "input");
    expect(input).toBeDefined();
    input!.value = "delete";
    input!.emit("input");
    const confirmButton = env.findIn(dialog as El, "Delete permanently", "button");
    expect(confirmButton).not.toBeNull();
    expect(confirmButton!.disabled).toBe(false);
    env.click(confirmButton);
    await env.flush();
    expect(called(env.server, "POST", "/api/delete-account")).toBe(true);
    expect(env.appText()).toContain(GATE_CTA);
    expect(env.appText()).not.toContain(DASH);
  });
});

describe("a stale dashboard poll cannot overwrite a newer generation (openci#114)", () => {
  const REPO = { id: 11, fullName: "acme/gopher", defaultBranch: "main", approved: true, enabled: false };
  const NEWER_REPO = { ...REPO, fullName: "acme/newer" };

  test("an older /api/repos response does not overwrite the newer list", async () => {
    const staleRepos = deferred<Reply>();
    let newer = false;
    let reposGets = 0;
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/repos", ({ index }) => {
          reposGets = index;
          if (index === 1) return { repos: [REPO] };
          if (index === 2) return staleRepos.promise; // poll in flight while the dashboard is drawn again
          return { repos: [newer ? NEWER_REPO : REPO] };
        },],
      ],
    });
    await env.flush();
    expect(env.appText()).toContain("gopher");

    env.fire("visibilitychange"); // refresh starts an /api/repos request that stays in flight
    await env.flush();
    expect(reposGets).toBe(2);

    newer = true;
    env.fire("popstate"); // the next generation reads the newer list
    await env.flush();
    expect(env.appText()).toContain("newer");

    staleRepos.resolve({ repos: [REPO] }); // the older poll finally answers with the older snapshot
    await env.flush();
    await env.advance(15000); // the next scheduled poll paints from state

    expect(env.appText()).toContain("newer");
    expect(env.appText()).not.toContain("gopher");
  });

  test("an older /api/repos error does not show on the newer dashboard", async () => {
    const staleRepos = deferred<Reply>();
    let newer = false;
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/repos", ({ index }) => {
          if (index === 1) return { repos: [REPO] };
          if (index === 2) return staleRepos.promise;
          return { repos: [newer ? NEWER_REPO : REPO] };
        },],
      ],
    });
    await env.flush();

    env.fire("visibilitychange");
    await env.flush();
    newer = true;
    env.fire("popstate"); // the next generation reads the newer list
    await env.flush();
    expect(env.appText()).toContain("newer");

    staleRepos.reject(new Error("network down"));
    await env.flush();
    await env.advance(15000);

    expect(env.appText()).toContain("newer");
    expect(env.appText()).not.toContain("Could not reach OpenCI");
  });

  test("an older /api/runs response does not overwrite newer runs state", async () => {
    const staleRuns = deferred<Reply>();
    const newRuns = deferred<Reply>();
    const runA = { id: "run-aaa", repo: "acme/first", repoId: 11, sha: "a".repeat(40), status: "passed", createdAt: 1_700_000_000_000 };
    const runB = { id: "run-bbb", repo: "acme/second", repoId: 11, sha: "b".repeat(40), status: "passed", createdAt: 1_700_000_100_000 };
    let serverRuns = [runA];
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/repos", () => ({ repos: [REPO] })],
        ["GET /api/runs", ({ index }) => {
          if (index === 1) return { runs: [runA] };
          if (index === 2) return staleRuns.promise; // older generation poll
          if (index === 3) return { runs: serverRuns }; // the next generation
          return newRuns.promise; // the one after it stays in flight
        },],
      ],
    });
    await env.flush();
    expect(env.appText()).toContain("acme/first");
    expect(env.appText()).not.toContain("acme/second");

    env.fire("visibilitychange"); // older /api/runs poll starts and stays in flight
    await env.flush();
    serverRuns = [runA, runB];
    env.fire("popstate"); // renders the next generation
    await env.flush();
    expect(env.appText()).toContain("acme/second");

    staleRuns.resolve({ runs: [runA] }); // the older poll answers with the older snapshot
    await env.flush();

    env.fire("popstate"); // the new dashboard paints state before its poll lands
    await env.flush();
    expect(env.appText()).toContain("acme/first");
    expect(env.appText()).toContain("acme/second");

    newRuns.resolve({ runs: serverRuns });
    await env.flush();
  });

  test("a stale run-view side /api/repos response does not overwrite the newer list", async () => {
    const staleRepos = deferred<Reply>();
    let newer = false;
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-1",
      extra: [
        ["GET /api/repos", ({ index }) => {
          if (index === 1) return staleRepos.promise; // run-view side request from the first generation
          return { repos: [newer ? NEWER_REPO : REPO] };
        },],
      ],
    });
    await env.flush();

    (globalThis as any).location.pathname = "/app/";
    env.fire("popstate"); // the dashboard opens in a newer generation while the run-view request is pending
    await env.flush();
    expect(env.appText()).toContain("gopher");

    newer = true;
    env.fire("popstate"); // the next generation reads the newer list
    await env.flush();
    expect(env.appText()).toContain("newer");

    staleRepos.resolve({ repos: [REPO] });
    await env.flush();
    await env.advance(15000);

    expect(env.appText()).toContain("newer");
    expect(env.appText()).not.toContain("gopher");
  });

  test("a stale run-view side /api/runs response does not overwrite newer runs state", async () => {
    const staleRuns = deferred<Reply>();
    const newRuns = deferred<Reply>();
    const runA = { id: "run-aaa", repo: "acme/first", repoId: 11, sha: "a".repeat(40), status: "passed", createdAt: 1_700_000_000_000 };
    const runB = { id: "run-bbb", repo: "acme/second", repoId: 11, sha: "b".repeat(40), status: "passed", createdAt: 1_700_000_100_000 };
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-1",
      extra: [
        ["GET /api/repos", () => ({ repos: [REPO] })],
        ["GET /api/runs", ({ index }) => {
          if (index === 1) return staleRuns.promise; // run-view side request from the first generation
          if (index === 2) return { runs: [runA, runB] };
          return newRuns.promise; // the dashboard poll after the stale response stays in flight
        },],
      ],
    });
    await env.flush();

    (globalThis as any).location.pathname = "/app/";
    env.fire("popstate");
    await env.flush();
    expect(env.appText()).toContain("acme/second");

    staleRuns.resolve({ runs: [runA] });
    await env.flush();

    env.fire("popstate"); // the next dashboard render paints state before its poll lands
    await env.flush();
    expect(env.appText()).toContain("acme/first");
    expect(env.appText()).toContain("acme/second");

    newRuns.resolve({ runs: [runA, runB] });
    await env.flush();
  });
});

function runSnapshot(status: string, log: string): Reply {
  return {
    id: "run-1",
    repo: "octo/demo",
    repoId: 1,
    sha: "0123456789abcdef0123456789abcdef01234567",
    status,
    log,
    createdAt: 1_700_000_000_000,
    startedAt: status === "passed" ? 1_700_000_001_000 : null,
    finishedAt: status === "passed" ? 1_700_000_002_000 : null,
  };
}

describe("overlapping run view loads", () => {
  test("a late older run response cannot regress a newer passed snapshot", async () => {
    const first = deferred<Reply>(), second = deferred<Reply>();
    let requests = 0;
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-1",
      extra: [["GET /api/runs/run-1", () => (++requests === 1 ? first.promise : second.promise)]],
    });
    await env.flush();
    expect(requests).toBe(1);

    env.fire("visibilitychange"); // starts a newer refresh while the first load is still in flight
    await env.flush();
    expect(requests).toBe(2);

    second.resolve({ run: runSnapshot("passed", "new log line") });
    await env.flush();
    expect(env.find("Passed", "span")).not.toBeNull();
    expect(env.find("new log line", "pre")).not.toBeNull();

    first.resolve({ run: runSnapshot("running", "old run log") });
    await env.flush();
    expect(env.find("Passed", "span")).not.toBeNull();
    expect(env.find("Running", "span")).toBeNull();
    expect(env.find("new log line", "pre")).not.toBeNull();
    expect(env.appText()).not.toContain("old run log");
  });

  test("a late older run failure does not replace the newer snapshot", async () => {
    const first = deferred<Reply>(), second = deferred<Reply>();
    let requests = 0;
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-1",
      extra: [["GET /api/runs/run-1", () => (++requests === 1 ? first.promise : second.promise)]],
    });
    await env.flush();
    env.fire("visibilitychange");
    await env.flush();
    expect(requests).toBe(2);

    second.resolve({ run: runSnapshot("passed", "new log line") });
    await env.flush();
    first.reject(new Error("network down"));
    await env.flush();
    expect(env.find("Passed", "span")).not.toBeNull();
    expect(env.find("new log line", "pre")).not.toBeNull();
    expect(env.appText()).not.toContain("Could not reach OpenCI");
  });

  test("the 3 s poll continues and a newer snapshot wins over the previous one", async () => {
    let requests = 0;
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-1",
      extra: [["GET /api/runs/run-1", () => {
        requests += 1;
        return { run: requests === 1 ? runSnapshot("running", "first line") : runSnapshot("passed", "finished line") };
      }]],
    });
    await env.flush();
    expect(requests).toBe(1);
    expect(env.find("Running", "span")).not.toBeNull();
    expect(env.find("first line", "pre")).not.toBeNull();

    await env.advance(2999);
    expect(requests).toBe(1);
    await env.advance(1);
    expect(requests).toBe(2);
    expect(env.find("Passed", "span")).not.toBeNull();
    expect(env.find("finished line", "pre")).not.toBeNull();
    await env.advance(30_000);
    expect(requests).toBe(2);
  });

  test("a failed run load keeps the 8 s retry interval and recovers", async () => {
    let requests = 0;
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-1",
      extra: [["GET /api/runs/run-1", () => {
        requests += 1;
        if (requests === 1) throw new Error("network down");
        return { run: runSnapshot("passed", "recovered log") };
      }]],
    });
    await env.flush();
    expect(requests).toBe(1);
    expect(env.appText()).toContain("Could not reach OpenCI");

    await env.advance(7999);
    expect(requests).toBe(1);
    await env.advance(1);
    expect(requests).toBe(2);
    expect(env.find("Passed", "span")).not.toBeNull();
    expect(env.find("recovered log", "pre")).not.toBeNull();
  });
});

describe("run detail of a runner problem", () => {
  test("a runner that cannot start the job's sandbox shows an OpenCI error without runs-on advice", async () => {
    const reason = "no supported test layout: this runner cannot start a sandbox inside the job (nested user namespaces are blocked on the host)";
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-1",
      extra: [["GET /api/runs/run-1", () => ({ run: { ...runSnapshot("error", "log"), reason } })]],
    });
    await env.flush();
    expect(env.find("OpenCI error", "span")?.className).toBe("st error big");
    expect(env.find("Unsupported", "span")).toBeNull();
    expect(env.find("OpenCI runner problem, not a test failure. No credits charged.", "span")).not.toBeNull();
  });
});

describe("run detail queue position refresh (#361)", () => {
  const queuedA = { id: "run-a", repo: "octo/demo", repoId: 1, sha: "a".repeat(40), status: "queued", createdAt: 1_700_000_000_000, startedAt: null, finishedAt: null };
  const queuedB = { id: "run-b", repo: "octo/demo", repoId: 1, sha: "b".repeat(40), status: "queued", createdAt: 1_700_000_100_000, startedAt: null, finishedAt: null };

  test("a queued run detail re-reads /api/runs on each poll and repaints the position", async () => {
    let runs = [queuedA, queuedB];
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-b",
      extra: [
        ["GET /api/runs", () => ({ runs })],
        ["GET /api/runs/run-b", () => ({ run: { ...queuedB, log: "waiting in queue" } })],
      ],
    });
    await env.flush();
    expect(env.appText()).toContain("#2 in your queue");
    const runsCalls = () => env.server.calls.filter((call) => call.method === "GET" && call.path === "/api/runs").length;
    const detailCalls = () => env.server.calls.filter((call) => call.method === "GET" && call.path === "/api/runs/run-b").length;
    expect(runsCalls()).toBe(1);

    runs = [{ ...queuedA, status: "running" }, queuedB];
    await env.advance(3000);

    expect(env.appText()).toContain("#1 in your queue");
    expect(env.appText()).not.toContain("#2 in your queue");
    expect(runsCalls()).toBe(2);
    expect(detailCalls()).toBeGreaterThan(1);
  });

  test("a failed initial /api/runs load is retried on the queued run poll with no error box", async () => {
    let failRuns = true;
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-b",
      extra: [
        ["GET /api/runs", () => {
          if (failRuns) throw new Error("network down");
          return { runs: [queuedA, queuedB] };
        },],
        ["GET /api/runs/run-b", () => ({ run: { ...queuedB, log: "waiting in queue" } })],
      ],
    });
    await env.flush();
    expect(env.appText()).not.toContain("#2 in your queue");
    expect(env.appText()).not.toContain("Could not reach OpenCI");

    failRuns = false;
    await env.advance(3000);

    expect(env.appText()).toContain("#2 in your queue");
    expect(env.appText()).not.toContain("Could not reach OpenCI");
    expect(env.server.calls.filter((call) => call.method === "GET" && call.path === "/api/runs").length).toBe(3);
  });

  test("a stalled /api/runs refresh does not stop the 3 s detail poll or its log repaint", async () => {
    const stalled = deferred<Reply>();
    let detailCalls = 0;
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-b",
      extra: [
        ["GET /api/runs", ({ index }) => (index === 1 ? { runs: [queuedA, queuedB] } : stalled.promise)],
        ["GET /api/runs/run-b", () => ({ run: { ...queuedB, log: `line ${(detailCalls += 1)}` } })],
      ],
    });
    await env.flush();
    expect(env.appText()).toContain("#2 in your queue");
    expect(env.find("line 1", "pre")).not.toBeNull();

    await env.advance(3000);
    expect(detailCalls).toBe(2);
    expect(env.find("line 2", "pre")).not.toBeNull();
    expect(env.appText()).toContain("#2 in your queue");

    await env.advance(3000);
    expect(detailCalls).toBe(3);
    expect(env.find("line 3", "pre")).not.toBeNull();
  });

  test("a late /api/runs refresh from a previous run-view generation cannot overwrite newer runs state", async () => {
    const staleRuns = deferred<Reply>();
    const pendingRuns = deferred<Reply>();
    const freshRuns = [{ ...queuedA, status: "running" }, queuedB];
    let runsGets = 0;
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-b",
      extra: [
        ["GET /api/runs", () => {
          runsGets += 1;
          if (runsGets === 1) return { runs: [queuedA, queuedB] }; // side load; the first tick reuses it
          if (runsGets === 2) return staleRuns.promise; // refresh from the first run-view generation
          if (runsGets === 3) return { runs: freshRuns }; // dashboard load
          return pendingRuns.promise; // second dashboard render stays in flight
        },],
        ["GET /api/runs/run-b", () => ({ run: { ...queuedB, log: "waiting in queue" } })],
      ],
    });
    await env.flush();
    expect(env.appText()).toContain("#2 in your queue");
    expect(runsGets).toBe(1);

    env.fire("visibilitychange"); // starts a newer run-view load whose /api/runs refresh stays in flight
    await env.flush();
    expect(runsGets).toBe(2);

    env.location.pathname = "/app/";
    env.fire("popstate");
    await env.flush();
    expect(env.appText()).toContain("#1 in your queue");
    expect(env.appText()).not.toContain("#2 in your queue");

    staleRuns.resolve({ runs: [queuedA, queuedB] }); // older generation answers with the old queue
    await env.flush();

    env.fire("popstate"); // re-render the dashboard from state before its new poll lands
    await env.flush();
    expect(env.appText()).toContain("#1 in your queue");
    expect(env.appText()).not.toContain("#2 in your queue");
    expect(env.appText()).not.toContain("Could not reach OpenCI");

    pendingRuns.resolve({ runs: freshRuns });
    await env.flush();
  });
});

describe("token secret survives unrelated dashboard re-render (#170)", () => {
  test("the token secret stays visible across an unrelated re-render and clears on navigation", async () => {
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["POST /api/tokens", () => ({ id: "tok-1", name: "release token", hint: "abcd", createdAt: 1_700_000_000_000, lastUsedAt: null, token: "oci_TEST_SECRET_1234567890" })],
        ["GET /api/repos", () => ({ repos: [{ id: 1, fullName: "octo/demo", defaultBranch: "main", approved: true, enabled: false }] })],
      ],
    });
    await env.flush();
    const name = env.byId("tok-name");
    expect(name).not.toBeNull();
    name!.value = "release token";
    env.click(env.find("Create token", "button"));
    await env.flush();
    expect(env.byId("tok-new")?.textContent).toBe("oci_TEST_SECRET_1234567890");

    env.fire("popstate"); // an unrelated render of the dashboard
    await env.flush();
    expect(env.byId("tok-new")?.textContent).toBe("oci_TEST_SECRET_1234567890");
    expect(env.appText()).toContain("release token");
    expect(env.appText()).toContain("oci_…abcd");

    env.location.pathname = "/app/nope";
    env.fire("popstate");
    await env.flush();
    expect(env.appText()).not.toContain("oci_TEST_SECRET_1234567890");

    env.location.pathname = "/app/";
    env.fire("popstate");
    await env.flush();
    expect(env.appText()).not.toContain("oci_TEST_SECRET_1234567890");
    expect(env.byId("tok-new")).toBeNull();
    expect(env.appText()).toContain("release token");
    expect(env.appText()).toContain("oci_…abcd");
  });
});

describe("revoking a token clears its one-time secret alert (#362)", () => {
  const TOKEN_A = { id: "tok-a", name: "alpha token", hint: "aaaa", createdAt: 1_700_000_000_000, lastUsedAt: null };
  const TOKEN_B = { id: "tok-b", name: "beta token", hint: "bbbb", createdAt: 1_700_000_000_000, lastUsedAt: null };

  test("revoking the freshly created token removes its secret alert", async () => {
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["POST /api/tokens", () => ({ ...TOKEN_B, token: "oci_TEST_SECRET_B" })],
        ["DELETE /api/tokens/tok-b", () => ({})],
      ],
    });
    await env.flush();
    env.byId("tok-name")!.value = "beta token";
    env.click(env.find("Create token", "button"));
    await env.flush();
    expect(env.byId("tok-new")?.textContent).toBe("oci_TEST_SECRET_B");

    setGlobal("confirm", () => true);
    const revoke = walk(env.view).find((el) => el.tag === "button" && el.textContent.trim() === "Revoke")!;
    env.click(revoke);
    await env.flush();
    expect(env.appText()).not.toContain("oci_TEST_SECRET_B");
    expect(env.byId("tok-new")).toBeNull();
    expect(env.appText()).toContain("No tokens yet");
  });

  test("revoking another token keeps the freshly created token's secret alert", async () => {
    let list = [TOKEN_A];
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/tokens", () => ({ tokens: list })],
        ["POST /api/tokens", () => { list = [...list, TOKEN_B]; return { ...TOKEN_B, token: "oci_TEST_SECRET_B" }; }],
        ["DELETE /api/tokens/tok-a", () => { list = list.filter((t) => t.id !== TOKEN_A.id); return {}; }],
      ],
    });
    await env.flush();
    env.byId("tok-name")!.value = "beta token";
    env.click(env.find("Create token", "button"));
    await env.flush();
    expect(env.byId("tok-new")?.textContent).toBe("oci_TEST_SECRET_B");

    setGlobal("confirm", () => true);
    const row = walk(env.view).find((el) => el.tag === "li" && el.textContent.includes("alpha token"))!;
    const revoke = walk(row).find((el) => el.tag === "button" && el.textContent.trim() === "Revoke")!;
    env.click(revoke);
    await env.flush();
    expect(env.appText()).not.toContain("alpha token");
    expect(env.appText()).toContain("oci_TEST_SECRET_B");
    expect(env.byId("tok-new")?.textContent).toBe("oci_TEST_SECRET_B");
  });
});

describe("transient /api/tokens failure is retried by dashboard refresh (openci#303)", () => {
  const TOKEN_A = { id: "A", name: "A", hint: "aaaa", createdAt: 1_700_000_000_000, lastUsedAt: null };

  test("a visibility refresh retries after an initial tokens failure and restores the list and form", async () => {
    let tokensCalls = 0;
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/tokens", () => {
          tokensCalls += 1;
          if (tokensCalls === 1) return { __status: 503, error: "token backend down" };
          return { tokens: [TOKEN_A] };
        }],
      ],
    });
    await env.flush();
    expect(tokensCalls).toBe(1);
    expect(env.appText()).toContain("token backend down");
    expect(env.find("Create token", "button")).toBeNull();

    env.fire("visibilitychange");
    await env.flush();

    expect(tokensCalls).toBe(2);
    expect(env.appText()).not.toContain("token backend down");
    expect(env.appText()).toContain("oci_…aaaa");
    expect(env.find("Create token", "button")).not.toBeNull();
    expect(env.byId("tok-name")).not.toBeNull();
  });

  test("the dashboard poll retries after an initial tokens failure and restores the list and form", async () => {
    let tokensCalls = 0;
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/tokens", () => {
          tokensCalls += 1;
          if (tokensCalls === 1) return { __status: 503, error: "token backend down" };
          return { tokens: [TOKEN_A] };
        }],
      ],
    });
    await env.flush();
    expect(tokensCalls).toBe(1);
    expect(env.appText()).toContain("token backend down");

    await env.advance(15000);

    expect(tokensCalls).toBe(2);
    expect(env.appText()).not.toContain("token backend down");
    expect(env.appText()).toContain("oci_…aaaa");
    expect(env.find("Create token", "button")).not.toBeNull();
  });

  test("a dashboard refresh does not refetch or rebuild an already loaded token section", async () => {
    let tokensCalls = 0;
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/tokens", () => {
          tokensCalls += 1;
          return { tokens: [TOKEN_A] };
        }],
      ],
    });
    await env.flush();
    expect(tokensCalls).toBe(1);
    const input = env.byId("tok-name");
    expect(input).not.toBeNull();
    input!.value = "draft";

    env.fire("visibilitychange");
    await env.flush();

    expect(tokensCalls).toBe(1);
    expect(env.byId("tok-name")).toBe(input);
    expect(env.byId("tok-name")!.value).toBe("draft");
  });
});

describe("delete-account dialog closes when the gate renders (#171)", () => {
  test("a poll that returns 401 removes the open delete dialog and shows the sign-in gate", async () => {
    const env = boot({
      me: ({ index }) => (index <= 2 ? SIGNED_IN : SIGNED_OUT),
    });
    await env.flush();
    env.click(env.find("Delete account", "button"));
    let dialog = env.body.kids.find((kid): kid is El => kid instanceof El && kid.tag === "dialog");
    expect(dialog).toBeDefined();
    expect(dialog!.open).toBe(true);

    const inner = env.server.fetch.bind(env.server);
    setGlobal("fetch", async (input: string, init?: any) => {
      if (input === "/api/runs" || input === "/api/repos") return { ok: false, status: 401, json: async () => ({ error: "Unauthorized" }) };
      return inner(input, init);
    });
    env.fire("visibilitychange");
    await env.flush();

    expect(env.appText()).toContain(GATE_CTA);
    expect(env.appText()).not.toContain(DASH);
    dialog = env.body.kids.find((kid): kid is El => kid instanceof El && kid.tag === "dialog");
    expect(dialog).toBeUndefined();
  });

  test("an unrelated dashboard render keeps the open delete dialog", async () => {
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/repos", () => ({ repos: [{ id: 1, fullName: "octo/demo", defaultBranch: "main", approved: true, enabled: false }] })],
      ],
    });
    await env.flush();
    env.click(env.find("Delete account", "button"));
    let dialog = env.body.kids.find((kid): kid is El => kid instanceof El && kid.tag === "dialog");
    expect(dialog).toBeDefined();
    expect(dialog!.open).toBe(true);

    env.fire("popstate"); // an unrelated render of the dashboard
    await env.flush();
    dialog = env.body.kids.find((kid): kid is El => kid instanceof El && kid.tag === "dialog");
    expect(dialog).toBeDefined();
    expect(dialog!.open).toBe(true);
  });
});

describe("trailing-slash run URL next parameter (#172)", () => {
  test("a signed-out trailing-slash run URL sends the normalized next path", async () => {
    const env = boot({ me: () => SIGNED_OUT, pathname: "/app/runs/abc/" });
    await env.flush();
    const cta = env.find(GATE_CTA, "a");
    expect(cta).not.toBeNull();
    const href = cta!.getAttribute("href");
    expect(href).not.toBeNull();
    const url = new URL(href as string, "https://openci.test");
    expect(url.pathname).toBe("/auth/github");
    expect(url.searchParams.get("next")).toBe("/app/runs/abc");
    expect(env.appText()).toContain("Sign in to view this run");
  });
});

describe("organization cards", () => {
  const app = "https://github.com/organizations/acme/settings/installations/1";
  const account = (login: string, over = {}) => ({ login, org: true, suspended: false, appUrl: app, runners: false, runnersUrl: null, ...over });
  const repo = (id: number, over = {}) => ({ id, fullName: `acme/r${String(id).padStart(3, "0")}`, defaultBranch: "main", approved: true, enabled: false, pushedAt: 1_700_000_000_000 - (id % 7) * 1000, ...over });
  const names = (env: ReturnType<typeof boot>) => walk(env.view).filter((el) => el.className === "name").map((el) => el.textContent);
  const ME = { ...SIGNED_IN, installUrl: "https://github.com/apps/openci/installations/new", runnersUrl: "https://github.com/apps/openci-runners/installations/new" };
  const listing = (repos: unknown[], accounts: unknown[]): Array<[string, Handler]> => [["GET /api/repos", () => ({ repos, accounts })]];

  test("paging shows every repository once: latest push first, then name", async () => {
    const repos = Array.from({ length: 123 }, (_, i) => repo(i));
    const env = boot({ me: () => ME, extra: listing([...repos].reverse(), [account("acme")]) });
    await env.flush();
    const seen = [...names(env)];
    for (;;) {
      const next = env.find("Next", "button")!;
      if (next.getAttribute("disabled") !== null) break;
      env.click(next);
      expect(names(env).length).toBeLessThanOrEqual(10);
      seen.push(...names(env));
    }
    const expected = [...repos].sort((a, b) => b.pushedAt - a.pushedAt || (a.fullName < b.fullName ? -1 : 1));
    expect(seen).toEqual(expected.map((r) => r.fullName.split("/")[1]!));
  });

  test("a background refresh keeps the open page", async () => {
    const env = boot({ me: () => ME, extra: listing(Array.from({ length: 25 }, (_, i) => repo(i)), [account("acme")]) });
    await env.flush();
    env.click(env.find("Next", "button"));
    env.fire("visibilitychange");
    await env.flush();
    expect(env.appText()).toContain("11–20 of 25");
  });

  test("each account offers the action it needs", async () => {
    const env = boot({ me: () => ME, extra: listing([], [
      account("fresh"), account("ready", { runners: true }), account("person", { org: false }), account("stopped", { suspended: true }), account("runners-only", { appUrl: null, runners: true }),
    ]) });
    await env.flush();
    const actions = Object.fromEntries(walk(env.view).filter((el) => el.className === "org").map((card) => [
      card.kids.flatMap((kid) => walk(kid)).find((el) => el.tag === "h3")!.textContent,
      walk(card).filter((el) => /^btn/.test(el.className)).map((el) => el.textContent),
    ]));
    expect(actions).toEqual({
      fresh: ["Install OpenCI Runners", "Show repositories"],
      ready: ["Show repositories"],
      person: ["Show repositories"],
      stopped: ["Manage OpenCI app"],
      "runners-only": [],
    });
  });

  test("a personal account is offered its own app only where the user is an admin", async () => {
    const personal = "https://github.com/apps/openci-personal/installations/new";
    const own = repo(1, { fullName: "alice/kit" });
    const env = boot({ me: () => ({ ...ME, personalRunnersUrl: personal }), extra: listing([own], [
      account("alice", { org: false }), account("bob", { org: false }), account("carol", { org: false, runners: true }),
    ]) });
    await env.flush();
    expect(env.byId("org-alice--add-runners")!.getAttribute("href")).toBe(personal);
    expect(env.byId("org-bob--add-runners")).toBeNull();
    expect(env.byId("org-carol--add-runners")).toBeNull();
    expect(env.byId("orgs-add-personal")!.getAttribute("href")).toBe(personal);
    expect(env.appText()).toContain("An admin of the repository has to connect it");
    expect(env.appText()).not.toContain("do not support personal accounts yet");
  });

  test("a poll repaint keeps focus on the summary controls", async () => {
    const env = boot({ me: () => ME, extra: listing([repo(1)], [account("acme")]) });
    await env.flush();
    for (const id of ["sum-label", "sum-specs", "sum-terms"]) {
      const before = env.byId(id)!;
      before.focus();
      expect(env.document.activeElement).toBe(before);
      env.fire("visibilitychange");
      await env.flush();
      const after = env.byId(id)!;
      expect(after).not.toBe(before);
      expect(env.document.activeElement).toBe(after);
    }
  });

  test("a poll repaint keeps focus without scrolling back to it (#487)", async () => {
    const run = { id: "r1", repoId: 1, repo: "acme/r001", sha: "a".repeat(40), pr: null, status: "passed", createdAt: 1, startedAt: 1, finishedAt: 2 };
    const env = boot({ me: () => ME, extra: [...listing([repo(1)], [account("acme")]), ["GET /api/runs", () => ({ runs: [run] })]] });
    await env.flush();
    const controls = [() => env.byId("run-link-r1"), () => env.byId("sum-specs"), () => env.findIn(env.who, "Sign out", "button")];
    for (const control of controls) {
      const before = control()!;
      before.focus();
      (env.document as any).scrolledTo = null;
      env.fire("visibilitychange");
      await env.flush();
      expect(control()).not.toBe(before);
      expect(env.document.activeElement).toBe(control());
      expect((env.document as any).scrolledTo).toBeNull();
    }
  });

  test("a repository list failure and its recovery keep focus in the organization cards (#490)", async () => {
    let healthy = true;
    const env = boot({ me: () => ME, extra: [["GET /api/repos", () => (healthy
      ? { repos: [repo(1), repo(2)], accounts: [account("acme", { runnersUrl: app })] }
      : { __status: 502, error: "repos down" })]] });
    await env.flush();
    const ids = walk(env.view).filter((el) => el.className === "sect orgs").flatMap((el) => walk(el))
      .filter((el) => el.tag === "a" || el.tag === "button").map((el) => el.id);
    expect(ids).toEqual(expect.arrayContaining(["org-acme-toggle", "repo-1-link", "repo-2-link"]));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      const before = env.byId(id)!;
      before.focus();
      (env.document as any).scrolledTo = null;
      healthy = false;
      env.fire("visibilitychange");
      await env.flush();
      expect(env.appText()).toContain("repos down");
      const failed = env.byId(id)!;
      expect(failed).not.toBe(before);
      expect(env.document.activeElement).toBe(failed);
      healthy = true;
      await env.advance(15000);
      expect(env.appText()).not.toContain("repos down");
      const recovered = env.byId(id)!;
      expect(recovered).not.toBe(failed);
      expect(env.document.activeElement).toBe(recovered);
      expect((env.document as any).scrolledTo).toBeNull();
    }
  });

  test("paging keeps focus on an enabled button at the first and last page", async () => {
    const env = boot({ me: () => ME, extra: listing(Array.from({ length: 23 }, (_, i) => repo(i)), [account("acme")]) });
    await env.flush();
    const focusedId = () => env.document.activeElement?.getAttribute("id");
    env.byId("org-acme-next")!.focus();
    env.click(env.byId("org-acme-next"));
    expect(focusedId()).toBe("org-acme-next");
    env.click(env.byId("org-acme-next"));
    expect(env.byId("org-acme-next")!.getAttribute("disabled")).not.toBeNull();
    expect(focusedId()).toBe("org-acme-prev");
    env.click(env.byId("org-acme-prev"));
    expect(focusedId()).toBe("org-acme-prev");
    env.click(env.byId("org-acme-prev"));
    expect(env.byId("org-acme-prev")!.getAttribute("disabled")).not.toBeNull();
    expect(focusedId()).toBe("org-acme-next");
  });
});

describe("empty lists keep showing later poll errors (#197)", () => {
  test("errors on a poll are shown alongside the empty lists", async () => {
    const env = boot({ me: () => SIGNED_IN });
    await env.flush();
    expect(env.appText()).toContain("No runs yet");
    expect(env.appText()).toContain("0 accounts");

    const inner = env.server.fetch.bind(env.server);
    setGlobal("fetch", async (input: string, init?: any) => {
      if (input === "/api/runs") return { ok: false, status: 500, json: async () => ({ error: "runs backend exploded" }) };
      if (input === "/api/repos") return { ok: false, status: 500, json: async () => ({ error: "repos backend exploded" }) };
      return inner(input, init);
    });
    env.fire("visibilitychange");
    await env.flush();

    expect(env.appText()).toContain("runs backend exploded");
    expect(env.appText()).toContain("repos backend exploded");
  });
});

// Regression tests for openci#113: creating and revoking API tokens at the same
// time must not lose either update. Before the fix, both token actions updated
// the rendered list from a render-time snapshot, so the later completion could
// overwrite the earlier one.
const TOKEN_A = { id: "A", name: "A", hint: "aaaa", createdAt: 1700000000000, lastUsedAt: null };
const TOKEN_B = { id: "B", name: "B", hint: "bbbb", createdAt: 1700000001000, lastUsedAt: null, token: "oci_secret_b" };
const TOKEN_REPO = { id: 1, fullName: "octo/demo", defaultBranch: "main", approved: true, enabled: false };

describe("API token list stays consistent when create and revoke overlap", () => {
  function tokensSection(env: ReturnType<typeof boot>): El {
    for (const el of walk(env.view)) {
      if (el.tag === "h2" && el.getAttribute("id") === "tokens-h") {
        let node: El | null = el.parent;
        while (node && node.tag !== "section") node = node.parent;
        if (node) return node;
      }
    }
    throw new Error("tokens section not found");
  }
  function tokenItems(env: ReturnType<typeof boot>): El[] {
    return walk(tokensSection(env)).filter((el) => el.tag === "li" && el.className === "repo");
  }
  function tokenNames(env: ReturnType<typeof boot>): string[] {
    return tokenItems(env).map((item) => {
      const nameEl = walk(item).find((el) => el.tag === "span" && el.className === "name");
      return nameEl ? nameEl.textContent.trim() : "";
    });
  }
  function revokeButtons(env: ReturnType<typeof boot>): El[] {
    return walk(tokensSection(env)).filter((el) => el.tag === "button" && el.textContent.trim() === "Revoke");
  }
  function revokeButtonFor(env: ReturnType<typeof boot>, name: string): El {
    const item = tokenItems(env).find((li) => {
      const nameEl = walk(li).find((el) => el.tag === "span" && el.className === "name");
      return nameEl?.textContent.trim() === name;
    });
    const button = item ? env.findIn(item, "Revoke", "button") : null;
    if (!button) throw new Error(`revoke button not found for token ${name}`);
    return button;
  }
  function nameInput(env: ReturnType<typeof boot>): El {
    const input = walk(env.view).find((el) => el.tag === "input" && el.getAttribute("id") === "tok-name");
    if (!input) throw new Error("token name input not found");
    return input;
  }
  function clickCreate(env: ReturnType<typeof boot>, label: string): void {
    const button = env.findIn(tokensSection(env), "Create token", "button");
    if (!button) throw new Error("Create token button not found");
    nameInput(env).value = label;
    env.click(button);
  }

  test("a revoke that resolves after a create does not drop the created token", async () => {
    const create = deferred<Reply>();
    const remove = deferred<Reply>();
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/tokens", () => ({ tokens: [TOKEN_A] })],
        ["POST /api/tokens", () => create.promise],
        ["DELETE /api/tokens/A", () => remove.promise],
      ],
    });
    await env.flush();
    expect(tokenNames(env)).toEqual(["A"]);
    setGlobal("confirm", () => true);

    clickCreate(env, "B");
    env.click(revokeButtonFor(env, "A"));
    await env.flush();

    create.resolve(TOKEN_B);
    await env.flush();
    remove.resolve({ ok: true });
    await env.flush();

    expect(tokenNames(env)).toEqual(["B"]);
    expect(tokenItems(env)).toHaveLength(1);
    expect(tokensSection(env).textContent).toContain("oci_…bbbb");
    expect(tokensSection(env).textContent).not.toContain("oci_…aaaa");
    expect(revokeButtons(env)).toHaveLength(1);
  });

  test("a create that resolves after a revoke does not resurrect the revoked token", async () => {
    const create = deferred<Reply>();
    const remove = deferred<Reply>();
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/tokens", () => ({ tokens: [TOKEN_A] })],
        ["POST /api/tokens", () => create.promise],
        ["DELETE /api/tokens/A", () => remove.promise],
      ],
    });
    await env.flush();
    expect(tokenNames(env)).toEqual(["A"]);
    setGlobal("confirm", () => true);

    clickCreate(env, "B");
    env.click(revokeButtonFor(env, "A"));
    await env.flush();

    remove.resolve({ ok: true });
    await env.flush();
    create.resolve(TOKEN_B);
    await env.flush();

    expect(tokenNames(env)).toEqual(["B"]);
    expect(tokenItems(env)).toHaveLength(1);
    expect(tokensSection(env).textContent).toContain("oci_…bbbb");
    expect(tokensSection(env).textContent).not.toContain("oci_…aaaa");
    expect(revokeButtons(env)).toHaveLength(1);
  });

  test("creating one token adds it next to the existing token", async () => {
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/tokens", () => ({ tokens: [TOKEN_A] })],
        ["POST /api/tokens", () => TOKEN_B],
      ],
    });
    await env.flush();
    expect(tokenNames(env)).toEqual(["A"]);

    clickCreate(env, "B");
    await env.flush();

    expect(tokenNames(env)).toEqual(["A", "B"]);
    expect(tokensSection(env).textContent).toContain("oci_…aaaa");
    expect(tokensSection(env).textContent).toContain("oci_…bbbb");
    expect(revokeButtons(env)).toHaveLength(2);
  });

  test("revoking the only token shows the empty token list", async () => {
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/tokens", () => ({ tokens: [TOKEN_A] })],
        ["DELETE /api/tokens/A", () => ({})],
      ],
    });
    await env.flush();
    expect(tokenNames(env)).toEqual(["A"]);
    setGlobal("confirm", () => true);

    env.click(revokeButtonFor(env, "A"));
    await env.flush();

    expect(tokenNames(env)).toEqual([]);
    expect(revokeButtons(env)).toHaveLength(0);
    expect(tokensSection(env).textContent).toContain("No tokens yet");
  });

  // Regression tests for openci#300: a token mutation whose response arrives
  // after an unrelated dashboard render must paint the live dashboard, not the
  // detached tokens box from the render generation that started the request.
  test("a late create after an unrelated render shows the new token and its secret (openci#300)", async () => {
    const create = deferred<Reply>();
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/tokens", () => ({ tokens: [TOKEN_A] })],
        ["POST /api/tokens", () => create.promise],
        ["GET /api/repos", () => ({ repos: [TOKEN_REPO] })],
      ],
    });
    await env.flush();
    expect(tokenNames(env)).toEqual(["A"]);

    clickCreate(env, "B");
    await env.flush();
    expect(called(env.server, "POST", "/api/tokens")).toBe(true);

    env.fire("popstate"); // an unrelated render of the dashboard
    await env.flush();

    create.resolve(TOKEN_B);
    await env.flush();

    expect(tokenNames(env)).toEqual(["A", "B"]);
    const section = tokensSection(env);
    expect(section.textContent).toContain("oci_…aaaa");
    expect(section.textContent).toContain("oci_…bbbb");
    expect(env.byId("tok-new")?.textContent).toBe("oci_secret_b");
  });

  test("a late revoke after an unrelated render removes the token from the live dashboard (openci#300)", async () => {
    const remove = deferred<Reply>();
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/tokens", () => ({ tokens: [TOKEN_A] })],
        ["DELETE /api/tokens/A", () => remove.promise],
        ["GET /api/repos", () => ({ repos: [TOKEN_REPO] })],
      ],
    });
    await env.flush();
    expect(tokenNames(env)).toEqual(["A"]);
    setGlobal("confirm", () => true);

    env.click(revokeButtonFor(env, "A"));
    await env.flush();
    expect(called(env.server, "DELETE", "/api/tokens/A")).toBe(true);

    env.fire("popstate"); // an unrelated render of the dashboard
    await env.flush();

    remove.resolve({});
    await env.flush();

    expect(tokenNames(env)).toEqual([]);
    expect(tokenItems(env)).toHaveLength(0);
    expect(revokeButtons(env)).toHaveLength(0);
    expect(tokensSection(env).textContent).toContain("No tokens yet");
    expect(tokensSection(env).textContent).not.toContain("oci_…aaaa");
  });
});

describe("run ref label (openci#198)", () => {
  const REPO = { id: 11, fullName: "acme/gopher", defaultBranch: "main", approved: true, enabled: true };
  const SHA_FEAT = "b".repeat(40);
  const SHA_MAIN = "a".repeat(40);
  const SHA_OTHER = "c".repeat(40);
  const run = (id: string, sha: string, extra: Reply) => ({
    id, repo: "acme/gopher", repoId: 11, sha, status: "passed", createdAt: 1_700_000_000_000, startedAt: 1_700_000_001_000, finishedAt: 1_700_000_002_000, pr: null, ...extra,
  });
  const branchRun = run("run-branch", SHA_FEAT, { ref: "feature/x" });
  const defaultRun = run("run-main", SHA_MAIN, { ref: "main" });
  const noRefRun = run("run-noref", SHA_OTHER, {});

  test("the dashboard shows the run's own ref and falls back to the sha, never the repo default branch", async () => {
    const env = boot({
      me: () => SIGNED_IN,
      extra: [
        ["GET /api/repos", () => ({ repos: [REPO] })],
        ["GET /api/runs", () => ({ runs: [branchRun, defaultRun, noRefRun] })],
      ],
    });
    await env.flush();
    expect(env.appText()).toContain(`feature/x · ${SHA_FEAT.slice(0, 7)}`);
    expect(env.appText()).not.toContain(`main · ${SHA_FEAT.slice(0, 7)}`);
    expect(env.appText()).toContain(`main · ${SHA_MAIN.slice(0, 7)}`);
    expect(env.appText()).not.toContain(`main · ${SHA_OTHER.slice(0, 7)}`);
    expect(env.appText()).toContain(SHA_OTHER.slice(0, 7));
  });

  test("the run detail shows the run's own ref and falls back to the sha, never the repo default branch", async () => {
    const branch = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-branch",
      extra: [
        ["GET /api/repos", () => ({ repos: [REPO] })],
        ["GET /api/runs", () => ({ runs: [branchRun] })],
        ["GET /api/runs/run-branch", () => ({ run: branchRun })],
      ],
    });
    await branch.flush();
    expect(branch.appText()).toContain("feature/x");
    expect(branch.appText()).not.toContain("main");

    const bare = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-noref",
      extra: [
        ["GET /api/repos", () => ({ repos: [REPO] })],
        ["GET /api/runs", () => ({ runs: [noRefRun] })],
        ["GET /api/runs/run-noref", () => ({ run: noRefRun })],
      ],
    });
    await bare.flush();
    expect(bare.appText()).not.toContain("main");
    expect(bare.appText()).toContain(SHA_OTHER.slice(0, 12));
  });
});

describe("late /api/me answers do not rebuild an open run view (openci#532)", () => {
  const REPO = { id: 1, fullName: "octo/demo", defaultBranch: "main", approved: true, enabled: false };
  const RUN = { id: "run-1", repo: "octo/demo", repoId: 1, sha: "a".repeat(40), status: "passed", createdAt: 1_700_000_000_000, startedAt: 1_700_000_001_000, finishedAt: 1_700_000_002_000, log: "hello log" };

  test("two tab returns while /api/me is unreachable do not rebuild the run view once it opens", async () => {
    const retries: ReturnType<typeof deferred<Reply>>[] = [];
    let details = 0;
    const env = boot({
      me: ({ index }) => {
        if (index === 1) throw new Error("network down");
        const reply = deferred<Reply>();
        retries.push(reply);
        return reply.promise;
      },
      pathname: "/app/runs/run-1",
      extra: [
        ["GET /api/repos", () => ({ repos: [REPO] })],
        ["GET /api/runs", () => ({ runs: [RUN] })],
        ["GET /api/runs/run-1", () => (++details === 1 ? { run: RUN } : deferred<Reply>().promise)],
      ],
    });
    await env.flush();
    env.fire("visibilitychange");
    env.fire("visibilitychange");
    await env.flush();
    expect(retries.length).toBe(2);
    for (const retry of retries) {
      retry.resolve(SIGNED_IN);
      await env.flush();
      expect(env.appText()).toContain("hello log");
    }
    expect(details).toBe(1);
  });

  test("a gate retry answering after an older retry opened the run view does not rebuild it", async () => {
    const retries: ReturnType<typeof deferred<Reply>>[] = [];
    let details = 0;
    const env = boot({
      me: ({ index }) => {
        if (index === 1) throw new Error("network down");
        const reply = deferred<Reply>();
        retries.push(reply);
        return reply.promise;
      },
      pathname: "/app/runs/run-1",
      extra: [
        ["GET /api/repos", () => ({ repos: [REPO] })],
        ["GET /api/runs", () => ({ runs: [RUN] })],
        ["GET /api/runs/run-1", () => (++details === 1 ? { run: RUN } : deferred<Reply>().promise)],
      ],
    });
    await env.flush();
    env.fire("visibilitychange");
    env.fire("visibilitychange");
    retries[0]!.resolve({ loggedIn: false, ready: false });
    await env.flush();
    env.fire("visibilitychange"); // the unavailable gate asks again
    expect(retries.length).toBe(3);
    for (const retry of retries.slice(1)) {
      retry.resolve(SIGNED_IN);
      await env.flush();
      expect(env.appText()).toContain("hello log");
    }
    expect(details).toBe(1);
  });
});

// The pages recognise a runner's reason by its wording, so these run the runner's own notes through the server's reader and the real page scripts.
describe("the pages explain the limits the runner reports", () => {
  const texts = JSON.parse(TEXT.textContent).run;
  const cases = [
    ["memory", undefined, NEEDS_BIGGER, `${texts.reasonBigger} ${texts.closedFree}`],
    ["memory", 41, NEEDS_BIGGER, `${texts.reasonBigger} ${texts.closedCharged}`],
    ["nested-userns", undefined, NO_NESTED_SANDBOX, texts.reasonNested],
  ] as const;
  const reasonFor = (limit: "memory" | "nested-userns") => {
    const result = outOfMemory({ status: "failed", log: "[openci-runner] first note\n", limit });
    return errorReason(result.status === "error" ? "error" : "failed", result.log);
  };

  test.each(["not-placed", "not-accepted", "not-confirmed", "use-runs-on"] as const)("why OpenCI closed a run: %s", async (closed) => {
    for (const [billedSeconds, money] of [[undefined, texts.closedFree], [41, texts.closedCharged]] as const) {
      const shown = `${texts.closed[closed]} ${money}`;
      const run = { ...RUN, status: "error", reason: closeReasonText(closed), closed, billedSeconds };
      const env = boot({ me: () => SIGNED_IN, extra: [["GET /api/runs", () => ({ runs: [run] })]] });
      await env.flush();
      expect(walk(env.view).filter((el) => el.getAttribute("title") === shown)).toHaveLength(1);
      const page = boot({ pathname: `/app/runs/${RUN.id}`, me: () => SIGNED_IN, extra: [["GET /api/runs", () => ({ runs: [run] })], [`GET /api/runs/${RUN.id}`, () => ({ run })]] });
      await page.flush();
      expect(page.view.textContent).toContain(shown);
    }
  });

  test("a green run says on the dashboard and on its page that only some jobs ran (#560)", async () => {
    for (const [coverage, shown, badge] of [
      [{ jobs: 1, total: 12, job: "test <b>(1)</b>" }, "Ran 1 of 12 workflow jobs: test <b>(1)</b>", "Passed 1/12"],
      [{ uncounted: true }, "No test results found in the log", "Passed"],
      [undefined, null, "Passed"],
    ] as const) {
      const run = { ...RUN, status: "passed", coverage };
      const list = boot({ me: () => SIGNED_IN, extra: [["GET /api/runs", () => ({ runs: [run] })]] });
      await list.flush();
      const page = boot({ pathname: `/app/runs/${RUN.id}`, me: () => SIGNED_IN, extra: [["GET /api/runs", () => ({ runs: [run] })], [`GET /api/runs/${RUN.id}`, () => ({ run })]] });
      await page.flush();
      for (const view of [list.view, page.view]) {
        const badges = walk(view).filter((el) => el.className.includes("st passed"));
        expect(badges.length).toBeGreaterThan(0);
        for (const el of badges) expect([el.textContent, el.className.includes("partial")]).toEqual([badge, badge !== "Passed"]);
        if (shown) expect(view.textContent).toContain(shown);
        else for (const text of ["workflow job", "No test results"]) expect(view.textContent).not.toContain(text);
      }
    }
  });

  test.each(cases)("run page: %s, billed seconds %p", async (limit, billedSeconds, note, shown) => {
    const reason = reasonFor(limit);
    expect(reason).toBe(note);
    const run = { ...RUN, status: "error", reason, billedSeconds };
    const env = boot({ me: () => SIGNED_IN, extra: [["GET /api/runs", () => ({ runs: [run] })]] });
    await env.flush();
    expect(walk(env.view).filter((el) => el.getAttribute("title") === shown)).toHaveLength(1);
    const page = boot({ pathname: `/app/runs/${RUN.id}`, me: () => SIGNED_IN, extra: [["GET /api/runs", () => ({ runs: [run] })], [`GET /api/runs/${RUN.id}`, () => ({ run })]] });
    await page.flush();
    expect(page.view.textContent).toContain(shown);
  });

  test.each(cases)("activity page: %s, billed seconds %p", async (limit, billedSeconds, _note, shown) => {
    const activity = readFileSync(join(import.meta.dir, "activity/index.html"), "utf8").match(/<script type="application\/json" id="text">(.*?)<\/script>/)![1]!;
    const root = new El("div");
    root.dataset.live = "full";
    setGlobal("document", {
      documentElement: { lang: "en", dataset: { home: "/" } }, hidden: false, querySelector: () => null, querySelectorAll: (selector: string) => (selector === "[data-live]" ? [root] : []),
      getElementById: () => ({ textContent: activity }), createElement: (tag: string) => Object.assign(new El(tag), { removeAttribute() {} }), addEventListener() {},
    });
    setGlobal("setInterval", () => 0);
    setGlobal("setTimeout", () => 0);
    const recent = [{ internal: true, repo: "octo/demo", sha: "a".repeat(40), pr: null, runner: "pool", status: "error", startedAt: 1, seconds: 3, reason: reasonFor(limit), billedSeconds }];
    setGlobal("fetch", async () => ({ ok: true, json: async () => ({ runningNow: 0, secondsToday: 0, asOf: 1, recent }) }));
    new Function(["i18n.js", "activity.js"].map((name) => readFileSync(join(import.meta.dir, name), "utf8")).join("\n"))();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(walk(root).filter((el) => el.className === "reason").map((el) => el.textContent)).toEqual([shown]);
  });
});

describe("dashboard header focus and run-view runs refresh (openci#408, #409)", () => {
  const queuedA = { id: "run-a", repo: "octo/demo", repoId: 1, sha: "a".repeat(40), status: "queued", createdAt: 1_700_000_000_000, startedAt: null, finishedAt: null };
  const queuedB = { id: "run-b", repo: "octo/demo", repoId: 1, sha: "b".repeat(40), status: "queued", createdAt: 1_700_000_100_000, startedAt: null, finishedAt: null };

  test("a dashboard poll repaint keeps keyboard focus on the Sign out button", async () => {
    const env = boot({ me: () => SIGNED_IN });
    await env.flush();
    const btn = env.findIn(env.who, "Sign out", "button")!;
    btn.focus();
    expect(env.document.activeElement).toBe(btn);
    env.fire("visibilitychange");
    await env.flush();
    expect(env.document.activeElement?.textContent).toBe("Sign out");
  });

  test("focus stays on Sign out when a poll changes the header text, but never jumps back after it moved", async () => {
    let email = "old@example.test";
    const env = boot({ me: () => ({ ...SIGNED_IN, email }) });
    await env.flush();
    const btn = env.findIn(env.who, "Sign out", "button")!;
    btn.focus();
    email = "new@example.test";
    env.fire("visibilitychange");
    await env.flush();
    expect(env.whoText()).toContain("new@example.test");
    expect(env.document.activeElement?.textContent).toBe("Sign out");

    env.body.focus();
    email = "third@example.test";
    env.fire("visibilitychange");
    await env.flush();
    expect(env.whoText()).toContain("third@example.test");
    expect(env.document.activeElement).toBe(env.body);
  });

  test("a stalled /api/runs refresh is not accumulated by every queued poll tick", async () => {
    const stalled = deferred<Reply>();
    let pending = 0, detailCalls = 0;
    const env = boot({ me: () => SIGNED_IN, pathname: "/app/runs/run-b", extra: [
      ["GET /api/runs", ({ index }) => { if (index === 1) return { runs: [queuedA, queuedB] }; pending += 1; return stalled.promise; }],
      ["GET /api/runs/run-b", () => ({ run: { ...queuedB, log: `line ${(detailCalls += 1)}` } })],
    ] });
    await env.flush();
    await env.advance(3000);
    await env.advance(3000);
    expect(detailCalls).toBe(3);
    expect(pending).toBeLessThanOrEqual(1);
  });

  test("a failed /api/runs refresh clears the guard so a later tick refreshes the queue position again", async () => {
    const stalled = deferred<Reply>();
    let runs = [queuedA, queuedB];
    let runsGets = 0, detailCalls = 0;
    const env = boot({ me: () => SIGNED_IN, pathname: "/app/runs/run-b", extra: [
      ["GET /api/runs", () => {
        runsGets += 1;
        if (runsGets === 1) return { runs };
        if (runsGets === 2) return stalled.promise;
        return { runs };
      }],
      ["GET /api/runs/run-b", () => ({ run: { ...queuedB, log: `line ${(detailCalls += 1)}` } })],
    ] });
    await env.flush();
    expect(env.appText()).toContain("#2 in your queue");

    await env.advance(3000);
    expect(detailCalls).toBe(2);
    expect(runsGets).toBe(2);
    await env.advance(3000);
    expect(detailCalls).toBe(3);
    expect(runsGets).toBe(2);

    stalled.reject(new Error("network down"));
    await env.flush();
    runs = [{ ...queuedA, status: "running" }, queuedB];
    await env.advance(3000);
    expect(runsGets).toBe(3);
    expect(env.appText()).toContain("#1 in your queue");
  });
});

describe("a failed /api/repos refresh is retried by the dashboard poll (openci#467)", () => {
  test("a poll retries /api/repos after a failed visibility refresh and clears the error when healthy", async () => {
    let healthy = true;
    const env = boot({
      me: () => SIGNED_IN,
      extra: [["GET /api/repos", () => (healthy ? { repos: [REPO] } : { __status: 500, error: "repos down" })]],
    });
    await env.flush();
    const reposGets = () => env.server.calls.filter((call) => call.method === "GET" && call.path === "/api/repos").length;
    expect(reposGets()).toBe(1);
    expect(env.byId("repo-r1-link")).not.toBeNull();

    healthy = false;
    env.fire("visibilitychange");
    await env.flush();
    expect(reposGets()).toBe(2);
    expect(env.appText()).toContain("repos down");

    await env.advance(15000);
    expect(reposGets()).toBe(3);
    expect(env.appText()).toContain("repos down");

    healthy = true;
    await env.advance(15000);
    expect(reposGets()).toBe(4);
    expect(env.appText()).not.toContain("repos down");
    expect(env.byId("repo-r1-link")).not.toBeNull();
  });
});

describe("poll repaints preserve keyboard focus on links (openci#468)", () => {
  test("a dashboard poll keeps focus on a run-list link and never pulls it back after focus moves to the body", async () => {
    const run = {
      id: "run-1",
      repo: "octo/demo",
      repoId: 1,
      sha: "a".repeat(40),
      status: "running",
      createdAt: 1_700_000_000_000,
      startedAt: 1_700_000_000_000,
      finishedAt: null,
    };
    const env = boot({ me: () => SIGNED_IN, extra: [["GET /api/runs", () => ({ runs: [run] })]] });
    await env.flush();

    const first = env.byId("run-link-run-1")!;
    expect(first.tag).toBe("a");
    first.focus();
    expect(env.document.activeElement).toBe(first);

    await env.advance(4000);
    const afterPoll = env.byId("run-link-run-1")!;
    expect(afterPoll).not.toBe(first);
    expect(env.document.activeElement).toBe(afterPoll);

    env.fire("visibilitychange");
    await env.flush();
    const afterVisible = env.byId("run-link-run-1")!;
    expect(afterVisible).not.toBe(afterPoll);
    expect(env.document.activeElement).toBe(afterVisible);

    env.body.focus();
    await env.advance(4000);
    const afterBlur = env.byId("run-link-run-1")!;
    expect(afterBlur).not.toBe(afterVisible);
    expect(env.document.activeElement).toBe(env.body);
  });

  test("run-detail polls keep focus on the repo, ref, and commit links", async () => {
    const run = {
      id: "run-1",
      repo: "octo/demo",
      repoId: 1,
      sha: "0123456789abcdef0123456789abcdef01234567",
      pr: 42,
      status: "running",
      log: "line 1",
      createdAt: 1_700_000_000_000,
      startedAt: 1_700_000_001_000,
      finishedAt: null,
    };
    const env = boot({
      me: () => SIGNED_IN,
      pathname: "/app/runs/run-1",
      extra: [["GET /api/runs/run-1", () => ({ run })]],
    });
    await env.flush();

    for (const id of ["run-repo-link", "run-ref-link", "run-commit-link"]) {
      const before = env.byId(id)!;
      expect(before.tag).toBe("a");
      before.focus();
      expect(env.document.activeElement).toBe(before);
      await env.advance(3000);
      const after = env.byId(id)!;
      expect(after).not.toBe(before);
      expect(env.document.activeElement).toBe(after);
    }
  });
});

describe("console polish & safety regressions", () => {
  test("a same-session 401 clears cached dashboard state", async () => {
    const env = boot({
      me: ({ index }) => (index <= 2 ? { ...SIGNED_IN, ready: false } : SIGNED_IN),
      extra: [
        ["GET /api/repos", ({ index }) => (index === 1 ? { repos: [REPO] } : { repos: [] })],
        ["GET /api/runs", ({ index }) => {
          if (index === 1) return { runs: [RUN] };
          if (index === 2) return { __status: 401, error: "Sign in required" };
          return { __status: 500, error: "runs down" };
        }],
      ],
    });
    await env.flush();
    expect(env.appText()).toContain("acme/demo");

    env.fire("visibilitychange"); // triggers 401 on /api/runs -> clears cached state
    await env.flush();
    expect(env.appText()).toContain(GATE_CTA);

    env.fire("visibilitychange"); // retries /api/me (ready was false) and enters a new signed-in session
    await env.flush();
    expect(env.appText()).toContain(DASH);
    expect(env.appText()).toContain("runs down");
    expect(env.appText()).not.toContain("acme/demo");
  });

  test("run log strips OSC escape sequences alongside CSI", async () => {
    const run = { ...RUN, status: "passed", log: "a\x1b]8;;https://example.com\x07link\x1b]8;;\x07b\x1b]0;title\x1b\\c\x1b[32mok\x1b[0m" };
    const env = boot({
      me: () => SIGNED_IN,
      pathname: `/app/runs/${RUN.id}`,
      extra: [["GET /api/runs", () => ({ runs: [run] })], [`GET /api/runs/${RUN.id}`, () => ({ run })]],
    });
    await env.flush();
    const pre = walk(env.view).find((el) => el.tag === "pre")!;
    expect(pre.textContent).toBe("alinkbcok");
  });

  test("closing a modal dialog restores focus to the button that opened it", async () => {
    const env = boot({ me: () => SIGNED_IN });
    await env.flush();
    const specsBtn = env.byId("sum-specs")!;
    specsBtn.focus();
    expect(env.document.activeElement).toBe(specsBtn);
    env.click(specsBtn);
    const dialog = env.body.kids.find((kid): kid is El => kid instanceof El && kid.tag === "dialog")!;
    expect(dialog.open).toBe(true);
    env.document.activeElement = dialog;
    dialog.close();
    expect(env.document.activeElement).toBe(specsBtn);
  });

  test("an async close event from a replaced dialog does not steal focus or clear the new dialog opener", async () => {
    const env = boot({ me: () => SIGNED_IN });
    await env.flush();
    const specsBtn = env.byId("sum-specs")!;
    specsBtn.focus();
    env.click(specsBtn);
    const dlg1 = env.body.kids.find((kid): kid is El => kid instanceof El && kid.tag === "dialog")!;
    // Simulate a browser deferring dlg1's close event until after dlg2 opens.
    dlg1.close = () => { dlg1.open = false; };

    const deleteBtn = env.find("Delete account", "button")!;
    deleteBtn.focus();
    env.click(deleteBtn);
    const dlg2 = env.body.kids.find((kid): kid is El => kid instanceof El && kid.tag === "dialog")!;
    expect(dlg2).not.toBe(dlg1);
    const input = dlg2.kids.find((kid): kid is El => kid instanceof El && kid.tag === "input")!;
    expect(env.document.activeElement).toBe(input);

    dlg1.emit("close");
    expect(env.document.activeElement).toBe(input);

    // Move focus off input before closing dlg2 to prove dlg1's async close did not clear dlg2's opener.
    env.document.activeElement = dlg2;
    dlg2.close();
    expect(env.document.activeElement).toBe(specsBtn);
  });

  test("closing a modal restores focus to a poll-replaced opener sharing the same id", async () => {
    const env = boot({ me: () => SIGNED_IN });
    await env.flush();
    const oldBtn = env.byId("sum-specs")!;
    oldBtn.focus();
    env.click(oldBtn);
    const dialog = env.body.kids.find((kid): kid is El => kid instanceof El && kid.tag === "dialog")!;

    const parent = oldBtn.parent!;
    const idx = parent.kids.indexOf(oldBtn);
    const freshBtn = new El("button");
    freshBtn.setAttribute("id", "sum-specs");
    freshBtn.parent = parent;
    parent.kids[idx] = freshBtn;
    oldBtn.parent = null;
    (oldBtn as any).isConnected = false;

    env.document.activeElement = dialog;
    dialog.close();
    expect(env.document.activeElement).toBe(freshBtn);
  });

  test("errorNote tolerates a non-string reason", async () => {
    const run = { ...RUN, status: "error", reason: null, billedSeconds: 0 };
    const env = boot({
      me: () => SIGNED_IN,
      pathname: `/app/runs/${RUN.id}`,
      extra: [["GET /api/runs", () => ({ runs: [run] })], [`GET /api/runs/${RUN.id}`, () => ({ run })]],
    });
    await env.flush();
    expect(env.appText()).toContain(RUN.repo);
  });

  test("paintOrgs repaints when runnersUrl changes", async () => {
    let runnersUrl: string | undefined;
    const env = boot({
      me: () => ({ ...SIGNED_IN, runnersUrl }),
      extra: [["GET /api/repos", () => ({ repos: [REPO] })]],
    });
    await env.flush();
    expect(env.byId("orgs-add-runners")).toBeNull();
    runnersUrl = "https://github.com/apps/openci-runners/installations/new";
    env.fire("visibilitychange");
    await env.flush();
    expect(env.byId("orgs-add-runners")).not.toBeNull();
  });
});
