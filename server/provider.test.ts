import { expect, test } from "bun:test";
import { lockedRooms, spendPolicy, type Listing, type RunnerJob } from "./sponsor";
import {
  SponsorProvider,
  MultiProviderRouter,
  runPool,
  VPS_CAPABILITIES,
  type ComputeProvider,
  type ProviderCapabilities,
  type StartRunnerInput,
} from "./provider";

function fakeProvider(
  name: ComputeProvider["name"],
  slots: number,
  caps: Partial<ProviderCapabilities> = {},
): ComputeProvider & { starts: StartRunnerInput[]; stops: string[] } {
  let remaining = slots;
  const starts: StartRunnerInput[] = [];
  const stops: string[] = [];
  const capabilities: ProviderCapabilities = {
    ...(name === "vps" ? VPS_CAPABILITIES : {
      pool: "restricted",
      maxConcurrentStarts: 1,
      startPacingMs: 0,
      startsPer10Min: 30,
      allowsPrivateRepos: true,
      meteredSpend: true,
    }),
    ...caps,
  };
  return {
    name,
    capabilities,
    policy: spendPolicy({}),
    starts,
    stops,
    rooms: async () => {
      const fn = (() => {
        if (remaining <= 0) return { kind: "busy" as const };
        remaining--;
        return { kind: "free" as const, listing: `${name}-slot`, rate: name === "vps" ? 0 : 2, pool: capabilities.pool === "free" ? "free" as const : "restricted" as const };
      });
      return fn;
    },
    startRunnerJob: async (input): Promise<RunnerJob> => {
      starts.push(input);
      return { id: `rj_${name.slice(0, 4).padEnd(16, "0")}`, ref: input.ref, status: "running", runner: `${name}-node`, start: Date.now(), end: null, seconds: 0, charged: 0, rate: input.maxRate, providerListing: true, noCharge: false };
    },
    runnerJob: async (id): Promise<RunnerJob> => ({ id, ref: null, status: "running", runner: `${name}-node`, start: Date.now(), end: null, seconds: 5, charged: 0, rate: 0, providerListing: true, noCharge: false }),
    runnerJobs: async (): Promise<RunnerJob[]> => [],
    stopRunnerJob: async (id): Promise<void> => { stops.push(id); },
    marketListings: async (): Promise<ReadonlyMap<string, Listing>> => new Map([[`${name}-slot`, { provider: true, rate: name === "vps" ? 0 : 2 }]]),
  };
}

test("lockedRooms classifies provider-a as restricted, Linux VPS lenders (provider: null) and cloud VPS as free, filters offered/isolation, and supports opt-in lender restriction", () => {
  const sample = [
    { slug: "provider-b-1", provider: "provider-b", vcpu: 4, memory_gib: 8, tier: "locked", status: "online", takes_job: true, offered: true, isolation: "microvm", free: 1, rate_uusd_per_sec: 1 },
    { slug: "provider-a-1", provider: "provider-a", vcpu: 4, memory_gib: 8, tier: "locked", status: "online", takes_job: true, offered: true, isolation: "microvm", free: 1, rate_uusd_per_sec: 3 },
    { slug: "lender-1", provider: null, vcpu: 4, memory_gib: 8, tier: "locked", status: "online", takes_job: true, offered: true, isolation: "microvm", free: 1, rate_uusd_per_sec: 2 },
    { slug: "unoffered-1", provider: null, vcpu: 4, memory_gib: 8, tier: "locked", status: "online", takes_job: true, offered: false, isolation: "microvm", free: 1, rate_uusd_per_sec: 1 },
    { slug: "container-1", provider: null, vcpu: 4, memory_gib: 8, tier: "locked", status: "online", takes_job: true, offered: true, isolation: "docker", free: 1, rate_uusd_per_sec: 1 },
  ];
  const rooms = lockedRooms(sample, 1_800_000);
  expect(rooms.hasRestrictedPool).toBe(true);
  expect(rooms.hasFreePool).toBe(true);
  // Restricted pool (provider-a) is picked first even when provider-b-1 / lender-1 are cheaper.
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "free", listing: "provider-a-1", rate: 3, pool: "restricted" });
  // Once restricted is exhausted, overflows to free VPS pool (cheapest first: provider-b-1 then lender-1; unoffered & non-microvm excluded).
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "free", listing: "provider-b-1", rate: 1, pool: "free" });
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "free", listing: "lender-1", rate: 2, pool: "free" });
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "busy" });

  // Operators can opt into restricting untagged Linux VPS lenders via OPENCI_RESTRICTED_PROVIDERS=provider-a,lender.
  const strictRooms = lockedRooms(sample, 1_800_000, new Set(["provider-a", "lender"]));
  expect(strictRooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "free", listing: "lender-1", rate: 2, pool: "restricted" });
  expect(strictRooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "free", listing: "provider-a-1", rate: 3, pool: "restricted" });
  expect(strictRooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "free", listing: "provider-b-1", rate: 1, pool: "free" });
});

test("lockedRooms admits live Sponsor /api/market isolation:'vm' Locked machines and excludes isolation:'container'", () => {
  // Mirrors real production https://sponsor.example/api/market payload (2026-12-29): Locked VMs report isolation: "vm", test_only: 0.
  const liveMarketRunners = [
    { slug: "ib-2vcpu", provider: "provider-a", tier: "locked", status: "online", offered: true, isolation: "vm", takes_job: true, free: 1, vcpu: 4, memory_gib: 8, rate_uusd_per_sec: 2, operator: true, test_only: 0 },
    { slug: "linux-4vcpu-n0", provider: "provider-a", tier: "locked", status: "online", offered: true, isolation: "vm", takes_job: true, free: 1, vcpu: 4, memory_gib: 8, rate_uusd_per_sec: 2, operator: false, test_only: 0 },
    { slug: "vps-lender-vm", provider: null, tier: "locked", status: "online", offered: true, isolation: "vm", takes_job: true, free: 2, vcpu: 4, memory_gib: 8, rate_uusd_per_sec: 1, operator: false, test_only: 0 },
    { slug: "open-ctr-1", provider: null, tier: "open", status: "online", offered: true, isolation: "container", takes_job: true, free: 4, vcpu: 4, memory_gib: 8, rate_uusd_per_sec: 1, operator: false, test_only: 0 },
    { slug: "locked-ctr-1", provider: null, tier: "locked", status: "online", offered: true, isolation: "container", takes_job: true, free: 4, vcpu: 4, memory_gib: 8, rate_uusd_per_sec: 1, operator: false, test_only: 0 },
  ];
  const rooms = lockedRooms(liveMarketRunners, 1_800_000);
  expect(rooms.hasRestrictedPool).toBe(true);
  expect(rooms.hasFreePool).toBe(true);
  // Restricted provider-a "vm" slots are picked first
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "free", listing: "ib-2vcpu", rate: 2, pool: "restricted" });
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "free", listing: "linux-4vcpu-n0", rate: 2, pool: "restricted" });
  // Then free VPS "vm" slots (2 slots), while isolation:"container" is excluded
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "free", listing: "vps-lender-vm", rate: 1, pool: "free" });
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "free", listing: "vps-lender-vm", rate: 1, pool: "free" });
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "busy" });
});

test("spendPolicy treats empty strings as defaults and rejects scientific notation or whitespace", () => {
  expect(spendPolicy({ OPENCI_DAILY_UUSD: "", OPENCI_HOURLY_UUSD: "" })).toEqual(spendPolicy({}));
  expect(() => spendPolicy({ OPENCI_DAILY_UUSD: "1e6" })).toThrow("invalid spend policy");
  expect(() => spendPolicy({ OPENCI_HOURLY_UUSD: "   " })).toThrow("invalid spend policy");
  expect(spendPolicy({ OPENCI_DAILY_UUSD: "9000000", OPENCI_HOURLY_UUSD: "2000000" })).toEqual({ daily: 9_000_000, hourly: 2_000_000 });
});

test("MultiProviderRouter treats an empty mixed provider as partial snapshot and never decrements dedicated restricted provider slots when allowRestricted=false", async () => {
  const emptyMixed = new SponsorProvider({
    policy: spendPolicy({}),
    market: async () => ({ connected: true, jobs: [], rateUusdPerSec: 2, complete: true, oldestCreated: null, listings: new Map() }),
    lockedRooms: async () => lockedRooms([], 1_800_000),
    startRunnerJob: async () => { throw new Error("unused"); },
    runnerJob: async () => { throw new Error("unused"); },
    runnerJobs: async () => [],
    stopRunnerJob: async () => {},
  });
  const smallVps: ComputeProvider = {
    ...fakeProvider("vps", 1, { pool: "free" }),
    rooms: async () => (size) => size.minVcpu <= 2
      ? { kind: "free", listing: "vps-small", rate: 0, pool: "free" }
      : { kind: "none" },
  };
  const router1 = new MultiProviderRouter([emptyMixed, smallVps]);
  const r1 = await router1.routedRooms();
  // Empty Sponsor snapshot must not cause smallVps's "none" to permanently kill an 8vcpu job.
  expect(r1({ minVcpu: 8, minMemoryGiB: 16 })).toEqual({ kind: "busy" });

  // Dedicated restricted provider with 1 slot + full free provider: calling with allowRestricted=false must NOT decrement the restricted slot!
  const dedicatedRestricted = fakeProvider("sponsor", 1, { pool: "restricted" });
  const busyVps = fakeProvider("vps", 0, { pool: "free" });
  const router2 = new MultiProviderRouter([dedicatedRestricted, busyVps]);
  const r2 = await router2.routedRooms();
  expect(r2({ minVcpu: 2, minMemoryGiB: 4 }, [], new Set(), { allowRestricted: false, allowFree: true })).toEqual({ kind: "busy" });
  // The single restricted slot must still be intact when allowRestricted=true.
  expect(r2({ minVcpu: 2, minMemoryGiB: 4 })).toMatchObject({ kind: "free", provider: "sponsor", pool: "restricted" });
});

test("MultiProviderRouter routes restricted pool first, overflows to direct VPS free pool, and honors allowRestricted=false", async () => {
  const restricted = fakeProvider("sponsor", 2, { pool: "restricted", allowsPrivateRepos: true, meteredSpend: true });
  const vps = fakeProvider("vps", 2, { pool: "free", allowsPrivateRepos: true, meteredSpend: false });
  const router = new MultiProviderRouter([vps, restricted]);

  const rooms = await router.routedRooms();
  expect(rooms.hasRestrictedPool).toBe(true);
  expect(rooms.hasFreePool).toBe(true);
  // Restricted-first regardless of provider array order.
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toMatchObject({ kind: "free", provider: "sponsor", pool: "restricted" });
  // When restricted is disallowed (e.g. restricted boot lock or repo already has 1 restricted machine), overflows directly to free VPS.
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 }, [], new Set(), { allowRestricted: false, allowFree: true })).toMatchObject({ kind: "free", provider: "vps", pool: "free" });
  // Next eligible restricted call still gets remaining restricted slot before final VPS slot.
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toMatchObject({ kind: "free", provider: "sponsor", pool: "restricted" });
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toMatchObject({ kind: "free", provider: "vps", pool: "free" });
  expect(rooms({ minVcpu: 2, minMemoryGiB: 4 })).toEqual({ kind: "busy" });

  // Listings merge across all providers
  const listings = await router.allListings();
  expect([...listings.keys()].sort()).toEqual(["sponsor-slot", "vps-slot"]);
});

test("MultiProviderRouter never returns none on partial snapshot or excluded providers, and honors dynamic excludeProviders without wasting slots", async () => {
  const broken: ComputeProvider = {
    ...fakeProvider("sponsor", 1, { pool: "restricted" }),
    rooms: async () => { throw new Error("provider temporarily down"); },
  };
  const smallOnly: ComputeProvider = {
    ...fakeProvider("vps", 1, { pool: "free" }),
    rooms: async () => (size) => size.minVcpu <= 2
      ? { kind: "free", listing: "vps-small", rate: 0, pool: "free" }
      : { kind: "none" },
  };
  // Because `broken` failed rooms(), snapshot is partial -> an unmatched 8vcpu request must return busy, NOT none.
  const partialRouter = new MultiProviderRouter([broken, smallOnly]);
  const partialRooms = await partialRouter.routedRooms();
  expect(partialRooms({ minVcpu: 8, minMemoryGiB: 16 })).toEqual({ kind: "busy" });

  // Excluding a provider at routedRooms() or rooms() time also makes snapshot partial -> never closes with none.
  const healthySmall = fakeProvider("sponsor", 1, { pool: "restricted" });
  const healthySmallOnly: ComputeProvider = {
    ...healthySmall,
    rooms: async () => (size) => size.minVcpu <= 2
      ? { kind: "free", listing: "fb-small", rate: 2, pool: "restricted" }
      : { kind: "none" },
  };
  const twoRouter = new MultiProviderRouter([healthySmallOnly, smallOnly]);
  const fullRooms = await twoRouter.routedRooms();
  expect(fullRooms({ minVcpu: 8, minMemoryGiB: 16 })).toEqual({ kind: "none" });
  const exclRooms = await twoRouter.routedRooms({ excludeProviders: new Set(["sponsor"]) });
  expect(exclRooms({ minVcpu: 8, minMemoryGiB: 16 })).toEqual({ kind: "busy" });

  // Dynamic per-call excludeProviders skips sponsor without decrementing sponsor's slot.
  const fb = fakeProvider("sponsor", 1, { pool: "restricted" });
  const vps = fakeProvider("vps", 1, { pool: "free" });
  const dynRouter = new MultiProviderRouter([fb, vps]);
  const dynRooms = await dynRouter.routedRooms();
  expect(dynRooms({ minVcpu: 2, minMemoryGiB: 4 }, [], new Set(), { excludeProviders: new Set(["sponsor"]) }))
    .toMatchObject({ kind: "free", provider: "vps", pool: "free" });
  // Sponsor's 1 slot is still untouched and available when not excluded.
  expect(dynRooms({ minVcpu: 2, minMemoryGiB: 4 }))
    .toMatchObject({ kind: "free", provider: "sponsor", pool: "restricted" });

  // Per-pool exclusion (excludeFreeProviders) skips only sponsor:free while keeping sponsor:restricted usable and overflowing to vps:free.
  const mixedFb = new SponsorProvider({
    policy: spendPolicy({}),
    market: async () => ({ connected: true, jobs: [], rateUusdPerSec: 2, complete: true, oldestCreated: null, listings: new Map() }),
    lockedRooms: async () => lockedRooms([
      { slug: "ib-1", tier: "locked", provider: "provider-a", vcpu: 2, memory_gib: 4, rate_uusd_per_sec: 2, free: 0, takes_job: true },
      { slug: "fb-free-1", tier: "locked", provider: null, isolation: "microvm", vcpu: 2, memory_gib: 4, rate_uusd_per_sec: 2, free: 1, takes_job: true },
    ], spendPolicy({}).hourly),
    startRunnerJob: async () => { throw new Error("unused"); },
    runnerJob: async () => { throw new Error("unused"); },
    runnerJobs: async () => [],
    stopRunnerJob: async () => {},
  });
  const poolRouter = new MultiProviderRouter([mixedFb, fakeProvider("vps", 1, { pool: "free" })]);
  const poolRooms = await poolRouter.routedRooms();
  expect(poolRooms({ minVcpu: 2, minMemoryGiB: 4 }, [], new Set(), { allowRestricted: true, allowFree: true, excludeFreeProviders: new Set(["sponsor"]) }))
    .toMatchObject({ kind: "free", provider: "vps", pool: "free" });
});

test("SponsorProvider wraps Sponsor client with mixed pool capabilities", async () => {
  const policy = spendPolicy({});
  const provider = new SponsorProvider({
    policy,
    market: async () => ({ connected: true, jobs: [], rateUusdPerSec: 2, complete: true, oldestCreated: null, listings: new Map() }),
    lockedRooms: async () => lockedRooms([], policy.hourly),
    startRunnerJob: async () => { throw new Error("unused"); },
    runnerJob: async () => { throw new Error("unused"); },
    runnerJobs: async () => [],
    stopRunnerJob: async () => {},
  }, { startPacingMs: 1500 });
  expect(provider.name).toBe("sponsor");
  expect(provider.capabilities).toMatchObject({ pool: "mixed", startsPer10Min: Infinity, meteredSpend: true, startPacingMs: 1500 });
  const capped = new SponsorProvider({
    policy,
    market: async () => ({ connected: true, jobs: [], rateUusdPerSec: 2, complete: true, oldestCreated: null, listings: new Map() }),
    lockedRooms: async () => lockedRooms([], policy.hourly),
    startRunnerJob: async () => { throw new Error("unused"); },
    runnerJob: async () => { throw new Error("unused"); },
    runnerJobs: async () => [],
    stopRunnerJob: async () => {},
  }, { startsPer10Min: 30 });
  expect(capped.capabilities.startsPer10Min).toBe(30);
});

test("runPool bounds concurrency and collects failures without aborting peer items", async () => {
  let active = 0;
  let peak = 0;
  const done: number[] = [];
  const failures = await runPool([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await Bun.sleep(5);
    active--;
    if (n === 3 || n === 6) throw new Error(`boom-${n}`);
    done.push(n);
  });
  expect(peak).toBeLessThanOrEqual(3);
  expect(peak).toBeGreaterThan(1);
  expect(done.sort((a, b) => a - b)).toEqual([1, 2, 4, 5, 7, 8]);
  expect(failures.map((e) => (e as Error).message).sort()).toEqual(["boom-3", "boom-6"]);
});
