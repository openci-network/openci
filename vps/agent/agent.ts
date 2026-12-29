import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import type { RunnerSize } from "../../server/sponsor.ts";
import { isValidX25519PublicKey, type SealedBootstrap } from "../../server/vps-crypto.ts";
import type { VpsAgentConfig } from "./config.ts";
import {
  buildQemuDirectBootArgs,
  canFitVm,
  cleanOrphanOverlays,
  deterministicGuestIp,
  deterministicMac,
  isSwapOff,
  overlayPathFor,
  removeOverlayFile,
  type DirectBootVmSpec,
} from "./host.ts";

export type ManagedVmStatus = "starting" | "running" | "done" | "stopped" | "failed";

export type ManagedVmRecord = {
  id: string;
  ref: string;
  status: ManagedVmStatus;
  startedAt: number | null;
  endedAt: number | null;
  seconds: number;
  noCharge: boolean;
  size: RunnerSize;
  vsockCid: number;
  overlayPath: string;
  maxSeconds: number;
};

export type VmProcess = {
  exited: Promise<number>;
  kill(): Promise<void>;
};

export interface VmDriver {
  createOverlay(baseImagePath: string, overlayPath: string): Promise<void>;
  spawn(spec: DirectBootVmSpec): Promise<VmProcess>;
  removeOverlay(overlayPath: string): Promise<void>;
  cleanOrphanTaps?(activeTapIfnames: ReadonlySet<string>): Promise<string[]>;
}

export class QemuKvmDriver implements VmDriver {
  constructor(
    private readonly qemuBin: string,
    private readonly qemuImgBin: string,
    private readonly tapBridge = "openci-br0",
    private readonly ipBin = "ip",
    private readonly egressRateMbit = 100,
    private readonly tcBin = "tc",
    private readonly bridgeBin = "bridge",
    private readonly nftBin = "nft",
  ) {}

  private async runCmd(cmd: string[], stdinText?: string): Promise<string> {
    const proc = Bun.spawn(cmd, {
      stdin: stdinText === undefined ? undefined : new Response(stdinText),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text().catch(() => ""),
      new Response(proc.stderr).text().catch(() => ""),
      proc.exited,
    ]);
    if (code !== 0) {
      throw new Error(`${cmd[0]} failed (${code}): ${err.trim()}`);
    }
    return out;
  }

  private async installTapAntiSpoof(ifname: string, macAddr: string, guestIp: string): Promise<void> {
    if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(macAddr)) throw new Error(`invalid MAC address: ${macAddr}`);
    if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(guestIp)) throw new Error(`invalid guest IP: ${guestIp}`);
    const chain = `tap_${ifname}`;
    const rules = [
      "add table bridge openci_vps_l2",
      "add chain bridge openci_vps_l2 anti_spoof { type filter hook prerouting priority -300; policy accept; }",
      `add chain bridge openci_vps_l2 ${chain}`,
      `flush chain bridge openci_vps_l2 ${chain}`,
      `add rule bridge openci_vps_l2 ${chain} ether saddr != ${macAddr} counter drop`,
      `add rule bridge openci_vps_l2 ${chain} ether type != { ip, arp } counter drop`,
      `add rule bridge openci_vps_l2 ${chain} ether type arp arp saddr ether != ${macAddr} counter drop`,
      `add rule bridge openci_vps_l2 ${chain} ether type arp arp saddr ip != ${guestIp} counter drop`,
      `add rule bridge openci_vps_l2 ${chain} ether type ip ip saddr != ${guestIp} counter drop`,
      `add rule bridge openci_vps_l2 anti_spoof iifname "${ifname}" jump ${chain} comment "${ifname}"`,
    ].join("\n") + "\n";
    await this.runCmd([this.nftBin, "-f", "-"], rules);
  }

  private async removeTapAntiSpoof(ifname: string): Promise<void> {
    const chain = `tap_${ifname}`;
    try {
      const listing = await this.runCmd([this.nftBin, "-a", "list", "chain", "bridge", "openci_vps_l2", "anti_spoof"]);
      const handles: string[] = [];
      for (const line of listing.split("\n")) {
        if (!line.includes(`comment "${ifname}"`)) continue;
        const m = /# handle (\d+)/.exec(line);
        if (m?.[1]) handles.push(m[1]);
      }
      for (const h of handles) {
        await this.runCmd([this.nftBin, "delete", "rule", "bridge", "openci_vps_l2", "anti_spoof", "handle", h]).catch(() => undefined);
      }
    } catch {
      // Ignore if table/chain does not exist yet.
    }
    await this.runCmd([this.nftBin, "delete", "chain", "bridge", "openci_vps_l2", chain]).catch(() => undefined);
  }

  private async setupTap(ifname: string, macAddr: string, guestIp: string): Promise<void> {
    if (!/^tap\d{1,5}$/.test(ifname)) throw new Error(`invalid tap interface name: ${ifname}`);
    await this.runCmd([this.ipBin, "tuntap", "add", "dev", ifname, "mode", "tap"]);
    try {
      await this.runCmd([this.ipBin, "link", "set", "dev", ifname, "master", this.tapBridge]);
      // L2 bridge port isolation + disable dynamic MAC learning/flooding so a guest with root cannot poison bridge FDB (VPS-B2 & Review #5).
      await this.runCmd([this.ipBin, "link", "set", "dev", ifname, "type", "bridge_slave", "isolated", "on", "learning", "off", "flood", "off"]);
      await this.runCmd([this.bridgeBin, "fdb", "replace", macAddr, "dev", ifname, "master", "static"]);
      // Pin TAP to its assigned MAC + IPv4 (IP & ARP) in kernel bridge prerouting before bringing link UP (Review #5).
      await this.removeTapAntiSpoof(ifname);
      await this.installTapAntiSpoof(ifname, macAddr, guestIp);
      await this.runCmd([this.ipBin, "link", "set", "dev", ifname, "up"]);
      // Enforce guest-to-WAN upload limit (TAP ingress on host side, VPS-B3).
      await this.runCmd([this.tcBin, "qdisc", "replace", "dev", ifname, "handle", "ffff:", "ingress"]);
      await this.runCmd([
        this.tcBin, "filter", "replace", "dev", ifname, "parent", "ffff:", "protocol", "all", "prio", "1",
        "u32", "match", "u32", "0", "0", "police", "rate", `${this.egressRateMbit}mbit`, "burst", "256k", "drop", "flowid", ":1",
      ]);
    } catch (error) {
      await this.teardownTap(ifname);
      throw error;
    }
  }

  private async teardownTap(ifname: string): Promise<void> {
    await this.removeTapAntiSpoof(ifname);
    try {
      const proc = Bun.spawn([this.ipBin, "link", "del", "dev", ifname], { stdout: "ignore", stderr: "ignore" });
      await proc.exited;
    } catch {
      // Best-effort cleanup if device was already removed.
    }
  }

  /** Removes leftover tap<cid> devices attached to our bridge from a prior agent crash (VPS-B6). */
  async cleanOrphanTaps(activeTapIfnames: ReadonlySet<string>, brifDir = `/sys/class/net/${this.tapBridge}/brif`): Promise<string[]> {
    if (!existsSync(brifDir)) return [];
    const removed: string[] = [];
    for (const ifname of readdirSync(brifDir)) {
      if (!/^tap\d{1,5}$/.test(ifname)) continue;
      if (activeTapIfnames.has(ifname)) continue;
      await this.teardownTap(ifname);
      removed.push(ifname);
    }
    return removed;
  }

  async createOverlay(baseImagePath: string, overlayPath: string): Promise<void> {
    await this.runCmd([this.qemuImgBin, "create", "-f", "qcow2", "-F", "qcow2", "-b", baseImagePath, overlayPath]);
  }

  async spawn(spec: DirectBootVmSpec): Promise<VmProcess> {
    const guestIp = spec.guestIp ?? deterministicGuestIp(spec.vsockCid);
    await this.setupTap(spec.tapIfname, spec.macAddr, guestIp);
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      const args = buildQemuDirectBootArgs(spec);
      proc = Bun.spawn([this.qemuBin, ...args], {
        stdout: "ignore",
        stderr: "ignore",
      });
    } catch (error) {
      await this.teardownTap(spec.tapIfname);
      throw error;
    }
    const exited = proc.exited.finally(() => this.teardownTap(spec.tapIfname));
    return {
      exited,
      kill: async () => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Process may have already exited.
        }
        await exited.catch(() => undefined);
      },
    };
  }

  async removeOverlay(overlayPath: string): Promise<void> {
    removeOverlayFile(overlayPath);
  }
}

export type BootstrapRelayResponse = {
  runId: string;
  nodeId: string;
  tokenHash: string;
  envelope: SealedBootstrap;
};

type AgentDeps = {
  config: VpsAgentConfig;
  driver: VmDriver;
  checkSwapOff?: () => boolean;
  checkVsockBridge?: () => boolean;
  fetchFn?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
};

type PendingToken = {
  jobId: string;
  ref: string;
  bootToken: string;
};

function sameSecret(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

const MAX_RETAINED_CLOSED = 200;

export class VpsAgent {
  private readonly jobs = new Map<string, ManagedVmRecord>();
  private readonly refToJobId = new Map<string, string>();
  private readonly procs = new Map<string, VmProcess>();
  private readonly deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  /** Strictly in-memory map from guest virtio-vsock CID to single-use boot token. Deleted on first relay or VM exit. */
  private readonly pendingTokensByCid = new Map<number, PendingToken>();
  private readonly startingPromises = new Set<Promise<void>>();
  private shuttingDown = false;
  private nextCid = 100;
  private readonly checkSwapOff: () => boolean;
  private readonly checkVsockBridge: () => boolean;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: AgentDeps) {
    this.checkSwapOff = deps.checkSwapOff ?? (() => isSwapOff());
    this.checkVsockBridge = deps.checkVsockBridge ?? (() => true);
    this.fetchFn = deps.fetchFn ?? fetch;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((msg) => console.error(`vps-agent[${deps.config.nodeId}]: ${msg}`));
  }

  /** Removes any leftover overlay disks from a previous crash before accepting new jobs. */
  cleanupOrphans(): string[] {
    mkdirSync(this.deps.config.overlayDir, { recursive: true });
    const active = new Set([...this.jobs.values()].filter((j) => j.status === "starting" || j.status === "running").map((j) => j.id));
    return cleanOrphanOverlays(this.deps.config.overlayDir, active);
  }

  /** Removes leftover TAP devices attached to the guest bridge from a previous crash (VPS-B6). */
  async cleanupOrphanTaps(): Promise<string[]> {
    if (!this.deps.driver.cleanOrphanTaps) return [];
    const activeTaps = new Set(
      [...this.jobs.values()]
        .filter((j) => j.status === "starting" || j.status === "running")
        .map((j) => `tap${j.vsockCid}`),
    );
    return this.deps.driver.cleanOrphanTaps(activeTaps);
  }

  private resolveStablePath(p: string): string {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  }

  private allocateCid(): number {
    const active = [...this.jobs.values()].filter((j) => j.status === "starting" || j.status === "running");
    const inUse = new Set(active.map((j) => j.vsockCid));
    const inUseIps = new Set(active.map((j) => deterministicGuestIp(j.vsockCid, this.deps.config.bridgeCidr)));
    for (let tries = 0; tries < 10_000; tries++) {
      const candidate = this.nextCid++;
      if (this.nextCid > 60_000) this.nextCid = 100;
      if (inUse.has(candidate)) continue;
      const ip = deterministicGuestIp(candidate, this.deps.config.bridgeCidr);
      if (!inUseIps.has(ip)) return candidate;
    }
    throw new Error("no free vsock CID or guest IP available");
  }

  private activeSizes(): RunnerSize[] {
    const out: RunnerSize[] = [];
    for (const j of this.jobs.values()) {
      if (j.status === "starting" || j.status === "running") out.push(j.size);
    }
    return out;
  }

  private pruneClosed(): void {
    const closed = [...this.jobs.values()]
      .filter((j) => j.status !== "starting" && j.status !== "running")
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    while (closed.length > MAX_RETAINED_CLOSED) {
      const oldest = closed.shift()!;
      this.jobs.delete(oldest.id);
      if (this.refToJobId.get(oldest.ref) === oldest.id) this.refToJobId.delete(oldest.ref);
    }
  }

  private toWireJob(j: ManagedVmRecord) {
    const now = this.now();
    const seconds = j.startedAt === null
      ? 0
      : j.endedAt !== null
        ? j.seconds
        : Math.max(0, Math.floor((now - j.startedAt) / 1000));
    return {
      id: j.id,
      ref: j.ref,
      status: j.status,
      startedAt: j.startedAt,
      endedAt: j.endedAt,
      seconds,
      noCharge: j.noCharge,
    };
  }

  health() {
    const swapOff = this.checkSwapOff();
    const vsockBridgeOk = this.checkVsockBridge();
    const active = this.activeSizes();
    return {
      ok: !this.shuttingDown && (!this.deps.config.requireSwapOff || swapOff) && vsockBridgeOk,
      nodeId: this.deps.config.nodeId,
      totalVcpu: this.deps.config.totalVcpu,
      totalMemGib: this.deps.config.totalMemGib,
      reservedMemGib: this.deps.config.reservedMemGib,
      swapOff,
      vsockBridgeOk,
      activeJobs: active.length,
    };
  }

  /**
   * Relays a guest VM's ephemeral X25519 public key over virtio-vsock to the control plane's
   * /internal/vps/bootstrap endpoint, attaching the single-use boot token bound to `peerCid`
   * and deleting that token from agent memory immediately. Plaintext jitconfig never passes through here.
   */
  async relayBootstrap(peerCid: number, pubkey: string): Promise<BootstrapRelayResponse> {
    if (!isValidX25519PublicKey(pubkey)) throw new Error("invalid guest X25519 public key");
    const pending = this.pendingTokensByCid.get(peerCid);
    if (!pending) throw new Error("no pending boot token for guest CID");
    // Delete immediately before awaiting network so a second request from the same guest fails locally too.
    this.pendingTokensByCid.delete(peerCid);
    const res = await this.fetchFn(`${this.deps.config.controlOrigin}/internal/vps/bootstrap`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${this.deps.config.agentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        nodeId: this.deps.config.nodeId,
        bootToken: pending.bootToken,
        pubkey,
      }),
    });
    if (!res.ok) {
      throw new Error(`control plane bootstrap rejected (${res.status})`);
    }
    // Keep job status in "starting" (startedAt = null) until the guest confirms decryption succeeded
    // via markRunnerStarted(peerCid) right before releasing jitconfig to actions/runner (N-4).
    return await res.json() as BootstrapRelayResponse;
  }

  /**
   * Transitions a VM from "starting" to "running" once the guest confirms decryption succeeded
   * and is ready to hand jitconfig to actions/runner over stdin. Prevents pre-runner boot failures from being marked "done" or billed.
   */
  markRunnerStarted(peerCid: number): boolean {
    for (const job of this.jobs.values()) {
      if (job.vsockCid === peerCid && job.status === "starting") {
        job.status = "running";
        job.startedAt ??= this.now();
        return true;
      }
    }
    return false;
  }

  async sendHeartbeat(): Promise<void> {
    const h = this.health();
    // Never push a healthy heartbeat when the node is shutting down, swap is enabled, or the vsock bridge is down (VPS-B7).
    if (!h.ok) return;
    const res = await this.fetchFn(
      `${this.deps.config.controlOrigin}/internal/vps/nodes/${encodeURIComponent(this.deps.config.nodeId)}/heartbeat`,
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        headers: {
          authorization: `Bearer ${this.deps.config.agentToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          swapOff: h.swapOff,
          totalVcpu: h.totalVcpu,
          totalMemGib: h.totalMemGib,
          reservedMemGib: h.reservedMemGib,
        }),
      },
    );
    if (!res.ok) throw new Error(`heartbeat HTTP ${res.status}`);
  }

  private async startJob(body: Record<string, unknown>): Promise<Response> {
    if (this.shuttingDown) {
      return Response.json({ error: "Agent is shutting down", code: "shutting_down" }, { status: 503 });
    }
    const swapOff = this.checkSwapOff();
    if (this.deps.config.requireSwapOff && !swapOff) {
      return Response.json({ error: "Host swap must be disabled", code: "swap_enabled" }, { status: 503 });
    }
    if (!this.checkVsockBridge()) {
      return Response.json({ error: "vsock bootstrap bridge is unavailable", code: "vsock_unavailable" }, { status: 503 });
    }
    const ref = typeof body.ref === "string" && body.ref.length > 0 && body.ref.length <= 128 ? body.ref : null;
    const bootToken = typeof body.bootToken === "string" && body.bootToken.length >= 32 && body.bootToken.length <= 128 ? body.bootToken : null;
    const minVcpu = typeof body.minVcpu === "number" && Number.isSafeInteger(body.minVcpu) && body.minVcpu >= 1 ? body.minVcpu : null;
    const minMemoryGiB = typeof body.minMemoryGiB === "number" && Number.isSafeInteger(body.minMemoryGiB) && body.minMemoryGiB >= 1 ? body.minMemoryGiB : null;
    const maxSeconds = typeof body.maxSeconds === "number" && Number.isSafeInteger(body.maxSeconds) && body.maxSeconds >= 60 && body.maxSeconds <= 86_400 ? body.maxSeconds : null;
    if (!ref || !bootToken || !minVcpu || !minMemoryGiB || !maxSeconds) {
      return Response.json({ error: "Invalid start parameters", code: "invalid_request" }, { status: 400 });
    }
    // Idempotent by ref: same ref returns existing VM record.
    const existingId = this.refToJobId.get(ref);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (existing) return Response.json({ job: this.toWireJob(existing) }, { status: 200 });
    }
    const size: RunnerSize = { minVcpu, minMemoryGiB };
    const host = {
      totalVcpu: this.deps.config.totalVcpu,
      totalMemGib: this.deps.config.totalMemGib,
      reservedMemGib: this.deps.config.reservedMemGib,
    };
    if (!canFitVm(host, this.activeSizes(), size)) {
      return Response.json({ error: "No free capacity after host RAM reservation", code: "no_capacity" }, { status: 409 });
    }

    mkdirSync(this.deps.config.overlayDir, { recursive: true });
    const id = `vps_${randomBytes(12).toString("base64url")}`;
    const vsockCid = this.allocateCid();
    const overlay = overlayPathFor(this.deps.config.overlayDir, id);
    // Pin symlink targets once per VM launch so a concurrent golden image swap cannot mix kernel/initrd/rootfs versions.
    const baseImagePath = this.resolveStablePath(this.deps.config.baseImagePath);
    const kernelPath = this.resolveStablePath(this.deps.config.kernelPath);
    const initrdPath = this.resolveStablePath(this.deps.config.initrdPath);
    const rec: ManagedVmRecord = {
      id,
      ref,
      status: "starting",
      startedAt: null,
      endedAt: null,
      seconds: 0,
      noCharge: false,
      size,
      vsockCid,
      overlayPath: overlay,
      maxSeconds,
    };
    this.jobs.set(id, rec);
    this.refToJobId.set(ref, id);
    this.pendingTokensByCid.set(vsockCid, { jobId: id, ref, bootToken });

    let releaseStart!: () => void;
    const startTracker = new Promise<void>((r) => { releaseStart = r; });
    this.startingPromises.add(startTracker);
    try {
      await this.deps.driver.createOverlay(baseImagePath, overlay);
      // Re-check after async overlay creation in case stopJobById/stopAll ran concurrently (VPS-B5).
      if (this.shuttingDown || rec.status !== "starting") {
        this.pendingTokensByCid.delete(vsockCid);
        await this.deps.driver.removeOverlay(overlay).catch(() => undefined);
        return Response.json({ error: "Job was stopped before VM launch", code: "job_stopped" }, { status: 409 });
      }
      const spec: DirectBootVmSpec = {
        jobId: id,
        vsockCid,
        vsockPort: this.deps.config.vsockPort,
        vcpu: minVcpu,
        memoryGiB: minMemoryGiB,
        kernelPath,
        initrdPath,
        overlayPath: overlay,
        tapIfname: `tap${vsockCid}`,
        macAddr: deterministicMac(vsockCid),
        guestIp: deterministicGuestIp(vsockCid, this.deps.config.bridgeCidr),
        guestPrefix: this.deps.config.guestPrefix,
        guestGateway: this.deps.config.guestGateway,
        guestDns: this.deps.config.guestDns,
      };
      const proc = await this.deps.driver.spawn(spec);
      // Re-check after async spawn in case stopJobById/stopAll ran while QEMU/TAP was starting (VPS-B5).
      if (this.shuttingDown || rec.status !== "starting") {
        this.pendingTokensByCid.delete(vsockCid);
        await proc.kill().catch(() => undefined);
        await this.deps.driver.removeOverlay(overlay).catch(() => undefined);
        return Response.json({ error: "Job was stopped during VM launch", code: "job_stopped" }, { status: 409 });
      }
      // Keep status="starting" and startedAt=null until the guest actually bootstraps over virtio-vsock,
      // so a pre-bootstrap VM crash settles as unstarted (0 seconds, free).
      this.procs.set(id, proc);
      const timer = setTimeout(() => {
        void this.stopJobById(id, "stopped");
      }, (maxSeconds + 30) * 1000);
      this.deadlines.set(id, timer);
      void proc.exited.then(
        (exitCode) => this.onVmExited(id, exitCode),
        () => this.onVmExited(id, 1),
      );
      return Response.json({ job: this.toWireJob(rec) }, { status: 201 });
    } catch (error) {
      this.pendingTokensByCid.delete(vsockCid);
      if (rec.status === "starting") {
        this.jobs.delete(id);
        if (this.refToJobId.get(ref) === id) this.refToJobId.delete(ref);
      }
      await this.deps.driver.removeOverlay(overlay).catch(() => undefined);
      this.log(`failed to spawn VM for ${ref}: ${error instanceof Error ? error.message : String(error)}`);
      return Response.json({ error: "Failed to start VM", code: "spawn_failed" }, { status: 503 });
    } finally {
      this.startingPromises.delete(startTracker);
      releaseStart();
    }
  }

  private async onVmExited(id: string, exitCode: number): Promise<void> {
    const timer = this.deadlines.get(id);
    if (timer) {
      clearTimeout(timer);
      this.deadlines.delete(id);
    }
    this.procs.delete(id);
    const rec = this.jobs.get(id);
    if (!rec) return;
    this.pendingTokensByCid.delete(rec.vsockCid);
    const rawEnded = this.now();
    const ended = rec.startedAt !== null ? Math.max(rec.startedAt, rawEnded) : rawEnded;
    if (rec.status === "starting" || rec.status === "running") {
      // A VM that powered off cleanly before guest bootstrap ever succeeded (status still "starting") failed to bootstrap.
      rec.status = exitCode === 0 && rec.status === "running" ? "done" : "failed";
      rec.endedAt = ended;
      rec.seconds = rec.startedAt !== null ? Math.max(0, Math.floor((ended - rec.startedAt) / 1000)) : 0;
    }
    await this.deps.driver.removeOverlay(rec.overlayPath).catch((err) => {
      this.log(`failed to remove overlay ${rec.overlayPath}: ${err instanceof Error ? err.message : String(err)}`);
    });
    this.pruneClosed();
  }

  async stopJobById(id: string, terminalStatus: "stopped" | "failed" = "stopped"): Promise<boolean> {
    const rec = this.jobs.get(id);
    if (!rec) return false;
    this.pendingTokensByCid.delete(rec.vsockCid);
    const timer = this.deadlines.get(id);
    if (timer) {
      clearTimeout(timer);
      this.deadlines.delete(id);
    }
    if (rec.status === "starting" || rec.status === "running") {
      const rawEnded = this.now();
      rec.status = terminalStatus;
      rec.endedAt = rec.startedAt !== null ? Math.max(rec.startedAt, rawEnded) : rawEnded;
      rec.seconds = rec.startedAt !== null ? Math.max(0, Math.floor((rec.endedAt - rec.startedAt) / 1000)) : 0;
    }
    const proc = this.procs.get(id);
    this.procs.delete(id);
    if (proc) await proc.kill();
    await this.deps.driver.removeOverlay(rec.overlayPath).catch(() => undefined);
    this.pruneClosed();
    return true;
  }

  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    const activeIds = [...this.jobs.values()]
      .filter((j) => j.status === "starting" || j.status === "running")
      .map((j) => j.id);
    await Promise.all(activeIds.map((id) => this.stopJobById(id, "stopped")));
    if (this.startingPromises.size > 0) {
      await Promise.allSettled([...this.startingPromises]);
    }
  }

  private isAuthorized(req: Request): boolean {
    const header = req.headers.get("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    return token.length > 0 && sameSecret(token, this.deps.config.agentToken);
  }

  async fetch(req: Request): Promise<Response> {
    if (!this.isAuthorized(req)) {
      return Response.json({ error: "Unauthorized" }, { status: 401, headers: { "www-authenticate": "Bearer" } });
    }
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === "GET" && path === "/v1/health") {
      return Response.json(this.health(), { status: 200 });
    }
    if (req.method === "GET" && path === "/v1/jobs") {
      return Response.json({ jobs: [...this.jobs.values()].map((j) => this.toWireJob(j)) }, { status: 200 });
    }
    if (req.method === "POST" && path === "/v1/jobs") {
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400 });
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return Response.json({ error: "Body must be JSON object" }, { status: 400 });
      }
      return this.startJob(body as Record<string, unknown>);
    }
    const jobMatch = /^\/v1\/jobs\/(vps_[A-Za-z0-9_-]{8,64})$/.exec(path);
    if (jobMatch && req.method === "GET") {
      const rec = this.jobs.get(jobMatch[1]!);
      if (!rec) return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json({ job: this.toWireJob(rec) }, { status: 200 });
    }
    const stopMatch = /^\/v1\/jobs\/(vps_[A-Za-z0-9_-]{8,64})\/stop$/.exec(path);
    if (stopMatch && req.method === "POST") {
      const ok = await this.stopJobById(stopMatch[1]!, "stopped");
      if (!ok) return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json({ ok: true }, { status: 200 });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  }
}

const MAX_RELAY_LINE_BYTES = 4096;
const RELAY_IDLE_TIMEOUT_MS = 15_000;

/**
 * Starts a host-only (0600) Unix domain socket bootstrap relay.
 * In production this is paired with `socat -t 20 -T 15 VSOCK-LISTEN:<port>,reuseaddr,fork,max-children=32` invoking
 * `vps/agent/vsock-peer.ts`, which injects the kernel-authenticated guest CID (`SOCAT_PEERADDR`)
 * so one guest VM can never spoof another VM's CID.
 * Each connection processes at most one JSON line (`<= 4096` bytes): `{ cid: number, pubkey: string }`.
 */
export function startBootstrapRelaySocket(socketPath: string, agent: VpsAgent, idleTimeoutMs = RELAY_IDLE_TIMEOUT_MS) {
  removeOverlayFile(socketPath);
  const listener = Bun.listen<{ buf: string; handled: boolean; timer: ReturnType<typeof setTimeout> | null }>({
    unix: socketPath,
    socket: {
      open(socket) {
        const timer = setTimeout(() => {
          if (socket.data && !socket.data.handled) {
            socket.data.handled = true;
            try {
              socket.write(`${JSON.stringify({ ok: false, error: "bootstrap relay timeout" })}\n`);
            } catch {
              // Ignore write failure on closing socket.
            }
            socket.end();
          }
        }, idleTimeoutMs);
        socket.data = { buf: "", handled: false, timer };
      },
      data(socket, chunk) {
        if (socket.data.handled) return;
        socket.data.buf += Buffer.from(chunk).toString("utf8");
        if (socket.data.buf.length > MAX_RELAY_LINE_BYTES) {
          socket.data.handled = true;
          if (socket.data.timer) clearTimeout(socket.data.timer);
          socket.data.timer = null;
          socket.write(`${JSON.stringify({ ok: false, error: "bootstrap relay request too large" })}\n`);
          socket.end();
          return;
        }
        const nl = socket.data.buf.indexOf("\n");
        if (nl === -1) return;
        socket.data.handled = true;
        if (socket.data.timer) clearTimeout(socket.data.timer);
        socket.data.timer = null;
        const line = socket.data.buf.slice(0, nl).trim();
        socket.data.buf = "";
        void (async () => {
          try {
            const parsed = JSON.parse(line) as { cid?: unknown; pubkey?: unknown; event?: unknown };
            if (typeof parsed.cid !== "number" || !Number.isSafeInteger(parsed.cid)) {
              throw new Error("invalid bootstrap relay request");
            }
            if (parsed.event === "runner_started") {
              const ok = agent.markRunnerStarted(parsed.cid);
              socket.write(`${JSON.stringify(ok ? { ok: true } : { ok: false, error: "no starting VM for guest CID" })}\n`);
              return;
            }
            if (typeof parsed.pubkey !== "string") {
              throw new Error("invalid bootstrap relay request");
            }
            const reply = await agent.relayBootstrap(parsed.cid, parsed.pubkey);
            socket.write(`${JSON.stringify({ ok: true, ...reply })}\n`);
          } catch (error) {
            socket.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "bootstrap failed" })}\n`);
          } finally {
            socket.end();
          }
        })();
      },
      close(socket) {
        if (socket.data?.timer) {
          clearTimeout(socket.data.timer);
          socket.data.timer = null;
        }
      },
      error(socket) {
        if (socket.data?.timer) {
          clearTimeout(socket.data.timer);
          socket.data.timer = null;
        }
      },
    },
  });
  try {
    chmodSync(socketPath, 0o600);
  } catch {
    // Ignore on platforms where chmod on unix socket path is unsupported.
  }
  return listener;
}
