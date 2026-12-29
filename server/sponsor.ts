import { createHash } from "node:crypto";

export const DISPATCH_REPO = "openci-network/openci-runs";
export const DAY_MS = 86_400_000;
export type SponsorJob = {
  id: number; run: number; job: number; state: string; conclusion: string | null;
  runner: string | null; start: number | null; end: number | null;
  seconds: number; charged: number; seller: number; waiting: WaitReason | null;
  /** What its machine costs per second, in uUSD; null while no machine is known. */
  rate: number | null;
  providerListing: boolean; noCharge: boolean;
};
/** A runner listing as sponsor shows it: whether it is a cloud-provider box, and its per-second price when known. */
export type Listing = { provider: boolean; rate: number | null };
export const WAITS = { runner: 1, limit: 2 } as const;
export type WaitReason = (typeof WAITS)[keyof typeof WAITS];
/** `rateUusdPerSec`: the highest per-second price among online listings sponsor could pick for the dispatch repository now; null when none is eligible.
 * `complete`: the list was shorter than sponsor's newest-50 limit; `oldestCreated`: the oldest creation time in the list, when sponsor sent one.
 * `listings`: valid runner listings by slug; provider is true only for cloud-provider boxes (non-null, non-empty provider). */
export type Market = { connected: boolean; jobs: SponsorJob[]; rateUusdPerSec: number | null; complete: boolean; oldestCreated: number | null; listings: ReadonlyMap<string, Listing> };
/** A runner job started with a GitHub just-in-time configuration (POST /api/v1/runner-jobs). `start` and `end` are epoch ms. */
export type RunnerJob = {
  id: string; ref: string | null; status: "starting" | "running" | "done" | "stopped" | "failed";
  runner: string | null; start: number | null; end: number | null; seconds: number; charged: number;
  /** As SponsorJob.rate. */
  rate: number | null;
  providerListing: boolean; noCharge: boolean;
};
/**
 * Carries the HTTP status and, when sponsor sent one, its short error code (`no_capacity_for_size`); neither the
 * request body (the runner configuration) nor the response message is ever repeated.
 */
export class SponsorError extends Error {
  constructor(readonly status: number, readonly code: string | null = null, readonly retrySafe?: boolean) {
    super(`sponsor HTTP ${status}${code ? ` ${code}` : ""}`);
  }
}

const ERROR_CODE = /^[a-z_]{1,40}$/;
/** Only enough of a failed response body to hold sponsor's short error code and retry_safe flag is read; whatever remains is cancelled. */
const MAX_ERROR_BODY = 4096;
async function errorMeta(res: Response): Promise<{ code: string | null; retrySafe?: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { code: null };
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (let read = 0; read < MAX_ERROR_BODY;) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.byteLength;
      text += decoder.decode(value, { stream: true });
      try {
        JSON.parse(text);
        break;
      } catch {
        // A JSON body may be split across chunks; keep reading until it completes or the cap is hit.
      }
    }
  } catch {
    return { code: null };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  try {
    const body: unknown = JSON.parse(text);
    const err = typeof body === "object" && body !== null && typeof (body as { error?: unknown }).error === "object" && (body as { error?: unknown }).error !== null
      ? (body as { error: { code?: unknown; retry_safe?: unknown } }).error
      : null;
    const rawCode = typeof err?.code === "string" ? err.code : null;
    const code = rawCode && ERROR_CODE.test(rawCode) ? rawCode : null;
    const retrySafe = typeof err?.retry_safe === "boolean" ? err.retry_safe : undefined;
    return retrySafe === undefined ? { code } : { code, retrySafe };
  } catch {
    return { code: null };
  }
}
export type SpendPolicy = { daily: number; hourly: number };
/** Boot and cleanup time billed around the job's own seconds. */
export const RESERVE_MARGIN_SEC = 60;
/** Upper sanity ceiling for external metered daily spend ($10,000/day in uUSD). */
export const MAX_DAILY_UUSD = 10_000_000_000;
function policyInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error("invalid spend policy");
  return Number(raw);
}
export function spendPolicy(env: Record<string, string | undefined>): SpendPolicy {
  const daily = policyInt(env.OPENCI_DAILY_UUSD, 5_000_000);
  const hourly = policyInt(env.OPENCI_HOURLY_UUSD, 1_800_000);
  if (!Number.isSafeInteger(daily) || daily < 0 || daily > MAX_DAILY_UUSD ||
      !Number.isSafeInteger(hourly) || hourly <= 0 || hourly > 50_000_000) throw new Error("invalid spend policy");
  return { daily, hourly };
}

/**
 * The cost of one job held against the daily cap until its real charge is known: its seconds plus the boot margin at a price per
 * second. Before the order that is the highest price sponsor could pick; once a machine runs the job, its own price.
 */
export function reservation(jobSeconds: number, rateUusdPerSec: number): number {
  return rateUusdPerSec * (jobSeconds + RESERVE_MARGIN_SEC);
}

const record = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
function uint(n: unknown) {
  if (typeof n === "string" && /^\d+$/.test(n)) n = Number(n);
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error("invalid sponsor integer");
  return n;
}

// The seller's listing never leaves this module: customers see a tier and a short hash.
function neutralRunner(tier: unknown, listing: unknown): string | null {
  return typeof listing === "string" && listing.length
    ? `${tier === "locked" ? "Locked" : "Open"}-${createHash("sha256").update(listing).digest("hex").slice(0, 6)}` : null;
}

const RUNNER_JOB_STATUSES = ["starting", "running", "done", "stopped", "failed"];
const RUNNER_JOB_ID = /^rj_[A-Za-z0-9_-]{16}$/;

function parseRunnerJob(raw: unknown, listings?: ReadonlyMap<string, Listing>): RunnerJob {
  const v = record(raw) && record(raw.job) ? raw.job : null;
  if (!v || typeof v.id !== "string" || !RUNNER_JOB_ID.test(v.id) || typeof v.status !== "string" || !RUNNER_JOB_STATUSES.includes(v.status) ||
      (v.tier != null && v.tier !== "locked")) throw new Error("unexpected sponsor runner job");
  const start = v.startedAt == null ? null : uint(v.startedAt);
  const end = v.endedAt == null ? null : uint(v.endedAt);
  if (end !== null && start !== null && end < start) throw new Error("unexpected sponsor runner job");
  return {
    id: v.id, ref: typeof v.ref === "string" ? v.ref : null, status: v.status as RunnerJob["status"], start, end,
    runner: neutralRunner(v.tier, v.listing), seconds: uint(v.seconds), charged: uint(v.chargedUusd),
    // The price of the session itself, fixed when it started. sponsor counts whole uUSD per second and shows them per hour.
    rate: typeof v.usdPerHour === "number" && Number.isFinite(v.usdPerHour) && v.usdPerHour >= 0 ? Math.round(v.usdPerHour * 1e6 / 3600) : null,
    providerListing: v.operator === true || (typeof v.listing === "string" && listings?.get(v.listing)?.provider === true), noCharge: v.noCharge != null,
  };
}

/** sponsor's words for an order it has not started: the buyer's money, or no machine. */
function waitReason(reason: unknown): WaitReason | null {
  const text = String(reason);
  return /budget|credit/i.test(text) ? WAITS.limit : /capacity|busy|no .*runner|no .*listing/i.test(text) ? WAITS.runner : null;
}

/**
 * A session keeps the price its listing had when it started. The listing's price now may differ, and so what was charged so far
 * counts too: the higher of the two is never too low once a second is charged.
 */
function sessionRate(listed: number | null | undefined, seconds: number, charged: number): number | null {
  const billed = seconds > 0 ? Math.ceil(charged / seconds) : 0;
  return listed == null && billed === 0 ? null : Math.max(listed ?? 0, billed);
}

function parseJob(v: Record<string, unknown>, listings: ReadonlyMap<string, Listing>): SponsorJob {
  const start = v.runner_started_at == null ? null : uint(v.runner_started_at);
  const end = v.runner_ended_at == null ? null : uint(v.runner_ended_at);
  if (typeof v.status !== "string" || !["queued", "starting", "running", "done", "failed", "refused"].includes(v.status) ||
      (v.tier != null && v.tier !== "open" && v.tier !== "locked") || v.test_only || v.canary || (end && start && end < start)) {
    throw new Error("unexpected sponsor session");
  }
  const runner = neutralRunner(v.tier, v.listing);
  const seconds = uint(v.seconds), charged = uint(v.charged_uusd);
  const listing = typeof v.listing === "string" ? listings.get(v.listing) : undefined;
  return {
    id: uint(v.id), run: uint(v.run_id), job: uint(v.github_job_id), state: v.status,
    conclusion: typeof v.conclusion === "string" ? v.conclusion : null,
    start, end, runner, seconds, charged,
    seller: uint(v.seller_earning_uusd ?? 0), waiting: waitReason(v.reason), rate: sessionRate(listing?.rate, seconds, charged),
    providerListing: listing?.provider === true, noCharge: v.no_charge != null,
  };
}

/** The dispatch repository: production `openci-runs` unless OPENCI_DISPATCH_REPO names a suffixed copy (staging). */
export function dispatchRepoName(env: Record<string, string | undefined>): string {
  const name = env.OPENCI_DISPATCH_REPO ?? "openci-runs";
  if (!/^openci-runs(?:-[a-z0-9]+)?$/.test(name)) throw new Error("invalid OPENCI_DISPATCH_REPO");
  return name;
}

const rateOf = (listing: Record<string, unknown>): number | null => {
  const rate = listing.rate_uusd_per_sec;
  return typeof rate === "number" && Number.isSafeInteger(rate) && rate >= 0 ? rate : null;
};

// Listings that are online, of an eligible tier and within the price ceiling; malformed entries are ignored.
function topRate(runners: unknown, tiers: readonly string[], maxUsdPerHour: number): number | null {
  if (!Array.isArray(runners)) return null;
  let top: number | null = null;
  for (const r of runners) {
    if (!record(r) || r.online !== true || typeof r.tier !== "string" || !tiers.includes(r.tier) ||
        typeof r.usd_per_hour !== "number" || !(r.usd_per_hour <= maxUsdPerHour)) continue;
    const rate = rateOf(r);
    if (rate !== null && (top === null || rate > top)) top = rate;
  }
  return top;
}

export type PoolKind = "restricted" | "free";
export const DEFAULT_RESTRICTED_SUPPLIERS: ReadonlySet<string> = new Set(["provider-a"]);
export type RunnerSize = { minVcpu: number; minMemoryGiB: number };
export type RoomOptions = { allowRestricted?: boolean; allowFree?: boolean; exclude?: ReadonlySet<string> };
/** `free`: the job can start on `listing` in `pool`, at `rate`. `busy`: a job has to wait for a machine. `none`: Locked machines are online, but none this big. */
export type Room =
  | { kind: "free"; listing: string; rate: number; pool?: PoolKind }
  | { kind: "busy"; restrictedBlocked?: true }
  | { kind: "none" };

const fits = (r: Record<string, unknown>, size: RunnerSize) => Number(r.vcpu) >= size.minVcpu && Number(r.memory_gib) >= size.minMemoryGiB;

/** Hands out the free Locked machines (restricted pool first, then free VPS pool overflow; cheapest within each pool). Each `free` answer takes one, so the next call sees one fewer. */
export type Rooms = ((size: RunnerSize, ahead?: readonly RunnerSize[], failing?: ReadonlySet<string>, opts?: RoomOptions) => Room) & {
  readonly hasFreePool?: boolean;
  readonly hasRestrictedPool?: boolean;
};

export function lockedRooms(runners: unknown[], hourlyUusd: number, restrictedSuppliers: ReadonlySet<string> = DEFAULT_RESTRICTED_SUPPLIERS): Rooms {
  const online = runners.filter((r): r is Record<string, unknown> => {
    if (!record(r) || r.tier !== "locked" || typeof r.slug !== "string" || r.test_only || r.status === "offline") return false;
    if (r.offered === false) return false;
    // Live Sponsor /api/market reports "vm" for KVM/Firecracker Locked VMs and "microvm" for Firecracker microVMs;
    // reject only non-VM isolations such as "container" / "docker".
    if (r.isolation != null && r.isolation !== "microvm" && r.isolation !== "vm") return false;
    const rate = rateOf(r);
    return rate !== null && rate * 3600 <= hourlyUusd;
  }).map((r) => {
    // Sponsor /api/market returns provider: null for Linux VPS lender devices (lender_devices) and a provider name
    // for cloud API runners (provider-a, provider-c, gcp, ...). Only suppliers listed in restrictedSuppliers (default: provider-a)
    // stay in the restricted serial-boot / 1-per-repo pool; Linux VPS lenders and non-restricted cloud boxes enter the free pool.
    // Operators can opt into restricting lenders by adding "lender" to OPENCI_RESTRICTED_PROVIDERS.
    const supplier = typeof r.provider === "string" && r.provider.trim().length > 0 ? r.provider.trim().toLowerCase() : "lender";
    const pool: PoolKind = restrictedSuppliers.has(supplier) ? "restricted" : "free";
    return { machine: r, slug: String(r.slug), rate: rateOf(r)!, free: r.takes_job === true ? Number(r.free) : 0, pool };
  });
  const hasFreePool = online.some((l) => l.pool === "free");
  const hasRestrictedPool = online.some((l) => l.pool === "restricted");
  const fn = ((size, ahead = [], failing = new Set(), opts = {}) => {
    const allowRestricted = opts.allowRestricted ?? true;
    const allowFree = opts.allowFree ?? true;
    const exclude = opts.exclude;
    const fitting = online.filter((l) => fits(l.machine, size));
    if (online.length > 0 && fitting.length === 0) return { kind: "none" };
    const pickFrom = (pool: PoolKind) => {
      const available = fitting.filter((l) => l.pool === pool && l.free > 0 && !ahead.some((waiting) => fits(l.machine, waiting)) && (!exclude || !exclude.has(l.slug)));
      if (available.length === 0) return null;
      const last = (l: (typeof available)[number]) => Number(failing.has(l.slug));
      return available.reduce((a, b) => (last(b) - last(a) || b.rate - a.rate) < 0 ? b : a);
    };
    if (allowRestricted) {
      const restricted = pickFrom("restricted");
      if (restricted) {
        restricted.free--;
        return { kind: "free", listing: restricted.slug, rate: restricted.rate, pool: "restricted" };
      }
    }
    if (allowFree) {
      const free = pickFrom("free");
      if (free) {
        free.free--;
        return { kind: "free", listing: free.slug, rate: free.rate, pool: "free" };
      }
    }
    if (!allowRestricted && pickFrom("restricted") !== null) {
      return { kind: "busy", restrictedBlocked: true };
    }
    return { kind: "busy" };
  }) as Rooms & { hasFreePool: boolean; hasRestrictedPool: boolean };
  Object.defineProperty(fn, "hasFreePool", { value: hasFreePool });
  Object.defineProperty(fn, "hasRestrictedPool", { value: hasRestrictedPool });
  return fn;
}

export function marketSnapshot(raw: unknown, policy: SpendPolicy, repo = DISPATCH_REPO): Market {
  if (!record(raw) || !Array.isArray(raw.repos) || !Array.isArray(raw.jobs)) throw new Error("invalid sponsor response");
  const entry = raw.repos.find((r: unknown): r is Record<string, unknown> => record(r) && r.repo === repo && r.private === false &&
    r.status === "active" && r.connected_with === "github_app" && record(r.conditions) &&
    (r.conditions.tier === "open" || r.conditions.tier === "locked") && typeof r.conditions.max_usd_per_hour === "number" &&
    r.conditions.max_usd_per_hour > 0 && Math.round(r.conditions.max_usd_per_hour * 1e6) <= policy.hourly);
  // The repository condition's tier is a floor: "open" admits Open and Locked listings, "locked" only Locked ones.
  const { tier, max_usd_per_hour } = (entry?.conditions ?? {}) as { tier?: string; max_usd_per_hour?: number };
  const rateUusdPerSec = entry ? topRate(raw.runners, tier === "locked" ? ["locked"] : ["open", "locked"], max_usd_per_hour!) : null;
  const listings = new Map<string, Listing>();
  for (const r of Array.isArray(raw.runners) ? raw.runners : []) {
    if (!record(r) || typeof r.slug !== "string" || r.slug.length === 0) continue;
    listings.set(r.slug, { provider: (r.provider != null && r.provider !== "") || r.operator === true, rate: rateOf(r) });
  }
  let oldestCreated: number | null = null;
  for (const v of raw.jobs) {
    if (!record(v) || typeof v.created_at !== "number" || !Number.isSafeInteger(v.created_at)) continue;
    if (oldestCreated === null || v.created_at < oldestCreated) oldestCreated = v.created_at;
  }
  return { connected: !!entry, jobs: raw.jobs.flatMap((v: unknown) => record(v) && v.repo === repo ? [parseJob(v, listings)] : []), rateUusdPerSec,
    complete: raw.jobs.length < 50, oldestCreated, listings };
}

/** The buyer API origin: production unless OPENCI_SPONSOR_BASE names another bare https origin (a staging copy). */
export function sponsorBase(env: Record<string, string | undefined>): string {
  const raw = env.OPENCI_SPONSOR_BASE ?? "https://sponsor.example";
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" || url.origin !== raw.replace(/\/$/, "")) {
    throw new Error("invalid OPENCI_SPONSOR_BASE");
  }
  return url.origin;
}

export class Sponsor {
  readonly #key: string;
  constructor(key: string, readonly policy: SpendPolicy, private base = "https://sponsor.example", private repo = DISPATCH_REPO) {
    if (!/^[A-Za-z0-9_-]{46}$/.test(key)) throw new Error("invalid buyer credentials");
    this.#key = key;
  }

  private async request(path: string, method: "GET" | "POST", body: unknown = {}, timeoutMs = 8000) {
    const res = await fetch(`${this.base}${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${this.#key}`, "content-type": "application/json" },
      body: method === "POST" ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const meta = await errorMeta(res);
      throw new SponsorError(res.status, meta.code, meta.retrySafe);
    }
    const data: unknown = await res.json();
    return data;
  }

  async market(): Promise<Market> {
    return marketSnapshot(await this.request("/api/ci", "GET"), this.policy, this.repo);
  }

  /** The Locked machines free now, classified into restricted vs free VPS pools. */
  async lockedRooms(restrictedSuppliers: ReadonlySet<string> = DEFAULT_RESTRICTED_SUPPLIERS): Promise<Rooms> {
    const data = await this.request("/api/market", "GET");
    if (!record(data) || !Array.isArray(data.runners)) throw new Error("invalid sponsor response");
    return lockedRooms(data.runners, this.policy.hourly, restrictedSuppliers);
  }

  /** One order by its number. /api/ci lists only the 50 newest of the whole account, so a long job can drop off it while it runs. */
  async order(id: number, listings?: ReadonlyMap<string, Listing>): Promise<SponsorJob | null> {
    try {
      const data = await this.request(`/api/ci/jobs/${uint(id)}`, "GET");
      if (!record(data) || !record(data.job)) throw new Error("invalid sponsor response");
      if (data.job.repo !== this.repo) return null;
      const job = parseJob(data.job, listings ?? new Map());
      if (job.id !== id) throw new Error("sponsor answered with another order");
      return job;
    } catch (error) {
      if (error instanceof SponsorError && error.status === 404) return null;
      throw error;
    }
  }

  async stop(orderId: number): Promise<void> {
    await this.request(`/api/ci/jobs/${uint(orderId)}/stop`, "POST");
  }

  /**
   * Starts the runner on the Locked `listing`, if it still has at least `minVcpu` cores and `minMemoryGiB` memory and costs
   * no more than `maxRate` uUSD per second, so that the job cannot cost more than was reserved for it. It answers after the
   * machine is up (up to a minute), and the same `ref` always returns the same job.
   */
  async startRunnerJob(input: { jitconfig: string; ref: string; maxSeconds: number; listing: string; maxRate: number; minVcpu: number; minMemoryGiB: number }): Promise<RunnerJob> {
    // sponsor takes only a price above 0; the lowest one it can tell apart lets free listings through and nothing else.
    const maxUsdPerHour = Math.max(input.maxRate * 3600, 1) / 1e6;
    const body = { jitconfig: input.jitconfig, tier: "locked", labels: [input.listing], maxSeconds: input.maxSeconds, ref: input.ref, maxUsdPerHour, minVcpu: input.minVcpu, minMemoryGiB: input.minMemoryGiB };
    return parseRunnerJob(await this.request("/api/v1/runner-jobs", "POST", body, 75_000));
  }

  async runnerJob(id: string, listings?: ReadonlyMap<string, Listing>): Promise<RunnerJob> {
    if (!RUNNER_JOB_ID.test(id)) throw new Error("invalid runner job id");
    return parseRunnerJob(await this.request(`/api/v1/runner-jobs/${id}`, "GET"), listings);
  }

  /** The newest jobs of this buyer: how a start whose answer was lost is found again by its ref. */
  async runnerJobs(listings?: ReadonlyMap<string, Listing>): Promise<RunnerJob[]> {
    const data = await this.request("/api/v1/runner-jobs?limit=100", "GET");
    if (!record(data) || !Array.isArray(data.jobs)) throw new Error("invalid sponsor response");
    return data.jobs.map((job) => parseRunnerJob({ job }, listings));
  }

  async stopRunnerJob(id: string): Promise<void> {
    if (!RUNNER_JOB_ID.test(id)) throw new Error("invalid runner job id");
    await this.request(`/api/v1/runner-jobs/${id}/stop`, "POST");
  }

  contributions(since: number): Promise<unknown> {
    return this.request(`/api/internal/openci/contributions?since=${uint(since)}`, "GET");
  }
}
