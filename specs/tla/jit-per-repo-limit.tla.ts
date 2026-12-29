// 2-Pool JIT concurrency model: Restricted pool (provider-a: global 1-at-a-time serial boot + max 1 machine per repo)
// with overflow to Free VPS pool (parallel boot + no per-repo 1-machine cap), bounded by ACCOUNT_CONCURRENCY = 2 total.
// (server/jit-pump.ts JitLedger.reserve, settle, release; server/sponsor-ledger.ts restrictedStarting, repoRestrictedOpen)
// Precondition: GitHub runner groups use `per-repo` isolation (`OpenCI-<repoId>`), so a runner registered for one
// repository cannot cross-pick another repository's queued job.
// Multi-server fidelity: JitLedger.reserve() enforces restrictedStarting + repoRestrictedOpen + ACCOUNT_CONCURRENCY
// atomically in SQLite, but does NOT lock free-pool listing slots in SQLite. Two processes/waves may concurrently
// reserve the same free slot (F1/F2) into `starting`; the provider serializes slot startup and rejects the loser
// with HTTP 409, which releases its reservation back to `queued`.
// Check: bunx tla@0.0.24 specs/tla/jit-per-repo-limit.tla.ts -noTE
//
// Account 1 queues three jobs across two repositories (a1r1a, a1r1b on repo 1; a1r2 on repo 2), and Account 2 queues
// one job (a2r3 on repo 3). Two restricted machines (R1, R2) and two free VPS machines (F1, F2) are available.

const ACCOUNT_CONCURRENCY = 2;

type JobState = "queued" | "starting" | "running" | "done";
type Slot = "none" | "R1" | "R2" | "F1" | "F2";

let a1r1a: JobState = "queued";
let a1r1b: JobState = "queued";
let a1r2: JobState = "queued";
let a2r3: JobState = "queued";

let slotA1r1a: Slot = "none";
let slotA1r1b: Slot = "none";
let slotA1r2: Slot = "none";
let slotA2r3: Slot = "none";

const isOpen = (s: JobState) => s === "starting" || s === "running";
const isRestricted = (slot: Slot) => slot === "R1" || slot === "R2";
const account1OpenCount = () => (isOpen(a1r1a) ? 1 : 0) + (isOpen(a1r1b) ? 1 : 0) + (isOpen(a1r2) ? 1 : 0);

const restrictedStartingCount = () =>
  (a1r1a === "starting" && isRestricted(slotA1r1a) ? 1 : 0) +
  (a1r1b === "starting" && isRestricted(slotA1r1b) ? 1 : 0) +
  (a1r2 === "starting" && isRestricted(slotA1r2) ? 1 : 0) +
  (a2r3 === "starting" && isRestricted(slotA2r3) ? 1 : 0);

const repo1RestrictedOpenCount = () =>
  (isOpen(a1r1a) && isRestricted(slotA1r1a) ? 1 : 0) +
  (isOpen(a1r1b) && isRestricted(slotA1r1b) ? 1 : 0);

const slotRunningCount = (slot: Slot) =>
  (a1r1a === "running" && slotA1r1a === slot ? 1 : 0) +
  (a1r1b === "running" && slotA1r1b === slot ? 1 : 0) +
  (a1r2 === "running" && slotA1r2 === slot ? 1 : 0) +
  (a2r3 === "running" && slotA2r3 === slot ? 1 : 0);

// Restricted-pool reservations (provider-a): require restrictedStartingCount() === 0 AND repo restricted open === 0 AND account < 2.
// Mirroring server/jit-pump.ts + /api/market, SQLite does NOT lock physical slot occupancy (R1/R2); a stale market snapshot
// can attempt to reserve an already-running restricted slot, which the provider rejects with HTTP 409 and releases back to queued.
export const reserveA1r1aR1 = () => {
  if (a1r1a !== "queued" || account1OpenCount() >= ACCOUNT_CONCURRENCY || restrictedStartingCount() > 0 || repo1RestrictedOpenCount() > 0) return;
  a1r1a = "starting";
  slotA1r1a = "R1";
};

export const reserveA1r1bR2 = () => {
  if (a1r1b !== "queued" || account1OpenCount() >= ACCOUNT_CONCURRENCY || restrictedStartingCount() > 0 || repo1RestrictedOpenCount() > 0) return;
  a1r1b = "starting";
  slotA1r1b = "R2";
};

export const reserveA1r2R2 = () => {
  if (a1r2 !== "queued" || account1OpenCount() >= ACCOUNT_CONCURRENCY || restrictedStartingCount() > 0) return;
  a1r2 = "starting";
  slotA1r2 = "R2";
};

export const reserveA2r3R2 = () => {
  if (a2r3 !== "queued" || restrictedStartingCount() > 0) return;
  a2r3 = "starting";
  slotA2r3 = "R2";
};

// Free VPS pool overflow reservations: no global restricted boot lock, no per-repo 1-machine cap, and no SQLite slot lock.
// Same-repo jobs (a1r1a on F1 + a1r1b on F2) can run in parallel on the free pool; concurrent reservations targeting the
// same free slot F1 resolve via provider 409 release.
export const reserveA1r1aF1 = () => {
  if (a1r1a !== "queued" || account1OpenCount() >= ACCOUNT_CONCURRENCY) return;
  a1r1a = "starting";
  slotA1r1a = "F1";
};

export const reserveA1r1bF1 = () => {
  if (a1r1b !== "queued" || account1OpenCount() >= ACCOUNT_CONCURRENCY) return;
  a1r1b = "starting";
  slotA1r1b = "F1";
};

export const reserveA1r1bF2 = () => {
  if (a1r1b !== "queued" || account1OpenCount() >= ACCOUNT_CONCURRENCY) return;
  a1r1b = "starting";
  slotA1r1b = "F2";
};

export const reserveA1r2F1 = () => {
  if (a1r2 !== "queued" || account1OpenCount() >= ACCOUNT_CONCURRENCY) return;
  a1r2 = "starting";
  slotA1r2 = "F1";
};

export const reserveA2r3F1 = () => {
  if (a2r3 !== "queued") return;
  a2r3 = "starting";
  slotA2r3 = "F1";
};

export const reserveA2r3F2 = () => {
  if (a2r3 !== "queued") return;
  a2r3 = "starting";
  slotA2r3 = "F2";
};

// Provider accepts startRunnerJob only if the physical slot is not already running another order.
export const bootedA1r1a = () => { if (a1r1a === "starting" && slotRunningCount(slotA1r1a) === 0) a1r1a = "running"; };
export const bootedA1r1b = () => { if (a1r1b === "starting" && slotRunningCount(slotA1r1b) === 0) a1r1b = "running"; };
export const bootedA1r2 = () => { if (a1r2 === "starting" && slotRunningCount(slotA1r2) === 0) a1r2 = "running"; };
export const bootedA2r3 = () => { if (a2r3 === "starting" && slotRunningCount(slotA2r3) === 0) a2r3 = "running"; };

// Provider 409 conflict / abort releases the unstarted reservation back to queued.
export const releaseA1r1a = () => { if (a1r1a === "starting") { a1r1a = "queued"; slotA1r1a = "none"; } };
export const releaseA1r1b = () => { if (a1r1b === "starting") { a1r1b = "queued"; slotA1r1b = "none"; } };
export const releaseA1r2 = () => { if (a1r2 === "starting") { a1r2 = "queued"; slotA1r2 = "none"; } };
export const releaseA2r3 = () => { if (a2r3 === "starting") { a2r3 = "queued"; slotA2r3 = "none"; } };

export const settleA1r1a = () => { if (isOpen(a1r1a)) { a1r1a = "done"; slotA1r1a = "none"; } };
export const settleA1r1b = () => { if (isOpen(a1r1b)) { a1r1b = "done"; slotA1r1b = "none"; } };
export const settleA1r2 = () => { if (isOpen(a1r2)) { a1r2 = "done"; slotA1r2 = "none"; } };
export const settleA2r3 = () => { if (isOpen(a2r3)) { a2r3 = "done"; slotA2r3 = "none"; } };

// Safety invariants across all reachable states:
// 1. Restricted pool (provider-a) never boots more than 1 machine at once globally (prevents abuse_lockstep).
export const atMostOneStartingInRestrictedPool = () => restrictedStartingCount() <= 1;
// 2. Restricted pool (provider-a) holds at most 1 open machine per repository.
export const atMostOneRestrictedMachinePerRepo = () => repo1RestrictedOpenCount() <= 1;
// 3. Free account never exceeds ACCOUNT_CONCURRENCY = 2 total open machines across both pools.
export const atMostAccountConcurrency = () => account1OpenCount() <= ACCOUNT_CONCURRENCY;
// 4. Every restricted machine has at most 1 running order (stale-snapshot collisions resolve via provider 409 release).
export const atMostOneRunningPerRestrictedMachine = () => slotRunningCount("R1") <= 1 && slotRunningCount("R2") <= 1;
// 5. Every free VPS slot has at most 1 running machine (concurrent starting collisions resolve via 409 release).
export const atMostOneRunningPerFreeMachine = () => slotRunningCount("F1") <= 1 && slotRunningCount("F2") <= 1;
