import type { Database } from "bun:sqlite";
import { LogUnavailableError } from "./dispatch-github";
import { SponsorError, type SponsorJob, type Listing, type Market, type RunnerJob } from "./sponsor";

/** Slow retry between reads of one closed order, and how long after its stored finish time an empty order is still a candidate. */
export const CHARGE_RETRY_MS = 300_000;
export const CHARGE_HORIZON_MS = 24 * 60 * 60 * 1000;
/** The sponsor list must reach at least this far before our request before its absence proves no order exists. */
export const CHARGE_LIST_MARGIN_MS = 10 * 60 * 1000;
/** At most two closed orders are read per tick so a slow sponsor read cannot delay new dispatch for long. */
export const MAX_CHARGES_PER_TICK = 2;

type FlowInfo = { runId: number; jobId: number | null; status: string; ran?: unknown; noRunner?: true; reported?: string; log?: string };
type FlowLookup = { find(runId: string, ghRun?: number): Promise<FlowInfo | null> };
export type DispatchChargeSources = { market: () => Promise<Market>; lookup: () => Promise<FlowLookup>; order?: (id: number, listings?: ReadonlyMap<string, Listing>) => Promise<SponsorJob | null> };
export type JitChargeSources = {
  listings: (provider?: string) => Promise<ReadonlyMap<string, Listing>>;
  runnerJob: (id: string, listings: ReadonlyMap<string, Listing>, provider?: string) => Promise<RunnerJob>;
  runnerJobs: (listings: ReadonlyMap<string, Listing>, provider?: string) => Promise<RunnerJob[]>;
};
const NOT_FINAL = "the sponsor charge is not final yet";
const PROVIDERS_UNREADABLE = "the provider listings could not be read";
const NOT_PROVIDER = "the listing is a lender listing or unknown";
const READ_FAILED = "the charge could not be read";
type Verdict = { final: true } | { final: false; outcome: "retry" | "done"; reason: string };

/** Sponsor bills lender-device sessions late after an unconfirmed close; only never-started, voided, or provider-box terminal jobs are final. */
export function amountVerdict(job: { start: number | null; end: number | null; providerListing: boolean; noCharge: boolean }, listingsRead: boolean): Verdict {
  if (job.start === null || job.noCharge || (listingsRead && job.providerListing && job.end !== null)) return { final: true };
  if (!listingsRead) return { final: false, outcome: "retry", reason: PROVIDERS_UNREADABLE };
  if (!job.providerListing) return { final: false, outcome: "done", reason: NOT_PROVIDER };
  return { final: false, outcome: "retry", reason: NOT_FINAL };
}
type Candidate = {
  run_id: string; order_id: string | null; gh_run: number | null; gh_job: number | null;
  ref_run: string | null; requested_at: number; finished_at: number; provider?: string;
};
type Track = { next: number; logged: boolean; done: boolean };
type Outcome = "done" | "retry";

/**
 * Fills sponsor_orders.charged_uusd on closed orders whose charge was left empty, once, from sponsor's confirmed amount.
 * Until a charge is read or proved to be zero the reservation keeps counting in dailySpend. Every update guards the empty
 * charge and the stored sponsor order number in its WHERE clause, so two servers fill one order once and one sponsor
 * order never fills two orders.
 */
export class ChargeFill {
  private readonly tracks = new Map<string, Track>();

  constructor(private readonly db: Database, private readonly now: () => number, private readonly log: (message: string) => void = () => {}) {}

  async fillDispatch(sources: DispatchChargeSources): Promise<void> {
    const candidates = this.candidates("dispatch");
    this.prune(candidates);
    const due = this.due(candidates);
    if (!due.length) return;
    let market: Market | null = null;
    let failed = false;
    if (due.some(c => c.order_id !== null || (c.gh_run !== null && c.gh_job !== null))) {
      try {
        market = await sources.market();
      } catch {
        failed = true;
      }
    }
    await this.run(due, (c, t) => this.dispatchOne(c, t, sources, market, failed));
  }

  async fillJit(sources: JitChargeSources): Promise<void> {
    const candidates = this.candidates("jit");
    this.prune(candidates);
    const due = this.due(candidates);
    if (!due.length) return;
    const listingsByProvider = new Map<string, { listings: ReadonlyMap<string, Listing>; ok: boolean }>();
    const readListings = async (provider?: string) => {
      const key = provider ?? "";
      const cached = listingsByProvider.get(key);
      if (cached) return cached;
      try {
        const entry = { listings: await sources.listings(provider), ok: true };
        listingsByProvider.set(key, entry);
        return entry;
      } catch {
        const entry = { listings: new Map<string, Listing>(), ok: false };
        listingsByProvider.set(key, entry);
        return entry;
      }
    };
    await this.run(due, async (c, t) => {
      const { listings, ok } = await readListings(c.provider);
      return this.jitOne(c, t, sources, listings, ok);
    });
  }

  private async run(due: Candidate[], one: (c: Candidate, t: Track) => Promise<Outcome>): Promise<void> {
    for (const c of due) {
      const track = this.tracks.get(c.run_id)!;
      let outcome: Outcome = "retry";
      try {
        outcome = await one(c, track);
      } catch {
        this.keep(c.run_id, track, "the charge could not be read");
      }
      if (outcome === "retry" && !track.done) track.next = this.now() + CHARGE_RETRY_MS;
    }
  }

  private candidates(kind: "dispatch" | "jit"): Candidate[] {
    const lane = kind === "jit" ? "r.source = 'jit' AND o.backend = 'sponsor'" : "(r.source IS NULL OR r.source = 'job') AND o.backend = 'sponsor'";
    return this.db.query<Candidate, [number]>(`SELECT o.run_id,o.order_id,o.gh_run,o.gh_job,o.ref_run,o.requested_at,o.finished_at,o.provider
      FROM sponsor_orders o CROSS JOIN runs r WHERE r.id=o.run_id
        AND o.requested_at IS NOT NULL AND o.finished_at IS NOT NULL AND o.charged_uusd IS NULL AND o.finished_at >= ? AND ${lane}
      ORDER BY o.finished_at, o.run_id`).all(this.now() - CHARGE_HORIZON_MS);
  }

  private prune(candidates: Candidate[]): void {
    const keep = new Set(candidates.map(c => c.run_id));
    for (const id of this.tracks.keys()) if (!keep.has(id)) this.tracks.delete(id);
  }

  private due(candidates: Candidate[]): Candidate[] {
    const now = this.now();
    const due: { c: Candidate; next: number }[] = [];
    for (const c of candidates) {
      let track = this.tracks.get(c.run_id);
      if (!track) this.tracks.set(c.run_id, track = { next: now, logged: false, done: false });
      if (track.done || now < track.next) continue;
      due.push({ c, next: track.next });
    }
    due.sort((a, b) => a.next - b.next || a.c.finished_at - b.c.finished_at || (a.c.run_id < b.c.run_id ? -1 : a.c.run_id > b.c.run_id ? 1 : 0));
    return due.slice(0, MAX_CHARGES_PER_TICK).map(item => item.c);
  }

  private keep(runId: string, track: Track, reason: string): void {
    if (track.logged) return;
    track.logged = true;
    this.log(`charge fill ${runId}: reservation kept, ${reason}`);
  }

  private retry(c: Candidate, track: Track, reason: string): Outcome {
    this.keep(c.run_id, track, reason);
    return "retry";
  }

  private done(c: Candidate, track: Track, reason: string): Outcome {
    this.keep(c.run_id, track, reason);
    track.done = true;
    return "done";
  }

  private async flow(sources: DispatchChargeSources, runId: string, ghRun: number | null): Promise<FlowInfo | null> {
    return await (await sources.lookup()).find(runId, ghRun ?? undefined);
  }

  private sameJob(flow: FlowInfo | null, runId: number | null, jobId: number | null): boolean {
    return flow !== null && runId !== null && jobId !== null && flow.runId === runId && flow.jobId === jobId;
  }

  private noMachineRan(flow: FlowInfo | null, runId: number, jobId: number): boolean {
    return flow !== null && this.sameJob(flow, runId, jobId) && flow.status === "completed" && flow.noRunner === true && flow.reported === undefined && flow.log === undefined;
  }

  private async finalCi(c: Candidate, job: SponsorJob, sources: DispatchChargeSources): Promise<Verdict> {
    if (!["refused", "done", "failed"].includes(job.state)) return { final: false, outcome: "retry", reason: NOT_FINAL };
    if (job.state === "refused") return { final: true };
    const verdict = amountVerdict(job, true);
    if (!verdict.final || job.state !== "failed") return verdict;
    // A failed CI job can be reopened when GitHub still lists it queued; only its own completed GitHub job proves it cannot charge later.
    try {
      const flow = await this.flow(sources, c.run_id, job.run);
      return flow?.status === "completed" && this.sameJob(flow, job.run, job.job)
        ? { final: true }
        : { final: false, outcome: "retry", reason: NOT_FINAL };
    } catch (error) {
      if (error instanceof LogUnavailableError && error.info.status === "completed" && this.sameJob(error.info, job.run, job.job)) return { final: true };
      return { final: false, outcome: "retry", reason: READ_FAILED };
    }
  }

  private async dispatchOne(c: Candidate, track: Track, sources: DispatchChargeSources, market: Market | null, failed: boolean): Promise<Outcome> {
    let job: SponsorJob | null = null;
    if (c.order_id !== null) {
      if (failed || market === null) return this.retry(c, track, "sponsor could not be read");
      job = market.jobs.find(j => String(j.id) === c.order_id) ?? null;
      if (!job) {
        if (!sources.order || !/^\d+$/.test(c.order_id)) return this.retry(c, track, "sponsor order could not be read");
        try {
          job = await sources.order(Number(c.order_id), market.listings);
        } catch {
          return this.retry(c, track, "sponsor order could not be read");
        }
        if (!job) return this.retry(c, track, "sponsor order not found");
        if (String(job.id) !== c.order_id) return this.retry(c, track, "sponsor order did not match");
      }
    } else {
      if (c.gh_run === null || c.gh_job === null) return this.done(c, track, "no order number and no proof no machine started");
      if (failed || market === null) return this.retry(c, track, "sponsor could not be read");
      job = market.jobs.find(j => j.run === c.gh_run && j.job === c.gh_job) ?? null;
      if (!job) {
        if (!market.connected) return this.retry(c, track, "no order number and sponsor is not connected");
        const covered = market.complete || (market.oldestCreated !== null && market.oldestCreated <= c.requested_at - CHARGE_LIST_MARGIN_MS);
        if (!covered) return this.done(c, track, "no order number and the sponsor list has scrolled past it");
        let flow: FlowInfo | null;
        try {
          flow = await this.flow(sources, c.run_id, c.gh_run);
        } catch {
          return this.retry(c, track, "the charge could not be read");
        }
        if (this.noMachineRan(flow, c.gh_run, c.gh_job)) return this.apply(c, track, 0, 0, null);
        return flow?.status === "completed"
          ? this.done(c, track, "no order number and no proof no machine started")
          : this.retry(c, track, "no order number and no proof no machine started");
      }
    }
    const verdict = await this.finalCi(c, job, sources);
    if (verdict.final) return this.apply(c, track, job.charged, job.seller, String(job.id));
    return verdict.outcome === "done" ? this.done(c, track, verdict.reason) : this.retry(c, track, verdict.reason);
  }

  private async jitOne(c: Candidate, track: Track, sources: JitChargeSources, listings: ReadonlyMap<string, Listing>, listingsRead: boolean): Promise<Outcome> {
    let job: RunnerJob | null = null;
    if (c.order_id !== null) {
      try {
        job = await sources.runnerJob(c.order_id, listings, c.provider);
      } catch (error) {
        return this.retry(c, track, error instanceof SponsorError && error.status === 404 ? "sponsor order not found" : "sponsor order could not be read");
      }
      if (job.id !== c.order_id) return this.retry(c, track, "sponsor order did not match");
    } else {
      let list: RunnerJob[];
      try {
        list = await sources.runnerJobs(listings, c.provider);
      } catch {
        return this.retry(c, track, "sponsor order could not be read");
      }
      job = list.find(j => j.ref === (c.ref_run ?? c.run_id)) ?? null;
      if (!job) {
        const starts = list.map(j => j.start).filter((s): s is number => s !== null);
        const oldest = starts.length ? Math.min(...starts) : null;
        if (list.length < 100 || (oldest !== null && oldest <= c.requested_at - CHARGE_LIST_MARGIN_MS)) {
          return this.done(c, track, "no order number and the sponsor list has no entry");
        }
        if (oldest !== null) return this.done(c, track, "no order number and the sponsor list has scrolled past it");
        return this.retry(c, track, "no order number and the sponsor list has no start times");
      }
    }
    if (!["done", "stopped", "failed"].includes(job.status)) return this.retry(c, track, NOT_FINAL);
    const verdict = amountVerdict(job, listingsRead);
    if (verdict.final) return this.apply(c, track, job.charged, null, job.id);
    return verdict.outcome === "done" ? this.done(c, track, verdict.reason) : this.retry(c, track, verdict.reason);
  }

  private apply(c: Candidate, track: Track, charged: number, seller: number | null, jobId: string | null): Outcome {
    const changed = this.db.query(`UPDATE sponsor_orders SET charged_uusd=?, seller_uusd=COALESCE(?,seller_uusd), order_id=COALESCE(order_id,?)
      WHERE run_id=? AND requested_at IS NOT NULL AND finished_at IS NOT NULL AND charged_uusd IS NULL
        AND (order_id IS NULL OR order_id=?)
        AND NOT EXISTS (SELECT 1 FROM sponsor_orders o WHERE o.run_id<>sponsor_orders.run_id AND o.order_id=?)`)
      .run(charged, seller, jobId, c.run_id, jobId, jobId).changes;
    // bun:sqlite 1.4.0 counts AFTER UPDATE trigger rows in .changes; run_id is primary key so > 0 means this order updated.
    if (changed > 0) {
      this.log(jobId === null
        ? `charge fill ${c.run_id}: settled 0 uusd, no machine started`
        : `charge fill ${c.run_id}: filled ${charged} uusd from sponsor order ${jobId}`);
      this.tracks.delete(c.run_id);
      return "done";
    }
    const row = this.db.query<{ charged_uusd: number | null }, [string]>("SELECT charged_uusd FROM sponsor_orders WHERE run_id=?").get(c.run_id);
    if (row === null || row.charged_uusd !== null) {
      this.tracks.delete(c.run_id);
      return "done";
    }
    this.keep(c.run_id, track, "another order already uses that sponsor order");
    track.done = true;
    return "done";
  }
}
