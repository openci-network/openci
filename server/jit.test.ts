import { afterEach, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database as SqliteDatabase } from "bun:sqlite";
import { activity, decorateRuns } from "./activity";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { dailySpend, SponsorLedger } from "./sponsor-ledger";
import { DAY_MS, Sponsor, SponsorError, lockedRooms, RESERVE_MARGIN_SEC, reservation, spendPolicy, WAITS, type RunnerJob } from "./sponsor";
import { GitHubError, RepoUnavailableError, type RunnerTarget } from "./github";
import { CONSENT_NOTE, JIT_TIMEOUT_SEC, jobLabels, MACHINE_LATE_NOTE, runnerName, tierJitLabels } from "./jit";
import { JitLedger, JitPump, UNPICKED_RUNNING_MS, UNSTARTED_JIT_MS } from "./jit-pump";
import { CHARGE_HORIZON_MS, CHARGE_RETRY_MS } from "./sponsor-charge";
import { JitStore } from "./jit";
import { Store } from "./store";
import type { GitHubApi } from "./types";

const SECRET = "SECRET-ENCODED-JIT-CONFIG";
// The fixture market's highest Locked price is 2 uusd/s: a 180-minute runner job reserves 2 x 10860 = 21,720 uusd.
const RESERVED = 2 * (JIT_TIMEOUT_SEC + RESERVE_MARGIN_SEC);
const marketStub = (listings: [string, boolean][] = [["seller-private", true]], error?: () => Error | null) => async () => {
  const failure = error?.();
  if (failure) throw failure;
  return {
    connected: true, jobs: [], rateUusdPerSec: 2, complete: true, oldestCreated: null,
    listings: new Map(listings.map(([slug, provider]) => [slug, { provider, rate: 2 }])),
  };
};
const WEBHOOK_SECRET = "dummy";
const RUNNERS_SECRET = "runners-dummy";
const PERSONAL_SECRET = "personal-dummy";
const INSTALLER = 5001;
const config = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_SPONSOR_ONLY: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
  OPENCI_RUNNERS_APP_ID: "2", OPENCI_RUNNERS_PRIVATE_KEY: "fake", OPENCI_RUNNERS_WEBHOOK_SECRET: RUNNERS_SECRET, OPENCI_RUNNERS_SLUG: "openci-runners",
});
if (!config.ok) throw new Error("bad test configuration");
const settings = config.config;
const dirs: string[] = [];
const dbs: Database[] = [];
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const signWith = (secret: string) => (raw: string) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
const sign = signWith(WEBHOOK_SECRET);
const signRunners = signWith(RUNNERS_SECRET);
const signPersonal = signWith(PERSONAL_SECRET);

type JobOptions = { jobId?: number; labels?: string[]; runner?: string | null; runnerId?: number | null; conclusion?: string | null; priv?: boolean; repoId?: number; name?: string; branch?: string; owner?: string; ownerType?: string; install?: number; sha?: string };
function workflowJob(action: string, o: JobOptions = {}) {
  const jobId = o.jobId ?? 900;
  return {
    action, installation: { id: o.install ?? 77 },
    repository: { id: o.repoId ?? 22, full_name: o.name ?? "Example/kit", private: o.priv ?? false, default_branch: "main", owner: { login: o.owner ?? "Example", type: o.ownerType ?? "Organization" } },
    workflow_job: {
      id: jobId, run_id: 5000, head_sha: o.sha ?? "a".repeat(40), head_branch: o.branch ?? "main", status: action, labels: o.labels ?? ["openci-2vcpu"],
      runner_name: o.runner ?? null, runner_id: o.runnerId ?? null, conclusion: o.conclusion ?? null, html_url: `https://github.com/Example/kit/actions/runs/5000/job/${jobId}`,
    },
  };
}

const installEvent = (action: string, o: { id?: number; org?: string; type?: string; sender?: number } = {}) => ({
  action, installation: { id: o.id ?? 77, account: { id: 9, login: o.org ?? "Example", type: o.type ?? "Organization" } }, sender: { id: o.sender ?? INSTALLER, login: "installer" },
});

function fixture(opts: { linked?: boolean; installed?: boolean; checkRuns?: true } = {}) {
  const config = { ...settings, checkRuns: opts.checkRuns };
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const now = () => time;
  const checks: string[] = [];
  const github: GitHubApi = {
    hearNames: () => {}, authorizeUrl: () => "", login: async () => { throw new Error("unused"); }, revoke: async () => {}, repositories: async () => [], accounts: async () => [],
    resolve: async () => { throw new Error("unused"); }, currentName: async () => { throw new Error("unused"); }, pullRequest: async () => { throw new Error("unused"); }, commitFiles: async () => null, installUrl: () => "",
    verifyWebhook: (raw, signature) => signature === sign(raw),
    check: async (_repo, _sha, runId) => { checks.push(runId); return 1; },
  };
  const runnersApp = { hearNames: () => {}, adminRepository: async () => null, installUrl: () => "https://github.com/apps/openci-runners/installations/new", verifyWebhook: (raw: string, signature: string) => signature === signRunners(raw) };
  const personalApp = { hearNames: () => {}, adminRepository: async () => null, installUrl: () => "https://github.com/apps/openci-personal/installations/new", verifyWebhook: (raw: string, signature: string) => signature === signPersonal(raw) };
  const app = createApp({ config, db, github, runners: runnersApp, personalRunners: personalApp, now });
  const store = new Store(db, config, now);
  const linked = opts.linked ?? true;
  const user = linked ? store.upsertUser("owner@local.test", INSTALLER)
    : db.query<{ id: number }, []>("INSERT INTO users(email, created_at) VALUES ('owner@local.test', 1) RETURNING id").get()!.id;
  if (opts.installed ?? true) db.run("INSERT INTO runner_installs(id, org, sender_id, created_at) VALUES (77, 'Example', ?, 1)", [INSTALLER]);
  const ledger = new JitLedger(db, store, new JitStore(db, store, config, now), now);
  const policy = spendPolicy({});
  const calls: string[] = [];
  const logs: string[] = [];
  const state = {
    paused: false, jobs: new Map<number, { status: string; conclusion: string | null; private?: true; runnerName?: string | null; runnerId?: number | null } | null>(), jobError: null as Error | null, jobErrors: new Map<number, Error>(),
    rate: 2 as number | null, machines: 1, smallMachines: 0, refuse: new Set<string>(), targets: [] as RunnerTarget[], startError: null as Error | null, deleteError: null as Error | null, jitError: null as Error | null, stopError: null as Error | null, job: null as RunnerJob | null, startJob: null as RunnerJob | null, listed: [] as RunnerJob[], starts: [] as { jitconfig: string; ref: string; maxSeconds: number; listing: string; maxRate: number; minVcpu: number; minMemoryGiB: number }[],
    jitGate: null as null | (() => Promise<void>), jobGate: null as null | (() => Promise<void>), rateGate: null as null | (() => Promise<void>), startGate: null as null | (() => Promise<void>), runnerJobGate: null as null | (() => Promise<void>),
    marketError: null as Error | null, admins: new Set([INSTALLER]),
    jitLabels: [] as (string | readonly string[])[],
    installations: new Map<number, { id: number; accountId: number; login: string; type: "Organization" | "User"; suspended: boolean } | null>(),
  };
  const rj = (over: Partial<RunnerJob> = {}): RunnerJob => ({
    id: "rj_AAAAAAAAAAAAAAAA", ref: null, status: "running", runner: "Locked-abc123", start: time, end: null, seconds: 0, charged: 0, rate: null, providerListing: true, noCharge: false, ...over });
  const startedJobs = new Map<string, RunnerJob>();
  const partners: ConstructorParameters<typeof JitPump>[1] = {
    stopped: () => state.paused,
    log: (message) => logs.push(message),
    github: {
      job: async (target, id) => {
        state.targets.push(target);
        calls.push(`job:${id}`);
        if (state.jobGate) await state.jobGate();
        if (state.jobErrors.has(id)) throw state.jobErrors.get(id)!;
        if (state.jobError) throw state.jobError;
        return state.jobs.has(id) ? state.jobs.get(id)! : { status: "queued", conclusion: null };
      },
      jitConfig: async (_repo, name, label) => {
        state.jitLabels.push(label);
        calls.push(`jit:${name}:${Array.isArray(label) ? label[0] : label}`);
        if (state.jitGate) await state.jitGate();
        if (state.jitError) throw state.jitError;
        return { runnerId: 31, encoded: SECRET };
      },
      deleteRunner: async (repo, id) => { state.targets.push(repo); calls.push(`delete:${id}`); if (state.deleteError) throw state.deleteError; },
      isAdmin: async (_repo, account) => { calls.push(`admin:${account}`); return state.admins.has(account); },
      installation: async (id, personal) => {
        calls.push(`install:${personal ? "p" : "o"}:${id}`);
        return state.installations.get(id) ?? null;
      },
    },
    buyer: {
      policy,
      market: marketStub(undefined, () => state.marketError),
      // One listing per machine: `smallMachines` with 2 vCPUs, then `machines` with 4. An open order holds the listing its start named.
      lockedRooms: async () => {
        if (state.rateGate) await state.rateGate();
        const { rate } = state;
        if (rate === null) return () => ({ kind: "busy" });
        const listings = [...Array.from({ length: state.smallMachines }, (_, n) => ({ slug: `small-${n}`, vcpu: 2 })), ...Array.from({ length: state.machines }, (_, n) => ({ slug: `big-${n}`, vcpu: 4 }))];
        const open = db.query<{ ref: string }, []>("SELECT COALESCE(ref_run, run_id) ref FROM sponsor_orders WHERE requested_at IS NOT NULL AND finished_at IS NULL").all();
        const held = new Set(open.map(({ ref }) => state.starts.findLast((start) => start.ref === ref)?.listing));
        return lockedRooms(listings.map(({ slug, vcpu }) => ({ slug, vcpu, memory_gib: vcpu * 2, tier: "locked", status: "online", takes_job: true, free: held.has(slug) ? 0 : 1, rate_uusd_per_sec: rate })), policy.hourly);
      },
      startRunnerJob: async (input) => {
        calls.push(`start:${input.ref}:${input.maxSeconds}`);
        const nth = state.starts.push(input);
        if (state.startGate) await state.startGate();
        if (state.refuse.has(input.ref)) throw new SponsorError(409, "no_capacity_for_size");
        if (state.startError) throw state.startError;
        const started = state.startJob ?? rj({ ref: input.ref, ...(nth > 1 ? { id: `rj_${String(nth).padStart(16, "B")}` } : {}) });
        state.startJob = null;
        startedJobs.set(started.id, started);
        return (state.job = started);
      },
      runnerJob: async (id) => {
        if (state.runnerJobGate) await state.runnerJobGate();
        const found = state.job?.id === id ? state.job : state.starts.length > 1 ? startedJobs.get(id) : undefined;
        if (!found) throw new SponsorError(404);
        return found;
      },
      runnerJobs: async () => (state.job ? [state.job] : state.listed),
      stopRunnerJob: async (id) => { calls.push(`stop:${id}`); if (state.stopError) throw state.stopError; },
    },
  };
  const pump = new JitPump(ledger, partners, now);

  let seq = 900;
  async function hook(payload: unknown, opts: { delivery?: string; signature?: string; event?: string; path?: string } = {}) {
    const raw = JSON.stringify(payload);
    const res = await app.fetch(new Request(`http://127.0.0.1${opts.path ?? "/webhooks/runners"}`, {
      method: "POST", body: raw,
      headers: { "x-hub-signature-256": opts.signature ?? signRunners(raw), "x-github-event": opts.event ?? "workflow_job", "x-github-delivery": opts.delivery ?? crypto.randomUUID() },
    }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
  async function queue(over: JobOptions = {}) {
    const jobId = over.jobId ?? seq++;
    const { body } = await hook(workflowJob("queued", { ...over, jobId }));
    time += 1;
    return { jobId, runId: body.runId as string, body };
  }
  const run = (id: string) => db.query<{ status: string; log: string | null; started_at: number | null; finished_at: number | null; gh_job_id: number | null; user_id: number | null; sha: string; repo: string }, [string]>(
    "SELECT status, log, started_at, finished_at, gh_job_id, user_id, sha, repo FROM runs WHERE id = ?").get(id)!;
  const order = (id: string) => db.query<{ state: string; order_id: string | null; gh_runner: number | null; reserved: number; requested_at: number | null; capacity_limited: number;
    seconds: number | null; charged_uusd: number | null; finished_at: number | null }, [string]>(
    "SELECT state, order_id, gh_runner, reserved, requested_at, capacity_limited, seconds, charged_uusd, finished_at FROM sponsor_orders WHERE run_id = ?").get(id);
  const dump = () => JSON.stringify(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    .map((t) => db.query(`SELECT * FROM ${t.name}`).all()));
  const running = async (jobId: number, runId: string) => hook(workflowJob("in_progress", { jobId, runner: runnerName(runId) }));
  const finished = async (jobId: number, runId: string, conclusion: string) => hook(workflowJob("completed", { jobId, runner: runnerName(runId), conclusion }));
  const allow = (repoId: number, installId = 77) => ledger.jit.allowPrivate(repoId, installId, INSTALLER);
  return { allow, db, app, store, user, ledger, policy, pump, partners, state, calls, logs, checks, rj, hook, queue, run, order, dump, running, finished,
    now, advance: (ms: number) => { time += ms; } };
}
type Fixture = ReturnType<typeof fixture>;
const terminalSeen = (f: Fixture) => (f.pump as unknown as { terminalSince: Map<string, number> }).terminalSince.size;

function enableDispatchRepo(f: Fixture) {
  const repo = f.store.getRepo(22)!;
  f.store.enableRepo({ id: repo.id, installationId: 5, fullName: repo.full_name, defaultBranch: repo.default_branch }, f.user);
}

const runOfJob = (f: Fixture, jobId: number) => f.db.query<{ id: string }, [number]>("SELECT id FROM runs WHERE gh_job_id = ?").get(jobId)!.id;
const closedFor = (f: Fixture, id: string) => f.db.query<{ close_reason: string | null; tests_ran: number }, [string]>("SELECT close_reason, tests_ran FROM sponsor_orders WHERE run_id = ?").get(id)!;

async function started(f: Fixture) {
  const queued = await f.queue();
  await f.pump.tick();
  await f.running(queued.jobId, queued.runId);
  return queued;
}

test("a machine that is slow to start does not hold up the jobs that already run", async () => {
  const f = fixture();
  f.state.machines = 2;
  const first = await started(f);
  const second = await f.queue({ repoId: 23, name: "Example/other" });
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  f.state.startGate = () => { asked.resolve(); return answer.promise; };
  const slow = f.pump.tick();
  await asked.promise;
  await f.finished(first.jobId, first.runId, "cancelled");
  // Longer than START_LOST_MS: the order whose start is still unanswered must not be taken for a lost one.
  f.advance(200_000);
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([`stop:${f.order(first.runId)!.order_id}`]);
  expect(f.state.starts).toHaveLength(2);
  expect(f.order(second.runId)).toMatchObject({ order_id: null, finished_at: null, requested_at: expect.any(Number) });
  answer.resolve();
  await slow;
  expect(f.order(second.runId)!.order_id).not.toBeNull();
  expect(f.run(second.runId).status).toBe("queued");
});

test("an overlapping sync does not race with an in-flight start even when sponsor already lists the booting order", async () => {
  const f = fixture();
  f.state.machines = 2;
  const first = await started(f);
  const second = await f.queue({ repoId: 23, name: "Example/other" });
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  f.state.startGate = () => { asked.resolve(); return answer.promise; };
  const slow = f.pump.tick();
  await asked.promise;
  // Sponsor creates the runner job row before startRunnerJob responds; expose it in runnerJobs() while booting.
  // Clearing state.job lets runnerJobs() return state.listed while runnerJob(first) still resolves via startedJobs.
  const bootingId = "rj_BOOTING000000001";
  f.state.job = null;
  f.state.listed = [{
    id: bootingId, ref: second.runId, status: "starting", runner: "Locked-boot",
    start: null, end: null, seconds: 0, charged: 0, rate: 2, providerListing: true, noCharge: false,
  }];
  // Both jobs are cancelled while second is still awaiting startRunnerJob().
  await f.finished(first.jobId, first.runId, "cancelled");
  await f.finished(second.jobId, second.runId, "cancelled");
  await f.pump.tick();
  // First's running machine is stopped immediately, while second's in-flight start is not stopped or observed mid-flight.
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([`stop:${f.order(first.runId)!.order_id}`]);
  expect(f.order(second.runId)).toMatchObject({ order_id: null, finished_at: null, requested_at: expect.any(Number) });
  // Once startRunnerJob returns, the next tick stops second's machine cleanly.
  f.state.startJob = {
    id: bootingId, ref: second.runId, status: "running", runner: "Locked-boot",
    start: f.now(), end: null, seconds: 0, charged: 0, rate: 2, providerListing: true, noCharge: false,
  };
  answer.resolve();
  await slow;
  expect(f.order(second.runId)!.order_id).toBe(bootingId);
  await f.pump.tick();
  expect(f.calls.filter((call) => call === `stop:${bootingId}`)).toEqual([`stop:${bootingId}`]);
});

test("pausing during jitConfig with an overlapping sync keeps the queued run intact and resumes after unpause", async () => {
  const f = fixture();
  const queued = await f.queue();
  const minted = Promise.withResolvers<void>();
  const finishMint = Promise.withResolvers<void>();
  f.state.jitGate = () => { minted.resolve(); return finishMint.promise; };
  const slow = f.pump.tick();
  await minted.promise;
  f.state.paused = true;
  // Overlapping sync runs while tick 1 is still awaiting github.jitConfig(): must not cancel the in-flight startingRun.
  await f.pump.tick();
  expect(f.run(queued.runId).status).toBe("queued");
  finishMint.resolve();
  await slow;
  expect(f.run(queued.runId).status).toBe("queued");
  expect(f.order(queued.runId)).toMatchObject({ order_id: null, requested_at: null, finished_at: null });
  // Unpausing starts the queued run once the retry interval passes.
  f.state.paused = false;
  f.state.jitGate = null;
  f.advance(60_000);
  await f.pump.tick();
  expect(f.state.starts).toHaveLength(1);
  expect(f.order(queued.runId)!.order_id).not.toBeNull();
});

test("an overlapping sync refreshes each active ticket before checking pause or locating after an earlier start releases or completes", async () => {
  // Case A: start(second) refuses and releases while sync(first) is awaiting runnerJob(first), then operator pauses.
  {
    const f = fixture();
    f.state.machines = 2;
    const first = await started(f);
    const second = await f.queue({ repoId: 23, name: "Example/other" });
    f.state.refuse.add(second.runId);
    const startHit = Promise.withResolvers<void>();
    const startGo = Promise.withResolvers<void>();
    f.state.startGate = () => { startHit.resolve(); return startGo.promise; };
    const slowStart = f.pump.tick();
    await startHit.promise;

    // Start overlapping sync; pause inside sync(first) AFTER active() already snapshotted [first, second].
    const syncHit = Promise.withResolvers<void>();
    const syncGo = Promise.withResolvers<void>();
    f.state.runnerJobGate = () => { f.state.runnerJobGate = null; syncHit.resolve(); return syncGo.promise; };
    const slowSync = f.pump.tick();
    await syncHit.promise;

    // While sync is paused on first, start(second) gets refused (409) and releases second back to queued, then operator pauses.
    startGo.resolve();
    await slowStart;
    expect(f.order(second.runId)).toMatchObject({ order_id: null, requested_at: null, finished_at: null });
    f.state.paused = true;

    syncGo.resolve();
    await slowSync;
    // Because sync(second) refreshed from DB before checking stopped(), released second stays queued rather than cancelled.
    expect(f.run(second.runId).status).toBe("queued");
  }

  // Case B: start(second) succeeds and writes order_id while sync(first) is awaiting runnerJob(first); sync(second) must use order_id, not treat it as lost past START_LOST_MS.
  {
    const f = fixture();
    f.state.machines = 2;
    const first = await started(f);
    const second = await f.queue({ repoId: 24, name: "Example/other2" });
    const startHit = Promise.withResolvers<void>();
    const startGo = Promise.withResolvers<void>();
    f.state.startGate = () => { startHit.resolve(); return startGo.promise; };
    const slowStart = f.pump.tick();
    await startHit.promise;

    const syncHit = Promise.withResolvers<void>();
    const syncGo = Promise.withResolvers<void>();
    f.state.runnerJobGate = () => { f.state.runnerJobGate = null; syncHit.resolve(); return syncGo.promise; };
    const slowSync = f.pump.tick();
    await syncHit.promise;

    // start(second) finishes and records order_id; make runnerJobs() empty and advance past START_LOST_MS so stale order_id=null lookup would falsely mark it lost.
    startGo.resolve();
    await slowStart;
    const secondOrderId = f.order(second.runId)!.order_id;
    expect(secondOrderId).not.toBeNull();
    f.state.job = null;
    f.state.listed = [];
    f.advance(200_000);

    syncGo.resolve();
    await slowSync;
    // Refreshed sync(second) looked up by secondOrderId via runnerJob(), so the live order stays open and queued (not concluded as lost).
    expect(f.order(second.runId)).toMatchObject({ order_id: secondOrderId, finished_at: null });
    expect(f.run(second.runId).status).toBe("queued");
  }
});

test("a queued openci job becomes a JIT run that writes no GitHub check", async () => {
  const f = fixture();
  const { body, runId } = await f.queue({ branch: "contributor:fix" });
  expect(body).toEqual({ runId, created: true });
  expect(f.run(runId)).toMatchObject({ status: "queued", gh_job_id: 900, user_id: f.user });
  expect(f.db.query("SELECT source, runner_label FROM runs WHERE id = ?").get(runId)).toEqual({ source: "jit", runner_label: "openci-2vcpu" });
  expect(f.store.list(f.user)).toMatchObject([{ id: runId, status: "queued", runnerLabel: "openci-2vcpu" }]);
  expect(f.run(runId).log).toContain("https://github.com/Example/kit/actions/runs/5000/job/900");
  expect(f.store.dueChecks(10)).toEqual([]);
  await f.app.tick();
  await f.app.settle();
  expect(f.checks).toEqual([]);
});

test("labels outside the supported set become an error run with a clear note", async () => {
  const f = fixture();
  const cases: [string[], string][] = [
    [["self-hosted", "openci-64vcpu"], 'Unknown OpenCI runner label "openci-64vcpu"'],
    [["openci-2vcpu", "openci-4vcpu"], "exactly one openci-* label"],
    [["openci-2vcpu", "gpu"], 'cannot match the label "gpu"'],
  ];
  for (const [labels, note] of cases) {
    const { runId } = await f.queue({ labels });
    expect(f.run(runId)).toMatchObject({ status: "error", finished_at: expect.any(Number) });
    expect(f.run(runId).log).toContain(note);
  }
  expect(jobLabels(["Self-Hosted", "Linux", "X64", "OpenCI-2vCPU"])).toEqual({ kind: "ok", label: "openci-2vcpu" });
  await f.pump.tick();
  expect(f.calls).toEqual([]);
});

test("each openci label is accepted and ordered at its own size floor", async () => {
  const sizes = [["openci-2vcpu", 2, 4], ["openci-4vcpu", 4, 8]] as const;
  for (const [label, minVcpu, minMemoryGiB] of sizes) {
    expect(jobLabels(["self-hosted", label])).toEqual({ kind: "ok", label });
    const f = fixture();
    const { runId } = await f.queue({ labels: [label] });
    await f.pump.tick();
    expect(f.run(runId).status).toBe("queued");
    expect(f.state.starts).toEqual([{ jitconfig: SECRET, ref: runId, maxSeconds: 10800, listing: "big-0", maxRate: 2, minVcpu, minMemoryGiB }]);
    expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:${label}`, `start:${runId}:10800`]);
  }
});

test("extended openci-ubuntu-* aliases map to size tiers, mint tier openci-* labels only, and refuse generic ubuntu-* labels", async () => {
  expect(jobLabels(["openci-ubuntu-24.04"])).toEqual({ kind: "ok", label: "openci-2vcpu" });
  expect(jobLabels(["openci-ubuntu-latest"])).toEqual({ kind: "ok", label: "openci-2vcpu" });
  expect(jobLabels(["openci-ubuntu-24.04-4vcpu"])).toEqual({ kind: "ok", label: "openci-4vcpu" });
  expect(jobLabels(["openci-ubuntu-latest-8vcpu"])).toEqual({ kind: "ok", label: "openci-8vcpu" });
  // Generic ubuntu-* labels must be refused and never attached to runners so non-OpenCI [self-hosted, ubuntu-24.04] jobs cannot be hijacked
  expect(jobLabels(["self-hosted", "linux", "x64", "openci-2vcpu", "ubuntu-24.04"]).kind).toBe("refused");
  expect(jobLabels(["openci-2vcpu", "ubuntu-latest"]).kind).toBe("refused");
  for (const tier of ["openci-2vcpu", "openci-4vcpu", "openci-8vcpu"]) {
    expect(tierJitLabels(tier).every((l) => l.startsWith("openci-"))).toBe(true);
    expect(tierJitLabels(tier)).not.toContain("ubuntu-24.04");
    expect(tierJitLabels(tier)).not.toContain("ubuntu-latest");
  }

  const f = fixture();
  const { runId } = await f.queue({ labels: ["self-hosted", "linux", "x64", "openci-ubuntu-24.04"] });
  await f.pump.tick();
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`]);
  expect(f.state.jitLabels).toEqual([tierJitLabels("openci-2vcpu")]);
  expect(f.state.jitLabels[0]).toContain("openci-2vcpu");
  expect(f.state.jitLabels[0]).toContain("openci-ubuntu-24.04");
  expect(f.state.jitLabels[0]).toContain("openci-ubuntu-latest");
  expect(f.state.starts[0]).toMatchObject({ minVcpu: 2, minMemoryGiB: 4 });

  // Aliased 4vcpu label orders 4vcpu floor and mints the full 4vcpu openci-* tier label set
  const f4 = fixture();
  const { runId: r4 } = await f4.queue({ labels: ["openci-ubuntu-24.04-4vcpu"] });
  await f4.pump.tick();
  expect(f4.calls).toEqual(["job:900", `jit:${runnerName(r4)}:openci-4vcpu`, `start:${r4}:10800`]);
  expect(f4.state.jitLabels).toEqual([tierJitLabels("openci-4vcpu")]);
  expect(f4.state.starts[0]).toMatchObject({ minVcpu: 4, minMemoryGiB: 8 });
});

test("missing personal runner_installs webhook is backfilled after active sync without delaying active machines", async () => {
  const f = fixture({ installed: false });
  f.state.smallMachines = 2;
  // Queue and start an org job first so tick has an active order to sync
  await f.hook(installEvent("created"), { event: "installation" });
  const active = await f.queue({ jobId: 940 });
  await f.pump.tick();

  // Queue an unlinked personal job needing backfill and record call ordering between sync (runnerJob) and backfill (installation)
  f.state.installations.set(88, { id: 88, accountId: INSTALLER, login: "alice", type: "User", suspended: false });
  const payload = workflowJob("queued", { install: 88, ownerType: "User", owner: "alice", repoId: 31, name: "alice/app", jobId: 950 });
  const { body } = await f.hook(payload, { signature: signPersonal(JSON.stringify(payload)) });
  const runId = body.runId as string;
  expect(f.run(runId)).toMatchObject({ status: "queued", user_id: null });

  const order: string[] = [];
  const origRunnerJob = f.partners.buyer.runnerJob;
  f.partners.buyer.runnerJob = async (id, listings) => {
    order.push("sync");
    return origRunnerJob(id, listings);
  };
  const origInstall = f.partners.github.installation!;
  f.partners.github.installation = async (id, personal) => {
    order.push("backfill");
    return origInstall(id, personal);
  };
  // Tick 1 syncs active machine FIRST, then backfills and adopts at the end; tick 2 starts the newly adopted job
  await f.pump.tick();
  expect(order).toEqual(["sync", "backfill"]);
  expect(f.run(runId).user_id).toBe(f.user);
  expect(f.calls).toContain("install:p:88");
  expect(f.calls).not.toContain(`start:${runId}:10800`);
  await f.pump.tick();
  expect(f.calls).toContain(`start:${runId}:10800`);
  expect(active.runId).not.toBe(runId);

  // Deleted installation must never be backfilled
  const fDel = fixture({ installed: false });
  fDel.db.run("INSERT INTO runner_install_deletions(id, deleted_at) VALUES (89, 1)");
  fDel.state.installations.set(89, { id: 89, accountId: INSTALLER, login: "bob", type: "User", suspended: false });
  expect(fDel.ledger.jit.upsertInstall(89, "bob", INSTALLER, true)).toBe(false);
  expect(fDel.db.query("SELECT * FROM runner_installs WHERE id = 89").get()).toBeNull();

  // 20 missing (404) personal installs must not starve the 21st valid personal install across ticks
  const fStarve = fixture({ installed: false });
  for (let id = 1; id <= 20; id++) {
    const p = workflowJob("queued", { install: id, ownerType: "User", owner: `u${id}`, name: `u${id}/app`, repoId: 200 + id, jobId: 2000 + id });
    await fStarve.hook(p, { signature: signPersonal(JSON.stringify(p)) });
  }
  fStarve.state.installations.set(21, { id: 21, accountId: INSTALLER, login: "valid21", type: "User", suspended: false });
  const p21 = workflowJob("queued", { install: 21, ownerType: "User", owner: "valid21", name: "valid21/app", repoId: 221, jobId: 2021 });
  const { body: body21 } = await fStarve.hook(p21, { signature: signPersonal(JSON.stringify(p21)) });
  for (let i = 0; i < 8; i++) await fStarve.pump.tick();
  expect(fStarve.run(body21.runId as string).user_id).toBe(fStarve.user);
  expect(fStarve.calls).toContain("install:p:21");
});

test("post-start swap between alias and canonical jobs matches immediately, and pre-start repo swap aborts safely", async () => {
  // 1) Post-start swap: two repos start their runners concurrently, and both carry full openci-* tier labels
  const f = fixture({ installed: false });
  f.state.smallMachines = 2;
  await connect(f);
  const { body: bA } = await personalHook(f, personalJob("queued", { repoId: 31, name: "alice/a", jobId: 1001, labels: ["openci-ubuntu-24.04"] }));
  const { body: bB } = await personalHook(f, personalJob("queued", { repoId: 32, name: "alice/b", jobId: 1002, labels: ["openci-2vcpu"] }));
  const runA = bA.runId as string;
  const runB = bB.runId as string;
  await f.pump.tick();
  expect(f.calls).toContain(`start:${runA}:10800`);
  expect(f.calls).toContain(`start:${runB}:10800`);
  expect(f.state.jitLabels).toEqual([tierJitLabels("openci-2vcpu"), tierJitLabels("openci-2vcpu")]);

  await personalHook(f, personalJob("in_progress", { repoId: 32, name: "alice/b", jobId: 1002, runner: runnerName(runA) }));
  expect(f.run(runA)).toMatchObject({ status: "running", gh_job_id: 1002 });
  expect(f.run(runB)).toMatchObject({ status: "queued", gh_job_id: 1001 });
  const runBLabels = f.state.jitLabels[1] as readonly string[];
  expect(runBLabels).toContain("openci-2vcpu");
  expect(runBLabels).toContain("openci-ubuntu-24.04");

  // 2) Repo changes during isAdmin await -> reserve() catches repo_id mismatch, releases reservation without minting
  const fAdmin = fixture({ installed: false });
  fAdmin.state.smallMachines = 2;
  await connect(fAdmin);
  const { body: ba1 } = await personalHook(fAdmin, personalJob("queued", { repoId: 31, name: "alice/a", jobId: 1101 }));
  const runA1 = ba1.runId as string;
  await fAdmin.pump.tick();
  const { body: ba2 } = await personalHook(fAdmin, personalJob("queued", { repoId: 32, name: "alice/b", jobId: 1102 }));
  const runA2 = ba2.runId as string;
  let releaseAdmin!: () => void;
  let adminEntered!: () => void;
  const adminGate = new Promise<void>((r) => { releaseAdmin = r; });
  const adminEnteredP = new Promise<void>((r) => { adminEntered = r; });
  const origIsAdmin = fAdmin.partners.github.isAdmin;
  fAdmin.partners.github.isAdmin = async (target, accountId) => {
    adminEntered();
    await adminGate;
    return origIsAdmin(target, accountId);
  };
  const tickAdmin = fAdmin.pump.tick();
  await adminEnteredP;
  await personalHook(fAdmin, personalJob("in_progress", { repoId: 32, name: "alice/b", jobId: 1102, runner: runnerName(runA1) }));
  fAdmin.partners.github.isAdmin = origIsAdmin;
  releaseAdmin();
  await tickAdmin;
  expect(fAdmin.calls.some((c) => c.startsWith(`jit:${runnerName(runA2)}:`))).toBe(false);
  expect(fAdmin.calls.some((c) => c.startsWith(`start:${runA2}:`))).toBe(false);

  // 3) Repo changes during jitConfig await -> afterMint catches repo_id mismatch, deletes runner and does not start machine
  const fMint = fixture({ installed: false });
  fMint.state.smallMachines = 2;
  await connect(fMint);
  const { body: bm1 } = await personalHook(fMint, personalJob("queued", { repoId: 31, name: "alice/a", jobId: 1201 }));
  const runM1 = bm1.runId as string;
  await fMint.pump.tick();
  const { body: bm2 } = await personalHook(fMint, personalJob("queued", { repoId: 32, name: "alice/b", jobId: 1202 }));
  const runM2 = bm2.runId as string;
  let releaseMint!: () => void;
  let mintEntered!: () => void;
  const mintGate = new Promise<void>((r) => { releaseMint = r; });
  const mintEnteredP = new Promise<void>((r) => { mintEntered = r; });
  const origJitConfig = fMint.partners.github.jitConfig;
  let intercept = true;
  fMint.partners.github.jitConfig = async (target, name, labels) => {
    if (intercept && name === runnerName(runM2)) {
      intercept = false;
      mintEntered();
      await mintGate;
    }
    return origJitConfig(target, name, labels);
  };
  const tickMint = fMint.pump.tick();
  await mintEnteredP;
  await personalHook(fMint, personalJob("in_progress", { repoId: 32, name: "alice/b", jobId: 1202, runner: runnerName(runM1) }));
  releaseMint();
  await tickMint;
  expect(fMint.calls.some((c) => c.startsWith(`start:${runM2}:`))).toBe(false);
  expect(fMint.calls).toContain("delete:31");
});

test("jobs that are not for OpenCI and unsigned requests are ignored", async () => {
  const f = fixture();
  expect((await f.hook(workflowJob("queued", { labels: ["ubuntu-latest"] }))).body).toEqual({ ignored: "label" });
  expect((await f.hook(workflowJob("waiting", { jobId: 902 }))).body).toEqual({ ignored: "action" });
  expect((await f.hook(workflowJob("queued", { jobId: 903 }), { signature: "sha256=" + "0".repeat(64) })).status).toBe(401);
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(0);
});

test("private repositories run end-to-end on runs-on for both organization and personal accounts", async () => {
  const f = fixture();
  f.allow(25);
  const org = await f.queue({ jobId: 901, repoId: 25, name: "Example/secret-org", priv: true });
  expect(org.body).toMatchObject({ created: true });
  await f.pump.tick();
  await f.running(901, org.runId);
  await f.finished(901, org.runId, "success");
  expect(f.run(org.runId)).toMatchObject({ status: "passed", repo: "Example/secret-org" });

  const fPersonal = fixture({ installed: false });
  const installBody = installEvent("created", { id: 88, org: "alice", type: "User" });
  await fPersonal.hook(installBody, { event: "installation", signature: signPersonal(JSON.stringify(installBody)) });
  fPersonal.allow(35, 88);
  const personalJob = workflowJob("queued", { install: 88, ownerType: "User", owner: "alice", repoId: 35, name: "alice/secret-app", jobId: 904, priv: true });
  const queued = await fPersonal.hook(personalJob, { signature: signPersonal(JSON.stringify(personalJob)) });
  expect(queued.body).toMatchObject({ created: true });
  const personalRunId = queued.body.runId as string;
  await fPersonal.pump.tick();
  const startPayload = workflowJob("in_progress", { install: 88, ownerType: "User", owner: "alice", repoId: 35, name: "alice/secret-app", jobId: 904, priv: true, runner: runnerName(personalRunId) });
  await fPersonal.hook(startPayload, { signature: signPersonal(JSON.stringify(startPayload)) });
  const endPayload = workflowJob("completed", { install: 88, ownerType: "User", owner: "alice", repoId: 35, name: "alice/secret-app", jobId: 904, priv: true, runner: runnerName(personalRunId), conclusion: "success" });
  await fPersonal.hook(endPayload, { signature: signPersonal(JSON.stringify(endPayload)) });
  expect(fPersonal.run(personalRunId)).toMatchObject({ status: "passed", repo: "alice/secret-app" });
});

test("a job accepted while its repository was public gets no machine once it is private without consent; with consent or from an earlier installation it does", async () => {
  for (const [prepare, starts] of [[() => {}, 0], [(f: Fixture) => f.allow(22), 1], [(f: Fixture) => f.db.run("UPDATE runner_installs SET private_ok = 1"), 1]] as const) {
    const f = fixture();
    prepare(f);
    const { jobId, runId } = await f.queue();
    f.state.jobs.set(jobId, { status: "queued", conclusion: null, private: true });
    await f.pump.tick();
    expect(f.state.starts).toHaveLength(starts);
    expect(f.run(runId)).toMatchObject(starts ? { status: "queued" } : { status: "error", log: CONSENT_NOTE });
  }
});

test("a job whose GitHub check fails is skipped and only its installation rests, so other customers' jobs still start", async () => {
  for (const fail of ["job", "mint"] as const) {
    const f = fixture();
    f.state.machines = 2;
    f.db.run("INSERT INTO runner_installs(id, org, sender_id, created_at) VALUES (88, 'Other', ?, 1)", [INSTALLER]);
    const limited = await f.queue();
    const sameInstall = await f.queue({ repoId: 24, name: "Example/second" });
    const other = await f.queue({ repoId: 23, name: "Other/kit", install: 88 });
    const error = new GitHubError("GitHub responded 403", 403);
    const { jitConfig } = f.partners.github;
    if (fail === "job") f.state.jobErrors.set(limited.jobId, error);
    else f.partners.github.jitConfig = async (target, name, labels) => { if (target.installationId === 77) throw error; return jitConfig(target, name, labels); };
    await expect(f.pump.tick()).rejects.toThrow("403");
    expect(f.state.starts.map((start) => start.ref)).toEqual([other.runId]);
    expect(f.calls).not.toContain(`job:${sameInstall.jobId}`);
    expect(f.run(limited.runId).status).toBe("queued");
    f.state.jobErrors.clear();
    f.partners.github.jitConfig = jitConfig;
    await f.pump.tick();
    expect(f.state.starts).toHaveLength(1);
    f.advance(30_000);
    await f.pump.tick();
    expect(f.state.starts.map((start) => start.ref)).toEqual([other.runId, limited.runId]);
  }
});

test("a consent withdrawn while the runner is being registered starts no machine", async () => {
  const f = fixture();
  f.allow(22);
  const { jobId, runId } = await f.queue({ priv: true });
  f.state.jobs.set(jobId, { status: "queued", conclusion: null, private: true });
  f.state.jitGate = async () => f.ledger.jit.withdrawPrivate(22, 77, INSTALLER, true);
  await f.pump.tick();
  expect(f.state.starts).toHaveLength(0);
  expect(f.calls).toContain("delete:31");
  expect(f.run(runId).status).toBe("error");
});

test("a job that runs when its repository turns private runs to its end", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.state.jobs.set(jobId, { status: "in_progress", conclusion: null, private: true, runnerName: runnerName(runId) });
  await f.hook({ action: "privatized", installation: { id: 77 }, repository: { id: 22, full_name: "Example/kit" } }, { event: "repository" });
  await f.hook({ action: "privatized", installation: { id: 5 }, repository: { id: 22, full_name: "Example/kit" } }, { event: "repository", path: "/webhooks/github", signature: sign(JSON.stringify({ action: "privatized", installation: { id: 5 }, repository: { id: 22, full_name: "Example/kit" } })) });
  f.advance(120_000);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("running");
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  await f.hook(workflowJob("completed", { jobId, priv: true, runner: runnerName(runId), conclusion: "success" }));
  expect(f.run(runId).status).toBe("passed");
});

test("a redelivery and a new delivery of the same job make one run", async () => {
  const f = fixture();
  const first = await f.hook(workflowJob("queued"), { delivery: "delivery-0001" });
  expect(first.body).toMatchObject({ created: true });
  expect((await f.hook(workflowJob("queued"), { delivery: "delivery-0001" })).body).toEqual({ duplicate: true });
  expect((await f.hook(workflowJob("queued"), { delivery: "delivery-0002" })).body).toEqual({ runId: first.body.runId, created: false });
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);
});

test("a public organization repository nobody enabled still runs, from a fork pull request too, billed to the installer's account", async () => {
  const f = fixture();
  const { body } = await f.hook(workflowJob("queued", { repoId: 99, name: "Example/lib", branch: "forker:patch-1", jobId: 950 }));
  expect(body).toMatchObject({ created: true });
  expect(f.db.query("SELECT installation_id, enabled FROM repos WHERE id = 99").get()).toEqual({ installation_id: 0, enabled: 0 });
  expect(f.run(body.runId as string)).toMatchObject({ status: "queued", user_id: f.user });
  expect(f.db.query("SELECT gh_install FROM runs WHERE id = ?").get(body.runId as string)).toEqual({ gh_install: 77 });
  await f.pump.tick();
  expect(f.calls).toEqual(["job:950", `jit:${runnerName(body.runId as string)}:openci-2vcpu`, `start:${body.runId}:10800`]);
  expect(f.state.targets).toEqual([{ installationId: 77, repoId: 99, fullName: "Example/lib", personal: false }]);
});

test("a repository enabled in the main app keeps its own installation number", async () => {
  const f = fixture();
  f.store.enableRepo({ id: 22, installationId: 5, fullName: "Example/kit", defaultBranch: "main" }, f.user);
  const { runId } = await f.queue();
  expect(f.db.query("SELECT installation_id, enabled FROM repos WHERE id = 22").get()).toEqual({ installation_id: 5, enabled: 1 });
  await f.pump.tick();
  expect(f.state.targets).toEqual([{ installationId: 77, repoId: 22, fullName: "Example/kit", personal: false }]);
  expect(f.run(runId).status).toBe("queued");
});

test("a job in a personal account's repository is left alone and stays queued on GitHub", async () => {
  const f = fixture();
  const { status, body } = await f.hook(workflowJob("queued", { owner: "alice", ownerType: "User", name: "alice/app", repoId: 31 }));
  expect(status).toBe(200);
  expect(body).toEqual({ ignored: "personal" });
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(0);
  expect(f.db.query("SELECT id FROM repos WHERE id = 31").get()).toBeNull();
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  expect((await f.hook(installEvent("created", { type: "User", org: "alice", id: 78 }), { event: "installation" })).body).toEqual({ ignored: "personal" });
  expect(f.db.query("SELECT id FROM runner_installs WHERE id = 78").get()).toBeNull();
});

const personalJob = (action: string, o: JobOptions = {}) => workflowJob(action, { owner: "alice", ownerType: "User", name: "alice/app", repoId: 31, install: 78, ...o });
const personalHook = (f: Fixture, payload: unknown, event?: string) => f.hook(payload, { event, signature: signPersonal(JSON.stringify(payload)) });
const connect = (f: Fixture, sender = INSTALLER) => personalHook(f, installEvent("created", { type: "User", org: "alice", id: 78, sender }), "installation");

test("a personal repository its admin connected runs like an organization's, billed to that admin", async () => {
  const f = fixture();
  expect((await connect(f)).body).toEqual({ installed: true });
  const runId = (await personalHook(f, personalJob("queued"))).body.runId as string;
  expect(f.run(runId)).toMatchObject({ status: "queued", user_id: f.user });
  await f.pump.tick();
  expect(f.calls).toEqual(["job:900", `admin:${INSTALLER}`, `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`]);
  expect(f.state.targets).toEqual([{ installationId: 78, repoId: 31, fullName: "alice/app", personal: true }]);

  await personalHook(f, personalJob("in_progress", { runner: runnerName(runId) }));
  expect(f.run(runId).status).toBe("running");
  await personalHook(f, personalJob("completed", { runner: runnerName(runId), conclusion: "success" }));
  f.state.job = f.rj({ ref: runId, status: "done", end: f.now(), seconds: 40, charged: 80 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("passed");
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 40, charged_uusd: 80 });
  expect(f.store.credit(f.user).spent).toBe(40);
});

test("a personal repository connected by someone who is not its admin gets no runner and says why", async () => {
  const f = fixture();
  await connect(f);
  f.state.admins.clear();
  const runId = (await personalHook(f, personalJob("queued"))).body.runId as string;
  await f.pump.tick();
  expect(f.calls).toEqual(["job:900", `admin:${INSTALLER}`]);
  expect(f.run(runId)).toMatchObject({ status: "error" });
  expect(f.run(runId).log).toContain("is not an admin of it");
  expect(dailySpend(f.db, f.now())).toBe(0);
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a personal runner is removed through the personal app", async () => {
  const f = fixture();
  await connect(f);
  const runId = (await personalHook(f, personalJob("queued"))).body.runId as string;
  f.state.startError = new SponsorError(409, "no_capacity_for_size");
  f.state.deleteError = new GitHubError("GitHub responded 502", 502);
  await f.pump.tick();
  expect(f.order(runId)!.gh_runner).toBe(31);
  f.state.deleteError = null;
  await personalHook(f, personalJob("completed", { conclusion: "cancelled" }));
  await f.pump.tick();
  expect(f.order(runId)!.gh_runner).toBeNull();
  expect(f.state.targets.every((target) => target.personal)).toBe(true);
});

test("each runner app takes only jobs and installations of its own kind of account", async () => {
  const f = fixture();
  expect((await personalHook(f, workflowJob("queued"))).body).toEqual({ ignored: "organization" });
  expect((await personalHook(f, installEvent("created", { id: 79 }), "installation")).body).toEqual({ ignored: "organization" });
  expect((await f.hook(personalJob("queued"))).body).toEqual({ ignored: "personal" });
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(0);
});

test("an organization with no linked OpenCI user records why and orders nothing, until its installer signs in", async () => {
  const f = fixture({ linked: false });
  const { runId } = await f.queue();
  expect(f.run(runId)).toMatchObject({ status: "queued", user_id: null });
  expect(f.run(runId).log).toContain("No OpenCI account is linked to this organization");
  await f.pump.tick();
  f.advance(60_000);
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  expect(f.order(runId)).toBeNull();

  const stranger = f.store.upsertUser("stranger@local.test", 6000);
  await f.pump.tick();
  expect(f.run(runId).user_id).toBeNull();
  expect(f.calls).toEqual([]);

  const installer = f.store.upsertUser("owner@local.test", INSTALLER);
  expect([f.user, stranger]).not.toContain(installer);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "queued", user_id: installer });
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`]);
});

test("an installation event links the organization to the account that installed it", async () => {
  const f = fixture({ installed: false });
  expect((await f.hook(installEvent("created", { sender: INSTALLER }), { event: "installation" })).body).toEqual({ installed: true });
  expect(f.db.query("SELECT id, org, sender_id FROM runner_installs").all()).toEqual([{ id: 77, org: "Example", sender_id: INSTALLER }]);
  const { runId } = await f.queue();
  expect(f.run(runId).user_id).toBe(f.user);
  await f.pump.tick();
  expect(f.calls).toHaveLength(3);
});

test("a GitHub account keeps its user when its email changes, and removing the app cancels waiting jobs", async () => {
  const f = fixture();
  const renamed = f.store.upsertUser("renamed@local.test", INSTALLER);
  expect(renamed).toBe(f.user);
  expect(f.db.query("SELECT id, email, github_id FROM users").all()).toEqual([{ id: f.user, email: "renamed@local.test", github_id: INSTALLER }]);

  const { runId } = await f.queue();
  expect(f.run(runId).user_id).toBe(renamed);
  expect((await f.hook(installEvent("deleted"), { event: "installation" })).body).toEqual({ removed: true });
  expect(f.run(runId)).toMatchObject({ status: "cancelled", log: "OpenCI Runners is no longer installed on this organization." });
  expect(f.db.query("SELECT id FROM runner_installs").all()).toEqual([]);
  await f.pump.tick();
  expect(f.calls).toEqual([]);
});

test("a queued webhook that arrives before the installation is recorded still runs once it is", async () => {
  const f = fixture({ installed: false });
  const { runId } = await f.queue();
  expect(f.run(runId)).toMatchObject({ status: "queued", user_id: null });
  expect(f.run(runId).log).toContain("No OpenCI account is linked");
  expect((await f.hook(installEvent("created"), { event: "installation" })).body).toEqual({ installed: true });
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "queued", user_id: f.user });
  expect(f.state.starts.map((s) => s.ref)).toEqual([runId]);
});

test("one repository uses at most one machine at a time while other repositories spawn their own machines", async () => {
  const f = fixture();
  f.state.machines = 3;
  // Same repo (22) queues 5 jobs: only 1 machine starts, the other 4 stay queued (not capacityLimited, no GitHub API calls).
  const sameRepo: Awaited<ReturnType<typeof f.queue>>[] = [];
  for (let i = 0; i < 5; i++) {
    sameRepo.push(await f.queue({ repoId: 22, name: "Example/kit", jobId: 1000 + i, sha: String(i).padStart(40, "0") }));
    f.advance(1);
  }
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([sameRepo[0]!.runId]);
  expect(decorateRuns(f.db, [f.store.get(sameRepo[1]!.runId, f.user)!], f.now())[0]!.capacityLimited).toBeUndefined();
  const askedBefore = f.calls.length;
  await f.pump.tick();
  expect(f.calls.slice(askedBefore)).not.toContain(`job:${sameRepo[1]!.jobId}`);

  // Other repos (23, 24, 25) spawn separate machines immediately up to free capacity; repo 25 waits as capacityLimited.
  const r23 = await f.queue({ repoId: 23, name: "Example/r23", jobId: 1100, sha: "1".repeat(40) });
  f.advance(1);
  const r24 = await f.queue({ repoId: 24, name: "Example/r24", jobId: 1101, sha: "2".repeat(40) });
  f.advance(1);
  const r25 = await f.queue({ repoId: 25, name: "Example/r25", jobId: 1102, sha: "3".repeat(40) });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([sameRepo[0]!.runId, r23.runId, r24.runId]);
  expect(decorateRuns(f.db, [f.store.get(r25.runId, f.user)!], f.now())[0]).toMatchObject({ status: "queued", capacityLimited: true });
  // Repo 22's repo-blocked job is still NOT falsely marked capacityLimited when other repos hit capacity.
  expect(decorateRuns(f.db, [f.store.get(sameRepo[1]!.runId, f.user)!], f.now())[0]!.capacityLimited).toBeUndefined();

  // Freeing a 4th machine immediately starts repo 25 (while repo 22 still has its 1st machine open).
  f.state.machines = 4;
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([sameRepo[0]!.runId, r23.runId, r24.runId, r25.runId]);

  // Once repo 22's 1st machine finishes and settles, repo 22's 2nd queued job starts on the next tick (and 3rd waits).
  await f.running(sameRepo[0]!.jobId, sameRepo[0]!.runId);
  await f.finished(sameRepo[0]!.jobId, sameRepo[0]!.runId, "success");
  const firstOrderId = f.order(sameRepo[0]!.runId)!.order_id!;
  f.partners.buyer.runnerJob = async (id) => (id === firstOrderId
    ? f.rj({ id, ref: sameRepo[0]!.runId, status: "done", end: f.now(), seconds: 10, charged: 20 })
    : f.rj({ id, status: "running", start: f.now() }));
  f.state.machines = 5;
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([sameRepo[0]!.runId, r23.runId, r24.runId, r25.runId, sameRepo[1]!.runId]);
});

test("repo-queued jobs do not hold back other repositories' size tiers, keep stale capacityLimited flags, or trigger false stopped-line reports", async () => {
  const f = fixture();
  f.state.machines = 1;
  f.state.smallMachines = 1;
  // Repo 22 starts a 2vcpu job on small-0, then queues a 2nd 2vcpu job (r22b) behind it.
  // Repo 25 triggers a 409 refusal on openci-2vcpu so openci-2vcpu enters restingUntil (and thus `full` in startNext),
  // then repo 25's job is cancelled so ONLY repo 22's repo-blocked r22b remains queued on openci-2vcpu with created_at <= r23big.
  // hasWaitingAhead MUST ignore repo-blocked r22b so repo 23's 4vcpu job starts immediately on big-0.
  const r22a = await f.queue({ repoId: 22, name: "Example/r22", labels: ["openci-2vcpu"], jobId: 1200 });
  await f.pump.tick();
  await f.queue({ repoId: 22, name: "Example/r22", labels: ["openci-2vcpu"], jobId: 1201, sha: "b".repeat(40) });
  f.advance(1);
  const r25 = await f.queue({ repoId: 25, name: "Example/r25", labels: ["openci-2vcpu"], jobId: 1202, sha: "d".repeat(40) });
  f.state.refuse = new Set([r25.runId]);
  await f.pump.tick();
  f.state.refuse.clear();
  await f.hook(workflowJob("completed", { repoId: 25, name: "Example/r25", jobId: 1202, conclusion: "cancelled" }));
  f.advance(1);
  const r23big = await f.queue({ repoId: 23, name: "Example/r23", labels: ["openci-4vcpu"], jobId: 1203, sha: "c".repeat(40) });
  await f.pump.tick();
  expect(f.state.starts.map((s) => s.ref)).toContain(r22a.runId);
  expect(f.state.starts.map((s) => s.ref)).toContain(r23big.runId);

  // Stale capacityLimited / startsLimited flags from an earlier busy/limit tick are cleared for queued siblings once
  // their repo's first job reserves a machine, and wait(WAITS.limit) never marks already repo-blocked siblings.
  const fCap = fixture();
  fCap.state.machines = 0;
  const c1 = await fCap.queue({ repoId: 60, name: "Example/r60", jobId: 1250 });
  fCap.advance(1);
  const c2 = await fCap.queue({ repoId: 60, name: "Example/r60", jobId: 1251, sha: "b".repeat(40) });
  await fCap.pump.tick();
  expect(decorateRuns(fCap.db, [fCap.store.get(c1.runId, fCap.user)!], fCap.now())[0]!.capacityLimited).toBe(true);
  expect(decorateRuns(fCap.db, [fCap.store.get(c2.runId, fCap.user)!], fCap.now())[0]!.capacityLimited).toBe(true);
  fCap.state.machines = 2;
  await fCap.pump.tick();
  expect(fCap.state.starts.map((s) => s.ref)).toEqual([c1.runId]);
  expect(decorateRuns(fCap.db, [fCap.store.get(c2.runId, fCap.user)!], fCap.now())[0]!.capacityLimited).toBeUndefined();
  // Even if a global spend limit later fires, c2 (repo-blocked behind c1) is NOT marked startsLimited.
  fCap.ledger.wait(WAITS.limit);
  expect(decorateRuns(fCap.db, [fCap.store.get(c2.runId, fCap.user)!], fCap.now())[0]!.startsLimited).toBeUndefined();

  // Repo 24's machine is stuck starting while repo 22's machine is healthy running: repo 22's queued job must NOT be
  // counted as blocked by repo 24's stuck starting order.
  const f2 = fixture();
  f2.state.machines = 2;
  const healthy = await f2.queue({ repoId: 22, name: "Example/r22", jobId: 1300 });
  await f2.pump.tick();
  await f2.queue({ repoId: 22, name: "Example/r22", jobId: 1301, sha: "b".repeat(40) });
  const stuck = await f2.queue({ repoId: 24, name: "Example/r24", jobId: 1302, sha: "c".repeat(40) });
  f2.state.startJob = f2.rj({ id: "rj_stuck00000000001", ref: stuck.runId, status: "starting", start: null });
  await f2.pump.tick();
  f2.advance(6 * 60_000);
  await f2.pump.tick();
  expect(f2.logs.filter((line) => line.startsWith("label line stopped:"))).toEqual([]);
  expect(healthy.runId).not.toBe(stuck.runId);

  // Concurrent reserve() calls for two queued jobs of the same repo allow only one reservation inside BEGIN IMMEDIATE.
  const f3 = fixture();
  f3.state.machines = 2;
  const s1 = await f3.queue({ repoId: 50, name: "Example/r50", jobId: 1400 });
  const s2 = await f3.queue({ repoId: 50, name: "Example/r50", jobId: 1401, sha: "b".repeat(40) });
  const t1 = f3.ledger.next()!;
  expect(t1.id).toBe(s1.runId);
  expect(f3.ledger.reserve(t1, f3.policy, 2)).not.toBeNull();
  // Even if the first machine has already started (so machineStarting() is false), the 2nd job of repo 50 cannot reserve.
  f3.db.run("UPDATE sponsor_orders SET started_at = ? WHERE run_id = ?", [f3.now(), s1.runId]);
  expect(f3.ledger.reserve({ ...t1, id: s2.runId, gh_job_id: s2.jobId }, f3.policy, 2)).toBeNull();
});

test("a queued webhook after the app is removed creates no run and does not take a repository slot", async () => {
  const f = fixture();
  const first = await f.queue();
  expect((await f.hook(installEvent("deleted"), { event: "installation" })).body).toEqual({ removed: true });
  expect(f.run(first.runId)).toMatchObject({ status: "cancelled" });
  for (let i = 0; i < 10; i++) {
    expect((await f.hook(workflowJob("queued", { jobId: 902 + i }))).body).toEqual({ ignored: "install" });
  }
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs WHERE source = 'jit' AND repo_id = 22 AND status IN ('queued', 'running')").get()!.n).toBe(0);
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs WHERE gh_job_id >= 902").get()!.n).toBe(0);
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  // Reinstalling the app starts clean: a new job is accepted and ordered, so the ignored webhooks consumed no quota.
  expect((await f.hook(installEvent("created"), { event: "installation" })).body).toEqual({ installed: true });
  const again = await f.queue({ jobId: 950 });
  expect(again.body).toEqual({ runId: again.runId, created: true });
  await f.pump.tick();
  expect(f.state.starts.map((s) => s.ref)).toEqual([again.runId]);
});

test("suspending or removing the app cancels running jobs so their orders settle", async () => {
  for (const action of ["suspend", "deleted"] as const) {
    const f = fixture();
    const { runId } = await started(f);
    expect(f.run(runId).status).toBe("running");
    expect((await f.hook(installEvent(action), { event: "installation" })).body).toEqual({ removed: true });
    expect(f.run(runId).status).toBe("cancelled");
    await f.pump.tick();
    expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(1);
    f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 30, charged: 1_500 });
    await f.pump.tick();
    expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30, charged_uusd: 1_500 });
  }
});

// #452 회귀: 저장소를 켠 계정이 삭제되어도 그 저장소의 다른 사용자 JIT 주문은 disableRepos 와 같이 정지·정산된다.
test("disabling a repository and deleting the account that enabled it cancel another user's JIT run and settle its order the same way", async () => {
  const outcomes: unknown[] = [];
  for (const action of ["disable", "delete"] as const) {
    const f = fixture();
    const owner = f.store.upsertUser("owner2@local.test", 6002);
    f.store.enableRepo({ id: 22, installationId: 5, fullName: "Example/kit", defaultBranch: "main" }, owner);
    const { runId } = await started(f);
    if (action === "disable") f.store.disableRepos([22]);
    else f.store.deleteUser(owner);
    expect(f.run(runId).status).toBe("cancelled");
    await f.pump.tick();
    expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
    f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 30, charged: 1_500 });
    await f.pump.tick();
    expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30, charged_uusd: 1_500 });
    expect(f.run(runId).status).toBe("cancelled");
    outcomes.push({
      calls: f.calls.map((call) => call.replaceAll(runId, "<run>").replaceAll(runnerName(runId), "<runner>")),
      order: f.order(runId),
      status: f.run(runId).status,
    });
  }
  expect(outcomes[0]).toEqual(outcomes[1]);
});

test("a run suspended while its runner is being minted releases the reservation and never starts a job", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  let entered!: () => void;
  let release!: () => void;
  const minting = new Promise<void>((resolve) => { entered = resolve; });
  f.state.jitGate = () => {
    entered();
    return new Promise<void>((resolve) => { release = resolve; });
  };
  const ticking = f.pump.tick();
  await minting;
  expect((await f.hook(installEvent("suspend"), { event: "installation" })).body).toEqual({ removed: true });
  expect(f.run(runId)).toMatchObject({ status: "cancelled", log: "OpenCI Runners is suspended on this organization." });
  release();
  await ticking;
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, "delete:31"]);
  expect(f.state.starts).toEqual([]);
  expect(f.run(runId).status).toBe("cancelled");
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0, order_id: null, gh_runner: null });
});

test("a minted runner whose delete fails while the app is suspended is deleted on a later tick", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  let entered!: () => void;
  let release!: () => void;
  const minting = new Promise<void>((resolve) => { entered = resolve; });
  f.state.jitGate = () => {
    entered();
    return new Promise<void>((resolve) => { release = resolve; });
  };
  f.state.deleteError = new Error("GitHub responded 403");
  const ticking = f.pump.tick();
  await minting;
  expect((await f.hook(installEvent("suspend"), { event: "installation" })).body).toEqual({ removed: true });
  release();
  await ticking;
  expect(f.state.starts).toEqual([]);
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0, gh_runner: 31 });
  expect(f.calls.filter((call) => call === "delete:31")).toHaveLength(1);
  f.state.deleteError = null;
  await f.pump.tick();
  expect(f.calls.filter((call) => call === "delete:31")).toHaveLength(2);
  expect(f.order(runId)).toMatchObject({ gh_runner: null });
});

test("each app's webhook endpoint accepts only its own signature, and the runners endpoint exists only when configured", async () => {
  const f = fixture();
  const raw = JSON.stringify(workflowJob("queued", { jobId: 970 }));
  const post = (path: string, signature: string) => f.app.fetch(new Request(`http://127.0.0.1${path}`, {
    method: "POST", body: raw, headers: { "x-hub-signature-256": signature, "x-github-event": "workflow_job", "x-github-delivery": crypto.randomUUID() } }));
  expect((await post("/webhooks/runners", sign(raw))).status).toBe(401);
  expect((await post("/webhooks/github", signRunners(raw))).status).toBe(401);
  const main = await post("/webhooks/github", sign(raw));
  expect(main.status).toBe(200);
  expect(await main.json()).toEqual({ ignored: "event" });
  expect((await post("/webhooks/runners", signRunners(raw))).status).toBe(200);
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs").get()!.n).toBe(1);

  const bare = openDb(":memory:");
  dbs.push(bare);
  const off = createApp({ config: settings, db: bare, github: null });
  const res = await off.fetch(new Request("http://127.0.0.1/webhooks/runners", { method: "POST", body: raw, headers: { "x-hub-signature-256": signRunners(raw) } }));
  expect(res.status).toBe(404);
  const me = await off.fetch(new Request("http://127.0.0.1/api/me"));
  expect(await me.json()).not.toHaveProperty("runnersUrl");
  const on = await f.app.fetch(new Request("http://127.0.0.1/api/me"));
  expect(await on.json()).toMatchObject({
    runnersUrl: "https://github.com/apps/openci-runners/installations/new", personalRunnersUrl: "https://github.com/apps/openci-personal/installations/new" });
});

test("the runners app is configured only when all four settings are present", () => {
  const base = { OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a",
    GITHUB_CLIENT_SECRET: "b", GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET };
  expect(loadConfig(base)).toMatchObject({ ok: true, config: { runners: null } });
  expect(settings.runners).toEqual({ appId: "2", privateKey: "fake", webhookSecret: RUNNERS_SECRET, slug: "openci-runners", groupMode: "per-repo" });
  expect(loadConfig({ ...base, OPENCI_RUNNERS_APP_ID: "2", OPENCI_RUNNERS_SLUG: "openci-runners" })).toEqual({
    ok: false, missing: ["OPENCI_RUNNERS_PRIVATE_KEY(_FILE)", "OPENCI_RUNNERS_WEBHOOK_SECRET(_FILE)"] });
  const app = { OPENCI_RUNNERS_APP_ID: "2", OPENCI_RUNNERS_SLUG: "openci-runners", OPENCI_RUNNERS_PRIVATE_KEY: "fake", OPENCI_RUNNERS_WEBHOOK_SECRET: RUNNERS_SECRET };
  expect(loadConfig({ ...base, ...app })).toMatchObject({ ok: true, config: { runners: { slug: "openci-runners", groupMode: "per-repo" }, personalRunners: null } });
  expect(loadConfig({ ...base, ...app, OPENCI_RUNNER_GROUP_MODE: "shared" })).toMatchObject({ ok: true, config: { runners: { slug: "openci-runners", groupMode: "shared" } } });
  expect(() => loadConfig({ ...base, ...app, OPENCI_RUNNER_GROUP_MODE: "invalid" })).toThrow("OPENCI_RUNNER_GROUP_MODE");
  expect(loadConfig({ ...base, OPENCI_PERSONAL_RUNNERS_APP_ID: "3" })).toEqual({
    ok: false, missing: ["OPENCI_PERSONAL_RUNNERS_PRIVATE_KEY(_FILE)", "OPENCI_PERSONAL_RUNNERS_WEBHOOK_SECRET(_FILE)", "OPENCI_PERSONAL_RUNNERS_SLUG"] });
});

test("the dispatch lane never picks up a JIT run, queued or ordered", async () => {
  const f = fixture();
  await f.queue();
  const lane = new SponsorLedger(f.db, f.store, f.now);
  expect(lane.next()).toBeNull();
  await f.pump.tick();
  expect(f.ledger.active()).toHaveLength(1);
  expect(lane.pending()).toEqual([]);
  expect(lane.recent()).toEqual([]);
});

test("a run keeps its own sha slot: JIT jobs share a commit with each other and with a dispatch run", async () => {
  const f = fixture({ checkRuns: true });
  const a = await f.queue();
  const b = await f.queue();
  expect(a.runId).not.toBe(b.runId);
  enableDispatchRepo(f);
  const dispatched = f.store.enqueue({ repo: f.store.getRepo(22)!, sha: "a".repeat(40), pr: null, userId: f.user });
  expect(dispatched).toMatchObject({ ok: true, created: true });
});

test("the runner is minted for one job, started on sponsor, and its seconds feed credits and activity without ever storing the configuration", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  expect(f.calls).toEqual([`job:${jobId}`, `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`]);
  expect(f.state.starts[0]).toEqual({ jitconfig: SECRET, ref: runId, maxSeconds: 10800, listing: "big-0", maxRate: 2, minVcpu: 2, minMemoryGiB: 4 });
  expect(f.order(runId)).toMatchObject({ state: "running", order_id: "rj_AAAAAAAAAAAAAAAA", gh_runner: 31, reserved: RESERVED });
  expect(f.dump()).not.toContain(SECRET);
  expect(f.logs.join()).not.toContain(SECRET);

  expect((await f.running(jobId, runId)).body).toEqual({ running: true });
  expect(f.run(runId)).toMatchObject({ status: "running", started_at: f.now() });
  f.advance(40_000);
  f.state.job = f.rj({ seconds: 40 });
  await f.pump.tick();
  f.advance(600_000);
  f.state.job = f.rj({ seconds: 640 });
  await f.pump.tick();
  expect(activity(f.db, f.now()).runningNow).toBe(1);

  f.advance(60_000);
  expect((await f.finished(jobId, runId, "success")).body).toEqual({ status: "passed" });
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 700, charged: 35_000 });
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 700, charged_uusd: 35_000, finished_at: f.now() });
  expect(f.run(runId).status).toBe("passed");
  expect(f.store.credit(f.user)).toMatchObject({ spent: 700, balance: -700 });
  expect(activity(f.db, f.now())).toMatchObject({ runningNow: 0, secondsToday: 700 });
  expect(dailySpend(f.db, f.now())).toBe(35_000);
  expect(f.calls.some((call) => call.startsWith("delete:") || call.startsWith("stop:"))).toBe(false);
  expect(f.dump()).not.toContain(SECRET);
});

test("a job queued while the money cap is reached stays queued for our limit, then starts", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.policy.daily = RESERVED - 1;
  await f.pump.tick();
  expect(f.calls).toEqual([`job:900`]);
  expect(f.run(runId).status).toBe("queued");
  expect(decorateRuns(f.db, f.store.list(f.user), f.now())[0]).toMatchObject({ status: "queued", startsLimited: true });
  f.policy.daily = RESERVED;
  await f.pump.tick();
  expect(f.calls).toEqual([`job:900`]);
  f.advance(31_000);
  await f.pump.tick();
  expect(f.calls).toHaveLength(4);
  expect(decorateRuns(f.db, f.store.list(f.user), f.now())[0]).not.toHaveProperty("startsLimited");
});

test("with no Locked listing online nothing is reserved and the run waits for a runner; the start may cost what was reserved at most", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.rate = null;
  f.policy.daily = 0;
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  expect(f.run(runId).status).toBe("queued");
  expect(decorateRuns(f.db, f.store.list(f.user), f.now())[0]).toMatchObject({ status: "queued", capacityLimited: true });
  f.policy.daily = 5_000_000;
  f.state.rate = 9;
  f.state.startJob = f.rj({ ref: runId, rate: 2 });
  f.advance(31_000);
  await f.pump.tick();
  expect(f.state.starts).toEqual([expect.objectContaining({ ref: runId, maxRate: 9 })]);
  // Held at the highest price until the start says which machine it is.
  expect(f.order(runId)).toMatchObject({ state: "running", reserved: 21_720 });
  expect(f.calls.at(-1)).toBe(`start:${runId}:10800`);
});

test("a job GitHub already gave to another runner or cancelled never gets a runner", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.jobs.set(900, { status: "in_progress", conclusion: null });
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "cancelled" });
  expect(f.run(runId).log).toContain("already picked up or cancelled");
  expect(f.calls).toEqual(["job:900"]);
});

test.each([
  ["success", "passed"], ["failure", "failed"], ["timed_out", "failed"], ["cancelled", "cancelled"], ["action_required", "error"],
])("GitHub's %s conclusion ends the run as %s", async (conclusion, status) => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.advance(30_000);
  await f.finished(jobId, runId, conclusion);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe(status);
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30 });
  expect(f.store.credit(f.user).spent).toBe(status === "error" ? 0 : 30);
  expect(f.calls.includes("delete:31")).toBe(status === "cancelled" || status === "error");
});

test("a cancelled job stops its sponsor runner at once but a finished one is left to exit by itself", async () => {
  const f = fixture();
  const cancelled = await started(f);
  await f.finished(cancelled.jobId, cancelled.runId, "cancelled");
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);

  const g = fixture();
  const done = await started(g);
  await g.finished(done.jobId, done.runId, "success");
  await g.pump.tick();
  expect(g.calls.some((call) => call.startsWith("stop:"))).toBe(false);
  g.advance(61_000);
  await g.pump.tick();
  expect(g.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
});

test("a runner is stopped only once GitHub has removed its registration, or while it runs the very job being ended", async () => {
  const stops = (f: Awaited<ReturnType<typeof fixture>>) => f.calls.filter((call) => /^(delete|stop):/.test(call));
  // Removed: it can take no other job, so it is stopped right after.
  const free = fixture();
  const a = await started(free);
  await free.finished(a.jobId, a.runId, "cancelled");
  await free.pump.tick();
  expect(stops(free)).toEqual(["delete:31", "stop:rj_AAAAAAAAAAAAAAAA"]);

  // Busy with another job, an outage or a rate limit: not stopped, and asked again on the next tick.
  for (const error of [new GitHubError("GitHub responded 422", 422), new GitHubError("GitHub responded 502", 502), new GitHubError("GitHub responded 403", 403), new GitHubError("GitHub unreachable")]) {
    const f = fixture();
    const { jobId, runId } = await started(f);
    await f.finished(jobId, runId, "cancelled");
    f.state.jobs.set(jobId, { status: "completed", conclusion: "cancelled", runnerName: runnerName(runId), runnerId: 31 });
    f.state.deleteError = error;
    await f.pump.tick();
    expect(stops(f)).toEqual(["delete:31"]);
    expect(f.order(runId)).toMatchObject({ state: "running", gh_runner: 31 });
    f.state.deleteError = null;
    await f.pump.tick();
    expect(stops(f)).toEqual(["delete:31", "delete:31", "stop:rj_AAAAAAAAAAAAAAAA"]);
    expect(f.order(runId)).toMatchObject({ gh_runner: null });
  }

  // Busy with the closed run's own job (its repository was disabled): that is the job to end.
  const own = fixture();
  const b = await started(own);
  own.store.disableRepos([22]);
  expect(own.run(b.runId).status).toBe("cancelled");
  own.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(b.runId), runnerId: 31 });
  own.state.deleteError = new GitHubError("GitHub responded 422", 422);
  await own.pump.tick();
  expect(stops(own)).toEqual(["delete:31", "stop:rj_AAAAAAAAAAAAAAAA"]);
});

test("without a completed webhook the result is read from GitHub once the runner has ended", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.advance(30_000);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("running");
  f.advance(121_000);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "failure" });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("failed");
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30 });
});

test("a cancelled GitHub job whose completed webhook is lost stops its runner on the next tick", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  expect(f.run(runId).status).toBe("queued");
  f.state.jobs.set(jobId, { status: "completed", conclusion: "cancelled" });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "cancelled", log: expect.stringContaining("before an OpenCI runner started it") });
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  expect(f.calls.filter((call) => call === `job:${jobId}`)).toHaveLength(2);
  // Sponsor ends the runner near the cancel time, not at the full overrun timeout.
  f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 5, charged: 300 });
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: 300, finished_at: f.now() });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a finished GitHub job whose completed webhook is lost closes the run and leaves the runner its exit grace", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("passed");
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  f.advance(61_000);
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
});

test("a runner job still running past timeout plus overrun is stopped a bounded number of times and settled", async () => {
  const f = fixture();
  const { runId } = await started(f);
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 5_000);
  await f.pump.tick();
  expect(stops()).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  expect(f.run(runId).status).toBe("running");
  expect(f.order(runId)!.finished_at).toBeNull();
  // The stop grace runs out before the second stop attempt; nothing settles yet.
  f.advance(30_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(f.order(runId)!.finished_at).toBeNull();
  // After the grace the last stop attempt is sent and the run and order settle.
  f.advance(30_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner exceeded the job timeout.", finished_at: f.now() });
  // Still running (not terminal): leave charged_uusd NULL so reservation holds until ChargeFill confirms it (CRIT-05).
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: f.now(), seconds: 0, charged_uusd: null });
  expect(f.calls).toContain("delete:31");
  expect(f.ledger.active()).toEqual([]);
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  // Once ChargeFill retries after CHARGE_RETRY_MS and sees the confirmed terminal job it backfills the real charge.
  f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 10_925, charged: 10_925 });
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", charged_uusd: 10_925 });
  expect(dailySpend(f.db, f.now())).toBe(10_925);
  // Later days neither call stop again nor hold the reservation.
  f.advance(DAY_MS);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(dailySpend(f.db, f.now())).toBe(0);
  // The account's slot is free for the next queued job.
  const next = await f.queue({ jobId: 951 });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([runId, next.runId]);
});

test("a closed run whose runner job stays running past overrun still settles its order after bounded stops", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  await f.finished(jobId, runId, "cancelled");
  await f.pump.tick();
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  expect(stops()).toHaveLength(1);
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 5_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(60_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(3);
  expect(f.run(runId).status).toBe("cancelled");
  // Still running (not terminal): leave charged_uusd NULL so reservation holds until ChargeFill confirms it (CRIT-05).
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: null });
  expect(f.ledger.active()).toEqual([]);
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  f.advance(DAY_MS);
  await f.pump.tick();
  expect(stops()).toHaveLength(3);
});

test("an overrun stop that the provider does not accept keeps the order open and is retried", async () => {
  const f = fixture();
  const { runId } = await started(f);
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  f.state.stopError = new Error("stop rejected");
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 5_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(f.run(runId).status).toBe("running");
  expect(f.order(runId)!.finished_at).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  // A failed stop is not counted as an attempt, and the retry waits for the interval.
  f.advance(30_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  f.advance(31_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(f.run(runId).status).toBe("running");
  expect(f.order(runId)!.finished_at).toBeNull();
  // Once the provider accepts, the bounded accepted attempts run and then the order settles.
  f.state.stopError = null;
  f.advance(60_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(3);
  expect(f.run(runId).status).toBe("running");
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(60_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(4);
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner exceeded the job timeout." });
  // Still running (not terminal): leave charged_uusd NULL so reservation holds until ChargeFill confirms it (CRIT-05).
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: null });
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  expect(f.logs.filter((line) => line.includes("not accepted"))).toHaveLength(2);
});

test("a runner that stops reporting before the overrun stop retry settles with its own seconds", async () => {
  const f = fixture();
  const { runId } = await started(f);
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 5_000);
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(1);
  f.advance(10_000);
  f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 10_870, charged: 21_740 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("running");
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(121_000);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner stopped before the job finished." });
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 10_870, charged_uusd: 21_740 });
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(1);
});

test("a runner job stuck starting without a start time settles after the timeout and frees its reservation and slot", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  expect(f.run(runId).status).toBe("queued");
  expect(f.order(runId)).toMatchObject({ state: "dispatching", order_id: "rj_AAAAAAAAAAAAAAAA", reserved: RESERVED });
  expect(f.db.query<{ started_at: number | null }, [string]>("SELECT started_at FROM sponsor_orders WHERE run_id = ?").get(runId)!.started_at).toBeNull();
  // The unstarted bound is UNSTARTED_JIT_MS (10 min): a slow start inside it is left alone (CRIT-01).
  f.advance(UNSTARTED_JIT_MS);
  await f.pump.tick();
  expect(stops()).toEqual([]);
  expect(f.order(runId)!.finished_at).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  // Past the bound one accepted stop and deleting the one-time runner settle the order with charged_uusd NULL until terminal (CRIT-05).
  f.advance(1_000);
  await f.pump.tick();
  expect(stops()).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  expect(f.run(runId)).toMatchObject({ status: "error", log: MACHINE_LATE_NOTE, finished_at: f.now() });
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: f.now(), seconds: 0, charged_uusd: null });
  expect(f.store.credit(f.user).spent).toBe(0);
  // This test follows the old machine only: the customer cancels the job that waits for the next one.
  await f.hook(workflowJob("completed", { jobId: 900, conclusion: "cancelled" }));
  expect(f.ledger.active()).toEqual([]);
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  expect(f.calls).toContain("delete:31");
  // Once the job becomes terminal and ChargeFill retries after CHARGE_RETRY_MS, charged_uusd finalizes to 0.
  f.state.job = f.rj({ status: "stopped", runner: null, start: null, end: f.now(), seconds: 0, charged: 0 });
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: 0 });
  expect(dailySpend(f.db, f.now())).toBe(0);
  // Later days stop nothing more, and the freed account slot is usable by the next queued job.
  f.advance(DAY_MS);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(dailySpend(f.db, f.now())).toBe(0);
  const next = await f.queue({ jobId: 951 });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([runId, next.runId]);
});

test("an unstarted job whose stop is not accepted stays open until the provider accepts it", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  f.state.stopError = new Error("stop rejected");
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 1_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(f.run(runId).status).toBe("queued");
  expect(f.order(runId)!.finished_at).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  // The rejected stop is not counted, so the next attempt waits for the interval.
  f.advance(30_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  f.advance(31_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(f.run(runId).status).toBe("queued");
  f.state.stopError = null;
  f.advance(60_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(3);
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner did not start in time." });
  // Not yet terminal: leave charged_uusd NULL so reservation holds until ChargeFill confirms it (CRIT-05).
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: null });
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  expect(f.calls).toContain("delete:31");
  expect(f.logs.filter((line) => line.includes("not accepted"))).toHaveLength(2);
});

test("a slow start inside the job time limit starts normally without being stopped", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  f.advance(600_000);
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(runId).status).toBe("queued");
  f.state.job = f.rj({ status: "running", start: f.now() });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "running" });
  expect(f.db.query<{ started_at: number | null }, [string]>("SELECT started_at FROM sponsor_orders WHERE run_id = ?").get(runId)!.started_at).toBe(f.now() - 5_000);
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(runId).status).toBe("queued");
});

test("a runner that starts after the unstarted bound is stopped before settling", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  const stops = () => f.calls.filter((call) => call.startsWith("stop:"));
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 1_000);
  // The job reports a late start past the bound; it is running, so it gets the bounded accepted stops before settling.
  f.state.job = f.rj({ status: "running", start: f.now(), seconds: 12, charged: 600 });
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  expect(f.run(runId).status).toBe("queued");
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(10_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(1);
  f.advance(50_000);
  await f.pump.tick();
  expect(stops()).toHaveLength(2);
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner did not start in time." });
  // Running (not terminal): leave charged_uusd NULL and keep reservation. The machine was late, so the customer pays nothing.
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 12, charged_uusd: null });
  expect(f.calls).toContain("delete:31");
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.ledger.active()).toEqual([]);
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
});

test("a job that never started charges the customer no seconds but keeps the provider's reported spend", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 50, charged: 2_500 });
  await f.pump.tick();
  await f.finished(jobId, runId, "cancelled");
  f.advance(5_000);
  await f.pump.tick();
  expect(f.order(runId)!.finished_at).toBeNull();
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000);
  await f.pump.tick();
  // Not yet terminal: leave charged_uusd NULL and keep reservation until ChargeFill confirms it (CRIT-05).
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: null });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  f.advance(60_000);
  await f.pump.tick();
  expect(f.ledger.active()).toEqual([]);
});

test("a terminal job that never started also closes through conclude with no customer seconds and its reported spend", async () => {
  const f = fixture();
  const { runId, jobId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  f.advance(5_000);
  f.state.jobs.set(jobId, null);
  f.state.job = f.rj({ status: "failed", runner: null, start: null, end: f.now(), seconds: 40, charged: 2_000 });
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner could not start." });
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: 2_000 });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(dailySpend(f.db, f.now())).toBe(2_000);
  expect(f.ledger.active()).toEqual([]);
  expect(f.calls).toContain("delete:31");
});

test("a GitHub job that becomes unreachable while the runner is active stops it and closes as error", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  await f.pump.tick();
  f.advance(5_000);
  f.state.jobError = new RepoUnavailableError("repository is not public", 422);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner stopped before the job finished." });
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = f.rj({ status: "failed", end: f.now(), seconds: 5, charged: 300 });
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 5 });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("an active JIT ticket is reconciled with GitHub at most once per interval", async () => {
  const f = fixture();
  const { jobId } = await f.queue();
  const jobCalls = () => f.calls.filter((call) => call === `job:${jobId}`).length;
  await f.pump.tick();
  expect(jobCalls()).toBe(1);
  f.advance(5_000);
  await f.pump.tick();
  expect(jobCalls()).toBe(2);
  f.advance(59_000);
  await f.pump.tick();
  expect(jobCalls()).toBe(2);
  f.advance(1_000);
  await f.pump.tick();
  expect(jobCalls()).toBe(3);
});

test("a transient GitHub error while reconciling an active job keeps it running and retries after the interval", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  f.advance(5_000);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "cancelled" });
  f.state.jobError = new GitHubError("GitHub responded 403", 403);
  await expect(f.pump.tick()).rejects.toThrow("403");
  expect(f.run(runId).status).toBe("queued");
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  f.state.jobError = null;
  await f.pump.tick();
  expect(f.run(runId).status).toBe("queued");
  f.advance(60_000);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("cancelled");
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
});

test("a terminal runner job with no end time settles after the webhook grace instead of waiting forever", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.advance(30_000);
  f.state.job = f.rj({ status: "done", end: null, seconds: 30, charged: 1_500 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("running");
  expect(f.calls.filter((call) => call === `job:${jobId}`)).toHaveLength(1);
  f.advance(121_000);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "failure" });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("failed");
  expect(f.calls.filter((call) => call === `job:${jobId}`)).toHaveLength(2);
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30, finished_at: expect.any(Number), charged_uusd: null });
  // Missing end time means amountVerdict is not final: keep reservation until end is confirmed (CRIT-05).
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  expect(terminalSeen(f)).toBe(0);
});

test("a terminal runner job with no end time and no GitHub completion becomes an OpenCI error after the grace", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.advance(30_000);
  f.state.job = f.rj({ status: "failed", end: null, seconds: 30, charged: 1_500 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("running");
  expect(f.calls.filter((call) => call === `job:${jobId}`)).toHaveLength(1);
  f.advance(121_000);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner stopped before the job finished." });
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: expect.any(Number) });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(terminalSeen(f)).toBe(0);
});

test("a terminal job that disappears from sponsor still clears its first-seen time", async () => {
  const f = fixture();
  const { runId } = await started(f);
  f.state.job = f.rj({ status: "done", end: null });
  await f.pump.tick();
  expect(terminalSeen(f)).toBe(1);
  f.state.job = null;
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner did not start." });
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: expect.any(Number) });
  expect(terminalSeen(f)).toBe(0);
});

test("a finished JIT order whose provider job disappears still closes and frees the account", async () => {
  const f = fixture();
  const first = await f.queue();
  await f.pump.tick();
  await f.running(first.jobId, first.runId);
  f.advance(30_000);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  await f.pump.tick();
  expect(f.order(first.runId)).toMatchObject({ state: "done", seconds: 30, finished_at: null });
  const second = await f.queue({ sha: "b".repeat(40) });
  f.state.job = null;
  await f.pump.tick();
  expect(f.order(first.runId)).toMatchObject({ state: "closed", seconds: 30, finished_at: expect.any(Number) });
  expect(f.calls).toContain(`start:${second.runId}:10800`);
  expect(f.order(second.runId)).toMatchObject({ state: "running", reserved: RESERVED });
});

test("a runner that died before the job finished is an OpenCI error that costs the user nothing", async () => {
  const f = fixture();
  const { runId } = await started(f);
  f.advance(30_000);
  f.state.job = f.rj({ status: "failed", end: f.now(), seconds: 30, charged: 1_500 });
  f.advance(121_000);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner stopped before the job finished." });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.calls).toContain("delete:31");
});

test("a rejected start releases the reservation, removes the unused runner and retries later", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startError = new SponsorError(409);
  await f.pump.tick();
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`, "delete:31"]);
  expect(f.run(runId).status).toBe("queued");
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0, capacity_limited: 1, order_id: null, gh_runner: null });
  expect(decorateRuns(f.db, f.store.list(f.user), f.now())[0]).toMatchObject({ capacityLimited: true });
  f.state.startError = null;
  await f.pump.tick();
  expect(f.calls).toHaveLength(4);
  f.advance(31_000);
  await f.pump.tick();
  expect(f.calls.slice(4)).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`]);
  expect(f.order(runId)).toMatchObject({ state: "running" });
});

test("a machine whose start failed is used last for a while", async () => {
  const f = fixture();
  f.state.machines = 2;
  const { runId } = await f.queue();
  f.state.startError = new SponsorError(503, "start_failed");
  await f.pump.tick();
  f.state.startError = null;
  f.advance(31_000);
  await f.pump.tick();
  expect(f.state.starts.map((start) => [start.ref, start.listing])).toEqual([[runId, "big-0"], [runId, "big-1"]]);
  // It is still used when it is the only one free.
  const second = await f.queue({ repoId: 23, name: "Example/kit2", sha: "b".repeat(40) });
  await f.pump.tick();
  expect(f.state.starts.at(-1)).toMatchObject({ ref: second.runId, listing: "big-0" });
});

test("a machine that failed after it came up is used last for a while too", async () => {
  const f = fixture();
  f.state.machines = 2;
  await f.queue();
  await f.pump.tick();
  f.state.job = { ...f.state.job!, status: "failed", end: f.now(), seconds: 27 };
  f.advance(181_000);
  await f.pump.tick();
  f.advance(31_000);
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.listing)).toEqual(["big-0", "big-1"]);
});

test("a machine that dies before taking the job is replaced: the job keeps its place, and the dead machine costs the customer nothing", async () => {
  const f = fixture();
  f.state.machines = 2;
  const { runId, jobId } = await f.queue();
  await f.pump.tick();
  const place = f.db.query("SELECT created_at FROM runs WHERE id = ?");
  const createdAt = place.get(runId);
  f.state.job = { ...f.state.job!, status: "failed", end: f.now(), seconds: 77, charged: 154 };
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", gh_job_id: null });
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 77, charged_uusd: 154 });
  const again = f.db.query<{ id: string }, [number]>("SELECT id FROM runs WHERE gh_job_id = ?").get(jobId)!.id;
  expect(again).not.toBe(runId);
  expect(place.get(again)).toEqual(createdAt);
  // The runner of the dead machine is gone before GitHub is asked, and the next machine is not started at once.
  expect(f.calls.slice(-2)).toEqual(["delete:31", `job:${jobId}`]);
  await f.pump.tick();
  expect(f.state.starts).toHaveLength(1);
  f.advance(31_000);
  await f.pump.tick();
  expect(f.state.starts.map((start) => [start.ref, start.listing])).toEqual([[runId, "big-0"], [again, "big-1"]]);
  await f.running(jobId, again);
  await f.finished(jobId, again, "success");
  expect(f.run(again).status).toBe("passed");
  f.state.job = { ...f.state.job!, status: "done", end: f.now(), seconds: 40, charged: 80 };
  await f.pump.tick();
  expect(f.store.credit(f.user).spent).toBe(40);
  expect(dailySpend(f.db, f.now())).toBe(234);
});

test("three machines at most are used up for one job, also across a restart, and then the run says what to do", async () => {
  const f = fixture();
  f.state.machines = 5;
  const { jobId } = await f.queue();
  for (let i = 0; i < 6; i++) {
    await new JitPump(f.ledger, f.partners, f.now).tick();
    if (f.state.job?.status === "running") f.state.job = { ...f.state.job, status: "failed", end: f.now(), seconds: 5, charged: 10 };
    f.advance(151_000);
  }
  expect(f.state.starts).toHaveLength(3);
  const last = f.db.query<{ status: string; log: string }, [number]>("SELECT status, log FROM runs WHERE gh_job_id = ?").get(jobId)!;
  expect(last.status).toBe("error");
  expect(last.log).toContain("Cancel this job on GitHub and run it again");
  expect(f.store.credit(f.user).spent).toBe(0);
});

test.each([
  ["GitHub says it runs", { status: "in_progress", conclusion: null, runnerName: "someone-else" }],
  ["GitHub names a runner for it", { status: "queued", conclusion: null, runnerName: "someone-else" }],
  ["GitHub no longer has it", null],
] as const)("a job is not ordered again when %s", async (_why, flow) => {
  const f = fixture();
  f.state.machines = 2;
  const { jobId } = await f.queue();
  await f.pump.tick();
  f.state.jobs.set(jobId, flow);
  f.state.job = { ...f.state.job!, status: "failed", end: f.now(), seconds: 77 };
  for (let i = 0; i < 6; i++) { f.advance(31_000); await f.pump.tick(); }
  expect(f.state.starts).toHaveLength(1);
});

test("a job is not ordered again while the dead machine's runner may still take it", async () => {
  const f = fixture();
  f.state.machines = 2;
  await f.queue();
  await f.pump.tick();
  f.state.job = { ...f.state.job!, status: "failed", end: f.now(), seconds: 77 };
  f.state.deleteError = new GitHubError("GitHub responded 502", 502);
  await f.pump.tick();
  f.advance(31_000);
  await f.pump.tick();
  expect(f.state.starts).toHaveLength(1);
  f.state.deleteError = null;
  await f.pump.tick();
  f.advance(31_000);
  await f.pump.tick();
  expect(f.state.starts).toHaveLength(2);
});

test("an order whose machine does not come up is reported once when label jobs have waited five minutes behind it", async () => {
  const f = fixture({ checkRuns: true });
  f.state.machines = 3;
  const reports = () => f.logs.filter((line) => line.startsWith("label line stopped:"));
  // The first job makes the repository row and is done before the slow order.
  const first = await f.queue();
  await f.hook(workflowJob("completed", { jobId: first.jobId, conclusion: "cancelled" }));
  enableDispatchRepo(f);
  const made = f.store.enqueue({ repo: f.store.getRepo(22)!, sha: "e".repeat(40), pr: null, userId: f.user });
  if (!made.ok) throw new Error(made.message);
  const dispatched = new SponsorLedger(f.db, f.store, f.now);
  expect(dispatched.reserve(dispatched.next()!, f.policy, 2)).not.toBeNull();
  // Nobody waits behind it yet, so a slow order alone is not reported.
  f.advance(6 * 60_000);
  await f.pump.tick();
  await f.queue({ sha: "c".repeat(40) });
  await f.queue({ sha: "b".repeat(40) });
  f.advance(4 * 60_000);
  await f.pump.tick();
  expect(reports()).toEqual([]);
  f.advance(61_000);
  await f.pump.tick();
  await f.pump.tick();
  expect(reports()).toEqual([`label line stopped: 2 jobs wait for order ${made.run.id} (console or API run), whose machine is not up after 11 minutes`]);
  expect(f.state.starts).toEqual([]);
});

test("no more than 30 starts are asked of sponsor in ten minutes, refused ones and those before a restart included", async () => {
  const f = fixture();
  f.state.machines = 99;
  const jobs: { runId: string }[] = [];
  for (let i = 0; i < 40; i++) jobs.push(await f.queue({ repoId: 100 + i, name: `Example/r${i}`, sha: String(i).padStart(40, "0") }));
  const pickUp = async () => { for (const start of f.state.starts) await f.running(f.run(start.ref).gh_job_id!, start.ref); };
  f.state.refuse = new Set([jobs[0]!.runId]);
  await f.pump.tick();
  f.state.refuse.clear();
  f.advance(31_000);
  for (let i = 0; i < 8; i++) await f.pump.tick();
  expect(f.state.starts).toHaveLength(30);
  const asked = f.calls.length;
  await f.pump.tick();
  expect(f.calls.slice(asked)).toEqual([]);
  // The refused one left no order, so a new process does not know of it.
  for (let i = 0; i < 2; i++) await new JitPump(f.ledger, f.partners, f.now).tick();
  expect(f.state.starts).toHaveLength(31);
  await pickUp();
  f.advance(10 * 60_000 + 6_000);
  for (let i = 0; i < 3; i++) await f.pump.tick();
  expect(new Set(f.state.starts.map((start) => start.ref)).size).toBe(40);
});

test("ten jobs across distinct repositories and three servers at once: no machine is started before the last one is known to run", async () => {
  const f = fixture();
  f.state.machines = 10;
  const jobs = [];
  for (let i = 0; i < 10; i++) jobs.push(await f.queue({ repoId: 100 + i, name: `Example/r${i}`, sha: String(i).padStart(40, "0") }));
  const calls: { from: number; to: number }[] = [];
  let clock = 0;
  f.state.startGate = async () => {
    const call = { from: ++clock, to: Infinity };
    calls.push(call);
    await Bun.sleep(1);
    call.to = ++clock;
  };
  const pumps = [f.pump, new JitPump(f.ledger, f.partners, f.now), new JitPump(f.ledger, f.partners, f.now)];
  while (f.state.starts.length < 10) await Promise.all(pumps.map((pump) => pump.tick()));
  expect(new Set(f.state.starts.map((start) => start.ref))).toEqual(new Set(jobs.map((job) => job.runId)));
  expect(calls).toHaveLength(10);
  expect(calls.slice(1).filter((call, i) => call.from < calls[i]!.to)).toEqual([]);
});

test("a machine that has not come up yet, in either lane, holds back the next label job", async () => {
  const f = fixture({ checkRuns: true });
  f.state.machines = 3;
  const jobs = [await f.queue({ repoId: 22, name: "Example/r22" }), await f.queue({ repoId: 23, name: "Example/r23", sha: "b".repeat(40) })];
  f.state.startJob = f.rj({ ref: jobs[0]!.runId, status: "starting", start: null });
  await f.pump.tick();
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([jobs[0]!.runId]);
  enableDispatchRepo(f);
  const made = f.store.enqueue({ repo: f.store.getRepo(22)!, sha: "e".repeat(40), pr: null, userId: f.user });
  if (!made.ok) throw new Error(made.message);
  const dispatched = new SponsorLedger(f.db, f.store, f.now);
  expect(dispatched.reserve(dispatched.next()!, f.policy, 2)).toBeNull();
  f.state.job = f.rj({ ref: jobs[0]!.runId });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual(jobs.map((job) => job.runId));

  expect(dispatched.reserve(dispatched.next()!, f.policy, 2)).not.toBeNull();
  const third = await f.queue({ repoId: 24, name: "Example/r24", sha: "c".repeat(40) });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).not.toContain(third.runId);
});

test("a job waiting for a big machine lets smaller ones use only the machines it cannot use", async () => {
  const f = fixture();
  f.state.machines = 1;
  f.state.smallMachines = 1;
  const running = await f.queue({ repoId: 22, name: "Example/r22", labels: ["openci-4vcpu"] });
  await f.pump.tick();
  const big = await f.queue({ repoId: 23, name: "Example/r23", labels: ["openci-4vcpu"], sha: "b".repeat(40) });
  const small = [
    await f.queue({ repoId: 24, name: "Example/r24", sha: "c".repeat(40) }),
    await f.queue({ repoId: 25, name: "Example/r25", sha: "d".repeat(40) }),
  ];
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([running.runId, small[0]!.runId]);
  f.state.machines = 2;
  await f.pump.tick();
  expect(f.state.starts.slice(2).map((start) => start.ref)).toEqual([big.runId]);
});

test("a start refused for want of a machine rests its size line, and no other job takes a machine that would fit it", async () => {
  const f = fixture();
  f.state.machines = 9;
  const jobs = [await f.queue({ repoId: 22, name: "Example/r22", labels: ["openci-4vcpu"] })];
  f.state.refuse = new Set([jobs[0]!.runId]);
  await f.pump.tick();
  jobs.push(
    await f.queue({ repoId: 23, name: "Example/r23", labels: ["openci-4vcpu"], sha: "b".repeat(40) }),
    await f.queue({ repoId: 24, name: "Example/r24", sha: "c".repeat(40) }),
  );
  f.state.refuse.clear();
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([jobs[0]!.runId]);
  f.advance(31_000);
  await f.pump.tick();
  expect(f.state.starts.slice(1).map((start) => start.ref)).toEqual(jobs.map((job) => job.runId));
});

test.each([[429, null], [402, null], [409, "daily_budget"]] as const)("a start refused by an account limit (%i %s) gives its reservation back and rests every waiting job", async (status, code) => {
  const f = fixture();
  f.state.machines = 9;
  const jobs = [
    await f.queue({ repoId: 22, name: "Example/r22" }),
    await f.queue({ repoId: 23, name: "Example/r23", sha: "b".repeat(40) }),
    await f.queue({ repoId: 24, name: "Example/r24", labels: ["openci-4vcpu"], sha: "c".repeat(40) }),
  ];
  f.state.startError = new SponsorError(status, code);
  await f.pump.tick();
  const tried = f.state.starts.length;
  expect(dailySpend(f.db, f.now())).toBe(0);
  for (const job of jobs) expect(f.order(job.runId)).toMatchObject({ requested_at: null, capacity_limited: WAITS.limit });
  f.state.startError = null;
  const asked = f.calls.length;
  f.advance(5000);
  await f.pump.tick();
  expect(f.calls.slice(asked)).toEqual([]);
  f.advance(26_000);
  await f.pump.tick();
  expect(f.state.starts.slice(tried).map((start) => start.ref)).toEqual(jobs.map((job) => job.runId));
});

test("a size no online machine has ends the run gray, and a machine that was taken first leaves it waiting", async () => {
  const f = fixture();
  const big = await f.queue({ labels: ["openci-8vcpu"] });
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  expect(f.run(big.runId)).toMatchObject({ status: "error" });
  expect(f.run(big.runId).log).toContain("no OpenCI runner of this size");

  const { runId, jobId } = await f.queue();
  f.state.startError = new SponsorError(409, "no_capacity_for_size");
  await f.pump.tick();
  expect(f.calls).toEqual([`job:${jobId}`, `jit:${runnerName(runId)}:openci-2vcpu`, `start:${runId}:10800`, "delete:31"]);
  expect(f.run(runId).status).toBe("queued");
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0 });
});

test("a runner whose deletion failed after the run closed is removed on a later tick", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startError = new SponsorError(409, "no_capacity_for_size");
  f.state.deleteError = new Error("GitHub unavailable");
  await f.pump.tick();
  await f.hook(workflowJob("completed", { conclusion: "cancelled" }));
  expect(f.run(runId).status).toBe("cancelled");
  expect(f.order(runId)).toMatchObject({ gh_runner: 31 });
  expect(f.calls.filter((call) => call === "delete:31")).toHaveLength(1);
  f.state.deleteError = null;
  f.advance(31_000);
  await f.pump.tick();
  expect(f.calls.filter((call) => call === "delete:31")).toHaveLength(2);
  expect(f.order(runId)).toMatchObject({ gh_runner: null });
});

test("20 closed runs whose runner deletion keeps failing do not starve a newer runner's cleanup", async () => {
  const f = fixture();
  const base = f.now();
  f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
  for (let i = 0; i <= 20; i++) {
    const id = `jit-closed-${i}`;
    f.db.run(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, finished_at, source, gh_install)
      VALUES (?, 22, 'Example/kit', ?, ?, 'cancelled', ?, ?, 'jit', 77)`, [id, "d".repeat(40), f.user, base + i, base + i]);
    f.db.run("INSERT INTO sponsor_orders(run_id, state, requested_at, finished_at, gh_runner) VALUES (?, 'closed', ?, ?, ?)", [id, base + i, base + i, 100 + i]);
  }
  f.state.deleteError = new Error("GitHub responded 403");
  await f.pump.tick();
  expect(f.calls).toEqual(Array.from({ length: 20 }, (_, i) => `delete:${100 + i}`));
  await f.pump.tick();
  expect(f.calls.filter((call) => call === "delete:120")).toHaveLength(1);
  f.state.deleteError = null;
  await f.pump.tick();
  await f.pump.tick();
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM sponsor_orders WHERE gh_runner IS NOT NULL").get()!.n).toBe(0);
});

test("a start whose answer was lost is never repeated: the job is found again by its ref", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startError = new Error("socket closed");
  await expect(f.pump.tick()).rejects.toThrow("socket closed");
  f.state.startError = null;
  f.state.listed = [f.rj({ ref: runId })];
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("start:"))).toHaveLength(1);
  expect(f.order(runId)).toMatchObject({ state: "running", order_id: "rj_AAAAAAAAAAAAAAAA" });
});

test("a start that left no job on sponsor is asked for again while GitHub waits, three times in all", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startError = new SponsorError(502);
  for (let start = 1; start <= 3; start++) {
    await expect(f.pump.tick()).rejects.toThrow();
    expect(f.calls.filter((call) => call.startsWith("start:"))).toHaveLength(start);
    // Not before the answer can no longer be on its way.
    f.advance(179_000);
    await f.pump.tick();
    expect(f.run(runId).status).toBe("queued");
    expect(f.order(runId)).toMatchObject({ reserved: RESERVED });
    f.advance(2_000);
    await f.pump.tick();
    f.advance(31_000);
  }
  expect(new Set(f.state.starts.map((input) => input.ref))).toEqual(new Set([runId]));
  expect(f.calls.filter((call) => call === "delete:31")).toHaveLength(3);
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner did not start." });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a start that left no job is not asked for again once GitHub no longer waits, and its reservation stays in the day's spend", async () => {
  const f = fixture();
  const { runId, jobId } = await f.queue();
  f.state.startError = new Error("socket closed");
  await expect(f.pump.tick()).rejects.toThrow();
  f.state.jobs.set(jobId, { status: "in_progress", conclusion: null });
  f.advance(181_000);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner did not start." });
  expect(f.calls.filter((call) => call.startsWith("start:"))).toHaveLength(1);
  expect(f.calls).toContain("delete:31");
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
});

test.each([[409, "daily_budget"], [402, null], [429, "too_many_active_jobs"]] as const)("a start refused for our account (%s %s) is our limit, not a missing runner", async (status, code) => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startError = new SponsorError(status, code);
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0, capacity_limited: WAITS.limit });
});

test("the operator stop switch holds queued jobs and cancels running ones", async () => {
  const f = fixture();
  const first = await f.queue();
  f.state.paused = true;
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  f.state.paused = false;
  await f.pump.tick();
  await f.running(first.jobId, first.runId);
  f.state.paused = true;
  await f.pump.tick();
  expect(f.run(first.runId)).toMatchObject({ status: "cancelled", log: "OpenCI is paused by the operator." });
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(1);
});

test("the stop switch set while the runner is being minted releases the reservation and deletes the runner", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  let entered!: () => void;
  let release!: () => void;
  const minting = new Promise<void>((resolve) => { entered = resolve; });
  f.state.jitGate = () => {
    entered();
    return new Promise<void>((resolve) => { release = resolve; });
  };
  const ticking = f.pump.tick();
  await minting;
  f.state.paused = true;
  release();
  await ticking;
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`, "delete:31"]);
  expect(f.state.starts).toEqual([]);
  expect(f.order(runId)).toMatchObject({ requested_at: null, reserved: 0, order_id: null, gh_runner: null });
  expect(dailySpend(f.db, f.now())).toBe(0);
  expect(f.run(runId).status).toBe("queued");
  f.state.jitGate = null;
  f.state.paused = false;
  f.advance(30_000);
  await f.pump.tick();
  expect(f.state.starts).toEqual([{ jitconfig: SECRET, ref: runId, maxSeconds: 10800, listing: "big-0", maxRate: 2, minVcpu: 2, minMemoryGiB: 4 }]);
});

test("the stop switch set during the GitHub job lookup reserves nothing and starts no job", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.jobGate = async () => { f.state.paused = true; };
  await f.pump.tick();
  expect(f.calls).toEqual(["job:900"]);
  expect(f.state.starts).toEqual([]);
  expect(f.order(runId)).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(0);
  expect(f.run(runId).status).toBe("queued");
});

test("the stop switch set while asking for a free machine reserves nothing and starts no job", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.rateGate = async () => { f.state.paused = true; };
  await f.pump.tick();
  expect(f.calls).toEqual([]);
  expect(f.state.starts).toEqual([]);
  expect(f.order(runId)).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(0);
  expect(f.run(runId).status).toBe("queued");
});

test("an organization the app can no longer reach ends the job with a permissions note", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.jobError = new RepoUnavailableError("repository is not public", 422);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error" });
  expect(f.run(runId).log).toContain("OpenCI Runners cannot register a runner for this organization");
  expect(f.calls).toEqual(["job:900"]);
});

test("a runner group GitHub still answers 404 for closes the queued job instead of retrying every tick", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.jitError = new RepoUnavailableError("GitHub responded 404", 404);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error" });
  expect(f.run(runId).log).toContain("OpenCI Runners cannot register a runner for this organization");
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`]);
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls).toEqual(["job:900", `jit:${runnerName(runId)}:openci-2vcpu`]);
});

test("an installation that becomes unavailable settles a running order instead of retrying forever", async () => {
  const f = fixture();
  const { runId } = await started(f);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  f.advance(121_000);
  f.state.jobError = new RepoUnavailableError("GitHub responded 403", 403);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error" });
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 30, charged_uusd: 1_500 });
});

test("jobs of two repositories run at once and each settles on its own", async () => {
  const f = fixture();
  f.state.machines = 2;
  const a = await f.queue({ repoId: 22, name: "Example/kit" });
  const b = await f.queue({ repoId: 23, name: "Example/kit2", sha: "b".repeat(40) });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([a.runId, b.runId]);
  // Each runner took the other's job (e.g. in shared runner group mode).
  await f.running(b.jobId, a.runId);
  await f.running(a.jobId, b.runId);
  await f.finished(b.jobId, a.runId, "failure");
  await f.finished(a.jobId, b.runId, "success");
  const bySha = (sha: string) => f.db.query("SELECT status, gh_job_id FROM runs WHERE sha = ?").get(sha);
  expect(bySha("a".repeat(40))).toEqual({ status: "passed", gh_job_id: a.jobId });
  expect(bySha("b".repeat(40))).toEqual({ status: "failed", gh_job_id: b.jobId });
});

test("a waiting job that another of our runners already took is not closed, and the job left behind still gets a runner", async () => {
  const f = fixture();
  const a = await f.queue({ repoId: 22, name: "Example/kit" });
  const b = await f.queue({ repoId: 23, name: "Example/kit2", sha: "b".repeat(40) });
  await f.pump.tick();
  // Runner A took job b; its webhook has not arrived when b's turn comes.
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(a.runId), runnerId: 31 });
  f.state.machines = 2;
  await f.pump.tick();
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "queued", gh_job_id: a.jobId, sha: "a".repeat(40) });
  expect(f.calls.some((call) => call.startsWith("stop:"))).toBe(false);
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([a.runId, b.runId]);
});

test("a runner that took a different queued job keeps each commit with its own job", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  expect((await f.running(b.jobId, a.runId)).body).toEqual({ running: true });
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "queued", gh_job_id: a.jobId, sha: "a".repeat(40) });
  expect((await f.finished(b.jobId, a.runId, "success")).body).toEqual({ status: "passed" });
  expect(f.run(a.runId)).toMatchObject({ status: "passed", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "queued", gh_job_id: a.jobId, sha: "a".repeat(40) });
  expect((await f.finished(a.jobId, b.runId, "success")).body).toEqual({ status: "passed" });
  expect(f.run(b.runId)).toMatchObject({ status: "passed", gh_job_id: a.jobId, sha: "a".repeat(40) });
});

test("after a cross-job pickup the displaced commit gets its own runner and both commits finish from their own job", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([a.runId]);
  await f.running(b.jobId, a.runId);
  await f.finished(b.jobId, a.runId, "success");
  const bySha = (sha: string) => f.db.query<{ id: string; status: string; gh_job_id: number; sha: string }, [string]>(
    "SELECT id, status, gh_job_id, sha FROM runs WHERE sha = ?").get(sha)!;
  expect(bySha("a".repeat(40))).toMatchObject({ status: "queued", gh_job_id: a.jobId });
  expect(bySha("b".repeat(40))).toMatchObject({ status: "passed", gh_job_id: b.jobId });
  f.advance(10_000);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 10, charged: 500 });
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([a.runId, b.runId]);
  expect(f.calls.filter((call) => call.startsWith("job:"))).toEqual([`job:${a.jobId}`, `job:${a.jobId}`]);
  await f.running(a.jobId, b.runId);
  await f.finished(a.jobId, b.runId, "success");
  expect(bySha("a".repeat(40))).toMatchObject({ status: "passed", gh_job_id: a.jobId });
  expect(bySha("b".repeat(40))).toMatchObject({ status: "passed", gh_job_id: b.jobId });
});

test("cancelling job 1 while runner A picks sibling job 2 keeps runner A and moves the order to B", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  expect((await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }))).body).toEqual({ cancelled: true });
  expect(f.run(a.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId });
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  expect((await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }))).body).toEqual({ running: true });
  expect(f.run(a.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId });
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.order(a.runId)).toBeNull();
  expect(f.order(b.runId)).toMatchObject({ state: "running", order_id: "rj_AAAAAAAAAAAAAAAA", gh_runner: 31, reserved: RESERVED });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  // The completed webhook is lost; GitHub reports job 2 failed. The pump reconciles B and settles its order once.
  f.state.jobs.set(b.jobId, { status: "completed", conclusion: "failure" });
  f.advance(60_000);
  await f.pump.tick();
  expect(f.run(b.runId)).toMatchObject({ status: "failed", gh_job_id: b.jobId });
  f.advance(60_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = { ...f.state.job!, status: "stopped", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  expect(f.order(b.runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  const c = await f.queue({ sha: "c".repeat(40) });
  await f.pump.tick();
  expect(f.state.starts.map(start => start.ref)).toEqual([a.runId, c.runId]);
});

test("a job swap while the provider is awaited re-reads the job number and keeps A running", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.advance(5_000);
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.runnerJobGate = () => { entered(); return gate; };
  const tick = f.pump.tick();
  await waiting;
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  release();
  await tick;
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId, sha: "a".repeat(40) });
  expect(f.calls.filter(call => call.startsWith("job:"))).toEqual([`job:${a.jobId}`, `job:${b.jobId}`]);
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
});

test("a job swap while GitHub is awaited discards the old job result", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.advance(5_000);
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.jobGate = () => { entered(); return gate; };
  const tick = f.pump.tick();
  await waiting;
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  release();
  await tick;
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId, sha: "a".repeat(40) });
  expect(f.calls.filter(call => call.startsWith("job:"))).toEqual([`job:${a.jobId}`, `job:${a.jobId}`]);
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
});

test("scenario: queued, in_progress, completed in order settles once", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  await f.finished(jobId, runId, "success");
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("passed");
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  expect(f.store.credit(f.user).spent).toBe(5);
});

test("scenario: completed before in_progress closes once and a late in_progress is ignored", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  expect((await f.hook(workflowJob("completed", { jobId, runner: runnerName(runId), conclusion: "success" }))).body).toEqual({ status: "passed" });
  expect(f.run(runId).status).toBe("passed");
  expect((await f.hook(workflowJob("in_progress", { jobId, runner: runnerName(runId) }))).body).toEqual({ ignored: "state" });
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 10, charged: 500 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("passed");
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 10, charged_uusd: 500 });
  expect(f.store.credit(f.user).spent).toBe(10);
});

test("scenario: an in_progress or completed webhook before queued is ignored and the later queued run closes from GitHub", async () => {
  const f = fixture();
  expect((await f.hook(workflowJob("in_progress", { jobId: 905, runner: "openci-unknown" }))).body).toEqual({ ignored: "unknown" });
  expect((await f.hook(workflowJob("completed", { jobId: 906, conclusion: "success" }))).body).toEqual({ ignored: "unknown" });
  f.state.jobs.set(905, { status: "in_progress", conclusion: null });
  const { runId } = await f.queue({ jobId: 905 });
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "cancelled", log: "The job was already picked up or cancelled on GitHub." });
  expect(f.order(runId)).toBeNull();
});

test("scenario: completed with a lost in_progress still closes the run and settles once", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  expect((await f.hook(workflowJob("completed", { jobId, runner: runnerName(runId), conclusion: "success" }))).body).toEqual({ status: "passed" });
  expect(f.run(runId).status).toBe("passed");
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
});

test("scenario: lost completed webhook is reconciled from GitHub and settled once", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  f.advance(60_000);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("passed");
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
});

test("scenario: overlapping pumps during a swap keep A on job 2 and settle once", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.advance(5_000);
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.runnerJobGate = () => { entered(); f.state.runnerJobGate = null; return gate; };
  const tickA = f.pump.tick();
  await waiting;
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  const pumpB = new JitPump(f.ledger, f.partners, f.now);
  await pumpB.tick();
  release();
  await tickA;
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId });
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  await f.hook(workflowJob("completed", { jobId: b.jobId, runner: runnerName(a.runId), conclusion: "success" }));
  expect(f.run(a.runId).status).toBe("passed");
  f.advance(60_000);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  expect(f.order(a.runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  expect(f.store.credit(f.user).spent).toBe(5);
});

test("scenario: a closed runner from another installation cannot take a sibling job or move its order", async () => {
  const f = fixture();
  f.db.run("INSERT INTO runner_installs(id, org, sender_id, created_at) VALUES (88, 'Other', ?, 1)", [INSTALLER]);
  const a = await f.queue();
  const b = await f.queue({ install: 88, repoId: 23, name: "Other/limits", sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  expect(f.run(a.runId).status).toBe("cancelled");
  const res = await f.hook(workflowJob("in_progress", { jobId: b.jobId, install: 88, repoId: 23, name: "Other/limits", runner: runnerName(a.runId), sha: "b".repeat(40) }));
  expect(res.body).toEqual({ cancelled: true });
  expect(f.run(b.runId).status).toBe("cancelled");
  expect(f.run(a.runId).status).toBe("cancelled");
  expect(f.order(a.runId)).not.toBeNull();
  expect(f.order(b.runId)!.requested_at).toBeNull();
});

test("scenario: a late duplicate completed webhook after close is ignored and does not settle again", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  await f.hook(workflowJob("completed", { jobId, runner: runnerName(runId), conclusion: "success" }));
  expect(f.run(runId).status).toBe("passed");
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  const closed = f.order(runId);
  expect(closed).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  expect((await f.hook(workflowJob("completed", { jobId, runner: runnerName(runId), conclusion: "failure" }))).body).toEqual({ ignored: "state" });
  await f.pump.tick();
  // LOW-03: cleanupClosed also clears gh_runner for passed/failed runs while leaving settlement unchanged.
  expect(f.order(runId)).toEqual({ ...closed!, gh_runner: null });
});

test("a delayed in_progress webhook does not let the pump stop runner A before it picks sibling job 2", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  // The next tick lands before in_progress(902) is delivered; GitHub says job 2 is in_progress on runner A.
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(a.runId), runnerId: 31 });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(a.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId });
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId });
  expect(f.order(a.runId)).toBeNull();
  expect(f.order(b.runId)).toMatchObject({ state: "running", order_id: "rj_AAAAAAAAAAAAAAAA", gh_runner: 31 });
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId });
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
});

test("a transferred order whose provider order_id was lost still finds the provider job by its original ref", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  f.state.startError = new Error("socket closed");
  await expect(f.pump.tick()).rejects.toThrow("socket closed");
  expect(f.order(a.runId)).toMatchObject({ state: "dispatching", requested_at: f.now(), order_id: null });
  f.state.startError = null;
  const start = f.now();
  f.state.job = f.rj({ id: "rj_AAAAAAAAAAAAAAAA", ref: a.runId, status: "running", start, end: null, seconds: 0, charged: 0 });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  expect((await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }))).body).toEqual({ running: true });
  expect(f.db.query("SELECT ref_run, order_id FROM sponsor_orders WHERE run_id = ?").get(b.runId)).toEqual({ ref_run: a.runId, order_id: null });
  // The provider job is still running well past START_LOST_MS; the pump finds it by ref_run and keeps B running.
  f.advance(200_000);
  await f.pump.tick();
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId });
  expect(f.order(b.runId)).toMatchObject({ state: "running", finished_at: null });
  // Then the provider job finishes with 20 s and 1000 uusd; the transferred order records both once.
  f.state.jobs.set(b.jobId, { status: "completed", conclusion: "success" });
  f.state.job = f.rj({ id: "rj_AAAAAAAAAAAAAAAA", ref: a.runId, status: "done", start, end: f.now(), seconds: 20, charged: 1_000 });
  f.advance(121_000);
  await f.pump.tick();
  expect(f.run(b.runId).status).toBe("passed");
  expect(f.order(b.runId)).toMatchObject({ state: "closed", seconds: 20, charged_uusd: 1_000 });
});

test("a job swap during the conclude GitHub lookup discards the old result", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.job = f.rj({ status: "done", start: f.now() - 400_000, end: f.now() - 200_000, seconds: 200, charged: 400 });
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.jobGate = () => { entered(); return gate; };
  const tick = f.pump.tick();
  await waiting;
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  release();
  await tick;
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "cancelled", gh_job_id: a.jobId });
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
});

test("a job swap during the start GitHub lookup does not close the queued run from the old job", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.jobGate = () => { entered(); return gate; };
  const tick = f.pump.tick();
  await waiting;
  f.db.run("UPDATE runs SET gh_job_id = NULL WHERE id IN (?, ?)", [a.runId, b.runId]);
  f.db.run("UPDATE runs SET gh_job_id = ? WHERE id = ?", [b.jobId, a.runId]);
  f.db.run("UPDATE runs SET gh_job_id = ? WHERE id = ?", [a.jobId, b.runId]);
  release();
  await tick;
  expect(f.run(a.runId)).toMatchObject({ status: "queued", gh_job_id: b.jobId });
  expect(f.order(a.runId)).toBeNull();
  expect(f.calls.filter(call => call.startsWith("start:"))).toEqual([]);
});

test("orphan reconciliation closes a running run without an order from GitHub", async () => {
  const f = fixture();
  const base = f.now();
  f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
  const id = "orphan-running";
  f.db.run(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, gh_job_id, runner_label, source, gh_install)
    VALUES (?, 22, 'Example/kit', ?, ?, 'running', ?, 950, 'openci-2vcpu', 'jit', 77)`, [id, "d".repeat(40), f.user, base]);
  f.state.jobs.set(950, { status: "completed", conclusion: "success" });
  await f.pump.tick();
  expect(f.run(id).status).toBe("passed");
});

test("an orphan reconciliation GitHub error does not skip new starts in the same tick", async () => {
  const f = fixture();
  const base = f.now();
  f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
  const id = "orphan-error";
  f.db.run(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, gh_job_id, runner_label, source, gh_install)
    VALUES (?, 22, 'Example/kit', ?, ?, 'running', ?, 951, 'openci-2vcpu', 'jit', 77)`, [id, "e".repeat(40), f.user, base]);
  f.state.jobErrors.set(951, new Error("GitHub responded 503"));
  const other = f.store.upsertUser("other@local.test", 6001);
  const waiting = await f.queue({ sha: "f".repeat(40) });
  f.db.run("UPDATE runs SET user_id = ? WHERE id = ?", [other, waiting.runId]);
  await f.pump.tick();
  expect(f.calls).toContain(`start:${waiting.runId}:10800`);
});

test("scenario: a closed runner picking another repository's job closes that job's run", async () => {
  const f = fixture();
  const other = f.store.upsertUser("other@local.test", 6001);
  const a = await f.queue();
  const b = await f.queue({ repoId: 23, name: "Other/limits", sha: "b".repeat(40) });
  f.db.query("UPDATE runs SET user_id = ? WHERE id = ?").run(other, b.runId);
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  expect(f.run(a.runId).status).toBe("cancelled");
  const res = await f.hook(workflowJob("in_progress", { jobId: b.jobId, repoId: 23, name: "Other/limits", runner: runnerName(a.runId), sha: "b".repeat(40) }));
  expect(res.body).toEqual({ cancelled: true });
  expect(f.run(b.runId).status).toBe("cancelled");
  expect(f.order(a.runId)).not.toBeNull();
  expect(f.order(b.runId)!.requested_at).toBeNull();
});

test("pausing a running run with a queued sibling still stops its runner and lets the sibling start", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  await f.running(a.jobId, a.runId);
  f.advance(5_000);
  f.state.paused = true;
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = { ...f.state.job!, status: "stopped", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  // OpenCI stopped it, so the customer pays for none of it.
  expect(f.order(a.runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: 250 });
  expect(f.store.credit(f.user).spent).toBe(0);
  f.state.paused = false;
  await f.pump.tick();
  expect(f.state.starts.map(start => start.ref)).toContain(b.runId);
});

test("a runner that picks a foreign job with a queued sibling stops and lets the sibling start", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  expect((await f.hook(workflowJob("in_progress", { jobId: 4242, labels: ["self-hosted", "linux"], runner: runnerName(a.runId) }))).body).toEqual({ ignored: "foreign" });
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = { ...f.state.job!, status: "stopped", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  expect(f.state.starts.map(start => start.ref)).toContain(b.runId);
});

test("a cancelled job whose provider stays running with a queued sibling stops its runner and starts the sibling", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = { ...f.state.job!, status: "stopped", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  expect(f.state.starts.map(start => start.ref)).toContain(b.runId);
});

test("transferring an order keeps the waiting row's runner id for cleanup", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.db.run("UPDATE sponsor_orders SET gh_runner = 30 WHERE run_id = ?", [a.runId]);
  f.db.run("INSERT OR REPLACE INTO sponsor_orders(run_id, state, gh_runner) VALUES (?, 'waiting', 31)", [b.runId]);
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  expect(f.db.query("SELECT gh_runner, stale_runner FROM sponsor_orders WHERE run_id = ?").get(b.runId)).toEqual({ gh_runner: 30, stale_runner: 31 });
  f.state.deleteError = new Error("GitHub responded 403");
  await f.pump.tick();
  expect(f.calls.filter(call => call === "delete:31")).toEqual(["delete:31"]);
  expect(f.db.query("SELECT stale_runner FROM sponsor_orders WHERE run_id = ?").get(b.runId)).toEqual({ stale_runner: 31 });
  f.state.deleteError = null;
  await f.pump.tick();
  expect(f.calls.filter(call => call === "delete:31")).toEqual(["delete:31", "delete:31"]);
  expect(f.db.query("SELECT stale_runner FROM sponsor_orders WHERE run_id = ?").get(b.runId)).toEqual({ stale_runner: null });
});

test("a webhook arriving during the sibling lookup moves the order and prevents the stop", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.state.jobGate = () => { entered(); f.state.jobGate = null; return gate; };
  const tick = f.pump.tick();
  await waiting;
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null });
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId), sha: "b".repeat(40) }));
  release();
  await tick;
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId });
  expect(f.order(a.runId)).toBeNull();
  expect(f.order(b.runId)).toMatchObject({ state: "running" });
});

test("a transient GitHub error during the sibling lookup skips the stop until the next tick", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.jobs.set(a.jobId, { status: "completed", conclusion: "cancelled" });
  await f.hook(workflowJob("completed", { jobId: a.jobId, conclusion: "cancelled" }));
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(a.runId), runnerId: 31 });
  f.state.jobErrors.set(b.jobId, new Error("GitHub responded 502"));
  f.advance(5_000);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(b.runId).status).toBe("queued");
  expect(f.order(a.runId)).toMatchObject({ state: "running" });
  f.state.jobErrors.delete(b.jobId);
  await f.pump.tick();
  expect(f.calls.filter(call => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(b.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId });
  expect(f.order(a.runId)).toBeNull();
  expect(f.order(b.runId)).toMatchObject({ state: "running" });
});

test("colliding run ids attribute a picked job to the run whose runner was minted", async () => {
  for (const mode of ["unique", "legacy-order", "legacy-runner-id"] as const) {
    const f = fixture();
    const base = f.now();
    const idA = "aaaaaaaa-1111-4111-8111-111111111111";
    const idB = "aaaaaaaa-2222-4222-8222-222222222222";
    f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
    const insert = f.db.query(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, gh_job_id, runner_label, source, gh_install)
      VALUES (?, 22, 'Example/kit', ?, ?, 'queued', ?, ?, 'openci-2vcpu', 'jit', 77)`);
    insert.run(idA, "a".repeat(40), f.user, base, 1001);
    insert.run(idB, "b".repeat(40), f.user, base + 1, 1002);
    f.db.run("INSERT INTO sponsor_orders(run_id, order_id, gh_runner, state, requested_at, timeout_sec, last_seen) VALUES (?, 'ord-b', 31, 'dispatching', ?, 10800, ?)", [idB, base, base]);
    // runner_id 조회를 실제로 거치도록 A에도 다른 러너 번호(32)의 살아 있는 주문을 둔다. 이 경우 rowid 순서만 보는
    // 예전 8자리 fallback은 A를 고르므로, B(러너 31)를 고르는 것은 runner_id 조회여야 한다.
    if (mode === "legacy-runner-id") f.db.run("INSERT INTO sponsor_orders(run_id, order_id, gh_runner, state, requested_at, timeout_sec, last_seen) VALUES (?, 'ord-a', 32, 'dispatching', ?, 10800, ?)", [idA, base, base]);
    const runner = mode === "unique" ? runnerName(idB) : `openci-${idB.slice(0, 8)}`;
    expect(runnerName(idA) === runnerName(idB)).toBe(false);
    const res = await f.hook(workflowJob("in_progress", { jobId: 1001, runner, ...(mode === "legacy-runner-id" ? { runnerId: 31 } : {}) }));
    expect(res.body).toEqual({ running: true });
    expect(f.run(idB)).toMatchObject({ status: "running", gh_job_id: 1001, sha: "a".repeat(40) });
    expect(f.run(idA)).toMatchObject({ status: "queued", gh_job_id: 1002, sha: "b".repeat(40) });
  }
});

test("a runner that picks another repository's queued job closes its run and charges only its own user", async () => {
  const f = fixture();
  const other = f.store.upsertUser("other@local.test", 6001);
  const x = await f.queue();
  const y = await f.queue({ repoId: 23, name: "Other/limits", sha: "b".repeat(40) });
  // 두 저장소는 같은 설치에 있지만 저장소 B 의 run 은 다른 사용자가 낸다.
  f.db.query("UPDATE runs SET user_id = ? WHERE id = ?").run(other, y.runId);
  await f.pump.tick();
  expect(f.state.starts.map((start) => start.ref)).toEqual([x.runId]);
  expect((await f.running(y.jobId, x.runId)).body).toEqual({ ignored: "state" });
  expect(f.run(x.runId)).toMatchObject({ status: "error", log: "The OpenCI runner picked up a job that belongs to another repository.", repo: "Example/kit", sha: "a".repeat(40), gh_job_id: x.jobId, user_id: f.user });
  expect(f.run(y.runId)).toMatchObject({ status: "queued", repo: "Other/limits", sha: "b".repeat(40), gh_job_id: y.jobId, user_id: other });
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.advance(5_000);
  f.state.job = { ...f.state.job!, status: "done", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  expect(f.order(x.runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  expect(f.order(y.runId)).toMatchObject({ state: "running", reserved: RESERVED });
  f.advance(5_000);
  await f.running(y.jobId, y.runId);
  await f.finished(y.jobId, y.runId, "success");
  f.state.job = { ...f.state.job!, status: "done", end: f.now(), seconds: 5, charged: 250 };
  await f.pump.tick();
  expect(f.order(y.runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.store.credit(other).spent).toBe(5);
});

test("a runner that picks a job OpenCI closed opens it again and finishes it, and its own job gets another machine", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  await f.running(a.jobId, a.runId);
  await f.finished(a.jobId, a.runId, "success");
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 10, charged: 500 });
  f.state.jobError = new RepoUnavailableError("GitHub responded 403", 403);
  await f.pump.tick();
  expect(f.run(b.runId)).toMatchObject({ status: "error" });
  const c = await f.queue({ sha: "c".repeat(40) });
  f.state.jobError = null;
  await f.pump.tick();
  const hook = await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(c.runId), sha: "b".repeat(40) }));
  expect(hook.body).toEqual({ running: true });
  expect(f.run(c.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "error", gh_job_id: null });
  f.state.deleteError = new GitHubError("runner is busy", 422);
  const stops = () => f.calls.filter((call) => call.startsWith("stop:")).length;
  f.state.machines = 2;
  const before = stops();
  await f.pump.tick();
  f.advance(31_000);
  await f.pump.tick();
  expect(stops()).toBe(before);
  const again = runOfJob(f, c.jobId);
  expect(again).not.toBe(c.runId);
  // Same repo (22) waits until c's running machine finishes b, then starts the requeued job on the next machine.
  expect(f.state.starts.at(-1)!.ref).toBe(c.runId);
  await f.finished(b.jobId, c.runId, "success");
  f.state.job = f.rj({ id: f.order(c.runId)!.order_id!, ref: c.runId, status: "done", end: f.now(), seconds: 10, charged: 500 });
  await f.pump.tick();
  expect(f.state.starts.at(-1)!.ref).toBe(again);
});

test("a workflow_job webhook only matches runs of its own installation", async () => {
  const f = fixture();
  f.db.run("INSERT INTO runner_installs(id, org, sender_id, created_at) VALUES (88, 'Other', ?, 1)", [INSTALLER]);
  const a = await f.queue();
  const b = await f.queue({ install: 88, repoId: 23, name: "Other/limits" });
  await f.pump.tick();
  const spoof = await f.hook(workflowJob("in_progress", { jobId: b.jobId, install: 88, runner: runnerName(a.runId), repoId: 23, name: "Other/limits" }));
  expect(spoof.body).toEqual({ cancelled: true });
  expect(f.run(a.runId)).toMatchObject({ status: "queued", gh_job_id: a.jobId });
  expect(f.run(b.runId)).toMatchObject({ status: "cancelled", gh_job_id: b.jobId });
  const completed = await f.hook(workflowJob("completed", { jobId: a.jobId, install: 88, runner: runnerName(a.runId), conclusion: "success", repoId: 23, name: "Other/limits" }));
  expect(completed.body).toEqual({ ignored: "unknown" });
  expect(f.run(a.runId).status).toBe("queued");
});

test("a runner that picks a job with no OpenCI run stops instead of adopting it", async () => {
  const f = fixture();
  const a = await f.queue();
  await f.pump.tick();
  const res = await f.hook(workflowJob("in_progress", { jobId: 4242, labels: ["self-hosted", "linux"], runner: runnerName(a.runId) }));
  expect(res.body).toEqual({ ignored: "foreign" });
  expect(f.run(a.runId)).toMatchObject({ status: "error", gh_job_id: a.jobId });
  expect(f.run(a.runId).log).toContain("not an OpenCI job");
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 5, charged: 250 });
  await f.pump.tick();
  expect(f.order(a.runId)).toMatchObject({ state: "closed", seconds: 5, charged_uusd: 250 });
  // A job OpenCI does not serve used the machine: its owner pays for the 5 seconds.
  expect(f.store.credit(f.user).spent).toBe(5);
});

test("a job picked up by someone else's runner closes the run and releases ours", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  expect((await f.hook(workflowJob("in_progress", { jobId, runner: "my-own-box" }))).body).toEqual({ cancelled: true });
  expect(f.run(runId)).toMatchObject({ status: "cancelled", log: "The job was picked up by another runner." });
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(1);
});

test("an older database gains the columns and a commit may hold several JIT runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-jit-"));
  dirs.push(dir);
  const path = join(dir, "old.sqlite");
  const old = new SqliteDatabase(path, { create: true, strict: true });
  old.run("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)");
  old.run("CREATE TABLE repos (id INTEGER PRIMARY KEY, full_name TEXT NOT NULL, installation_id INTEGER NOT NULL, default_branch TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, enabled_by INTEGER, updated_at INTEGER NOT NULL)");
  old.run(`CREATE TABLE runs (id TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, repo TEXT NOT NULL, sha TEXT NOT NULL, pr INTEGER, user_id INTEGER, status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, lease_hash TEXT, lease_expires_at INTEGER, deadline_at INTEGER, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
    log TEXT, check_id INTEGER, check_stage TEXT, check_tries INTEGER NOT NULL DEFAULT 0, check_next_at INTEGER NOT NULL DEFAULT 0)`);
  old.run("CREATE UNIQUE INDEX runs_active_sha ON runs(repo_id, sha) WHERE status IN ('queued', 'running')");
  old.run("INSERT INTO repos VALUES (22, 'Example/kit', 77, 'main', 1, NULL, 1)");
  old.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at) VALUES ('dispatch-1', 22, 'Example/kit', ?, 'queued', 1)", ["a".repeat(40)]);
  old.close();
  const db = openDb(path);
  dbs.push(db);
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(runs)").all().map((c) => c.name);
  expect(columns).toEqual(expect.arrayContaining(["gh_job_id", "runner_label", "source", "gh_install", "gh_personal", "ref"]));
  expect(db.query<{ name: string }, []>("PRAGMA table_info(users)").all().map((c) => c.name)).toContain("github_id");
  expect(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'runs_active%'").all()).toEqual([{ name: "runs_active_commit" }]);
  const insert = (id: string, source: string | null, job: number | null) => db.run(
    "INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source, gh_job_id) VALUES (?, 22, 'Example/kit', ?, 'queued', 2, ?, ?)", [id, "a".repeat(40), source, job]);
  insert("jit-1", "jit", 1);
  insert("jit-2", "jit", 2);
  expect(() => insert("dispatch-2", null, null)).toThrow();
  expect(() => insert("jit-3", "jit", 2)).toThrow();
});

test("the buyer client sends the locked-tier request and never exposes the seller or the configuration", async () => {
  const requests: { url: string; method: string; auth: string | null; body: unknown }[] = [];
  const jobBody = (status: string, extra: Record<string, unknown> = {}) => ({
    id: "rj_AAAAAAAAAAAAAAAA", ref: "run-1", status, listing: "seller-private", tier: "locked", startedAt: 5000, endedAt: null, seconds: 0, chargedUusd: 0, ...extra });
  let reply: () => Response = () => Response.json({ job: jobBody("running") }, { status: 201 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : null });
    return reply();
  }) as typeof fetch;
  const key = `sp_${"A".repeat(43)}`;
  const buyer = new Sponsor(key, spendPolicy({}), "https://sponsor.test");

  const job = await buyer.startRunnerJob({ jitconfig: SECRET, ref: "run-1", maxSeconds: 3600, listing: "seller-private", maxRate: 3, minVcpu: 4, minMemoryGiB: 8 });
  expect(requests[0]).toEqual({
    url: "https://sponsor.test/api/v1/runner-jobs", method: "POST", auth: `Bearer ${key}`,
    body: { jitconfig: SECRET, tier: "locked", labels: ["seller-private"], maxSeconds: 3600, ref: "run-1", maxUsdPerHour: 0.0108, minVcpu: 4, minMemoryGiB: 8 },
  });
  expect(job).toMatchObject({ id: "rj_AAAAAAAAAAAAAAAA", ref: "run-1", status: "running", start: 5000, end: null });
  expect(job.runner).toMatch(/^Locked-[0-9a-f]{6}$/);
  expect(JSON.stringify(job)).not.toContain("seller-private");

  reply = () => Response.json({ job: jobBody("done", { endedAt: 9000, seconds: 4, chargedUusd: 200, usdPerHour: 0.0108 }) });
  const doneJob = await buyer.runnerJob("rj_AAAAAAAAAAAAAAAA", new Map([["seller-private", { provider: true, rate: 2 }]]));
  expect(doneJob).toMatchObject({ status: "done", end: 9000, seconds: 4, charged: 200, providerListing: true, noCharge: false, rate: 3 });
  expect(JSON.stringify(doneJob)).not.toContain("seller-private");
  expect(requests[1]).toMatchObject({ url: "https://sponsor.test/api/v1/runner-jobs/rj_AAAAAAAAAAAAAAAA", method: "GET" });

  reply = () => Response.json({ jobs: [jobBody("running"), jobBody("failed", { ref: "run-2", noCharge: "device lost" })] });
  expect((await buyer.runnerJobs(new Map([["seller-private", { provider: false, rate: 1 }]]))).map((j) => [j.ref, j.status, j.providerListing, j.noCharge]))
    .toEqual([["run-1", "running", false, false], ["run-2", "failed", false, true]]);
  expect(requests[2]!.url).toBe("https://sponsor.test/api/v1/runner-jobs?limit=100");

  reply = () => Response.json({ job: jobBody("stopped") });
  await buyer.stopRunnerJob("rj_AAAAAAAAAAAAAAAA");
  expect(requests[3]).toMatchObject({ url: "https://sponsor.test/api/v1/runner-jobs/rj_AAAAAAAAAAAAAAAA/stop", method: "POST" });

  reply = () => Response.json({ error: { code: "no_listing", message: SECRET } }, { status: 409 });
  const refused = (await buyer.startRunnerJob({ jitconfig: SECRET, ref: "run-1", maxSeconds: 3600, listing: "seller-private", maxRate: 3, minVcpu: 2, minMemoryGiB: 4 }).catch((e: Error) => e)) as SponsorError;
  expect(refused).toBeInstanceOf(SponsorError);
  expect(refused.status).toBe(409);
  expect(refused.code).toBe("no_listing");
  expect(refused.message).not.toContain(SECRET);
  reply = () => Response.json({ error: { code: "has spaces; " + SECRET } }, { status: 409 });
  expect(((await buyer.startRunnerJob({ jitconfig: SECRET, ref: "run-1", maxSeconds: 3600, listing: "seller-private", maxRate: 3, minVcpu: 2, minMemoryGiB: 4 }).catch((e: Error) => e)) as SponsorError).code).toBeNull();

  const listing = (slug: string, over: Record<string, unknown> = {}) => ({ slug, status: "online", tier: "locked", rate_uusd_per_sec: 3, vcpu: 4, memory_gib: 8, takes_job: true, free: 1, ...over });
  const size = { minVcpu: 2, minMemoryGiB: 4 };
  const rooms = async (...runners: unknown[]) => { reply = () => Response.json({ runners }); return buyer.lockedRooms(); };
  const take = await rooms(listing("dear", { rate_uusd_per_sec: 6 }), listing("a"), listing("b", { free: 2 }), listing("open", { tier: "open" }), listing("off", { status: "offline" }),
    listing("taken", { free: 0 }), listing("over", { rate_uusd_per_sec: 700 }));
  expect(requests.at(-1)).toMatchObject({ url: "https://sponsor.test/api/market", method: "GET" });
  expect([take(size), take(size), take(size), take(size), take(size)]).toEqual([
    { kind: "free", listing: "a", rate: 3 }, { kind: "free", listing: "b", rate: 3 }, { kind: "free", listing: "b", rate: 3 }, { kind: "free", listing: "dear", rate: 6 }, { kind: "busy" }]);
  expect((await rooms(listing("a"), listing("dear", { rate_uusd_per_sec: 6 })))(size, [], new Set(["a"]))).toEqual({ kind: "free", listing: "dear", rate: 6 });
  expect((await rooms(listing("a", { free: 0 }), listing("b", { takes_job: false }), listing("c", { tier: "open" })))(size)).toEqual({ kind: "busy" });
  expect((await rooms())(size)).toEqual({ kind: "busy" });
  expect((await rooms(listing("a", { memory_gib: 2 }), listing("b", { tier: "open" })))(size)).toEqual({ kind: "none" });

  reply = () => Response.json({ job: jobBody("mystery") });
  await expect(buyer.runnerJob("rj_AAAAAAAAAAAAAAAA")).rejects.toThrow("unexpected sponsor runner job");
  await expect(buyer.runnerJob("../x")).rejects.toThrow("invalid runner job id");
});

test("an order read by its number is only taken when the answer is about that order", async () => {
  const body = (extra: Record<string, unknown> = {}) => ({ job: { repo: "openci-network/openci-runs", id: "16", run_id: "40", github_job_id: "41", listing: "seller-private", status: "running", tier: "open",
    seconds: 0, charged_uusd: 0, runner_started_at: 5000, ...extra } });
  let reply: () => Response = () => Response.json(body());
  let asked = "";
  globalThis.fetch = (async (input: RequestInfo | URL) => { asked = String(input); return reply(); }) as typeof fetch;
  const buyer = new Sponsor(`sp_${"A".repeat(43)}`, spendPolicy({}), "https://sponsor.test");
  expect(await buyer.order(16)).toMatchObject({ id: 16, run: 40, job: 41 });
  expect(asked).toBe("https://sponsor.test/api/ci/jobs/16");
  reply = () => Response.json(body({ id: "17" }));
  await expect(buyer.order(16)).rejects.toThrow("sponsor answered with another order");
  reply = () => Response.json(body({ repo: "someone/else" }));
  expect(await buyer.order(16)).toBeNull();
  reply = () => Response.json({}, { status: 404 });
  expect(await buyer.order(16)).toBeNull();
  reply = () => Response.json({}, { status: 503 });
  await expect(buyer.order(16)).rejects.toBeInstanceOf(SponsorError);
});

test("a failed sponsor response cancels its body instead of leaving the stream open", async () => {
  let cancelled = false;
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode('{"message":"server error"}'));
      }
    },
    cancel() { cancelled = true; },
  });
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => new Response(stream, { status: 500 })) as unknown as typeof fetch;
  try {
    const buyer = new Sponsor(`sp_${"A".repeat(43)}`, spendPolicy({}), "https://sponsor.test");
    const error = await buyer.market().catch((e: Error) => e);
    expect(error).toBeInstanceOf(SponsorError);
    expect((error as SponsorError).message).toBe("sponsor HTTP 500");
    expect(cancelled).toBe(true);
  } finally {
    globalThis.fetch = previous;
  }
});

// 20건을 넘는 활성 주문을 직접 심는다. requested_at 오름차순이라 i 번째 주문이 i 쪽째 자리다.
function seedActiveOrders(f: Fixture, count: number): string[] {
  const base = f.now();
  const ids: string[] = [];
  f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
  for (let i = 1; i <= count; i++) {
    const id = `jit-active-${i}`;
    f.db.run(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, gh_job_id, runner_label, source, gh_install)
      VALUES (?, 22, 'Example/kit', ?, ?, 'running', ?, ?, 'openci-2vcpu', 'jit', 77)`,
      [id, "c".repeat(40), f.user, base + i, 900 + i]);
    f.db.run(`INSERT INTO sponsor_orders(run_id, order_id, state, requested_at, reserved, timeout_sec, last_seen, gh_runner)
      VALUES (?, ?, 'running', ?, 1800000, 3600, ?, ?)`, [id, `rj_${String(i).padStart(16, "0")}`, base + i, base, 6000 + i]);
    ids.push(id);
  }
  return ids;
}

const seededOrder = (i: number) => `rj_${String(i).padStart(16, "0")}`;

function activePump(f: Fixture, jobs: Map<string, RunnerJob>, stopped: () => boolean) {
  const stoppedJobs: string[] = [];
  const pump = new JitPump(f.ledger, {
    stopped,
    log: () => {},
    github: {
      job: async () => ({ status: "in_progress", conclusion: null }),
      jitConfig: async () => { throw new Error("unused"); },
      deleteRunner: async () => {},
      isAdmin: async () => true,
    },
    buyer: {
      policy: f.policy,
      market: marketStub(),
      lockedRooms: async () => () => ({ kind: "busy" }),
      startRunnerJob: async () => { throw new Error("unexpected start"); },
      runnerJob: async (id) => {
        const job = jobs.get(id);
        if (!job) throw new SponsorError(404);
        return job;
      },
      runnerJobs: async () => [...jobs.values()],
      stopRunnerJob: async (id) => { stoppedJobs.push(id); },
    },
  }, f.now);
  return { pump, stoppedJobs };
}

test("21 active orders — pause stops every runner", async () => {
  const f = fixture();
  const ids = seedActiveOrders(f, 21);
  const jobs = new Map<string, RunnerJob>(ids.map((id, i) => [seededOrder(i + 1), f.rj({ id: seededOrder(i + 1), ref: id, start: f.now(), end: null })]));
  const { pump, stoppedJobs } = activePump(f, jobs, () => true);
  await pump.tick();
  expect(stoppedJobs).toHaveLength(21);
  expect(new Set(stoppedJobs).size).toBe(21);
  expect(f.db.query<{ status: string }, []>("SELECT status FROM runs WHERE source = 'jit'").all().map((row) => row.status))
    .toEqual(Array(21).fill("cancelled"));
  for (const id of ids) expect(f.order(id)!.finished_at).toBeNull();
  for (const [orderId, job] of [...jobs]) jobs.set(orderId, { ...job, status: "done", end: f.now(), seconds: 10, charged: 500 });
  await pump.tick();
  expect(f.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM sponsor_orders WHERE state = 'closed' AND finished_at IS NOT NULL").get()!.n).toBe(21);
});

test("an active order past the oldest 20 is still settled while the oldest 20 remain active", async () => {
  const f = fixture();
  const ids = seedActiveOrders(f, 21);
  f.db.run("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ?", [f.now(), ids[20]!]);
  const jobs = new Map<string, RunnerJob>(ids.map((id, i) => [seededOrder(i + 1), f.rj({ id: seededOrder(i + 1), ref: id, start: f.now(), end: null })]));
  jobs.set(seededOrder(21), f.rj({ id: seededOrder(21), ref: ids[20]!, status: "done", start: f.now() - 200_000, end: f.now() - 200_000, seconds: 10, charged: 500 }));
  const { pump, stoppedJobs } = activePump(f, jobs, () => false);
  await pump.tick();
  expect(f.order(ids[20]!)).toMatchObject({ state: "closed", finished_at: f.now() - 200_000 });
  for (const id of ids.slice(0, 20)) {
    expect(f.order(id)!.finished_at).toBeNull();
    expect(f.run(id).status).toBe("running");
  }
  expect(stoppedJobs).toEqual([]);
});

test("late observe, settle, release and non-null setRunner do not change a closed JIT order", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  f.advance(40_000);
  f.state.job = f.rj({ status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  const ticket = f.ledger.active()[0]!;
  expect((await f.finished(jobId, runId, "success")).body).toEqual({ status: "passed" });
  await f.pump.tick();
  const closed = f.order(runId)!;
  expect(closed).toMatchObject({ state: "closed", seconds: 30, charged_uusd: 1_500, gh_runner: 31, finished_at: f.now() });
  expect(f.store.credit(f.user)).toMatchObject({ spent: 30, balance: -30 });
  f.advance(5_000);
  const late = f.rj({ id: ticket.order_id ?? "rj_AAAAAAAAAAAAAAAA", ref: runId, status: "done", end: f.now(), seconds: 99, charged: 4_950 });
  f.ledger.observe(ticket, late);
  f.ledger.settle(ticket, late);
  f.ledger.release(runId);
  f.ledger.setRunner(runId, 99);
  expect(f.order(runId)).toEqual(closed);
  expect(f.store.credit(f.user)).toMatchObject({ spent: 30, balance: -30 });
  // Clearing gh_runner on a closed order is the runner cleanup path and must still work.
  f.ledger.setRunner(runId, null);
  expect(f.order(runId)).toEqual({ ...closed, gh_runner: null });
});

test("a terminal failed placement observed past the timeout still closes as an unbilled error", async () => {
  const f = fixture();
  const { runId, jobId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  f.advance(JIT_TIMEOUT_SEC * 1000 + 60_000 + 5_000);
  f.state.jobs.set(jobId, null);
  f.state.job = f.rj({ status: "failed", runner: null, start: null, end: f.now(), seconds: 40, charged: 2_000 });
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner could not start." });
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: 2_000 });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a stale JIT observation after a settled one cannot lower seconds or bring back running", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  const ticket = f.ledger.active()[0]!;
  const row = () => f.db.query("SELECT state, seconds, ended_at, finished_at FROM sponsor_orders WHERE run_id = ?").get(runId);
  // A normal running observation still updates the open order.
  f.advance(10_000);
  f.ledger.observe(ticket, f.rj({ status: "running", seconds: 10, charged: 500 }));
  expect(row()).toMatchObject({ state: "running", seconds: 10, ended_at: null, finished_at: null });
  // A stale running snapshot cannot lower seconds or drop the start.
  f.ledger.observe(ticket, f.rj({ status: "starting", start: null, seconds: 0, charged: 0 }));
  f.ledger.observe(ticket, f.rj({ status: "running", seconds: 5, charged: 250 }));
  expect(row()).toMatchObject({ state: "running", seconds: 10, ended_at: null });
  // A settled observation (done with an end) is recorded.
  f.advance(20_000);
  const end = f.now();
  expect(f.ledger.observe(ticket, f.rj({ status: "done", end, seconds: 30, charged: 1_500 }))).toBe(true);
  expect(row()).toMatchObject({ state: "done", seconds: 30, ended_at: end, finished_at: null });
  // A late running snapshot with no end must not regress it.
  f.advance(1_000);
  expect(f.ledger.observe(ticket, f.rj({ status: "running", end: null, seconds: 10, charged: 0 }))).toBe(false);
  expect(row()).toMatchObject({ state: "done", seconds: 30, ended_at: end, finished_at: null });
  // An older settled observation must not lower it.
  expect(f.ledger.observe(ticket, f.rj({ status: "done", end: end - 1_000, seconds: 20, charged: 1_000 }))).toBe(false);
  expect(row()).toMatchObject({ state: "done", seconds: 30, ended_at: end, finished_at: null });
  // A provider correction with a newer end replaces it.
  f.advance(1_000);
  expect(f.ledger.observe(ticket, f.rj({ status: "done", end: end + 1_000, seconds: 31, charged: 1_550 }))).toBe(true);
  expect(row()).toMatchObject({ state: "done", seconds: 31, ended_at: end + 1_000, finished_at: null });
});

test("a stale JIT snapshot cannot settle an order with older seconds or charge", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  const end = f.now() - 130_000;
  const start = f.now() - 200_000;
  const newer = f.rj({ status: "done", start, end, seconds: 30, charged: 1_500 });
  const older = f.rj({ status: "done", start, end: end - 10_000, seconds: 15, charged: 750 });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.state.jobs.set(jobId, { status: "completed", conclusion: "success" });
  f.state.job = newer;
  f.state.jobGate = () => gate;
  const tickA = f.pump.tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  const row = () => f.db.query("SELECT state, seconds, charged_uusd, ended_at, finished_at FROM sponsor_orders WHERE run_id = ?").get(runId);
  expect(row()).toMatchObject({ state: "done", seconds: 30, charged_uusd: null, ended_at: end, finished_at: null });
  // The stale pump tick must not close or rewrite the row while the newer pump holds the settled snapshot.
  const stalePump = new JitPump(f.ledger, {
    stopped: () => false,
    log: () => {},
    github: { job: async () => ({ status: "completed", conclusion: "success" }), jitConfig: async () => ({ runnerId: 1, encoded: "x" }), deleteRunner: async () => {}, isAdmin: async () => true },
    buyer: {
      policy: f.policy, market: marketStub(), lockedRooms: async () => () => ({ kind: "free", listing: "big-0", rate: 2 }), startRunnerJob: async () => older,
      runnerJob: async () => older, runnerJobs: async () => [older], stopRunnerJob: async () => {},
    },
  }, f.now);
  await stalePump.tick();
  expect(row()).toMatchObject({ state: "done", seconds: 30, ended_at: end, finished_at: null });
  release();
  await tickA;
  expect(f.run(runId).status).toBe("passed");
  expect(row()).toMatchObject({ state: "closed", seconds: 30, charged_uusd: 1_500, ended_at: end });
  expect(f.store.credit(f.user).spent).toBe(30);
});

test("a stale JIT settle cannot lower a newer observation's seconds or charge", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  const start = f.now() - 400_000;
  const older = f.rj({ status: "done", start, end: f.now() - 200_000, seconds: 200, charged: 400 });
  const newer = f.rj({ status: "done", start, end: f.now() - 190_000, seconds: 210, charged: 420 });
  const row = () => f.db.query("SELECT state, seconds, charged_uusd, ended_at, finished_at FROM sponsor_orders WHERE run_id = ?").get(runId);
  let releaseA!: () => void, releaseB!: () => void;
  const gateA = new Promise<void>(resolve => { releaseA = resolve; });
  const gateB = new Promise<void>(resolve => { releaseB = resolve; });
  const makePump = (snap: typeof older, gate: Promise<void>) => new JitPump(f.ledger, {
    stopped: () => false,
    log: () => {},
    github: { job: async () => { await gate; return { status: "completed", conclusion: "success" }; }, jitConfig: async () => ({ runnerId: 1, encoded: "x" }), deleteRunner: async () => {}, isAdmin: async () => true },
    buyer: { policy: f.policy, market: marketStub(), lockedRooms: async () => () => ({ kind: "free", listing: "big-0", rate: 2 }), startRunnerJob: async () => snap, runnerJob: async () => snap, runnerJobs: async () => [snap], stopRunnerJob: async () => {} },
  }, f.now);
  const tickA = makePump(older, gateA).tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(row()).toMatchObject({ state: "done", seconds: 200, charged_uusd: null, ended_at: older.end, finished_at: null });
  const tickB = makePump(newer, gateB).tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(row()).toMatchObject({ state: "done", seconds: 210, charged_uusd: null, ended_at: newer.end, finished_at: null });
  releaseA();
  await tickA;
  expect(row()).toMatchObject({ state: "done", seconds: 210, charged_uusd: null, ended_at: newer.end, finished_at: null });
  releaseB();
  await tickB;
  expect(f.run(runId).status).toBe("passed");
  expect(row()).toMatchObject({ state: "closed", seconds: 210, charged_uusd: 420, ended_at: newer.end });
  expect(f.store.credit(f.user).spent).toBe(210);
});

test("wait does not change a closed JIT order", async () => {
  const f = fixture();
  const base = f.now();
  f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Example/kit', 0, 'main', ?) ON CONFLICT(id) DO NOTHING", [base]);
  const closedId = "jit-closed-limit";
  f.db.run(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, source, gh_install)
    VALUES (?, 22, 'Example/kit', ?, NULL, 'queued', ?, 'jit', 77)`, [closedId, "d".repeat(40), base]);
  f.db.run("INSERT INTO sponsor_orders(run_id, state, requested_at, finished_at, capacity_limited) VALUES (?, 'closed', NULL, ?, 0)", [closedId, base]);
  const { runId } = await f.queue();
  const ticket = f.ledger.next()!;
  expect(ticket.id).toBe(runId);
  f.policy.daily = 0;
  expect(f.ledger.reserve(ticket, f.policy, 2)).toBeNull();
  expect(f.order(closedId)).toMatchObject({ state: "closed", finished_at: base, capacity_limited: 0 });
  expect(f.order(runId)).toMatchObject({ state: "waiting", capacity_limited: WAITS.limit });
});

test("a JIT order closed without a known charge keeps its null charge and seconds against a late settle", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  f.advance(40_000);
  f.state.job = f.rj({ seconds: 40 });
  await f.pump.tick();
  const ticket = f.ledger.active()[0]!;
  f.state.job = null;
  await f.pump.tick();
  const closed = f.order(runId)!;
  expect(closed).toMatchObject({ state: "closed", seconds: 40, charged_uusd: null, gh_runner: null });
  expect(f.store.credit(f.user)).toMatchObject({ spent: 0, balance: 0 });
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  f.advance(5_000);
  const late = f.rj({ id: ticket.order_id ?? "rj_AAAAAAAAAAAAAAAA", ref: runId, status: "done", end: f.now(), seconds: 30, charged: 1_500 });
  f.ledger.observe(ticket, late);
  f.ledger.settle(ticket, late);
  expect(f.order(runId)).toEqual(closed);
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
});

test("release does not reopen a closed JIT order whose order_id was never recorded", async () => {
  const f = fixture();
  const { runId, jobId } = await f.queue();
  f.state.startError = new Error("socket closed");
  await expect(f.pump.tick()).rejects.toThrow("socket closed");
  expect(f.order(runId)).toMatchObject({ requested_at: expect.any(Number), order_id: null, finished_at: null });
  f.state.jobs.set(jobId, { status: "in_progress", conclusion: null });
  f.advance(181_000);
  await f.pump.tick();
  const closed = f.order(runId)!;
  expect(closed).toMatchObject({ state: "closed", order_id: null, requested_at: expect.any(Number) });
  expect(f.run(runId).status).toBe("error");
  f.ledger.release(runId);
  expect(f.order(runId)).toEqual(closed);
});

// 설치한 사람이 바뀌면 한 설치의 대기 run 이 두 계정에 나뉜다: a 는 첫 계정, b 는 두 번째 계정의 job 이다.
async function twoAccounts() {
  const f = fixture();
  const a = await f.queue();
  const second = f.store.upsertUser("second@local.test", 5002);
  await f.hook(installEvent("created", { sender: 5002 }), { event: "installation" });
  const b = await f.queue({ sha: "b".repeat(40) });
  const byJob = (jobId: number) => f.db.query<{ id: string; status: string; user_id: number; sha: string }, [number]>("SELECT id, status, user_id, sha FROM runs WHERE gh_job_id = ?").get(jobId)!;
  const settle = async (seconds: number) => {
    f.state.job = { ...f.state.job!, status: "done", end: f.now(), seconds, charged: seconds };
    await f.pump.tick();
  };
  const spent = () => [f.user, second].map((id) => f.store.credit(id).spent);
  return { ...f, a, b, second, byJob, settle, spent };
}

test("a runner that picks another account's job gives the result to the job's owner and the seconds to its own", async () => {
  const f = await twoAccounts();
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
  expect(f.byJob(f.b.jobId)).toMatchObject({ status: "running", user_id: f.second, sha: "b".repeat(40) });
  expect(f.byJob(f.a.jobId)).toMatchObject({ status: "queued", user_id: f.user, sha: "a".repeat(40) });
  await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(f.a.runId), conclusion: "failure" }));
  await f.settle(100);
  expect(f.store.list(f.second)).toMatchObject([{ id: f.byJob(f.b.jobId).id, status: "failed" }]);
  expect(f.spent()).toEqual([100, 0]);

  const next = f.byJob(f.a.jobId).id;
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: f.a.jobId, runner: runnerName(next) }));
  await f.hook(workflowJob("completed", { jobId: f.a.jobId, runner: runnerName(next), conclusion: "success" }));
  await f.settle(5);
  expect(f.store.list(f.user)).toMatchObject([{ id: next, status: "passed" }]);
  expect(f.spent()).toEqual([105, 0]);
});

test("a closed run's runner that picks another account's job is paid by its own account, also after that account is deleted", async () => {
  for (const deleted of ["never", "before the pickup", "after the pickup"]) {
    const f = await twoAccounts();
    await f.pump.tick();
    await f.hook(workflowJob("completed", { jobId: f.a.jobId, conclusion: "cancelled" }));
    if (deleted === "before the pickup") f.store.deleteUser(f.user);
    await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
    if (deleted === "after the pickup") f.store.deleteUser(f.user);
    await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(f.a.runId), conclusion: "success" }));
    await f.settle(40);
    expect({ deleted, run: f.byJob(f.b.jobId) }).toMatchObject({ run: { status: "passed", user_id: f.second } });
    const owner = f.store.upsertUser("owner@local.test", INSTALLER);
    expect({ deleted, spent: [owner, f.second].map((id) => f.store.credit(id).spent) }).toEqual({ deleted, spent: [40, 0] });
  }
});

test("a new account that reuses a deleted runner owner's row id does not pay for its order", async () => {
  const f = await twoAccounts();
  f.db.run("PRAGMA foreign_keys = OFF");
  f.db.query("UPDATE users SET id = 99 WHERE id = ?").run(f.user);
  f.db.query("UPDATE runs SET user_id = 99 WHERE user_id = ?").run(f.user);
  f.db.run("PRAGMA foreign_keys = ON");
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
  f.db.query("UPDATE sponsor_orders SET seconds = 10 WHERE run_id = ?").run(f.a.runId);
  f.store.deleteUser(99);
  expect(f.store.credit(f.store.upsertUser("owner@local.test", INSTALLER)).spent).toBe(10);
  f.store.deleteUser(f.store.upsertUser("owner@local.test", INSTALLER));
  f.db.run("INSERT INTO users(id, email, created_at, github_id) VALUES (99, 'new@local.test', 1, 5003)");
  await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(f.a.runId), conclusion: "success" }));
  await f.settle(40);
  expect([99, f.second].map((id) => f.store.credit(id).spent)).toEqual([0, 0]);
  expect(f.store.credit(f.store.upsertUser("owner@local.test", INSTALLER)).spent).toBe(40);
});

test("an order given back after a change of owner is paid by the account it is ordered for next", async () => {
  const f = await twoAccounts();
  f.state.jitGate = async () => {
    f.state.jitGate = null;
    await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
    await f.hook(workflowJob("completed", { jobId: f.a.jobId, conclusion: "cancelled" }));
  };
  await f.pump.tick();
  for (let i = 0; i < 3; i++) { f.advance(60_000); await f.pump.tick(); }
  const { id } = f.byJob(f.b.jobId);
  expect(f.state.starts.map((start) => start.ref)).toEqual([id]);
  await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(id) }));
  await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(id), conclusion: "success" }));
  await f.settle(20);
  expect(f.byJob(f.b.jobId)).toMatchObject({ status: "passed", user_id: f.second });
  expect(f.spent()).toEqual([0, 20]);
});

test("an order an earlier version gave back is paid by the account it is ordered for next", async () => {
  const f = await twoAccounts();
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
  f.db.query("UPDATE sponsor_orders SET requested_at = NULL WHERE run_id = ?").run(f.a.runId);
  f.db.query("UPDATE sponsor_orders SET requested_at = ? WHERE run_id = ?").run(f.now(), f.a.runId);
  await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(f.a.runId), conclusion: "success" }));
  await f.settle(30);
  expect(f.spent()).toEqual([0, 30]);
});

test("only a deletion that keeps the debt can remove an account that shares an order, and the seconds are owed once", async () => {
  for (const settled of [false, true]) for (const first of ["runner owner", "job owner"]) {
    const f = await twoAccounts();
    await f.pump.tick();
    await f.hook(workflowJob("in_progress", { jobId: f.b.jobId, runner: runnerName(f.a.runId) }));
    await f.hook(workflowJob("completed", { jobId: f.b.jobId, runner: runnerName(f.a.runId), conclusion: "success" }));
    if (settled) await f.settle(30);
    const order = first === "runner owner" ? [f.user, f.second] : [f.second, f.user];
    for (const id of order) {
      for (const kept of [f.user, f.second]) {
        if (f.db.query("SELECT 1 FROM users WHERE id = ?").get(kept)) {
          expect(() => f.db.query("DELETE FROM users WHERE id = ?").run(kept)).toThrow("shares a runner order");
        }
      }
      f.store.deleteUser(id);
    }
    if (!settled) await f.settle(30);
    const owner = f.store.upsertUser("owner@local.test", INSTALLER);
    const second = f.store.upsertUser("second@local.test", 5002);
    expect([owner, second].map((id) => f.store.credit(id).spent)).toEqual([30, 0]);
  }
});

test("an earlier version can delete an account whose own runs exchanged jobs", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId) }));
  f.db.query("DELETE FROM users WHERE id = ?").run(f.user);
  expect(f.db.query("SELECT payer FROM sponsor_orders WHERE run_id = ?").get(a.runId)).toEqual({ payer: null });
});

test("a job another account's runner picked before its owner signed in shows its result to that owner", async () => {
  for (const ticked of [true, false]) {
    const f = fixture();
    const a = await f.queue();
    await f.hook(installEvent("created", { sender: 5002 }), { event: "installation" });
    const b = await f.queue({ sha: "b".repeat(40) });
    await f.pump.tick();
    await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId) }));
    const second = f.store.upsertUser("second@local.test", 5002);
    if (ticked) {
      await f.pump.tick();
      expect(f.store.list(second)).toMatchObject([{ id: a.runId, status: "running" }]);
    }
    await f.hook(workflowJob("completed", { jobId: b.jobId, runner: runnerName(a.runId), conclusion: "success" }));
    expect(f.store.list(second)).toMatchObject([{ id: a.runId, status: "passed" }]);
    expect(f.store.list(f.user)).toMatchObject([{ id: b.runId, status: "queued" }]);
  }
});

test("a swap within one account keeps the result, the seconds and the slot with that account", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId) }));
  await f.hook(workflowJob("completed", { jobId: b.jobId, runner: runnerName(a.runId), conclusion: "success" }));
  f.state.job = { ...f.state.job!, status: "done", end: f.now(), seconds: 30, charged: 30 };
  await f.pump.tick();
  expect(f.run(a.runId)).toMatchObject({ status: "passed", gh_job_id: b.jobId, user_id: f.user });
  expect(f.run(b.runId)).toMatchObject({ status: "queued", gh_job_id: a.jobId, user_id: f.user });
  expect(f.store.credit(f.user).spent).toBe(30);
  expect(f.state.starts.map((start) => start.ref)).toEqual([a.runId, b.runId]);
});

test("a runner whose order moved once is still recognised when it runs a third job", async () => {
  for (const seenBy of ["webhook", "pump"]) {
    const f = fixture();
    const x = await f.queue();
    const y = await f.queue({ sha: "b".repeat(40) });
    const z = await f.queue({ sha: "c".repeat(40) });
    await f.pump.tick();
    await f.hook(workflowJob("completed", { jobId: x.jobId, conclusion: "cancelled" }));
    await f.hook(workflowJob("in_progress", { jobId: y.jobId, runner: runnerName(x.runId) }));
    await f.hook(workflowJob("completed", { jobId: y.jobId, conclusion: "cancelled" }));
    f.state.jobs.set(y.jobId, { status: "completed", conclusion: "cancelled" });
    f.state.jobs.set(z.jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(x.runId), runnerId: 31 });
    if (seenBy === "webhook") await f.hook(workflowJob("in_progress", { jobId: z.jobId, runner: runnerName(x.runId) }));
    else await f.pump.tick();
    expect({ seenBy, status: f.run(z.runId).status, order: f.order(z.runId)?.state }).toEqual({ seenBy, status: "running", order: "running" });
    await f.hook(workflowJob("completed", { jobId: z.jobId, runner: runnerName(x.runId), conclusion: "success" }));
    f.state.job = { ...f.state.job!, status: "done", end: f.now(), seconds: 9, charged: 9 };
    await f.pump.tick();
    expect(f.run(z.runId).status).toBe("passed");
    expect(f.order(z.runId)).toMatchObject({ state: "closed", seconds: 9 });
    expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  }
});

test("a run that changed while its runner was minted is ordered again instead of staying running without one", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  f.state.jitGate = async () => {
    f.state.jitGate = null;
    await f.hook(workflowJob("in_progress", { jobId: b.jobId, runner: runnerName(a.runId) }));
  };
  await f.pump.tick();
  expect(f.run(a.runId).status).toBe("running");
  f.advance(60_000);
  await f.pump.tick();
  f.advance(60_000);
  await f.pump.tick();
  const open = f.db.query("SELECT r.id FROM runs r JOIN sponsor_orders o ON o.run_id = r.id WHERE o.requested_at IS NOT NULL AND o.finished_at IS NULL").all();
  expect(open).toHaveLength(1);
  expect(f.state.starts).toHaveLength(1);
  expect(f.ledger.orphans()).toEqual([]);
  expect([f.run(a.runId), f.run(b.runId)].map((run) => run.status)).toEqual(["queued", "queued"]);
});

function seedClosedJitOrder(f: Fixture, i: number, over: { orderId?: string; finishedAt?: number } = {}) {
  const orderId = over.orderId ?? `rj_${String(i).padStart(16, "0")}`;
  const runId = `seed-jit-${i}`;
  const at = over.finishedAt ?? f.now() - 100_000 + i;
  f.db.run("INSERT OR IGNORE INTO repos(id, full_name, installation_id, default_branch, enabled, updated_at) VALUES (22, 'Example/kit', 77, 'main', 0, ?)", [at]);
  f.db.query(`INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, finished_at, source, gh_install)
    VALUES (?, 22, 'Example/kit', ?, ?, 'error', ?, ?, 'jit', 77)`).run(runId, "a".repeat(40), f.user, at - 1_000, at);
  f.db.query(`INSERT INTO sponsor_orders(run_id, order_id, ref_run, state, requested_at, finished_at, charged_uusd, reserved)
    VALUES (?, ?, ?, 'closed', ?, ?, NULL, 100)`).run(runId, orderId, runId, at - 1_000, at);
  return { runId, orderId };
}

test("JIT fill reads at most two closed orders per tick, oldest due first", async () => {
  const f = fixture();
  const seeded = Array.from({ length: 100 }, (_, i) => seedClosedJitOrder(f, i));
  const calls: string[] = [];
  const buyer = {
    ...f.partners.buyer,
    runnerJob: async (id: string) => {
      calls.push(id);
      return f.rj({ id, ref: null, status: "done", start: f.now() - 10_000, end: f.now(), seconds: 10, charged: 10 });
    },
    runnerJobs: async () => [],
  };
  const pump = new JitPump(f.ledger, { ...f.partners, buyer }, f.now);
  await pump.tick();
  expect(calls).toEqual(seeded.slice(0, 2).map(s => s.orderId));
  expect(seeded.filter(s => f.order(s.runId)?.charged_uusd !== null)).toHaveLength(2);
  expect(f.order(seeded[0]!.runId)?.charged_uusd).toBe(10);
  expect(f.order(seeded[2]!.runId)?.charged_uusd).toBeNull();
  await pump.tick();
  expect(calls).toHaveLength(4);
  expect(f.order(seeded[2]!.runId)?.charged_uusd).toBe(10);
  expect(f.order(seeded[3]!.runId)?.charged_uusd).toBe(10);
});

test("a slow JIT fill read does not delay syncing an open JIT order in the same tick", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  f.advance(40_000);
  f.state.job = f.rj({ seconds: 40 });
  const old = seedClosedJitOrder(f, 999, { orderId: `rj_${"Z".repeat(16)}`, finishedAt: f.now() - 100_000 });
  let reached!: () => void;
  const atRunnerJob = new Promise<void>(resolve => { reached = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const buyer = {
    ...f.partners.buyer,
    runnerJob: async (id: string) => {
      if (id === old.orderId) { reached(); await gate; }
      return f.partners.buyer.runnerJob(id);
    },
  };
  const pump = new JitPump(f.ledger, { ...f.partners, buyer }, f.now);
  const tick = pump.tick();
  await atRunnerJob;
  expect(f.order(runId)).toMatchObject({ seconds: 40 });
  release();
  await tick;
  expect(f.order(old.runId)?.charged_uusd).toBeNull();
});

test("a closed JIT order with an empty charge is filled once its runner job is final, without changing the run or the customer's balance", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  f.advance(40_000);
  f.state.job = f.rj({ seconds: 40 });
  await f.pump.tick();
  const orderId = f.order(runId)!.order_id!;
  const started = f.now() - 40_000;
  f.state.job = null;
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", charged_uusd: null, seconds: 40 });
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  const runSql = "SELECT status, log, started_at, finished_at, attempts FROM runs WHERE id = ?";
  const orderSql = `SELECT state, order_id, requested_at, reserved, seconds, finished_at, ended_at, tests_ran, disk_billed, bigger, close_reason, neutral_reason
    FROM sponsor_orders WHERE run_id = ?`;
  const runBefore = f.db.query(runSql).get(runId);
  const orderBefore = f.db.query(orderSql).get(runId);
  const creditBefore = f.store.credit(f.user);
  f.state.job = f.rj({ id: orderId, ref: runId, status: "running", start: started, end: null, seconds: 40, charged: 5_000 });
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  expect(f.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("reservation kept")]);
  f.state.job = f.rj({ id: orderId, ref: runId, status: "done", start: started, end: started + 40_000, seconds: 40, charged: 1_500 });
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ charged_uusd: 1_500 });
  expect(dailySpend(f.db, f.now())).toBe(1_500);
  expect(f.db.query(runSql).get(runId)).toEqual(runBefore);
  expect(f.db.query(orderSql).get(runId)).toEqual(orderBefore);
  expect(f.store.credit(f.user)).toEqual(creditBefore);
  expect(f.logs.filter(l => l.includes("charge fill"))).toHaveLength(2);
  expect(f.logs.at(-1)).toContain("filled 1500 uusd");
  f.state.job = f.rj({ id: orderId, ref: runId, status: "done", start: started, end: started + 40_000, seconds: 40, charged: 9_999 });
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBe(1_500);
  expect(f.logs.filter(l => l.includes("charge fill"))).toHaveLength(2);
});

test("two JIT servers fill one closed order once, keeping the first confirmed charge", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  f.advance(40_000);
  f.state.job = f.rj({ seconds: 40 });
  await f.pump.tick();
  const orderId = f.order(runId)!.order_id!;
  const started = f.now() - 40_000;
  f.state.job = null;
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", charged_uusd: null });
  f.advance(CHARGE_RETRY_MS);
  f.state.job = f.rj({ id: orderId, ref: runId, status: "done", start: started, end: started + 40_000, seconds: 40, charged: 1_500 });
  let reached!: () => void;
  const atRunnerJob = new Promise<void>(resolve => { reached = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const secondLogs: string[] = [];
  const secondBuyer = {
    ...f.partners.buyer,
    runnerJob: async (id: string) => {
      reached();
      await gate;
      return f.rj({ id, ref: runId, status: "done", start: started, end: started + 40_000, seconds: 40, charged: 9_999 });
    },
  };
  const second = new JitPump(new JitLedger(f.db, f.store, f.ledger.jit, f.now), { ...f.partners, buyer: secondBuyer, log: (message: string) => secondLogs.push(message) }, f.now);
  const secondTick = second.tick();
  await atRunnerJob;
  await f.pump.tick();
  release();
  await secondTick;
  expect(f.order(runId)?.charged_uusd).toBe(1_500);
  expect(dailySpend(f.db, f.now())).toBe(1_500);
  expect(f.logs.filter(l => l.includes("filled"))).toHaveLength(1);
  expect(secondLogs.filter(l => l.includes("filled"))).toEqual([]);
});

test("a JIT order whose runner job cannot be read keeps its reservation, logs once and stops after the horizon", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  await f.running(jobId, runId);
  f.advance(40_000);
  f.state.job = f.rj({ seconds: 40 });
  await f.pump.tick();
  f.state.job = null;
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", charged_uusd: null });
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(RESERVED);
  expect(f.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("reservation kept")]);
  const closedAt = f.now();
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
  f.advance(CHARGE_HORIZON_MS);
  await f.pump.tick();
  expect(f.order(runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, closedAt)).toBe(RESERVED);
  expect(f.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
});

test("a done JIT job on a lender or unknown listing keeps the reservation, logs once and is not filled by a later figure", async () => {
  const f = fixture();
  const old = seedClosedJitOrder(f, 900, { orderId: `rj_${"L".repeat(16)}`, finishedAt: f.now() });
  const started = f.now() - 10_000;
  f.state.job = f.rj({ id: old.orderId, ref: old.runId, status: "done", providerListing: false, start: started, end: started + 3_000, seconds: 10, charged: 1_000 });
  await f.pump.tick();
  expect(f.order(old.runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(100);
  expect(f.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("lender listing or unknown")]);
  f.state.job = f.rj({ id: old.orderId, ref: old.runId, status: "done", providerListing: false, start: started, end: started + 3_000, seconds: 300, charged: 30_000 });
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(old.runId)?.charged_uusd).toBeNull();
  expect(f.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
});

test("a JIT job on a lender or unknown listing without an end stops retrying with the same single log line", async () => {
  const f = fixture();
  const old = seedClosedJitOrder(f, 905, { orderId: `rj_${"U".repeat(16)}`, finishedAt: f.now() });
  const started = f.now() - 10_000;
  f.state.job = f.rj({ id: old.orderId, ref: old.runId, status: "done", providerListing: false, start: started, end: null, seconds: 10, charged: 1_000 });
  await f.pump.tick();
  expect(f.order(old.runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(100);
  expect(f.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("lender listing or unknown")]);
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(old.runId)?.charged_uusd).toBeNull();
  expect(f.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
});

test("a done JIT job on a provider listing is filled from sponsor's amount", async () => {
  const f = fixture();
  const old = seedClosedJitOrder(f, 901, { orderId: `rj_${"P".repeat(16)}`, finishedAt: f.now() });
  const started = f.now() - 10_000;
  f.state.job = f.rj({ id: old.orderId, ref: old.runId, status: "done", providerListing: true, start: started, end: started + 10_000, seconds: 10, charged: 1_500 });
  await f.pump.tick();
  expect(f.order(old.runId)?.charged_uusd).toBe(1_500);
  expect(dailySpend(f.db, f.now())).toBe(1_500);
  expect(f.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("filled 1500 uusd")]);
});

test("JIT fill retries when provider listings cannot be read, then fills on a provider listing", async () => {
  const f = fixture();
  const old = seedClosedJitOrder(f, 902, { orderId: `rj_${"F".repeat(16)}`, finishedAt: f.now() });
  const started = f.now() - 10_000;
  f.state.marketError = new Error("sponsor unavailable");
  f.state.job = f.rj({ id: old.orderId, ref: old.runId, status: "done", providerListing: false, start: started, end: started + 10_000, seconds: 10, charged: 1_000 });
  await f.pump.tick();
  expect(f.order(old.runId)?.charged_uusd).toBeNull();
  expect(dailySpend(f.db, f.now())).toBe(100);
  expect(f.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("provider listings could not be read")]);
  f.state.marketError = null;
  f.state.job = f.rj({ id: old.orderId, ref: old.runId, status: "done", providerListing: true, start: started, end: started + 10_000, seconds: 10, charged: 1_000 });
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(old.runId)?.charged_uusd).toBe(1_000);
  expect(f.logs.filter(l => l.includes("filled"))).toHaveLength(1);
});

test("JIT 0 proofs stay final: never started and noCharge on a started job", async () => {
  for (const [name, over] of [
    ["never started", { start: null, end: null, providerListing: false, noCharge: false, charged: 0 }],
    ["noCharge", { start: 1_000, end: 10_000, providerListing: false, noCharge: true, charged: 0 }],
  ] as const) {
    const f = fixture();
    const old = seedClosedJitOrder(f, 903, { orderId: `rj_${"Z".repeat(16)}`, finishedAt: f.now() });
    f.state.job = f.rj({ id: old.orderId, ref: old.runId, status: "done", ...over });
    await f.pump.tick();
    expect({ name, charged: f.order(old.runId)?.charged_uusd }).toEqual({ name, charged: 0 });
    expect(f.logs.filter(l => l.includes("charge fill"))).toHaveLength(1);
  }
});

test("a provider listing JIT job with no end yet is not final and retries", async () => {
  const f = fixture();
  const old = seedClosedJitOrder(f, 904, { orderId: `rj_${"E".repeat(16)}`, finishedAt: f.now() });
  const started = f.now() - 10_000;
  f.state.job = f.rj({ id: old.orderId, ref: old.runId, status: "done", providerListing: true, start: started, end: null, seconds: 10, charged: 1_000 });
  await f.pump.tick();
  expect(f.order(old.runId)?.charged_uusd).toBeNull();
  expect(f.logs.filter(l => l.includes("charge fill"))).toEqual([expect.stringContaining("not final")]);
  f.state.job = f.rj({ id: old.orderId, ref: old.runId, status: "done", providerListing: true, start: started, end: started + 10_000, seconds: 10, charged: 1_000 });
  f.advance(CHARGE_RETRY_MS);
  await f.pump.tick();
  expect(f.order(old.runId)?.charged_uusd).toBe(1_000);
});

test("JIT fill runs after a new run is started in the same tick", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  const old = seedClosedJitOrder(f, 999, { orderId: `rj_${"Z".repeat(16)}`, finishedAt: f.now() });
  let reached!: () => void;
  const atRunnerJob = new Promise<void>(resolve => { reached = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const buyer = {
    ...f.partners.buyer,
    runnerJob: async (id: string) => {
      if (id === old.orderId) { reached(); await gate; }
      return f.partners.buyer.runnerJob(id);
    },
  };
  const pump = new JitPump(f.ledger, { ...f.partners, buyer }, f.now);
  const tick = pump.tick();
  await atRunnerJob;
  expect(f.state.starts).toHaveLength(1);
  expect(f.order(runId)?.requested_at).not.toBeNull();
  release();
  await tick;
});

test("a JIT restart keeps the stored finish-time horizon: 23 hours is retried, 25 hours is left alone", async () => {
  const f = fixture();
  const calls: string[] = [];
  const buyer = {
    ...f.partners.buyer,
    runnerJob: async (id: string) => { calls.push(id); throw new SponsorError(500); },
    runnerJobs: async () => [],
  };
  const recent = seedClosedJitOrder(f, 800, { orderId: `rj_${"R".repeat(16)}`, finishedAt: f.now() - 23 * 3_600_000 });
  const old = seedClosedJitOrder(f, 801, { orderId: `rj_${"O".repeat(16)}`, finishedAt: f.now() - 25 * 3_600_000 });
  const first = new JitPump(f.ledger, { ...f.partners, buyer }, f.now);
  await first.tick();
  expect(calls).toEqual([recent.orderId]);
  f.advance(CHARGE_RETRY_MS);
  const restarted = new JitPump(f.ledger, { ...f.partners, buyer }, f.now);
  await restarted.tick();
  expect(calls).toEqual([recent.orderId, recent.orderId]);
  expect(f.order(old.runId)?.charged_uusd).toBeNull();
});

test("CRIT-01: stuck starting order escapes machineStarting deadlock after 5 consecutive stop failures", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null, end: null, seconds: 0, charged: 0 });
  await f.pump.tick();
  f.state.stopError = new Error("stop rejected");
  f.advance(UNSTARTED_JIT_MS + 1_000);
  for (let i = 0; i < 4; i++) {
    await f.pump.tick();
    expect(f.order(runId)!.finished_at).toBeNull();
    f.advance(60_000);
  }
  await f.pump.tick();
  expect(f.run(runId).status).toBe("error");
  expect(f.order(runId)).toMatchObject({ state: "closed", finished_at: f.now(), charged_uusd: null });
  // Its reservation stays, and the same tick starts another machine for the job: nothing waits behind the stuck order any more.
  expect(f.state.starts.map((s) => s.ref)).toEqual([runId, runOfJob(f, jobId)]);
  expect(dailySpend(f.db, f.now())).toBe(2 * RESERVED);
  expect(f.logs.some((l) => l.includes("failed 5 times"))).toBe(true);
});

test("CRIT-02: deregister 422 on an already-error foreign run still stops the VM immediately", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  await f.pump.tick();
  // Runner picks a non-OpenCI job -> run closes as error.
  expect((await f.hook(workflowJob("in_progress", { jobId: 4242, labels: ["self-hosted", "linux"], runner: runnerName(runId) }))).body).toEqual({ ignored: "foreign" });
  expect(f.run(runId).status).toBe("error");
  // GitHub refuses DELETE runner with 422 because the runner is executing the foreign job.
  f.state.deleteError = new GitHubError("Runner is busy", 422);
  await f.pump.tick();
  expect(f.calls.filter((c) => c.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
});

test("CRIT-04: same-org same-user cross-repo swap/transfer preserves repo identity, and repo rename matches by repo_id", async () => {
  const f = fixture();
  const a = await f.queue({ repoId: 22, name: "Example/kit", sha: "a".repeat(40) });
  const b = await f.queue({ repoId: 23, name: "Example/other", sha: "b".repeat(40) });
  await f.pump.tick();
  // Same user, same install, different repo: swap is allowed and keeps each run's repo_id/repo.
  const swapRes = await f.hook(workflowJob("in_progress", { jobId: b.jobId, repoId: 23, name: "Example/other", runner: runnerName(a.runId), sha: "b".repeat(40) }));
  expect(swapRes.body).toEqual({ running: true });
  expect(f.run(a.runId)).toMatchObject({ status: "running", repo: "Example/other", gh_job_id: b.jobId });
  expect(f.db.query<{ repo_id: number }, [string]>("SELECT repo_id FROM runs WHERE id = ?").get(a.runId)?.repo_id).toBe(23);
  expect(f.run(b.runId)).toMatchObject({ status: "queued", repo: "Example/kit", gh_job_id: a.jobId });
  expect(f.db.query<{ repo_id: number }, [string]>("SELECT repo_id FROM runs WHERE id = ?").get(b.runId)?.repo_id).toBe(22);

  // Repo rename: repo_id matches even though stored repo name changed.
  const f2 = fixture();
  const x = await f2.queue({ repoId: 22, name: "Example/old-name", sha: "c".repeat(40) });
  const y = await f2.queue({ repoId: 22, name: "Example/new-name", sha: "d".repeat(40) });
  f2.db.query("UPDATE runs SET repo = 'Example/old-name' WHERE id = ?").run(x.runId);
  f2.db.query("UPDATE runs SET repo = 'Example/new-name' WHERE id = ?").run(y.runId);
  await f2.pump.tick();
  const renameRes = await f2.hook(workflowJob("in_progress", { jobId: y.jobId, repoId: 22, name: "Example/new-name", runner: runnerName(x.runId), sha: "d".repeat(40) }));
  expect(renameRes.body).toEqual({ running: true });
});

test("CRIT-05 (BLK-01): real Sponsor client resolves provider listing on conclude so charged_uusd finalizes and a second job starts in the same tick", async () => {
  const f = fixture();
  f.policy.daily = RESERVED + 1000;
  let marketCalls = 0;
  const jobs = new Map<string, Record<string, unknown>>();
  let seq = 1;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/ci") {
        marketCalls += 1;
        return Response.json({
          repos: [], jobs: [],
          runners: [{ slug: "provider-a-1", provider: "provider-a", rate_uusd_per_sec: 2 }],
        });
      }
      if (url.pathname === "/api/market") {
        return Response.json({
          runners: [{ slug: "provider-a-1", status: "online", tier: "locked", rate_uusd_per_sec: 2, vcpu: 4, memory_gib: 8, takes_job: true, free: 1 }],
        });
      }
      if (url.pathname === "/api/v1/runner-jobs" && req.method === "POST") {
        const body = (await req.json()) as { ref: string };
        const id = `rj_${String(seq++).padStart(16, "0")}`;
        const job = { id, ref: body.ref, status: "running", listing: "provider-a-1", tier: "locked", startedAt: f.now(), endedAt: null, seconds: 0, chargedUusd: 0, usdPerHour: 0.0072 };
        jobs.set(id, job);
        return Response.json({ job }, { status: 201 });
      }
      if (url.pathname === "/api/v1/runner-jobs" && req.method === "GET") {
        return Response.json({ jobs: [...jobs.values()] });
      }
      const match = /^\/api\/v1\/runner-jobs\/(rj_[A-Za-z0-9_-]{16})(\/stop)?$/.exec(url.pathname);
      if (match) {
        const job = jobs.get(match[1]!);
        if (!job) return Response.json({}, { status: 404 });
        if (match[2] === "/stop") job.status = "stopped";
        return Response.json({ job });
      }
      return Response.json({}, { status: 404 });
    },
  });
  try {
    const realBuyer = new Sponsor(`sp_${"A".repeat(43)}`, f.policy, `http://127.0.0.1:${server.port}`);
    const pump = new JitPump(f.ledger, { ...f.partners, buyer: realBuyer }, f.now);
    const first = await f.queue();
    await pump.tick();
    const firstOrderId = f.order(first.runId)!.order_id!;
    expect(firstOrderId).toBe("rj_0000000000000001");
    await f.running(first.jobId, first.runId);
    f.advance(30_000);
    await f.finished(first.jobId, first.runId, "success");
    const firstJob = jobs.get(firstOrderId)!;
    firstJob.status = "done";
    firstJob.endedAt = f.now();
    firstJob.seconds = 30;
    firstJob.chargedUusd = 60;
    const second = await f.queue({ jobId: 951, sha: "b".repeat(40) });
    marketCalls = 0;
    await pump.tick();
    expect(f.order(first.runId)).toMatchObject({ state: "closed", seconds: 30, charged_uusd: 60 });
    expect(dailySpend(f.db, f.now())).toBe(60 + RESERVED);
    expect(f.order(second.runId)).toMatchObject({ state: "running", order_id: "rj_0000000000000002" });
    expect(marketCalls).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("CRIT-06 (BLK-02): busy runner executing a legitimate sibling job after UNPICKED_RUNNING_MS is adopted and not stopped", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.state.deleteError = new GitHubError("runner is busy", 422);
  f.state.jobs.set(a.jobId, { status: "queued", conclusion: null });
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(a.runId), runnerId: 31 });
  f.state.job = f.rj({ status: "running", start: f.now(), seconds: 300, charged: 600 });
  f.advance(UNPICKED_RUNNING_MS);
  await f.pump.tick();
  expect(f.calls.filter((c) => c.startsWith("stop:"))).toEqual([]);
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId, sha: "b".repeat(40) });
  expect(f.run(b.runId)).toMatchObject({ status: "queued", gh_job_id: a.jobId, sha: "a".repeat(40) });
});

test("MED-03: resting label with no waiting job or only a newer job does not block a smaller waiting job", async () => {
  const f = fixture();
  f.state.machines = 1;
  // Seed a resting 4vcpu label with no queued 4vcpu job left.
  const first = await f.queue({ labels: ["openci-4vcpu"] });
  f.state.refuse = new Set([first.runId]);
  await f.pump.tick();
  f.state.refuse.clear();
  f.ledger.jit.close(first.runId, "cancelled", "cancelled");
  // Now only a 2vcpu job is queued; the empty resting 4vcpu label must not block it from taking the 4vcpu machine.
  const small = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  expect(f.state.starts.map((s) => s.ref)).toEqual([first.runId, small.runId]);

  // Also test when a 4vcpu job is NEWER than the 2vcpu job.
  const f2 = fixture();
  f2.state.machines = 1;
  const refused = await f2.queue({ labels: ["openci-4vcpu"] });
  f2.state.refuse = new Set([refused.runId]);
  await f2.pump.tick();
  f2.state.refuse.clear();
  f2.ledger.jit.close(refused.runId, "cancelled", "cancelled");
  const olderSmall = await f2.queue({ sha: "c".repeat(40) });
  f2.advance(10);
  await f2.queue({ labels: ["openci-4vcpu"], sha: "d".repeat(40) });
  await f2.pump.tick();
  expect(f2.state.starts.map((s) => s.ref)).toEqual([refused.runId, olderSmall.runId]);
});

// Which closed label jobs the customer pays for, and that the answer is in the database from the moment the run closes.
test("a job that used up its time limit is charged up to the limit, and a restart does not change that", async () => {
  const f = fixture();
  const { runId, jobId } = await started(f);
  f.state.jobs.set(jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(runId) });
  const startedAt = f.state.job!.start;
  f.advance(JIT_TIMEOUT_SEC * 1000 + 61_000);
  f.state.job = f.rj({ start: startedAt, seconds: JIT_TIMEOUT_SEC + 61 });
  await new JitPump(f.ledger, f.partners, f.now).tick();
  f.advance(60_000);
  // The process that sent the first stop is gone, so the next one counts from the start.
  const pump = new JitPump(f.ledger, f.partners, f.now);
  await pump.tick();
  f.advance(60_000);
  await pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "error", log: "The OpenCI runner exceeded the job timeout." });
  expect(closedFor(f, runId)).toEqual({ close_reason: "overrun", tests_ran: 1 });
  expect(f.store.credit(f.user).spent).toBe(JIT_TIMEOUT_SEC);
});

test.each([
  ["failed", "failure", "failed", 0],
  ["passed", "success", "failed", 40],
  ["failed", "failure", "done", 40],
] as const)("a job GitHub ended as %s (%s) on a machine that ended as %s costs %i seconds", async (status, conclusion, machine, spent) => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.advance(40_000);
  await f.finished(jobId, runId, conclusion);
  f.state.job = f.rj({ status: machine, start: f.now() - 40_000, end: f.now(), seconds: 40, charged: 80 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe(status);
  expect(f.order(runId)).toMatchObject({ state: "closed", charged_uusd: 80 });
  expect(f.store.credit(f.user).spent).toBe(spent);
});

test("a run closed for our own reason stays free when a restarted server settles it", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  await f.pump.tick();
  const startedAt = f.now();
  f.advance(UNPICKED_RUNNING_MS);
  f.state.job = f.rj({ start: startedAt, seconds: 300, charged: 600 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("error");
  expect(closedFor(f, runId)).toEqual({ close_reason: null, tests_ran: 0 });
  f.state.job = f.rj({ status: "stopped", start: startedAt, end: f.now(), seconds: 300, charged: 600 });
  await new JitPump(f.ledger, f.partners, f.now).tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 300, charged_uusd: 600 });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a run closed for the customer's reason stays charged when a restarted server settles it", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  await f.pump.tick();
  await f.hook(workflowJob("in_progress", { jobId: 4242, labels: ["self-hosted"], runner: runnerName(runId) }));
  expect(closedFor(f, runId)).toEqual({ close_reason: "hijacked", tests_ran: 1 });
  f.state.job = f.rj({ status: "stopped", end: f.now(), seconds: 7, charged: 14 });
  await new JitPump(f.ledger, f.partners, f.now).tick();
  expect(f.store.credit(f.user).spent).toBe(7);
});

test("a machine that never starts is replaced up to three machines for the job, and none is charged", async () => {
  const f = fixture();
  const { jobId } = await f.queue();
  const refs: string[] = [];
  for (let machine = 1; machine <= 3; machine++) {
    f.state.startJob = f.rj({ id: `rj_${String(machine).repeat(16)}`, status: "starting", runner: null, start: null });
    await f.pump.tick();
    refs.push(f.state.starts.at(-1)!.ref);
    expect(f.state.starts).toHaveLength(machine);
    f.advance(UNSTARTED_JIT_MS + 1_000);
    await f.pump.tick();
    expect(f.calls.filter((call) => call.startsWith("stop:")).at(-1)).toBe(`stop:rj_${String(machine).repeat(16)}`);
    expect(f.order(refs.at(-1)!)).toMatchObject({ state: "closed", seconds: 0 });
    f.advance(31_000);
  }
  expect(new Set(refs).size).toBe(3);
  expect(f.run(refs[0]!)).toMatchObject({ status: "error", log: MACHINE_LATE_NOTE, gh_job_id: null });
  expect(f.run(refs[2]!)).toMatchObject({ status: "error", log: "The OpenCI runner did not start in time.", gh_job_id: jobId });
  await f.pump.tick();
  expect(f.state.starts).toHaveLength(3);
  expect(f.store.credit(f.user).spent).toBe(0);
});

test("a machine stopped for being late just before a restart is still replaced", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null });
  await f.pump.tick();
  f.state.job = f.rj({ status: "stopped", runner: null, start: null, end: f.now() });
  await new JitPump(f.ledger, f.partners, f.now).tick();
  expect(f.run(runId)).toMatchObject({ status: "error", gh_job_id: null });
  expect(f.run(runOfJob(f, jobId)).status).toBe("queued");
});

test("an unstarted machine does not hold up every other job while GitHub cannot say whether to replace it", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null });
  await f.pump.tick();
  f.state.deleteError = new GitHubError("GitHub responded 500", 500);
  f.advance(UNSTARTED_JIT_MS + 1_000);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("queued");
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  f.advance(5 * 60_000);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("error");
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0 });
});

test("a job GitHub reports running is not stopped while its machine has no start time yet", async () => {
  const f = fixture();
  f.state.startJob = f.rj({ status: "starting", runner: null, start: null });
  const { jobId, runId } = await started(f);
  f.state.jobs.set(jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(runId) });
  f.advance(UNSTARTED_JIT_MS + 1_000);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("running");
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
});

test("a job that starts while the five-minute check runs is kept", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  f.advance(UNPICKED_RUNNING_MS - 1_000);
  await f.pump.tick();
  f.state.jobs.set(jobId, { status: "queued", conclusion: null });
  f.advance(1_000);
  // The runner takes the job after the check began: GitHub no longer deletes the runner, and only then names it on the job.
  f.state.deleteError = new GitHubError("runner is busy", 422);
  f.state.jobGate = async () => { f.state.jobs.set(jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(runId), runnerId: 31 }); };
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "running", gh_job_id: jobId });
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  expect(f.state.starts).toHaveLength(1);
});

test("a machine busy with a job that is not ours is closed and charged only after GitHub says so twice in a row", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  const startedAt = f.now();
  const busy = new GitHubError("runner is busy", 422);
  f.state.jobs.set(jobId, { status: "queued", conclusion: null });
  f.state.job = f.rj({ start: startedAt, seconds: 300, charged: 600 });
  f.advance(UNPICKED_RUNNING_MS);
  // Busy, then no answer, then busy: the unanswered check breaks the sequence and nothing is closed or charged.
  for (const answer of [busy, new GitHubError("GitHub responded 502", 502), busy]) {
    f.state.deleteError = answer;
    await f.pump.tick();
    expect(f.run(runId)).toMatchObject({ status: "queued", gh_job_id: jobId });
    expect(closedFor(f, runId)).toEqual({ close_reason: null, tests_ran: 0 });
    f.advance(60_000);
  }
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("error");
  expect(closedFor(f, runId)).toEqual({ close_reason: "hijacked", tests_ran: 1 });
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
  expect(f.state.starts).toHaveLength(1);
  f.state.job = f.rj({ status: "stopped", start: startedAt, end: f.now(), seconds: 310, charged: 620 });
  await new JitPump(f.ledger, f.partners, f.now).tick();
  expect(f.store.credit(f.user).spent).toBe(310);
});

test("a job we closed that still runs on its own machine is opened again and finishes", async () => {
  const f = fixture();
  const { jobId, runId } = await started(f);
  f.ledger.jit.close(runId, "error", "closed by OpenCI");
  f.state.deleteError = new GitHubError("runner is busy", 422);
  f.state.jobs.set(jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(runId), runnerId: 31 });
  // GitHub refuses to delete the busy runner but cannot say which job it runs: nothing is stopped, and the next check asks again.
  f.state.jobError = new GitHubError("GitHub responded 502", 502);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("error");
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  f.state.jobError = null;
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(runId)).toMatchObject({ status: "running", gh_job_id: jobId });
  await f.finished(jobId, runId, "success");
  expect(f.run(runId).status).toBe("passed");
});

test("a job we closed that another of our machines picked up is opened again, not taken for a hijack", async () => {
  const f = fixture();
  const a = await f.queue();
  const b = await f.queue({ sha: "b".repeat(40) });
  await f.pump.tick();
  f.ledger.jit.close(b.runId, "error", "closed by OpenCI");
  f.state.deleteError = new GitHubError("runner is busy", 422);
  f.state.jobs.set(a.jobId, { status: "queued", conclusion: null });
  f.state.jobs.set(b.jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(a.runId), runnerId: 31 });
  f.state.job = f.rj({ start: f.now(), seconds: 300, charged: 600 });
  f.advance(UNPICKED_RUNNING_MS);
  await f.pump.tick();
  expect(f.calls.filter((call) => call.startsWith("stop:"))).toEqual([]);
  expect(f.run(a.runId)).toMatchObject({ status: "running", gh_job_id: b.jobId });
  expect(f.run(runOfJob(f, a.jobId)).status).toBe("queued");
  expect(closedFor(f, a.runId)).toEqual({ close_reason: null, tests_ran: 0 });
});

test("a job with our label that OpenCI was not told about is not stopped and its machine is not a hijack (public, or private with consent); a non-OpenCI label or a private job without consent is stopped and charged", async () => {
  for (const [priv, labels, consented, foreign] of [[false, ["openci-2vcpu"], false, false], [true, ["openci-2vcpu"], true, false], [true, ["openci-2vcpu"], false, true], [true, ["self-hosted"], true, true]] as const) {
    const f = fixture();
    if (consented) f.allow(22);
    const { jobId, runId } = await f.queue();
    await f.pump.tick();
    await f.hook(workflowJob("in_progress", { jobId: 4242, priv, labels: [...labels], runner: runnerName(runId) }));
    f.state.deleteError = new GitHubError("runner is busy", 422);
    await f.pump.tick();
    expect(f.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(foreign ? 1 : 0);
    expect(closedFor(f, runId).tests_ran).toBe(foreign ? 1 : 0);
    expect(runOfJob(f, jobId) === runId).toBe(foreign);
  }
});

test("an order moved to the job its machine really runs is settled by that job, not by why the old run closed", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  f.advance(UNPICKED_RUNNING_MS);
  await f.pump.tick();
  const again = runOfJob(f, jobId);
  f.db.query("UPDATE sponsor_orders SET close_reason = 'hijacked', tests_ran = 1 WHERE run_id = ?").run(runId);
  // GitHub named the runner late: the first machine has had the job all along.
  await f.hook(workflowJob("in_progress", { jobId, runner: runnerName(runId) }));
  expect(f.run(again).status).toBe("running");
  expect(closedFor(f, again)).toEqual({ close_reason: null, tests_ran: 0 });
  expect(f.order(runId)).toBeNull();
});

test("PR-C1: deregister succeeds on 422 when github.job throws RepoUnavailableError after org repo privatization", async () => {
  const f = fixture();
  const { runId } = await f.queue();
  await f.pump.tick();
  await f.running(900, runId);
  f.ledger.jit.close(runId, "cancelled", "The repository is no longer public.");
  f.state.deleteError = new GitHubError("Unprocessable Entity", 422);
  f.state.jobError = new RepoUnavailableError("repository is not public");
  f.state.job = f.rj({ status: "running", start: f.now(), seconds: 60, charged: 120 });
  await f.pump.tick();
  expect(f.calls.filter((c) => c.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
});

test("PR-M1: lost in_progress webhook on our runner adopts to running and throttles unpicked GitHub job polls", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  const startedAt = f.now();
  f.state.job = f.rj({ status: "running", start: startedAt, seconds: 300, charged: 600 });
  f.state.jobs.set(jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(runId), runnerId: 31 });
  f.advance(60_000);
  await f.pump.tick();
  expect(f.run(runId)).toMatchObject({ status: "running", gh_job_id: jobId });

  // Also test throttling inside UNPICKED_RUNNING_MS when sibling check returns unknown.
  const f2 = fixture();
  const a = await f2.queue();
  const b = await f2.queue({ sha: "b".repeat(40) });
  await f2.pump.tick();
  const startedAt2 = f2.now();
  f2.state.job = f2.rj({ status: "running", start: startedAt2, seconds: 300, charged: 600 });
  f2.state.deleteError = new GitHubError("runner is busy", 422);
  f2.state.jobs.set(a.jobId, { status: "queued", conclusion: null });
  let jobPolls = 0;
  const pump2 = new JitPump(f2.ledger, {
    ...f2.partners,
    github: {
      ...f2.partners.github,
      job: async (target, id) => {
        if (id === a.jobId) jobPolls += 1;
        if (id === b.jobId) throw new GitHubError("transient", 502);
        return f2.partners.github.job(target, id);
      },
    },
  }, f2.now);
  f2.advance(UNPICKED_RUNNING_MS);
  await pump2.tick();
  const pollsAfterFirst = jobPolls;
  f2.advance(5_000);
  await pump2.tick();
  expect(jobPolls).toBe(pollsAfterFirst);
});

test("PR-M1: lost in_progress webhook where a non-OpenCI runner picked up the job cancels the run and stops our idle VM", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  f.state.job = f.rj({ status: "running", start: f.now(), seconds: 60, charged: 120 });
  f.state.jobs.set(jobId, { status: "in_progress", conclusion: null, runnerName: "some-other-runner", runnerId: 999 });
  f.advance(60_000);
  await f.pump.tick();
  expect(f.run(runId).status).toBe("cancelled");
  await f.pump.tick();
  expect(f.calls.filter((c) => c.startsWith("stop:"))).toEqual(["stop:rj_AAAAAAAAAAAAAAAA"]);
});

test.each([
  ["the repository went away while the job ran", true, new RepoUnavailableError("repository is not public")],
  ["the repository went away before the job ran", false, new RepoUnavailableError("GitHub responded 404", 404)],
] as const)("%s: the run is free", async (_name, running, error) => {
  const f = fixture();
  const { runId } = running ? await started(f) : await f.queue();
  await f.pump.tick();
  const startedAt = f.now();
  f.advance(60_000);
  f.state.jobError = error;
  f.state.job = f.rj({ start: startedAt, seconds: 60, charged: 120 });
  await f.pump.tick();
  expect(f.run(runId).status).toBe("error");
  f.state.job = f.rj({ status: "stopped", start: startedAt, end: f.now(), seconds: 60, charged: 120 });
  await new JitPump(f.ledger, f.partners, f.now).tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 60 });
  expect(f.store.credit(f.user).spent).toBe(0);
});

test.each([
  ["another runner took it and our machine died", 25, "failed", "someone-else", false],
  ["another runner took it, found by the 60-second check", 65, "stopped", "someone-else", false],
  ["another runner took it, told by the webhook", 65, "stopped", "someone-else", true],
  ["it was cancelled in the queue, found by the 60-second check", 65, "stopped", null, false],
  ["it was cancelled in the queue, told by the webhook", 65, "stopped", null, true],
] as const)("a job our machine never started is free: %s", async (_name, seconds, machine, runner, webhook) => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  const start = f.now();
  f.advance(seconds * 1000);
  f.state.jobs.set(jobId, runner ? { status: "in_progress", conclusion: null, runnerName: runner, runnerId: 999 } : { status: "completed", conclusion: "cancelled" });
  f.state.job = f.rj({ status: machine === "failed" ? "failed" : "running", start, end: machine === "failed" ? f.now() : null, seconds, charged: seconds * 2 });
  if (webhook) await f.hook(workflowJob(runner ? "in_progress" : "completed", { jobId, ...(runner ? { runner } : { conclusion: "cancelled" }) }));
  await f.pump.tick();
  expect(f.run(runId).status).toBe("cancelled");
  f.state.job = f.rj({ status: machine, start, end: f.now(), seconds, charged: seconds * 2 });
  await new JitPump(f.ledger, f.partners, f.now).tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", seconds: 0, charged_uusd: seconds * 2 });
  expect(f.store.credit(f.user).spent).toBe(0);
  expect(f.state.starts).toHaveLength(1);
});

test("a job cancelled while our machine ran it is charged, even when the start webhook was lost", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  const start = f.now();
  f.advance(40_000);
  await f.finished(jobId, runId, "cancelled");
  f.state.job = f.rj({ status: "stopped", start, end: f.now(), seconds: 40, charged: 80 });
  await f.pump.tick();
  expect(f.store.credit(f.user).spent).toBe(40);
});

test("cancelling the queued job does not make another job on its machine free", async () => {
  const f = fixture();
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  const start = f.now();
  await f.hook(workflowJob("completed", { jobId, conclusion: "cancelled" }));
  await f.hook(workflowJob("in_progress", { jobId: 4242, labels: ["self-hosted"], runner: runnerName(runId) }));
  f.state.job = f.rj({ status: "stopped", start, end: f.now(), seconds: 50, charged: 100 });
  await f.pump.tick();
  expect(f.store.credit(f.user).spent).toBe(50);
});

// The machine is gone in the middle of a job, and nobody can tell our fault from a customer who switched it off.
async function machineGone(f: Fixture, n: number, conclusion: "failure" | null) {
  f.state.job = null;
  const id = `rj_${String(n).repeat(16)}`;
  f.state.startJob = f.rj({ id });
  const { jobId, runId } = await f.queue({ sha: String(n).repeat(40) });
  await f.pump.tick();
  await f.running(jobId, runId);
  const start = f.now();
  f.advance(3_600_000);
  if (conclusion) await f.finished(jobId, runId, conclusion);
  else f.state.jobs.set(jobId, { status: "in_progress", conclusion: null, runnerName: runnerName(runId) });
  f.state.job = f.rj({ id, status: "failed", start, end: f.now(), seconds: 3600, charged: 7200 });
  await f.pump.tick();
  f.advance(121_000);
  await f.pump.tick();
  expect(f.order(runId)).toMatchObject({ state: "closed", charged_uusd: 7200 });
  return runId;
}

test.each([["GitHub ended the job as failed", "failure", "failed"], ["GitHub never ended the job", null, "error"]] as const)(
  "a machine gone in the middle of a job is free twice a UTC day per account, then charged and reported: %s", async (_name, conclusion, status) => {
    const f = fixture();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [n, spent] of [[1, 0], [2, 0], [3, 3600], [4, 7200]] as const) {
        const runId = await machineGone(f, n, conclusion);
        expect(f.run(runId).status).toBe(status);
        expect(f.store.credit(f.user).spent).toBe(spent);
      }
      expect(errors.mock.calls.filter(([line]) => String(line).startsWith("OpenCI: dead machine charged:"))).toHaveLength(2);
      f.advance(86_400_000);
      await machineGone(f, 5, conclusion);
      expect(f.store.credit(f.user).spent).toBe(7200);
    } finally {
      errors.mockRestore();
    }
  });

test("deleting the account and signing in again does not bring back the free dead machines of the day", async () => {
  const f = fixture();
  await machineGone(f, 1, "failure");
  await machineGone(f, 2, "failure");
  const end = f.now();
  expect(f.store.deadMachineFree(f.user, end)).toBe(false);
  f.store.deleteUser(f.user);
  f.store.purge();
  expect(f.store.deadMachineFree(f.store.upsertUser("again@example.test", INSTALLER), end)).toBe(false);
  expect(f.store.deadMachineFree(f.store.upsertUser("new@example.test", INSTALLER + 1), end)).toBe(true);
});

test.each([
  ["the start webhook", ["in_progress", "completed"], false],
  ["only the end webhook", ["completed"], false],
  ["a machine whose run was already closed", ["in_progress", "completed"], true],
] as const)("a job whose queued webhook was missed and that ran on our machine is a run of its own that its customer pays: %s", async (_name, hooks, closed) => {
  const f = fixture();
  f.allow(23);
  f.state.machines = 2;
  const { jobId, runId } = await f.queue();
  await f.pump.tick();
  const start = f.now();
  if (closed) f.ledger.jit.close(runId, "error", "closed by OpenCI");
  f.state.deleteError = new GitHubError("runner is busy", 422);
  f.advance(3_600_000);
  for (const action of hooks) await f.hook(workflowJob(action, { jobId: 4242, repoId: 23, name: "Example/hidden", priv: true, sha: "d".repeat(40), runner: runnerName(runId), ...(action === "completed" ? { conclusion: "success" } : {}) }));
  const ran = runOfJob(f, 4242);
  expect(f.run(ran)).toMatchObject({ status: "passed", repo: "Example/hidden", sha: "d".repeat(40), user_id: f.user });
  expect(f.run(runOfJob(f, jobId)).status).toBe(closed ? "error" : "queued");
  f.state.job = f.rj({ status: "done", start, end: f.now(), seconds: 3600, charged: 7200 });
  await new JitPump(f.ledger, f.partners, f.now).tick();
  expect(f.order(ran)).toMatchObject({ state: "closed", seconds: 3600, charged_uusd: 7200 });
  expect(f.store.credit(f.user).spent).toBe(3600);
});
