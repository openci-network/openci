import { describe, afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { generateKeyPairSync } from "node:crypto";
import { activity, decorateRuns, isDiskShortage } from "./activity";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { DispatchGitHub, LogUnavailableError, type DispatchInfo } from "./dispatch-github";
import { SponsorLedger, REFUSED, dailySpend, type Ticket } from "./sponsor-ledger";
import { createPump, Pump } from "./sponsor-pump";
import { GitHubError, RefNotFoundError, RepoUnavailableError } from "./github";
import { NO_TESTS_SUMMARY, noTestsNote } from "./activity";
import { DEBT_LOG } from "./credits";
import { DAY_MS, DISPATCH_REPO, Sponsor, SponsorError, sponsorBase, marketSnapshot, RESERVE_MARGIN_SEC, reservation, spendPolicy, WAITS } from "./sponsor";
import { CHARGE_HORIZON_MS, CHARGE_LIST_MARGIN_MS, CHARGE_RETRY_MS, ChargeFill } from "./sponsor-charge";
import { Store } from "./store";
import { DISK_FILLED, NEEDS_BIGGER, NO_NESTED_SANDBOX, tooLittleDisk } from "../runner/src/batch-job.ts";

const config = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_SPONSOR_ONLY: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!config.ok) throw new Error("bad test configuration");
const settings = { ...config.config, checkRuns: true };
// A realistic market: the highest eligible price is 2 uusd/s, so a whole job (limit + margin) reserves 2 x 10860 = 21,720 uusd.
const RATE = 2;
const LIMIT_SEC = settings.jobTimeoutSec;
const LIMIT_MS = LIMIT_SEC * 1000;
const RESERVED = RATE * (settings.jobTimeoutSec + RESERVE_MARGIN_SEC);
const listing = (over: Record<string, unknown> = {}) => ({ online: true, tier: "open", rate_uusd_per_sec: RATE, usd_per_hour: RATE * 0.0036, ...over });
const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

test("buying stays off unless OPENCI_BUY is exactly 1 in sponsor-only mode", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const source = {} as Parameters<typeof createPump>[2];
  for (const buy of [undefined, "0", "true", "yes"]) expect(createPump(settings, db, source, { OPENCI_BUY: buy })).toBeNull();
  expect(createPump({ ...settings, sponsorOnly: false }, db, source, { OPENCI_BUY: "1" })).toBeNull();
  // Nothing else orders the jobs of a plan.
  const parallel = { ...settings, parallelRepos: new Set(["acme/app"]) };
  expect(() => createPump(parallel, db, source, {})).toThrow("OPENCI_PARALLEL_REPOS needs");
  expect(() => createPump({ ...parallel, sponsorOnly: false }, db, source, { OPENCI_BUY: "1" })).toThrow("OPENCI_PARALLEL_REPOS needs");
  expect(() => createPump({ ...settings, stopFile: null }, db, source, { OPENCI_BUY: "1" })).toThrow("stop switch");
  const on = { ...settings, stopFile: "/nonexistent/STOP" };
  const mixed = "staging and production need separate dispatch repositories";
  expect(() => createPump(on, db, source, { OPENCI_BUY: "1", OPENCI_SPONSOR_BASE: "https://staging.example.test" })).toThrow(mixed);
  expect(() => createPump(on, db, source, { OPENCI_BUY: "1", OPENCI_DISPATCH_REPO: "openci-runs-staging" })).toThrow(mixed);
  expect(() => createPump(on, db, source, { OPENCI_BUY: "1", OPENCI_DISPATCH_REPO: "other" })).toThrow("invalid OPENCI_DISPATCH_REPO");
});

test("open and locked sessions are accepted with tier-named neutral runners; other tiers are refused", () => {
  const policy = spendPolicy({});
  const repo = { repo: DISPATCH_REPO, status: "active", private: false, connected_with: "github_app", conditions: { tier: "locked", max_usd_per_hour: 1.8 } };
  const job = (tier: string) => ({ id: 1, repo: DISPATCH_REPO, run_id: 2, github_job_id: 3, status: "done", tier, listing: "seller-box", seconds: 4, charged_uusd: 5 });
  const snap = marketSnapshot({ repos: [repo], jobs: [job("locked")] }, policy);
  expect(snap.connected).toBe(true);
  expect(snap.jobs[0]?.runner).toMatch(/^Locked-[0-9a-f]{6}$/);
  expect(snap.jobs[0]).toMatchObject({ providerListing: false, noCharge: false });
  expect(marketSnapshot({ repos: [], jobs: [job("open")] }, policy).jobs[0]?.runner).toMatch(/^Open-[0-9a-f]{6}$/);
  expect(() => marketSnapshot({ repos: [], jobs: [job("trusted")] }, policy)).toThrow("unexpected sponsor session");
  expect(marketSnapshot({ repos: [{ ...repo, conditions: { tier: "trusted", max_usd_per_hour: 1.8 } }], jobs: [] }, policy).connected).toBe(false);
});

test("marketSnapshot builds one listing map: provider boxes, lender devices, rates, and ignores malformed rows", () => {
  const policy = spendPolicy({});
  const runner = (over: Record<string, unknown>) => ({ slug: "box", provider: "provider-a", rate_uusd_per_sec: 2, ...over });
  const raw = {
    repos: [],
    runners: [
      runner({ slug: "provider-box", provider: "provider-a", rate_uusd_per_sec: 2 }),
      runner({ slug: "lender-box", provider: null, rate_uusd_per_sec: 3 }),
      runner({ slug: "empty-provider", provider: "", rate_uusd_per_sec: 1 }),
      runner({ slug: "no-rate", provider: "provider-a", rate_uusd_per_sec: "bad" }),
      null,
      { provider: "provider-a" },
      { slug: 7, provider: "provider-a" },
      { slug: "", provider: "provider-a" },
    ],
    jobs: [
      { id: 1, repo: DISPATCH_REPO, run_id: 2, github_job_id: 3, status: "done", tier: "open", listing: "provider-box", seconds: 2, charged_uusd: 4 },
      { id: 2, repo: DISPATCH_REPO, run_id: 2, github_job_id: 4, status: "done", tier: "open", listing: "lender-box", seconds: 2, charged_uusd: 4, no_charge: "device lost" },
    ],
  };
  const snap = marketSnapshot(raw, policy);
  expect([...snap.listings]).toEqual([
    ["provider-box", { provider: true, rate: 2 }],
    ["lender-box", { provider: false, rate: 3 }],
    ["empty-provider", { provider: false, rate: 1 }],
    ["no-rate", { provider: true, rate: null }],
  ]);
  expect(snap.jobs[0]).toMatchObject({ providerListing: true, noCharge: false, rate: 2, waiting: null });
  expect(snap.jobs[1]).toMatchObject({ providerListing: false, noCharge: true, rate: 3 });
  expect(JSON.stringify(snap.jobs)).not.toContain("provider-box");
  expect(JSON.stringify(snap.jobs)).not.toContain("lender-box");
});

test("the buyer API defaults to production and only accepts a bare https origin", () => {
  expect(sponsorBase({})).toBe("https://sponsor.example");
  expect(sponsorBase({ OPENCI_SPONSOR_BASE: "https://staging.example.test/" })).toBe("https://staging.example.test");
  for (const bad of ["http://staging.example.test", "https://u:p@staging.example.test", "https://staging.example.test/api", "https://staging.example.test?x=1", "staging"]) {
    expect(() => sponsorBase({ OPENCI_SPONSOR_BASE: bad })).toThrow("invalid OPENCI_SPONSOR_BASE");
  }
});

function fixture(options: { command?: string; biggerLabel?: string; computeSec?: number; userConcurrency?: number; find?: DispatchGitHub["find"]; queued?: boolean } = {}) {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const now = () => time;
  const limited = { ...settings, limits: { ...settings.limits, accountComputeSecPerDay: options.computeSec ?? settings.limits.accountComputeSecPerDay },
    ...(options.userConcurrency ? { userConcurrency: new Map([[1, options.userConcurrency]]) } : {}) };
  const store = new Store(db, limited, now);
  const user = store.upsertUser("example@local.test", 1);
  const repo = { id: 22, installationId: 77, fullName: "Example/kit", defaultBranch: "main" };
  store.enableRepo(repo, user);
  function enqueue(sha: string, command?: string) {
    const r = store.enqueue({ repo: store.getRepo(22)!, sha, pr: null, userId: user, command });
    if (!r.ok) throw new Error(r.message);
    return r.run.id;
  }
  const ledger = new SponsorLedger(db, store, now);
  const calls: string[] = [];
  const dispatched: Parameters<DispatchGitHub["dispatch"]>[0][] = [];
  const state = {
    paused: false, visible: true, visibleFor: null as ((t: { sha: string }) => Promise<boolean>) | null,
    lost: false, workflow: null as DispatchInfo | null,
    findError: false, findThrows: null as Error | null, lookupCalls: 0, lookupError: false, marketError: false, cancelError: false, stopError: false,
    logs: [] as string[], orders: new Map<string, Record<string, unknown>>(), orderError: null as boolean | Error | null,
    orderCalls: 0, orderIds: [] as string[], orderGate: null as null | (() => Promise<void>), marketGate: null as null | (() => Promise<void>),
    unlisted: [] as Record<string, unknown>[],
    market: {
      jobs: [] as Record<string, unknown>[],
      runners: [listing(), { slug: "supplier-private", provider: "provider-a" }] as Record<string, unknown>[],
      repos: [{ repo: DISPATCH_REPO, status: "active", private: false, connected_with: "github_app",
        conditions: { tier: "open", max_usd_per_hour: 1.8 } }],
    },
  };
  const policy = spendPolicy({});
  const partners: ConstructorParameters<typeof Pump>[1] = {
    buyer: {
      policy, market: async () => {
        if (state.marketGate) await state.marketGate();
        if (state.marketError) throw new Error("sponsor unavailable");
        return marketSnapshot(state.market, policy);
      },
      // As the real one: an order that is no longer listed can still be read by its number.
      order: async (id, listings) => {
        state.orderCalls += 1;
        state.orderIds.push(String(id));
        if (state.orderGate) await state.orderGate();
        if (state.orderError === true) throw new Error("sponsor unavailable");
        if (state.orderError) throw state.orderError;
        const raw = state.orders.get(String(id)) ?? state.unlisted.find(j => Number(j.id) === id);
        if (!raw) return null;
        return marketSnapshot({ ...state.market, jobs: [raw] }, policy).jobs.find(j => String(j.id) === String(id)) ?? null;
      },
      stop: async id => { calls.push(`stop:${id}`); if (state.stopError) throw new Error("stop failed"); },
    },
    github: {
      dispatch: async input => { calls.push(input.runId); dispatched.push(input); if (state.lost) throw new Error("lost"); return true; },
      lookup: async () => {
        state.lookupCalls += 1;
        if (state.lookupError) throw new Error("GitHub unreachable");
        return {
          find: options.find ?? (async () => {
            if (state.findThrows) throw state.findThrows;
            if (state.findError) throw new Error("GitHub unreachable");
            // As the real lookup: a log comes from a report, whose verdict is the conclusion unless the test says otherwise.
            const flow = state.workflow, verdict = flow?.conclusion;
            return flow?.log !== undefined && !("reported" in flow) && (verdict === "passed" || verdict === "failed" || verdict === "error") ? { ...flow, reported: verdict } : flow;
          }),
        };
      },
      cancel: async id => { calls.push(`cancel:${id}`); if (state.cancelError) throw new Error("cancel failed"); },
    },
    visible: async t => state.visibleFor ? state.visibleFor(t) : state.visible,
    stopped: () => state.paused,
    biggerLabel: options.biggerLabel ?? null,
    log: (message) => state.logs.push(message),
  };
  const pump = new Pump(ledger, partners, now);
  const id = options.queued === false ? "" : enqueue("a".repeat(40), options.command);
  const list = () => decorateRuns(db, store.list(user), time);
  const live = () => activity(db, time);
  const order = (runId: string) => db
    .query<{ state: string; order_id: string | null; gh_run: number | null; gh_job: number | null; requested_at: number | null; reserved: number | null; charged_uusd: number | null; seller_uusd: number | null; finished_at: number | null; seconds: number | null; ended_at: number | null; tests_ran: number; disk_billed: number; bigger: number }, [string]>(
      "SELECT state, order_id, gh_run, gh_job, requested_at, reserved, charged_uusd, seller_uusd, finished_at, seconds, ended_at, tests_ran, disk_billed, bigger FROM sponsor_orders WHERE run_id = ?")
    .get(runId);
  const job = {
    repo: DISPATCH_REPO, id: "16", run_id: "40", github_job_id: "41", listing: "supplier-private",
    status: "running", tier: "open", seconds: 0, charged_uusd: 0, runner_started_at: time,
  };
  return { id, calls, dispatched, state, policy, reserve: RESERVED, pump, partners, job, list, live, order, enqueue, db, store, ledger, repo, user,
    now: () => time, advance: (ms: number) => { time += ms; } };
}

type Fixture = ReturnType<typeof fixture>;

const orderTestsRan = (f: Fixture) => f.db.query<{ tests_ran: number | null }, [string]>(
  "SELECT tests_ran FROM sponsor_orders WHERE run_id = ?").get(f.id)?.tests_ran;

async function settleError(f: Fixture, workflow: Partial<DispatchInfo>, seconds = 41) {
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(seconds * 1000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "error", ...workflow };
  f.state.market.jobs = [{ ...f.job, status: "done", seconds, runner_ended_at: f.job.runner_started_at + seconds * 1000,
    conclusion: "success", charged_uusd: seconds, seller_earning_uusd: 0 }];
  await f.pump.tick();
}

async function observeAndSettleRecord(f: Fixture, record: Record<string, unknown>) {
  f.policy.daily = f.reserve;
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, seconds: 0, seller_earning_uusd: 0, ...record }];
  f.advance(5_000);
  await f.pump.tick();
}

async function nextRunOutcome(f: Fixture) {
  f.state.workflow = null;
  f.state.market.jobs = [];
  const next = f.enqueue("b".repeat(40));
  await f.pump.tick();
  return next;
}

let seedSha = 0;
function seedClosedOrder(f: Fixture, over: {
  orderId?: string | null; ghRun?: number | null; ghJob?: number | null; charged?: number | null;
  requestedAt?: number; finishedAt?: number; seconds?: number;
} = {}) {
  seedSha += 1;
  const runId = f.enqueue(seedSha.toString(16).padStart(40, "0"));
  const requestedAt = over.requestedAt ?? f.now();
  const finishedAt = over.finishedAt ?? f.now();
  f.db.query("UPDATE runs SET status='passed', finished_at=?, log=? WHERE id=?").run(finishedAt, "ok\n", runId);
  f.db.query(`INSERT INTO sponsor_orders(run_id, order_id, gh_run, gh_job, state, requested_at, finished_at, charged_uusd, reserved, seconds)
    VALUES (?, ?, ?, ?, 'closed', ?, ?, ?, ?, ?)`).run(runId, over.orderId ?? null, over.ghRun ?? null, over.ghJob ?? null,
    requestedAt, finishedAt, over.charged === undefined ? null : over.charged, f.reserve, over.seconds ?? 41);
  return runId;
}

const finalJob = (f: Fixture, over: Record<string, unknown> = {}) => ({
  ...f.job, status: "done", seconds: 30, runner_ended_at: f.job.runner_started_at + 30_000,
  conclusion: "success", charged_uusd: 60, seller_earning_uusd: 50, ...over,
});

test("provider confirmation, not dispatch, starts the clock and publishes a neutral runner", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, github_job_id: 52 }];
  await f.pump.tick();
  expect(f.live().recent).toEqual([]);
  expect(f.list()[0]!.status).toBe("queued");
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(14_000);
  await f.pump.tick();
  expect(f.live()).toMatchObject({ runningNow: 1, secondsToday: 14 });
  expect(JSON.stringify(f.live())).not.toContain("supplier-private");
  f.state.workflow = { ...f.state.workflow, status: "completed", conclusion: "passed", log: "ok" };
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 14, runner_ended_at: f.job.runner_started_at + 14000,
    conclusion: "success", charged_uusd: 70, seller_earning_uusd: 56 }];
  await f.pump.tick();
  expect(f.list()[0]).toMatchObject({ status: "passed", execution: { provider: "openci", seconds: 14 } });
  expect(f.live()).toMatchObject({ runningNow: 0, secondsToday: 14 });
  f.state.visible = false;
  f.advance(70_000);
  await f.pump.refresh();
  expect(f.live().recent).toEqual([]);
  expect(f.calls).toEqual([f.id]);
  f.state.visible = true;
  f.policy.daily = f.reserve + 69;
  f.advance(1);
  f.enqueue("b".repeat(40));
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  expect(f.list()[0]).toMatchObject({ status: "queued", startsLimited: true });
  // The next UTC day, before the run has waited for a whole day itself.
  f.advance(DAY_MS - 60_000);
  await f.pump.tick();
  expect(f.calls).toHaveLength(2);
});

test("the stop switch set during the token mint stops the dispatch POST and releases the reservation; clearing it dispatches once", async () => {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const store = new Store(db, settings, () => time);
  const user = store.upsertUser("example@local.test", 1);
  store.enableRepo({ id: 22, installationId: 77, fullName: "Example/kit", defaultBranch: "main" }, user);
  const r = store.enqueue({ repo: store.getRepo(22)!, sha: "a".repeat(40), pr: null, userId: user });
  if (!r.ok) throw new Error(r.message);
  const ledger = new SponsorLedger(db, store, () => time);
  const policy = spendPolicy({});
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" },
  });
  let paused = false;
  let gateFirstToken = true;
  let releaseToken!: () => void;
  const tokenGate = new Promise<void>(resolve => { releaseToken = resolve; });
  let reachedToken!: () => void;
  const atToken = new Promise<void>(resolve => { reachedToken = resolve; });
  const requests: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${url.replace("https://api.github.com", "")}`);
    if (url.endsWith("/access_tokens")) {
      if (gateFirstToken) {
        gateFirstToken = false;
        paused = true;
        reachedToken();
        await tokenGate;
      }
      return Response.json({ token: "ghs_token", repositories: [{ full_name: "openci-network/openci-runs" }] }, { status: 201 });
    }
    if (url.endsWith("/actions/workflows/ci.yml/dispatches")) return new Response(null, { status: 204 });
    if (url.includes("/actions/workflows/ci.yml/runs")) return Response.json({ workflow_runs: [] });
    return Response.json({ message: "unrouted" }, { status: 404 });
  }) as typeof fetch;
  const dispatcher = new DispatchGitHub({ appId: "123", installationId: 7, privateKey, fetchFn });
  const market = () => marketSnapshot({
    jobs: [], runners: [listing()],
    repos: [{ repo: DISPATCH_REPO, status: "active", private: false, connected_with: "github_app", conditions: { tier: "open", max_usd_per_hour: 1.8 } }],
  }, policy);
  const pump = new Pump(ledger, {
    github: dispatcher,
    buyer: { policy, market: async () => market(), order: async () => null, stop: async () => {} },
    visible: async () => true,
    stopped: () => paused,
  }, () => time);
  const order = () => db.query("SELECT state, requested_at, reserved, finished_at FROM sponsor_orders WHERE run_id = ?").get(r.run.id);
  const tick = pump.tick();
  await atToken;
  expect(paused).toBe(true);
  releaseToken();
  await tick;
  // Zero dispatch POSTs and no reserved/dispatching order; the run stays queued for the next tick after the switch clears.
  expect(requests).toEqual(["POST /app/installations/7/access_tokens"]);
  expect(order()).toEqual({ state: "waiting", requested_at: null, reserved: 0, finished_at: null });
  expect(db.query("SELECT status FROM runs WHERE id = ?").get(r.run.id)).toEqual({ status: "queued" });
  expect(dailySpend(db, time)).toBe(0);
  paused = false;
  await pump.tick();
  expect(requests).toEqual(["POST /app/installations/7/access_tokens", "POST /app/installations/7/access_tokens", "POST /repos/openci-network/openci-runs/actions/workflows/ci.yml/dispatches"]);
  expect(order()).toMatchObject({ state: "dispatching", reserved: RESERVED, finished_at: null });
  expect(db.query("SELECT status FROM runs WHERE id = ?").get(r.run.id)).toEqual({ status: "queued" });
  await pump.tick();
  expect(requests.filter(line => line.endsWith("/dispatches"))).toHaveLength(1);
  expect(order()).toMatchObject({ state: "dispatching", reserved: RESERVED, finished_at: null });
});

test("a run cancelled during the token mint gets no dispatch POST and releases the reservation", async () => {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const store = new Store(db, settings, () => time);
  const user = store.upsertUser("example@local.test", 1);
  store.enableRepo({ id: 22, installationId: 77, fullName: "Example/kit", defaultBranch: "main" }, user);
  const r = store.enqueue({ repo: store.getRepo(22)!, sha: "a".repeat(40), pr: 5, userId: user });
  if (!r.ok) throw new Error(r.message);
  const ledger = new SponsorLedger(db, store, () => time);
  const policy = spendPolicy({});
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" },
  });
  let releaseToken!: () => void;
  const tokenGate = new Promise<void>(resolve => { releaseToken = resolve; });
  let reachedToken!: () => void;
  const atToken = new Promise<void>(resolve => { reachedToken = resolve; });
  const requests: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${url.replace("https://api.github.com", "")}`);
    if (url.endsWith("/access_tokens")) {
      reachedToken();
      await tokenGate;
      return Response.json({ token: "ghs_token", repositories: [{ full_name: "openci-network/openci-runs" }] }, { status: 201 });
    }
    if (url.endsWith("/actions/workflows/ci.yml/dispatches")) return new Response(null, { status: 204 });
    if (url.includes("/actions/workflows/ci.yml/runs")) return Response.json({ workflow_runs: [] });
    return Response.json({ message: "unrouted" }, { status: 404 });
  }) as typeof fetch;
  const dispatcher = new DispatchGitHub({ appId: "123", installationId: 7, privateKey, fetchFn });
  const market = () => marketSnapshot({
    jobs: [], runners: [listing()],
    repos: [{ repo: DISPATCH_REPO, status: "active", private: false, connected_with: "github_app", conditions: { tier: "open", max_usd_per_hour: 1.8 } }],
  }, policy);
  const pump = new Pump(ledger, {
    github: dispatcher,
    buyer: { policy, market: async () => market(), order: async () => null, stop: async () => {} },
    visible: async () => true,
    stopped: () => false,
  }, () => time);
  const order = () => db.query("SELECT state, requested_at, reserved, finished_at FROM sponsor_orders WHERE run_id = ?").get(r.run.id);
  const tick = pump.tick();
  await atToken;
  store.cancelPr(22, 5, "delivery-1");
  releaseToken();
  await tick;
  expect(requests).toEqual(["POST /app/installations/7/access_tokens"]);
  expect(order()).toEqual({ state: "waiting", requested_at: null, reserved: 0, finished_at: null });
  expect(db.query("SELECT status FROM runs WHERE id = ?").get(r.run.id)).toEqual({ status: "cancelled" });
  expect(dailySpend(db, time)).toBe(0);
  await pump.tick();
  expect(requests.filter(line => line.endsWith("/dispatches"))).toHaveLength(0);
});

test("tests that produced a verdict stay billable when the run is recorded as an OpenCI error", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "queued", runner_started_at: null }];
  await f.pump.tick();
  f.advance(90_000);
  const started = { ...f.job, runner_started_at: f.job.runner_started_at + 90_000 };
  f.state.market.jobs = [started];
  await f.pump.tick();
  f.advance(41_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  f.state.market.jobs = [{ ...started, status: "failed", seconds: 41, runner_ended_at: started.runner_started_at + 41_000,
    conclusion: "failure", charged_uusd: 41, seller_earning_uusd: 0 }];
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("error");
  expect(f.store.credit(f.user)).toMatchObject({ spent: 41, balance: -41 });
});

const DISK_NOTE = "[openci-runner] no supported test layout: needs a bigger runner (the disk filled up on this one)\n";

/** Runs the oldest queued run to the end on workflow `n` with this report. */
async function finishRun(f: Fixture, n: number, conclusion: "passed" | "failed" | "error", log: string) {
  f.state.workflow = null;
  f.state.market.jobs = [];
  await f.pump.tick();
  const job = { ...f.job, id: String(n), run_id: String(n), github_job_id: String(n + 1), runner_started_at: f.now() };
  f.state.workflow = { runId: n, jobId: n + 1, status: "in_progress", conclusion: null };
  f.state.market.jobs = [job];
  await f.pump.tick();
  f.advance(30_000);
  f.state.workflow = { runId: n, jobId: n + 1, status: "completed", conclusion, log };
  f.state.market.jobs = [{ ...job, status: "done", seconds: 30, runner_ended_at: f.now(), conclusion: conclusion === "passed" ? "success" : "failure", charged_uusd: 30 }];
  await f.pump.tick();
}

test("a disk-shortage run is free and retries once on a bigger runner, where only a finished test run is billed", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await finishRun(f, 40, "error", `error: failed to extract package\n${DISK_NOTE}`);
  expect(f.list().map((r) => r.status).sort()).toEqual(["error", "queued"]);
  expect(f.order(f.id)).toMatchObject({ state: "closed", charged_uusd: 30, finished_at: f.now(), bigger: 0, disk_billed: 0 });
  expect(f.store.credit(f.user).spent).toBe(0);
  const retryId = f.list().find((r) => r.id !== f.id)!.id;
  expect(f.list().find((r) => r.id === f.id)?.billedSeconds).toBeUndefined();
  expect(f.list().find((r) => r.id === f.id)?.biggerNext).toBe(true);

  // The bigger-runner retry also runs out of disk: free again, and no further retry.
  await finishRun(f, 50, "error", DISK_NOTE);
  expect(f.dispatched.map((d) => [d.sha, d.commandB64, d.runnerLabel])).toEqual([["a".repeat(40), btoa("make test"), ""], ["a".repeat(40), btoa("make test"), "big-disk"]]);
  expect(f.list().map((r) => r.status)).toEqual(["error", "error"]);
  expect(f.order(retryId)).toMatchObject({ bigger: 1, disk_billed: 0, tests_ran: 0 });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.list().find((r) => r.id === retryId)).toMatchObject({ status: "error" });
  expect(f.list().find(r => r.id === retryId)?.billedSeconds).toBeUndefined();
  expect(f.list().find((r) => r.id === f.id)?.billedSeconds).toBeUndefined();
  expect(f.live().recent.some((r) => r.billedSeconds)).toBe(false);

  // A later run of the repository starts on the bigger runner; passing or failing tests is billed normally.
  f.enqueue("b".repeat(40));
  await finishRun(f, 60, "passed", "ok");
  expect(f.dispatched.at(-1)).toMatchObject({ sha: "b".repeat(40), runnerLabel: "big-disk" });
  expect(f.store.credit(f.user).spent).toBe(30);
});

test("a closed first order keeps its result and charge against a late retry or settlement; the second order settles normally", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await finishRun(f, 40, "error", DISK_NOTE);
  const firstTicket = f.db.query<Ticket, [string]>(`SELECT r.id,r.user_id,r.repo,r.repo_id,r.sha,r.status,r.command,
    o.requested_at,o.timeout_sec,o.started_at,o.gh_run,o.gh_job,o.order_id,o.state,o.bigger,o.not_public
    FROM runs r LEFT JOIN sponsor_orders o ON o.run_id=r.id WHERE r.id=?`).get(f.id)!;
  const closed = () => f.db.query<{ state: string; finished_at: number; seconds: number; charged_uusd: number; tests_ran: number; disk_billed: number; needs_bigger: number; bigger: number }, [string]>(
    "SELECT state, finished_at, seconds, charged_uusd, tests_ran, disk_billed, needs_bigger, bigger FROM sponsor_orders WHERE run_id = ?").get(f.id);
  const before = closed();
  expect(before).toMatchObject({ state: "closed", charged_uusd: 30, tests_ran: 0, disk_billed: 0, needs_bigger: 1, bigger: 0 });
  const runsBefore = f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n;
  f.advance(5_000);
  // A late second instance with different provider seconds/charge and a passing verdict must not rewrite the closed first order.
  f.ledger.observe(firstTicket, { id: 16, run: 40, job: 41, state: "done", conclusion: "success", runner: "Open-abcdef",
    start: f.job.runner_started_at, end: f.now(), seconds: 30, charged: 60, seller: 0, waiting: null, rate: null, providerListing: false, noCharge: false });
  expect(f.ledger.finish(firstTicket, "passed", "late report", f.now(), true)).toBe(0);
  // A late disk report must not queue another retry or touch the closed first order.
  expect(f.ledger.retryBigger(firstTicket, DISK_NOTE, f.now())).toBe(false);
  expect(closed()).toEqual(before);
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(runsBefore);
  expect(f.list().find((r) => r.id === f.id)).toMatchObject({ status: "error" });
  expect(f.store.credit(f.user).spent).toBe(0);
  // The queued second order still settles normally on the bigger runner, and running out of disk there is free too.
  const retryId = f.list().find((r) => r.id !== f.id)!.id;
  await finishRun(f, 50, "error", DISK_NOTE);
  expect(f.order(retryId)).toMatchObject({ state: "closed", bigger: 1, disk_billed: 0, tests_ran: 0 });
  expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
  expect(closed()).toEqual(before);
});

test("a bigger-runner retry that fails tests is billed for the time it used", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await finishRun(f, 40, "error", DISK_NOTE);
  const retryId = f.list().find((r) => r.id !== f.id)!.id;
  await finishRun(f, 50, "failed", "not ok 1 - failing test\n");
  expect(f.list().find((r) => r.id === retryId)).toMatchObject({ status: "failed" });
  expect(f.order(retryId)).toMatchObject({ bigger: 1, tests_ran: 1, disk_billed: 0 });
  expect(f.store.credit(f.user).spent).toBe(30);
});

test("our-side errors on a bigger runner are free, and so is a repository already on the bigger runner when disk runs out", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await finishRun(f, 40, "error", DISK_NOTE);
  const retryId = f.list().find((r) => r.id !== f.id)!.id;
  // A signed report that is not a disk shortage (runner-side setup failure) is our error: not charged.
  await finishRun(f, 50, "error", "[openci-runner] sandbox setup failed\n");
  expect(f.list().find((r) => r.id === retryId)).toMatchObject({ status: "error" });
  expect(f.list().find((r) => r.id === retryId)?.billedSeconds).toBeUndefined();
  expect(f.store.credit(f.user).spent).toBe(0);
  // The repository stays on the bigger runner: a disk shortage there is free.
  f.enqueue("b".repeat(40));
  await finishRun(f, 60, "error", DISK_NOTE);
  expect(f.dispatched.at(-1)).toMatchObject({ sha: "b".repeat(40), runnerLabel: "big-disk" });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a bigger-runner placement failure is not charged", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await finishRun(f, 40, "error", DISK_NOTE);
  const retryId = f.list().find((r) => r.id !== f.id)!.id;
  // Next tick dispatches the queued retry; then the provider reports a refused placement (no runner started).
  f.state.workflow = null;
  f.state.market.jobs = [];
  await f.pump.tick();
  expect(f.dispatched.at(-1)?.runnerLabel).toBe("big-disk");
  f.state.workflow = { runId: 50, jobId: 51, status: "completed", conclusion: "failure" };
  f.state.market.jobs = [{ ...f.job, id: "50", run_id: "50", github_job_id: "51", status: "refused", runner_started_at: null, seconds: 0, charged_uusd: 0 }];
  await f.pump.tick();
  expect(f.list().find((r) => r.id === retryId)).toMatchObject({ status: "error" });
  expect(f.list().find((r) => r.id === retryId)?.billedSeconds).toBeUndefined();
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("of concurrent runs that run out of disk, one is retried on the bigger runner and none is charged", async () => {
  const flows = new Map<string, DispatchInfo>();
  const f = fixture({ command: "make test", biggerLabel: "big-disk", userConcurrency: 2, find: async id => flows.get(id) ?? null });
  const otherId = f.enqueue("b".repeat(40), "make test");
  await f.pump.tick();
  expect(f.dispatched.map((d) => d.runnerLabel)).toEqual(["", ""]);
  const jobA = { ...f.job, id: "16", run_id: "40", github_job_id: "41", runner_started_at: f.now() };
  const jobB = { ...f.job, id: "17", run_id: "50", github_job_id: "51", runner_started_at: f.now() };
  flows.set(f.id, { runId: 40, jobId: 41, status: "in_progress", conclusion: null });
  flows.set(otherId, { runId: 50, jobId: 51, status: "in_progress", conclusion: null });
  f.state.market.jobs = [jobA, jobB];
  await f.pump.tick();
  f.advance(30_000);
  flows.set(f.id, { runId: 40, jobId: 41, status: "completed", conclusion: "error", log: DISK_NOTE });
  flows.set(otherId, { runId: 50, jobId: 51, status: "completed", conclusion: "error", log: DISK_NOTE });
  f.state.market.jobs = [
    { ...jobA, status: "done", seconds: 30, runner_ended_at: f.now(), conclusion: "failure", charged_uusd: 30 },
    { ...jobB, status: "done", seconds: 30, runner_ended_at: f.now(), conclusion: "failure", charged_uusd: 30 },
  ];
  await f.pump.tick();
  // Both ran out of disk on the normal runner. The first queues the one retry of the repository.
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.list().filter((r) => r.status === "error").length).toBe(2);
  const retryId = f.list().find((r) => r.id !== f.id && r.id !== otherId)!.id;
  expect(f.list().find((r) => r.id === retryId)?.status).toBe("queued");
  expect(f.dispatched.at(-1)?.runnerLabel).toBe("big-disk");
  // The retry went out on the bigger runner, and its own disk shortage is free as well.
  const jobR = { ...f.job, id: "18", run_id: "60", github_job_id: "61", runner_started_at: f.now() };
  flows.set(retryId, { runId: 60, jobId: 61, status: "in_progress", conclusion: null });
  f.state.market.jobs = [jobR];
  await f.pump.tick();
  f.advance(30_000);
  flows.set(retryId, { runId: 60, jobId: 61, status: "completed", conclusion: "error", log: DISK_NOTE });
  f.state.market.jobs = [{ ...jobR, status: "done", seconds: 30, runner_ended_at: f.now(), conclusion: "failure", charged_uusd: 30 }];
  await f.pump.tick();
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.list().find((r) => r.id === retryId)).toMatchObject({ status: "error" });
});

test("disk shortage is read only from the runner's own note, and never from a non-error report", () => {
  expect(isDiskShortage("error", DISK_NOTE)).toBe(true);
  expect(isDiskShortage("error", `[openci-runner] ${DISK_FILLED}\n`)).toBe(true);
  expect(isDiskShortage("error", `[openci-runner] ${tooLittleDisk(3 * 1024 ** 3, 1024 ** 3)}\n`)).toBe(true);
  expect(isDiskShortage("failed", DISK_NOTE)).toBe(false);
  expect(isDiskShortage("error", `${DISK_NOTE}[openci-runner] sandbox setup failed\n`)).toBe(false);
  expect(isDiskShortage("error", "[openci-runner] no supported test layout: needs a bigger runner (the build ran out of memory on this one)\n")).toBe(false);
});

test("only the runner's own disk note asks for a retry, and only when a bigger runner is configured", async () => {
  for (const [biggerLabel, conclusion, log] of [
    [undefined, "error", DISK_NOTE],
    ["big-disk", "failed", DISK_NOTE],
    ["big-disk", "error", "[openci-runner] no supported test layout: needs a bigger runner (the build ran out of memory on this one)\n"],
  ] as const) {
    const f = fixture({ biggerLabel });
    await finishRun(f, 40, conclusion, log);
    expect(f.list().map((r) => r.status)).toEqual([conclusion]);
    expect(f.list()[0]?.biggerNext).toBeUndefined();
  }
});

test("a cancel, a disabled repository or a deleted account during sync never queues a retry", async () => {
  for (const action of ["cancel", "disable", "delete"] as const) {
    let f!: Fixture;
    let once = false;
    f = fixture({ command: "make test", biggerLabel: "big-disk", find: async () => {
      if (!once && f.state.workflow?.status === "completed") {
        once = true;
        if (action === "cancel") f.db.query("UPDATE runs SET status='cancelled', finished_at=? WHERE id=?").run(f.now(), f.id);
        else if (action === "disable") f.store.disableRepos([22]);
        else f.store.deleteUser(f.user);
      }
      return f.state.workflow;
    }});
    await f.pump.tick();
    f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
    f.state.market.jobs = [{ ...f.job, github_job_id: 41 }];
    await f.pump.tick();
    f.advance(30_000);
    f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "error", log: DISK_NOTE };
    f.state.market.jobs = [{ ...f.job, status: "done", seconds: 30, runner_ended_at: f.now(), conclusion: "failure", charged_uusd: 30 }];
    await f.pump.tick();
    expect(f.db.query<{ status: string }, []>("SELECT status FROM runs ORDER BY created_at").all().map((r) => r.status)).toEqual(["cancelled"]);
    expect(f.dispatched).toHaveLength(1);
    expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM sponsor_orders WHERE needs_bigger = 1").get()!.n).toBe(0);
  }
});

// #452 회귀: 저장소를 켠 계정이 삭제되어도 그 저장소의 다른 사용자 유료 주문은 disableRepos 와 같이 취소·정산된다.
test("disabling a repository and deleting the account that enabled it cancel another user's run and settle its order the same way", async () => {
  const outcomes: unknown[] = [];
  for (const action of ["disable", "delete"] as const) {
    const f = fixture();
    const owner = f.store.upsertUser("owner2@local.test", 2);
    f.store.enableRepo({ id: 22, installationId: 77, fullName: "Example/kit", defaultBranch: "main" }, owner);
    await f.pump.tick();
    f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
    f.state.market.jobs = [f.job];
    f.advance(30_000);
    await f.pump.tick();
    if (action === "disable") f.store.disableRepos([22]);
    else f.store.deleteUser(owner);
    expect(f.db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(f.id)).toEqual({ status: "cancelled" });
    await f.pump.tick();
    const cancels = f.calls.filter((call) => call.startsWith("cancel:") || call.startsWith("stop:"));
    expect(cancels).toEqual(["cancel:40"]);
    f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled" };
    f.state.market.jobs = [{ ...f.job, status: "done", seconds: 30, runner_ended_at: f.now(), charged_uusd: 30 }];
    await f.pump.tick();
    const closed = f.db.query<{ state: string; seconds: number | null; charged_uusd: number | null; finished_at: number | null }, [string]>(
      "SELECT state, seconds, charged_uusd, finished_at FROM sponsor_orders WHERE run_id = ?").get(f.id);
    expect(closed).toEqual({ state: "closed", seconds: 30, charged_uusd: 30, finished_at: f.now() });
    expect(f.db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(f.id)).toEqual({ status: "cancelled" });
    outcomes.push({ cancels: f.calls.filter((call) => call.startsWith("cancel:") || call.startsWith("stop:")), closed });
  }
  expect(outcomes[0]).toEqual(outcomes[1]);
});

// GitHub 는 job 을 다른 주문의 러너에 줄 수 있다. 취소한 run 의 주문을 정지하면 그 기기에서 돌던 남의 job 이 죽는다.
test("a cancelled run cancels only its GitHub workflow and leaves its sponsor order to end by itself, until the job limit", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.db.query("UPDATE runs SET status='cancelled', finished_at=? WHERE id=?").run(f.now(), f.id);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40"]);
  // The runner took another job, so the order is still running after its own workflow ended: it stays open and is not stopped.
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled" };
  f.advance(300_000);
  await f.pump.tick();
  expect(f.calls.some((call) => call.startsWith("stop:"))).toBe(false);
  expect(f.ledger.pending()).toHaveLength(1);
  f.advance(settings.jobTimeoutSec * 1000);
  await f.pump.tick();
  expect(f.calls).toContain("stop:16");
});

test("a repeated disk report from a second server cannot queue a second retry", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, github_job_id: 41 }];
  await f.pump.tick();
  const stale = f.ledger.pending()[0]!;
  f.advance(30_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "error", log: DISK_NOTE };
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 30, runner_ended_at: f.now(), conclusion: "failure", charged_uusd: 30 }];
  await f.pump.tick();
  expect(f.ledger.retryBigger(stale, DISK_NOTE, f.now())).toBe(false);
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(2);
  expect(f.list().filter((r) => r.status === "queued")).toHaveLength(1);
});

test("a retried run dispatched while the label was unset is not retried again when the label returns", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await finishRun(f, 40, "error", DISK_NOTE);
  f.state.workflow = null;
  f.state.market.jobs = [];
  await f.pump.tick();
  expect(f.dispatched.at(-1)!.runnerLabel).toBe("big-disk");
  const retryId = f.dispatched.at(-1)!.runId;
  f.db.query("UPDATE sponsor_orders SET bigger=0 WHERE run_id=?").run(retryId);
  const job = { ...f.job, id: "50", run_id: "50", github_job_id: "51", runner_started_at: f.now() };
  f.state.workflow = { runId: 50, jobId: 51, status: "in_progress", conclusion: null };
  f.state.market.jobs = [job];
  await f.pump.tick();
  f.advance(30_000);
  f.state.workflow = { runId: 50, jobId: 51, status: "completed", conclusion: "error", log: DISK_NOTE };
  f.state.market.jobs = [{ ...job, status: "done", seconds: 30, runner_ended_at: f.now(), conclusion: "failure", charged_uusd: 30 }];
  await f.pump.tick();
  expect(f.list().map((r) => r.status).sort()).toEqual(["error", "error"]);
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(2);
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a disk-shortage report with a missing provider end retries once on the bigger runner after the end wait", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(400_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "error", log: DISK_NOTE };
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 30, runner_ended_at: null, conclusion: "success", charged_uusd: 30 }];
  await f.pump.tick();
  expect(f.list().find(r => r.id === f.id)).toMatchObject({ status: "error" });
  expect(f.db.query<{ log: string | null }, [string]>("SELECT log FROM runs WHERE id = ?").get(f.id)?.log).toContain("needs a bigger runner");
  expect(f.order(f.id)).toMatchObject({ state: "closed", disk_billed: 0, tests_ran: 0, bigger: 0 });
  expect(f.db.query<{ seconds: number; needs_bigger: number }, [string]>("SELECT seconds, needs_bigger FROM sponsor_orders WHERE run_id = ?").get(f.id))
    .toEqual({ seconds: 30, needs_bigger: 1 });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.list().find(r => r.id !== f.id)).toMatchObject({ status: "queued" });
  expect(f.dispatched.map(d => d.runnerLabel)).toEqual(["", "big-disk"]);
  expect(f.db.query("SELECT bigger, state FROM sponsor_orders o JOIN runs r ON r.id=o.run_id WHERE r.id <> ?").get(f.id))
    .toEqual({ bigger: 1, state: "dispatching" });
});

test("a bigger-runner disk-shortage report with a missing provider end is closed after the end wait, free", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await finishRun(f, 40, "error", DISK_NOTE);
  const retryId = f.list().find(r => r.id !== f.id)!.id;
  const retryJob = { ...f.job, id: "50", run_id: "50", github_job_id: "51", runner_started_at: f.now() };
  f.state.workflow = { runId: 50, jobId: 51, status: "in_progress", conclusion: null };
  f.state.market.jobs = [retryJob];
  await f.pump.tick();
  f.advance(400_000);
  f.state.workflow = { runId: 50, jobId: 51, status: "completed", conclusion: "error", log: DISK_NOTE };
  f.state.market.jobs = [{ ...retryJob, status: "done", seconds: 30, runner_ended_at: null, conclusion: "success", charged_uusd: 30 }];
  await f.pump.tick();
  expect(f.order(retryId)).toMatchObject({ state: "closed", bigger: 1, disk_billed: 0, tests_ran: 0 });
  expect(f.db.query<{ seconds: number }, [string]>("SELECT seconds FROM sponsor_orders WHERE run_id = ?").get(retryId)).toEqual({ seconds: 30 });
  expect(f.list().find(r => r.id === retryId)).toMatchObject({ status: "error" });
  expect(f.list().find(r => r.id === retryId)?.billedSeconds).toBeUndefined();
  expect(f.list().find(r => r.id === f.id)?.billedSeconds).toBeUndefined();
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("the bound settlement applies the disk-shortage policy only after cancellations confirm and queues one retry", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(LIMIT_MS + 360_000 + 1_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "error", log: DISK_NOTE };
  f.state.market.jobs = [{ ...f.job, status: "running", seconds: 30, runner_ended_at: null, conclusion: null, charged_uusd: 0 }];
  // The provider order is not terminal and both cancels fail: the first run may still be running, so no retry starts.
  f.state.cancelError = true;
  f.state.stopError = true;
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
  expect(f.db.query<{ needs_bigger: number }, [string]>("SELECT needs_bigger FROM sponsor_orders WHERE run_id = ?").get(f.id)).toEqual({ needs_bigger: 0 });
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  // Once both cancels are accepted the first run is settled free and the single retry goes out on the bigger runner.
  f.state.cancelError = false;
  f.state.stopError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.list().find(r => r.id === f.id)).toMatchObject({ status: "error" });
  expect(f.order(f.id)).toMatchObject({ state: "closed", disk_billed: 0, tests_ran: 0, bigger: 0 });
  expect(f.db.query<{ needs_bigger: number }, [string]>("SELECT needs_bigger FROM sponsor_orders WHERE run_id = ?").get(f.id)).toEqual({ needs_bigger: 1 });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(2);
  expect(f.dispatched.map(d => d.runnerLabel)).toEqual(["", "big-disk"]);
});

test("a disk-shortage report with a missing provider end at the bound settlement queues one free retry", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(LIMIT_MS + 360_000 + 1_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "error", log: DISK_NOTE };
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 30, runner_ended_at: null, conclusion: "success", charged_uusd: 30 }];
  await f.pump.tick();
  expect(f.list().find(r => r.id === f.id)).toMatchObject({ status: "error" });
  expect(f.order(f.id)).toMatchObject({ state: "closed", disk_billed: 0, tests_ran: 0 });
  expect(f.db.query<{ needs_bigger: number }, [string]>("SELECT needs_bigger FROM sponsor_orders WHERE run_id = ?").get(f.id)).toEqual({ needs_bigger: 1 });
  expect(f.list().find(r => r.id !== f.id)).toMatchObject({ status: "queued" });
  expect(f.dispatched.map(d => d.runnerLabel)).toEqual(["", "big-disk"]);
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a bigger-runner disk-shortage report at the bound settlement is free", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await finishRun(f, 40, "error", DISK_NOTE);
  const retryId = f.list().find(r => r.id !== f.id)!.id;
  const retryJob = { ...f.job, id: "50", run_id: "50", github_job_id: "51", runner_started_at: f.now() };
  f.state.workflow = { runId: 50, jobId: 51, status: "in_progress", conclusion: null };
  f.state.market.jobs = [retryJob];
  await f.pump.tick();
  f.advance(LIMIT_MS + 360_000 + 1_000);
  f.state.workflow = { runId: 50, jobId: 51, status: "completed", conclusion: "error", log: DISK_NOTE };
  f.state.market.jobs = [{ ...retryJob, status: "running", seconds: 30, runner_ended_at: null, conclusion: null, charged_uusd: 0 }];
  await f.pump.tick();
  expect(f.order(retryId)).toMatchObject({ state: "closed", bigger: 1, disk_billed: 0, tests_ran: 0 });
  expect(f.db.query<{ seconds: number }, [string]>("SELECT seconds FROM sponsor_orders WHERE run_id = ?").get(retryId)).toEqual({ seconds: 30 });
  expect(f.list().find(r => r.id === retryId)).toMatchObject({ status: "error" });
  expect(f.list().find(r => r.id === retryId)?.billedSeconds).toBeUndefined();
  expect(f.list().find(r => r.id === f.id)?.billedSeconds).toBeUndefined();
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a missing-end settlement without a signed disk report stays an unbilled error that keeps the runner's own words", async () => {
  const f = fixture({ command: "make test", biggerLabel: "big-disk" });
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(400_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "error", log: "[openci-runner] sandbox setup failed\n" };
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 30, runner_ended_at: null, conclusion: "success", charged_uusd: 30 }];
  await f.pump.tick();
  expect(f.list().find(r => r.id === f.id)).toMatchObject({ status: "error" });
  expect(f.db.query<{ log: string | null }, [string]>("SELECT log FROM runs WHERE id = ?").get(f.id)).toEqual({ log: "[openci-runner] sandbox setup failed\n" });
  expect(f.order(f.id)).toMatchObject({ state: "closed", disk_billed: 0 });
  expect(f.db.query<{ needs_bigger: number }, [string]>("SELECT needs_bigger FROM sponsor_orders WHERE run_id = ?").get(f.id)).toEqual({ needs_bigger: 0 });
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a malformed bigger runner label is refused at startup", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const source = {} as Parameters<typeof createPump>[2];
  const on = { ...settings, stopFile: "/nonexistent/STOP" };
  for (const label of ["Big Label", "bad_label", "-leading", "x".repeat(64)]) {
    expect(() => createPump(on, db, source, { OPENCI_BUY: "1", OPENCI_BIGGER_RUNNER_LABEL: label })).toThrow("invalid OPENCI_BIGGER_RUNNER_LABEL");
  }
});

test("an OpenCI error without a signed-off test verdict does not charge the user", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(41_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "error",
    log: "[openci-runner] source archive exceeds the download size cap\n" };
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 41, runner_ended_at: f.job.runner_started_at + 41_000,
    conclusion: "success", charged_uusd: 41, seller_earning_uusd: 0 }];
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("error");
  expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
});

test("a memory-limit error run stays gray and is free", async () => {
  const f = fixture();
  await settleError(f, { log: `[openci-runner] ${NEEDS_BIGGER}\n`, limit: "memory" });
  expect(f.list()[0]!.status).toBe("error");
  expect(f.store.dueChecks(10).find(c => c.id === f.id)).toMatchObject({ stage: "neutral" });
  expect(orderTestsRan(f)).toBe(0);
  expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
});

test("an error run without a runner-observed memory limit stays unbilled, whatever the log text says", async () => {
  for (const workflow of [
    { log: "[openci-runner] source archive exceeds the download size cap\n" },
    { log: `[openci-runner] ${NEEDS_BIGGER}\nout of memory\n` },
    { log: `[openci-runner] ${NO_NESTED_SANDBOX}\n` },
  ]) {
    const f = fixture();
    await settleError(f, workflow);
    expect(f.list()[0]!.status).toBe("error");
    expect(orderTestsRan(f)).toBe(0);
    expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
  }
});

test("a duplicate completion or repeated tick leaves a memory-limit run closed and free", async () => {
  const f = fixture();
  await settleError(f, { log: `[openci-runner] ${NEEDS_BIGGER}\n`, limit: "memory" });
  const row = () => f.db.query<{ status: string; finished_at: number | null; log: string | null }, [string]>(
    "SELECT status, finished_at, log FROM runs WHERE id = ?").get(f.id);
  const firstRow = row();
  const firstOrder = f.order(f.id);
  expect(firstRow).toMatchObject({ status: "error" });
  expect(orderTestsRan(f)).toBe(0);
  expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
  await f.pump.tick();
  await f.pump.tick();
  expect(row()).toEqual(firstRow);
  expect(f.order(f.id)).toEqual(firstOrder);
  expect(orderTestsRan(f)).toBe(0);
  expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
});

test("a red workflow job without a signed-off failed report ends neutral and unbilled; a signed-off failure stays failed", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const TOKEN = "ghs_installtokenvalue1234567890";
  const API = "https://api.github.com/repos/openci-network/openci-runs";
  const BLOB = "https://productionresultssa1.blob.core.windows.net/actions-results/job.log?sig=abc";
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const marker = (status: string, log: string) =>
    `OPENCI_REPORT:${Buffer.from(JSON.stringify({ status, log })).toString("base64")}`;
  // Real DispatchGitHub over a completed red job, wired into the Pump money path.
  const settle = async (logText: string) => {
    let title = "";
    const routes: Record<string, () => Response> = {
      "POST https://api.github.com/app/installations/7/access_tokens": () =>
        json({ token: TOKEN, repositories: [{ full_name: "openci-network/openci-runs" }] }, 201),
      [`GET ${API}/actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=main&exclude_pull_requests=true&per_page=50`]: () => json({
        workflow_runs: [{ id: 40, display_title: title, event: "workflow_dispatch", head_branch: "main", run_attempt: 1,
          status: "completed", conclusion: "failure", repository: { full_name: "openci-network/openci-runs" } }],
      }),
      [`GET ${API}/actions/runs/40/attempts/1/jobs?per_page=100`]: () => json({
        jobs: [{ id: 41, name: "OpenCI", run_id: 40, run_attempt: 1, status: "completed", conclusion: "failure" }],
      }),
      [`GET ${API}/actions/jobs/41/logs`]: () => new Response(null, { status: 302, headers: { Location: BLOB } }),
      [`GET ${BLOB}`]: () => new Response(logText, { status: 200 }),
    };
    const dispatcher = new DispatchGitHub({
      appId: "123", installationId: 7, privateKey,
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) =>
        (routes[`${init?.method ?? "GET"} ${String(input)}`] ?? (() => json({ message: "unrouted" }, 404)))()) as typeof fetch,
    });
    const f = fixture({ find: id => dispatcher.find(id) });
    title = `OpenCI ${f.id}`;
    await f.pump.tick();
    expect(f.calls).toEqual([f.id]);
    f.advance(1_000);
    f.state.market.jobs = [{ ...f.job, runner_started_at: f.now() }];
    await f.pump.tick();
    f.advance(41_000);
    f.state.market.jobs = [{ ...f.job, status: "done", seconds: 41, runner_ended_at: f.now(),
      conclusion: "success", charged_uusd: 41, seller_earning_uusd: 0 }];
    await f.pump.tick();
    return f;
  };
  const testsRan = (f: Fixture) => f.db.query<{ tests_ran: number | null }, [string]>(
    "SELECT tests_ran FROM sponsor_orders WHERE run_id = ?").get(f.id)?.tests_ran;

  const noMarker = await settle("runner crashed before reporting\n");
  expect(noMarker.list()[0]).toMatchObject({ status: "error" });
  expect(testsRan(noMarker)).toBe(0);
  expect(noMarker.store.credit(noMarker.user)).toMatchObject({ spent: 0, balance: 0 });
  expect(noMarker.store.dueChecks(10).find(c => c.id === noMarker.id)).toMatchObject({ stage: "neutral" });

  const claimedPass = await settle(`${marker("passed", "claimed")}\n`);
  expect(claimedPass.list()[0]).toMatchObject({ status: "error" });
  expect(claimedPass.store.credit(claimedPass.user)).toMatchObject({ spent: 0, balance: 0 });

  const failed = await settle(`${marker("failed", "1 test failed")}\n`);
  expect(failed.list()[0]).toMatchObject({ status: "failed" });
  expect(testsRan(failed)).toBe(1);
  expect(failed.store.credit(failed.user)).toMatchObject({ spent: 41, balance: -41 });
  expect(failed.store.dueChecks(10).find(c => c.id === failed.id)).toMatchObject({ stage: "failure" });
});

test("a missing sponsor end keeps the charge when the runner delivered a verdict", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "queued", runner_started_at: null }];
  await f.pump.tick();
  // 판정 유예(360초)가 실행 한도보다 길지 않도록 한도를 늘려, 초과가 아닌 "end 없음" 경로만 확인한다.
  f.db.run("UPDATE sponsor_orders SET timeout_sec = 900 WHERE run_id = ?", [f.id]);
  f.advance(90_000);
  const started = { ...f.job, runner_started_at: f.job.runner_started_at + 90_000 };
  f.state.market.jobs = [started];
  await f.pump.tick();
  f.advance(41_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "failed", log: "2 tests failed" };
  f.state.market.jobs = [{ ...started, status: "done", seconds: 41, conclusion: "success", charged_uusd: 41, seller_earning_uusd: 0 }];
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("running");
  f.advance(320_000);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("error");
  expect(f.db.query<{ log: string }, [string]>("SELECT log FROM runs WHERE id = ?").get(f.id)?.log).toBe("Missing execution confirmation.");
  expect(f.store.credit(f.user)).toMatchObject({ spent: 41, balance: -41 });
});

test("a run whose sponsor order disappears keeps the charge when the runner delivered a verdict", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(41_000);
  f.state.market.jobs = [{ ...f.job, status: "running", seconds: 41 }];
  await f.pump.tick();
  f.advance(90_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  f.state.market.jobs = [];
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("error");
  expect(f.store.credit(f.user)).toMatchObject({ spent: 41, balance: -41 });
});

test("a queued run follows a renamed repository so a same-SHA retry dispatches once under the new name", async () => {
  const f = fixture();
  f.store.upsertRepo({ ...f.repo, fullName: "Example/renamed" });
  const retry = f.store.enqueue({ repo: f.store.getRepo(f.repo.id)!, sha: "a".repeat(40), pr: null, userId: f.user });
  expect(retry).toMatchObject({ ok: true, created: false, run: { id: f.id, repo: "Example/renamed" } });
  expect(f.ledger.next()).toMatchObject({ id: f.id, repo: "Example/renamed" });
  await f.pump.tick();
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  expect(f.list()).toMatchObject([{ id: f.id, repo: "Example/renamed" }]);
});

test("a session closed before sponsor records GitHub's conclusion waits instead of failing a passing test", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  const ended = { ...f.job, status: "done", seconds: 41, runner_ended_at: f.job.runner_started_at + 41000, charged_uusd: 41, seller_earning_uusd: 0 };
  f.state.market.jobs = [{ ...ended, conclusion: null }];
  f.advance(41_000);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("running");
  f.state.market.jobs = [{ ...ended, conclusion: "success" }];
  await f.pump.tick();
  expect(f.list()[0]).toMatchObject({ status: "passed", execution: { seconds: 41 } });
});

test("the reconciliation grace runs from job completion, so queue time before placement does not consume it", async () => {
  for (const placementDelay of [0, 325_000]) {
    const f = fixture();
    await f.pump.tick();
    f.advance(placementDelay);
    f.job.runner_started_at += placementDelay;
    f.advance(41_000);
    f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
    const ended = { ...f.job, status: "done", seconds: 41, runner_ended_at: f.job.runner_started_at + 41_000,
      charged_uusd: 41, seller_earning_uusd: 0 };
    f.state.market.jobs = [{ ...ended, conclusion: null }];
    await f.pump.tick();
    expect(f.list()[0]!.status).toBe("running");
    f.advance(5_000);
    f.state.market.jobs = [{ ...ended, conclusion: "success" }];
    await f.pump.tick();
    expect(f.list()[0]!.status).toBe("passed");
  }
});

test("a conclusion sponsor never reports still settles as error once the post-completion grace expires", async () => {
  const f = fixture();
  await f.pump.tick();
  f.advance(325_000);
  f.job.runner_started_at += 325_000;
  f.advance(41_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  const ended = { ...f.job, status: "done", seconds: 41, runner_ended_at: f.job.runner_started_at + 41_000,
    charged_uusd: 41, seller_earning_uusd: 0 };
  f.state.market.jobs = [{ ...ended, conclusion: null }];
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("running");
  f.advance(359_000);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("running");
  f.advance(1_000);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("error");
});

test("a confirmed in-budget finish keeps its verdict at the job limit and 5 s past it", async () => {
  for (const poll of [LIMIT_MS, LIMIT_MS + 5_000]) {
    const f = fixture();
    await f.pump.tick();
    f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
    f.state.market.jobs = [f.job];
    await f.pump.tick();
    f.state.workflow = { ...f.state.workflow, status: "completed", conclusion: "passed", log: "ok" };
    f.state.market.jobs = [{ ...f.job, status: "done", seconds: 299, runner_ended_at: f.job.runner_started_at + 299_000,
      conclusion: "success", charged_uusd: 299, seller_earning_uusd: 239 }];
    f.advance(poll);
    await f.pump.tick();
    expect(f.list()[0]!.status).toBe("passed");
    expect(f.calls).toEqual([f.id]);
  }
});

test("genuine overruns and explicit stops still cancel even when the provider reports success", async () => {
  const running = fixture();
  await running.pump.tick();
  running.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  running.state.market.jobs = [running.job];
  await running.pump.tick();
  running.advance(LIMIT_MS + 1_000);
  await running.pump.tick();
  expect(running.calls).toEqual([running.id, "cancel:40", "stop:16"]);
  running.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  running.state.market.jobs = [{ ...running.job, status: "done", seconds: LIMIT_SEC + 1,
    runner_ended_at: running.job.runner_started_at + LIMIT_MS + 1_000, conclusion: "success", charged_uusd: LIMIT_SEC, seller_earning_uusd: 2880 }];
  await running.pump.tick();
  expect(running.list()[0]!.status).toBe("cancelled");

  const late = fixture();
  await late.pump.tick();
  late.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  late.state.market.jobs = [late.job];
  await late.pump.tick();
  late.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  late.state.market.jobs = [{ ...late.job, status: "done", seconds: LIMIT_SEC + 1,
    runner_ended_at: late.job.runner_started_at + LIMIT_MS + 1_000, conclusion: "success", charged_uusd: LIMIT_SEC, seller_earning_uusd: 2880 }];
  late.advance(LIMIT_MS + 5_000);
  await late.pump.tick();
  expect(late.list()[0]!.status).toBe("cancelled");

  const stopped = fixture();
  await stopped.pump.tick();
  stopped.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  stopped.state.market.jobs = [stopped.job];
  await stopped.pump.tick();
  stopped.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  stopped.state.market.jobs = [{ ...stopped.job, status: "done", seconds: LIMIT_SEC - 1,
    runner_ended_at: stopped.job.runner_started_at + LIMIT_MS - 1_000, conclusion: "success", charged_uusd: LIMIT_SEC - 1, seller_earning_uusd: 2879 }];
  stopped.state.paused = true;
  stopped.advance(LIMIT_MS + 5_000);
  await stopped.pump.tick();
  expect(stopped.list()[0]!.status).toBe("cancelled");
});

test("overrun cancels from persisted state when github.find throws", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.findError = true;
  f.state.cancelError = true;
  f.advance(LIMIT_MS + 1_000);
  await expect(f.pump.tick()).rejects.toThrow("GitHub unreachable");
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
});

test("overrun cancels from persisted state when the shared GitHub lookup throws", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.lookupError = true;
  f.state.cancelError = true;
  f.advance(LIMIT_MS + 1_000);
  await expect(f.pump.tick()).rejects.toThrow("GitHub unreachable");
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
});

test("overrun cancels both persisted sides when buyer.market throws", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.marketError = true;
  f.advance(LIMIT_MS + 1_000);
  await expect(f.pump.tick()).rejects.toThrow("sponsor unavailable");
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
});

test("overrun cancels from persisted state when github.find returns null", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.workflow = null;
  f.advance(LIMIT_MS + 1_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("running");
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: LIMIT_SEC + 1,
    runner_ended_at: f.job.runner_started_at + LIMIT_MS + 1_000, conclusion: "success", charged_uusd: LIMIT_SEC, seller_earning_uusd: 2880 }];
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("cancelled");
});

test("a finished job whose log stays unreadable is retried for the reconciliation grace, then settles without a log", async () => {
  // [GitHub conclusion without a log, recorded run status, credits spent]: a cancelled run keeps its seconds, an OpenCI error costs nothing.
  for (const [conclusion, status, spent] of [["cancelled", "cancelled", 8], ["error", "error", 0]] as const) {
    let finished = false;
    const f = fixture({ find: async () => {
      if (finished) throw new LogUnavailableError(new GitHubError("GitHub responded 503", 503), { runId: 40, jobId: 41, status: "completed", conclusion });
      return { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
    } });
    f.state.market.jobs = [f.job];
    await f.pump.tick();
    await f.pump.tick();
    f.advance(8_000);
    const end = f.now();
    finished = true;
    f.state.market.jobs = [{ ...f.job, status: "done", seconds: 8, runner_ended_at: end, conclusion: null, charged_uusd: 8, seller_earning_uusd: 0 }];
    // The control plane was away past the grace: the first failed read still gets its retries.
    f.advance(600_000);
    await expect(f.pump.tick()).rejects.toThrow("GitHub responded 503");
    f.advance(359_999);
    await expect(f.pump.tick()).rejects.toThrow("GitHub responded 503");
    expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
    f.advance(1);
    await f.pump.tick();
    expect(f.list()[0]!.status).toBe(status);
    expect(f.order(f.id)).toMatchObject({ state: "closed", charged_uusd: 8, finished_at: end });
    expect(f.store.credit(f.user)).toMatchObject({ spent });
    expect(f.ledger.pending()).toEqual([]);
  }
});

test("a log that becomes readable within the grace still decides the verdict", async () => {
  let failing = false;
  const f = fixture({ find: async () => {
    if (failing) throw new LogUnavailableError(new GitHubError("GitHub unreachable"), { runId: 40, jobId: 41, status: "completed", conclusion: "error" });
    return f.state.workflow;
  } });
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  await f.pump.tick();
  f.advance(14_000);
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 14, runner_ended_at: f.now(), conclusion: "success", charged_uusd: 14, seller_earning_uusd: 0 }];
  failing = true;
  await expect(f.pump.tick()).rejects.toThrow("GitHub unreachable");
  failing = false;
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  f.advance(5_000);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("passed");
  expect(f.store.credit(f.user)).toMatchObject({ spent: 14 });
});

test("two server instances settle an order once and keep the first result and charge", async () => {
  // One instance settles an unreadable-log error at the grace bound while a second, holding a readable passing log,
  // is paused inside its own tick. The second must not rewrite the closed order: the first result and charge win.
  let unreadable = false;
  const f = fixture({ find: async () => {
    if (unreadable) throw new LogUnavailableError(new GitHubError("GitHub responded 503", 503),
      { runId: 40, jobId: 41, status: "completed", conclusion: "error" });
    return f.state.workflow;
  } });
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(8_000);
  const end = f.now();
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 8, runner_ended_at: end,
    conclusion: "success", charged_uusd: 8, seller_earning_uusd: 0 }];
  unreadable = true;
  // The first failed read starts the grace; it does not settle yet.
  await expect(f.pump.tick()).rejects.toThrow("GitHub responded 503");
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const atMarket = new Promise<void>(resolve => { reached = resolve; });
  // The late instance reports its own final seconds and charge; none of it may rewrite the closed order.
  const lateJobs = [{ ...f.job, status: "done", seconds: 30, runner_ended_at: end + 2_000,
    conclusion: "success", charged_uusd: 60, seller_earning_uusd: 0 }];
  const second = new Pump(new SponsorLedger(f.db, f.store, f.now), {
    buyer: {
      policy: f.policy,
      market: async () => { reached(); await gate; return marketSnapshot({ ...f.state.market, jobs: lateJobs }, f.policy); },
      order: async () => null,
      stop: async () => {},
    },
    github: {
      dispatch: async () => true,
      lookup: async () => ({ find: async () => ({ runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" }) }),
      cancel: async () => {},
    },
    visible: async () => true,
    stopped: () => false,
  }, f.now);
  const secondTick = second.tick();
  await atMarket;
  f.advance(360_000);
  await f.pump.tick();
  release();
  await secondTick;
  expect(f.list()[0]!.status).toBe("error");
  expect(f.order(f.id)).toMatchObject({ state: "closed" });
  expect(f.db.query("SELECT finished_at, seconds, charged_uusd, tests_ran FROM sponsor_orders WHERE run_id = ?").get(f.id))
    .toEqual({ finished_at: end, seconds: 8, charged_uusd: 8, tests_ran: 0 });
  expect(orderTestsRan(f)).toBe(0);
  expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
});

test("a closed sponsor order keeps finished_at, seconds, charged_uusd and tests_ran against a late observe and finish", async () => {
  // #427 reproduction: error close, then a late settled observe and a passing finish must change nothing and bill nothing.
  const f = fixture();
  await f.pump.tick();
  const ticket = f.ledger.pending()[0]!;
  const started = f.now();
  f.ledger.observe(ticket, { id: 16, run: 40, job: 41, state: "running", conclusion: null, runner: "Open-abcdef",
    start: started, end: null, seconds: 0, charged: 0, seller: 0, waiting: null, rate: null, providerListing: false, noCharge: false });
  f.advance(10_000);
  const end = f.now();
  f.ledger.finish(ticket, "error", "settled without a log", end, false);
  const closed = () => f.db.query("SELECT state, finished_at, seconds, charged_uusd, tests_ran FROM sponsor_orders WHERE run_id = ?").get(f.id);
  const before = closed();
  f.advance(2_000);
  f.ledger.observe(ticket, { id: 16, run: 40, job: 41, state: "done", conclusion: "success", runner: "Open-abcdef",
    start: started, end: end + 2_000, seconds: 30, charged: 60, seller: 0, waiting: null, rate: null, providerListing: false, noCharge: false });
  f.ledger.finish(ticket, "passed", "late report", end + 2_000, true);
  expect(closed()).toEqual(before);
  expect(f.list()[0]).toMatchObject({ status: "error" });
  expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
});

test("a passed order is billed the provider seconds recorded before close and keeps them against a late observe", async () => {
  const f = fixture();
  await f.pump.tick();
  const ticket = f.ledger.pending()[0]!;
  const started = f.now();
  f.ledger.observe(ticket, { id: 16, run: 40, job: 41, state: "running", conclusion: null, runner: "Open-abcdef",
    start: started, end: null, seconds: 0, charged: 0, seller: 0, waiting: null, rate: null, providerListing: false, noCharge: false });
  f.advance(14_000);
  const end = f.now();
  const done = { id: 16, run: 40, job: 41, state: "done", conclusion: "success", runner: "Open-abcdef",
    start: started, end, seconds: 14, charged: 14, seller: 0, waiting: null, rate: null, providerListing: false, noCharge: false };
  f.ledger.observe(ticket, done);
  f.ledger.finish(ticket, "passed", "ok", end, true);
  expect(f.store.credit(f.user)).toMatchObject({ spent: 14, balance: -14 });
  f.advance(2_000);
  f.ledger.observe(ticket, { ...done, end: end + 2_000, seconds: 20, charged: 20 });
  expect(f.store.credit(f.user)).toMatchObject({ spent: 14, balance: -14 });
  expect(f.db.query("SELECT finished_at, seconds, charged_uusd, tests_ran FROM sponsor_orders WHERE run_id = ?").get(f.id))
    .toEqual({ finished_at: end, seconds: 14, charged_uusd: 14, tests_ran: 1 });
});

test("a stale sponsor observation after a settled one cannot lower seconds, clear the charge or bring back running", async () => {
  const f = fixture();
  await f.pump.tick();
  const ticket = f.ledger.pending()[0]!;
  const started = f.now();
  const row = () => f.db.query("SELECT state, started_at, seconds, charged_uusd, seller_uusd, ended_at, finished_at FROM sponsor_orders WHERE run_id = ?").get(f.id);
  const job = { id: 16, run: 40, job: 41, conclusion: null, runner: "Open-abcdef", waiting: null, rate: null, providerListing: false, noCharge: false };
  // A normal running observation still updates the open order.
  f.ledger.observe(ticket, { ...job, state: "running", start: started, end: null, seconds: 10, charged: 0, seller: 0 });
  expect(row()).toMatchObject({ state: "running", started_at: started, seconds: 10, charged_uusd: null, ended_at: null });
  f.advance(1_000);
  f.ledger.observe(ticket, { ...job, state: "running", start: started, end: null, seconds: 20, charged: 0, seller: 0 });
  expect(row()).toMatchObject({ state: "running", started_at: started, seconds: 20, charged_uusd: null });
  // A stale running snapshot cannot lower seconds or un-start the order.
  f.ledger.observe(ticket, { ...job, state: "starting", start: null, end: null, seconds: 0, charged: 0, seller: 0 });
  f.ledger.observe(ticket, { ...job, state: "running", start: started, end: null, seconds: 10, charged: 0, seller: 0 });
  expect(row()).toMatchObject({ state: "running", started_at: started, seconds: 20 });
  // The provider's ended observation is settled: 30 s and charged 60.
  const end = started + 30_000;
  f.advance(30_000);
  const done = { ...job, state: "done", conclusion: "success", start: started, end, seconds: 30, charged: 60, seller: 50 };
  f.ledger.observe(ticket, done);
  expect(row()).toMatchObject({ state: "done", seconds: 30, charged_uusd: 60, seller_uusd: 50, ended_at: end });
  // A late running snapshot with no end must not regress it.
  f.advance(5_000);
  f.ledger.observe(ticket, { ...done, state: "running", end: null, seconds: 10, charged: 0, seller: 0 });
  expect(row()).toMatchObject({ state: "done", seconds: 30, charged_uusd: 60, seller_uusd: 50, ended_at: end });
  // An older settled observation (earlier end) must not lower it either.
  f.ledger.observe(ticket, { ...done, end: end - 1_000, seconds: 20, charged: 40, seller: 30 });
  expect(row()).toMatchObject({ state: "done", seconds: 30, charged_uusd: 60, seller_uusd: 50, ended_at: end });
  // A provider correction carrying a newer end is accepted.
  f.advance(1_000);
  f.ledger.observe(ticket, { ...done, end: end + 1_000, seconds: 31, charged: 62, seller: 52 });
  expect(row()).toMatchObject({ state: "done", seconds: 31, charged_uusd: 62, seller_uusd: 52, ended_at: end + 1_000 });
  // A correction with the same end also counts.
  f.ledger.observe(ticket, { ...done, end: end + 1_000, seconds: 32, charged: 64, seller: 54 });
  expect(row()).toMatchObject({ state: "done", seconds: 32, charged_uusd: 64, ended_at: end + 1_000 });
});

test("an order that never started stays free and a late running snapshot does not resurrect it", async () => {
  const f = fixture();
  await f.pump.tick();
  const ticket = f.ledger.pending()[0]!;
  const row = () => f.db.query("SELECT state, seconds, charged_uusd, ended_at, finished_at FROM sponsor_orders WHERE run_id = ?").get(f.id);
  f.ledger.observe(ticket, { id: 16, run: 40, job: 41, state: "refused", conclusion: null, runner: null,
    start: null, end: null, seconds: 0, charged: 0, seller: 0, waiting: null, rate: null, providerListing: false, noCharge: false });
  expect(row()).toMatchObject({ state: "refused", seconds: 0, charged_uusd: 0, ended_at: null });
  f.ledger.observe(ticket, { id: 16, run: 40, job: 41, state: "running", conclusion: null, runner: "Open-abcdef",
    start: f.now(), end: null, seconds: 10, charged: 0, seller: 0, waiting: null, rate: null, providerListing: false, noCharge: false });
  expect(row()).toMatchObject({ state: "refused", seconds: 0, charged_uusd: 0, ended_at: null });
});

test("a stale running observation from a second pump cannot under-bill a settled order before close", async () => {
  const f = fixture();
  await f.pump.tick();
  const started = f.now();
  f.ledger.observe(f.ledger.pending()[0]!, { id: 16, run: 40, job: 41, state: "running", conclusion: null, runner: "Open-abcdef",
    start: started, end: null, seconds: 10, charged: 0, seller: 0, waiting: null, rate: null, providerListing: false, noCharge: false });
  f.advance(LIMIT_MS + 360_000 + 1_000);
  const running = { ...f.job, runner_started_at: started, status: "running", seconds: 10, charged_uusd: 0 };
  const ended = { ...running, status: "done", conclusion: "success", runner_ended_at: started + 30_000, seconds: 30, charged_uusd: 60, seller_earning_uusd: 50 };
  const marketWith = (job: Record<string, unknown>) => marketSnapshot({ ...f.state.market, jobs: [job] }, f.policy);
  const flow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  let releaseA!: () => void;
  const gateA = new Promise<void>(resolve => { releaseA = resolve; });
  const callsA: string[] = [];
  const callsB: string[] = [];
  const make = (job: () => Record<string, unknown>, cancel: (id: number) => Promise<void>, calls: string[]) => new Pump(new SponsorLedger(f.db, f.store, f.now), {
    github: { dispatch: async () => true, lookup: async () => ({ find: async () => flow }), cancel: async id => { calls.push(`cancel:${id}`); await cancel(id); } },
    buyer: { policy: f.policy, market: async () => marketWith(job()), order: async () => null, stop: async id => { calls.push(`stop:${id}`); } },
    visible: async () => true, stopped: () => false,
  }, f.now);
  const pumpA = make(() => ended, () => gateA, callsA);
  const pumpB = make(() => running, async () => {}, callsB);
  const tickA = pumpA.tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  const row = () => f.db.query("SELECT state, seconds, charged_uusd, finished_at FROM sponsor_orders WHERE run_id = ?").get(f.id);
  expect(row()).toEqual({ state: "done", seconds: 30, charged_uusd: 60, finished_at: null });
  await pumpB.tick();
  expect(row()).toEqual({ state: "closed", seconds: 30, charged_uusd: 60, finished_at: f.now() });
  releaseA();
  await tickA;
  expect(row()).toEqual({ state: "closed", seconds: 30, charged_uusd: 60, finished_at: f.now() });
  expect(f.list()[0]!.status).toBe("cancelled");
  expect(f.store.credit(f.user)).toMatchObject({ spent: 30, balance: -30 });
  expect(dailySpend(f.db, f.now())).toBe(60);
  expect(callsA).toEqual(["cancel:40", "stop:16"]);
  expect(callsB).toEqual(["cancel:40", "stop:16"]);
});

test("a refused or failed placement first observed past the queue wait closes as an unbilled placement error", async () => {
  for (const state of ["refused", "failed"] as const) {
    const f = fixture();
    await f.pump.tick();
    f.advance(541_000);
    f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
    f.state.market.jobs = [{ ...f.job, status: state, runner_started_at: null, runner_ended_at: null, seconds: 5, charged_uusd: 5000, conclusion: null }];
    await f.pump.tick();
    expect(f.list()[0]).toMatchObject({ status: "error" });
    expect(f.db.query<{ log: string | null }, [string]>("SELECT log FROM runs WHERE id = ?").get(f.id)?.log).toBe("Runner placement failed.");
    expect(f.order(f.id)).toMatchObject({ state: "closed", tests_ran: 0 });
    expect(f.store.credit(f.user).spent).toBe(0);
    expect(f.calls).toEqual([f.id, "cancel:40"]);
  }
});

test("a recorded workflow that vanishes from find settles after the confirmation window and frees the paid lane", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  await f.pump.tick();
  f.state.workflow = null;
  f.advance(700_000);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("error");
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.calls).toEqual([f.id, "cancel:40"]);
  expect(f.ledger.pending()).toEqual([]);
  const next = f.enqueue("b".repeat(40));
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", next]);
});

test("a started run whose recorded workflow vanishes settles cancelled after the limit and grace", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.workflow = null;
  f.advance(LIMIT_MS + 1_000);
  await f.pump.tick();
  expect(f.calls.slice(0, 3)).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("running");
  f.advance(358_999);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("running");
  f.advance(1);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("cancelled");
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.ledger.pending()).toEqual([]);
});

test("a vanished started workflow with failing cancellations keeps the order pending and retries until both cancels are accepted", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.workflow = null;
  f.state.cancelError = true;
  f.state.stopError = true;
  f.advance(LIMIT_MS + 360_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("running");
  expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  // Both endpoints failing blocks settlement but both are retried on every tick.
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40", "stop:16"]);
  expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  // One failing endpoint is still an unconfirmed cancellation.
  f.state.cancelError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  // Once both cancellation requests are accepted the vanished workflow settles as before.
  f.state.stopError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "cancelled", log: "Workflow run is no longer available." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.ledger.pending()).toEqual([]);
});

test("a vanished workflow with a terminal provider order settles even when both cancellations fail", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.workflow = null;
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 30,
    runner_ended_at: f.job.runner_started_at + 30_000, conclusion: "success", charged_uusd: 60, seller_earning_uusd: 50 }];
  f.state.cancelError = true;
  f.state.stopError = true;
  f.advance(LIMIT_MS + 360_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "cancelled", log: "Workflow run is no longer available." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: 60 });
  expect(f.ledger.pending()).toEqual([]);
});

test("a vanished workflow with a previously observed terminal order settles even when the provider read fails and cancels fail", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(30_000);
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 30,
    runner_ended_at: f.job.runner_started_at + 30_000, conclusion: "success", charged_uusd: 60, seller_earning_uusd: 50 }];
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "done", charged_uusd: 60, finished_at: null });
  f.state.workflow = null;
  f.state.marketError = true;
  f.state.cancelError = true;
  f.state.stopError = true;
  f.advance(LIMIT_MS + 360_000 - 30_000);
  await f.pump.tick();
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "cancelled", log: "Workflow run is no longer available." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: 60 });
  expect(f.ledger.pending()).toEqual([]);
});

test("a vanished workflow keeps the order pending when the provider order cannot be read and cancellations fail", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.workflow = null;
  f.state.marketError = true;
  f.state.cancelError = true;
  f.state.stopError = true;
  f.advance(LIMIT_MS + 360_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  // The provider read recovers, but cancellation is still unconfirmed: the retry continues.
  f.state.marketError = false;
  f.state.cancelError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.state.stopError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.ledger.pending()).toEqual([]);
});

test("an unstarted vanished workflow with no recorded order waits for a readable provider before settling", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  await f.pump.tick();
  f.state.workflow = null;
  f.state.marketError = true;
  f.advance(600_001);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40"]);
  expect(f.order(f.id)).toMatchObject({ finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.state.marketError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "cancel:40"]);
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "error", log: "Workflow run is no longer available." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.ledger.pending()).toEqual([]);
});

test("a vanished workflow whose cancellations never confirm settles as an error after one more grace without unproven charge", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.workflow = null;
  f.state.cancelError = true;
  f.state.stopError = true;
  f.advance(LIMIT_MS + 360_000);
  await f.pump.tick();
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  // The provider keeps reporting elapsed seconds for a running order without an end: that time is not proven.
  f.state.market.jobs = [{ ...f.job, seconds: 30, charged_uusd: 60, seller_earning_uusd: 50 }];
  f.advance(359_999);
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(1);
  await f.pump.tick();
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "error", log: "Workflow run is no longer available. Cancellation was not confirmed." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: null });
  expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
  expect(f.ledger.pending()).toEqual([]);
  expect(dailySpend(f.db, f.now() + DAY_MS)).toBe(0);
  const next = await nextRunOutcome(f);
  expect(f.ledger.pending().map(t => t.id)).toEqual([next]);
});

test("an unstarted vanished workflow with unconfirmed cancellations retries, then settles as an error after the bounded retry", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  await f.pump.tick();
  f.state.workflow = null;
  f.state.cancelError = true;
  f.advance(600_001);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40"]);
  expect(f.order(f.id)).toMatchObject({ state: "dispatching", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(359_999);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "cancel:40"]);
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(1);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "cancel:40", "cancel:40"]);
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "error", log: "Workflow run is no longer available. Cancellation was not confirmed." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: null });
  expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
  expect(f.ledger.pending()).toEqual([]);
});

test("a started order the provider never ends settles cancelled after the limit and grace and frees the lane", async () => {
  const f = fixture();
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  f.state.market.jobs = [{ ...f.job, status: "running", seconds: 5, charged_uusd: 5, seller_earning_uusd: 4 }];
  f.advance(LIMIT_MS + 1_000);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("running");
  expect(f.order(f.id)).toMatchObject({ finished_at: null });
  expect(f.calls.slice(1)).toEqual(["cancel:40", "stop:16"]);
  f.advance(358_999);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("running");
  expect(f.order(f.id)).toMatchObject({ finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(1);
  await f.pump.tick();
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "cancelled", log: "Missing execution confirmation." });
  // Held at what the machine has cost so far, 1 uusd a second.
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now(), reserved: LIMIT_SEC + RESERVE_MARGIN_SEC, charged_uusd: null });
  expect(f.ledger.pending()).toEqual([]);
  expect(dailySpend(f.db, f.now() + DAY_MS)).toBe(0);
  const next = await nextRunOutcome(f);
  expect(f.ledger.pending().map(t => t.id)).toEqual([next]);
});

test("a started order whose workflow never completes still settles after the limit and grace", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(LIMIT_MS + 360_000);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("cancelled");
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.ledger.pending()).toEqual([]);
  expect(dailySpend(f.db, f.now() + DAY_MS)).toBe(0);
});

test("a started order with a provider end still settles after the limit and grace when the workflow never completes", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(30_000);
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 30, runner_ended_at: f.job.runner_started_at + 30_000,
    conclusion: "success", charged_uusd: 60, seller_earning_uusd: 50 }];
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "done", charged_uusd: 60, finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(LIMIT_MS + 360_000 - 30_000 - 1);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("running");
  expect(f.order(f.id)).toMatchObject({ finished_at: null });
  f.advance(1);
  await f.pump.tick();
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "cancelled", log: "Missing execution confirmation." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: 60 });
  expect(f.ledger.pending()).toEqual([]);
  expect(dailySpend(f.db, f.now() + DAY_MS)).toBe(0);
  const next = await nextRunOutcome(f);
  expect(f.ledger.pending().map(t => t.id)).toEqual([next]);
});

test("a provider end without an order state change also settles past the limit and grace", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(30_000);
  f.state.market.jobs = [{ ...f.job, status: "running", seconds: 30, runner_ended_at: f.job.runner_started_at + 30_000,
    charged_uusd: 60, seller_earning_uusd: 50 }];
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
  f.advance(LIMIT_MS + 360_000 - 30_000);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("cancelled");
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: 60 });
  expect(f.ledger.pending()).toEqual([]);
});

test("a started order with a provider end settles past the bound even when both cancellations fail", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(30_000);
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 30, runner_ended_at: f.job.runner_started_at + 30_000,
    charged_uusd: 60, seller_earning_uusd: 50 }];
  await f.pump.tick();
  f.state.cancelError = true;
  f.state.stopError = true;
  f.advance(LIMIT_MS + 360_000 - 30_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("cancelled");
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: 60 });
  expect(f.ledger.pending()).toEqual([]);
});

test("unconfirmed cancellations keep a started order pending past the settle bound and retry until confirmed", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(LIMIT_MS + 1_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  f.state.cancelError = true;
  f.state.stopError = true;
  f.advance(359_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("running");
  expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.slice(-2)).toEqual(["cancel:40", "stop:16"]);
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  // One failed endpoint is still an unconfirmed cancellation.
  f.state.cancelError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.slice(-2)).toEqual(["cancel:40", "stop:16"]);
  expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.state.stopError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.slice(-2)).toEqual(["cancel:40", "stop:16"]);
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "cancelled", log: "Missing execution confirmation." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.ledger.pending()).toEqual([]);
  expect(dailySpend(f.db, f.now() + DAY_MS)).toBe(0);
});

test("a started ticket with no matching provider order keeps cancelling after the limit and grace", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.market.jobs = [];
  f.advance(LIMIT_MS + 360_000 + 1_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("running");
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
});

test("a stop-requested started order past the bound sends one cancellation pair per tick", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.paused = true;
  f.state.cancelError = true;
  f.state.stopError = true;
  f.advance(LIMIT_MS + 360_000 + 1_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("running");
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.state.cancelError = false;
  f.state.stopError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("cancelled");
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.ledger.pending()).toEqual([]);
});

test("a confirmed zero-cost placement failure frees the reservation for the next run within a one-session cap", async () => {
  const f = fixture();
  await observeAndSettleRecord(f, { status: "failed", runner_started_at: null, charged_uusd: 0 });
  expect(f.list()[0]!.status).toBe("error");
  expect(f.order(f.id)?.charged_uusd).toBe(0);
  const next = await nextRunOutcome(f);
  expect(f.calls).toEqual([f.id, "cancel:40", next]);
});

test("a nonzero charge with no runner start is stored in full and still consumes the daily cap", async () => {
  const f = fixture();
  await observeAndSettleRecord(f, { status: "failed", runner_started_at: null, charged_uusd: 5_000, seller_earning_uusd: 4_000 });
  expect(f.list()[0]!.status).toBe("error");
  expect(f.order(f.id)?.charged_uusd).toBe(5_000);
  await nextRunOutcome(f);
  expect(f.calls).toEqual([f.id, "cancel:40"]);
  expect(f.list()[0]).toMatchObject({ status: "queued", startsLimited: true });
});

test("an order still queued without a runner start keeps the whole reservation and charges nothing", async () => {
  const f = fixture();
  await observeAndSettleRecord(f, { status: "queued", runner_started_at: null, charged_uusd: 0 });
  expect(f.order(f.id)).toMatchObject({ charged_uusd: null, reserved: f.reserve, finished_at: null });
  const queued = await nextRunOutcome(f);
  expect(f.calls).toEqual([f.id]);
  expect(f.list().map(run => run.status)).toEqual(["queued", "queued"]);
  // Closing the unconfirmed order with charged_uusd NULL still counts its reserved amount against the cap.
  const [ticket] = f.ledger.pending();
  if (!ticket) throw new Error("expected a pending ticket");
  f.ledger.finish(ticket, "error", "Unconfirmed placement.");
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  expect(f.list().find(run => run.id === queued)).toMatchObject({ status: "queued", startsLimited: true });
});

test("a refused placement without a charge stores zero and frees the reservation", async () => {
  const f = fixture();
  await observeAndSettleRecord(f, { status: "refused", runner_started_at: null, charged_uusd: 0 });
  expect(f.list()[0]!.status).toBe("error");
  expect(f.order(f.id)?.charged_uusd).toBe(0);
  const next = await nextRunOutcome(f);
  expect(f.calls).toEqual([f.id, "cancel:40", next]);
});

test("a refused placement that still charges keeps the whole charge against the cap", async () => {
  const f = fixture();
  await observeAndSettleRecord(f, { status: "refused", runner_started_at: null, charged_uusd: 5_000, seller_earning_uusd: 4_000 });
  expect(f.list()[0]!.status).toBe("error");
  expect(f.order(f.id)?.charged_uusd).toBe(5_000);
  await nextRunOutcome(f);
  expect(f.calls).toEqual([f.id, "cancel:40"]);
  expect(f.list()[0]).toMatchObject({ status: "queued", startsLimited: true });
});

test("an unconfirmed finish without a runner end keeps the whole reservation against the cap", async () => {
  const f = fixture();
  f.policy.daily = f.reserve;
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "done", conclusion: null, seconds: 4, charged_uusd: 0, seller_earning_uusd: 0 }];
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("running");
  f.state.workflow = { ...f.state.workflow, status: "completed", conclusion: "passed", log: "ok" };
  f.advance(360_000);
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "closed", charged_uusd: null });
  f.state.workflow = null;
  f.state.market.jobs = [];
  const next = f.enqueue("b".repeat(40));
  await f.pump.tick();
  expect(f.calls).not.toContain(next);
  expect(f.list()[0]).toMatchObject({ status: "queued", startsLimited: true });
});

test("a final failure with a runner start but no runner end is not settled: state running, charge NULL, full reservation", async () => {
  const f = fixture();
  await observeAndSettleRecord(f, { status: "failed", charged_uusd: 0 });
  expect(f.order(f.id)).toMatchObject({ state: "running", charged_uusd: null, reserved: f.reserve, finished_at: null });
  expect(f.list()[0]).toMatchObject({ status: "running", execution: { provider: "openci", startedAt: f.job.runner_started_at, seconds: 5 } });
});

test("a lost POST response never causes a second paid order; stop cancels both sides", async () => {
  const f = fixture();
  f.state.lost = true;
  await expect(f.pump.tick()).rejects.toThrow("lost");
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.paused = true;
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
});

test("daily spend counts pending reservations and today's charges without reading prior days", () => {
  const f = fixture();
  const today = Math.floor(f.now() / DAY_MS) * DAY_MS;
  const ticket = f.ledger.next();
  if (!ticket) throw new Error("missing ticket");
  const original = f.db.query.bind(f.db);
  let dailySql = "";
  const capture = (sql: string) => {
    if (/SELECT.*SUM\(/is.test(sql) && /FROM sponsor_orders\s+WHERE/i.test(sql)) dailySql = sql;
    return original(sql);
  };
  f.db.query = capture as unknown as typeof f.db.query;
  expect(f.ledger.reserve(ticket, f.policy, RATE)).toEqual({ seconds: settings.jobTimeoutSec, runnerLabel: "" });
  f.db.query = original;
  expect(dailySql).not.toBe("");
  const closed = (sha: string, requestedAt: number, finishedAt: number, charged: number) => {
    const id = f.enqueue(sha);
    f.db.query("UPDATE runs SET status='passed', finished_at=? WHERE id=?").run(finishedAt, id);
    f.db.query("INSERT INTO sponsor_orders(run_id,state,requested_at,finished_at,charged_uusd) VALUES (?,'closed',?,?,?)")
      .run(id, requestedAt, finishedAt, charged);
  };
  closed("b".repeat(40), today - DAY_MS, today - 1, 1_000_000);
  closed("c".repeat(40), today, today + 1, 250);
  const pending = f.enqueue("d".repeat(40));
  f.db.query("INSERT INTO sponsor_orders(run_id,state,requested_at,reserved) VALUES (?,'dispatching',?,?)")
    .run(pending, today, 7);
  expect(original<{ total: number }, [number]>(dailySql).get(today)).toMatchObject({ total: f.reserve + 250 + 7 });
  const plan = original<{ detail: string }, [number]>(`EXPLAIN QUERY PLAN ${dailySql}`).all(today).map(row => row.detail).join(" | ");
  expect(plan).not.toContain("SCAN sponsor_orders");
  expect(plan).toContain("USING INDEX");
});

test("unverified price, absent budget, or a market-side daily cap preserves queued work", async () => {
  const f = fixture();
  f.state.market.repos[0]!.conditions.max_usd_per_hour = 2;
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  f.state.market.repos[0]!.conditions.max_usd_per_hour = 1.8;
  f.policy.daily = 0;
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  f.policy.daily = 5_000_000;
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "queued", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "queued", runner_started_at: null, reason: "daily budget reached" }];
  await f.pump.tick();
  expect(f.live().secondsToday).toBe(0);
  expect(f.list()[0]).toMatchObject({ status: "queued", startsLimited: true });
  expect(spendPolicy({ OPENCI_DAILY_UUSD: "5000001" }).daily).toBe(5_000_001);
  expect(() => spendPolicy({ OPENCI_DAILY_UUSD: "10000000001" })).toThrow();
});

test("the reservation prices a job at the highest online listing the dispatch repository could pick", () => {
  const policy = spendPolicy({});
  const repo = (tier: string, max = 0.05) => [{ repo: DISPATCH_REPO, status: "active", private: false, connected_with: "github_app", conditions: { tier, max_usd_per_hour: max } }];
  const rate = (runners: unknown, tier = "open", max = 0.05) => marketSnapshot({ repos: repo(tier, max), jobs: [], runners }, policy).rateUusdPerSec;
  const runners = [
    listing({ rate_uusd_per_sec: 3, usd_per_hour: 0.0108 }),
    listing({ tier: "locked", rate_uusd_per_sec: 5, usd_per_hour: 0.018 }),
    listing({ tier: "locked", rate_uusd_per_sec: 9, online: false, usd_per_hour: 0.0324 }),
    listing({ tier: "locked", rate_uusd_per_sec: 40, usd_per_hour: 0.144 }),
    listing({ tier: "trusted", rate_uusd_per_sec: 8, usd_per_hour: 0.0288 }),
    listing({ rate_uusd_per_sec: 1.5, usd_per_hour: 0.0054 }),
    listing({ rate_uusd_per_sec: -1, usd_per_hour: 0.0036 }),
    listing({ rate_uusd_per_sec: "7", usd_per_hour: 0.0252 }),
    listing({ rate_uusd_per_sec: 7, usd_per_hour: "0.01" }),
    "garbage",
  ];
  // Open tier admits Open and Locked listings: offline, over the 0.05 USD/h ceiling, unknown tiers and malformed entries are ignored.
  expect(rate(runners)).toBe(5);
  expect(rate([...runners, listing({ rate_uusd_per_sec: 6, usd_per_hour: 0.0216 })])).toBe(6);
  // A locked condition admits Locked listings only.
  expect(rate([listing({ rate_uusd_per_sec: 7, usd_per_hour: 0.0252 }), listing({ tier: "locked", rate_uusd_per_sec: 4, usd_per_hour: 0.0144 })], "locked")).toBe(4);
  expect(rate([listing({ rate_uusd_per_sec: 7, usd_per_hour: 0.0252 })], "locked")).toBeNull();
  expect(rate([listing({ online: false })])).toBeNull();
  expect(rate([])).toBeNull();
  expect(rate(undefined)).toBeNull();
  expect(marketSnapshot({ repos: [], jobs: [], runners }, policy).rateUusdPerSec).toBeNull();
  // The worst case is the job's seconds plus the margin.
  expect(reservation(10800, 2)).toBe(21_720);
});

test("a 180-minute job at a realistic price is reserved at a fraction of a cent and dispatched under the 5 dollar cap", async () => {
  const f = fixture();
  f.state.market.runners = [listing({ rate_uusd_per_sec: 1, usd_per_hour: 0.0036 }), listing({ tier: "locked" }), listing({ rate_uusd_per_sec: 90, online: false })];
  expect(f.policy.daily).toBe(5_000_000);
  expect(settings.jobTimeoutSec).toBe(10800);
  await f.pump.tick();
  expect(f.dispatched).toHaveLength(1);
  expect(f.dispatched[0]).toMatchObject({ runId: f.id, timeoutSec: 10800 });
  expect(f.order(f.id)).toMatchObject({ state: "dispatching", reserved: 21_720 });
  expect(f.live().secondsToday).toBe(0);
});

test("with no eligible listing nothing is reserved or counted against the daily cap, and the run waits for a runner", async () => {
  const f = fixture();
  f.state.market.runners = [listing({ online: false })];
  f.policy.daily = 0;
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  expect(f.order(f.id)).toMatchObject({ state: "waiting", reserved: 0 });
  expect(f.list()[0]).toMatchObject({ status: "queued", capacityLimited: true });
  expect(f.list()[0]).not.toHaveProperty("startsLimited");
  f.policy.daily = 5_000_000;
  f.state.market.runners = [listing()];
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  expect(f.order(f.id)).toMatchObject({ state: "dispatching", reserved: RESERVED });
});

test("the daily cap is a reason of its own: it is shown apart from missing runners and logged once", async () => {
  const f = fixture();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    f.policy.daily = f.reserve - 1;
    for (let i = 0; i < 3; i++) { f.advance(5_000); await f.pump.tick(); }
    expect(f.calls).toEqual([]);
    expect(f.list()[0]).toMatchObject({ status: "queued", startsLimited: true });
    expect(f.list()[0]).not.toHaveProperty("capacityLimited");
    expect(errors.mock.calls).toEqual([["OpenCI: the daily spending limit is reached, so new orders wait"]]);
    expect(JSON.stringify(f.list())).not.toMatch(/usd|spend|daily/i);
  } finally {
    errors.mockRestore();
  }
});

test("an order holds the highest price until its machine charges, then the price of that machine, so the next one still fits", async () => {
  const f = fixture({ userConcurrency: 2 });
  f.state.market.runners = [listing({ slug: "cheap" }), listing({ slug: "dear", rate_uusd_per_sec: 100, usd_per_hour: 0.36 })];
  const highest = 100 * (LIMIT_SEC + RESERVE_MARGIN_SEC);
  f.policy.daily = highest + RESERVED;
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ reserved: highest });
  const next = f.enqueue("b".repeat(40));
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  // The listing's price may have dropped after the start, so before the first charge it proves nothing.
  f.state.market.jobs = [{ ...f.job, listing: "cheap" }];
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "running", reserved: highest });
  expect(f.calls).toEqual([f.id]);
  f.state.market.jobs = [{ ...f.job, listing: "cheap", seconds: 10, charged_uusd: 10 * RATE }];
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "running", reserved: RESERVED });
  expect(f.calls).toEqual([f.id, next]);
});

test("a machine that costs more than was held raises the reservation, also when only its charge shows the price", async () => {
  const f = fixture();
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ reserved: RESERVED });
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  // The listing got cheaper after the start; what was charged so far says what the session costs.
  f.state.market.runners = [listing({ slug: "supplier-private", rate_uusd_per_sec: 1 })];
  f.state.market.jobs = [{ ...f.job, seconds: 10, charged_uusd: 90 }];
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ reserved: 9 * (LIMIT_SEC + RESERVE_MARGIN_SEC) });
});

test("an order pushed off the listing by newer ones is read by its number and settles as usual", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "running" });
  f.advance(30_000);
  f.state.market.jobs = [];
  f.state.unlisted = [{ ...f.job, status: "done", seconds: 30, runner_ended_at: f.job.runner_started_at + 30_000, conclusion: "success", charged_uusd: 60, seller_earning_uusd: 0 }];
  f.state.workflow = { ...f.state.workflow, status: "completed", conclusion: "passed", log: "ok" };
  await f.pump.tick();
  expect(f.list()[0]).toMatchObject({ status: "passed" });
  expect(f.order(f.id)).toMatchObject({ charged_uusd: 60, finished_at: f.now() });
});

/** An order that ran once and is neither listed nor answered for any more. */
async function unreadOrder() {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(30_000);
  f.state.market.jobs = [];
  f.state.orderError = true;
  return f;
}

test("an order that cannot be read is tried again for the grace, then the ended run is closed and its reservation stays", async () => {
  const f = await unreadOrder();
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  await expect(f.pump.tick()).rejects.toThrow("sponsor unavailable");
  f.advance(359_999);
  await expect(f.pump.tick()).rejects.toThrow("sponsor unavailable");
  expect(f.list()[0]).toMatchObject({ status: "running" });
  f.advance(1);
  await f.pump.tick();
  expect(f.list()[0]).toMatchObject({ status: "error" });
  expect(f.order(f.id)).toMatchObject({ state: "closed", charged_uusd: null, finished_at: f.now() });
  expect(f.order(f.id)!.reserved).toBeGreaterThan(0);
  expect(f.calls.filter(c => /^(?:cancel|stop):/.test(c))).toEqual([]);
});

test("an order that can be read again within the grace settles with its own charge", async () => {
  const f = await unreadOrder();
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  await expect(f.pump.tick()).rejects.toThrow("sponsor unavailable");
  f.advance(300_000);
  f.state.orderError = false;
  f.state.unlisted = [{ ...f.job, status: "done", seconds: 30, runner_ended_at: f.job.runner_started_at + 30_000, conclusion: "success", charged_uusd: 60, seller_earning_uusd: 0 }];
  await f.pump.tick();
  expect(f.list()[0]).toMatchObject({ status: "passed" });
  expect(f.order(f.id)).toMatchObject({ charged_uusd: 60 });
});

test.each([[false, 1], [true, 2]])("a job that still runs keeps its time limit when its order cannot be read, then ends (cancel fails: %p)", async (cancelError, graces) => {
  const f = await unreadOrder();
  f.state.cancelError = cancelError;
  await expect(f.pump.tick()).rejects.toThrow("sponsor unavailable");
  f.advance(LIMIT_SEC * 1000 - 30_001);
  await expect(f.pump.tick()).rejects.toThrow("sponsor unavailable");
  expect(f.calls).not.toContain("cancel:40");
  f.advance(1);
  await expect(f.pump.tick()).rejects.toThrow("sponsor unavailable");
  expect(f.calls).toEqual(expect.arrayContaining(["cancel:40", "stop:16"]));
  f.advance(graces * 360_000 - 1);
  await expect(f.pump.tick()).rejects.toThrow("sponsor unavailable");
  f.advance(1);
  await f.pump.tick();
  expect(f.list()[0]).toMatchObject({ status: "cancelled" });
  expect(f.order(f.id)).toMatchObject({ state: "closed", charged_uusd: null });
});

test("when sponsor corrects which machine ran a job, the order takes that machine's times and charge", async () => {
  const f = fixture();
  await f.pump.tick();
  const start = f.job.runner_started_at as number;
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  // First the machine of another job, which started 6 s later and ended 5 s later.
  f.state.market.jobs = [{ ...f.job, listing: "other", runner_started_at: start + 6_113 }];
  f.advance(10_000);
  await f.pump.tick();
  f.advance(120_000);
  f.state.market.jobs = [{ ...f.job, listing: "other", status: "done", conclusion: "success", runner_started_at: start + 6_113, runner_ended_at: start + 117_630, seconds: 112, charged_uusd: 224 }];
  await f.pump.tick();
  const wrong = f.db.query("SELECT runner FROM sponsor_orders WHERE run_id = ?").get(f.id);
  f.state.market.jobs = [{ ...f.job, listing: "own", status: "done", conclusion: "success", runner_ended_at: start + 112_628, seconds: 113, charged_uusd: 226 }];
  f.state.workflow = { ...f.state.workflow, status: "completed", conclusion: "passed", log: "ok" };
  await f.pump.tick();
  expect(f.list()[0]).toMatchObject({ status: "passed" });
  const kept = f.db.query("SELECT runner, started_at, ended_at, finished_at, seconds, charged_uusd FROM sponsor_orders WHERE run_id = ?").get(f.id);
  expect(kept).toMatchObject({ started_at: start, ended_at: start + 112_628, finished_at: start + 112_628, seconds: 113, charged_uusd: 226 });
  expect(kept).not.toMatchObject(wrong as object);
});

test("a failed start is left to sponsor's next try while GitHub waits for a runner", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "queued", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "failed", runner_started_at: null }];
  f.advance(5_000);
  await f.pump.tick();
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  expect(f.order(f.id)).toMatchObject({ state: "queued", reserved: RESERVED, charged_uusd: null, finished_at: null });
  expect(f.list()[0]).toMatchObject({ status: "queued", capacityLimited: true });
  f.state.workflow = { ...f.state.workflow, status: "in_progress" };
  f.state.market.jobs = [{ ...f.job, runner_started_at: f.now() }];
  await f.pump.tick();
  expect(f.list()[0]).toMatchObject({ status: "running" });
});

test("a failed start whose wait is over, and a refused order, end the run", async () => {
  const failed = fixture();
  await failed.pump.tick();
  failed.state.workflow = { runId: 40, jobId: 41, status: "queued", conclusion: null };
  failed.state.market.jobs = [{ ...failed.job, status: "failed", runner_started_at: null }];
  failed.advance(539_000);
  await failed.pump.tick();
  expect(failed.list()[0]!.status).toBe("queued");
  failed.advance(1_000);
  await failed.pump.tick();
  expect(failed.calls).toEqual([failed.id, "cancel:40"]);
  expect(failed.order(failed.id)).toMatchObject({ state: "closed", charged_uusd: 0 });

  const refused = fixture();
  await refused.pump.tick();
  refused.state.workflow = { runId: 40, jobId: 41, status: "queued", conclusion: null };
  refused.state.market.jobs = [{ ...refused.job, status: "refused", runner_started_at: null }];
  await refused.pump.tick();
  expect(refused.list()[0]!.status).toBe("error");
});

function ledgerFixture() {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const now = () => time;
  const store = new Store(db, settings, now);
  const user = store.upsertUser("ledger@local.test", 1);
  const repo = { id: 1, installationId: 7, fullName: "Example/ledger", defaultBranch: "main" };
  store.enableRepo(repo, user);
  const ledger = new SponsorLedger(db, store, now);
  const policy = spendPolicy({});
  let seq = 0;
  function insertRun(status: string, createdAt: number) {
    seq += 1;
    const id = `run-${seq}`;
    db.query("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, repo.id, repo.fullName, seq.toString(16).padStart(40, "0"), user, status, createdAt);
    return id;
  }
  return {
    db, ledger, policy, time: now,
    advance: (ms: number) => { time += ms; },
    closedOrder: (requestedAt: number) => {
      const id = insertRun("passed", requestedAt);
      db.query("INSERT INTO sponsor_orders(run_id, state, requested_at, started_at, finished_at, seconds, charged_uusd) VALUES (?, 'closed', ?, ?, ?, 5, 500)")
        .run(id, requestedAt, requestedAt, requestedAt + 5_000);
      return id;
    },
    waitingRow: (createdAt: number) => {
      const id = insertRun("queued", createdAt);
      db.query("INSERT INTO sponsor_orders(run_id, state, capacity_limited) VALUES (?, 'waiting', 1)").run(id);
      return id;
    },
    requestedOrder: (requestedAt: number) => {
      const id = insertRun("queued", requestedAt);
      db.query("INSERT INTO sponsor_orders(run_id, state, requested_at, reserved, timeout_sec) VALUES (?, 'dispatching', ?, ?, 300)")
        .run(id, requestedAt, RESERVED);
      return id;
    },
    enqueue: (fill: string) => {
      const r = store.enqueue({ repo: store.getRepo(repo.id)!, sha: fill.repeat(40).slice(0, 40), pr: null, userId: user });
      if (!r.ok) throw new Error(r.message);
      return r.run.id;
    },
  };
}

function pendingPlan(db: ReturnType<typeof openDb>, ledger: SponsorLedger): string[] {
  const original = db.query;
  const sqls: string[] = [];
  db.query = ((sql: string) => {
    sqls.push(String(sql));
    return original.call(db, sql);
  }) as typeof db.query;
  try {
    ledger.pending();
  } finally {
    db.query = original;
  }
  const sql = sqls.at(-1);
  if (!sql) throw new Error("pending did not run a query");
  return (db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail);
}

test("idle pending lookup never scans closed orders", () => {
  const f = ledgerFixture();
  for (let i = 0; i < 400; i += 1) f.closedOrder(f.time() - 10 * DAY_MS + i * 1000);
  for (let i = 0; i < 10; i += 1) f.waitingRow(f.time() - 60_000 + i);
  expect(f.ledger.pending()).toEqual([]);
  const plan = pendingPlan(f.db, f.ledger).join("\n");
  expect(plan).not.toMatch(/\bSCAN\b/);
  expect(plan).not.toMatch(/TEMP B-TREE/);
});

test("pending returns the open requested tickets oldest first and ignores waiting or closed rows", () => {
  const f = ledgerFixture();
  for (let i = 0; i < 100; i += 1) f.closedOrder(f.time() - 20 * DAY_MS + i * 1000);
  f.waitingRow(f.time() - 500_000);
  f.closedOrder(f.time() - 600_000);
  const oldest = f.requestedOrder(f.time() - 400_000);
  const newer = f.requestedOrder(f.time() - 300_000);
  const [ticket, second] = f.ledger.pending();
  expect(ticket?.id).toBe(oldest);
  expect(ticket?.requested_at).toBe(f.time() - 400_000);
  expect(second?.id).toBe(newer);
  if (!ticket) throw new Error("expected a pending ticket");
  f.ledger.finish(ticket, "passed", "ok", f.time() - 390_000);
  expect(f.ledger.pending().map(t => t.id)).toEqual([newer]);
});

test("reserve keeps a single durable order while closed history exists", () => {
  const f = ledgerFixture();
  for (let i = 0; i < 100; i += 1) f.closedOrder(f.time() - 20 * DAY_MS + i * 1000);
  const first = f.enqueue("a");
  f.advance(1000);
  const second = f.enqueue("b");
  const firstTicket = f.ledger.next();
  expect(firstTicket?.id).toBe(first);
  if (!firstTicket) throw new Error("expected the first ticket");
  expect(f.ledger.reserve(firstTicket, f.policy, RATE)).not.toBeNull();
  expect(f.ledger.pending().map(t => t.id)).toEqual([first]);
  // The same account is at its limit of one, so its second run is not offered; a stale ticket cannot reserve either.
  expect(f.ledger.next()).toBeNull();
  expect(f.ledger.reserve({ ...firstTicket, id: second }, f.policy, RATE)).toBeNull();
  expect(f.ledger.pending().map(t => t.id)).toEqual([first]);
  const open = f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM sponsor_orders WHERE requested_at IS NOT NULL AND finished_at IS NULL").get()?.n;
  expect(open).toBe(1);
});

function seedHistoryOrder(db: Database, key: number, startedAt: number | null, publicUntil: number, repoId = 1) {
  const id = `history-${key}`;
  db.query("INSERT INTO runs(id, repo_id, repo, sha, pr, status, created_at) VALUES (?, ?, ?, ?, NULL, 'passed', 0)")
    .run(id, repoId, repoId === 1 ? "example/history" : "example/disabled", (key + 1).toString(16).padStart(40, "a"));
  db.query(`INSERT INTO sponsor_orders(run_id, order_id, state, runner, started_at, finished_at, seconds, public_until, last_seen)
    VALUES (?, ?, 'done', 'Open-0a1b2c', ?, ?, 5, ?, ?)`)
    .run(id, `ord-${key}`, startedAt, startedAt === null ? null : startedAt + 5000, publicUntil, startedAt ?? 0);
  return id;
}

test("visibility refresh selects the newest 30 due orders without sorting the expired backlog", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  db.query(`INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, updated_at) VALUES
    (1, 'example/history', 1, 'main', 1, 0), (2, 'example/disabled', 1, 'main', 0, 0)`).run();
  for (let i = 0; i < 50; i += 1) seedHistoryOrder(db, i, now - (50 - i) * 60_000, 0);
  for (let i = 100; i < 105; i += 1) seedHistoryOrder(db, i, now - 1_000 + i, now + 90_000);
  const newestDue = seedHistoryOrder(db, 200, now - 500, now + 10_000);
  seedHistoryOrder(db, 201, null, 0);
  seedHistoryOrder(db, 202, now + 1_000, 0, 2);
  const expected = [newestDue, ...Array.from({ length: 29 }, (_, i) => `history-${49 - i}`)];

  const ledger = new SponsorLedger(db, new Store(db, settings, () => now), () => now);
  const queries: string[] = [];
  const original = db.query;
  db.query = ((text: string) => {
    queries.push(text);
    return original.call(db, text);
  }) as typeof db.query;
  try {
    expect([...ledger.recent(), ...ledger.retries(REFUSED, 29)].map((row) => row.id)).toEqual(expected);
  } finally {
    delete (db as { query?: unknown }).query;
  }
  const plans = [...new Set(queries)].map((sql) =>
    db.query<{ detail: string }, number[]>(`EXPLAIN QUERY PLAN ${sql}`).all(...[0, now, 1, 1].slice(0, sql.split("?").length - 1)).map((row) => row.detail).join("\n"));
  expect(plans).toHaveLength(2);
  expect(plans.join("\n")).not.toContain("TEMP B-TREE");
  expect(plans[0]).toContain("USING INDEX sponsor_started");
  expect(plans[1]).toContain("INDEX sponsor_recent (public_until=?");
});

test("visibility refresh excludes waiting and unstarted due orders even below the limit", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  db.query(`INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, updated_at) VALUES
    (1, 'example/history', 1, 'main', 1, 0)`).run();
  const older = seedHistoryOrder(db, 300, now - 20_000, 0);
  const newer = seedHistoryOrder(db, 301, now - 10_000, 0);
  seedHistoryOrder(db, 302, null, 0);
  seedHistoryOrder(db, 303, null, 0);
  seedHistoryOrder(db, 304, null, now + 10_000);
  // JIT runs belong to another lane and are never checked here.
  for (const [key, until] of [[305, 0], [306, now + 10_000]] as const) db.query("UPDATE runs SET source = 'jit' WHERE id = ?").run(seedHistoryOrder(db, key, now - 5_000, until));
  const ledger = new SponsorLedger(db, new Store(db, settings, () => now), () => now);
  expect(ledger.recent()).toEqual([]);
  expect(ledger.retries(REFUSED, 30).map((row) => row.id)).toEqual([newer, older]);
});

const historySha = (key: number) => (key + 1).toString(16).padStart(40, "a");

// Finished runs of the fixture's repository: seconds before now decides the order, one commit per key.
function seedVisibility(f: Fixture, key: number, secondsAgo: number, publicUntil: number) {
  const startedAt = f.now() - secondsAgo * 1000;
  f.db.query("INSERT INTO runs(id, repo_id, repo, sha, pr, status, created_at) VALUES (?, ?, ?, ?, NULL, 'passed', 0)")
    .run(`v-${key}`, f.repo.id, f.repo.fullName, historySha(key));
  f.db.query(`INSERT INTO sponsor_orders(run_id, order_id, state, runner, started_at, finished_at, seconds, public_until, last_seen)
    VALUES (?, ?, 'done', 'Open-0a1b2c', ?, ?, 5, ?, ?)`).run(`v-${key}`, `ord-v-${key}`, startedAt, startedAt + 5_000, publicUntil, startedAt);
}
const listedShas = (f: Fixture) => f.live().recent.map((item) => item.sha).sort();
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

test("newer invisible runs never push older public runs out of the activity list (#504)", async () => {
  const f = fixture();
  const visible = range(0, 30);
  for (const key of visible) seedVisibility(f, key, 1000 + key, f.now() + 90_000);
  for (const key of range(100, 60)) seedVisibility(f, key, key, f.now() + 90_000);
  const shas = visible.map(historySha).sort();
  f.state.visibleFor = async (t) => shas.includes(t.sha);
  // The server refreshes every 30 s. All 90 rows are due together at 60 s, the 60 invisible ones first.
  for (let i = 1; i <= 20; i += 1) {
    f.advance(30_000);
    if (i > 2) expect(listedShas(f)).toEqual(shas);
    await f.pump.refresh();
    if (i >= 2) expect(listedShas(f)).toEqual(shas);
  }
  // Also after the server was down for longer than the 90 seconds.
  f.advance(600_000);
  expect(listedShas(f)).toEqual([]);
  await f.pump.refresh();
  expect(listedShas(f)).toEqual(shas);
});

test("a run of a repository that became private leaves the list and never returns, while the others stay (#504)", async () => {
  const f = fixture();
  for (const key of range(0, 5)) seedVisibility(f, key, 100 + key, f.now() + 90_000);
  const secret = historySha(2);
  let hidden = false;
  f.state.visibleFor = async (t) => {
    if (hidden && t.sha === secret) throw new RepoUnavailableError("repository is not public", 404);
    return true;
  };
  await f.pump.refresh();
  expect(listedShas(f)).toContain(secret);
  hidden = true;
  f.advance(60_000);
  const others = [0, 1, 3, 4].map(historySha).sort();
  for (let i = 0; i < 40; i += 1) {
    await f.pump.refresh();
    expect(listedShas(f)).toEqual(others);
    f.advance(30_000);
  }
});

test("a refused run is checked again in turn even behind many newer invisible runs and a full public list (#504)", async () => {
  const f = fixture();
  for (const key of range(0, 90)) seedVisibility(f, key, 5000 + key, f.now() + 90_000);
  for (const key of range(100, 40)) seedVisibility(f, key, key, 0);
  seedVisibility(f, 200, 1000, 0);
  const back = historySha(200);
  const invisible = new Set(range(100, 40).map(historySha));
  f.state.visibleFor = async (t) => !invisible.has(t.sha);
  let refreshes = 0;
  while (!listedShas(f).includes(back) && refreshes < 20) { f.advance(30_000); await f.pump.refresh(); refreshes += 1; }
  // 5 of at least 10 retry slots walk the 36 refused rows behind the newest 5.
  expect(refreshes).toBeLessThanOrEqual(8);
});

test("public runs return at the next refresh after GitHub gave no answer, whatever was refused before (#504)", async () => {
  const f = fixture();
  const shown = range(0, 10);
  for (const key of shown) seedVisibility(f, key, 1000 + key, f.now() + 20_000);
  for (const key of range(100, 40)) seedVisibility(f, key, key, 0);
  for (const key of range(200, 200)) seedVisibility(f, key, 5000 + key, 0);
  const shas = shown.map(historySha).sort();
  for (const error of [new GitHubError("GitHub responded 503", 503), new GitHubError("GitHub unreachable"), new GitHubError("invalid GitHub response")]) {
    f.state.visibleFor = async () => { throw error; };
    for (let i = 0; i < 3; i += 1) { f.advance(30_000); await f.pump.refresh(); }
    expect(listedShas(f)).toEqual([]);
    f.state.visibleFor = async (t) => shas.includes(t.sha);
    f.advance(30_000);
    await f.pump.refresh();
    expect(listedShas(f)).toEqual(shas);
    f.advance(60_000);
  }
});

test("a GitHub outage does not make one refresh try more than its 30 renewals and 10 retries (#504)", async () => {
  const f = fixture();
  for (const key of range(0, 90)) seedVisibility(f, key, 1000 + key, f.now() + 20_000);
  for (const key of range(100, 50)) seedVisibility(f, key, key, 0);
  let checks = 0;
  f.state.visibleFor = async () => { checks += 1; throw new GitHubError("GitHub unreachable"); };
  await f.pump.refresh();
  expect(checks).toBe(40);
});

test("many runs of one commit do not take the renewal slots of newer runs (#504)", async () => {
  // Older runs per newer commit: every one of the 30 commits ran three times, or the newest commit alone ran 61 times.
  for (const again of [(key: number) => key % 30, () => 0]) {
    const f = fixture();
    for (const key of range(0, 30)) seedVisibility(f, key, 100 + key, f.now() - 1);
    for (const key of range(0, 60)) {
      seedVisibility(f, 100 + key, 1000 + key, f.now() - 1);
      f.db.query("UPDATE runs SET sha = ? WHERE id = ?").run(historySha(again(key)), `v-${100 + key}`);
    }
    for (let i = 0; i < 8; i += 1) {
      await f.pump.refresh();
      expect(listedShas(f)).toEqual(range(0, 30).map(historySha).sort());
      f.advance(30_000);
    }
  }
});

test("runs whose checks never get an answer do not starve the others (#504)", async () => {
  const f = fixture();
  const shown = range(0, 30);
  for (const key of shown) seedVisibility(f, key, 1000 + key, f.now() + 90_000);
  for (const key of range(100, 120)) seedVisibility(f, key, key, 1);
  seedVisibility(f, 300, 900, 1);
  const shas = [...shown, 300].map(historySha);
  f.state.visibleFor = async (t) => {
    if (!shas.includes(t.sha)) throw new GitHubError("GitHub responded 503", 503);
    return true;
  };
  for (let i = 1; i <= 12; i += 1) {
    f.advance(30_000);
    await f.pump.refresh();
    expect(listedShas(f)).toHaveLength(30);
  }
  expect(listedShas(f)).toContain(historySha(300));
});

test("a slow refresh never lists a run again after its repository became private (#504)", async () => {
  const f = fixture();
  // Key 0 is checked first and turns private right after; 1 and 2 are refused. 50 is an older, refused run of key 0's commit.
  for (const key of range(0, 40)) seedVisibility(f, key, 100 + key, f.now() + 20_000);
  seedVisibility(f, 50, 9000, 0);
  f.db.query("UPDATE runs SET sha = ? WHERE id = 'v-50'").run(historySha(0));
  let hidden = false;
  let gone = false;
  let returned = false;
  f.state.visibleFor = async (t) => {
    const answer = t.sha === historySha(0) ? !hidden : t.sha !== historySha(1) && t.sha !== historySha(2);
    if (t.sha === historySha(0)) hidden = true;
    f.advance(3_500);
    const listed = listedShas(f).includes(historySha(0));
    // Recorded, not asserted here: refresh() catches what this check throws.
    if (gone && listed) returned = true;
    if (t.sha !== historySha(0) && !listed) gone = true;
    return answer;
  };
  for (let i = 0; i < 4; i += 1) {
    await f.pump.refresh();
    if (gone && listedShas(f).includes(historySha(0))) returned = true;
    f.advance(30_000);
  }
  expect({ gone, returned }).toEqual({ gone: true, returned: false });
  expect(listedShas(f)).not.toContain(historySha(0));
});

test("visibility refresh caches by repository and sha and revokes a failed sha without stopping the rest", async () => {
  const f = fixture();
  const shas = { a: "1".repeat(40), b: "2".repeat(40), c: "3".repeat(40) };
  const seed = (id: string, sha: string, startedAt: number, publicUntil: number) => {
    f.db.query("INSERT INTO runs(id, repo_id, repo, sha, pr, status, created_at) VALUES (?, ?, ?, ?, NULL, 'passed', 0)")
      .run(id, f.repo.id, f.repo.fullName, sha);
    f.db.query(`INSERT INTO sponsor_orders(run_id, order_id, state, runner, started_at, finished_at, seconds, public_until, last_seen)
      VALUES (?, ?, 'done', 'Open-0a1b2c', ?, ?, 5, ?, ?)`)
      .run(id, `ord-${id}`, startedAt, startedAt + 5_000, publicUntil, startedAt);
  };
  const now = f.now();
  seed("A", shas.a, now - 1_000, 0);
  seed("B", shas.b, now - 2_000, now + 20_000);
  seed("C", shas.c, now - 3_000, 0);
  seed("A2", shas.a, now - 4_000, 0);
  const seen: string[] = [];
  f.state.visibleFor = async t => {
    seen.push(t.sha);
    if (t.sha === shas.b) throw new GitHubError("GitHub responded 404", 404);
    return true;
  };
  await f.pump.refresh();
  // B passed its last check, so it goes before the rows refused earlier.
  expect(seen).toEqual([shas.b, shas.a, shas.c]);
  const publicUntil = (id: string) =>
    f.db.query<{ public_until: number }, [string]>("SELECT public_until FROM sponsor_orders WHERE run_id = ?").get(id)!.public_until;
  expect([publicUntil("A"), publicUntil("A2"), publicUntil("C")]).toEqual([now + 90_000, now + 90_000, now + 90_000]);
  expect(publicUntil("B")).toBe(0);
  expect(f.live().recent.map(item => item.sha).sort()).toEqual([shas.a, shas.a, shas.c].sort());
});

test("a queued order whose repository cannot be verified fails and the lane takes the next order", async () => {
  for (const error of [new GitHubError("GitHub responded 404", 404), new RefNotFoundError("GitHub responded 422", 422), new Error("GitHub responded 404")]) {
    const f = fixture();
    f.advance(1);
    const good = f.enqueue("b".repeat(40));
    const seen: string[] = [];
    f.state.visibleFor = async t => {
      seen.push(t.sha);
      if (t.sha === "a".repeat(40)) throw error;
      return true;
    };
    await f.pump.tick();
    expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
      .toEqual({ status: "error", log: "Public repository visibility could not be verified." });
    expect(f.dispatched.map(d => d.runId)).toEqual([good]);
    expect(seen).toEqual(["a".repeat(40), "b".repeat(40)]);
  }
});

test("a transient visibility failure keeps the queued order for the next tick", async () => {
  for (const error of [new GitHubError("GitHub responded 503", 503), new Error("GitHub unreachable")]) {
    const f = fixture();
    f.state.visibleFor = async () => { throw error; };
    await expect(f.pump.tick()).rejects.toThrow(error.message);
    expect(f.list()[0]!.status).toBe("queued");
    expect(f.dispatched).toEqual([]);
    expect(f.order(f.id)).toBeNull();
    f.state.visibleFor = null;
    await f.pump.tick();
    expect(f.dispatched.map(d => d.runId)).toEqual([f.id]);
  }
});

test("a permanently unavailable repository fails its queued order instead of retrying", async () => {
  const f = fixture();
  const seen: string[] = [];
  f.state.visibleFor = async t => {
    seen.push(t.sha);
    throw new RepoUnavailableError("repository is not public", 404);
  };
  await f.pump.tick();
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "error", log: "Public repository visibility could not be verified." });
  expect(f.dispatched).toEqual([]);
  expect(seen).toEqual(["a".repeat(40)]);
});

test("dispatch carries the stored command as base64 and nothing else beside what to run", async () => {
  const command = "go test ./... -run 'Test가'";
  const f = fixture({ command });
  await f.pump.tick();
  expect(f.dispatched).toEqual([{
    repo: "Example/kit", sha: "a".repeat(40), runId: f.id, timeoutSec: settings.jobTimeoutSec,
    commandB64: Buffer.from(command).toString("base64"), runnerLabel: "", visibility: "public" }]);
  expect(Buffer.from(f.dispatched[0]!.commandB64!, "base64").toString()).toBe(command);
});

test("without a command the optional input is sent empty", async () => {
  const f = fixture();
  await f.pump.tick();
  expect(f.dispatched).toHaveLength(1);
  expect(f.dispatched[0]).toMatchObject({ runId: f.id, commandB64: "" });
});

test("the job timeout sent is the seconds actually reserved", async () => {
  const f = fixture({ computeSec: 120 });
  await f.pump.tick();
  expect(f.dispatched[0]).toMatchObject({ timeoutSec: 120 });
});

test("a queued order is stopped at the queue wait limit and cancelled once the provider confirms", async () => {
  const f = fixture({ computeSec: 120 });
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "queued", runner_started_at: null }];
  await f.pump.tick();
  f.advance(535_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.order(f.id)).toMatchObject({ state: "queued", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  // The provider confirms the queued order stopped without starting or charging.
  f.state.market.jobs = [{ ...f.job, status: "failed", runner_started_at: null, charged_uusd: 0 }];
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40"]);
  expect(f.list()[0]!.status).toBe("cancelled");
  expect(f.db.query<{ log: string | null }, [string]>("SELECT log FROM runs WHERE id = ?").get(f.id)?.log)
    .toBe("Runner did not start within the queue wait.");
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: 0 });
  expect(f.ledger.pending()).toEqual([]);
  const next = await nextRunOutcome(f);
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40", next]);
});

test("queue-wait cancellation failures keep the open order pending and retry until confirmed", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "queued", runner_started_at: null }];
  await f.pump.tick();
  f.state.cancelError = true;
  f.state.stopError = true;
  f.advance(540_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.order(f.id)).toMatchObject({ state: "queued", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.state.cancelError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.order(f.id)).toMatchObject({ state: "queued", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.state.stopError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40", "stop:16", "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.order(f.id)).toMatchObject({ state: "queued", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.state.market.jobs = [{ ...f.job, status: "failed", runner_started_at: null, charged_uusd: 0 }];
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40", "stop:16", "cancel:40", "stop:16", "cancel:40"]);
  expect(f.list()[0]!.status).toBe("cancelled");
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: 0 });
  expect(f.ledger.pending()).toEqual([]);
});

test("unconfirmed queue-wait cancellations keep the unstarted order pending past the settle bound and settle once confirmed", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "starting", runner_started_at: null }];
  await f.pump.tick();
  f.state.cancelError = true;
  f.state.stopError = true;
  f.advance(540_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  f.advance(360_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.order(f.id)).toMatchObject({ state: "starting", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  // One failing endpoint is still an unconfirmed cancellation.
  f.state.cancelError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40", "stop:16", "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.order(f.id)).toMatchObject({ state: "starting", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  // Once both cancel calls are confirmed, the unstarted order settles as before.
  f.state.stopError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40", "stop:16", "cancel:40", "stop:16", "cancel:40", "stop:16"]);
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "cancelled", log: "Runner did not start within the queue wait." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.ledger.pending()).toEqual([]);
});

test("an unconfirmed cancellation also keeps a workflow with no matching order pending past the settle bound", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [];
  f.state.cancelError = true;
  f.advance(540_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40"]);
  f.advance(360_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "cancel:40"]);
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.order(f.id)).toMatchObject({ finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.state.cancelError = false;
  f.advance(5_000);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("cancelled");
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.ledger.pending()).toEqual([]);
});

test("a job placed inside the queue bound runs and is not cancelled", async () => {
  const f = fixture({ computeSec: 120 });
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "queued", runner_started_at: null }];
  f.advance(500_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  expect(f.order(f.id)).toMatchObject({ state: "queued", finished_at: null });
  const start = 1_800_000_000_000 + 500_000;
  f.state.market.jobs = [{ ...f.job, status: "running", runner_started_at: start }];
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("running");
  expect(f.order(f.id)).toMatchObject({ state: "running" });
  expect(f.calls).toEqual([f.id]);
});

test("a workflow with no matching order is cancelled once its cancellation is confirmed past the queue wait limit", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [];
  f.state.cancelError = true;
  f.advance(540_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40"]);
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  expect(f.order(f.id)).toMatchObject({ finished_at: null });
  f.state.cancelError = false;
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "cancel:40"]);
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled" };
  await f.pump.tick();
  expect(f.calls.slice(0, 3)).toEqual([f.id, "cancel:40", "cancel:40"]);
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "cancelled", log: "Runner did not start within the queue wait." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.ledger.pending().map(t => t.id)).not.toContain(f.id);
});

describe("a run that never got a machine", () => {
  const unstarted = { status: "completed", conclusion: "cancelled" } as const;
  /** Dispatches the run, waits the queue wait out and lets GitHub confirm the cancellation. */
  async function wait(f: Fixture, run: number) {
    await f.pump.tick();
    f.state.workflow = { runId: run, jobId: run + 1, status: "in_progress", conclusion: null };
    f.advance(540_000);
    await f.pump.tick();
    f.state.workflow = { runId: run, jobId: run + 1, ...unstarted };
  }
  const closeCode = (f: Fixture, id: string) => f.db.query<{ close_reason: string | null }, [string]>("SELECT close_reason FROM sponsor_orders WHERE run_id = ?").get(id)?.close_reason;
  const note = (f: Fixture, id: string) => f.store.dueChecks(10).find((check) => check.id === id)!;

  test("goes back into the queue once for the same commit, runs once and is charged once", async () => {
    const f = fixture();
    f.db.query("INSERT INTO run_prs(run_id, pr) VALUES (?, 8)").run(f.id);
    await wait(f, 40);
    await f.pump.tick();
    const [again, first] = f.list();
    expect([again!.status, first!.status, again!.sha, f.list().length]).toEqual(["queued", "cancelled", first!.sha, 2]);
    expect(first).toMatchObject({ id: f.id, closed: "requeued", reason: expect.stringContaining("queued the same commit again") });
    expect(f.db.query("SELECT pr FROM run_prs WHERE run_id = ?").all(again!.id)).toEqual([{ pr: 8 }]);
    expect(note(f, f.id)).toMatchObject({ stage: "cancelled", conclusion: "cancelled", note: { title: expect.stringContaining("could not start this run in time"), summary: expect.stringContaining("No credits were charged") } });

    f.state.workflow = { runId: 50, jobId: 51, status: "completed", conclusion: "passed", log: "1 pass" };
    f.state.market.jobs = [{ ...f.job, id: "17", run_id: "50", github_job_id: "51", status: "done", conclusion: "success", runner_started_at: f.now(), runner_ended_at: f.now() + 9_000, seconds: 9, charged_uusd: 18 }];
    f.advance(10_000);
    await f.pump.tick();
    expect(f.list().map((run) => run.status)).toEqual(["passed", "cancelled"]);
    expect(f.db.query("SELECT run_id FROM sponsor_orders WHERE seconds > 0").all()).toEqual([{ run_id: again!.id }]);
    expect(f.dispatched.length).toBe(2);
  });

  test("is not queued a third time, and its words say how to run it again", async () => {
    const f = fixture();
    await wait(f, 40);
    await f.pump.tick();
    const again = f.list()[0]!.id;
    f.state.workflow = null;
    await wait(f, 50);
    await f.pump.tick();
    expect(f.list().map((run) => [run.id, run.status, run.closed])).toEqual([[again, "cancelled", "not-started"], [f.id, "cancelled", "requeued"]]);
    expect(note(f, again).note!.summary).toContain("push a new commit or close and reopen the pull request");
    expect(f.ledger.pending()).toEqual([]);
  });

  test("stays closed while GitHub has not said that its job is over, when its job ran after all, and after a stop", async () => {
    // GitHub accepted the cancellation but still lists the run: it could run yet.
    const open = fixture();
    await wait(open, 40);
    open.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
    open.advance(360_000);
    await open.pump.tick();
    expect(open.list().map((run) => [run.status, run.closed])).toEqual([["cancelled", "not-started"]]);

    const ran = fixture();
    await wait(ran, 40);
    ran.state.workflow = { runId: 40, jobId: 41, ...unstarted, ran: { start: ran.now() - 5_000, end: ran.now() } };
    await ran.pump.tick();
    expect(ran.list().map((run) => [run.status, run.closed])).toEqual([["cancelled", undefined]]);

    const stopped = fixture();
    await wait(stopped, 40);
    stopped.state.paused = true;
    await stopped.pump.tick();
    expect([stopped.list().length, closeCode(stopped, stopped.id)]).toEqual([1, null]);

    // A new head cancelled the run while it waited.
    const superseded = fixture();
    await wait(superseded, 40);
    superseded.db.query("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ?").run(superseded.now(), superseded.id);
    await superseded.pump.tick();
    expect([superseded.list().length, closeCode(superseded, superseded.id)]).toEqual([1, null]);
  });
});

test("a runner that starts past the start deadline is cancelled and settles cancelled", async () => {
  const f = fixture();
  await f.pump.tick();
  const start = 1_800_000_000_000 + 600_001;
  f.advance(600_001);
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "running", runner_started_at: start, seconds: 1 }];
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("running");
  f.advance(1_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 1, runner_started_at: start, runner_ended_at: start + 1_000,
    conclusion: "success", charged_uusd: 1, seller_earning_uusd: 0 }];
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("cancelled");
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16", "cancel:40", "stop:16"]);
});

for (const [form, log] of [["a log", "no-tests: nothing to run under the repository root\n"], ["a runner note", "[openci-runner] no-tests: no test files found\n"],
  ["a deploy-only note", "[openci-runner] no-tests: nothing was run: these workflows only deploy, publish or release, which OpenCI never does. To run tests, add .openci.yml with `command: <shell command>` at the repository root\n"]] as const) {
  test(`a run that finishes with ${form} starting no-tests: stays an error, is flagged, reports neutral and is not charged`, async () => {
    const f = fixture();
    await f.pump.tick();
    f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
    f.state.market.jobs = [f.job];
    await f.pump.tick();
    f.advance(41_000);
    f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "error", log };
    f.state.market.jobs = [{ ...f.job, status: "done", seconds: 41, runner_ended_at: f.job.runner_started_at + 41_000,
      conclusion: "success", charged_uusd: 41, seller_earning_uusd: 0 }];
    await f.pump.tick();
    expect(f.list()[0]).toMatchObject({ status: "error", noTests: true });
    expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
    expect(f.store.dueChecks(10).find(c => c.id === f.id)).toMatchObject({ stage: "neutral", note: noTestsNote(log) });
    expect(noTestsNote(log).summary === NO_TESTS_SUMMARY).toBe(form !== "a deploy-only note");
    expect(f.store.get(f.id, f.user)).toMatchObject({ status: "error", noTests: true });
    expect(f.live().recent[0]).toMatchObject({ status: "error", noTests: true });
  });
}

test("other OpenCI errors are not flagged as no tests", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(41_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "error", log: "[openci-runner] source archive exceeds the download size cap\n" };
  f.state.market.jobs = [{ ...f.job, status: "done", seconds: 41, runner_ended_at: f.job.runner_started_at + 41_000,
    conclusion: "success", charged_uusd: 41, seller_earning_uusd: 0 }];
  await f.pump.tick();
  expect(f.list()[0]!.noTests).toBeUndefined();
  expect(f.live().recent[0]!.noTests).toBeUndefined();
  expect(f.store.dueChecks(10).find(c => c.id === f.id)?.note?.summary).not.toBe(NO_TESTS_SUMMARY);
});

test("an unstarted order the provider never closes settles after the queue wait and frees the lane", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "starting", runner_started_at: null }];
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  f.advance(540_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id, "cancel:40", "stop:16"]);
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.order(f.id)).toMatchObject({ finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(359_999);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.order(f.id)).toMatchObject({ finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(1);
  await f.pump.tick();
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "cancelled", log: "Runner did not start within the queue wait." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now(), reserved: f.reserve, charged_uusd: null });
  expect(f.ledger.pending()).toEqual([]);
  expect(dailySpend(f.db, f.now() + DAY_MS)).toBe(0);
  const next = await nextRunOutcome(f);
  expect(f.calls).toContain(next);
  expect(f.ledger.pending().map(t => t.id)).toEqual([next]);
});

test("a future runner start keeps the queue wait open until the unstarted settle bound", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "starting", runner_started_at: f.now() + 10_000_000 }];
  await f.pump.tick();
  expect(f.db.query<{ started_at: number | null }, [string]>("SELECT started_at FROM sponsor_orders WHERE run_id = ?").get(f.id)?.started_at)
    .toBeNull();
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(540_000);
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("queued");
  expect(f.order(f.id)).toMatchObject({ finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(360_000);
  await f.pump.tick();
  expect(f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(f.id))
    .toEqual({ status: "cancelled", log: "Runner did not start within the queue wait." });
  expect(f.order(f.id)).toMatchObject({ state: "closed", finished_at: f.now() });
  expect(f.ledger.pending()).toEqual([]);
  const next = await nextRunOutcome(f);
  expect(f.calls).toContain(next);
  expect(f.ledger.pending().map(t => t.id)).toEqual([next]);
});

test("a job already started before the first observation is not cancelled as unstarted", async () => {
  const f = fixture();
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  const start = 1_800_000_000_000 + 300_000;
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, status: "running", runner_started_at: start, seconds: 0 }];
  f.advance(1_200_000);
  await f.pump.tick();
  expect(f.calls).toEqual([f.id]);
  expect(f.list()[0]!.status).toBe("running");
  expect(f.order(f.id)).toMatchObject({ state: "running", finished_at: null });
  expect(f.ledger.pending().map(t => t.id)).toEqual([f.id]);
  f.advance(41_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  f.state.market.jobs = [{ ...f.job, status: "done", runner_started_at: start, runner_ended_at: start + 41_000,
    seconds: 41, charged_uusd: 41, seller_earning_uusd: 0, conclusion: "success" }];
  await f.pump.tick();
  expect(f.list()[0]!.status).toBe("passed");
  expect(f.order(f.id)).toMatchObject({ state: "closed", charged_uusd: 41 });
  expect(f.calls).toEqual([f.id]);
  expect(f.ledger.pending()).toEqual([]);
});

test.each([
  ["missing-setup", "failed", "step 3 needs pnpm, and OpenCI left out step 2 (pnpm), which sets it up"],
  ["missing-secret", "failed", "step 4 (step 9 needs me) ran without TOKEN, which OpenCI never gets"],
  ["other", "failed", "a reason of a newer runner"],
  [null, "failed", null],
  [null, "passed", "step 3 needs pnpm, and OpenCI left out step 2 (pnpm), which sets it up"],
] as const)("why a failure is neutral is kept as a code: %s after %s", async (code, conclusion, notCode) => {
  const f = fixture();
  await settleError(f, { conclusion, log: "x\n[openci-runner] not the code: step 1 needs forged\n", scope: { ran: "test", jobs: 1, total: 1, more: false, notRun: [], tests: 0, leftOut: [], leftOutTotal: 0, notCode } });
  const kept = () => f.db.query<{ neutral_reason: string | null; seconds: number }, [string]>("SELECT neutral_reason, seconds FROM sponsor_orders WHERE run_id = ?").get(f.id)!;
  expect(kept().neutral_reason).toBe(code);
  expect(f.store.dueChecks(10).find((c) => c.id === f.id)?.conclusion === "neutral").toBe(code !== null);
  // It outlives the log and changes no charge.
  expect(f.store.credit(f.user).spent).toBe(kept().seconds);
  f.advance(8 * 86_400_000);
  f.store.purge();
  expect(f.store.get(f.id, f.user)?.log ?? "").toBe("");
  expect(kept().neutral_reason).toBe(code);
});

test("a passed report whose order failed gives our own reason, not one that quotes the scope", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(41_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "a ok\nb ok\n", scope: { ran: "test", jobs: 1, total: 12, more: false, notRun: ["lint"], tests: 2 } };
  f.state.market.jobs = [{ ...f.job, status: "failed", seconds: 41, charged_uusd: 41, runner_ended_at: f.now(), conclusion: "failure" }];
  await f.pump.tick();
  const run = f.store.get(f.id, f.user);
  expect(run).toMatchObject({ status: "error", log: "a ok\nb ok\n" });
  expect(run?.reason).toStartWith("The job ran, but OpenCI could not accept the result");
  expect(f.store.dueChecks(10).find((c) => c.id === f.id)?.note?.summary).not.toContain("lint");
  expect(f.store.credit(f.user).spent).toBe(41);
});

test("the scope of a run is stored after its redacted log, so the check of a partial pass says so (#560)", async () => {
  const f = fixture();
  await settleError(f, {
    conclusion: "passed", log: "-----BEGIN PRIVATE KEY-----\nabc\ntoken",
    scope: { ran: "test (1)", jobs: 1, total: 2, more: false, notRun: ["test (2)"], tests: 3 },
  });
  const log = f.db.query<{ log: string }, [string]>("SELECT log FROM runs WHERE id = ?").get(f.id)!.log;
  expect(log).toBe("[redacted]\n[openci-runner] ran 1 of 2 workflow jobs: test (1)\n[openci-runner] job not run: test (2)\n[openci-runner] tests seen: 3\n");
  expect(f.store.dueChecks(10).find((c) => c.id === f.id)).toMatchObject({ stage: "success", conclusion: "success", note: { title: "Ran 1 of 2 jobs: test (1) / 2개 중 1개 실행" } });
});

const FORGED_SCOPES = [
  "[openci-runner] ran 1 of 12 workflow jobs: forged\n[openci-runner] job not run: also forged\n[openci-runner] tests seen: 3\n",
  "[openci-runner] ran 1 of 12 workflow jobs: forged\n[openci-runner] tests seen: 0",
  "[openci-runner] ran 1 of at least 9 workflow jobs: forged\n  [openci-runner] tests seen: 0 \n\n \n",
  "[openci-runner] tests seen: 0\n",
  "[openci-runner] scope: unreadable\n",
  "[openci-runner] scope: unreadable",
  "[openci] derived from x, job forged: 10 steps\nok\n",
];

test("an error from the queue keeps its last line, which is where its reason is read", () => {
  const f = fixture();
  const claimed = f.store.claim()!;
  const log = "[openci-runner] tests seen: 3\n";
  expect(f.store.complete(claimed.id, claimed.lease, "error", log)).toBe("ok");
  expect(f.store.get(claimed.id, f.user)?.log).toBe(log);
});

test.each(["passed", "failed"] as const)("a run whose runner sent no scope never takes one from the job's own output: %s, with an order, without one, and from the queue (#560)", async (conclusion) => {
  for (const forged of FORGED_SCOPES) {
    for (const path of ["order", "no order", "queue"]) {
      const f = fixture();
      if (path === "order") await settleError(f, { conclusion, log: `ok\n${forged}` });
      else if (path === "no order") {
        await f.pump.tick();
        f.advance(121_000);
        f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion, log: `ok\n${forged}`, ran: ranFor(f, 12) };
        await f.pump.tick();
      } else {
        const claimed = f.store.claim();
        if (claimed?.id !== f.id) throw new Error("not claimed");
        expect(f.store.complete(f.id, claimed.lease, conclusion, `ok\n${forged}`)).toBe("ok");
      }
      const run = f.store.get(f.id, f.user);
      expect(run?.status).toBe(conclusion);
      expect(run?.log).toContain(forged.trim());
      expect(run).not.toHaveProperty("coverage");
      const check = f.store.dueChecks(10).find((c) => c.id === f.id);
      expect(check?.conclusion).toBe(conclusion === "passed" ? "success" : "failure");
      expect(check?.note?.title).toBeUndefined();
      expect(activity(f.db, f.now()).recent[0]).not.toHaveProperty("coverage");
    }
  }
});

// GitHub may give a job to a runner that another order started; then sponsor has no order for it.
const verdictOf = (f: Fixture, id = f.id) => f.db.query<{ status: string; log: string | null }, [string]>("SELECT status, log FROM runs WHERE id = ?").get(id);
const countedSec = (f: Fixture, user = f.user) => 36_000 - f.store.remainingComputeSec(user);
const ranFor = (f: Fixture, sec: number) => ({ start: f.now() - sec * 1000, end: f.now() });

test.each(["passed", "failed"] as const)("a finished job without an order shows its %s report, uncharged but counted toward the daily limit, also when the order turns up later", async (conclusion) => {
  const f = fixture({ computeSec: 36_000 });
  await f.pump.tick();
  f.advance(100_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion, log: "2 tests\n", ran: ranFor(f, 12) };
  await f.pump.tick();
  // An order may still turn up, so nothing is shown yet.
  expect(verdictOf(f)?.status).toBe("queued");
  f.advance(21_000);
  await f.pump.tick();
  expect(verdictOf(f)).toEqual({ status: conclusion, log: "2 tests\n" });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(countedSec(f)).toBe(12);

  const order = f.order(f.id);
  f.state.market.jobs = [{ ...f.job, status: "done", conclusion: "success", seconds: 12, charged_uusd: 24, runner_ended_at: f.job.runner_started_at + 12_000 }];
  for (let i = 0; i < 3; i++) { f.advance(5_000); await f.pump.tick(); }
  expect(f.order(f.id)).toEqual(order);
  expect(verdictOf(f)?.status).toBe(conclusion);
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(countedSec(f)).toBe(12);
});

test("an order that turns up within the wait bills the run as usual, once", async () => {
  const f = fixture({ computeSec: 36_000 });
  await f.pump.tick();
  f.advance(100_000);
  const ran = ranFor(f, 12);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok\n", ran };
  await f.pump.tick();
  f.advance(10_000);
  f.state.market.jobs = [{ ...f.job, status: "done", conclusion: "success", seconds: 12, charged_uusd: 24, runner_started_at: ran.start, runner_ended_at: ran.end }];
  await f.pump.tick();
  expect(verdictOf(f)?.status).toBe("passed");
  f.state.market.jobs = [];
  f.advance(130_000);
  await f.pump.tick();
  expect(f.store.credit(f.user).spent).toBe(12);
  expect(countedSec(f)).toBe(12);
});

test("without a passed or failed report a job without an order stays an error, and a cancelled run stays cancelled", async () => {
  for (const [workflow, counted] of [
    [{ conclusion: "error" }, 12], // no report: the log is missing or carries no valid marker
    [{ conclusion: "error", log: "could not start\n" }, 12],
    [{ conclusion: "cancelled", ran: undefined }, 0], // no runner ever took the job
  ] as const) {
    const f = fixture({ computeSec: 36_000 });
    await f.pump.tick();
    f.advance(121_000);
    f.state.workflow = { runId: 40, jobId: 41, status: "completed", ran: ranFor(f, 12), ...workflow };
    await f.pump.tick();
    expect(verdictOf(f)).toEqual({ status: "error", log: "No matching runner job." });
    expect(f.store.credit(f.user).spent).toBe(0);
    expect(countedSec(f)).toBe(counted);
  }
  // Cancelled by its owner, or by the stop switch; the time was used, so it counts.
  for (const byOwner of [true, false]) {
    const f = fixture({ computeSec: 36_000 });
    await f.pump.tick();
    f.advance(121_000);
    if (byOwner) f.db.run("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ?", [f.now(), f.id]);
    else f.state.paused = true;
    f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok\n", ran: ranFor(f, 12) };
    for (let i = 0; i < 2; i++) await f.pump.tick();
    expect(verdictOf(f)?.status).toBe("cancelled");
    expect(f.store.credit(f.user).spent).toBe(0);
    expect(countedSec(f)).toBe(12);
  }
});

test("an account sees only a few results without an order in 24 hours, also after deleting itself and coming back", async () => {
  const f = fixture(); // the limits as shipped
  let n = 0;
  const settle = async (conclusion: "passed" | "failed", id: string) => {
    f.state.workflow = null;
    await f.pump.tick();
    expect(f.calls).toContain(id);
    f.advance(121_000);
    n += 1;
    f.state.workflow = { runId: 40 + n, jobId: 140 + n, status: "completed", conclusion, log: "2 tests\n", ran: ranFor(f, 12) };
    await f.pump.tick();
    return verdictOf(f, id);
  };
  const next = (user = f.user) => {
    const r = f.store.enqueue({ repo: f.store.getRepo(22)!, sha: (n + 1).toString(16).padStart(40, "0"), pr: null, userId: user });
    if (!r.ok) throw new Error(r.message);
    return r.run.id;
  };
  const refused = { status: "error", log: "No matching runner job." };
  expect((await settle("passed", f.id))?.status).toBe("passed");
  expect((await settle("failed", next()))?.status).toBe("failed");
  expect((await settle("passed", next()))?.status).toBe("passed");
  expect(await settle("passed", next())).toEqual(refused);
  expect(await settle("failed", next())).toEqual(refused);
  expect(f.store.credit(f.user).spent).toBe(0);

  f.store.deleteUser(f.user);
  const back = f.store.upsertUser("example@local.test", 1);
  f.store.enableRepo(f.repo, back);
  f.store.purge();
  expect(await settle("passed", next(back))).toEqual(refused);
  f.store.deleteUser(back);
  const again = f.store.upsertUser("example@local.test", 1);
  f.store.enableRepo(f.repo, again);
  expect(await settle("passed", next(again))).toEqual(refused);
  f.advance(DAY_MS);
  f.store.purge();
  expect(f.db.query("SELECT 1 FROM deleted_runs").all()).toEqual([]);
  expect((await settle("passed", next(again)))?.status).toBe("passed");
});

test("a deleted account's result without an order is kept for 24 hours from its close, not from its request or its job's end", async () => {
  const f = fixture();
  await f.pump.tick();
  const ran = ranFor(f, 12);
  f.advance(121_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok\n", ran };
  await f.pump.tick();
  expect(verdictOf(f)?.status).toBe("passed");
  f.store.deleteUser(f.user);
  const kept = () => f.db.query<{ run_id: string }, []>("SELECT run_id FROM deleted_runs").all().map(r => r.run_id);
  f.advance(DAY_MS - 1);
  f.store.purge();
  expect(kept()).toEqual([f.id]);
  f.advance(1);
  f.store.purge();
  expect(kept()).toEqual([]);
});

test("a run closed at no charge gives its reservation back; one that no runner took is closed as before", async () => {
  for (const [workflow, left] of [
    [{ conclusion: "passed", log: "ok\n" }, 0],
    [{ conclusion: "error" }, 0],
    [{ conclusion: "cancelled", ran: undefined }, RESERVED],
  ] as const) {
    const f = fixture();
    await f.pump.tick();
    expect(dailySpend(f.db, f.now())).toBe(RESERVED);
    f.advance(121_000);
    f.state.workflow = { runId: 40, jobId: 41, status: "completed", ran: ranFor(f, 12), ...workflow };
    await f.pump.tick();
    expect(f.order(f.id)?.state).toBe("closed");
    expect(dailySpend(f.db, f.now())).toBe(left);
  }
});

test("a run that is closed already keeps its record when another server settles it late", async () => {
  const f = fixture({ computeSec: 36_000 });
  await f.pump.tick();
  const [ticket] = f.ledger.pending();
  f.ledger.finish(ticket!, "error", "closed first");
  const closed = f.order(f.id);
  expect(f.ledger.finishUnmatched(ticket!, "passed", "ok\n", { start: f.now(), end: f.now() + 12_000 }, true)).toBe(0);
  f.advance(20_000);
  expect(f.order(f.id)).toEqual(closed);
  expect(verdictOf(f)).toEqual({ status: "error", log: "closed first" });
  expect(countedSec(f)).toBe(0);
});

test("a run whose time is recorded already is not counted again", async () => {
  const f = fixture({ computeSec: 36_000 });
  await f.pump.tick();
  const [ticket] = f.ledger.pending();
  const start = f.now();
  f.advance(121_000);
  f.db.run("INSERT INTO attempts(run_id,user_id,started_at,limit_ms,ended_at) VALUES (?,?,?,?,?)", [f.id, f.user, start, LIMIT_MS, start + 12_000]);
  f.ledger.finishUnmatched(ticket!, "passed", "ok\n", { start, end: start + 12_000 }, true);
  expect(countedSec(f)).toBe(12);
});

test("the time of a reported job without an order counts however late the run is closed", async () => {
  const LATE = 545_000; // past the queue wait limit, which closes such a run as cancelled
  for (const [conclusion, cancelled] of [["error", false], ["cancelled", false], ["error", true], ["cancelled", true]] as const) {
    const f = fixture({ computeSec: 36_000 });
    await f.pump.tick();
    f.advance(LATE);
    if (cancelled) f.db.run("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ?", [f.now(), f.id]);
    f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion, log: "stopped\n", ran: ranFor(f, 500) };
    for (let i = 0; i < 2; i++) await f.pump.tick();
    expect(verdictOf(f)?.status).toBe("cancelled");
    expect(f.store.credit(f.user).spent).toBe(0);
    expect(countedSec(f)).toBe(500);
  }
  const f = fixture({ computeSec: 36_000 });
  await f.pump.tick();
  f.advance(LATE);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok\n", ran: ranFor(f, 500) };
  await f.pump.tick();
  expect(verdictOf(f)?.status).toBe("passed");
  expect(countedSec(f)).toBe(500);
});

test("a job without an order keeps what the run covered, so the check of one job of several says so", async () => {
  for (const [scope, line, conclusion, title] of [
    [{ ran: "test", jobs: 1, total: 12, more: false, notRun: ["lint"], tests: 3 }, "[openci-runner] ran 1 of 12 workflow jobs: test", "success", "Ran 1 of 12 jobs: test / 12개 중 1개 실행"],
    [null, "[openci-runner] scope: unreadable", "neutral", "Unknown which jobs ran / 실행한 범위를 알 수 없음"],
  ] as const) {
    const f = fixture();
    await f.pump.tick();
    f.advance(121_000);
    f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok\n", ran: ranFor(f, 12), scope: scope && { ...scope, notRun: [...scope.notRun] } };
    await f.pump.tick();
    expect(verdictOf(f)?.log).toContain(line);
    expect(f.store.dueChecks(10).find((check) => check.id === f.id)).toMatchObject({ conclusion, note: { title } });
  }
});

test("an order another server matched in the meantime settles the run and is counted once", async () => {
  const f = fixture({ computeSec: 36_000 });
  await f.pump.tick();
  const [stale] = f.ledger.pending();
  const start = f.now();
  f.advance(121_000);
  const ran = { start, end: start + 12_000 };
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok\n", ran };
  f.ledger.observe(stale!, marketSnapshot({ ...f.state.market, jobs: [{ ...f.job, seconds: 12 }] }, f.policy).jobs[0]!);
  expect(f.ledger.finishUnmatched(stale!, "passed", "ok\n", ran, true)).toBe(0);
  f.state.market.jobs = [{ ...f.job, status: "done", conclusion: "success", seconds: 12, charged_uusd: 24, runner_ended_at: ran.end }];
  await f.pump.tick();
  expect(verdictOf(f)?.status).toBe("passed");
  expect(f.store.credit(f.user).spent).toBe(12);
  expect(countedSec(f)).toBe(12);
});

test("two servers that settle the same job without an order count its time once", async () => {
  const f = fixture({ computeSec: 36_000 });
  await f.pump.tick();
  const [ticket] = f.ledger.pending();
  const ran = { start: f.now(), end: f.now() + 12_000 };
  f.advance(121_000);
  expect(f.ledger.finishUnmatched(ticket!, "passed", "ok\n", ran, true)).toBe(1);
  expect(f.ledger.finishUnmatched(ticket!, "failed", "late\n", ran, true)).toBe(0);
  expect(verdictOf(f)).toEqual({ status: "passed", log: "ok\n" });
  expect(countedSec(f)).toBe(12);
});

test("an order matched before and gone from the list is settled as before, with its seconds", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, seconds: 5 }];
  await f.pump.tick();
  f.advance(121_000);
  f.state.market.jobs = [];
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok\n", ran: ranFor(f, 100) };
  await f.pump.tick();
  expect(verdictOf(f)).toEqual({ status: "error", log: "No matching runner job." });
  expect(f.store.credit(f.user).spent).toBe(5);
});

test("the runner's time is charged once when sponsor moves the session from the cancelled order to the job that used it", async () => {
  const flows = new Map<string, DispatchInfo>();
  const f = fixture({ computeSec: 36_000, userConcurrency: 2, find: async (id) => flows.get(String(id)) ?? null });
  Object.defineProperty(f.store, "dispatchLanes", { get: () => 2 });
  await f.pump.tick();
  flows.set(f.id, { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled" });
  f.db.run("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ?", [f.now(), f.id]);
  const start = f.now();
  f.advance(20_000);
  f.state.market.jobs = [{ ...f.job, seconds: 20, runner_started_at: start }];
  const taken = f.enqueue("b".repeat(40));
  await f.pump.tick();
  expect(f.calls).toContain(taken);
  f.advance(12_000);
  flows.set(taken, { runId: 50, jobId: 51, status: "completed", conclusion: "passed", log: "ok\n", ran: ranFor(f, 12) });
  f.state.market.jobs = [
    { ...f.job, status: "failed", seconds: 0, runner_started_at: null },
    { ...f.job, id: "17", run_id: "50", github_job_id: "51", status: "done", conclusion: "success", seconds: 32, charged_uusd: 64, runner_started_at: start, runner_ended_at: f.now() },
  ];
  for (let i = 0; i < 3; i++) { await f.pump.tick(); f.advance(130_000); }
  expect(verdictOf(f)?.status).toBe("cancelled");
  expect(verdictOf(f, taken)?.status).toBe("passed");
  expect(f.store.credit(f.user).spent).toBe(32);
});

test("a job without an order takes no report of another run, job or attempt", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const marker = `OPENCI_REPORT:${btoa(JSON.stringify({ status: "passed", log: "ok\n" }))}\n`;
  const settle = async (over: { title?: (id: string) => string; run?: Record<string, unknown>; job?: Record<string, unknown>; log?: string }) => {
    const target = `Example/kit@${"a".repeat(40)}`;
    let id = "";
    const github = new DispatchGitHub({ appId: "1", installationId: 7, privateKey, fetchFn: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/access_tokens")) return Response.json({ token: "ghs_test", repositories: [{ full_name: DISPATCH_REPO }] }, { status: 201 });
      if (url.includes("/workflows/")) return Response.json({ workflow_runs: [{ id: 40, display_title: over.title?.(id) ?? `OpenCI ${id} ${target}`, event: "workflow_dispatch", head_branch: "main",
        run_attempt: 1, status: "completed", conclusion: "success", repository: { full_name: DISPATCH_REPO }, ...over.run }] });
      if (url.includes("/attempts/")) return Response.json({ jobs: [{ id: 41, name: "OpenCI", run_id: 40, run_attempt: 1, status: "completed", conclusion: "success",
        runner_id: 7, started_at: "2027-01-15T08:00:00Z", completed_at: "2027-01-15T08:00:12Z", ...over.job }] });
      return new Response(over.log ?? marker);
    }) as typeof fetch });
    const f = fixture({ computeSec: 36_000, find: (runId) => github.find(runId) });
    id = f.id;
    await f.pump.tick();
    f.advance(121_000);
    await f.pump.tick();
    return { status: verdictOf(f)!.status, counted: countedSec(f), spent: f.store.credit(f.user).spent };
  };
  expect(await settle({})).toEqual({ status: "passed", counted: 12, spent: 0 });
  for (const over of [
    { title: () => "OpenCI 00000000-0000-4000-8000-000000000000" },
    { title: (id: string) => `OpenCI ${id} not-a-target` },
    { run: { event: "push" } }, { run: { head_branch: "other" } }, { run: { repository: { full_name: "someone/openci-runs" } } },
    { job: { name: "other" } }, { job: { run_id: 99 } }, { job: { run_attempt: 2 } },
    { log: "OPENCI_REPORT:not base64\n" }, { log: `printed: ${marker}` }, { log: `${marker}OPENCI_REPORT:%%%\n` }, { log: "" },
  ]) {
    const { status, spent } = await settle(over);
    expect({ over: Object.keys(over), passed: status === "passed", spent }).toEqual({ over: Object.keys(over), passed: false, spent: 0 });
  }
});

// What sponsor wrote about a failed order; none of it may reach a customer (#571).
const PRIVATE_REASON = "machine gpu-box-7 of seller acme is tier open, listing supplier-private needs max_usd_per_hour 1.8";
async function closedOrder(workflow: Partial<DispatchInfo>, record: Record<string, unknown>, wait = 200_000) {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.advance(41_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", reported: "passed", log: "12 passed\nok\n", ...workflow };
  f.state.market.jobs = [{ ...f.job, status: "failed", conclusion: null, reason: PRIVATE_REASON, seconds: 0, charged_uusd: 0,
    runner_ended_at: f.job.runner_started_at + 41_000, ...record }];
  await f.pump.tick();
  f.advance(wait);
  await f.pump.tick();
  f.db.run("UPDATE sponsor_orders SET public_until = ?", [f.now() + 90_000]);
  const shown = { run: f.list()[0]!, activity: f.live().recent[0]!, check: f.store.dueChecks(9).find((due) => due.id === f.id)! };
  for (const secret of ["gpu-box-7", "acme", "supplier-private", "max_usd"]) {
    expect(JSON.stringify(shown)).not.toContain(secret);
    expect(JSON.stringify(f.db.query("SELECT * FROM sponsor_orders").all())).not.toContain(secret);
  }
  return { f, ...shown };
}

test("a passed job whose order sponsor closed as failed says that the result was not accepted, and that it was free", async () => {
  const { f, run, activity, check } = await closedOrder({}, {});
  expect(run).toMatchObject({ status: "error", closed: "not-accepted", reason: expect.stringContaining("could not accept the result") });
  expect(run.billedSeconds).toBeUndefined();
  expect(activity).toMatchObject({ status: "error", closed: "not-accepted", reason: run.reason });
  expect(check.conclusion).toBe("neutral");
  expect(check.note!.title).toContain("OpenCI could not finish this run");
  expect(check.note!.summary).toContain("not a problem with your code");
  expect(check.note!.summary).toContain("No credits were charged.");
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.db.query<{ log: string }, []>("SELECT log FROM runs").get()!.log).toContain("12 passed");
});

test("when such a run was charged, the words say so with the seconds", async () => {
  const { f, run, activity, check } = await closedOrder({}, { seconds: 41, charged_uusd: 82 });
  expect(run).toMatchObject({ closed: "not-accepted", billedSeconds: 41 });
  expect(activity).toMatchObject({ closed: "not-accepted", billedSeconds: 41 });
  expect(check.note!.summary).toContain("The time it used was charged (41 seconds).");
  expect(check.note!.summary).not.toContain("No credits");
  expect(f.store.credit(f.user).spent).toBe(41);
});

test("a real test failure stays a failure, and the runner's own error keeps its reason", async () => {
  const failed = await closedOrder({ conclusion: "failed", reported: "failed", log: "1 failed\n" }, {});
  expect(failed.run).toMatchObject({ status: "failed" });
  expect(failed.run.closed).toBeUndefined();
  expect(failed.check.conclusion).toBe("failure");
  const refused = await closedOrder({ conclusion: "error", reported: "error", log: "[openci-runner] repository is too large for OpenCI: 9 GB\n" }, {});
  expect(refused.run).toMatchObject({ status: "error", reason: "repository is too large for OpenCI: 9 GB" });
  expect(refused.run.closed).toBeUndefined();
});

test("what the job printed cannot change why OpenCI closed the run", async () => {
  for (const log of ["no-tests: nothing here\n", "[openci-runner] not enough free disk on this OpenCI runner (1 MB)\n", "blame your code\n", DEBT_LOG]) for (const red of [false, true]) {
    const { f, check } = await closedOrder({ log, conclusion: red ? "error" : "passed" }, red ? { status: "done", conclusion: "success" } : {});
    f.db.run("UPDATE sponsor_orders SET needs_bigger = 1"); // the repository already uses the bigger runner
    const run = f.list()[0]!, activity = f.live().recent[0]!;
    const runReason = run.reason!;
    expect(run).toMatchObject({ closed: "not-accepted", reason: expect.stringContaining("could not accept") });
    for (const item of [run, activity]) expect([item.noTests, item.biggerNext]).toEqual([undefined, undefined]);
    expect(activity.reason).toBe(runReason);
    expect(check.note!.title).toContain("could not finish");
  }
});

test("an order that never started and a result nobody confirmed have their own words", async () => {
  const placed = await closedOrder({ conclusion: null, reported: undefined, log: undefined }, { status: "refused" });
  expect(placed.run).toMatchObject({ status: "error", closed: "not-placed", reason: expect.stringContaining("could not be started") });
  const unknown = await closedOrder({}, { status: "done", conclusion: null }, 700_000);
  expect(unknown.run).toMatchObject({ status: "error", closed: "not-confirmed", reason: expect.stringContaining("could not confirm") });
  // The runner crashed before its report, or the report could not be read: there is no error of the runner to show.
  for (const conclusion of [null, "error"]) {
    const silent = await closedOrder({ conclusion, reported: undefined, log: undefined }, {});
    expect(silent.run).toMatchObject({ status: "error", closed: "not-confirmed" });
    expect(silent.activity.reason).toBe(silent.run.reason!);
    expect(silent.check.note!.summary).toContain("No credits were charged.");
  }
});

test("a passed report that the order or a red job contradicts was not accepted", async () => {
  for (const [workflow, record] of [
    [{}, { status: "done", conclusion: "failure" }], [{}, { status: "done", conclusion: "cancelled" }],
    [{ conclusion: "error" }, { status: "done", conclusion: "success" }], [{ conclusion: "error" }, { status: "done", conclusion: null }],
    ...["timed_out", "action_required", "skipped", "stale", "neutral", null].map((conclusion) => [{ conclusion }, { status: "done", conclusion: "success" }] as const),
  ] as const) expect((await closedOrder(workflow, record, 700_000)).run).toMatchObject({ status: "error", closed: "not-accepted" });
});

test("every error close keeps the runner's own error, and tells a contradicted result from a machine that never started", async () => {
  const noStart = { status: "failed", runner_started_at: null, runner_ended_at: null };
  const noEnd = { status: "done", conclusion: "success", runner_ended_at: null };
  const memory = "[openci-runner] no supported test layout: needs a bigger runner (the build ran out of memory on this one)\n";
  const own = { conclusion: "error", log: "[openci-runner] repository is too large for OpenCI: 9 GB\n" };
  for (const record of [{}, noEnd]) {
    const { run, activity, check } = await closedOrder({ ...own, reported: "error" }, record, 700_000);
    expect(run).toMatchObject({ status: "error", reason: "repository is too large for OpenCI: 9 GB" });
    expect([run.closed, activity.closed, activity.reason]).toEqual([undefined, undefined, run.reason]);
    expect(check.note!.summary).toContain("repository is too large");
  }
  for (const [workflow, record, closed] of [
    [{}, { status: "refused" }, "not-accepted"], [{}, { ...noEnd, status: "failed", conclusion: null }, "not-accepted"], [{}, noEnd, "not-confirmed"],
    [{ reported: undefined, log: undefined }, noEnd, "not-confirmed"],
    [{ conclusion: "failed", reported: "failed", log: "1 failed\n" }, { status: "refused" }, "not-confirmed"],
    // Said to have never started, so it is free: the runner's memory or disk words, which speak of a charge or a bigger runner, are not shown.
    [{ ...own, reported: "error" }, { status: "refused" }, "not-confirmed"], [{ ...own, reported: "error" }, noStart, "not-confirmed"],
    [{ conclusion: "error", reported: "error", limit: "memory", log: memory }, { status: "refused", seconds: 30, charged_uusd: 60 }, "not-confirmed"],
    [{ conclusion: "error", reported: "error", log: DISK_NOTE }, { status: "refused", seconds: 30, charged_uusd: 60 }, "not-confirmed"],
  ] as const) {
    const { f, run, activity, check } = await closedOrder(workflow, record, 700_000);
    expect(run).toMatchObject({ status: "error", closed });
    expect([activity.closed, activity.reason, activity.biggerNext, run.biggerNext]).toEqual([closed, run.reason, undefined, undefined]);
    expect(check.note!.summary).toContain("No credits were charged.");
    expect(f.store.credit(f.user).spent).toBe(0);
  }
});

test("a run that was cancelled before its order was refused keeps no reason", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  f.db.run("UPDATE runs SET status = 'cancelled', finished_at = ?", [f.now()]);
  f.state.market.jobs = [{ ...f.job, status: "refused", conclusion: null, runner_started_at: null, runner_ended_at: null }];
  await f.pump.tick();
  expect(f.db.query("SELECT state, close_reason FROM sponsor_orders").get()).toEqual({ state: "closed", close_reason: null });
});

test("a code this version does not know is not shown", async () => {
  const { f } = await closedOrder({}, {});
  f.db.run("UPDATE sponsor_orders SET close_reason = 'toString'");
  expect(f.list()[0]!.closed).toBeUndefined();
  expect(f.live().recent[0]!.closed).toBeUndefined();
});

test("an order without a confirmed end says so when it is an error, and a stopped run keeps no reason", async () => {
  const reason = (f: Fixture) => f.db.query<{ close_reason: string | null }, []>("SELECT close_reason FROM sponsor_orders").get()!.close_reason;
  const open = await closedOrder({}, { status: "done", conclusion: "success", runner_ended_at: null }, 330_000);
  expect(open.run).toMatchObject({ status: "error", closed: "not-confirmed" });
  expect(reason(open.f)).toBe("not-confirmed");

  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled" };
  f.state.market.jobs = [{ ...f.job, status: "failed", conclusion: null, runner_ended_at: f.now() + 1000 }];
  f.advance(200_000);
  await f.pump.tick();
  expect(f.list()[0]).toMatchObject({ status: "cancelled" });
  expect(reason(f)).toBeNull();
});

test("a database from before the close reason gets the column", () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-close-"));
  try {
    const path = join(dir, "openci.sqlite");
    const old = openDb(path);
    old.run("ALTER TABLE sponsor_orders DROP COLUMN close_reason");
    old.close();
    const db = openDb(path);
    expect(db.query("SELECT close_reason FROM sponsor_orders").all()).toEqual([]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("issue #617: a closed order whose sponsor job reappears with its confirmed charge is filled and frees the daily cap", async () => {
  const f = fixture();
  f.policy.daily = f.reserve + 60;
  await f.pump.tick();
  expect(f.order(f.id)?.state).toBe("dispatching");
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ order_id: "16" });
  f.advance(121_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok" };
  f.state.market.jobs = [];
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "closed", charged_uusd: null, reserved: f.reserve });
  expect(dailySpend(f.db, f.now())).toBe(f.reserve);
  const next = f.enqueue("b".repeat(40));
  f.state.market.jobs = [finalJob(f)];
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ charged_uusd: 60, seller_uusd: 50 });
  expect(f.order(next)?.requested_at).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(60);
  await f.pump.tick();
  expect(f.order(next)?.requested_at).not.toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(60 + f.reserve);
});

test("a closed order takes its real charge once the sponsor job is final and never overwrites it", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
  f.state.market.jobs = [finalJob(f, { status: "running", runner_ended_at: null, charged_uusd: 5_000 })];
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(f.reserve);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("reservation kept")]);
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
  f.state.market.jobs = [finalJob(f, { charged_uusd: 5_000, seller_earning_uusd: 4_000 })];
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ charged_uusd: 5_000, seller_uusd: 4_000 });
  expect(dailySpend(f.db, f.now())).toBe(5_000);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(2);
  expect(f.state.logs[1]).toContain("filled 5000 uusd");
  f.state.market.jobs = [finalJob(f, { charged_uusd: 9_999, seller_earning_uusd: 8_888 })];
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ charged_uusd: 5_000, seller_uusd: 4_000 });
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(2);
});

test("filling a closed order leaves the run, its seconds, its end and the customer's balance unchanged", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41, seconds: 41 });
  const runSql = "SELECT status, log, started_at, finished_at, attempts FROM runs WHERE id = ?";
  const orderSql = `SELECT state, order_id, requested_at, reserved, seconds, finished_at, ended_at, tests_ran, disk_billed, bigger, close_reason, neutral_reason
    FROM sponsor_orders WHERE run_id = ?`;
  const runBefore = f.db.query(runSql).get(runId);
  const orderBefore = f.db.query(orderSql).get(runId);
  const creditBefore = f.store.credit(f.user);
  f.state.market.jobs = [finalJob(f, { charged_uusd: 60 })];
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBe(60);
  expect(f.db.query(runSql).get(runId)).toEqual(runBefore);
  expect(f.db.query(orderSql).get(runId)).toEqual(orderBefore);
  expect(f.store.credit(f.user)).toEqual(creditBefore);
});

test("a stored charge and an explicit zero from finishUnmatched are never overwritten", async () => {
  const f = fixture({ queued: false });
  const stored = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41, charged: 500 });
  const zero = seedClosedOrder(f, { orderId: null, ghRun: 42, ghJob: 43, charged: 0 });
  f.state.market.jobs = [finalJob(f), finalJob(f, { id: "17", run_id: "42", github_job_id: "43", charged_uusd: 90 })];
  await f.pump.tick();
  expect(f.order(stored)?.charged_uusd).toBe(500);
  expect(f.order(zero)?.charged_uusd).toBe(0);
  expect(dailySpend(f.db, f.now())).toBe(500);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([]);
});

test("an order closed by finishUnmatched stays at 0 when the sponsor job later shows a charge", async () => {
  const f = fixture();
  await f.pump.tick();
  f.advance(121_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "passed", log: "ok\n", ran: { start: f.now() - 12_000, end: f.now() } };
  f.state.market.jobs = [];
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "closed", charged_uusd: 0, order_id: null });
  expect(dailySpend(f.db, f.now())).toBe(0);
  f.state.market.jobs = [finalJob(f, { id: "16", run_id: "40", github_job_id: "41", charged_uusd: 60 })];
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(f.id)?.charged_uusd).toBe(0);
  expect(dailySpend(f.db, f.now())).toBe(0);
});

test("closed-order fills read GitHub through the tick's one shared lookup", async () => {
  const f = fixture({ queued: false });
  const proof = seedClosedOrder(f, { orderId: null, ghRun: 40, ghJob: 41 });
  const blocked = seedClosedOrder(f, { orderId: null, ghRun: 50, ghJob: 51 });
  f.state.market.jobs = [];
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled", noRunner: true };
  await f.pump.tick();
  expect(f.order(proof)?.charged_uusd).toBe(0);
  expect(f.order(blocked)?.charged_uusd).toBeNull();
  // One lookup per tick: a second call would run the ETag cache's unused-entry cleanup again and drop answers the tick still uses.
  expect(f.state.lookupCalls).toBe(1);
});

test("two servers fill one closed order once, keeping the first confirmed charge", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
  f.state.market.jobs = [finalJob(f, { charged_uusd: 60 })];
  let reached!: () => void;
  const atMarket = new Promise<void>(resolve => { reached = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const secondLogs: string[] = [];
  const second = new Pump(new SponsorLedger(f.db, f.store, f.now), {
    github: { lookup: async () => ({ find: async () => null }), dispatch: async () => true, cancel: async () => {} },
    buyer: {
      policy: f.policy,
      market: async () => {
        reached();
        await gate;
        return marketSnapshot({ ...f.state.market, jobs: [finalJob(f, { charged_uusd: 70 })] }, f.policy);
      },
      order: async () => null,
      stop: async () => {},
    },
    visible: async () => true,
    stopped: () => true,
    log: (message) => secondLogs.push(message),
  }, f.now);
  const secondTick = second.tick();
  await atMarket;
  await f.pump.tick();
  release();
  await secondTick;
  expect(f.order(runId)?.charged_uusd).toBe(60);
  expect(dailySpend(f.db, f.now())).toBe(60);
  expect(f.state.logs.filter(l => l.includes("filled"))).toHaveLength(1);
  expect(secondLogs.filter(l => l.includes("filled"))).toEqual([]);
});

test("a closed order with no order number settles at 0 only with GitHub's ended job and a covering empty sponsor list", async () => {
  for (const mode of ["empty", "margin", "older"] as const) {
    const f = fixture();
    await f.pump.tick();
    f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
    await f.pump.tick();
    const margin = CHARGE_LIST_MARGIN_MS + (mode === "older" ? 1_000 : 0);
    const fillers = mode === "empty" ? [] : Array.from({ length: 50 }, (_, i) => finalJob(f, {
      id: String(100 + i), run_id: String(1_000 + i), github_job_id: String(2_000 + i),
      seconds: 1, runner_started_at: f.now() - 2_000, runner_ended_at: f.now() - 1_000, charged_uusd: 1, seller_earning_uusd: 0,
      created_at: f.now() - margin + i,
    }));
    f.advance(121_000);
    f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled", noRunner: true };
    f.state.market.jobs = fillers;
    await f.pump.tick();
    expect({ mode, order: f.order(f.id) }).toMatchObject({ mode, order: { state: "closed", order_id: null, gh_run: 40, gh_job: 41, charged_uusd: 0 } });
    expect(dailySpend(f.db, f.now())).toBe(0);
    expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("settled 0")]);
  }
});

test("proof of 0 is refused when sponsor's list clock is 120 seconds behind with 50 newer rows", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: null, ghRun: 40, ghJob: 41 });
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled", noRunner: true };
  f.state.market.jobs = Array.from({ length: 50 }, (_, i) => finalJob(f, {
    id: String(100 + i), run_id: String(1_000 + i), github_job_id: String(2_000 + i),
    seconds: 1, runner_started_at: f.now() - 2_000, runner_ended_at: f.now() - 1_000, charged_uusd: 1, seller_earning_uusd: 0,
    created_at: f.now() + 1_000 + i - 120_000,
  }));
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(f.reserve);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("scrolled past")]);
});

test("a done CI job on a lender or unknown listing keeps the reservation, logs once and is not filled by a later figure", async () => {
  for (const [name, runners, jobListing] of [
    ["lender provider null", [listing({ slug: "lender-box", provider: null })], "lender-box"],
    ["unknown slug", [listing({ slug: "provider-box", provider: "provider-a" })], "unknown-box"],
  ] as const) {
    const f = fixture({ queued: false });
    const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
    const started = f.job.runner_started_at;
    f.state.market.runners = [...runners];
    f.state.market.jobs = [finalJob(f, { listing: jobListing, seconds: 10, charged_uusd: 1_000, runner_started_at: started, runner_ended_at: started + 3_000 })];
    await f.pump.tick();
    expect({ name, charged: f.order(runId)?.charged_uusd, spend: dailySpend(f.db, f.now()) }).toEqual({ name, charged: null, spend: f.reserve });
    expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("lender listing or unknown")]);
    f.state.market.jobs = [finalJob(f, { listing: jobListing, seconds: 300, charged_uusd: 30_000, runner_started_at: started, runner_ended_at: started + 3_000 })];
    f.advance(CHARGE_RETRY_MS);
    await f.pump.tick();
    expect({ name, charged: f.order(runId)?.charged_uusd }).toEqual({ name, charged: null });
    expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
  }
});

test("a CI job on a lender or unknown listing without an end stops retrying with the same single log line", async () => {
  for (const [name, runners, jobListing] of [
    ["lender provider null", [listing({ slug: "lender-box", provider: null })], "lender-box"],
    ["unknown slug", [listing({ slug: "provider-box", provider: "provider-a" })], "unknown-box"],
  ] as const) {
    const f = fixture({ queued: false });
    const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
    const started = f.job.runner_started_at;
    f.state.market.runners = [...runners];
    f.state.market.jobs = [finalJob(f, { listing: jobListing, seconds: 10, charged_uusd: 1_000, runner_started_at: started, runner_ended_at: null })];
    await f.pump.tick();
    expect({ name, charged: f.order(runId)?.charged_uusd, spend: dailySpend(f.db, f.now()) }).toEqual({ name, charged: null, spend: f.reserve });
    expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("lender listing or unknown")]);
    f.advance(CHARGE_RETRY_MS);
    await f.pump.tick();
    expect(
      { name, charged: f.order(runId)?.charged_uusd }).toEqual({ name, charged: null });
    expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
  }
});

test("a done CI job on a provider listing is filled from sponsor's amount", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
  f.state.market.runners = [listing({ slug: "provider-box", provider: "provider-a", rate_uusd_per_sec: 2 })];
  f.state.market.jobs = [finalJob(f, { listing: "provider-box", charged_uusd: 60, seller_earning_uusd: 50 })];
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ charged_uusd: 60, seller_uusd: 50 });
  expect(dailySpend(f.db, f.now())).toBe(60);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("filled 60 uusd")]);
});

test("closed-order fill retries when provider listings cannot be read, then fills on a provider listing", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
  f.state.marketError = true;
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(f.reserve);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("reservation kept")]);
  f.state.marketError = false;
  f.state.market.jobs = [finalJob(f)];
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBe(60);
  expect(f.state.logs.filter(l => l.includes("filled"))).toHaveLength(1);
});

test("0 proofs stay final: never started, refused, and noCharge on a started job", async () => {
  const cases = [
    ["never started", { status: "done", runner_started_at: null, runner_ended_at: null, charged_uusd: 0 }],
    ["refused", { status: "refused", conclusion: null, runner_started_at: null, runner_ended_at: null, charged_uusd: 0 }],
    ["noCharge", { status: "done", charged_uusd: 0, no_charge: "device lost" }],
  ] as const;
  for (const [name, over] of cases) {
    const f = fixture({ queued: false });
    const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
    f.state.market.runners = [listing({ slug: "lender-box", provider: null })];
    f.state.market.jobs = [finalJob(f, { listing: "lender-box", ...over })];
    await f.pump.tick();
    expect({ name, charged: f.order(runId)?.charged_uusd }).toEqual({ name, charged: 0 });
    expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
  }
});

test("a provider listing job with no end yet is not final and retries", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
  f.state.market.jobs = [finalJob(f, { runner_ended_at: null, charged_uusd: 60 })];
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("not final")]);
  f.state.market.jobs = [finalJob(f, { charged_uusd: 60 })];
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBe(60);
});

test("a no-order-number order is not settled at 0 without the exact ended job, explicit no-runner and no report", async () => {
  const cases: [string, DispatchInfo, boolean][] = [
    ["job not listed", { runId: 40, jobId: null, status: "completed", conclusion: "cancelled", noRunner: true }, true],
    ["other job id", { runId: 40, jobId: 42, status: "completed", conclusion: "cancelled", noRunner: true }, true],
    ["other run id", { runId: 41, jobId: 41, status: "completed", conclusion: "cancelled", noRunner: true }, true],
    ["no explicit no-runner", { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled" }, true],
    ["runner report present", { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled", noRunner: true, reported: "error", log: "x" }, true],
    ["job not completed", { runId: 40, jobId: 41, status: "in_progress", conclusion: null, noRunner: true }, true],
    ["sponsor not connected", { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled", noRunner: true }, false],
  ];
  for (const [name, flow, connected] of cases) {
    const f = fixture({ queued: false });
    const runId = seedClosedOrder(f, { orderId: null, ghRun: 40, ghJob: 41 });
    f.state.workflow = flow;
    f.state.market.jobs = [];
    if (!connected) f.state.market.repos = [];
    await f.pump.tick();
    expect({ name, charged: f.order(runId)?.charged_uusd }).toEqual({ name, charged: null });
    expect(dailySpend(f.db, f.now())).toBe(f.reserve);
    expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("reservation kept")]);
  }
});

test("an unreadable runner report is not proof that no machine ran", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: null, ghRun: 40, ghJob: 41 });
  const info: DispatchInfo = { runId: 40, jobId: 41, status: "completed", conclusion: "error", noRunner: true };
  f.state.findThrows = new LogUnavailableError(new GitHubError("GitHub responded 503", 503), info);
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(f.reserve);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("reservation kept")]);
});

test("a failed sponsor job is final only for its own completed GitHub run and job", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
  f.state.market.jobs = [finalJob(f, { status: "failed", charged_uusd: 0, seller_earning_uusd: 0 })];
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(f.reserve);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("not final")]);
  for (const flow of [
    { runId: 40, jobId: 42, status: "completed", conclusion: "cancelled" },
    { runId: 41, jobId: 41, status: "completed", conclusion: "cancelled" },
  ] as const) {
    f.state.workflow = flow;
    f.advance(CHARGE_RETRY_MS);
    await f.pump.tick();
    expect(f.order(runId)?.charged_uusd).toBeNull();
  }
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled" };
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBe(0);
  expect(dailySpend(f.db, f.now())).toBe(0);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(2);
});

test("a closed order with no order number keeps its reservation and logs once when there is no proof", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  await f.pump.tick();
  f.advance(900_000);
  f.state.market.jobs = [];
  await f.pump.tick();
  expect(f.order(f.id)).toMatchObject({ state: "closed", order_id: null, gh_run: 40, gh_job: 41, charged_uusd: null });
  expect(dailySpend(f.db, f.now())).toBe(f.reserve);
  await f.pump.tick();
  expect(f.order(f.id)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(f.reserve);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("reservation kept")]);
  const closedAt = f.now();
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
  f.advance(CHARGE_HORIZON_MS);
  await f.pump.tick();
  expect(f.order(f.id)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, closedAt)).toBe(f.reserve);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
});

test("a closed order whose sponsor job scrolled out of the list is read by its stored number", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
  const fillers = Array.from({ length: 50 }, (_, i) => finalJob(f, {
    id: String(100 + i), run_id: String(1_000 + i), github_job_id: String(2_000 + i),
    seconds: 1, runner_started_at: f.now(), runner_ended_at: f.now() + 1_000, charged_uusd: 1, seller_earning_uusd: 0,
    created_at: f.now() + 1_000 + i,
  }));
  f.state.market.jobs = fillers;
  f.state.orders.set("16", finalJob(f));
  await f.pump.tick();
  expect(f.state.orderCalls).toBe(1);
  expect(f.order(runId)).toMatchObject({ charged_uusd: 60, seller_uusd: 50 });
  expect(dailySpend(f.db, f.now())).toBe(60);
});

test("a no-order-number order is not settled at 0 when the list has scrolled past its time", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: null, ghRun: 40, ghJob: 41 });
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "cancelled" };
  f.state.market.jobs = Array.from({ length: 50 }, (_, i) => finalJob(f, {
    id: String(100 + i), run_id: String(1_000 + i), github_job_id: String(2_000 + i),
    seconds: 1, runner_started_at: f.now(), runner_ended_at: f.now() + 1_000, charged_uusd: 1, seller_earning_uusd: 0,
    created_at: f.now() + 1_000 + i,
  }));
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(f.reserve);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("scrolled past")]);
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
});

test("one sponsor job never fills two closed orders", async () => {
  const f = fixture({ queued: false });
  const byNumber = seedClosedOrder(f, { orderId: "16", ghRun: null, ghJob: null });
  const byRun = seedClosedOrder(f, { orderId: null, ghRun: 40, ghJob: 41 });
  f.state.market.jobs = [finalJob(f)];
  await f.pump.tick();
  const filled = [f.order(byNumber)?.charged_uusd, f.order(byRun)?.charged_uusd].filter(v => v !== null);
  expect(filled).toEqual([60]);
  expect(dailySpend(f.db, f.now())).toBe(60 + f.reserve);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(2);
  expect(f.state.logs.some(l => l.includes("another order already uses"))).toBe(true);
  expect(f.state.logs.filter(l => l.includes("filled"))).toHaveLength(1);
});

test("an order without a number matches only the same run and job together", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: null, ghRun: 40, ghJob: 41 });
  f.state.market.jobs = [
    finalJob(f, { id: "16", run_id: "40", github_job_id: "99", charged_uusd: 60 }),
    finalJob(f, { id: "17", run_id: "99", github_job_id: "41", charged_uusd: 70 }),
  ];
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(f.reserve);
});

test("an order that was never requested or is still open is not filled", async () => {
  const f = fixture({ queued: false });
  const never = f.enqueue("e".repeat(40));
  f.db.query("UPDATE runs SET status='error', finished_at=? WHERE id=?").run(f.now(), never);
  f.db.query(`INSERT INTO sponsor_orders(run_id, order_id, gh_run, gh_job, state, requested_at, finished_at, charged_uusd, reserved)
    VALUES (?, '16', 40, 41, 'closed', NULL, ?, NULL, 0)`).run(never, f.now());
  const open = f.enqueue("f".repeat(40));
  f.db.query(`INSERT INTO sponsor_orders(run_id, order_id, gh_run, gh_job, state, requested_at, reserved, seconds)
    VALUES (?, '17', 42, 43, 'running', ?, ?, 10)`).run(open, f.now(), f.reserve);
  f.state.market.jobs = [finalJob(f), finalJob(f, { id: "17", run_id: "42", github_job_id: "43", charged_uusd: 70 })];
  await f.pump.tick();
  expect(f.order(never)?.charged_uusd).toBeNull();
  expect(f.order(open)?.charged_uusd).toBeNull();
  expect(f.order(open)?.finished_at).toBeNull();
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([]);
});

test("an unreadable closed order logs once, retries slowly and stops after the horizon", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
  const closedAt = f.now();
  f.state.orderError = new Error("sponsor unavailable");
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(f.reserve);
  expect(f.state.orderCalls).toBe(1);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("reservation kept")]);
  for (let i = 0; i < 3; i += 1) {
    f.advance(CHARGE_RETRY_MS);
    await f.pump.tick();
  }
  expect(f.state.orderCalls).toBe(4);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
  f.advance(CHARGE_HORIZON_MS);
  await f.pump.tick();
  expect(f.state.orderCalls).toBe(4);
  f.advance(CHARGE_RETRY_MS * 2);
  await f.pump.tick();
  expect(f.state.orderCalls).toBe(4);
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, closedAt)).toBe(f.reserve);
  expect(f.state.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
  expect(f.state.logs.join("\n")).not.toContain("sponsor unavailable");
  expect(f.state.logs.join("\n")).not.toContain("supplier-private");
});

test("a scrolled-out order is read through the real Sponsor client by its stored number", async () => {
  const f = fixture({ queued: false });
  const runId = seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
  const buyer = new Sponsor(`sp_${"A".repeat(43)}`, f.policy, "https://sponsor.test", DISPATCH_REPO);
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.endsWith("/api/ci")) return Response.json({ repos: f.state.market.repos, runners: f.state.market.runners, jobs: [] });
    if (url.endsWith("/api/ci/jobs/16")) return Response.json({ job: { ...finalJob(f), repo: DISPATCH_REPO, tier: "open" } });
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  }) as typeof fetch;
  try {
    const pump = new Pump(f.ledger, {
      github: { lookup: async () => ({ find: async () => null }), dispatch: async () => true, cancel: async () => {} },
      buyer, visible: async () => true, stopped: () => false, log: (message) => f.state.logs.push(message),
    }, f.now);
    await pump.tick();
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(urls).toContain("https://sponsor.test/api/ci/jobs/16");
  expect(f.order(runId)).toMatchObject({ charged_uusd: 60, seller_uusd: 50 });
});

test("closed-order fill reads at most two orders per tick, oldest due first", async () => {
  const f = fixture({ queued: false });
  const ids = Array.from({ length: 100 }, (_, i) => seedClosedOrder(f, {
    orderId: String(1000 + i), ghRun: null, ghJob: null,
    requestedAt: f.now() - 100_000 + i, finishedAt: f.now() - 100_000 + i,
  }));
  f.state.market.jobs = ids.map((_, i) => finalJob(f, { id: String(1000 + i), run_id: String(5000 + i), github_job_id: String(6000 + i), charged_uusd: 10 + i }));
  await f.pump.tick();
  expect(ids.filter(id => f.order(id)?.charged_uusd !== null)).toHaveLength(2);
  expect(f.order(ids[0]!)?.charged_uusd).toBe(10);
  expect(f.order(ids[1]!)?.charged_uusd).toBe(11);
  expect(f.order(ids[2]!)?.charged_uusd).toBeNull();
  await f.pump.tick();
  expect(ids.filter(id => f.order(id)?.charged_uusd !== null)).toHaveLength(4);
  expect(f.order(ids[2]!)?.charged_uusd).toBe(12);
  expect(f.order(ids[3]!)?.charged_uusd).toBe(13);
});

test("closed-order fill retry order is fair among due orders", async () => {
  const f = fixture({ queued: false });
  const ids = ["1", "2", "3"].map((orderId, i) => seedClosedOrder(f, {
    orderId, requestedAt: f.now() - 3_000 + i, finishedAt: f.now() - 3_000 + i,
  }));
  f.state.orderError = new Error("sponsor unavailable");
  f.state.market.jobs = [];
  await f.pump.tick();
  expect(f.state.orderIds).toEqual(["1", "2"]);
  f.advance(5_000);
  await f.pump.tick();
  expect(f.state.orderIds).toEqual(["1", "2", "3"]);
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.state.orderIds).toEqual(["1", "2", "3", "1", "2"]);
  f.advance(5_000);
  await f.pump.tick();
  expect(f.state.orderIds).toEqual(["1", "2", "3", "1", "2", "3"]);
  expect(ids.every(id => f.order(id)?.charged_uusd === null)).toBe(true);
});

test("closed-order fill queries drive from sponsor_orders through sponsor_spend, not all runs", async () => {
  const f = fixture({ queued: false });
  const seen: string[] = [];
  const query = f.db.query.bind(f.db);
  f.db.query = ((sql: string) => {
    if (sql.includes("FROM sponsor_orders o CROSS JOIN runs r")) seen.push(sql);
    return query(sql);
  }) as typeof f.db.query;
  const fill = new ChargeFill(f.db, f.now);
  await fill.fillDispatch({ market: async () => { throw new Error("unused"); }, lookup: async () => ({ find: async () => null }) });
  await fill.fillJit({ listings: async () => new Map(), runnerJob: async () => { throw new Error("unused"); }, runnerJobs: async () => [] });
  f.db.query = query;
  expect(seen).toHaveLength(2);
  for (const sql of seen) {
    const plan = f.db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail);
    expect(plan[0]).toStartWith("SEARCH o USING INDEX sponsor_spend");
    expect(plan.filter(line => /^SCAN r/.test(line))).toEqual([]);
  }
});

test("a slow sponsor read during fill does not delay syncing an open order in the same tick", async () => {
  const f = fixture({ queued: false });
  seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
  const open = f.enqueue("d".repeat(40));
  f.db.query(`INSERT INTO sponsor_orders(run_id, order_id, gh_run, gh_job, state, requested_at, reserved, timeout_sec)
    VALUES (?, '17', 50, 51, 'dispatching', ?, ?, 300)`).run(open, f.now() - 1_000, f.reserve);
  f.state.workflow = { runId: 50, jobId: 51, status: "in_progress", conclusion: null };
  f.state.market.jobs = [{ ...f.job, id: "17", run_id: "50", github_job_id: "51", status: "running", runner_started_at: f.now() - 1_000 }];
  let reached!: () => void;
  const atCiJob = new Promise<void>(resolve => { reached = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.state.orderGate = async () => { f.state.orderGate = null; reached(); await gate; };
  const tick = f.pump.tick();
  await atCiJob;
  expect(f.order(open)).toMatchObject({ state: "running", order_id: "17", seconds: 0 });
  release();
  await tick;
});

test("closed-order fill runs after a new order is dispatched in the same tick", async () => {
  const f = fixture();
  seedClosedOrder(f, { orderId: "16", ghRun: 40, ghJob: 41 });
  f.state.market.jobs = [];
  let reached!: () => void;
  const atCiJob = new Promise<void>(resolve => { reached = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.state.orderGate = async () => { f.state.orderGate = null; reached(); await gate; };
  const tick = f.pump.tick();
  await atCiJob;
  expect(f.calls).toContain(f.id);
  expect(f.order(f.id)?.requested_at).not.toBeNull();
  release();
  await tick;
});

test("fill tracks are dropped when another server fills the rows or a day passes", async () => {
  const tracks = (p: Pump) => (p as unknown as { charges: { tracks: Map<string, unknown> } }).charges.tracks;
  const f = fixture({ queued: false });
  const ids = Array.from({ length: 10 }, (_, i) => seedClosedOrder(f, {
    orderId: String(100 + i), requestedAt: f.now() - 10_000 + i, finishedAt: f.now() - 10_000 + i,
  }));
  f.state.orderError = new Error("sponsor unavailable");
  f.state.market.jobs = [];
  await f.pump.tick();
  expect(tracks(f.pump).size).toBe(10);
  const other = new Pump(new SponsorLedger(f.db, f.store, f.now), f.partners, f.now);
  f.state.orderError = null;
  f.state.market.jobs = ids.map((_, i) => finalJob(f, { id: String(100 + i), run_id: String(7000 + i), github_job_id: String(8000 + i), charged_uusd: 5 }));
  for (let i = 0; i < 5; i += 1) await other.tick();
  expect(ids.every(id => f.order(id)?.charged_uusd === 5)).toBe(true);
  expect(tracks(f.pump).size).toBe(10);
  await f.pump.tick();
  expect(tracks(f.pump).size).toBe(0);

  const g = fixture({ queued: false });
  seedClosedOrder(g, { orderId: "200" });
  g.state.orderError = new Error("sponsor unavailable");
  g.state.market.jobs = [];
  await g.pump.tick();
  expect(tracks(g.pump).size).toBe(1);
  g.advance(CHARGE_HORIZON_MS + 1);
  await g.pump.tick();
  expect(tracks(g.pump).size).toBe(0);
  expect(g.state.orderCalls).toBe(1);
});

test("a restart keeps the stored finish-time horizon: 23 hours is retried, 25 hours is left alone", async () => {
  const f = fixture({ queued: false });
  const recent = seedClosedOrder(f, { orderId: "16", requestedAt: f.now() - 23 * 3_600_000, finishedAt: f.now() - 23 * 3_600_000 });
  const old = seedClosedOrder(f, { orderId: "17", requestedAt: f.now() - 25 * 3_600_000, finishedAt: f.now() - 25 * 3_600_000 });
  f.state.orderError = new Error("sponsor unavailable");
  f.state.market.jobs = [];
  const first = new Pump(f.ledger, f.partners, f.now);
  await first.tick();
  expect(f.state.orderIds).toEqual(["16"]);
  expect(f.order(recent)?.charged_uusd).toBeNull();
  expect(f.order(old)?.charged_uusd).toBeNull();
  expect(f.state.logs.some(l => l.includes(old))).toBe(false);
  f.advance(CHARGE_RETRY_MS);
  const restarted = new Pump(f.ledger, f.partners, f.now);
  await restarted.tick();
  expect(f.state.orderIds).toEqual(["16", "16"]);
  expect(f.order(old)?.charged_uusd).toBeNull();
  expect(f.state.logs.some(l => l.includes(old))).toBe(false);
});

test("a shortage whose order could not be read counts the time GitHub ran the job toward the free time of its day", async () => {
  const f = fixture();
  await f.pump.tick();
  f.state.workflow = { runId: 40, jobId: 41, status: "in_progress", conclusion: null };
  f.state.market.jobs = [f.job];
  await f.pump.tick();
  const started = f.now();
  f.advance(500_000);
  f.state.workflow = { runId: 40, jobId: 41, status: "completed", conclusion: "error", reported: "error", limit: "memory",
    log: `[openci-runner] ${NEEDS_BIGGER}\n`, ran: { start: started, end: started + 480_000 } };
  f.state.market.jobs = [];
  f.state.orderError = true;
  await f.pump.tick().catch(() => undefined);
  f.advance(361_000);
  await f.pump.tick();
  expect(f.db.query("SELECT shortage, seconds, disk_billed FROM sponsor_orders WHERE run_id = ?").get(f.id)).toEqual({ shortage: 1, seconds: 480, disk_billed: 0 });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("MED-04: Pump.tick still runs ChargeFill.fillDispatch even when order() throws", async () => {
  const f = fixture();
  // Seed a closed order waiting for charge fill.
  const old = "old-fill-run";
  f.db.query("INSERT INTO runs(id, repo_id, repo, sha, pr, user_id, status, created_at, finished_at) VALUES (?, ?, ?, ?, NULL, ?, 'passed', ?, ?)")
    .run(old, f.repo.id, f.repo.fullName, "9".repeat(40), f.user, f.now() - 10_000, f.now() - 5_000);
  f.db.query("INSERT INTO sponsor_orders(run_id, order_id, state, requested_at, started_at, finished_at, ended_at, seconds, charged_uusd, reserved) VALUES (?, '999', 'closed', ?, ?, ?, ?, 10, NULL, 100)")
    .run(old, f.now() - 10_000, f.now() - 9_000, f.now() - 5_000, f.now() - 5_000);
  f.state.market.jobs = [{ repo: DISPATCH_REPO, id: "999", run_id: "999", github_job_id: "999", status: "done", tier: "open",
    listing: "provider-box", seconds: 10, charged_uusd: 20, runner_started_at: f.now() - 9_000, runner_ended_at: f.now() - 5_000, conclusion: "success" }];
  f.state.market.runners = [{ slug: "provider-box", provider: "aws", online: true, tier: "open", rate_uusd_per_sec: 2, usd_per_hour: 0.0072 }];
  // Make order() throw when dispatching the queued run.
  f.state.visibleFor = async () => { throw new GitHubError("GitHub unreachable"); };
  await expect(f.pump.tick()).rejects.toThrow("GitHub unreachable");
  expect(f.db.query<{ charged_uusd: number | null }, [string]>("SELECT charged_uusd FROM sponsor_orders WHERE run_id = ?").get(old)?.charged_uusd).toBe(20);
});

test("MED-27: SponsorLedger.observe with corrected=true replaces settled row, clears stale ended_at, and updates started_at", () => {
  const f = fixture();
  const t = f.ledger.next()!;
  expect(f.ledger.reserve(t, f.policy, 2)).not.toBeNull();
  const start1 = f.now() - 20_000;
  const end1 = f.now() - 10_000;
  f.ledger.observe(t, { id: 16, run: 40, job: 41, state: "done", conclusion: "success", runner: "Open-0a1b2c", start: start1, end: end1, seconds: 10, charged: 20, seller: 0, waiting: null, rate: 2, providerListing: true, noCharge: false });
  expect(f.db.query("SELECT started_at, ended_at, charged_uusd FROM sponsor_orders WHERE run_id = ?").get(t.id)).toEqual({ started_at: start1, ended_at: end1, charged_uusd: 20 });
  const start2 = f.now() - 5_000;
  // Corrected start on a running replacement machine clears stale ended_at and updates runs/attempts started_at.
  f.ledger.observe(t, { id: 16, run: 40, job: 41, state: "running", conclusion: null, runner: "Open-1b2c3d", start: start2, end: null, seconds: 2, charged: 0, seller: 0, waiting: null, rate: 2, providerListing: true, noCharge: false });
  expect(f.db.query("SELECT started_at, ended_at, charged_uusd, state FROM sponsor_orders WHERE run_id = ?").get(t.id)).toEqual({ started_at: start2, ended_at: null, charged_uusd: null, state: "running" });
  expect(f.db.query("SELECT started_at FROM runs WHERE id = ?").get(t.id)).toEqual({ started_at: start2 });
  expect(f.db.query("SELECT started_at FROM attempts WHERE run_id = ? AND ended_at IS NULL").get(t.id)).toEqual({ started_at: start2 });
});

test("PR-L2: ChargeFill.jitOne marks a scrolled-past 100-item list as done instead of retrying", async () => {
  const f = fixture({ queued: false });
  const runId = "jit-scrolled-1";
  const reqAt = f.now() - 60_000;
  f.db.query("INSERT INTO runs(id, repo_id, repo, sha, pr, user_id, status, created_at, finished_at, source, gh_install, gh_personal) VALUES (?, ?, ?, ?, NULL, ?, 'error', ?, ?, 'jit', 1, 0)")
    .run(runId, f.repo.id, f.repo.fullName, "8".repeat(40), f.user, reqAt, f.now());
  f.db.query("INSERT INTO sponsor_orders(run_id, ref_run, order_id, state, requested_at, finished_at, seconds, charged_uusd, reserved) VALUES (?, ?, NULL, 'closed', ?, ?, 0, NULL, 100)")
    .run(runId, runId, reqAt, f.now());
  const logs: string[] = [];
  let listCalls = 0;
  const fill = new ChargeFill(f.db, f.now, (msg) => logs.push(msg));
  const sources = {
    listings: async () => new Map(),
    runnerJob: async () => { throw new Error("unexpected"); },
    runnerJobs: async () => {
      listCalls += 1;
      return Array.from({ length: 100 }, (_, i) => ({
        id: `rj_${String(i).padStart(16, "0")}`,
        ref: `other-${i}`,
        status: "done" as const,
        runner: "openci-other",
        listing: "box",
        providerListing: true,
        noCharge: false,
        rate: 2,
        start: f.now() + i,
        end: f.now() + i + 1_000,
        seconds: 1,
        charged: 2,
      }));
    },
  };
  await fill.fillJit(sources);
  expect(listCalls).toBe(1);
  expect(logs.filter((l) => l.includes("charge fill"))).toEqual([expect.stringContaining("scrolled past")]);
  f.advance(CHARGE_RETRY_MS);
  await fill.fillJit(sources);
  expect(listCalls).toBe(1);
});
