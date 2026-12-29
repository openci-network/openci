import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { activity } from "./activity";
import { createApp } from "./app";
import type { VpsAgentClient, VpsNodeHealth, VpsNodeTarget, VpsStartInput } from "./backend";
import { loadConfig } from "./config";
import { account, creditPolicy } from "./credits";
import { openDb } from "./db";
import { ChargeFill } from "./sponsor-charge";
import { dailySpend, heldMsSql, machineStarting } from "./sponsor-ledger";
import { SponsorError, lockedRooms, spendPolicy, type RunnerJob } from "./sponsor";
import { GitHubError } from "./github";
import { JitStore, runnerName } from "./jit";
import { JitLedger, JitPump } from "./jit-pump";
import { Store } from "./store";
import type { GitHubApi } from "./types";
import { HttpVpsAgentClient, VpsBackend } from "./vps-backend";
import { generateEphemeralKeyPair, isValidX25519PublicKey, openForGuest, sealForGuest, zeroizeBuffer } from "./vps-crypto";
import { AccountPlans, computeNodeCapacity, parseVpsNodeUrl, VPS_HEARTBEAT_TTL_MS, VpsBootTokens, VpsNodes } from "./vps-store";

const WEBHOOK_SECRET = "dummy-main-secret";
const RUNNERS_SECRET = "dummy-runners-secret";
const PERSONAL_SECRET = "dummy-personal-secret";
const VPS_TOKEN = "v".repeat(48);
const VPS_ADMIN_TOKEN = "a".repeat(48);
const INSTALLER = 7001;
const SHA = "a".repeat(40);
const SECRET_JIT = "ENCODED-JIT-CONFIG-TOP-SECRET";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test",
  OPENCI_PUBLIC_REPOS: "1",
  OPENCI_SPONSOR_ONLY: "1",
  OPENCI_WORKER_TOKEN: "w".repeat(40),
  OPENCI_VPS_AGENT_TOKEN: VPS_TOKEN,
  OPENCI_VPS_ADMIN_TOKEN: VPS_ADMIN_TOKEN,
  GITHUB_APP_ID: "1",
  GITHUB_CLIENT_ID: "a",
  GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test",
  GITHUB_PRIVATE_KEY: "fake",
  GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
  OPENCI_RUNNERS_APP_ID: "2",
  OPENCI_RUNNERS_PRIVATE_KEY: "fake",
  OPENCI_RUNNERS_WEBHOOK_SECRET: RUNNERS_SECRET,
  OPENCI_RUNNERS_SLUG: "openci-runners",
  OPENCI_PERSONAL_RUNNERS_APP_ID: "3",
  OPENCI_PERSONAL_RUNNERS_PRIVATE_KEY: "fake",
  OPENCI_PERSONAL_RUNNERS_WEBHOOK_SECRET: PERSONAL_SECRET,
  OPENCI_PERSONAL_RUNNERS_SLUG: "openci-personal",
});
if (!loaded.ok) throw new Error(`bad config: ${loaded.missing.join(",")}`);
const baseConfig = loaded.config;

const dbs: Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

const signWith = (secret: string) => (raw: string) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;

function workflowJob(action: string, o: { jobId?: number; repoId?: number; name?: string; priv?: boolean; label?: string; install?: number; ownerType?: "Organization" | "User"; runner?: string | null; conclusion?: string | null } = {}) {
  const jobId = o.jobId ?? 900;
  return {
    action,
    installation: { id: o.install ?? 77 },
    repository: {
      id: o.repoId ?? 22,
      full_name: o.name ?? "Acme/private-app",
      private: o.priv ?? true,
      default_branch: "main",
      owner: { login: "Acme", type: o.ownerType ?? "Organization" },
    },
    workflow_job: {
      id: jobId,
      run_id: 5000,
      head_sha: SHA,
      head_branch: "main",
      status: action,
      labels: [o.label ?? "openci-2vcpu"],
      runner_name: o.runner ?? null,
      runner_id: null,
      conclusion: o.conclusion ?? null,
      html_url: `https://github.com/Acme/private-app/actions/runs/5000/job/${jobId}`,
    },
  };
}

function makeFixture() {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const now = () => time;
  const logs: string[] = [];

  const github: GitHubApi = {
    hearNames: () => {},
    authorizeUrl: () => "",
    login: async () => { throw new Error("unused"); },
    revoke: async () => {},
    repositories: async () => [],
    accounts: async () => [],
    resolve: async () => { throw new Error("unused"); },
    currentName: async () => { throw new Error("unused"); },
    pullRequest: async () => { throw new Error("unused"); },
    commitFiles: async () => null,
    installUrl: () => "",
    verifyWebhook: (raw, sig) => sig === signWith(WEBHOOK_SECRET)(raw),
    check: async () => 1,
  };

  const ghJobs = new Map<number, { status: string; conclusion: string | null; private?: true; runnerName?: string | null; runnerId?: number | null; startedAt?: number | null; completedAt?: number | null }>();
  let nextRunnerId = 400;
  let jitGate: (() => Promise<void>) | null = null;
  const deletedRunners: number[] = [];
  const mintedForRuns: string[] = [];

  const runnerApps = {
    job: async (_target: unknown, jobId: number) => ghJobs.get(jobId) ?? { status: "queued", conclusion: null },
    jitConfig: async (_target: unknown, name: string) => {
      mintedForRuns.push(name);
      if (jitGate) await jitGate();
      return { runnerId: ++nextRunnerId, encoded: `${SECRET_JIT}:${name}` };
    },
    deleteRunner: async (_target: unknown, runnerId: number) => {
      deletedRunners.push(runnerId);
    },
    isAdmin: async () => true,
  };

  const runnersApp = {
    hearNames: () => {},
    installUrl: () => "https://github.test/apps/openci-runners",
    verifyWebhook: (raw: string, sig: string) => sig === signWith(RUNNERS_SECRET)(raw),
    adminRepository: async () => null,
  };
  const personalApp = {
    hearNames: () => {},
    installUrl: () => "https://github.test/apps/openci-personal",
    verifyWebhook: (raw: string, sig: string) => sig === signWith(PERSONAL_SECRET)(raw),
    adminRepository: async () => null,
  };

  const app = createApp({
    config: baseConfig,
    db,
    github,
    runners: runnersApp,
    personalRunners: personalApp,
    runnerApps,
    now,
    log: (m) => logs.push(m),
  });

  const store = new Store(db, baseConfig, now);
  const jitStore = new JitStore(db, store, baseConfig, now);
  const ledger = new JitLedger(db, store, jitStore, now);
  const plans = new AccountPlans(db, now);

  // Fake VPS agent cluster state
  const vpsHealth = new Map<string, () => VpsNodeHealth | Error>();
  const vpsJobs = new Map<string, Map<string, RunnerJob>>();
  const vpsStarts: { nodeId: string; input: VpsStartInput }[] = [];
  const vpsStops: { nodeId: string; jobId: string }[] = [];
  let vpsStopFail = false;
  let nextVpsJobSeq = 1;

  const vpsAgentClient: VpsAgentClient = {
    health: async (node: VpsNodeTarget) => {
      const fn = vpsHealth.get(node.id);
      if (!fn) throw new Error("node unreachable");
      const res = fn();
      if (res instanceof Error) throw res;
      return res;
    },
    startJob: async (node: VpsNodeTarget, input: VpsStartInput) => {
      vpsStarts.push({ nodeId: node.id, input });
      const id = `vps_job_${String(nextVpsJobSeq++).padStart(8, "0")}`;
      const job: RunnerJob = {
        id,
        ref: input.ref,
        status: "running",
        runner: `VPS-${node.id}`,
        start: time,
        end: null,
        seconds: 0,
        charged: 0,
        rate: null,
        providerListing: true,
        noCharge: false,
      };
      const map = vpsJobs.get(node.id) ?? new Map<string, RunnerJob>();
      map.set(id, job);
      vpsJobs.set(node.id, map);
      return job;
    },
    job: async (node: VpsNodeTarget, jobId: string) => vpsJobs.get(node.id)?.get(jobId) ?? null,
    jobs: async (node: VpsNodeTarget) => [...(vpsJobs.get(node.id)?.values() ?? [])],
    stopJob: async (node: VpsNodeTarget, jobId: string) => {
      vpsStops.push({ nodeId: node.id, jobId });
      if (vpsStopFail) throw new Error("VPS stop HTTP 500");
      const j = vpsJobs.get(node.id)?.get(jobId);
      if (j && (j.status === "starting" || j.status === "running")) {
        j.status = "stopped";
        j.end = time;
      }
    },
  };

  const vps = new VpsBackend(db, vpsAgentClient, now, (m) => logs.push(m));

  // Fake Sponsor buyer
  const sponsorStarts: string[] = [];
  const sponsorLookups: string[] = [];
  const sponsorJobs = new Map<string, RunnerJob>();
  let sponsorFreeMachines = 2;
  let sponsorPolicy = spendPolicy({});
  let sponsorNextSeq = 1;

  const buyer = {
    get policy() { return sponsorPolicy; },
    market: async () => ({
      connected: true,
      jobs: [],
      rateUusdPerSec: 2,
      complete: true,
      oldestCreated: null,
      listings: new Map([["seller-a", { provider: true, rate: 2 }]]),
    }),
    lockedRooms: async () => lockedRooms(
      [{ slug: "seller-a", tier: "locked", provider: "provider-a", vcpu: 4, memory_gib: 8, rate_uusd_per_sec: 2, free: sponsorFreeMachines, takes_job: true }],
      sponsorPolicy.hourly,
    ),
    startRunnerJob: async (input: { jitconfig: string; ref: string; maxSeconds: number; listing: string; maxRate: number; minVcpu: number; minMemoryGiB: number }) => {
      sponsorStarts.push(input.ref);
      const id = `rj_${String(sponsorNextSeq++).padStart(16, "0")}`;
      const job: RunnerJob = {
        id,
        ref: input.ref,
        status: "running",
        runner: "Locked-111111",
        start: time,
        end: null,
        seconds: 0,
        charged: 0,
        rate: 2,
        providerListing: true,
        noCharge: false,
      };
      sponsorJobs.set(id, job);
      return job;
    },
    runnerJob: async (id: string) => {
      sponsorLookups.push(id);
      const j = sponsorJobs.get(id);
      if (!j) throw new Error(`sponsor 404 ${id}`);
      return j;
    },
    runnerJobs: async () => [...sponsorJobs.values()],
    stopRunnerJob: async (id: string) => {
      const j = sponsorJobs.get(id);
      if (j) {
        j.status = "stopped";
        j.end = time;
      }
    },
  };

  const pump = new JitPump(ledger, { github: runnerApps, buyer, vps, stopped: () => false, log: (m) => logs.push(m) }, now);

  const addUser = (email: string, githubId: number, installId: number, org: string, personal = false, privateOk = true) => {
    const userId = store.upsertUser(email, githubId);
    db.run("INSERT INTO runner_installs(id, org, sender_id, created_at, personal, private_ok) VALUES (?, ?, ?, 1, ?, ?)", [installId, org, githubId, personal ? 1 : 0, privateOk ? 1 : 0]);
    return userId;
  };

  const addNode = (id: string, totalVcpu: number, totalMemGib: number, reservedMemGib = 2) => {
    vps.nodes.upsert({ id, url: `https://${id}.internal:9100`, totalVcpu, totalMemGib, reservedMemGib, swapOff: true });
    vps.nodes.recordHeartbeat(id, { swapOff: true, totalVcpu, totalMemGib, reservedMemGib });
    vpsHealth.set(id, () => ({ ok: true, totalVcpu, totalMemGib, reservedMemGib, swapOff: true, activeJobs: vpsJobs.get(id)?.size ?? 0 }));
  };

  let deliverySeq = 1;
  const hook = async (payload: unknown, personal = false, event = "workflow_job") => {
    const raw = JSON.stringify(payload);
    const sig = signWith(personal ? PERSONAL_SECRET : RUNNERS_SECRET)(raw);
    const res = await app.fetch(new Request("https://openci.test/webhooks/runners", {
      method: "POST",
      body: raw,
      headers: {
        "x-github-event": event,
        "x-github-delivery": `delivery-${deliverySeq++}`,
        "x-hub-signature-256": sig,
      },
    }));
    return { status: res.status, body: await res.json() };
  };

  const vpsReq = async (method: string, path: string, body?: unknown, token: string | null = VPS_TOKEN) => {
    const res = await app.fetch(new Request(`https://openci.test${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }));
    return { status: res.status, body: await res.json() };
  };

  const adminReq = (method: string, path: string, body?: unknown, token: string | null = VPS_ADMIN_TOKEN) =>
    vpsReq(method, path, body, token);

  return {
    db, app, store, jitStore, ledger, plans, vps, pump, buyer,
    ghJobs, deletedRunners, mintedForRuns, vpsHealth, vpsJobs, vpsStarts, vpsStops,
    sponsorStarts, sponsorLookups, sponsorJobs, logs,
    setTime: (t: number) => { time = t; },
    now: () => time,
    advance: (ms: number) => { time += ms; },
    setJitGate: (g: (() => Promise<void>) | null) => { jitGate = g; },
    setVpsStopFail: (fail: boolean) => { vpsStopFail = fail; },
    setSponsorPolicy: (p: ReturnType<typeof spendPolicy>) => { sponsorPolicy = p; },
    setSponsorFree: (n: number) => { sponsorFreeMachines = n; },
    addUser, addNode, hook, vpsReq, adminReq,
  };
}

describe("X25519 bootstrap crypto & single-use boot tokens (M2)", () => {
  test("seals and opens jitconfig bound to (runId, nodeId, tokenHash) and rejects tampering", () => {
    const guest = generateEphemeralKeyPair();
    const aad = { runId: "run-123", nodeId: "vps-01", tokenHash: "h".repeat(64) };
    const env = sealForGuest(guest.publicKeyDerB64, SECRET_JIT, aad);
    expect(JSON.stringify(env)).not.toContain(SECRET_JIT);

    const plain = openForGuest(guest.privateKey, env, aad);
    expect(plain.toString("utf8")).toBe(SECRET_JIT);
    zeroizeBuffer(plain);
    expect(plain.every((b) => b === 0)).toBe(true);

    // Wrong AAD fails authentication
    expect(() => openForGuest(guest.privateKey, env, { ...aad, nodeId: "vps-02" })).toThrow();
    // Tampered ciphertext fails authentication
    const badCt = Buffer.from(env.ciphertext, "base64");
    badCt[0] = (badCt[0]! ^ 0xff) & 0xff;
    expect(() => openForGuest(guest.privateKey, { ...env, ciphertext: badCt.toString("base64") }, aad)).toThrow();
    // Wrong guest key fails
    const other = generateEphemeralKeyPair();
    expect(() => openForGuest(other.privateKey, env, aad)).toThrow();
  });

  test("boot token is consumed atomically once, rejects replay/expiry, and invalidates immediately on node mismatch", () => {
    const db = openDb(":memory:");
    dbs.push(db);
    let t = 1_800_000_000_000;
    db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'a/b', 1, 'main', 1)");
    db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source) VALUES ('r1', 1, 'a/b', ?, 'queued', 1, 'jit')", [SHA]);
    db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source) VALUES ('r2', 1, 'a/b', ?, 'queued', 1, 'jit')", [SHA]);
    db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source) VALUES ('r3', 1, 'a/b', ?, 'queued', 1, 'jit')", [SHA]);

    const tokens = new VpsBootTokens(db, () => t);
    const m1 = tokens.mint("r1", "vps-1", 90_000);
    expect(tokens.consumeAtomic(m1.token, "vps-1")).toEqual({ ok: true, runId: "r1", tokenHash: m1.tokenHash });
    expect(tokens.consumeAtomic(m1.token, "vps-1")).toEqual({ ok: false, reason: "reused" });

    // Node mismatch immediately invalidates token so even the real node can no longer consume it
    const m2 = tokens.mint("r2", "vps-1", 90_000);
    expect(tokens.consumeAtomic(m2.token, "vps-evil")).toEqual({ ok: false, reason: "node-mismatch" });
    expect(tokens.consumeAtomic(m2.token, "vps-1")).toEqual({ ok: false, reason: "reused" });

    // Expired token is rejected
    const m3 = tokens.mint("r3", "vps-1", 10_000);
    t += 15_000;
    expect(tokens.consumeAtomic(m3.token, "vps-1")).toEqual({ ok: false, reason: "expired" });
  });

  test("POST /internal/vps/bootstrap mints jitConfig lazily, seals for guest pubkey, and blocks replay", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", INSTALLER, 77, "Acme");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4 });
    f.addNode("vps-kr-01", 4, 8, 2);

    const q = await f.hook(workflowJob("queued", { jobId: 901, priv: true }));
    expect(q.status).toBe(200);
    const runId = (q.body as { runId: string }).runId;

    await f.pump.tick();
    // Plaintext jitconfig was NOT minted or passed when starting the VPS VM!
    expect(f.mintedForRuns).toEqual([]);
    expect(f.vpsStarts).toHaveLength(1);
    const started = f.vpsStarts[0]!;
    expect(started.nodeId).toBe("vps-kr-01");
    expect(JSON.stringify(started.input)).not.toContain(SECRET_JIT);

    // Guest generates ephemeral X25519 keypair and exchanges bootToken via /internal/vps/bootstrap
    const guest = generateEphemeralKeyPair();
    const badAuth = await f.vpsReq("POST", "/internal/vps/bootstrap", { nodeId: "vps-kr-01", bootToken: started.input.bootToken, pubkey: guest.publicKeyDerB64 }, "wrong-token");
    expect(badAuth.status).toBe(401);

    const res = await f.vpsReq("POST", "/internal/vps/bootstrap", {
      nodeId: "vps-kr-01",
      bootToken: started.input.bootToken,
      pubkey: guest.publicKeyDerB64,
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(SECRET_JIT);
    expect(f.mintedForRuns).toEqual([runnerName(runId)]);

    const payload = res.body as { runId: string; nodeId: string; tokenHash: string; envelope: ReturnType<typeof sealForGuest> };
    const decrypted = openForGuest(guest.privateKey, payload.envelope, {
      runId: payload.runId,
      nodeId: payload.nodeId,
      tokenHash: payload.tokenHash,
    }).toString("utf8");
    expect(decrypted).toBe(`${SECRET_JIT}:${runnerName(runId)}`);

    // Replay is rejected with 410
    const replay = await f.vpsReq("POST", "/internal/vps/bootstrap", {
      nodeId: "vps-kr-01",
      bootToken: started.input.bootToken,
      pubkey: guest.publicKeyDerB64,
    });
    expect(replay.status).toBe(410);
  });
});

describe("Tier routing, backend isolation, and 8 GiB OOM hardcap (M3 + M4)", () => {
  test("8 GiB KVM node (2 GiB reserved -> 6 GiB usable) hard-caps openci-2vcpu at 1 concurrent VM and refuses openci-4vcpu", async () => {
    const cap0 = computeNodeCapacity({ totalVcpu: 4, totalMemGib: 8, reservedMemGib: 2 }, []);
    expect(cap0.usableMemGib).toBe(6);
    const cap1 = computeNodeCapacity({ totalVcpu: 4, totalMemGib: 8, reservedMemGib: 2 }, [{ minVcpu: 2, minMemoryGiB: 4 }]);
    expect(cap1.freeMemGib).toBe(2); // Cannot fit a 2nd 4 GiB VM

    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", INSTALLER, 77, "Acme");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4 });
    f.addNode("vps-8g", 4, 8, 2);

    // Queue 2 matrix jobs for the same repo on an 8 GiB node
    await f.hook(workflowJob("queued", { jobId: 1001, label: "openci-2vcpu" }));
    await f.hook(workflowJob("queued", { jobId: 1002, label: "openci-2vcpu" }));
    await f.pump.tick();

    // Only 1 VM may start on an 8 GiB node (prevents host OOM with swap OFF)
    expect(f.vpsStarts).toHaveLength(1);
    expect(f.sponsorStarts).toHaveLength(0);

    // 4vcpu (8 GiB) cannot fit on 6 GiB usable node -> closed with SIZE_NOTE
    const r4 = await f.hook(workflowJob("queued", { jobId: 1003, label: "openci-4vcpu" }));
    await f.pump.tick();
    const row4 = f.db.query<{ status: string; log: string }, [string]>("SELECT status, log FROM runs WHERE id = ?").get((r4.body as { runId: string }).runId)!;
    expect(row4.status).toBe("error");
    expect(row4.log).toContain("no runner of this size");
  });

  test("paid account runs parallel matrix jobs across multi-node 16 GiB pool while free stays 1 per repo on Sponsor", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", 7001, 77, "PaidOrg");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4 });
    const freeUser = f.addUser("free@test.dev", 7002, 88, "FreeOrg");
    expect(f.plans.get(freeUser).tier).toBe("free");

    f.addNode("vps-a", 8, 16, 2); // 14 GiB usable -> fits 3 x 2vcpu
    f.addNode("vps-b", 4, 8, 2);  // 6 GiB usable -> fits 1 x 2vcpu

    // Queue 3 matrix jobs in same private repo for paid org
    await f.hook(workflowJob("queued", { jobId: 2001, repoId: 50, name: "PaidOrg/mono", install: 77, priv: true }));
    await f.hook(workflowJob("queued", { jobId: 2002, repoId: 50, name: "PaidOrg/mono", install: 77, priv: true }));
    await f.hook(workflowJob("queued", { jobId: 2003, repoId: 50, name: "PaidOrg/mono", install: 77, priv: true }));
    // Queue 2 matrix jobs in same private repo for free org
    await f.hook(workflowJob("queued", { jobId: 2004, repoId: 60, name: "FreeOrg/priv", install: 88, priv: true }));
    await f.hook(workflowJob("queued", { jobId: 2005, repoId: 60, name: "FreeOrg/priv", install: 88, priv: true }));

    await f.pump.tick();

    // Paid: all 3 matrix jobs started in parallel in 1 tick, spread across vps-a and vps-b!
    expect(f.vpsStarts).toHaveLength(3);
    expect(new Set(f.vpsStarts.map((s) => s.nodeId))).toEqual(new Set(["vps-a", "vps-b"]));
    // Free: strictly 1 job per repo on Sponsor, private repo accepted without restriction
    expect(f.sponsorStarts).toHaveLength(1);
    const backends = f.db.query<{ backend: string; n: number }, []>("SELECT backend, COUNT(*) AS n FROM sponsor_orders WHERE requested_at IS NOT NULL GROUP BY backend ORDER BY backend").all();
    expect(backends).toEqual([{ backend: "sponsor", n: 1 }, { backend: "vps", n: 3 }]);
  });

  test("VPS orders are isolated from Sponsor machineStarting, $5 global daily cap, 30/10m limit, and ChargeFill.fillJit", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", 7001, 77, "PaidOrg");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 100_000_000, rateUusdPerSec: 1 });
    f.addNode("vps-a", 8, 16, 2);

    // Exhaust Sponsor's $5 daily cap AND leave a Sponsor machine stuck in starting (started_at IS NULL)
    f.setSponsorPolicy(spendPolicy({ OPENCI_DAILY_UUSD: "1000" }));
    f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (99, 'other/pub', 0, 'main', 1)");
    f.db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source, runner_label) VALUES ('fb-stuck', 99, 'other/pub', ?, 'queued', 1, 'jit', 'openci-2vcpu')", [SHA]);
    f.db.run("INSERT INTO sponsor_orders(run_id, state, requested_at, reserved, backend) VALUES ('fb-stuck', 'dispatching', ?, 2000, 'sponsor')", [1_800_000_000_000]);
    expect(machineStarting(f.db)?.id).toBe("fb-stuck");
    expect(dailySpend(f.db, 1_800_000_000_000)).toBe(2000);

    // Paid VPS job STILL starts immediately despite Sponsor cap exhausted and Sponsor machineStarting active!
    await f.hook(workflowJob("queued", { jobId: 3001, repoId: 50, name: "PaidOrg/mono", install: 77, priv: true }));
    await f.pump.tick();
    expect(f.vpsStarts).toHaveLength(1);
    // Sponsor dailySpend and startsSince still do NOT include VPS orders
    expect(dailySpend(f.db, 1_800_000_000_000)).toBe(2000);
    expect(f.ledger.startsSince(0)).toHaveLength(1); // only fb-stuck

    // Even if a closed VPS order has charged_uusd=NULL, ChargeFill.fillJit NEVER queries Sponsor API for it
    f.db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, finished_at, source) VALUES ('vps-closed-1', 99, 'other/pub', ?, 'passed', 1, ?, 'jit')", [SHA, 1_800_000_000_000]);
    f.db.run("INSERT INTO sponsor_orders(run_id, order_id, state, requested_at, started_at, finished_at, seconds, charged_uusd, backend, vps_node) VALUES ('vps-closed-1', 'vps_job_deadbeef', 'closed', 1, 2, ?, 10, NULL, 'vps', 'vps-a')", [1_800_000_000_000]);
    const charges = new ChargeFill(f.db, () => 1_800_000_000_000);
    let sponsorCalled = false;
    await charges.fillJit({
      listings: async () => { sponsorCalled = true; return new Map(); },
      runnerJob: async () => { sponsorCalled = true; throw new Error("must not be called"); },
      runnerJobs: async () => { sponsorCalled = true; throw new Error("must not be called"); },
    });
    expect(sponsorCalled).toBe(false);
  });

  test("dead VPS node heartbeat loss settles running job free (machine-died) and requeues queued job onto healthy node", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", 7001, 77, "PaidOrg");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4 });
    f.addNode("vps-1", 8, 16, 2);
    f.addNode("vps-2", 8, 16, 2);

    // Put 2 jobs on vps-1 by making vps-2 temporarily disabled
    f.vps.nodes.upsert({ id: "vps-2", url: "https://vps-2.internal:9100", totalVcpu: 8, totalMemGib: 16, reservedMemGib: 2, enabled: false, swapOff: true });
    const q1 = await f.hook(workflowJob("queued", { jobId: 4001, repoId: 50, name: "PaidOrg/mono", install: 77 }));
    const q2 = await f.hook(workflowJob("queued", { jobId: 4002, repoId: 50, name: "PaidOrg/mono", install: 77 }));
    const run1 = (q1.body as { runId: string }).runId;
    const run2 = (q2.body as { runId: string }).runId;

    await f.pump.tick();
    expect(f.vpsStarts).toHaveLength(2);
    // Mark run1 as running (picked up on GitHub), leave run2 as queued (unstarted)
    await f.hook(workflowJob("in_progress", { jobId: 4001, repoId: 50, name: "PaidOrg/mono", install: 77, runner: runnerName(run1) }));
    expect(f.db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(run1)?.status).toBe("running");

    // Re-enable vps-2 and fail vps-1 health checks past heartbeat TTL
    f.vps.nodes.upsert({ id: "vps-2", url: "https://vps-2.internal:9100", totalVcpu: 8, totalMemGib: 16, reservedMemGib: 2, enabled: true, swapOff: true });
    f.vpsHealth.set("vps-1", () => new Error("ECONNREFUSED"));
    f.advance(VPS_HEARTBEAT_TTL_MS + 5_000);

    await f.pump.tick();

    // run1 (was running) closed as error and settled free (machine-died, 0 seconds)
    const r1 = f.db.query<{ status: string; close_reason: string; seconds: number; tests_ran: number }, [string]>(
      "SELECT r.status, o.close_reason, o.seconds, o.tests_ran FROM runs r JOIN sponsor_orders o ON o.run_id = r.id WHERE r.id = ?",
    ).get(run1)!;
    expect(r1).toEqual({ status: "error", close_reason: "machine-died", seconds: 0, tests_ran: 0 });

    // run2 (was queued) had old dead order settled as unstarted (NOT burning 2/day deadMachineFree quota, N-3) AND was re-queued onto vps-2!
    const old2 = f.db.query<{ status: string; close_reason: string; seconds: number }, [string]>(
      "SELECT r.status, o.close_reason, o.seconds FROM runs r JOIN sponsor_orders o ON o.run_id = r.id WHERE r.id = ?",
    ).get(run2)!;
    expect(old2).toEqual({ status: "error", close_reason: "unstarted", seconds: 0 });
    expect(f.vpsStarts.some((s) => s.nodeId === "vps-2")).toBe(true);
  });

  test("private repo runs force not_public=1/public_until=0 and privatized webhook hides prior public activity without cancelling JIT", async () => {
    const f = makeFixture();
    const user = f.addUser("free@test.dev", 7001, 77, "Acme");
    const now = 1_800_000_000_000;

    // Seed a previously-public activity entry on repo 22
    f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, enabled_by, updated_at) VALUES (22, 'Acme/app', 1, 'main', 1, ?, 1)", [user]);
    f.db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, started_at, finished_at, is_private) VALUES ('old-pub', 22, 'Acme/app', ?, 'passed', 1, ?, ?, 0)", [SHA, now - 20_000, now - 10_000]);
    f.db.run("INSERT INTO sponsor_orders(run_id, state, runner, requested_at, started_at, finished_at, seconds, last_seen, public_until, not_public) VALUES ('old-pub', 'closed', 'Locked-abcdef', ?, ?, ?, 10, ?, ?, 0)", [now - 25_000, now - 20_000, now - 10_000, now - 10_000, now + 60_000]);
    expect(activity(f.db, now).recent.some((r) => r.repo === "Acme/app")).toBe(true);

    // Queue a JIT run on repo 22, then privatize repo 22 via runners webhook
    const q = await f.hook(workflowJob("queued", { jobId: 5001, repoId: 22, name: "Acme/app", priv: false, install: 77 }));
    const runId = (q.body as { runId: string }).runId;
    const privRes = await f.hook({ action: "privatized", installation: { id: 77 }, repository: { id: 22, full_name: "Acme/app" } }, false, "repository");
    expect(privRes.status).toBe(200);
    expect(privRes.body).toEqual({ privatized: true });

    // JIT run stays queued (not cancelled), while public activity is immediately hidden!
    expect(f.db.query<{ status: string; is_private: number }, [string]>("SELECT status, is_private FROM runs WHERE id = ?").get(runId)).toEqual({ status: "queued", is_private: 1 });
    expect(activity(f.db, now).recent.some((r) => r.repo === "Acme/app")).toBe(false);

    // When the private JIT run starts and completes, sponsor_orders keeps not_public=1, public_until=0 and is never misclassified as hijacked
    await f.pump.tick();
    await f.hook(workflowJob("in_progress", { jobId: 5001, repoId: 22, name: "Acme/app", priv: true, install: 77, runner: runnerName(runId) }));
    await f.hook(workflowJob("completed", { jobId: 5001, repoId: 22, name: "Acme/app", priv: true, install: 77, runner: runnerName(runId), conclusion: "success" }));
    const row = f.db.query<{ status: string; not_public: number; public_until: number; close_reason: string | null }, [string]>(
      "SELECT r.status, o.not_public, o.public_until, o.close_reason FROM runs r JOIN sponsor_orders o ON o.run_id = r.id WHERE r.id = ?",
    ).get(runId)!;
    expect(row).toEqual({ status: "passed", not_public: 1, public_until: 0, close_reason: null });
  });

  test("internal VPS node & plan APIs enforce admin/agent token separation and per-account paid daily budget", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", 7001, 77, "PaidOrg");

    expect((await f.adminReq("GET", "/internal/vps/nodes", undefined, null)).status).toBe(401);
    // Worker agent token MUST NOT access admin node/plan endpoints (CP-B2)
    expect((await f.vpsReq("GET", "/internal/vps/nodes")).status).toBe(401);
    expect((await f.vpsReq("POST", "/internal/vps/nodes", { id: "vps-api-1", url: "https://vps-api-1.internal:9100", totalVcpu: 4, totalMemGib: 8 })).status).toBe(401);
    expect((await f.vpsReq("PUT", `/internal/plans/${paidUser}`, { tier: "paid" })).status).toBe(401);

    const up = await f.adminReq("POST", "/internal/vps/nodes", { id: "vps-api-1", url: "https://vps-api-1.internal:9100", totalVcpu: 4, totalMemGib: 8, reservedMemGib: 2, swapOff: true });
    expect(up.status).toBe(200);
    expect((await f.vpsReq("POST", "/internal/vps/nodes/vps-api-1/heartbeat", { swapOff: true })).status).toBe(200);
    f.vpsHealth.set("vps-api-1", () => ({ ok: true, totalVcpu: 4, totalMemGib: 8, reservedMemGib: 2, swapOff: true, activeJobs: 0 }));

    // Tight paid daily budget (1000 uUSD) with rate 10 uUSD/s -> 10860s * 10 > 1000 => waits on WAITS.limit
    const setPlan = await f.adminReq("PUT", `/internal/plans/${paidUser}`, { tier: "paid", repoConcurrency: 3, dailyBudgetUusd: 1000, rateUusdPerSec: 10 });
    expect(setPlan.status).toBe(200);
    const gotPlan = await f.adminReq("GET", `/internal/plans/${paidUser}`);
    expect((gotPlan.body as { plan: { tier: string; repoConcurrency: number } }).plan.tier).toBe("paid");

    await f.hook(workflowJob("queued", { jobId: 6001, repoId: 55, name: "PaidOrg/budget", install: 77 }));
    await f.pump.tick();
    expect(f.vpsStarts).toHaveLength(0);
  });

  test("review regressions: observe() preserves VPS reserved budget, uncertain start keeps boot token, rebooting capable node stays busy, heartbeat/swapOff validation", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", 7001, 77, "PaidOrg");
    // Budget fits 1 job (10860 * 10 = 108600) but NOT 2 concurrent jobs (217200 > 150000)
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 150_000, rateUusdPerSec: 10 });
    f.addNode("vps-16g", 8, 16, 2);

    await f.hook(workflowJob("queued", { jobId: 7001, repoId: 50, name: "PaidOrg/mono", install: 77 }));
    await f.hook(workflowJob("queued", { jobId: 7002, repoId: 50, name: "PaidOrg/mono", install: 77 }));
    await f.pump.tick();
    // 1st job starts and keeps reserved=108600 after observe() (rate=null), blocking the 2nd job from blowing the budget!
    expect(f.vpsStarts).toHaveLength(1);
    const reservedVal = f.db.query<{ reserved: number }, []>("SELECT reserved FROM sponsor_orders WHERE backend = 'vps' AND requested_at IS NOT NULL").get()!.reserved;
    expect(reservedVal).toBe(108_600);

    // Rebooting 16 GiB node (stale heartbeat) while an 8 GiB node is online returns "busy" for openci-4vcpu, not permanent "none"
    f.addNode("vps-8g", 4, 8, 2);
    f.db.run("UPDATE vps_nodes SET last_heartbeat_at = 1 WHERE id = 'vps-16g'");
    expect(f.vps.pickNode({ minVcpu: 4, minMemoryGiB: 8 })).toEqual({ kind: "busy" });

    // Explicit swapOff=false on upsert disables swap_off instead of being ignored
    const updated = f.vps.nodes.upsert({ id: "vps-8g", url: "https://vps-8g.internal:9100", totalVcpu: 4, totalMemGib: 8, reservedMemGib: 2, swapOff: false });
    expect(updated.swapOff).toBe(false);

    // Invalid heartbeat resource bounds return 400 (never unhandled SQLite CHECK 500)
    const badHb = await f.vpsReq("POST", "/internal/vps/nodes/vps-8g/heartbeat", { swapOff: true, totalVcpu: 0 });
    expect(badHb.status).toBe(400);
    const badReserved = await f.vpsReq("POST", "/internal/vps/nodes/vps-8g/heartbeat", { swapOff: true, reservedMemGib: 9 });
    expect(badReserved.status).toBe(400);

    // Uncertain network error in startVm keeps boot token alive; definitive 409 revokes it
    const db = f.db;
    db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source) VALUES ('uncertain-run', 50, 'PaidOrg/mono', ?, 'queued', 1, 'jit')", [SHA]);
    db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, source) VALUES ('rejected-run', 50, 'PaidOrg/mono', ?, 'queued', 1, 'jit')", [SHA]);
    const failingAgent: VpsAgentClient = {
      health: async () => ({ ok: true, totalVcpu: 4, totalMemGib: 8, reservedMemGib: 2, swapOff: true, activeJobs: 0 }),
      startJob: async (_node, input) => {
        if (input.ref === "uncertain-run") throw new Error("network timeout");
        throw new SponsorError(409, "no_capacity");
      },
      job: async () => null,
      jobs: async () => [],
      stopJob: async () => {},
    };
    const vps2 = new VpsBackend(db, failingAgent, () => 1_800_000_000_000);
    const node = vps2.nodes.get("vps-8g")!;
    await expect(vps2.startVm(node, { ref: "uncertain-run", maxSeconds: 300, size: { minVcpu: 2, minMemoryGiB: 4 } })).rejects.toThrow("network timeout");
    expect(db.query<{ used_at: number | null }, []>("SELECT used_at FROM vps_boot_tokens WHERE run_id = 'uncertain-run'").get()?.used_at).toBeNull();
    await expect(vps2.startVm(node, { ref: "rejected-run", maxSeconds: 300, size: { minVcpu: 2, minMemoryGiB: 4 } })).rejects.toThrow();
    expect(db.query<{ used_at: number | null }, []>("SELECT used_at FROM vps_boot_tokens WHERE run_id = 'rejected-run'").get()?.used_at).not.toBeNull();

    // pruneExpired removes old expired tokens on mint
    db.run("INSERT INTO vps_boot_tokens(token_hash, run_id, node_id, expires_at, used_at, created_at) VALUES ('old-expired-hash', 'uncertain-run', 'vps-8g', 1, NULL, 1)");
    vps2.tokens.mint("uncertain-run", "vps-8g");
    expect(db.query("SELECT 1 FROM vps_boot_tokens WHERE token_hash = 'old-expired-hash'").get()).toBeNull();
  });

  test("review regression: vpsBootstrap keeps gh_runner set if deleteRunner fails after mid-mint cancellation", async () => {
    const db = openDb(":memory:");
    dbs.push(db);
    let startedResolve!: () => void;
    const jitStarted = new Promise<void>((r) => { startedResolve = r; });
    let gateResolve!: () => void;
    const gate = new Promise<void>((r) => { gateResolve = r; });
    const github: GitHubApi = {
      hearNames: () => {}, authorizeUrl: () => "", login: async () => { throw new Error("unused"); }, revoke: async () => {},
      repositories: async () => [], accounts: async () => [], resolve: async () => { throw new Error("unused"); },
      currentName: async () => { throw new Error("unused"); }, pullRequest: async () => { throw new Error("unused"); },
      commitFiles: async () => null, installUrl: () => "", verifyWebhook: () => false, check: async () => 1,
    };
    const app = createApp({
      config: baseConfig,
      db,
      github,
      runnerApps: {
        job: async () => ({ status: "queued", conclusion: null, private: true }),
        jitConfig: async () => {
          startedResolve();
          await gate;
          return { runnerId: 9911, encoded: SECRET_JIT };
        },
        deleteRunner: async () => { throw new Error("GitHub 503 temporary"); },
      },
    });
    const store = new Store(db, baseConfig, Date.now);
    const userId = store.upsertUser("paid@test.dev", 7001);
    new AccountPlans(db, Date.now).set(userId, { tier: "paid" });
    new VpsNodes(db, Date.now).upsert({ id: "vps-1", url: "https://vps-1.internal:9100", totalVcpu: 4, totalMemGib: 8, reservedMemGib: 2, swapOff: true });
    db.run("INSERT INTO runner_installs(id, org, sender_id, created_at, personal, private_ok) VALUES (77, 'Acme', 7001, 1, 0, 1)");
    db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (22, 'Acme/app', 0, 'main', 1)");
    db.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, gh_job_id, runner_label, source, gh_install, gh_personal, is_private) VALUES ('r-cancel', 22, 'Acme/app', ?, ?, 'queued', 1, 800, 'openci-2vcpu', 'jit', 77, 0, 1)", [SHA, userId]);
    db.run("INSERT INTO sponsor_orders(run_id, ref_run, state, requested_at, reserved, timeout_sec, public_until, not_public, backend, vps_node) VALUES ('r-cancel', 'r-cancel', 'dispatching', 1, 0, 3600, 0, 1, 'vps', 'vps-1')");
    const minted = new VpsBootTokens(db, Date.now).mint("r-cancel", "vps-1");
    const guest = generateEphemeralKeyPair();

    const pending = app.fetch(new Request("https://openci.test/internal/vps/bootstrap", {
      method: "POST",
      headers: { authorization: `Bearer ${VPS_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "vps-1", bootToken: minted.token, pubkey: guest.publicKeyDerB64 }),
    }));
    // Wait until jitConfig is actually in flight, then cancel both run and order
    await jitStarted;
    db.run("UPDATE runs SET status = 'cancelled', finished_at = 2 WHERE id = 'r-cancel'");
    db.run("UPDATE sponsor_orders SET finished_at = 2 WHERE run_id = 'r-cancel'");
    gateResolve();
    const res = await pending;
    expect(res.status).toBe(409);
    // gh_runner MUST remain 9911 (not cleared to NULL) so JitPump.cleanupClosed retries deletion!
    expect(db.query<{ gh_runner: number | null }, []>("SELECT gh_runner FROM sponsor_orders WHERE run_id = 'r-cancel'").get()?.gh_runner).toBe(9911);
  });

  test("CP-B1: openDb migrates legacy production DB lacking sponsor_orders.backend without crashing", () => {
    const dir = mkdtempSync(join(tmpdir(), "openci-b1-"));
    try {
      const dbFile = join(dir, "legacy.sqlite");
      const raw = new Database(dbFile, { create: true });
      raw.run(`
        CREATE TABLE sponsor_orders (
          run_id TEXT PRIMARY KEY,
          order_id TEXT,
          gh_run INTEGER,
          gh_job INTEGER,
          state TEXT NOT NULL,
          requested_at INTEGER,
          reserved INTEGER NOT NULL DEFAULT 0,
          timeout_sec INTEGER,
          runner TEXT,
          started_at INTEGER,
          finished_at INTEGER,
          seconds INTEGER,
          charged_uusd INTEGER,
          seller_uusd INTEGER,
          last_seen INTEGER,
          capacity_limited INTEGER NOT NULL DEFAULT 0,
          public_until INTEGER NOT NULL DEFAULT 0
        );
      `);
      raw.close();

      const migrated = openDb(dbFile);
      dbs.push(migrated);
      const cols = migrated.query<{ name: string }, []>("PRAGMA table_info(sponsor_orders)").all().map((c) => c.name);
      expect(cols).toContain("backend");
      expect(cols).toContain("vps_node");
      expect(cols).toContain("vps_rate_uusd_per_sec");
      const idx = migrated.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='index' AND name='sponsor_backend_open'").get();
      expect(idx?.name).toBe("sponsor_backend_open");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CP-B2: per-node tokens block cross-node spoofing, SSRF URLs are rejected, and strict JSON types reject string coercions", async () => {
    const tokenA = "x".repeat(40);
    const tokenB = "y".repeat(40);
    const cfgLoaded = loadConfig({
      OPENCI_ORIGIN: "https://openci.test",
      OPENCI_PUBLIC_REPOS: "1",
      OPENCI_SPONSOR_ONLY: "1",
      OPENCI_WORKER_TOKEN: "w".repeat(40),
      OPENCI_VPS_ADMIN_TOKEN: VPS_ADMIN_TOKEN,
      OPENCI_VPS_NODE_TOKENS: `node-a:${tokenA},node-b:${tokenB}`,
      GITHUB_APP_ID: "1",
      GITHUB_CLIENT_ID: "a",
      GITHUB_CLIENT_SECRET: "b",
      GITHUB_APP_SLUG: "test",
      GITHUB_PRIVATE_KEY: "fake",
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
    expect(cfgLoaded.ok).toBe(true);
    if (!cfgLoaded.ok) return;

    // Duplicate admin/agent token must fail config validation
    expect(() => loadConfig({
      OPENCI_ORIGIN: "https://openci.test",
      OPENCI_PUBLIC_REPOS: "1",
      OPENCI_WORKER_TOKEN: "w".repeat(40),
      OPENCI_VPS_AGENT_TOKEN: VPS_ADMIN_TOKEN,
      OPENCI_VPS_ADMIN_TOKEN: VPS_ADMIN_TOKEN,
      GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
      GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    })).toThrow();

    const db = openDb(":memory:");
    dbs.push(db);
    const github: GitHubApi = {
      hearNames: () => {}, authorizeUrl: () => "", login: async () => { throw new Error("unused"); }, revoke: async () => {},
      repositories: async () => [], accounts: async () => [], resolve: async () => { throw new Error("unused"); },
      currentName: async () => { throw new Error("unused"); }, pullRequest: async () => { throw new Error("unused"); },
      commitFiles: async () => null, installUrl: () => "", verifyWebhook: () => false, check: async () => 1,
    };
    const app = createApp({
      config: cfgLoaded.config,
      db,
      github,
      runnerApps: {
        job: async () => ({ status: "queued", conclusion: null }),
        jitConfig: async () => ({ runnerId: 1, encoded: SECRET_JIT }),
        deleteRunner: async () => {},
      },
    });
    const req = async (method: string, path: string, token: string, body?: unknown) => {
      const res = await app.fetch(new Request(`https://openci.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }));
      return { status: res.status, body: await res.json() };
    };

    // Register node-a & node-b with admin token
    expect((await req("POST", "/internal/vps/nodes", VPS_ADMIN_TOKEN, { id: "node-a", url: "https://node-a.internal:9100", totalVcpu: 4, totalMemGib: 8 })).status).toBe(200);
    expect((await req("POST", "/internal/vps/nodes", VPS_ADMIN_TOKEN, { id: "node-b", url: "http://100.64.0.2:9100", totalVcpu: 4, totalMemGib: 8 })).status).toBe(200);

    // node-a token can heartbeat node-a, CANNOT spoof node-b heartbeat or bootstrap
    expect((await req("POST", "/internal/vps/nodes/node-a/heartbeat", tokenA, { swapOff: true })).status).toBe(200);
    expect((await req("POST", "/internal/vps/nodes/node-b/heartbeat", tokenA, { swapOff: true })).status).toBe(403);
    const guest = generateEphemeralKeyPair();
    expect((await req("POST", "/internal/vps/bootstrap", tokenA, { nodeId: "node-b", bootToken: "t".repeat(43), pubkey: guest.publicKeyDerB64 })).status).toBe(403);

    // HttpVpsAgentClient selects each node's dedicated bearer token
    const seenHeaders: Record<string, string> = {};
    const client = new HttpVpsAgentClient({ nodeTokens: cfgLoaded.config.vpsNodeTokens }, (async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenHeaders[url] = (init?.headers as Record<string, string>).authorization ?? "";
      return new Response(JSON.stringify({ ok: true, totalVcpu: 4, totalMemGib: 8, reservedMemGib: 2, swapOff: true, activeJobs: 0 }), { status: 200 });
    }) as typeof fetch);
    await client.health({ id: "node-a", url: "https://node-a.internal:9100" });
    await client.health({ id: "node-b", url: "http://100.64.0.2:9100" });
    expect(seenHeaders["https://node-a.internal:9100/v1/health"]).toBe(`Bearer ${tokenA}`);
    expect(seenHeaders["http://100.64.0.2:9100/v1/health"]).toBe(`Bearer ${tokenB}`);

    // SSRF & insecure public HTTP URLs rejected
    for (const bad of [
      "http://169.254.169.254",
      "http://127.0.0.1:8787",
      "http://[::1]:8787",
      "http://[::ffff:169.254.169.254]",
      "http://[fd00:ec2::254]",
      "http://metadata.google.internal",
      "https://localhost:9100",
      "http://8.8.8.8:9100",
      "http://public.example.com:9100",
    ]) {
      expect(() => parseVpsNodeUrl(bad)).toThrow();
    }
    expect(parseVpsNodeUrl("https://vps-1.internal:9100")).toBe("https://vps-1.internal:9100");
    expect(parseVpsNodeUrl("http://10.77.0.1:9100")).toBe("http://10.77.0.1:9100");
    expect(parseVpsNodeUrl("http://100.64.0.10:9100")).toBe("http://100.64.0.10:9100");

    // Strict JSON type checking: stringified booleans/numbers rejected with 400
    expect((await req("POST", "/internal/vps/nodes", VPS_ADMIN_TOKEN, { id: "node-c", url: "https://node-c.internal:9100", totalVcpu: 4, totalMemGib: 8, enabled: "false" })).status).toBe(400);
    expect((await req("POST", "/internal/vps/nodes", VPS_ADMIN_TOKEN, { id: "node-c", url: "https://node-c.internal:9100", totalVcpu: "4", totalMemGib: 8 })).status).toBe(400);
    expect((await req("PUT", "/internal/plans/1", VPS_ADMIN_TOKEN, { tier: "paid", dailyBudgetUusd: "" })).status).toBe(400);
  });

  test("CP-B3: low-order zero X25519 key and non-canonical base64 are rejected before minting any GitHub runner", async () => {
    const zeroDer = Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), Buffer.alloc(32, 0)]);
    const zeroB64 = zeroDer.toString("base64");
    expect(isValidX25519PublicKey(zeroB64)).toBe(false);
    const valid = generateEphemeralKeyPair();
    expect(isValidX25519PublicKey(valid.publicKeyDerB64)).toBe(true);
    expect(isValidX25519PublicKey(`${valid.publicKeyDerB64} `)).toBe(false);
    expect(isValidX25519PublicKey(valid.publicKeyDerB64.replace(/=$/, ""))).toBe(false);
    // Review #8: 60-char non-canonical base64 (exact same 44-byte DER when decoded, non-zero trailing pad bits)
    // and 60-char URL-safe base64 MUST be rejected (kills mutations that delete canonical base64 check).
    const b64Chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const lastDataChar = valid.publicKeyDerB64[58]!;
    const flippedIdx = b64Chars.indexOf(lastDataChar) ^ 1; // flips low unused padding bit of 44-byte encoding
    const nonCanonical60 = `${valid.publicKeyDerB64.slice(0, 58)}${b64Chars[flippedIdx]!}=`;
    expect(nonCanonical60.length).toBe(60);
    expect(Buffer.from(nonCanonical60, "base64").equals(Buffer.from(valid.publicKeyDerB64, "base64"))).toBe(true);
    expect(isValidX25519PublicKey(nonCanonical60)).toBe(false);
    const urlSafe60 = `${valid.publicKeyDerB64.slice(0, 10).replace(/[+/]/g, "-").slice(0, 9)}-${valid.publicKeyDerB64.slice(10)}`;
    expect(urlSafe60.length).toBe(60);
    expect(isValidX25519PublicKey(urlSafe60)).toBe(false);

    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", INSTALLER, 77, "Acme");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4 });
    f.addNode("vps-1", 4, 8, 2);
    await f.hook(workflowJob("queued", { jobId: 8301, priv: true }));
    await f.pump.tick();
    const bootToken = f.vpsStarts[0]!.input.bootToken;

    const res = await f.vpsReq("POST", "/internal/vps/bootstrap", { nodeId: "vps-1", bootToken, pubkey: zeroB64 });
    expect(res.status).toBe(400);
    expect(f.mintedForRuns).toEqual([]); // jitConfig was NEVER called, no runner leaked
  });

  test("CP-B4: slow Sponsor boot does not block paid VPS start in overlapping tick, and VPS 5xx does not block Sponsor start", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", 7001, 77, "PaidOrg");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4 });
    f.addUser("free@test.dev", 7002, 88, "FreeOrg");
    f.addNode("vps-a", 8, 16, 2);

    // Block Sponsor startRunnerJob on a manual gate
    let fbStartedResolve!: () => void;
    const fbStarted = new Promise<void>((r) => { fbStartedResolve = r; });
    let releaseFb!: () => void;
    const fbGate = new Promise<void>((r) => { releaseFb = r; });
    const origStart = f.buyer.startRunnerJob;
    f.buyer.startRunnerJob = async (input) => {
      fbStartedResolve();
      await fbGate;
      return origStart(input);
    };

    await f.hook(workflowJob("queued", { jobId: 8401, repoId: 60, name: "FreeOrg/pub", install: 88, priv: false }));
    const tick1 = f.pump.tick();
    await fbStarted;

    // While tick1 is stuck in start-sponsor, queue a paid VPS job and run tick2
    await f.hook(workflowJob("queued", { jobId: 8402, repoId: 50, name: "PaidOrg/mono", install: 77, priv: true }));
    await f.pump.tick();
    expect(f.vpsStarts).toHaveLength(1);

    releaseFb();
    await tick1;
    expect(f.sponsorStarts).toHaveLength(1);
  });

  test("CP-B5 & CP-B6: draining node stays polled while busy; unhealthy ok=false immediately blocks new assignments; dead node respects GitHub 422 and completed", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", 7001, 77, "PaidOrg");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4 });
    f.addNode("vps-drain", 8, 16, 2);

    const q1 = await f.hook(workflowJob("queued", { jobId: 8501, repoId: 50, name: "PaidOrg/mono", install: 77 }));
    const run1 = (q1.body as { runId: string }).runId;
    await f.pump.tick();
    await f.hook(workflowJob("in_progress", { jobId: 8501, repoId: 50, name: "PaidOrg/mono", install: 77, runner: runnerName(run1) }));

    // Drain node (enabled=false): active job must STILL be polled and NOT killed after 90s!
    f.vps.nodes.upsert({ id: "vps-drain", url: "https://vps-drain.internal:9100", totalVcpu: 8, totalMemGib: 16, reservedMemGib: 2, enabled: false });
    f.advance(VPS_HEARTBEAT_TTL_MS + 10_000);
    await f.pump.tick();
    expect(f.db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(run1)?.status).toBe("running");

    // CP-B6: ok=false with swapOff=false immediately clears swap_off/healthy in DB (no 90s window)
    f.addNode("vps-swap", 8, 16, 2);
    f.vpsHealth.set("vps-swap", () => ({ ok: false, totalVcpu: 8, totalMemGib: 16, reservedMemGib: 2, swapOff: false, activeJobs: 0 }));
    f.advance(20_000);
    await f.vps.pollHeartbeats();
    const swapNode = f.vps.nodes.get("vps-swap")!;
    expect(swapNode.swapOff).toBe(false);
    expect(swapNode.healthy).toBe(false);
    expect(f.vps.pickNode({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "busy" });

    // CP-B5: dead node whose job already completed on GitHub preserves passed status (not overwritten with error)
    f.vpsHealth.set("vps-drain", () => new Error("ECONNREFUSED"));
    f.ghJobs.set(8501, { status: "completed", conclusion: "success", runnerName: runnerName(run1) });
    f.advance(VPS_HEARTBEAT_TTL_MS + 5_000);
    await f.pump.tick();
    const r1After = f.db.query<{ status: string; close_reason: string | null; seconds: number }, [string]>(
      "SELECT r.status, o.close_reason, o.seconds FROM runs r JOIN sponsor_orders o ON o.run_id = r.id WHERE r.id = ?",
    ).get(run1)!;
    // B5: elapsed fallback bills the 215s runtime rather than 0 when running seconds were never observed.
    expect(r1After).toEqual({ status: "passed", close_reason: null, seconds: 215 });
  });

  test("CP-B5 (422 busy): dead VPS node with GitHub 422 busy runner does NOT double-order", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", 7001, 77, "PaidOrg");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4 });
    f.addNode("vps-1", 8, 16, 2);
    f.addNode("vps-2", 8, 16, 2);
    f.vps.nodes.upsert({ id: "vps-2", url: "https://vps-2.internal:9100", totalVcpu: 8, totalMemGib: 16, reservedMemGib: 2, enabled: false, swapOff: true });

    const q = await f.hook(workflowJob("queued", { jobId: 8510, repoId: 50, name: "PaidOrg/mono", install: 77 }));
    const runId = (q.body as { runId: string }).runId;
    await f.pump.tick();
    f.db.run("UPDATE sponsor_orders SET gh_runner = 777 WHERE run_id = ?", [runId]);
    f.vps.nodes.upsert({ id: "vps-2", url: "https://vps-2.internal:9100", totalVcpu: 8, totalMemGib: 16, reservedMemGib: 2, enabled: true, swapOff: true });
    f.vpsHealth.set("vps-1", () => new Error("partition"));
    f.ghJobs.set(8510, { status: "in_progress", conclusion: null, runnerName: runnerName(runId), runnerId: 777 });

    // Override deleteRunner to return 422 (runner busy on GitHub despite control-plane partition)
    const pumpWith422 = new JitPump(f.ledger, {
      github: {
        job: async (_t, id) => f.ghJobs.get(id) ?? { status: "queued", conclusion: null },
        jitConfig: async () => ({ runnerId: 778, encoded: SECRET_JIT }),
        deleteRunner: async () => { throw new GitHubError("runner is busy", 422); },
        isAdmin: async () => true,
      },
      buyer: f.buyer,
      vps: f.vps,
      stopped: () => false,
      log: (m) => f.logs.push(m),
    }, () => 1_800_000_000_000 + VPS_HEARTBEAT_TTL_MS + 5_000);
    f.advance(VPS_HEARTBEAT_TTL_MS + 5_000);
    await pumpWith422.tick();

    // Must promote to running and NOT re-order onto vps-2!
    expect(f.db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(runId)?.status).toBe("running");
    expect(f.vpsStarts.some((s) => s.nodeId === "vps-2")).toBe(false);
  });

  test("CP-B5 (in_progress swap & null runnerName): sibling pickup swaps and requeues sibling job onto healthy node without stranding; null runnerName defers without double-order", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", 7001, 77, "PaidOrg");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4 });
    f.addNode("vps-1", 8, 16, 2);
    f.addNode("vps-2", 8, 16, 2);

    // Put job 8521 on vps-1 and job 8522 on vps-2
    const q1 = await f.hook(workflowJob("queued", { jobId: 8521, repoId: 50, name: "PaidOrg/mono", install: 77 }));
    const run1 = (q1.body as { runId: string }).runId;
    const q2 = await f.hook(workflowJob("queued", { jobId: 8522, repoId: 50, name: "PaidOrg/mono", install: 77 }));
    const run2 = (q2.body as { runId: string }).runId;
    await f.pump.tick();
    expect(f.vpsStarts).toHaveLength(2);
    const nodeOf = (id: string) => f.db.query<{ vps_node: string }, [string]>("SELECT vps_node FROM sponsor_orders WHERE run_id = ?").get(id)!.vps_node;
    const deadRun = nodeOf(run1) === "vps-1" ? run1 : run2;
    const healthyRun = deadRun === run1 ? run2 : run1;
    const deadJobId = f.db.query<{ gh_job_id: number }, [string]>("SELECT gh_job_id FROM runs WHERE id = ?").get(deadRun)!.gh_job_id;
    const siblingJobId = f.db.query<{ gh_job_id: number }, [string]>("SELECT gh_job_id FROM runs WHERE id = ?").get(healthyRun)!.gh_job_id;

    // 1) First, vps-1 dies while GitHub says in_progress with runnerName=null -> must defer (no double-order, no closed order!)
    f.vpsHealth.set("vps-1", () => new Error("ECONNREFUSED"));
    f.ghJobs.set(deadJobId, { status: "in_progress", conclusion: null, runnerName: null });
    f.advance(VPS_HEARTBEAT_TTL_MS + 5_000);
    await f.pump.tick();
    expect(f.db.query<{ status: string; finished_at: number | null }, [string]>("SELECT r.status, o.finished_at FROM runs r JOIN sponsor_orders o ON o.run_id = r.id WHERE r.id = ?").get(deadRun))
      .toEqual({ status: "queued", finished_at: null });
    expect(f.vpsStarts).toHaveLength(2); // zero double-order

    // 2) Now GitHub populates runnerName = healthyRun's runner (sibling on vps-2 picked up deadJobId!).
    //    handleDeadVpsNodes must swap deadJobId -> healthyRun (running on vps-2), close deadRun's dead order as error/machine-died,
    //    AND re-queue siblingJobId onto healthy vps-2 so siblingJobId is NEVER stranded!
    f.ghJobs.set(deadJobId, { status: "in_progress", conclusion: null, runnerName: runnerName(healthyRun) });
    f.ghJobs.set(siblingJobId, { status: "queued", conclusion: null });
    await f.pump.tick();

    // healthyRun now owns deadJobId and is running on vps-2 with an open order
    expect(f.db.query<{ status: string; gh_job_id: number; vps_node: string; finished_at: number | null }, [string]>(
      "SELECT r.status, r.gh_job_id, o.vps_node, o.finished_at FROM runs r JOIN sponsor_orders o ON o.run_id = r.id WHERE r.id = ?",
    ).get(healthyRun)).toEqual({ status: "running", gh_job_id: deadJobId, vps_node: "vps-2", finished_at: null });

    // deadRun is closed as unstarted (never left queued with a closed order, and does not burn deadMachineFree quota, N-3!)
    expect(f.db.query<{ status: string; close_reason: string; finished_at: number | null }, [string]>(
      "SELECT r.status, o.close_reason, o.finished_at FROM runs r JOIN sponsor_orders o ON o.run_id = r.id WHERE r.id = ?",
    ).get(deadRun)).toMatchObject({ status: "error", close_reason: "unstarted" });

    // siblingJobId was re-queued into a fresh run and started on healthy vps-2!
    const freshSibling = f.db.query<{ id: string; status: string; vps_node: string | null; finished_at: number | null }, [number]>(
      "SELECT r.id, r.status, o.vps_node, o.finished_at FROM runs r LEFT JOIN sponsor_orders o ON o.run_id = r.id WHERE r.gh_job_id = ?",
    ).get(siblingJobId)!;
    expect(freshSibling.id).not.toBe(deadRun);
    expect(freshSibling.status).toBe("queued");
    expect(freshSibling.vps_node).toBe("vps-2");
    expect(freshSibling.finished_at).toBeNull();
  });

  test("CP-B7: VPS orders lock rate at reservation time and preserve reserved budget when settled with j=null", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid@test.dev", 7001, 77, "PaidOrg");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    f.addNode("vps-1", 8, 16, 2);

    const q1 = await f.hook(workflowJob("queued", { jobId: 8701, repoId: 50, name: "PaidOrg/mono", install: 77 }));
    const r1 = (q1.body as { runId: string }).runId;
    const q2 = await f.hook(workflowJob("queued", { jobId: 8702, repoId: 50, name: "PaidOrg/mono", install: 77 }));
    const r2 = (q2.body as { runId: string }).runId;
    await f.pump.tick();

    // Change plan rate mid-flight from 10 -> 999 uUSD/s
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 999 });

    // Settle r1 with terminal job (100s) -> must bill at locked rate 10 (1000 uUSD), NOT 99900!
    const t1 = f.ledger.active().find((t) => t.id === r1)!;
    f.ledger.settle(t1, { id: "vps_job_00000001", ref: r1, status: "done", runner: "VPS-vps-1", start: 1_800_000_000_000, end: 1_800_000_100_000, seconds: 100, charged: 0, rate: null, providerListing: true, noCharge: false });
    expect(f.db.query<{ charged_uusd: number }, [string]>("SELECT charged_uusd FROM sponsor_orders WHERE run_id = ?").get(r1)?.charged_uusd).toBe(1000);

    // Settle r2 with j=null (uncertain/lost stop) -> C-2: VPS orders settle to concrete charged_uusd (observed seconds * locked rate), never NULL holding 108,600 reservation!
    const t2 = f.ledger.active().find((t) => t.id === r2)!;
    f.ledger.observe(t2, { id: t2.order_id!, ref: r2, status: "running", runner: "VPS-vps-1", start: 1_800_000_000_000, end: null, seconds: 50, charged: 0, rate: null, providerListing: true, noCharge: false });
    f.ledger.settle(t2, null, false);
    expect(f.db.query<{ charged_uusd: number | null }, [string]>("SELECT charged_uusd FROM sponsor_orders WHERE run_id = ?").get(r2)?.charged_uusd).toBe(500);
    expect(f.plans.dailyVpsSpend(paidUser)).toBe(1500);
  });

  test("CP-B8: paid VPS runs are isolated from free credit refusal, spentSql, and heldMsSql", async () => {
    const db = openDb(":memory:");
    dbs.push(db);
    let time = 1_800_000_000_000;
    const now = () => time;
    const strictConfig = { ...baseConfig, credits: creditPolicy({ OPENCI_CREDIT_REFUSE: "0" }) };
    const store = new Store(db, strictConfig, now);
    const jitStore = new JitStore(db, store, strictConfig, now);
    const ledger = new JitLedger(db, store, jitStore, now);
    const plans = new AccountPlans(db, now);

    const userId = store.upsertUser("paid-debt@test.dev", 9001);
    db.run("INSERT INTO runner_installs(id, org, sender_id, created_at, personal, private_ok) VALUES (99, 'DebtPaidOrg', 9001, 1, 0, 1)");
    // Give the user negative free credit balance (-500 <= refuse 0) via an old sponsor order
    db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (91, 'DebtPaidOrg/old', 0, 'main', 1)");
    db.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, finished_at, source) VALUES ('old-fb', 91, 'DebtPaidOrg/old', ?, ?, 'passed', 1, 2, 'jit')", [SHA, userId]);
    db.run("INSERT INTO sponsor_orders(run_id, state, requested_at, started_at, finished_at, seconds, backend) VALUES ('old-fb', 'closed', 1, 1, 2, 500, 'sponsor')");
    expect(store.credit(userId).standing).toBe("refused");

    // Upgrade account to paid -> webhook intake and parallel VPS starts must NOT be refused by free credits!
    plans.set(userId, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 10_000_000, rateUusdPerSec: 1 });
    const q1 = jitStore.webhook(workflowJob("queued", { jobId: 8801, repoId: 91, name: "DebtPaidOrg/old", install: 99, priv: true }), "del-b8-1", false);
    time += 1000;
    const q2 = jitStore.webhook(workflowJob("queued", { jobId: 8802, repoId: 91, name: "DebtPaidOrg/old", install: 99, priv: true }), "del-b8-2", false);
    expect(q1.refused).toBeUndefined();
    expect(q2.refused).toBeUndefined();

    const nodes = new VpsNodes(db, now);
    nodes.upsert({ id: "vps-1", url: "https://vps-1.internal:9100", totalVcpu: 8, totalMemGib: 16, reservedMemGib: 2, swapOff: true });
    nodes.recordHeartbeat("vps-1", { swapOff: true });

    const t1 = ledger.nextPaid(new Set(), new Set(), new Set());
    expect(t1?.id).toBe(q1.runId as string);
    const res1 = ledger.reserveVps(t1!, "vps-1", nodes);
    expect(res1).not.toBeNull();
    // 2nd concurrent paid job is also selectable (heldMsSql excludes backend='vps')
    const t2 = ledger.nextPaid(new Set(), new Set(), new Set());
    expect(t2?.id).toBe(q2.runId as string);
    expect(db.query<{ held: number }, { now: number }>(`SELECT ${heldMsSql(String(userId))} AS held`).get({ now: time })!.held).toBe(0);

    // Completed VPS order seconds never pollute free credit spentSql
    ledger.settle(res1!, { id: "vps_job_00000099", ref: res1!.id, status: "done", runner: "VPS-vps-1", start: time, end: time + 300_000, seconds: 300, charged: 0, rate: null, providerListing: true, noCharge: false });
    expect(account(db, userId, strictConfig.credits).spent).toBe(500); // still only old-fb, not +300
  });

  test("PR #680 consistency: prepareVpsStart enforces private repo consent if repo turned private before VM start", async () => {
    const f = makeFixture();
    // Install created WITHOUT private_ok (new install)
    const paidUser = f.addUser("paid-new@test.dev", 7010, 78, "NewPaidOrg", false, false);
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4 });
    f.addNode("vps-1", 8, 16, 2);

    // Job queued while public, then repo becomes private before start without admin consent
    const q = await f.hook(workflowJob("queued", { jobId: 8901, repoId: 59, name: "NewPaidOrg/app", install: 78, priv: false }));
    const runId = (q.body as { runId: string }).runId;
    f.ghJobs.set(8901, { status: "queued", conclusion: null, private: true } as unknown as { status: string; conclusion: null });
    await f.pump.tick();

    expect(f.vpsStarts).toHaveLength(0);
    expect(f.db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(runId)?.status).toBe("error");
  });

  test("Review #1 & N-1: unstarted VPS orders settle free (0s/0) while executed VPS orders (timeout, missed completed webhook, missed in_progress+cancelled) are billed normally", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid-free@test.dev", 7011, 79, "FreeCheckOrg");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    f.addNode("vps-1", 16, 32, 2);

    // Case 1: Pre-bootstrap VM failure (start=null) settles 0s / 0 uUSD
    const q1 = await f.hook(workflowJob("queued", { jobId: 9101, repoId: 61, name: "FreeCheckOrg/a", install: 79 }));
    const r1 = (q1.body as { runId: string }).runId;
    await f.pump.tick();
    const job1Id = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r1)!.order_id;
    const vm1 = f.vpsJobs.get("vps-1")!.get(job1Id)!;
    vm1.status = "failed";
    vm1.start = null;
    vm1.seconds = 0;
    vm1.end = 1_800_000_030_000;
    f.advance(30_000);
    await f.pump.tick();
    const o1 = f.db.query<{ seconds: number; charged_uusd: number; state: string }, [string]>(
      "SELECT seconds, charged_uusd, state FROM sponsor_orders WHERE run_id = ?",
    ).get(r1)!;
    expect(o1).toEqual({ seconds: 0, charged_uusd: 0, state: "closed" });

    // Case 2: VM stays running 301s without picking up queued job -> replaced (close_reason='unstarted'), stopped & settled 0s / 0 uUSD
    const q2 = await f.hook(workflowJob("queued", { jobId: 9102, repoId: 62, name: "FreeCheckOrg/b", install: 79 }));
    const r2 = (q2.body as { runId: string }).runId;
    await f.pump.tick();
    const job2Id = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r2)!.order_id;
    const vm2 = f.vpsJobs.get("vps-1")!.get(job2Id)!;
    vm2.seconds = 301;
    f.advance(301_000);
    await f.pump.tick();
    await f.pump.tick();
    await f.pump.tick();
    const o2 = f.db.query<{ seconds: number; charged_uusd: number; state: string; close_reason: string | null }, [string]>(
      "SELECT seconds, charged_uusd, state, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r2)!;
    expect(o2).toEqual({ seconds: 0, charged_uusd: 0, state: "closed", close_reason: "unstarted" });

    // N-1a: Job actually ran 3600s, completed webhook missed (run closed error with tests_ran=0) -> MUST still bill 3600s / 36000 uUSD!
    const q3 = await f.hook(workflowJob("queued", { jobId: 9103, repoId: 65, name: "FreeCheckOrg/c", install: 79 }));
    const r3 = (q3.body as { runId: string }).runId;
    await f.pump.tick();
    const job3Id = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r3)!.order_id;
    await f.hook(workflowJob("in_progress", { jobId: 9103, repoId: 65, name: "FreeCheckOrg/c", install: 79, runner: runnerName(r3) }));
    const vm3 = f.vpsJobs.get("vps-1")!.get(job3Id)!;
    vm3.status = "done";
    vm3.seconds = 3600;
    vm3.end = f.now() + 3_600_000;
    f.ghJobs.set(9103, { status: "in_progress", conclusion: null, runnerName: runnerName(r3) });
    f.advance(3_600_000);
    await f.pump.tick();
    f.advance(120_000);
    await f.pump.tick();
    const o3 = f.db.query<{ seconds: number; charged_uusd: number; state: string }, [string]>(
      "SELECT seconds, charged_uusd, state FROM sponsor_orders WHERE run_id = ?",
    ).get(r3)!;
    expect(o3).toEqual({ seconds: 3600, charged_uusd: 36_000, state: "closed" });

    // N-1b: Job actually ran 60s, in_progress webhook missed, completed(cancelled) on our runner -> MUST bill 60s / 600 uUSD!
    const q4 = await f.hook(workflowJob("queued", { jobId: 9104, repoId: 66, name: "FreeCheckOrg/d", install: 79 }));
    const r4 = (q4.body as { runId: string }).runId;
    await f.pump.tick();
    const job4Id = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r4)!.order_id;
    await f.hook(workflowJob("completed", { jobId: 9104, repoId: 66, name: "FreeCheckOrg/d", install: 79, runner: runnerName(r4), conclusion: "cancelled" }));
    const vm4 = f.vpsJobs.get("vps-1")!.get(job4Id)!;
    vm4.status = "done";
    vm4.seconds = 60;
    vm4.end = f.now() + 60_000;
    f.advance(60_000);
    await f.pump.tick();
    const o4 = f.db.query<{ seconds: number; charged_uusd: number; state: string }, [string]>(
      "SELECT seconds, charged_uusd, state FROM sponsor_orders WHERE run_id = ?",
    ).get(r4)!;
    expect(o4).toEqual({ seconds: 60, charged_uusd: 600, state: "closed" });
  });

  test("Review #3, N-2, N-3, N-9: agent 404 re-orders both queued and running-returned-to-queued jobs, bills completed jobs, and queued 404 does not burn deadMachineFree quota", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("paid-restart@test.dev", 7012, 80, "RestartOrg");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    f.addNode("vps-1", 16, 32, 2);

    const q1 = await f.hook(workflowJob("queued", { jobId: 9201, repoId: 63, name: "RestartOrg/a", install: 80 }));
    const r1 = (q1.body as { runId: string }).runId;
    const q2 = await f.hook(workflowJob("queued", { jobId: 9202, repoId: 64, name: "RestartOrg/b", install: 80 }));
    const r2 = (q2.body as { runId: string }).runId;
    const q3 = await f.hook(workflowJob("queued", { jobId: 9203, repoId: 67, name: "RestartOrg/c", install: 80 }));
    const r3 = (q3.body as { runId: string }).runId;
    await f.pump.tick();
    expect(f.vpsStarts).toHaveLength(3);

    // r2 is running on GitHub; r3 ran 120s and completed on GitHub; r1 stayed queued.
    await f.hook(workflowJob("in_progress", { jobId: 9202, repoId: 64, name: "RestartOrg/b", install: 80, runner: runnerName(r2) }));
    await f.hook(workflowJob("in_progress", { jobId: 9203, repoId: 67, name: "RestartOrg/c", install: 80, runner: runnerName(r3) }));
    const job3Id = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r3)!.order_id;
    f.vpsJobs.get("vps-1")!.get(job3Id)!.seconds = 120;
    await f.pump.tick(); // observe 120s on r3 before agent restart
    await f.hook(workflowJob("completed", { jobId: 9203, repoId: 67, name: "RestartOrg/c", install: 80, runner: runnerName(r3), conclusion: "success" }));

    // Simulate vps-agent restart (in-memory map cleared -> 404, heartbeat healthy).
    // GitHub returned both r1 and r2 to queued; r3 is completed.
    f.vpsJobs.get("vps-1")!.clear();
    f.ghJobs.set(9201, { status: "queued", conclusion: null });
    f.ghJobs.set(9202, { status: "queued", conclusion: null });
    f.ghJobs.set(9203, { status: "completed", conclusion: "success", runnerName: runnerName(r3) });

    await f.pump.tick();

    // N-3: queued r1 closed with close_reason='unstarted' (NOT machine-died, so 2/day deadMachineFree quota is untouched!)
    const o1 = f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r1)!;
    expect(o1).toEqual({ state: "closed", seconds: 0, charged_uusd: 0, close_reason: "unstarted" });

    // N-9: running r2 whose GitHub job returned to queued is closed free AND re-ordered onto vps-1!
    const o2 = f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r2)!;
    expect(o2).toEqual({ state: "closed", seconds: 0, charged_uusd: 0, close_reason: "machine-died" });

    // N-2: completed r3 is billed for its 120s (1200 uUSD), NOT zero-billed as machine-died!
    const o3 = f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r3)!;
    expect(o3).toEqual({ state: "closed", seconds: 120, charged_uusd: 1200, close_reason: null });

    // Both 9201 and 9202 have fresh re-ordered runs on vps-1!
    for (const [jobId, oldId] of [[9201, r1], [9202, r2]] as const) {
      const fresh = f.db.query<{ id: string; status: string; vps_node: string | null }, [number]>(
        "SELECT r.id, r.status, o.vps_node FROM runs r LEFT JOIN sponsor_orders o ON o.run_id = r.id WHERE r.gh_job_id = ?",
      ).get(jobId)!;
      expect(fresh.id).not.toBe(oldId);
      expect(fresh.vps_node).toBe("vps-1");
    }

    // N-3 check: queued 404 (r1) did not consume deadMachineFree; only r2 counted (1 < 2 -> still free)
    expect(f.store.deadMachineFree(paidUser, f.now())).toBe(true);
  });

  test("Review C-1, C-2, C-3, C-4: free plan repoConcurrency=1 enforced, VPS never closes with charged_uusd=NULL, publicized restores activity without leaking private runs, and bootstrap blocks privatized unconsented repo", async () => {
    const f = makeFixture();
    const freeUser = f.addUser("free-c1@test.dev", 7020, 81, "C1FreeOrg");
    const paidUser = f.addUser("paid-c2@test.dev", 7021, 82, "C2PaidOrg");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    f.addNode("vps-1", 8, 16, 2);

    // C-1 & Note: PUT /internal/plans/:userId rejects free tier with repoConcurrency > 1 or maxTimeoutSec > 10800
    const badFree = await f.app.fetch(new Request(`http://openci.test/internal/plans/${freeUser}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${VPS_ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ tier: "free", repoConcurrency: 2 }),
    }));
    expect(badFree.status).toBe(400);
    const badFreeTimeout = await f.app.fetch(new Request(`http://openci.test/internal/plans/${freeUser}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${VPS_ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ tier: "free", maxTimeoutSec: 86_400 }),
    }));
    expect(badFreeTimeout.status).toBe(400);

    // Note: REPO_HAS_ROOM clamps free tier concurrency to 1 even if DB has a legacy row with repo_concurrency > 1
    f.db.run(
      "INSERT INTO account_plans(user_id, tier, repo_concurrency, max_timeout_sec, daily_budget_uusd, rate_uusd_per_sec, updated_at) VALUES (?, 'free', 4, 10800, NULL, 0, 1)",
      [freeUser],
    );
    const qf1 = await f.hook(workflowJob("queued", { jobId: 9291, repoId: 70, name: "C1FreeOrg/app", install: 81 }));
    const qf2 = await f.hook(workflowJob("queued", { jobId: 9292, repoId: 70, name: "C1FreeOrg/app", install: 81 }));
    const rf1 = (qf1.body as { runId: string }).runId;
    const rf2 = (qf2.body as { runId: string }).runId;
    const freePick1 = f.ledger.next(new Set(), new Set(), new Set(), true);
    expect(freePick1).not.toBeNull();
    expect([rf1, rf2]).toContain(freePick1!.id);
    f.ledger.reserve(freePick1!, spendPolicy({}), 100);
    // Second run on the same repo must be blocked by the restricted per-repo 1 limit despite repo_concurrency=4 in DB
    expect(f.ledger.next(new Set(), new Set(), new Set(), true)).toBeNull();
    f.jitStore.close(rf1, "cancelled", "cleanup");
    f.jitStore.close(rf2, "cancelled", "cleanup");
    f.db.run("UPDATE sponsor_orders SET state='closed', finished_at=? WHERE run_id IN (?, ?)", [f.now(), rf1, rf2]);

    // C-2: Overrun stop failing 5x closes VPS order with concrete charged_uusd (seconds * rate), never NULL holding 108,600 reservation
    const qc = await f.hook(workflowJob("queued", { jobId: 9301, repoId: 71, name: "C2PaidOrg/overrun", install: 82 }));
    const rc = (qc.body as { runId: string }).runId;
    await f.pump.tick();
    const jobcId = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(rc)!.order_id;
    await f.hook(workflowJob("in_progress", { jobId: 9301, repoId: 71, name: "C2PaidOrg/overrun", install: 82, runner: runnerName(rc) }));
    f.ghJobs.set(9301, { status: "in_progress", conclusion: null, runnerName: runnerName(rc) });
    const vmc = f.vpsJobs.get("vps-1")!.get(jobcId)!;
    vmc.seconds = 10_800;
    f.advance(10_800_000);
    await f.pump.tick(); // observe 10800s
    // Make stop always fail 5x after overrun deadline
    f.setVpsStopFail(true);
    f.advance(600_000);
    for (let i = 0; i < 6; i++) {
      await f.pump.tick();
      f.advance(60_000);
    }
    f.setVpsStopFail(false);
    const oc = f.db.query<{ state: string; seconds: number; charged_uusd: number | null; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(rc)!;
    expect(oc).toEqual({ state: "closed", seconds: 10_800, charged_uusd: 108_000, close_reason: "overrun" });

    // C-3 / B1: privatized hides existing public activity; publicized + late privatized or late queued(private=true)
    // must NOT permanently hide subsequent new public runs in GET /api/activity while keeping old private runs hidden.
    const actNow = f.now();
    f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, enabled_by, updated_at) VALUES (72, 'C2PaidOrg/vis', 1, 'main', 1, ?, 1)", [paidUser]);
    f.db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, started_at, finished_at, is_private) VALUES ('vis-old-pub', 72, 'C2PaidOrg/vis', ?, 'passed', 1, ?, ?, 0)", [SHA, actNow - 20_000, actNow - 10_000]);
    f.db.run("INSERT INTO sponsor_orders(run_id, state, runner, requested_at, started_at, finished_at, seconds, last_seen, public_until, not_public) VALUES ('vis-old-pub', 'closed', 'Locked-abcdef', ?, ?, ?, 10, ?, ?, 0)", [actNow - 25_000, actNow - 20_000, actNow - 10_000, actNow - 10_000, actNow + 60_000]);
    expect(activity(f.db, actNow).recent.some((r) => r.repo === "C2PaidOrg/vis")).toBe(true);

    const qPub1 = await f.hook(workflowJob("queued", { jobId: 9310, repoId: 72, name: "C2PaidOrg/vis", install: 82, priv: false }));
    expect(qPub1.status).toBe(200);
    await f.hook(
      { action: "privatized", repository: { id: 72, full_name: "C2PaidOrg/vis", private: true }, installation: { id: 82 } },
      false,
      "repository",
    );
    expect(activity(f.db, actNow).recent.some((r) => r.repo === "C2PaidOrg/vis")).toBe(false);
    expect(f.db.query<{ is_private: number }, [string]>("SELECT is_private FROM runs WHERE id = ?").get((qPub1.body as { runId: string }).runId)?.is_private).toBe(1);

    // Publicized arrives, followed by a late redelivered privatized AND a late queued(private=true)
    await f.hook(
      { action: "publicized", repository: { id: 72, full_name: "C2PaidOrg/vis", private: false }, installation: { id: 82 } },
      false,
      "repository",
    );
    await f.hook(
      { action: "privatized", repository: { id: 72, full_name: "C2PaidOrg/vis", private: true }, installation: { id: 82 } },
      false,
      "repository",
    );
    await f.hook(workflowJob("queued", { jobId: 9311, repoId: 72, name: "C2PaidOrg/vis", install: 82, priv: true }));

    // A new public run created afterwards MUST appear in GET /api/activity, while the old private run stays hidden
    f.db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, started_at, finished_at, is_private) VALUES ('vis-new-pub', 72, 'C2PaidOrg/vis', ?, 'passed', ?, ?, ?, 0)", [SHA, actNow - 5_000, actNow - 4_000, actNow - 1_000]);
    f.db.run("INSERT INTO sponsor_orders(run_id, state, runner, requested_at, started_at, finished_at, seconds, last_seen, public_until, not_public) VALUES ('vis-new-pub', 'closed', 'Locked-123456', ?, ?, ?, 3, ?, ?, 0)", [actNow - 5_000, actNow - 4_000, actNow - 1_000, actNow - 1_000, actNow + 60_000]);
    const actAfter = activity(f.db, actNow).recent.filter((r) => r.repo === "C2PaidOrg/vis");
    expect(actAfter.map((r) => r.runner)).toEqual(["Locked-123456"]);

    // C-4: Bootstrap after privatization with private_ok=0 refuses with 403 and does NOT mint jitConfig
    const noConsentUser = f.addUser("noconsent-c4@test.dev", 7022, 83, "NoConsentOrg");
    f.db.query("UPDATE runner_installs SET private_ok = 0 WHERE id = 83").run();
    f.plans.set(noConsentUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    const q4 = await f.hook(workflowJob("queued", { jobId: 9320, repoId: 73, name: "NoConsentOrg/secret", install: 83, priv: false }));
    const r4 = (q4.body as { runId: string }).runId;
    await f.pump.tick();
    const start4 = f.vpsStarts.find((s) => s.input.ref === r4)!;
    expect(start4).toBeDefined();
    // Repo becomes private AFTER VPS VM started, BEFORE guest calls /internal/vps/bootstrap
    await f.hook(
      { action: "privatized", repository: { id: 73, full_name: "NoConsentOrg/secret", private: true }, installation: { id: 83 } },
      false,
      "repository",
    );
    const kp = generateEphemeralKeyPair();
    const beforeMints = f.mintedForRuns.length;
    const bootRes = await f.app.fetch(new Request("http://openci.test/internal/vps/bootstrap", {
      method: "POST",
      headers: { authorization: `Bearer ${VPS_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "vps-1", bootToken: start4.input.bootToken, pubkey: kp.publicKeyDerB64 }),
    }));
    expect(bootRes.status).toBe(403);
    expect(f.mintedForRuns.length).toBe(beforeMints);
  });

  test("Review B2 & post-mint consent check: bootstrap verifies live GitHub visibility (org & personal) and cleans up runner if consent is revoked mid-mint", async () => {
    const f = makeFixture();
    const orgUser = f.addUser("b2-org@test.dev", 7030, 91, "LivePrivOrg", false, false);
    const personalUser = f.addUser("b2-pers@test.dev", 7031, 92, "LivePersUser", true, false);
    const midMintUser = f.addUser("b2-mid@test.dev", 7032, 93, "MidMintOrg", false, true);
    f.plans.set(orgUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    f.plans.set(personalUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    f.plans.set(midMintUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    f.addNode("vps-1", 8, 16, 2);

    // 1. Org repo becomes private on GitHub WITHOUT privatized webhook ever arriving -> bootstrap checks live GitHub and refuses 403
    const q1 = await f.hook(workflowJob("queued", { jobId: 9401, repoId: 81, name: "LivePrivOrg/repo", install: 91, priv: false }));
    const r1 = (q1.body as { runId: string }).runId;
    await f.pump.tick();
    const s1 = f.vpsStarts.find((s) => s.input.ref === r1)!;
    expect(s1).toBeDefined();
    f.ghJobs.set(9401, { status: "queued", conclusion: null, private: true });
    const mintsBefore1 = f.mintedForRuns.length;
    const boot1 = await f.app.fetch(new Request("http://openci.test/internal/vps/bootstrap", {
      method: "POST",
      headers: { authorization: `Bearer ${VPS_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "vps-1", bootToken: s1.input.bootToken, pubkey: generateEphemeralKeyPair().publicKeyDerB64 }),
    }));
    expect(boot1.status).toBe(403);
    expect(f.mintedForRuns.length).toBe(mintsBefore1);

    // 2. Personal install: privatized webhook is processed (not ignored), and bootstrap also blocks live GitHub private=true without webhook
    const q2 = await f.hook(workflowJob("queued", { jobId: 9402, repoId: 82, name: "LivePersUser/repo", install: 92, priv: false, ownerType: "User" }), true);
    const r2 = (q2.body as { runId: string }).runId;
    await f.pump.tick();
    const s2 = f.vpsStarts.find((s) => s.input.ref === r2)!;
    expect(s2).toBeDefined();
    f.ghJobs.set(9402, { status: "queued", conclusion: null, private: true });
    const mintsBefore2 = f.mintedForRuns.length;
    const boot2 = await f.app.fetch(new Request("http://openci.test/internal/vps/bootstrap", {
      method: "POST",
      headers: { authorization: `Bearer ${VPS_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "vps-1", bootToken: s2.input.bootToken, pubkey: generateEphemeralKeyPair().publicKeyDerB64 }),
    }));
    expect(boot2.status).toBe(403);
    expect(f.mintedForRuns.length).toBe(mintsBefore2);

    const persPrivHook = await f.hook(
      { action: "privatized", repository: { id: 82, full_name: "LivePersUser/repo", private: true }, installation: { id: 92 } },
      true,
      "repository",
    );
    expect(persPrivHook.status).toBe(200);
    expect(persPrivHook.body).toEqual({ privatized: true });

    // 3. Post-mint consent check: consent revoked while jitConfig is in flight -> 403 and minted runner is deleted
    const q3 = await f.hook(workflowJob("queued", { jobId: 9403, repoId: 83, name: "MidMintOrg/secret", install: 93, priv: true }));
    const r3 = (q3.body as { runId: string }).runId;
    await f.pump.tick();
    const s3 = f.vpsStarts.find((s) => s.input.ref === r3)!;
    expect(s3).toBeDefined();
    f.ghJobs.set(9403, { status: "queued", conclusion: null, private: true });
    let releaseMint!: () => void;
    let enteredMint!: () => void;
    const mintEntered = new Promise<void>((r) => { enteredMint = r; });
    const mintGate = new Promise<void>((r) => { releaseMint = r; });
    f.setJitGate(async () => { enteredMint(); await mintGate; });
    const deletedBefore = f.deletedRunners.length;
    const boot3Pending = f.app.fetch(new Request("http://openci.test/internal/vps/bootstrap", {
      method: "POST",
      headers: { authorization: `Bearer ${VPS_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "vps-1", bootToken: s3.input.bootToken, pubkey: generateEphemeralKeyPair().publicKeyDerB64 }),
    }));
    await mintEntered;
    f.db.run("UPDATE runner_installs SET private_ok = 0 WHERE id = 93");
    releaseMint();
    f.setJitGate(null);
    const boot3 = await boot3Pending;
    expect(boot3.status).toBe(403);
    expect(f.deletedRunners.length).toBe(deletedBefore + 1);
  });

  test("Review B5: completed VPS job whose running seconds were never observed is billed from GitHub job timestamps or elapsed fallback", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("b5-paid@test.dev", 7040, 94, "B5Org");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    f.addNode("vps-1", 8, 16, 2);

    // Case 1: Job starts and completes between two ticks (sponsor_orders.seconds stays NULL), agent returns 404,
    // and GitHub reports startedAt/completedAt spanning 35 seconds -> billed 35s * 10 = 350 uUSD.
    const q1 = await f.hook(workflowJob("queued", { jobId: 9501, repoId: 84, name: "B5Org/fast", install: 94 }));
    const r1 = (q1.body as { runId: string }).runId;
    await f.pump.tick();
    const job1 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r1)!.order_id;
    // Simulate agent having never reported running seconds (seconds=NULL) before vanishing (404)
    f.db.run("UPDATE sponsor_orders SET seconds = NULL, started_at = NULL WHERE run_id = ?", [r1]);
    f.vpsJobs.get("vps-1")!.delete(job1);
    const ghStart = f.now() + 2_000;
    const ghEnd = ghStart + 35_000;
    f.advance(40_000);
    f.ghJobs.set(9501, { status: "completed", conclusion: "success", runnerName: runnerName(r1), startedAt: ghStart, completedAt: ghEnd });
    await f.pump.tick();
    const o1 = f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r1)!;
    expect(o1).toEqual({ state: "closed", seconds: 35, charged_uusd: 350, close_reason: null });

    // Case 2: Running job (in_progress recorded runs.started_at) completes with seconds=NULL and 404,
    // GitHub omits timestamps -> falls back to runs.started_at..now (20s -> 200 uUSD).
    const q2 = await f.hook(workflowJob("queued", { jobId: 9502, repoId: 85, name: "B5Org/notime", install: 94 }));
    const r2 = (q2.body as { runId: string }).runId;
    await f.pump.tick();
    const job2 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r2)!.order_id;
    await f.hook(workflowJob("in_progress", { jobId: 9502, repoId: 85, name: "B5Org/notime", install: 94, runner: runnerName(r2) }));
    f.db.run("UPDATE sponsor_orders SET seconds = NULL, started_at = NULL WHERE run_id = ?", [r2]);
    f.vpsJobs.get("vps-1")!.delete(job2);
    f.advance(20_000);
    f.ghJobs.set(9502, { status: "completed", conclusion: "success", runnerName: runnerName(r2) });
    await f.pump.tick();
    const o2 = f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r2)!;
    expect(o2).toEqual({ state: "closed", seconds: 20, charged_uusd: 200, close_reason: null });
  });

  test("Review B6: unstarted orders and waiting time are never billed, and refresh reloads run_finished for exact duration", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("b6-paid@test.dev", 7050, 95, "B6Org");
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    f.addNode("vps-1", 8, 16, 2);

    // 1. Cancelled before start: completed webhook closes run as cancelled/unstarted, then agent 404 + GitHub completed
    //    must STILL settle as unstarted (0s / 0 uUSD), never charging dailyVpsSpend.
    const q1 = await f.hook(workflowJob("queued", { jobId: 9601, repoId: 86, name: "B6Org/cancel", install: 95 }));
    const r1 = (q1.body as { runId: string }).runId;
    await f.pump.tick();
    const job1 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r1)!.order_id;
    f.db.run("UPDATE sponsor_orders SET seconds = NULL, started_at = NULL WHERE run_id = ?", [r1]);
    await f.hook(workflowJob("completed", { jobId: 9601, repoId: 86, name: "B6Org/cancel", install: 95, conclusion: "cancelled" }));
    f.vpsJobs.get("vps-1")!.delete(job1);
    const tStart1 = f.now();
    f.advance(40_000);
    f.ghJobs.set(9601, { status: "completed", conclusion: "cancelled", startedAt: tStart1, completedAt: tStart1 + 13_000 });
    await f.pump.tick();
    const o1 = f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r1)!;
    expect(o1).toEqual({ state: "closed", seconds: 0, charged_uusd: 0, close_reason: "unstarted" });
    expect(f.plans.dailyVpsSpend(paidUser, f.now())).toBe(0);

    // 2. Queued job (no execution start timestamp) with agent 404 + GitHub completed without timestamps
    //    must NOT bill pre-start waiting time from requested_at (0s / 0 uUSD).
    const q2 = await f.hook(workflowJob("queued", { jobId: 9602, repoId: 87, name: "B6Org/wait", install: 95 }));
    const r2 = (q2.body as { runId: string }).runId;
    await f.pump.tick();
    const job2 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r2)!.order_id;
    f.db.run("UPDATE sponsor_orders SET seconds = NULL, started_at = NULL WHERE run_id = ?", [r2]);
    f.vpsJobs.get("vps-1")!.delete(job2);
    f.advance(40_000);
    f.ghJobs.set(9602, { status: "completed", conclusion: "success", runnerName: runnerName(r2) });
    await f.pump.tick();
    const o2 = f.db.query<{ state: string; seconds: number; charged_uusd: number }, [string]>(
      "SELECT state, seconds, charged_uusd FROM sponsor_orders WHERE run_id = ?",
    ).get(r2)!;
    expect(o2).toEqual({ state: "closed", seconds: 0, charged_uusd: 0 });
    expect(f.plans.dailyVpsSpend(paidUser, f.now())).toBe(0);

    // 3. Running 5s job completes via webhook (setting runs.finished_at = start + 5s) before 404 reconciliation at t = start + 8s
    //    when GitHub job lookup returns null -> refresh() reloads run_finished so it bills 5s (50 uUSD), not 8s (80 uUSD).
    const q3 = await f.hook(workflowJob("queued", { jobId: 9603, repoId: 88, name: "B6Org/exact5", install: 95 }));
    const r3 = (q3.body as { runId: string }).runId;
    await f.pump.tick();
    const job3 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r3)!.order_id;
    await f.hook(workflowJob("in_progress", { jobId: 9603, repoId: 88, name: "B6Org/exact5", install: 95, runner: runnerName(r3) }));
    f.db.run("UPDATE sponsor_orders SET seconds = NULL, started_at = NULL WHERE run_id = ?", [r3]);
    f.advance(5_000);
    await f.hook(workflowJob("completed", { jobId: 9603, repoId: 88, name: "B6Org/exact5", install: 95, runner: runnerName(r3), conclusion: "success" }));
    f.vpsJobs.get("vps-1")!.delete(job3);
    f.advance(3_000);
    // Return 404/null from GitHub lookup by deleting from ghJobs and overriding with null lookup behavior via custom hook
    const origJob = (f.pump as unknown as { partners: { github: { job: (t: unknown, id: number) => Promise<unknown> } } }).partners.github.job;
    (f.pump as unknown as { partners: { github: { job: (t: unknown, id: number) => Promise<unknown> } } }).partners.github.job = async (_t, id) =>
      id === 9603 ? null : origJob(_t, id);
    try {
      await f.pump.tick();
    } finally {
      (f.pump as unknown as { partners: { github: { job: (t: unknown, id: number) => Promise<unknown> } } }).partners.github.job = origJob;
    }
    const o3 = f.db.query<{ state: string; seconds: number; charged_uusd: number }, [string]>(
      "SELECT state, seconds, charged_uusd FROM sponsor_orders WHERE run_id = ?",
    ).get(r3)!;
    expect(o3).toEqual({ state: "closed", seconds: 5, charged_uusd: 50 });
  });

  test("Review B7: queued(private=true) without privatized webhook immediately hides prior public activity while preserving B1", async () => {
    const f = makeFixture();
    const user = f.addUser("b7-user@test.dev", 7060, 96, "B7Org");
    const actNow = f.now();
    f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, enabled_by, updated_at) VALUES (89, 'B7Org/pubvis', 1, 'main', 1, ?, 1)", [user]);
    f.db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, started_at, finished_at, is_private) VALUES ('b7-old-pub', 89, 'B7Org/pubvis', ?, 'passed', 1, ?, ?, 0)", [SHA, actNow - 20_000, actNow - 10_000]);
    f.db.run("INSERT INTO sponsor_orders(run_id, state, runner, requested_at, started_at, finished_at, seconds, last_seen, public_until, not_public) VALUES ('b7-old-pub', 'closed', 'Locked-abcdef', ?, ?, ?, 10, ?, ?, 0)", [actNow - 25_000, actNow - 20_000, actNow - 10_000, actNow - 10_000, actNow + 60_000]);
    expect(activity(f.db, actNow).recent.some((r) => r.repo === "B7Org/pubvis")).toBe(true);

    // Private job arrives WITHOUT any repository.privatized webhook -> existing public activity is revoked immediately (B7)
    const qp = await f.hook(workflowJob("queued", { jobId: 9701, repoId: 89, name: "B7Org/pubvis", install: 96, priv: true }));
    expect(qp.status).toBe(200);
    expect(activity(f.db, actNow).recent.some((r) => r.repo === "B7Org/pubvis")).toBe(false);

    // A later new public run on the repo still shows up in GET /api/activity (B1 remains fixed)
    f.db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, started_at, finished_at, is_private) VALUES ('b7-new-pub', 89, 'B7Org/pubvis', ?, 'passed', ?, ?, ?, 0)", [SHA, actNow - 5_000, actNow - 4_000, actNow - 1_000]);
    f.db.run("INSERT INTO sponsor_orders(run_id, state, runner, requested_at, started_at, finished_at, seconds, last_seen, public_until, not_public) VALUES ('b7-new-pub', 'closed', 'Locked-777777', ?, ?, ?, 3, ?, ?, 0)", [actNow - 5_000, actNow - 4_000, actNow - 1_000, actNow - 1_000, actNow + 60_000]);
    expect(activity(f.db, actNow).recent.filter((r) => r.repo === "B7Org/pubvis").map((r) => r.runner)).toEqual(["Locked-777777"]);
  });

  test("Review B6-rem & B7-rem: pre-closed lost VPS orders (operator-paused, withdrawPrivate, repo-removed) settle 0s/0, and unconsented/redelivered private jobs or livePrivate bootstrap revoke prior public activity", async () => {
    const f = makeFixture();
    const paidUser = f.addUser("b6rem@test.dev", 7070, 97, "B6RemOrg", false, true);
    const noConsentUser = f.addUser("b7rem@test.dev", 7071, 98, "B7RemOrg", false, false);
    f.plans.set(paidUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    f.plans.set(noConsentUser, { tier: "paid", repoConcurrency: 4, dailyBudgetUusd: 1_000_000, rateUusdPerSec: 10 });
    f.addNode("vps-1", 8, 16, 2);

    // B6-rem (1): operator-paused queued order + agent 404 + GitHub completed on other-runner (30s) -> 0s / 0 uUSD, close_reason='operator-paused'
    const q1 = await f.hook(workflowJob("queued", { jobId: 9801, repoId: 91, name: "B6RemOrg/paused", install: 97 }));
    const r1 = (q1.body as { runId: string }).runId;
    await f.pump.tick();
    const job1 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r1)!.order_id;
    f.jitStore.close(r1, "cancelled", "stopped", "operator-paused");
    f.vpsJobs.get("vps-1")!.delete(job1);
    const t0 = f.now();
    f.advance(35_000);
    f.ghJobs.set(9801, { status: "completed", conclusion: "success", runnerName: "other-runner", startedAt: t0, completedAt: t0 + 30_000 });
    await f.pump.tick();
    expect(f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r1)).toEqual({ state: "closed", seconds: 0, charged_uusd: 0, close_reason: "operator-paused" });

    // B6-rem (2): withdrawPrivate closes queued private order (close_reason=NULL) + agent 404 + GitHub completed/cancelled (14s) -> 0s / 0 uUSD
    const q2 = await f.hook(workflowJob("queued", { jobId: 9802, repoId: 92, name: "B6RemOrg/priv", install: 97, priv: true }));
    const r2 = (q2.body as { runId: string }).runId;
    await f.pump.tick();
    const job2 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r2)!.order_id;
    f.jitStore.withdrawPrivate(92, 97, 7070, true);
    f.vpsJobs.get("vps-1")!.delete(job2);
    const t1 = f.now();
    f.advance(20_000);
    f.ghJobs.set(9802, { status: "completed", conclusion: "cancelled", startedAt: t1, completedAt: t1 + 14_000 });
    await f.pump.tick();
    expect(f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r2)).toEqual({ state: "closed", seconds: 0, charged_uusd: 0, close_reason: "unstarted" });

    // B6-rem (3): repo removed closes queued order (close_reason=NULL) + agent 404 + GitHub completed on external-runner (60s) -> 0s / 0 uUSD
    const q3 = await f.hook(workflowJob("queued", { jobId: 9803, repoId: 93, name: "B6RemOrg/removed", install: 97 }));
    const r3 = (q3.body as { runId: string }).runId;
    await f.pump.tick();
    const job3 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r3)!.order_id;
    await f.hook({ action: "removed", installation: { id: 97 }, repositories_removed: [{ id: 93, full_name: "B6RemOrg/removed" }] }, false, "installation_repositories");
    f.vpsJobs.get("vps-1")!.delete(job3);
    const t2 = f.now();
    f.advance(65_000);
    f.ghJobs.set(9803, { status: "completed", conclusion: "success", runnerName: "external-runner", startedAt: t2, completedAt: t2 + 60_000 });
    await f.pump.tick();
    expect(f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r3)).toEqual({ state: "closed", seconds: 0, charged_uusd: 0, close_reason: "unstarted" });
    expect(f.plans.dailyVpsSpend(paidUser, f.now())).toBe(0);

    // B7-rem (1): private_ok=0 (unconsented) repo receives workflow_job queued(private=true) -> returns ignored:consent AND revokes prior public activity
    const actNow = f.now();
    f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, enabled_by, updated_at) VALUES (94, 'B7RemOrg/unconsented', 1, 'main', 1, ?, 1)", [noConsentUser]);
    f.db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, started_at, finished_at, is_private) VALUES ('b7r-pub-1', 94, 'B7RemOrg/unconsented', ?, 'passed', 1, ?, ?, 0)", [SHA, actNow - 20_000, actNow - 10_000]);
    f.db.run("INSERT INTO sponsor_orders(run_id, state, runner, requested_at, started_at, finished_at, seconds, last_seen, public_until, not_public) VALUES ('b7r-pub-1', 'closed', 'Locked-aaaaaa', ?, ?, ?, 10, ?, ?, 0)", [actNow - 25_000, actNow - 20_000, actNow - 10_000, actNow - 10_000, actNow + 60_000]);
    expect(activity(f.db, actNow).recent.some((r) => r.repo === "B7RemOrg/unconsented")).toBe(true);
    const rejPriv = await f.hook(workflowJob("queued", { jobId: 9810, repoId: 94, name: "B7RemOrg/unconsented", install: 98, priv: true }));
    expect(rejPriv.body).toEqual({ ignored: "consent" });
    expect(activity(f.db, actNow).recent.some((r) => r.repo === "B7RemOrg/unconsented")).toBe(false);

    // B7-rem (2): vpsBootstrap discovering livePrivate=true revokes prior public activity of the repository (not just the single run)
    f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, enabled_by, updated_at) VALUES (95, 'B7RemOrg/livepriv', 1, 'main', 1, ?, 1)", [noConsentUser]);
    f.db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, started_at, finished_at, is_private) VALUES ('b7r-pub-2', 95, 'B7RemOrg/livepriv', ?, 'passed', 1, ?, ?, 0)", [SHA, actNow - 20_000, actNow - 10_000]);
    f.db.run("INSERT INTO sponsor_orders(run_id, state, runner, requested_at, started_at, finished_at, seconds, last_seen, public_until, not_public) VALUES ('b7r-pub-2', 'closed', 'Locked-bbbbbb', ?, ?, ?, 10, ?, ?, 0)", [actNow - 25_000, actNow - 20_000, actNow - 10_000, actNow - 10_000, actNow + 60_000]);
    expect(activity(f.db, actNow).recent.some((r) => r.repo === "B7RemOrg/livepriv")).toBe(true);
    const q4 = await f.hook(workflowJob("queued", { jobId: 9811, repoId: 95, name: "B7RemOrg/livepriv", install: 98, priv: false }));
    const r4 = (q4.body as { runId: string }).runId;
    await f.pump.tick();
    const s4 = f.vpsStarts.find((s) => s.input.ref === r4)!;
    f.ghJobs.set(9811, { status: "queued", conclusion: null, private: true });
    const boot4 = await f.app.fetch(new Request("http://openci.test/internal/vps/bootstrap", {
      method: "POST",
      headers: { authorization: `Bearer ${VPS_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "vps-1", bootToken: s4.input.bootToken, pubkey: generateEphemeralKeyPair().publicKeyDerB64 }),
    }));
    expect(boot4.status).toBe(403);
    expect(activity(f.db, actNow).recent.some((r) => r.repo === "B7RemOrg/livepriv")).toBe(false);

    // B6-final (1): missed in_progress webhook (runs.started_at=NULL), agent observed 50s, user cancelled at 60s on OUR runner,
    // then agent 404 -> MUST still bill 60s / 600 uUSD (never zeroed by run_started===NULL heuristic).
    const q5 = await f.hook(workflowJob("queued", { jobId: 9820, repoId: 96, name: "B6RemOrg/missed-inprog", install: 97 }));
    const r5 = (q5.body as { runId: string }).runId;
    await f.pump.tick();
    const job5 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r5)!.order_id;
    const vm5 = f.vpsJobs.get("vps-1")!.get(job5)!;
    vm5.seconds = 50;
    const t5 = f.now();
    f.advance(50_000);
    await f.pump.tick(); // observe 50s while runs.started_at stays NULL (no in_progress webhook)
    f.vpsJobs.get("vps-1")!.delete(job5);
    f.advance(10_000);
    f.ghJobs.set(9820, { status: "completed", conclusion: "cancelled", runnerName: runnerName(r5), startedAt: t5, completedAt: t5 + 60_000 });
    await f.pump.tick();
    expect(f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r5)).toEqual({ state: "closed", seconds: 60, charged_uusd: 600, close_reason: null });

    // B6-final (2): live (non-lost) withdrawPrivate closes queued run with close_reason='unstarted',
    // so normal settle() bills 0s / 0 uUSD even after VM ran 15s (matching CONSENT_NOTE).
    const spendBefore = f.plans.dailyVpsSpend(paidUser, f.now());
    const q6 = await f.hook(workflowJob("queued", { jobId: 9821, repoId: 97, name: "B6RemOrg/live-withdraw", install: 97, priv: true }));
    const r6 = (q6.body as { runId: string }).runId;
    await f.pump.tick();
    const job6 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r6)!.order_id;
    const vm6 = f.vpsJobs.get("vps-1")!.get(job6)!;
    vm6.seconds = 15;
    f.advance(15_000);
    f.jitStore.withdrawPrivate(97, 97, 7070, true);
    vm6.status = "stopped";
    vm6.end = f.now();
    await f.pump.tick();
    expect(f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason FROM sponsor_orders WHERE run_id = ?",
    ).get(r6)).toEqual({ state: "closed", seconds: 0, charged_uusd: 0, close_reason: "unstarted" });
    expect(f.plans.dailyVpsSpend(paidUser, f.now())).toBe(spendBefore);

    // B6-hijacked (1): hijacked lost VPS order when original job is in_progress on another runner
    // must keep close_reason='hijacked', tests_ran=1, and bill our VM's observedSec (never wiped to machine-died/0).
    const q7 = await f.hook(workflowJob("queued", { jobId: 9830, repoId: 98, name: "B6RemOrg/hijack-inprog", install: 97 }));
    const r7 = (q7.body as { runId: string }).runId;
    await f.pump.tick();
    const job7 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r7)!.order_id;
    const vm7 = f.vpsJobs.get("vps-1")!.get(job7)!;
    vm7.seconds = 42;
    f.advance(42_000);
    await f.pump.tick();
    f.jitStore.close(r7, "error", "hijacked", "hijacked");
    f.vpsJobs.get("vps-1")!.delete(job7);
    f.ghJobs.set(9830, { status: "in_progress", conclusion: null, runnerName: "other-runner" });
    await f.pump.tick();
    expect(f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null; tests_ran: number }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason, tests_ran FROM sponsor_orders WHERE run_id = ?",
    ).get(r7)).toEqual({ state: "closed", seconds: 42, charged_uusd: 420, close_reason: "hijacked", tests_ran: 1 });

    // B6-hijacked (2): hijacked lost VPS order when original job completed on another runner with longer flowTiming (300s)
    // must ignore otherRunner's flowTiming and bill only our VM's observedSec (42s / 420 uUSD).
    const q8 = await f.hook(workflowJob("queued", { jobId: 9831, repoId: 99, name: "B6RemOrg/hijack-comp", install: 97 }));
    const r8 = (q8.body as { runId: string }).runId;
    await f.pump.tick();
    const job8 = f.db.query<{ order_id: string }, [string]>("SELECT order_id FROM sponsor_orders WHERE run_id = ?").get(r8)!.order_id;
    const vm8 = f.vpsJobs.get("vps-1")!.get(job8)!;
    vm8.seconds = 42;
    const t8 = f.now();
    f.advance(42_000);
    await f.pump.tick();
    f.jitStore.close(r8, "error", "hijacked", "hijacked");
    f.vpsJobs.get("vps-1")!.delete(job8);
    f.ghJobs.set(9831, { status: "completed", conclusion: "success", runnerName: "other-runner", startedAt: t8, completedAt: t8 + 300_000 });
    await f.pump.tick();
    expect(f.db.query<{ state: string; seconds: number; charged_uusd: number; close_reason: string | null; tests_ran: number }, [string]>(
      "SELECT state, seconds, charged_uusd, close_reason, tests_ran FROM sponsor_orders WHERE run_id = ?",
    ).get(r8)).toEqual({ state: "closed", seconds: 42, charged_uusd: 420, close_reason: "hijacked", tests_ran: 1 });
  });

  test("PR #682 integration: VPS/plan routes are classified on /internal/metrics (never OTHER UNMATCHED) and private workflow_job clears activityCache", async () => {
    const f = makeFixture();
    const userId = f.addUser("metrics-vps@test.dev", 7080, 99, "MetricsOrg", false, false);
    const actNow = f.now();
    // Seed public activity and warm GET /api/activity cache
    f.db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, enabled, enabled_by, updated_at) VALUES (96, 'MetricsOrg/pub', 1, 'main', 1, ?, 1)", [userId]);
    f.db.run("INSERT INTO runs(id, repo_id, repo, sha, status, created_at, started_at, finished_at, is_private) VALUES ('m-pub-1', 96, 'MetricsOrg/pub', ?, 'passed', 1, ?, ?, 0)", [SHA, actNow - 20_000, actNow - 10_000]);
    f.db.run("INSERT INTO sponsor_orders(run_id, state, runner, requested_at, started_at, finished_at, seconds, last_seen, public_until, not_public) VALUES ('m-pub-1', 'closed', 'Locked-cccccc', ?, ?, ?, 10, ?, ?, 0)", [actNow - 25_000, actNow - 20_000, actNow - 10_000, actNow - 10_000, actNow + 60_000]);
    const warmRes = await f.app.fetch(new Request("https://openci.test/api/activity"));
    expect(((await warmRes.json()) as { recent: { repo: string }[] }).recent.some((r) => r.repo === "MetricsOrg/pub")).toBe(true);

    // Private workflow_job clears activityCache immediately without waiting for 3s TTL
    await f.hook(workflowJob("queued", { jobId: 9901, repoId: 96, name: "MetricsOrg/pub", install: 99, priv: true }));
    const afterRes = await f.app.fetch(new Request("https://openci.test/api/activity"));
    expect(((await afterRes.json()) as { recent: { repo: string }[] }).recent.some((r) => r.repo === "MetricsOrg/pub")).toBe(false);

    // Hit all 6 #681 VPS & plan routes
    await f.adminReq("POST", "/internal/vps/nodes", { id: "vps-m1", url: "https://vps-m1.internal:9100", totalVcpu: 4, totalMemGib: 8 });
    await f.adminReq("GET", "/internal/vps/nodes");
    await f.vpsReq("POST", "/internal/vps/nodes/vps-m1/heartbeat", { swapOff: true });
    await f.vpsReq("POST", "/internal/vps/bootstrap", { nodeId: "vps-m1", bootToken: "t".repeat(43), pubkey: generateEphemeralKeyPair().publicKeyDerB64 });
    await f.adminReq("PUT", `/internal/plans/${userId}`, { tier: "paid", repoConcurrency: 2 });
    await f.adminReq("GET", `/internal/plans/${userId}`);

    const metricsRes = await f.app.fetch(new Request("https://openci.test/internal/metrics", {
      headers: { authorization: `Bearer ${baseConfig.workerToken}` },
    }));
    expect(metricsRes.status).toBe(200);
    const body = await metricsRes.text();
    for (const route of [
      "GET /internal/vps/nodes",
      "POST /internal/vps/nodes",
      "POST /internal/vps/nodes/:id/heartbeat",
      "POST /internal/vps/bootstrap",
      "GET /internal/plans/:userId",
      "PUT /internal/plans/:userId",
    ]) {
      expect(body).toContain(`route="${route}"`);
    }
    expect(body).not.toContain('route="OTHER UNMATCHED"');
  });
});
