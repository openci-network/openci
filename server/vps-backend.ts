import type { Database } from "bun:sqlite";
import { SponsorError, type RunnerJob, type RunnerSize } from "./sponsor";
import type { VpsAgentClient, VpsNodeHealth, VpsNodeTarget, VpsStartInput } from "./backend";
import {
  computeNodeCapacity,
  VPS_HEARTBEAT_TTL_MS,
  VpsBootTokens,
  VpsNodes,
  type VpsNode,
} from "./vps-store";

const RUNNER_JOB_STATUSES = ["starting", "running", "done", "stopped", "failed"] as const;
const VPS_JOB_ID = /^vps_[A-Za-z0-9_-]{8,64}$/;
const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function uint(n: unknown): number {
  if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) return n;
  throw new Error("invalid VPS agent integer");
}

function parseVpsJob(raw: unknown, nodeId: string): RunnerJob {
  const v = record(raw) && record(raw.job) ? raw.job : raw;
  if (!record(v) || typeof v.id !== "string" || !VPS_JOB_ID.test(v.id) || typeof v.status !== "string" ||
      !(RUNNER_JOB_STATUSES as readonly string[]).includes(v.status)) {
    throw new Error("unexpected VPS agent runner job");
  }
  const start = v.startedAt == null ? null : uint(v.startedAt);
  const end = v.endedAt == null ? null : uint(v.endedAt);
  if (start !== null && end !== null && end < start) throw new Error("unexpected VPS agent runner job");
  return {
    id: v.id,
    ref: typeof v.ref === "string" ? v.ref : null,
    status: v.status as RunnerJob["status"],
    runner: `VPS-${nodeId}`,
    start,
    end,
    seconds: uint(v.seconds ?? 0),
    charged: 0,
    // VPS billing rate is controlled by account_plans.rate_uusd_per_sec, not the VPS agent; keep rate=null so observe() preserves reserveVps().
    rate: null,
    providerListing: true,
    noCharge: v.noCharge === true,
  };
}

export type VpsAgentAuth =
  | string
  | { defaultToken?: string | null; nodeTokens?: ReadonlyMap<string, string> };

export class HttpVpsAgentClient implements VpsAgentClient {
  readonly #defaultToken: string | null;
  readonly #nodeTokens: ReadonlyMap<string, string>;
  readonly #fetch: typeof fetch;

  constructor(auth: VpsAgentAuth, request: typeof fetch = fetch) {
    if (typeof auth === "string") {
      if (auth.length < 32) throw new Error("invalid VPS agent token");
      this.#defaultToken = auth;
      this.#nodeTokens = new Map();
    } else {
      const def = auth.defaultToken ?? null;
      const map = auth.nodeTokens ?? new Map<string, string>();
      if (def !== null && def.length < 32) throw new Error("invalid VPS agent token");
      for (const [, tok] of map) {
        if (tok.length < 32) throw new Error("invalid VPS node token");
      }
      if (def === null && map.size === 0) throw new Error("at least one VPS agent token is required");
      this.#defaultToken = def;
      this.#nodeTokens = map;
    }
    this.#fetch = request;
  }

  private tokenFor(nodeId: string): string {
    const dedicated = this.#nodeTokens.get(nodeId);
    if (dedicated) return dedicated;
    if (this.#defaultToken) return this.#defaultToken;
    throw new Error(`no VPS agent token configured for node ${nodeId}`);
  }

  private async request(node: VpsNodeTarget, path: string, method: "GET" | "POST", body?: unknown, timeoutMs = 15_000): Promise<unknown> {
    const res = await this.#fetch(`${node.url}${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${this.tokenFor(node.id)}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      let code: string | null = null;
      try {
        const parsed = await res.json() as { code?: unknown };
        if (typeof parsed.code === "string" && /^[a-z_]{1,40}$/.test(parsed.code)) code = parsed.code;
      } catch {
        // Ignore non-JSON error bodies.
      }
      throw new SponsorError(res.status, code);
    }
    return res.json();
  }

  async health(node: VpsNodeTarget): Promise<VpsNodeHealth> {
    const data = await this.request(node, "/v1/health", "GET", undefined, 5_000);
    if (!record(data) || typeof data.ok !== "boolean" || typeof data.swapOff !== "boolean") {
      throw new Error("unexpected VPS agent health response");
    }
    return {
      ok: data.ok,
      totalVcpu: uint(data.totalVcpu),
      totalMemGib: uint(data.totalMemGib),
      reservedMemGib: typeof data.reservedMemGib === "number" && Number.isFinite(data.reservedMemGib) ? data.reservedMemGib : 2,
      swapOff: data.swapOff,
      activeJobs: uint(data.activeJobs ?? 0),
    };
  }

  async startJob(node: VpsNodeTarget, input: VpsStartInput): Promise<RunnerJob> {
    const data = await this.request(node, "/v1/jobs", "POST", input, 30_000);
    return parseVpsJob(data, node.id);
  }

  async job(node: VpsNodeTarget, jobId: string): Promise<RunnerJob | null> {
    try {
      const data = await this.request(node, `/v1/jobs/${encodeURIComponent(jobId)}`, "GET", undefined, 8_000);
      return parseVpsJob(data, node.id);
    } catch (error) {
      if (error instanceof SponsorError && error.status === 404) return null;
      throw error;
    }
  }

  async jobs(node: VpsNodeTarget): Promise<RunnerJob[]> {
    const data = await this.request(node, "/v1/jobs", "GET", undefined, 8_000);
    if (!record(data) || !Array.isArray(data.jobs)) throw new Error("unexpected VPS agent jobs list");
    return data.jobs.map((job) => parseVpsJob({ job }, node.id));
  }

  async stopJob(node: VpsNodeTarget, jobId: string): Promise<void> {
    try {
      await this.request(node, `/v1/jobs/${encodeURIComponent(jobId)}/stop`, "POST", {}, 10_000);
    } catch (error) {
      if (error instanceof SponsorError && error.status === 404) return;
      throw error;
    }
  }
}

export type VpsPickResult =
  | { kind: "free"; node: VpsNode }
  | { kind: "busy" }
  | { kind: "none" };

const HEARTBEAT_POLL_INTERVAL_MS = 15_000;

export class VpsBackend {
  readonly nodes: VpsNodes;
  readonly tokens: VpsBootTokens;
  private readonly lastPollAt = new Map<string, number>();

  constructor(
    db: Database,
    readonly agent: VpsAgentClient,
    private readonly now: () => number,
    private readonly log: (message: string) => void = () => {},
    readonly heartbeatTtlMs = VPS_HEARTBEAT_TTL_MS,
  ) {
    this.nodes = new VpsNodes(db, now);
    this.tokens = new VpsBootTokens(db, now);
  }

  /** Probes enabled nodes — and draining nodes that still hold active orders — in parallel without head-of-line blocking ticks. */
  async pollHeartbeats(): Promise<void> {
    const now = this.now();
    const activeNodes = new Set(this.nodes.activeSizesByNode().keys());
    const due = this.nodes.list().filter((node) => {
      if (!node.enabled && !activeNodes.has(node.id)) return false;
      const lastPoll = this.lastPollAt.get(node.id);
      if (lastPoll !== undefined && now - lastPoll < HEARTBEAT_POLL_INTERVAL_MS) return false;
      if (node.lastHeartbeatAt !== null && now - node.lastHeartbeatAt < HEARTBEAT_POLL_INTERVAL_MS) return false;
      return true;
    });
    if (due.length === 0) return;
    await Promise.allSettled(due.map(async (node) => {
      this.lastPollAt.set(node.id, now);
      try {
        const h = await this.agent.health(node);
        if (h.ok) {
          this.nodes.recordHeartbeat(node.id, {
            swapOff: h.swapOff,
            totalVcpu: h.totalVcpu,
            totalMemGib: h.totalMemGib,
            reservedMemGib: h.reservedMemGib,
          });
        } else {
          this.nodes.recordUnhealthy(node.id, {
            swapOff: h.swapOff,
            message: h.swapOff ? "health check returned ok=false" : "health check returned ok=false (swap enabled)",
          });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.nodes.recordError(node.id, msg);
        this.log(`vps node ${node.id} health check failed: ${msg}`);
      }
    }));
  }

  /**
   * Picks the least-loaded healthy VPS node that can fit `size` after subtracting the
   * mandatory host reserved RAM (>= 1.5 GiB). Only nodes with healthy=true, swapOff=true,
   * and a fresh heartbeat are eligible; if an enabled node is big enough but temporarily offline/busy, returns "busy".
   */
  pickNode(size: RunnerSize, failing: ReadonlySet<string> = new Set()): VpsPickResult {
    const now = this.now();
    const enabled = this.nodes.list().filter((n) => n.enabled);
    if (enabled.length === 0) return { kind: "busy" };
    const anyNodeBigEnough = enabled.some((node) => {
      const cap = computeNodeCapacity(node, []);
      return cap.usableVcpu >= size.minVcpu && cap.usableMemGib >= size.minMemoryGiB;
    });
    if (!anyNodeBigEnough) return { kind: "none" };
    const eligible = enabled.filter((n) =>
      n.healthy && n.swapOff && n.lastHeartbeatAt !== null && now - n.lastHeartbeatAt <= this.heartbeatTtlMs,
    );
    if (eligible.length === 0) return { kind: "busy" };
    const activeByNode = this.nodes.activeSizesByNode();
    const candidates: { node: VpsNode; freeMemGib: number; activeCount: number; failed: number }[] = [];
    for (const node of eligible) {
      const cap = computeNodeCapacity(node, activeByNode.get(node.id) ?? []);
      if (cap.freeVcpu >= size.minVcpu && cap.freeMemGib >= size.minMemoryGiB) {
        candidates.push({ node, freeMemGib: cap.freeMemGib, activeCount: cap.activeCount, failed: failing.has(node.id) ? 1 : 0 });
      }
    }
    if (candidates.length === 0) return { kind: "busy" };
    // Prefer non-failing nodes, then fewest active VMs (spreads matrix jobs across nodes), then most free RAM.
    candidates.sort((a, b) => a.failed - b.failed || a.activeCount - b.activeCount || b.freeMemGib - a.freeMemGib || a.node.id.localeCompare(b.node.id));
    return { kind: "free", node: candidates[0]!.node };
  }

  /** Mints a 1-time boot token bound to (runId, node.id) and asks the VPS agent to boot a disposable VM. */
  async startVm(node: VpsNode, input: { ref: string; maxSeconds: number; size: RunnerSize }): Promise<RunnerJob> {
    const minted = this.tokens.mint(input.ref, node.id);
    try {
      return await this.agent.startJob(node, {
        ref: input.ref,
        bootToken: minted.token,
        maxSeconds: input.maxSeconds,
        minVcpu: input.size.minVcpu,
        minMemoryGiB: input.size.minMemoryGiB,
      });
    } catch (error) {
      // Only revoke immediately when the agent definitively rejected the start (4xx or 503).
      // On uncertain network/500/502/504 errors the VM may have actually booted and will need this token to bootstrap.
      if (error instanceof SponsorError && (error.status < 500 || error.status === 503)) {
        this.tokens.revokeForRun(input.ref);
      }
      throw error;
    }
  }

  deadNodes(): VpsNode[] {
    return this.nodes.deadNodesWithOrders(this.now(), this.heartbeatTtlMs);
  }
}
