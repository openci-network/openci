import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { DAY_MS, type RunnerSize } from "./sponsor";
import { JIT_TIMEOUT_SEC, runnerSize } from "./jit";
import { sha256Hex } from "./vps-crypto";

/** Host OS + QEMU + Docker overhead reserved on every VPS node before allocating guest VMs. */
export const MIN_HOST_RESERVED_MEM_GIB = 1.5;
export const DEFAULT_HOST_RESERVED_MEM_GIB = 2;
export const VPS_HEARTBEAT_TTL_MS = 90_000;
export const BOOT_TOKEN_TTL_MS = 90_000;
export const MAX_REPO_CONCURRENCY = 40;
export const MAX_PLAN_TIMEOUT_SEC = 86_400;

export type PlanTier = "free" | "paid";

export type AccountPlan = {
  userId: number;
  tier: PlanTier;
  repoConcurrency: number;
  maxTimeoutSec: number;
  dailyBudgetUusd: number | null;
  rateUusdPerSec: number;
  updatedAt: number;
};

export type AccountPlanInput = {
  tier: PlanTier;
  repoConcurrency?: number;
  maxTimeoutSec?: number;
  dailyBudgetUusd?: number | null;
  rateUusdPerSec?: number;
};

export type VpsNode = {
  id: string;
  url: string;
  totalVcpu: number;
  totalMemGib: number;
  reservedMemGib: number;
  enabled: boolean;
  swapOff: boolean;
  healthy: boolean;
  lastHeartbeatAt: number | null;
  lastError: string | null;
  updatedAt: number;
};

export type VpsNodeInput = {
  id: string;
  url: string;
  totalVcpu: number;
  totalMemGib: number;
  reservedMemGib?: number;
  enabled?: boolean;
  swapOff?: boolean;
};

export type NodeFreeCapacity = {
  usableVcpu: number;
  usableMemGib: number;
  freeVcpu: number;
  freeMemGib: number;
  activeCount: number;
};

const NODE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FORBIDDEN_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

function parseIpv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n < 0 || n > 255)) return null;
  return parts as [number, number, number, number];
}

function isPrivateMeshIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918 / VPC)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (Tailscale / WireGuard CGNAT)
  return false;
}

function isForbiddenIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0 || a === 127) return true; // unspecified / loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function expandIpv6(raw: string): number[] | null {
  if (raw.includes(".")) return null; // Reject embedded IPv4-mapped forms separately
  const halves = raw.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const nums: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

export function parseVpsNodeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("invalid VPS node url");
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("VPS node url must be a bare http(s) origin without credentials, path, query, or fragment");
  }
  const rawHost = url.hostname.toLowerCase();
  const host = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost;
  if (!host || FORBIDDEN_HOSTNAMES.has(host) || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error("VPS node url host is forbidden");
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    const inner = host.slice(1, -1);
    if (inner.includes(".")) throw new Error("IPv4-mapped IPv6 VPS node urls are forbidden");
    const groups = expandIpv6(inner);
    if (!groups) throw new Error("invalid IPv6 VPS node url");
    const allZero = groups.every((g) => g === 0);
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    const isIpv4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    const isLinkLocal = (groups[0]! & 0xffc0) === 0xfe80;
    const isMulticast = (groups[0]! & 0xff00) === 0xff00;
    const isAwsMetadata = groups[0] === 0xfd00 && groups[1] === 0x0ec2 && groups.slice(2, 7).every((g) => g === 0) && groups[7] === 0x0254;
    if (allZero || isLoopback || isIpv4Mapped || isLinkLocal || isMulticast || isAwsMetadata) {
      throw new Error("VPS node IPv6 address is forbidden");
    }
    const isUla = (groups[0]! & 0xfe00) === 0xfc00;
    if (url.protocol === "http:" && !isUla) {
      throw new Error("http VPS node urls are only allowed for private mesh IPs; use https");
    }
    return url.origin;
  }
  const ipv4 = parseIpv4(host);
  if (ipv4) {
    if (isForbiddenIpv4(ipv4)) throw new Error("VPS node IPv4 address is forbidden");
    if (url.protocol === "http:" && !isPrivateMeshIpv4(ipv4)) {
      throw new Error("http VPS node urls are only allowed for private mesh IPs; use https");
    }
    return url.origin;
  }
  if (url.protocol !== "https:") {
    throw new Error("VPS node hostname urls must use https");
  }
  return url.origin;
}

/**
 * Computes usable and free capacity for a single VPS node after forcing at least
 * MIN_HOST_RESERVED_MEM_GIB to remain for the host OS and hypervisor.
 * Example: a 4 vCPU / 8 GiB node with 2 GiB reserved has 6 GiB usable, safely capping
 * openci-2vcpu (4 GiB) at 1 concurrent VM to prevent host OOM when swap is disabled.
 */
export function computeNodeCapacity(
  node: Pick<VpsNode, "totalVcpu" | "totalMemGib" | "reservedMemGib">,
  activeSizes: readonly RunnerSize[],
): NodeFreeCapacity {
  const reserved = Math.max(node.reservedMemGib, MIN_HOST_RESERVED_MEM_GIB);
  const usableMemGib = Math.max(0, node.totalMemGib - reserved);
  const usableVcpu = Math.max(0, node.totalVcpu);
  let usedVcpu = 0;
  let usedMemGib = 0;
  for (const s of activeSizes) {
    usedVcpu += s.minVcpu;
    usedMemGib += s.minMemoryGiB;
  }
  return {
    usableVcpu,
    usableMemGib,
    freeVcpu: Math.max(0, usableVcpu - usedVcpu),
    freeMemGib: Math.max(0, usableMemGib - usedMemGib),
    activeCount: activeSizes.length,
  };
}

export class AccountPlans {
  constructor(private readonly db: Database, private readonly now: () => number) {}

  get(userId: number): AccountPlan {
    const row = this.db.query<{
      user_id: number;
      tier: PlanTier;
      repo_concurrency: number;
      max_timeout_sec: number;
      daily_budget_uusd: number | null;
      rate_uusd_per_sec: number;
      updated_at: number;
    }, [number]>("SELECT user_id, tier, repo_concurrency, max_timeout_sec, daily_budget_uusd, rate_uusd_per_sec, updated_at FROM account_plans WHERE user_id = ?").get(userId);
    if (!row) {
      return {
        userId,
        tier: "free",
        repoConcurrency: 1,
        maxTimeoutSec: JIT_TIMEOUT_SEC,
        dailyBudgetUusd: null,
        rateUusdPerSec: 0,
        updatedAt: 0,
      };
    }
    return {
      userId: row.user_id,
      tier: row.tier,
      repoConcurrency: row.repo_concurrency,
      maxTimeoutSec: row.max_timeout_sec,
      dailyBudgetUusd: row.daily_budget_uusd,
      rateUusdPerSec: row.rate_uusd_per_sec,
      updatedAt: row.updated_at,
    };
  }

  set(userId: number, input: AccountPlanInput): AccountPlan {
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error("invalid userId");
    if (input.tier !== "free" && input.tier !== "paid") throw new Error("tier must be free or paid");
    if (input.tier === "free" && input.repoConcurrency !== undefined && input.repoConcurrency !== 1) {
      throw new Error("free tier repoConcurrency must be 1");
    }
    if (input.tier === "free" && input.maxTimeoutSec !== undefined && input.maxTimeoutSec > JIT_TIMEOUT_SEC) {
      throw new Error(`free tier maxTimeoutSec must be at most ${JIT_TIMEOUT_SEC}`);
    }
    const repoConcurrency = input.tier === "free" ? 1 : (input.repoConcurrency ?? 4);
    const maxTimeoutSec = input.maxTimeoutSec ?? JIT_TIMEOUT_SEC;
    const dailyBudgetUusd = input.dailyBudgetUusd === undefined ? null : input.dailyBudgetUusd;
    const rateUusdPerSec = input.rateUusdPerSec ?? 0;
    if (!Number.isSafeInteger(repoConcurrency) || repoConcurrency < 1 || repoConcurrency > MAX_REPO_CONCURRENCY) {
      throw new Error(`repoConcurrency must be an integer between 1 and ${MAX_REPO_CONCURRENCY}`);
    }
    if (!Number.isSafeInteger(maxTimeoutSec) || maxTimeoutSec < 60 || maxTimeoutSec > MAX_PLAN_TIMEOUT_SEC) {
      throw new Error(`maxTimeoutSec must be an integer between 60 and ${MAX_PLAN_TIMEOUT_SEC}`);
    }
    if (dailyBudgetUusd !== null && (!Number.isSafeInteger(dailyBudgetUusd) || dailyBudgetUusd < 0)) {
      throw new Error("dailyBudgetUusd must be null or a non-negative integer");
    }
    if (!Number.isSafeInteger(rateUusdPerSec) || rateUusdPerSec < 0) {
      throw new Error("rateUusdPerSec must be a non-negative integer");
    }
    const now = this.now();
    this.db.query(`INSERT INTO account_plans(user_id, tier, repo_concurrency, max_timeout_sec, daily_budget_uusd, rate_uusd_per_sec, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        tier = excluded.tier,
        repo_concurrency = excluded.repo_concurrency,
        max_timeout_sec = excluded.max_timeout_sec,
        daily_budget_uusd = excluded.daily_budget_uusd,
        rate_uusd_per_sec = excluded.rate_uusd_per_sec,
        updated_at = excluded.updated_at`).run(userId, input.tier, repoConcurrency, maxTimeoutSec, dailyBudgetUusd, rateUusdPerSec, now);
    return this.get(userId);
  }

  /** Today's UTC spend for a single account's VPS orders (independent from Sponsor's $5 global cap). */
  dailyVpsSpend(userId: number, now = this.now()): number {
    const today = Math.floor(now / DAY_MS) * DAY_MS;
    return this.db.query<{ total: number }, [number, number]>(
      `SELECT COALESCE(SUM(COALESCE(o.charged_uusd, o.reserved)), 0) AS total
       FROM sponsor_orders o JOIN runs r ON r.id = o.run_id
       WHERE o.backend = 'vps' AND o.requested_at IS NOT NULL
         AND (o.finished_at IS NULL OR o.finished_at >= ?)
         AND COALESCE(o.payer, r.user_id) = ?`,
    ).get(today, userId)!.total;
  }
}

type NodeRow = {
  id: string;
  url: string;
  total_vcpu: number;
  total_mem_gib: number;
  reserved_mem_gib: number;
  enabled: number;
  swap_off: number;
  healthy: number;
  last_heartbeat_at: number | null;
  last_error: string | null;
  updated_at: number;
};

function toVpsNode(row: NodeRow): VpsNode {
  return {
    id: row.id,
    url: row.url,
    totalVcpu: row.total_vcpu,
    totalMemGib: row.total_mem_gib,
    reservedMemGib: row.reserved_mem_gib,
    enabled: row.enabled === 1,
    swapOff: row.swap_off === 1,
    healthy: row.healthy === 1,
    lastHeartbeatAt: row.last_heartbeat_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

export class VpsNodes {
  constructor(private readonly db: Database, private readonly now: () => number) {}

  upsert(input: VpsNodeInput): VpsNode {
    if (!NODE_ID.test(input.id)) throw new Error("invalid VPS node id");
    const url = parseVpsNodeUrl(input.url);
    if (!Number.isSafeInteger(input.totalVcpu) || input.totalVcpu < 1) throw new Error("invalid totalVcpu");
    if (!Number.isSafeInteger(input.totalMemGib) || input.totalMemGib < 2) throw new Error("invalid totalMemGib");
    const reserved = input.reservedMemGib ?? DEFAULT_HOST_RESERVED_MEM_GIB;
    if (typeof reserved !== "number" || !Number.isFinite(reserved) || reserved < MIN_HOST_RESERVED_MEM_GIB || reserved >= input.totalMemGib) {
      throw new Error(`reservedMemGib must be >= ${MIN_HOST_RESERVED_MEM_GIB} and < totalMemGib`);
    }
    const enabled = input.enabled === false ? 0 : 1;
    const insertSwapOff = input.swapOff === true ? 1 : 0;
    const updateSwapOff = input.swapOff === undefined ? null : (input.swapOff ? 1 : 0);
    const now = this.now();
    this.db.query(`INSERT INTO vps_nodes(id, url, total_vcpu, total_mem_gib, reserved_mem_gib, enabled, swap_off, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        url = excluded.url,
        total_vcpu = excluded.total_vcpu,
        total_mem_gib = excluded.total_mem_gib,
        reserved_mem_gib = excluded.reserved_mem_gib,
        enabled = excluded.enabled,
        swap_off = COALESCE(?, vps_nodes.swap_off),
        updated_at = excluded.updated_at`).run(input.id, url, input.totalVcpu, input.totalMemGib, reserved, enabled, insertSwapOff, now, updateSwapOff);
    return this.get(input.id)!;
  }

  get(id: string): VpsNode | null {
    const row = this.db.query<NodeRow, [string]>("SELECT * FROM vps_nodes WHERE id = ?").get(id);
    return row ? toVpsNode(row) : null;
  }

  list(): VpsNode[] {
    return this.db.query<NodeRow, []>("SELECT * FROM vps_nodes ORDER BY id").all().map(toVpsNode);
  }

  recordHeartbeat(id: string, info: { swapOff: boolean; totalVcpu?: number; totalMemGib?: number; reservedMemGib?: number }): boolean {
    const existing = this.get(id);
    if (!existing) return false;
    const totalVcpu = info.totalVcpu ?? existing.totalVcpu;
    const totalMemGib = info.totalMemGib ?? existing.totalMemGib;
    const reservedMemGib = info.reservedMemGib ?? existing.reservedMemGib;
    if (!Number.isSafeInteger(totalVcpu) || totalVcpu < 1) throw new Error("invalid totalVcpu");
    if (!Number.isSafeInteger(totalMemGib) || totalMemGib < 2) throw new Error("invalid totalMemGib");
    if (typeof reservedMemGib !== "number" || !Number.isFinite(reservedMemGib) || reservedMemGib < MIN_HOST_RESERVED_MEM_GIB || reservedMemGib >= totalMemGib) {
      throw new Error(`reservedMemGib must be >= ${MIN_HOST_RESERVED_MEM_GIB} and < totalMemGib`);
    }
    const now = this.now();
    const res = this.db.query(
      `UPDATE vps_nodes
       SET last_heartbeat_at = ?, swap_off = ?, healthy = 1, last_error = NULL,
           total_vcpu = ?, total_mem_gib = ?, reserved_mem_gib = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      now,
      info.swapOff ? 1 : 0,
      totalVcpu,
      totalMemGib,
      reservedMemGib,
      now,
      id,
    );
    return res.changes > 0;
  }

  recordUnhealthy(id: string, info: { swapOff: boolean; message: string }): void {
    this.db.query(
      "UPDATE vps_nodes SET swap_off = ?, healthy = 0, last_error = ?, updated_at = ? WHERE id = ?",
    ).run(info.swapOff ? 1 : 0, info.message.slice(0, 300), this.now(), id);
  }

  recordError(id: string, message: string): void {
    this.db.query("UPDATE vps_nodes SET last_error = ?, updated_at = ? WHERE id = ?").run(message.slice(0, 300), this.now(), id);
  }

  /** Currently active (open) VPS orders grouped by node id. */
  activeSizesByNode(): Map<string, RunnerSize[]> {
    const rows = this.db.query<{ vps_node: string; runner_label: string | null }, []>(
      `SELECT o.vps_node, r.runner_label
       FROM sponsor_orders o JOIN runs r ON r.id = o.run_id
       WHERE o.backend = 'vps' AND o.requested_at IS NOT NULL AND o.finished_at IS NULL AND o.vps_node IS NOT NULL`,
    ).all();
    const out = new Map<string, RunnerSize[]>();
    for (const row of rows) {
      const list = out.get(row.vps_node) ?? [];
      list.push(runnerSize(row.runner_label ?? "openci-2vcpu"));
      out.set(row.vps_node, list);
    }
    return out;
  }

  /** Enabled nodes with a stale heartbeat (> VPS_HEARTBEAT_TTL_MS) that still hold active VPS orders. */
  deadNodesWithOrders(now = this.now(), ttlMs = VPS_HEARTBEAT_TTL_MS): VpsNode[] {
    const cutoff = now - ttlMs;
    return this.db.query<NodeRow, [number]>(
      `SELECT n.* FROM vps_nodes n
       WHERE n.last_heartbeat_at IS NOT NULL AND n.last_heartbeat_at < ?
         AND EXISTS (
           SELECT 1 FROM sponsor_orders o
           WHERE o.backend = 'vps' AND o.vps_node = n.id
             AND o.requested_at IS NOT NULL AND o.finished_at IS NULL
         )
       ORDER BY n.id`,
    ).all(cutoff).map(toVpsNode);
  }
}

export type ConsumeBootTokenResult =
  | { ok: true; runId: string; tokenHash: string }
  | { ok: false; reason: "invalid" | "expired" | "reused" | "node-mismatch" };

export class VpsBootTokens {
  constructor(private readonly db: Database, private readonly now: () => number) {}

  mint(runId: string, nodeId: string, ttlMs = BOOT_TOKEN_TTL_MS): { token: string; tokenHash: string; expiresAt: number } {
    this.pruneExpired();
    const token = randomBytes(32).toString("base64url");
    const tokenHash = sha256Hex(token);
    const now = this.now();
    const expiresAt = now + ttlMs;
    this.db.query(
      "INSERT INTO vps_boot_tokens(token_hash, run_id, node_id, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
    ).run(tokenHash, runId, nodeId, expiresAt, now);
    return { token, tokenHash, expiresAt };
  }

  /** Removes old expired boot tokens so the table stays bounded. */
  pruneExpired(retentionMs = DAY_MS): number {
    const cutoff = this.now() - retentionMs;
    return this.db.query("DELETE FROM vps_boot_tokens WHERE expires_at < ?").run(cutoff).changes;
  }

  /**
   * Atomically consumes a boot token exactly once (used_at IS NULL), verifying node binding and TTL.
   * On any mismatch or expiry, marks the token consumed immediately so a failed attempt cannot be retried.
   */
  consumeAtomic(rawToken: string, nodeId: string): ConsumeBootTokenResult {
    if (typeof rawToken !== "string" || rawToken.length < 32 || rawToken.length > 128) {
      return { ok: false, reason: "invalid" };
    }
    const tokenHash = sha256Hex(rawToken);
    return this.db.transaction((): ConsumeBootTokenResult => {
      const now = this.now();
      const consumed = this.db.query<{ run_id: string }, [number, string, string]>(
        `UPDATE vps_boot_tokens
         SET used_at = ?1
         WHERE token_hash = ?2 AND node_id = ?3 AND used_at IS NULL AND expires_at > ?1
         RETURNING run_id`,
      ).get(now, tokenHash, nodeId);
      if (consumed) return { ok: true, runId: consumed.run_id, tokenHash };

      const existing = this.db.query<{ node_id: string; expires_at: number; used_at: number | null }, [string]>(
        "SELECT node_id, expires_at, used_at FROM vps_boot_tokens WHERE token_hash = ?",
      ).get(tokenHash);
      if (!existing) return { ok: false, reason: "invalid" };
      if (existing.used_at !== null) return { ok: false, reason: "reused" };
      // Invalidate immediately on any failed consumption (node mismatch or expired).
      this.db.query("UPDATE vps_boot_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(now, tokenHash);
      if (existing.node_id !== nodeId) return { ok: false, reason: "node-mismatch" };
      return { ok: false, reason: "expired" };
    }).immediate();
  }

  revokeForRun(runId: string): void {
    this.db.query("UPDATE vps_boot_tokens SET used_at = ? WHERE run_id = ? AND used_at IS NULL").run(this.now(), runId);
  }
}
