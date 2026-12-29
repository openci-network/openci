import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createApp } from "../../server/app.ts";
import { loadConfig } from "../../server/config.ts";
import { openDb } from "../../server/db.ts";
import { runnerName } from "../../server/jit.ts";
import { Store } from "../../server/store.ts";
import type { GitHubApi } from "../../server/types.ts";
import { generateEphemeralKeyPair } from "../../server/vps-crypto.ts";
import { AccountPlans, VpsBootTokens, VpsNodes } from "../../server/vps-store.ts";
import { QemuKvmDriver, startBootstrapRelaySocket, VpsAgent, type VmDriver, type VmProcess } from "../agent/agent.ts";
import { loadVpsAgentConfig } from "../agent/config.ts";
import { buildQemuDirectBootArgs, deterministicGuestIp, parseProcSwaps, type DirectBootVmSpec } from "../agent/host.ts";
import { handleVsockPeerLine } from "../agent/vsock-peer.ts";
import { runGuestBootstrap, spawnRunnerWithPipe, unixSocketNotifyStarted, unixSocketTransport } from "../guest/bootstrap.ts";

const AGENT_TOKEN = "a".repeat(48);
const SECRET_JIT = "SUPER-SECRET-ENCODED-JIT-CONFIG-999";

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeDriver() {
  const spawned: DirectBootVmSpec[] = [];
  const createdOverlays: string[] = [];
  const removedOverlays: string[] = [];
  const resolvers = new Map<string, (code: number) => void>();

  const driver: VmDriver = {
    createOverlay: async (_base, overlayPath) => {
      writeFileSync(overlayPath, "fake-qcow2");
      createdOverlays.push(overlayPath);
    },
    spawn: async (spec) => {
      spawned.push(spec);
      let resolveExit!: (code: number) => void;
      const exited = new Promise<number>((r) => { resolveExit = r; });
      resolvers.set(spec.jobId, resolveExit);
      const proc: VmProcess = {
        exited,
        kill: async () => { resolveExit(137); },
      };
      return proc;
    },
    removeOverlay: async (overlayPath) => {
      removedOverlays.push(overlayPath);
      rmSync(overlayPath, { force: true });
    },
  };

  return {
    driver,
    spawned,
    createdOverlays,
    removedOverlays,
    finishVm: (jobId: string, code = 0) => resolvers.get(jobId)?.(code),
  };
}

describe("VPS host checks, QEMU direct-kernel argv, and capacity hardcap (M1)", () => {
  test("parseProcSwaps detects swap OFF vs active swap entries", () => {
    expect(parseProcSwaps("Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n")).toBe(true);
    expect(parseProcSwaps("Filename Type Size Used Priority\n/swapfile file 2097148 0 -2\n")).toBe(false);
  });

  test("buildQemuDirectBootArgs uses direct -kernel/-initrd boot, vsock CID, and leaks zero secrets in argv", () => {
    const args = buildQemuDirectBootArgs({
      jobId: "vps_1234567890",
      vsockCid: 105,
      vsockPort: 5252,
      vcpu: 2,
      memoryGiB: 4,
      kernelPath: "/var/lib/openci-vps/images/current/vmlinuz",
      initrdPath: "/var/lib/openci-vps/images/current/initrd.img",
      overlayPath: "/var/lib/openci-vps/overlays/vps_1234567890.qcow2",
      tapIfname: "tap105",
      macAddr: "52:54:00:0c:00:69",
    });
    const joined = args.join(" ");
    expect(args).toContain("-kernel");
    expect(args).toContain("-initrd");
    expect(joined).toContain("root=/dev/vda ");
    expect(joined).not.toContain("root=/dev/vda1");
    expect(joined).toContain("net.ifnames=0");
    expect(joined).toContain(`openci.ip=${deterministicGuestIp(105)}/16`);
    expect(joined).toContain("vhost-vsock-pci,guest-cid=105");
    expect(joined).toContain("dump-guest-core=off");
    expect(joined).toContain("noswap");
    expect(joined).not.toContain("openci.cid=");
    expect(joined).not.toContain("cloud-init");
    expect(joined).not.toContain("jitconfig");
    expect(joined).not.toContain("boot_token");
  });

  test("8 GiB VPS agent enforces host swap OFF, 1-VM OOM hardcap, overlay deletion, and orphan cleanup", async () => {
    const dir = makeTempDir("openci-vps-agent-");
    const overlayDir = join(dir, "overlays");
    const cfg = loadVpsAgentConfig({
      VPS_NODE_ID: "vps-kr-01",
      VPS_AGENT_TOKEN: AGENT_TOKEN,
      OPENCI_CONTROL_ORIGIN: "https://openci.test",
      VPS_TOTAL_VCPU: "4",
      VPS_TOTAL_MEM_GIB: "8",
      VPS_RESERVED_MEM_GIB: "2",
      VPS_OVERLAY_DIR: overlayDir,
    });

    let swapOff = false;
    const fake = makeFakeDriver();
    const agent = new VpsAgent({ config: cfg, driver: fake.driver, checkSwapOff: () => swapOff });

    // Seed an orphan overlay and verify startup cleanup removes it
    const orphan = join(overlayDir, "vps_stale000001.qcow2");
    agent.cleanupOrphans();
    writeFileSync(orphan, "leftover");
    expect(agent.cleanupOrphans()).toEqual([orphan]);
    expect(existsSync(orphan)).toBe(false);

    const call = (method: string, path: string, body?: unknown) =>
      agent.fetch(new Request(`http://127.0.0.1:9100${path}`, {
        method,
        headers: { authorization: `Bearer ${AGENT_TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }));

    // Refuses to boot VMs when host swap is active
    const swapBlocked = await call("POST", "/v1/jobs", { ref: "r1", bootToken: "b".repeat(44), minVcpu: 2, minMemoryGiB: 4, maxSeconds: 300 });
    expect(swapBlocked.status).toBe(503);

    // Enable swap OFF -> 1st openci-2vcpu VM succeeds in "starting" state (startedAt=null until bootstrap), 2nd is hard-capped (409 no_capacity)
    swapOff = true;
    const r1 = await call("POST", "/v1/jobs", { ref: "r1", bootToken: "b".repeat(44), minVcpu: 2, minMemoryGiB: 4, maxSeconds: 300 });
    expect(r1.status).toBe(201);
    const job1 = (await r1.json() as { job: { id: string; status: string; startedAt: number | null; seconds: number } }).job;
    expect(job1.status).toBe("starting");
    expect(job1.startedAt).toBeNull();
    expect(existsSync(fake.createdOverlays[0]!)).toBe(true);

    const r2 = await call("POST", "/v1/jobs", { ref: "r2", bootToken: "c".repeat(44), minVcpu: 2, minMemoryGiB: 4, maxSeconds: 300 });
    expect(r2.status).toBe(409);

    // Pre-bootstrap VM crash ends with startedAt=null, seconds=0, removes overlay, and frees slot
    fake.finishVm(job1.id, 1);
    await Bun.sleep(20);
    const afterCrash = (await (await call("GET", `/v1/jobs/${job1.id}`)).json() as { job: { status: string; startedAt: number | null; seconds: number } }).job;
    expect(afterCrash).toMatchObject({ status: "failed", startedAt: null, seconds: 0 });
    expect(existsSync(fake.createdOverlays[0]!)).toBe(false);
    const r3 = await call("POST", "/v1/jobs", { ref: "r2", bootToken: "c".repeat(44), minVcpu: 2, minMemoryGiB: 4, maxSeconds: 300 });
    expect(r3.status).toBe(201);
    await agent.stopAll();
  });

  test("network firewall config enforces drop actions (not accept), dynamic bridge/subnet rendering (Review #4), and scripts pass syntax checks (Review #7, #8)", () => {
    const nft = readFileSync(new URL("../network/nftables.conf", import.meta.url), "utf8");
    // Review #8: structurally verify each block rule has `counter drop` (fails if `drop` is flipped to `accept`).
    expect(nft).toMatch(/chain\s+input\s*\{[\s\S]*iifname\s+\$OPENCI_BRIDGE\s+counter\s+drop/);
    expect(nft).toMatch(/chain\s+forward\s*\{[\s\S]*iifname\s+\$OPENCI_BRIDGE\s+oifname\s+\$OPENCI_BRIDGE\s+counter\s+drop/);
    expect(nft).toMatch(/iifname\s+\$OPENCI_BRIDGE\s+ip\s+daddr\s+@blocked_v4\s+counter\s+drop/);
    expect(nft).toMatch(/iifname\s+\$OPENCI_BRIDGE\s+ip6\s+daddr\s+@blocked_v6\s+counter\s+drop/);
    expect(nft).toMatch(/iifname\s+\$OPENCI_BRIDGE\s+tcp\s+dport\s+@blocked_smtp_ports\s+counter\s+drop/);
    expect(nft).toMatch(/iifname\s+\$OPENCI_BRIDGE\s+udp\s+dport\s+@blocked_smtp_ports\s+counter\s+drop/);
    expect(nft).toContain("table bridge openci_vps_l2");
    // N-6: nftables.conf must NOT delete table bridge openci_vps_l2 on reload (preserves running VM tap_* anti-spoof chains).
    expect(nft).not.toContain("delete table bridge openci_vps_l2");
    for (const required of ["169.254.0.0/16", "10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16", "25, 465, 587", "auto-merge", "delete table inet openci_vps"]) {
      expect(nft).toContain(required);
    }

    // Review #4 & C-5: custom VPS_TAP_BRIDGE and VPS_BRIDGE_CIDR dynamically update nftables & guest IP/prefix/gateway; invalid values fail closed.
    const setupNetPath = new URL("../network/setup-net.sh", import.meta.url).pathname;
    const customRender = Bun.spawnSync(["bash", setupNetPath, "--render-nft"], {
      env: { ...process.env, VPS_TAP_BRIDGE: "br-custom1", VPS_BRIDGE_CIDR: "10.210.5.1/20" },
    });
    expect(customRender.exitCode).toBe(0);
    const rendered = customRender.stdout.toString();
    expect(rendered).toContain('define OPENCI_BRIDGE = "br-custom1"');
    expect(rendered).toContain("define OPENCI_SUBNET = 10.210.0.0/20");
    expect(rendered).not.toContain('"openci-br0"');
    expect(rendered).not.toContain("delete table bridge openci_vps_l2");
    for (const invalidCidr of ["010.200.0.1/16", "0.0.0.0/8", "255.255.255.255/30", "10.210.0.0/20", "10.210.15.255/20", "8.8.8.1/24", "10.200.0.1/8"]) {
      const r = Bun.spawnSync(["bash", setupNetPath, "--render-nft"], {
        env: { ...process.env, VPS_BRIDGE_CIDR: invalidCidr },
      });
      expect(r.exitCode).not.toBe(0);
      expect(() => loadVpsAgentConfig({
        VPS_NODE_ID: "vps-bad-cidr",
        VPS_AGENT_TOKEN: AGENT_TOKEN,
        OPENCI_CONTROL_ORIGIN: "https://openci.test",
        VPS_BRIDGE_CIDR: invalidCidr,
      })).toThrow();
    }
    const customCfg = loadVpsAgentConfig({
      VPS_NODE_ID: "vps-custom-cidr",
      VPS_AGENT_TOKEN: AGENT_TOKEN,
      OPENCI_CONTROL_ORIGIN: "https://openci.test",
      VPS_BRIDGE_CIDR: "10.210.5.1/20",
    });
    expect(customCfg.guestGateway).toBe("10.210.5.1");
    expect(customCfg.guestPrefix).toBe(20);
    const customGuestIp = deterministicGuestIp(105, customCfg.bridgeCidr);
    expect(customGuestIp.startsWith("10.210.")).toBe(true);
    expect(customGuestIp).not.toBe("10.210.5.1");
    const customArgs = buildQemuDirectBootArgs({
      jobId: "vps_custom_cidr_1",
      vsockCid: 105,
      vsockPort: 5252,
      vcpu: 2,
      memoryGiB: 4,
      kernelPath: "/k",
      initrdPath: "/i",
      overlayPath: "/o",
      tapIfname: "tap105",
      macAddr: "52:54:00:0c:00:69",
      guestIp: customGuestIp,
      guestPrefix: customCfg.guestPrefix,
      guestGateway: customCfg.guestGateway,
    });
    const appendArg = customArgs[customArgs.indexOf("-append") + 1]!;
    expect(appendArg).toContain(`openci.ip=${customGuestIp}/20`);
    expect(appendArg).toContain("openci.gw=10.210.5.1");
    const badBridge = Bun.spawnSync(["bash", setupNetPath, "--render-nft"], {
      env: { ...process.env, VPS_TAP_BRIDGE: "bad;rm" },
    });
    expect(badBridge.exitCode).not.toBe(0);

    // Review #7: golden image builder pins actions/runner & Bun versions with SHA-256 verification (no unverified curl|bash).
    const buildImg = readFileSync(new URL("../image/build-golden-image.sh", import.meta.url), "utf8");
    expect(buildImg).toContain("policy-rc.d");
    expect(buildImg).toContain("noble-security");
    expect(buildImg).toContain("e2fsck");
    expect(buildImg).toContain("sha256sum -c -");
    expect(buildImg).not.toContain("https://bun.sh/install");
    expect(buildImg.indexOf('if [[ "${EUID}" -ne 0 ]]')).toBeLessThan(buildImg.indexOf('if [[ "${1:-}" == "--rollback" ]]'));
    const netCheck = Bun.spawnSync(["bash", "-n", setupNetPath]);
    expect(netCheck.exitCode).toBe(0);
    const imgCheck = Bun.spawnSync(["bash", "-n", new URL("../image/build-golden-image.sh", import.meta.url).pathname]);
    expect(imgCheck.exitCode).toBe(0);
  });
});

describe("End-to-end virtio-vsock ciphertext relay & guest RAM-only bootstrap (M2)", () => {
  test("guest fetches X25519-sealed jitconfig through vps-agent relay, decrypts only in RAM, zeroes buffer, and blocks replay", async () => {
    const dir = makeTempDir("openci-vps-e2e-");
    const db = openDb(":memory:");
    const loaded = loadConfig({
      OPENCI_ORIGIN: "https://openci.test",
      OPENCI_PUBLIC_REPOS: "1",
      OPENCI_SPONSOR_ONLY: "1",
      OPENCI_WORKER_TOKEN: "w".repeat(40),
      OPENCI_VPS_AGENT_TOKEN: AGENT_TOKEN,
      GITHUB_APP_ID: "1",
      GITHUB_CLIENT_ID: "a",
      GITHUB_CLIENT_SECRET: "b",
      GITHUB_APP_SLUG: "test",
      GITHUB_PRIVATE_KEY: "fake",
      GITHUB_WEBHOOK_SECRET: "wh-main",
      OPENCI_RUNNERS_APP_ID: "2",
      OPENCI_RUNNERS_PRIVATE_KEY: "fake",
      OPENCI_RUNNERS_WEBHOOK_SECRET: "wh-runners",
      OPENCI_RUNNERS_SLUG: "openci-runners",
    });
    if (!loaded.ok) throw new Error("bad config");
    const github: GitHubApi = {
      hearNames: () => {}, authorizeUrl: () => "", login: async () => { throw new Error("unused"); }, revoke: async () => {},
      repositories: async () => [], accounts: async () => [], resolve: async () => { throw new Error("unused"); },
      currentName: async () => { throw new Error("unused"); }, pullRequest: async () => { throw new Error("unused"); },
      commitFiles: async () => null, installUrl: () => "", verifyWebhook: () => false, check: async () => 1,
    };
    const app = createApp({
      config: loaded.config,
      db,
      github,
      runnerApps: {
        job: async () => ({ status: "queued", conclusion: null, private: true }),
        jitConfig: async (_target, name) => ({ runnerId: 777, encoded: `${SECRET_JIT}:${name}` }),
        deleteRunner: async () => {},
      },
    });
    const store = new Store(db, loaded.config, Date.now);
    const userId = store.upsertUser("paid@example.test", 9999);
    new AccountPlans(db, Date.now).set(userId, { tier: "paid", repoConcurrency: 2 });
    new VpsNodes(db, Date.now).upsert({ id: "vps-e2e-1", url: "https://vps-e2e-1.internal:9100", totalVcpu: 4, totalMemGib: 8, reservedMemGib: 2, swapOff: true });
    const runId = "11111111-1111-4111-8111-111111111111";
    db.run("INSERT INTO runner_installs(id, org, sender_id, created_at, personal, private_ok) VALUES (77, 'Acme', 9999, 1, 0, 1)");
    db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (42, 'Acme/secret', 0, 'main', 1)");
    db.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, gh_job_id, runner_label, source, gh_install, gh_personal, is_private) VALUES (?, 42, 'Acme/secret', ?, ?, 'queued', 1, 888, 'openci-2vcpu', 'jit', 77, 0, 1)", [runId, "a".repeat(40), userId]);
    db.run("INSERT INTO sponsor_orders(run_id, ref_run, state, requested_at, reserved, timeout_sec, public_until, not_public, backend, vps_node) VALUES (?, ?, 'dispatching', 1, 0, 3600, 0, 1, 'vps', 'vps-e2e-1')", [runId, runId]);
    const minted = new VpsBootTokens(db, Date.now).mint(runId, "vps-e2e-1");

    const agentCfg = loadVpsAgentConfig({
      VPS_NODE_ID: "vps-e2e-1",
      VPS_AGENT_TOKEN: AGENT_TOKEN,
      OPENCI_CONTROL_ORIGIN: "https://openci.test",
      VPS_TOTAL_VCPU: "4",
      VPS_TOTAL_MEM_GIB: "8",
      VPS_RESERVED_MEM_GIB: "2",
      VPS_OVERLAY_DIR: join(dir, "overlays"),
    });
    const observedWireBodies: string[] = [];
    const fake = makeFakeDriver();
    const agent = new VpsAgent({
      config: agentCfg,
      driver: fake.driver,
      checkSwapOff: () => true,
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await app.fetch(new Request(input instanceof Request ? input : String(input), init));
        const cloneText = await res.clone().text();
        observedWireBodies.push(cloneText);
        return res;
      }) as typeof fetch,
    });

    // Boot VM via agent HTTP API (no jitconfig passed!)
    const startRes = await agent.fetch(new Request("http://127.0.0.1:9100/v1/jobs", {
      method: "POST",
      headers: { authorization: `Bearer ${AGENT_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ ref: runId, bootToken: minted.token, minVcpu: 2, minMemoryGiB: 4, maxSeconds: 3600 }),
    }));
    expect(startRes.status).toBe(201);
    const startedJob = (await startRes.json() as { job: { id: string; status: string; startedAt: number | null } }).job;
    expect(startedJob.status).toBe("starting");
    expect(startedJob.startedAt).toBeNull();
    const cid = fake.spawned[0]!.vsockCid;

    const sockPath = join(dir, "relay.sock");
    const relay = startBootstrapRelaySocket(sockPath, agent);
    try {
      // Guest refuses bootstrap when guest swap is ON
      await expect(runGuestBootstrap({
        transport: unixSocketTransport(sockPath, cid),
        execRunner: async () => 0,
        checkSwapOff: () => false,
      })).rejects.toThrow("guest swap must be disabled");

      // Guest with swap OFF fetches ciphertext via relay, decrypts only in RAM, notifies runner_started, and scrubs buffer on return
      let capturedRef: Buffer | null = null;
      let seenPlain = "";
      let statusBeforeNotify = "";
      const exitCode = await runGuestBootstrap({
        transport: unixSocketTransport(sockPath, cid),
        checkSwapOff: () => true,
        execRunner: async (plainBuf) => {
          // Review #2: before guest sends runner_started, agent MUST keep job in "starting" with startedAt=null!
          const before = (await (await agent.fetch(new Request(`http://127.0.0.1:9100/v1/jobs/${startedJob.id}`, {
            headers: { authorization: `Bearer ${AGENT_TOKEN}` },
          }))).json() as { job: { status: string; startedAt: number | null } }).job;
          statusBeforeNotify = before.status;
          expect(before.startedAt).toBeNull();
          capturedRef = plainBuf;
          seenPlain = plainBuf.toString("utf8");
          await unixSocketNotifyStarted(sockPath, cid)();
          return 0;
        },
      });
      expect(exitCode).toBe(0);
      expect(statusBeforeNotify).toBe("starting");
      expect(seenPlain).toBe(`${SECRET_JIT}:${runnerName(runId)}`);
      // Only AFTER guest confirmed runner_started does VM transition "starting" -> "running" with startedAt recorded (Review #2)
      const afterBoot = (await (await agent.fetch(new Request(`http://127.0.0.1:9100/v1/jobs/${startedJob.id}`, {
        headers: { authorization: `Bearer ${AGENT_TOKEN}` },
      }))).json() as { job: { status: string; startedAt: number | null } }).job;
      expect(afterBoot.status).toBe("running");
      expect(afterBoot.startedAt).not.toBeNull();
      // Buffer scrubbed to zeroes immediately after execRunner returns
      expect(capturedRef!.every((b) => b === 0)).toBe(true);
      // Agent wire relay never saw plaintext jitconfig
      expect(observedWireBodies.join("\n")).not.toContain(SECRET_JIT);

      // Replay from same guest CID is rejected immediately
      await expect(runGuestBootstrap({
        transport: unixSocketTransport(sockPath, cid),
        execRunner: async () => 0,
        checkSwapOff: () => true,
      })).rejects.toThrow();

      // Oversized line without newline is rejected immediately without exhausting memory
      const hugeReply = await new Promise<string>((resolve, reject) => {
        let out = "";
        void Bun.connect({
          unix: sockPath,
          socket: {
            open(s) { s.write("x".repeat(5000)); },
            data(_s, chunk) { out += Buffer.from(chunk).toString("utf8"); },
            close() { resolve(out.trim()); },
            error(_s, err) { reject(err); },
          },
        }).catch(reject);
      });
      expect(JSON.parse(hugeReply)).toEqual({ ok: false, error: "bootstrap relay request too large" });
    } finally {
      relay.stop(true);
      await agent.stopAll();
      db.close();
    }
  });

  test("vsock-peer enforces kernel SOCAT_PEERADDR for bootstrap and runner_started events and prevents cross-VM CID spoofing", async () => {
    const attacker = generateEphemeralKeyPair();
    const forwarded: { cid: number; pubkey: string; event?: string }[] = [];
    // Malicious VM (kernel CID 100) attempts to spoof VM B (CID 101) inside JSON payload
    const reply = await handleVsockPeerLine(
      "100",
      JSON.stringify({ cid: 101, pubkey: attacker.publicKeyDerB64 }),
      async (cid, pubkey, event) => {
        forwarded.push({ cid, pubkey, event });
        return JSON.stringify({ ok: true });
      },
    );
    expect(JSON.parse(reply)).toEqual({ ok: true });
    // Also supports runner_started event with kernel-authenticated CID (ignoring spoofed cid=101)
    const evReply = await handleVsockPeerLine(
      "100",
      JSON.stringify({ cid: 101, event: "runner_started" }),
      async (cid, pubkey, event) => {
        forwarded.push({ cid, pubkey, event });
        return JSON.stringify({ ok: true });
      },
    );
    expect(JSON.parse(evReply)).toEqual({ ok: true });
    expect(forwarded).toEqual([
      { cid: 100, pubkey: attacker.publicKeyDerB64, event: undefined },
      { cid: 100, pubkey: "", event: "runner_started" },
    ]);

    // Missing or invalid SOCAT_PEERADDR is rejected outright
    const noPeer = await handleVsockPeerLine(undefined, JSON.stringify({ pubkey: attacker.publicKeyDerB64 }), async () => "never");
    expect(JSON.parse(noPeer)).toEqual({ ok: false, error: "unauthenticated vsock peer CID" });
  });

  test("golden image guest layout from build-golden-image.sh cp destinations imports cleanly in isolation (Review #8)", () => {
    // Parse the actual copy targets from build-golden-image.sh so any broken path in the script fails this test!
    const script = readFileSync(new URL("../image/build-golden-image.sh", import.meta.url), "utf8");
    const cpCrypto = /cp "\$\{REPO_ROOT\}\/server\/vps-crypto\.ts" "\$\{MNT_DIR\}(\/[^"]+)"/.exec(script)?.[1];
    const cpBoot = /cp "\$\{REPO_ROOT\}\/vps\/guest\/bootstrap\.ts" "\$\{MNT_DIR\}(\/[^"]+)"/.exec(script)?.[1];
    expect(cpCrypto).toBeTruthy();
    expect(cpBoot).toBeTruthy();
    const root = makeTempDir("openci-guest-layout-");
    const cryptoDest = join(root, cpCrypto!);
    const bootDest = join(root, cpBoot!);
    mkdirSync(join(cryptoDest, ".."), { recursive: true });
    mkdirSync(join(bootDest, ".."), { recursive: true });
    copyFileSync(new URL("../../server/vps-crypto.ts", import.meta.url), cryptoDest);
    copyFileSync(new URL("../guest/bootstrap.ts", import.meta.url), bootDest);
    const check = Bun.spawnSync([
      process.execPath,
      "-e",
      `const m = await import(${JSON.stringify(bootDest)}); if (typeof m.runGuestBootstrap !== "function" || typeof m.spawnRunnerWithPipe !== "function") process.exit(1);`,
    ]);
    expect(check.exitCode).toBe(0);
  });

  test("VPS-B2, B3, B6 & Review #5: QemuKvmDriver isolates TAP ports, disables MAC learning/flood, pins static FDB & bridge nft anti-spoof, applies tc police, and cleans orphan TAPs", async () => {
    const dir = makeTempDir("openci-tap-mock-");
    const logFile = join(dir, "cmds.log");
    const stdinLog = join(dir, "nft-stdin.log");
    const mockBin = join(dir, "mock-cmd.sh");
    writeFileSync(
      mockBin,
      `#!/usr/bin/env bash
echo "$0 $*" >> ${JSON.stringify(logFile)}
if [[ "$*" == *"-f -"* ]]; then cat >> ${JSON.stringify(stdinLog)}; fi
if [[ "$*" == *"list chain"* ]]; then echo 'iifname "tap105" jump tap_tap105 comment "tap105" # handle 42'; fi
exit 0
`,
      { mode: 0o755 },
    );
    const fakeBrif = join(dir, "brif");
    mkdirSync(join(fakeBrif, "tap100"), { recursive: true });
    mkdirSync(join(fakeBrif, "tap101"), { recursive: true });
    mkdirSync(join(fakeBrif, "eth0"), { recursive: true });

    const driver = new QemuKvmDriver(mockBin, mockBin, "openci-br0", mockBin, 125, mockBin, mockBin, mockBin);
    const proc = await driver.spawn({
      jobId: "vps_taptest001",
      vsockCid: 105,
      vsockPort: 5252,
      vcpu: 2,
      memoryGiB: 4,
      kernelPath: "/k",
      initrdPath: "/i",
      overlayPath: "/o",
      tapIfname: "tap105",
      macAddr: "52:54:00:0c:00:69",
    });
    await proc.exited;
    const cmds = readFileSync(logFile, "utf8");
    const nftRules = readFileSync(stdinLog, "utf8");
    expect(cmds).toContain("link set dev tap105 type bridge_slave isolated on learning off flood off");
    expect(cmds).toContain("fdb replace 52:54:00:0c:00:69 dev tap105 master static");
    expect(cmds).toContain("qdisc replace dev tap105 handle ffff: ingress");
    expect(cmds).toContain("police rate 125mbit");
    expect(cmds).toContain("delete rule bridge openci_vps_l2 anti_spoof handle 42");
    expect(cmds).toContain("delete chain bridge openci_vps_l2 tap_tap105");
    expect(cmds).toContain("link del dev tap105");
    // N-8: assert the full exact nft -f - anti-spoof batch (jump line, flush, and all 5 drop rules).
    const expectedGuestIp = deterministicGuestIp(105);
    expect(nftRules.trim()).toBe([
      "add table bridge openci_vps_l2",
      "add chain bridge openci_vps_l2 anti_spoof { type filter hook prerouting priority -300; policy accept; }",
      "add chain bridge openci_vps_l2 tap_tap105",
      "flush chain bridge openci_vps_l2 tap_tap105",
      "add rule bridge openci_vps_l2 tap_tap105 ether saddr != 52:54:00:0c:00:69 counter drop",
      "add rule bridge openci_vps_l2 tap_tap105 ether type != { ip, arp } counter drop",
      "add rule bridge openci_vps_l2 tap_tap105 ether type arp arp saddr ether != 52:54:00:0c:00:69 counter drop",
      `add rule bridge openci_vps_l2 tap_tap105 ether type arp arp saddr ip != ${expectedGuestIp} counter drop`,
      `add rule bridge openci_vps_l2 tap_tap105 ether type ip ip saddr != ${expectedGuestIp} counter drop`,
      'add rule bridge openci_vps_l2 anti_spoof iifname "tap105" jump tap_tap105 comment "tap105"',
    ].join("\n"));

    // Orphan TAP cleanup skips active tap100 and non-tap eth0, removes stale tap101
    const removed = await driver.cleanOrphanTaps(new Set(["tap100"]), fakeBrif);
    expect(removed).toEqual(["tap101"]);
  });

  test("VPS-B5 & VPS-B7: concurrent stop during createOverlay/spawn prevents 8 GiB double-spawn, pre-bootstrap exit 0 is failed, unhealthy vsock bridge blocks starts, idle relay times out", async () => {
    const dir = makeTempDir("openci-vps-race-");
    const overlayDir = join(dir, "overlays");
    let nowMs = 1_800_000_000_000;
    const cfg = loadVpsAgentConfig({
      VPS_NODE_ID: "vps-race-1",
      VPS_AGENT_TOKEN: AGENT_TOKEN,
      OPENCI_CONTROL_ORIGIN: "https://openci.test",
      VPS_TOTAL_VCPU: "4",
      VPS_TOTAL_MEM_GIB: "8",
      VPS_RESERVED_MEM_GIB: "2",
      VPS_OVERLAY_DIR: overlayDir,
    });

    let overlayStarted!: () => void;
    const overlayStartedP = new Promise<void>((r) => { overlayStarted = r; });
    let releaseOverlay!: () => void;
    const overlayGate = new Promise<void>((r) => { releaseOverlay = r; });
    let spawnedCount = 0;
    let firstOverlay = true;
    const resolvers = new Map<string, (code: number) => void>();

    const driver: VmDriver = {
      createOverlay: async (_base, overlayPath) => {
        if (firstOverlay) {
          firstOverlay = false;
          overlayStarted();
          await overlayGate;
        }
        writeFileSync(overlayPath, "qcow2");
      },
      spawn: async (spec) => {
        spawnedCount += 1;
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((r) => { resolveExit = r; });
        resolvers.set(spec.jobId, resolveExit);
        return { exited, kill: async () => { resolveExit(137); } };
      },
      removeOverlay: async (p) => { rmSync(p, { force: true }); },
    };

    let vsockHealthy = true;
    const agent = new VpsAgent({
      config: cfg,
      driver,
      checkSwapOff: () => true,
      checkVsockBridge: () => vsockHealthy,
      now: () => nowMs,
    });

    const call = (method: string, path: string, body?: unknown) =>
      agent.fetch(new Request(`http://127.0.0.1:9100${path}`, {
        method,
        headers: { authorization: `Bearer ${AGENT_TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }));

    // Start job 1 (pauses inside createOverlay)
    const p1 = call("POST", "/v1/jobs", { ref: "race-1", bootToken: "b".repeat(44), minVcpu: 2, minMemoryGiB: 4, maxSeconds: 300 });
    await overlayStartedP;
    const list1 = (await (await call("GET", "/v1/jobs")).json() as { jobs: { id: string }[] }).jobs;
    const id1 = list1[0]!.id;

    // Stop job 1 mid-overlay, then immediately start job 2 on the 8 GiB node
    await call("POST", `/v1/jobs/${id1}/stop`);
    const r2 = await call("POST", "/v1/jobs", { ref: "race-2", bootToken: "c".repeat(44), minVcpu: 2, minMemoryGiB: 4, maxSeconds: 300 });
    expect(r2.status).toBe(201);
    const id2 = ((await r2.json()) as { job: { id: string } }).job.id;

    // Release job 1's createOverlay -> job 1 MUST abort without spawning a 2nd VM!
    releaseOverlay();
    const r1 = await p1;
    expect(r1.status).toBe(409);
    expect(spawnedCount).toBe(1);

    // Pre-bootstrap clean poweroff (exit code 0 while still "starting") MUST be marked "failed", not "done"
    resolvers.get(id2)!(0);
    await Bun.sleep(20);
    const j2After = ((await (await call("GET", `/v1/jobs/${id2}`)).json()) as { job: { status: string; seconds: number } }).job;
    expect(j2After).toMatchObject({ status: "failed", seconds: 0 });

    // VPS-B7: dead vsock bridge makes health ok=false, blocks POST /v1/jobs with 503, and suppresses heartbeat pushes
    vsockHealthy = false;
    let heartbeatCalls = 0;
    const agentHb = new VpsAgent({
      config: cfg,
      driver,
      checkSwapOff: () => true,
      checkVsockBridge: () => false,
      fetchFn: (async () => { heartbeatCalls += 1; return new Response("{}", { status: 200 }); }) as unknown as typeof fetch,
    });
    await agentHb.sendHeartbeat();
    expect(heartbeatCalls).toBe(0);
    const h = (await (await call("GET", "/v1/health")).json()) as { ok: boolean; vsockBridgeOk: boolean };
    expect(h.ok).toBe(false);
    expect(h.vsockBridgeOk).toBe(false);
    expect((await call("POST", "/v1/jobs", { ref: "blocked", bootToken: "d".repeat(44), minVcpu: 2, minMemoryGiB: 4, maxSeconds: 300 })).status).toBe(503);

    // VPS-B7: idle relay socket times out promptly instead of leaking memory/FDs
    const sockPath = join(dir, "idle-relay.sock");
    const relay = startBootstrapRelaySocket(sockPath, agent, 50);
    try {
      const idleReply = await new Promise<string>((resolve, reject) => {
        let out = "";
        void Bun.connect({
          unix: sockPath,
          socket: {
            open() { /* intentionally send nothing */ },
            data(_s, chunk) { out += Buffer.from(chunk).toString("utf8"); },
            close() { resolve(out.trim()); },
            error(_s, err) { reject(err); },
          },
        }).catch(reject);
      });
      expect(JSON.parse(idleReply)).toEqual({ ok: false, error: "bootstrap relay timeout" });
    } finally {
      relay.stop(true);
    }

    await agent.stopAll();
    // After stopAll, shuttingDown rejects any new starts with 503
    vsockHealthy = true;
    expect((await call("POST", "/v1/jobs", { ref: "after-stop", bootToken: "e".repeat(44), minVcpu: 2, minMemoryGiB: 4, maxSeconds: 300 })).status).toBe(503);
  });

  test("Review #8 (mid-spawn stop): stopJobById during await driver.spawn() kills spawned VM immediately and returns 409", async () => {
    const dir = makeTempDir("openci-vps-midspawn-");
    const cfg = loadVpsAgentConfig({
      VPS_NODE_ID: "vps-midspawn",
      VPS_AGENT_TOKEN: AGENT_TOKEN,
      OPENCI_CONTROL_ORIGIN: "https://openci.test",
      VPS_TOTAL_VCPU: "4",
      VPS_TOTAL_MEM_GIB: "8",
      VPS_RESERVED_MEM_GIB: "2",
      VPS_OVERLAY_DIR: join(dir, "overlays"),
    });
    let spawnEntered!: () => void;
    const spawnEnteredP = new Promise<void>((r) => { spawnEntered = r; });
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((r) => { releaseSpawn = r; });
    let killedCount = 0;

    const driver: VmDriver = {
      createOverlay: async (_b, p) => { writeFileSync(p, "qcow2"); },
      spawn: async () => {
        spawnEntered();
        await spawnGate;
        let resolveExit!: (c: number) => void;
        const exited = new Promise<number>((r) => { resolveExit = r; });
        return {
          exited,
          kill: async () => {
            killedCount += 1;
            resolveExit(137);
          },
        };
      },
      removeOverlay: async (p) => { rmSync(p, { force: true }); },
    };
    const agent = new VpsAgent({ config: cfg, driver, checkSwapOff: () => true });
    const call = (method: string, path: string, body?: unknown) =>
      agent.fetch(new Request(`http://127.0.0.1:9100${path}`, {
        method,
        headers: { authorization: `Bearer ${AGENT_TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }));

    const startP = call("POST", "/v1/jobs", { ref: "mid-spawn-1", bootToken: "b".repeat(44), minVcpu: 2, minMemoryGiB: 4, maxSeconds: 300 });
    await spawnEnteredP;
    const id = ((await (await call("GET", "/v1/jobs")).json()) as { jobs: { id: string }[] }).jobs[0]!.id;
    await call("POST", `/v1/jobs/${id}/stop`);
    releaseSpawn();
    const res = await startP;
    expect(res.status).toBe(409);
    expect(killedCount).toBe(1);
    expect(agent.health().activeJobs).toBe(0);
  });

  test("VPS-B4 & Review #8/N-7: spawnRunnerWithPipe passes jitconfig via ACTIONS_RUNNER_INPUT_JITCONFIG (zero cmdline leak), zeroes buffer before exit, and cleans up in finally", async () => {
    const dir = makeTempDir("openci-runner-pipe-");
    const envOut = join(dir, "env.txt");
    const psLeakOut = join(dir, "ps-leaks.txt");
    const readyFlag = join(dir, "ready");
    const scanDoneFlag = join(dir, "scan-done");
    const releaseFlag = join(dir, "release");
    const runSh = join(dir, "run.sh");
    const secret = ["PIPE", "SECRET", "NO", "CMDLINE", "LEAK", String(Date.now())].join("_");
    writeFileSync(
      runSh,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s' "$ACTIONS_RUNNER_INPUT_JITCONFIG" > ${JSON.stringify(envOut)}
touch ${JSON.stringify(readyFlag)}
ps -eo args | grep -F "$ACTIONS_RUNNER_INPUT_JITCONFIG" | grep -v grep | wc -l > ${JSON.stringify(psLeakOut)} || true
touch ${JSON.stringify(scanDoneFlag)}
while [[ ! -f ${JSON.stringify(releaseFlag)} ]]; do sleep 0.01; done
`,
      { mode: 0o755 },
    );
    const plainBuf = Buffer.from(secret, "utf8");
    let notified = false;
    const running = spawnRunnerWithPipe(plainBuf, userInfo().username, dir, async () => { notified = true; });
    try {
      const deadline = Date.now() + 5_000;
      while (!existsSync(scanDoneFlag) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(readyFlag)).toBe(true);
      expect(existsSync(scanDoneFlag)).toBe(true);
      expect(notified).toBe(true);
      // Plaintext buffer MUST already be zeroed in parent RAM while runner is still executing!
      expect(plainBuf.every((b) => b === 0)).toBe(true);
      writeFileSync(releaseFlag, "go");
      const code = await running;
      expect(code).toBe(0);
      expect(readFileSync(envOut, "utf8")).toBe(secret);
      expect(readFileSync(psLeakOut, "utf8").trim()).toBe("0");
    } finally {
      if (!existsSync(releaseFlag)) writeFileSync(releaseFlag, "go");
      await running.catch(() => undefined);
    }
  });

  test("Review N-4 / B3: spawnRunnerWithPipe aborts and kills runner BEFORE writing jitconfig when onStarted ack fails", async () => {
    const dir = makeTempDir("openci-runner-ack-fail-");
    const envOut = join(dir, "env.txt");
    const doneFlag = join(dir, "done.flag");
    const runSh = join(dir, "run.sh");
    writeFileSync(
      runSh,
      `#!/usr/bin/env bash
printf '%s' "$ACTIONS_RUNNER_INPUT_JITCONFIG" > ${JSON.stringify(envOut)}
touch ${JSON.stringify(doneFlag)}
`,
      { mode: 0o755 },
    );
    const plainBuf = Buffer.from("NEVER_DELIVERED_JITCONFIG_SECRET", "utf8");
    await expect(
      spawnRunnerWithPipe(plainBuf, userInfo().username, dir, async () => {
        throw new Error("vsock ack failed");
      }),
    ).rejects.toThrow("vsock ack failed");
    // Wait until no child process referencing or running inside this unique temp dir remains alive
    // (catches leaked children even if run.sh delays arbitrarily under the broken pre-N-4 order).
    const waitDeadline = Date.now() + 5_000;
    while (Date.now() < waitDeadline) {
      let alive = false;
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          if (readlinkSync(`/proc/${entry}/cwd`) === dir) { alive = true; break; }
        } catch { /* exited or permission */ }
        try {
          if (readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(dir)) { alive = true; break; }
        } catch { /* exited or permission */ }
      }
      if (!alive) break;
      await Bun.sleep(20);
    }
    expect(plainBuf.every((b) => b === 0)).toBe(true);
    expect(existsSync(doneFlag)).toBe(false);
    expect(existsSync(envOut)).toBe(false);
  });

  test("deterministicGuestIp skips a mid-subnet bridge gateway IP for every CID", () => {
    // 172.30.0.10/24 has usable hosts .1..254 with gateway .10 in the middle of the pool.
    // cid=3 -> slot 0 -> .1; cid=12 -> slot 9 -> would be .10, must skip to .11.
    expect(deterministicGuestIp(11, "172.30.0.10/24")).toBe("172.30.0.9");
    expect(deterministicGuestIp(12, "172.30.0.10/24")).toBe("172.30.0.11");
    for (let cid = 3; cid <= 260; cid++) {
      expect(deterministicGuestIp(cid, "172.30.0.10/24")).not.toBe("172.30.0.10");
    }
  });
});
