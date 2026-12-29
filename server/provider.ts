import { DEFAULT_RESTRICTED_SUPPLIERS, type Sponsor, type Listing, type PoolKind, type Room, type RoomOptions, type Rooms, type RunnerJob, type RunnerSize, type SpendPolicy } from "./sponsor";

export type ProviderName = "sponsor" | "vps" | "spot";

export type ProviderCapabilities = {
  /** Pool classification: "restricted" (serial boot + 1/repo), "free" (parallel VPS), or "mixed" (per-listing from market). */
  pool: PoolKind | "mixed";
  /** Maximum concurrent machine starts allowed for this provider in one tick (restricted pool is always serialized to 1). */
  maxConcurrentStarts: number;
  /** Minimum spacing in ms between consecutive starts on this provider (0 disables pacing). */
  startPacingMs: number;
  /** Max start attempts per 10-minute rolling window (Infinity by default; optional client brake via OPENCI_SPONSOR_STARTS_PER_10M). */
  startsPer10Min: number;
  /** Whether private repositories may run on this provider. */
  allowsPrivateRepos: boolean;
  /** Whether jobs on this provider count against the daily external spend cap. */
  meteredSpend: boolean;
};

export type StartRunnerInput = {
  jitconfig: string;
  ref: string;
  maxSeconds: number;
  listing: string;
  maxRate: number;
  minVcpu: number;
  minMemoryGiB: number;
};

export type RoutedRoom =
  | { kind: "free"; provider: ProviderName; listing: string; rate: number; pool: PoolKind; capabilities: ProviderCapabilities }
  | { kind: "busy"; restrictedBlocked?: true }
  | { kind: "none" };

export type RoutedRoomOptions = RoomOptions & {
  excludeProviders?: ReadonlySet<ProviderName>;
  excludeRestrictedProviders?: ReadonlySet<ProviderName>;
  excludeFreeProviders?: ReadonlySet<ProviderName>;
};

export type RoutedRooms = ((size: RunnerSize, ahead?: readonly RunnerSize[], failing?: ReadonlySet<string>, opts?: RoutedRoomOptions) => RoutedRoom) & {
  readonly hasFreePool: boolean;
  readonly hasRestrictedPool: boolean;
};

export interface ComputeProvider {
  readonly name: ProviderName;
  readonly capabilities: ProviderCapabilities;
  readonly policy: SpendPolicy;
  rooms(): Promise<Rooms>;
  startRunnerJob(input: StartRunnerInput): Promise<RunnerJob>;
  runnerJob(id: string, listings?: ReadonlyMap<string, Listing>): Promise<RunnerJob>;
  runnerJobs(listings?: ReadonlyMap<string, Listing>): Promise<RunnerJob[]>;
  stopRunnerJob(id: string): Promise<void>;
  marketListings(): Promise<ReadonlyMap<string, Listing>>;
}

export const SPONSOR_CAPABILITIES: ProviderCapabilities = {
  pool: "mixed",
  maxConcurrentStarts: 8,
  startPacingMs: 0,
  startsPer10Min: Infinity,
  allowsPrivateRepos: true,
  meteredSpend: true,
};

export const VPS_CAPABILITIES: ProviderCapabilities = {
  pool: "free",
  maxConcurrentStarts: 32,
  startPacingMs: 0,
  startsPer10Min: Infinity,
  allowsPrivateRepos: true,
  meteredSpend: false,
};

export class SponsorProvider implements ComputeProvider {
  readonly name: ProviderName = "sponsor";
  readonly capabilities: ProviderCapabilities;
  private readonly restrictedSuppliers: ReadonlySet<string>;

  constructor(
    private readonly client: Pick<Sponsor, "policy" | "market" | "lockedRooms" | "startRunnerJob" | "runnerJob" | "runnerJobs" | "stopRunnerJob">,
    overrides: Partial<ProviderCapabilities> = {},
    restrictedSuppliers: ReadonlySet<string> = DEFAULT_RESTRICTED_SUPPLIERS,
  ) {
    this.capabilities = { ...SPONSOR_CAPABILITIES, ...overrides };
    this.restrictedSuppliers = restrictedSuppliers;
  }

  get policy(): SpendPolicy {
    return this.client.policy;
  }

  rooms(): Promise<Rooms> {
    return this.client.lockedRooms(this.restrictedSuppliers);
  }

  startRunnerJob(input: StartRunnerInput): Promise<RunnerJob> {
    return this.client.startRunnerJob(input);
  }

  runnerJob(id: string, listings?: ReadonlyMap<string, Listing>): Promise<RunnerJob> {
    return this.client.runnerJob(id, listings);
  }

  runnerJobs(listings?: ReadonlyMap<string, Listing>): Promise<RunnerJob[]> {
    return this.client.runnerJobs(listings);
  }

  stopRunnerJob(id: string): Promise<void> {
    return this.client.stopRunnerJob(id);
  }

  async marketListings(): Promise<ReadonlyMap<string, Listing>> {
    return (await this.client.market()).listings;
  }
}

/**
 * Routes runner jobs with Restricted-First priority (e.g. provider-a) and automatic overflow to the Free VPS pool
 * (both non-restricted Sponsor VPS listings and direct VPS ComputeProviders).
 */
export class MultiProviderRouter {
  private readonly byName: Map<ProviderName, ComputeProvider>;

  constructor(readonly providers: readonly ComputeProvider[]) {
    if (providers.length === 0) throw new Error("MultiProviderRouter requires at least one provider");
    this.byName = new Map(providers.map((p) => [p.name, p]));
  }

  get primary(): ComputeProvider {
    return this.providers[0]!;
  }

  get policy(): SpendPolicy {
    return this.primary.policy;
  }

  provider(name: string | null | undefined): ComputeProvider {
    return (name ? this.byName.get(name as ProviderName) : undefined) ?? this.primary;
  }

  async routedRooms(opts: { privateRepo?: boolean; excludeProviders?: ReadonlySet<ProviderName> } = {}): Promise<RoutedRooms> {
    let eligible = opts.privateRepo ? this.providers.filter((p) => p.capabilities.allowsPrivateRepos) : this.providers;
    if (opts.excludeProviders && opts.excludeProviders.size > 0) {
      eligible = eligible.filter((p) => !opts.excludeProviders!.has(p.name));
    }
    const snapshots = await Promise.all(
      eligible.map(async (provider) => {
        try {
          return { provider, rooms: await provider.rooms() };
        } catch {
          return null;
        }
      }),
    );
    const live = snapshots.filter((entry): entry is { provider: ComputeProvider; rooms: Rooms } => entry !== null);
    if (live.length === 0) throw new Error("no compute provider rooms available");
    const providerHasPool = (entry: { provider: ComputeProvider; rooms: Rooms }, target: PoolKind): boolean => {
      if (entry.provider.capabilities.pool === target) return true;
      if (entry.provider.capabilities.pool !== "mixed") return false;
      return target === "free" ? entry.rooms.hasFreePool === true : entry.rooms.hasRestrictedPool !== false;
    };
    const anyEmptyProvider = live.some((entry) => !providerHasPool(entry, "restricted") && !providerHasPool(entry, "free"));
    const completeSnapshot = live.length === this.providers.length
      && !anyEmptyProvider
      && !opts.privateRepo
      && !(opts.excludeProviders && opts.excludeProviders.size > 0);
    const hasRestrictedPool = live.some((entry) => providerHasPool(entry, "restricted"));
    const hasFreePool = live.some((entry) => providerHasPool(entry, "free"));

    const select = ((size, ahead = [], failing = new Set(), roomOpts: RoutedRoomOptions = {}): RoutedRoom => {
      if (!hasRestrictedPool && !hasFreePool) return { kind: "busy" };
      const allowRestricted = roomOpts.allowRestricted ?? true;
      const allowFree = roomOpts.allowFree ?? true;
      const skipProviders = roomOpts.excludeProviders;
      const skipRestricted = roomOpts.excludeRestrictedProviders;
      const skipFree = roomOpts.excludeFreeProviders;
      const isExcluded = (name: ProviderName) => skipProviders !== undefined && skipProviders.has(name);
      const isExcludedForPool = (name: ProviderName, pool: PoolKind) =>
        isExcluded(name) || (pool === "restricted" ? (skipRestricted !== undefined && skipRestricted.has(name)) : (skipFree !== undefined && skipFree.has(name)));
      const allProvidersChecked = completeSnapshot
        && (!hasRestrictedPool || allowRestricted)
        && (!hasFreePool || allowFree)
        && !(skipProviders && skipProviders.size > 0)
        && !(skipRestricted && skipRestricted.size > 0)
        && !(skipFree && skipFree.size > 0);
      let sawBusy = false;
      let sawRestrictedBlocked = false;

      const excludeFor = (providerName: ProviderName): ReadonlySet<string> | undefined => {
        if (!roomOpts.exclude || roomOpts.exclude.size === 0) return undefined;
        const prefix = `${providerName}:`;
        let subset: Set<string> | undefined;
        for (const key of roomOpts.exclude) {
          if (key.startsWith(prefix)) (subset ??= new Set()).add(key.slice(prefix.length));
        }
        return subset;
      };

      // Pass 1 (Restricted-First): fill restricted pool (provider-a) first when allowed.
      if (allowRestricted) {
        for (const entry of live) {
          if (isExcludedForPool(entry.provider.name, "restricted") || !providerHasPool(entry, "restricted")) continue;
          const room: Room = entry.rooms(size, ahead, failing, {
            allowRestricted: true,
            allowFree: false,
            exclude: excludeFor(entry.provider.name),
          });
          if (room.kind === "free") {
            const pool: PoolKind = entry.provider.capabilities.pool === "free" ? "free" : (room.pool ?? "restricted");
            return { kind: "free", provider: entry.provider.name, listing: room.listing, rate: room.rate, pool, capabilities: entry.provider.capabilities };
          }
          if (room.kind === "busy") sawBusy = true;
        }
      }

      // Pass 2 (Free VPS Overflow): overflow to free pool (non-restricted Sponsor VPS or direct VPS providers).
      if (allowFree) {
        for (const entry of live) {
          if (isExcludedForPool(entry.provider.name, "free") || !providerHasPool(entry, "free")) continue;
          const room: Room = entry.rooms(size, ahead, failing, {
            allowRestricted: false,
            allowFree: true,
            exclude: excludeFor(entry.provider.name),
          });
          if (room.kind === "free") {
            const pool: PoolKind = entry.provider.capabilities.pool === "restricted" ? "restricted" : (room.pool ?? "free");
            return { kind: "free", provider: entry.provider.name, listing: room.listing, rate: room.rate, pool, capabilities: entry.provider.capabilities };
          }
          if (room.kind === "busy") {
            sawBusy = true;
            if (room.restrictedBlocked) sawRestrictedBlocked = true;
          }
        }
      }

      // When restricted was disallowed, check if a restricted slot was actually available on mixed providers
      // (which honor allowRestricted: false without mutating slot counts) so callers avoid false capacityLimited.
      if (!allowRestricted && !sawRestrictedBlocked) {
        for (const entry of live) {
          if (isExcludedForPool(entry.provider.name, "restricted") || entry.provider.capabilities.pool !== "mixed" || !providerHasPool(entry, "restricted")) continue;
          const probe = entry.rooms(size, ahead, failing, {
            allowRestricted: false,
            allowFree: false,
            exclude: excludeFor(entry.provider.name),
          });
          if (probe.kind === "busy") {
            sawBusy = true;
            if (probe.restrictedBlocked) sawRestrictedBlocked = true;
          }
        }
      }

      // Only report "none" (no online machine of this size anywhere) when every configured provider answered cleanly.
      if (!sawBusy && allProvidersChecked) return { kind: "none" };
      return sawRestrictedBlocked ? { kind: "busy", restrictedBlocked: true } : { kind: "busy" };
    }) as RoutedRooms;
    Object.defineProperty(select, "hasFreePool", { value: hasFreePool });
    Object.defineProperty(select, "hasRestrictedPool", { value: hasRestrictedPool });
    return select;
  }

  listingsFor(name?: string | null): Promise<ReadonlyMap<string, Listing>> {
    return this.provider(name).marketListings();
  }

  async allListings(): Promise<ReadonlyMap<string, Listing>> {
    const merged = new Map<string, Listing>();
    const results = await Promise.allSettled(this.providers.map((p) => p.marketListings()));
    let anyOk = false;
    for (const res of results) {
      if (res.status !== "fulfilled") continue;
      anyOk = true;
      for (const [slug, listing] of res.value) merged.set(slug, listing);
    }
    if (!anyOk) throw new Error("failed to read listings from all providers");
    return merged;
  }
}

/** Runs async work over `items` with at most `concurrency` in-flight promises, collecting failures without aborting peers. */
export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<void>,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  if (items.length === 0) return failures;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let index = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (index < items.length) {
        const item = items[index++]!;
        try {
          await work(item);
        } catch (error) {
          failures.push(error);
        }
      }
    }),
  );
  return failures;
}
