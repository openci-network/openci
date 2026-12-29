// Overlapping JitPump.tick() stages (syncActive / startWaiting) and startingRun ownership (server/jit-pump.ts).
// Check: npx --yes tla@0.0.24 specs/tla/jit-tick-overlap.tla.ts -noTE
//
// Models two jobs:
// - run1: already running with an open order; may be cancelled while tick 1 is blocked starting run2.
// - run2: queued job being started by tick 1 across reserve -> jitConfig -> startRunnerJob -> observe/release.
// Meanwhile, tick 2 can run syncActive() concurrently (taking a snapshot of active orders [run1, run2], awaiting
// sync(run1), then advancing to run2), and the operator stop switch (paused) can turn on at any step.
//
// Setting SKIP_STARTING_BEFORE_MUTATION = false reproduces B1 & locate mid-flight races:
//   - operator pause during jitConfig/start cancels run2 before start releases it, leaving a released run cancelled.
//   - overlapping sync sees a booting sponsor order via runnerJobs() and races with in-flight start().
// Setting REFRESH_AT_SYNC_TOP = false reproduces B2A & B2B stale-snapshot races:
//   - start() releases run2 while syncActive() awaits sync(run1), then operator pause cancels the released run.
//   - start() completes and records order_id while syncActive() awaits sync(run1), then sync(run2) uses stale
//     order_id = null and falls back to runnerJobs() instead of runnerJob(order_id).
// Both flags true model the fixed implementation and pass with 0 violations.

const SKIP_STARTING_BEFORE_MUTATION = true;
const REFRESH_AT_SYNC_TOP = true;

type RunStatus = "queued" | "running" | "user_cancelled" | "paused_cancelled";
type OrderState = "none" | "reserved" | "started" | "finished";
type StartPhase = "idle" | "jitConfig" | "startRunnerJob";
type SyncPhase = "idle" | "atRun1" | "atRun2";

let run1Status: RunStatus = "running";
let run1Stopped = false;

let run2Status: RunStatus = "queued";
let run2Order: OrderState = "none";
let run2SponsorBooting = false;

let paused = false;
let busyStart = false;
let busySync = false;
let startingRun: "none" | "run2" = "none";
let startPhase: StartPhase = "idle";

let syncPhase: SyncPhase = "idle";
let snapHadRun2 = false;
let snapRun2Order: OrderState = "none";

let syncRacedBooting = false;
let syncUsedStaleLookup = false;

// External events: operator pause and run1 cancel can happen at any time.
export const operatorPause = () => {
  if (paused) return;
  paused = true;
};

export const cancelRun1 = () => {
  if (run1Status !== "running") return;
  run1Status = "user_cancelled";
};

export const cancelRun2 = () => {
  if (run2Status !== "queued") return;
  run2Status = "user_cancelled";
};

// Stage "start" (JitPump.startWaiting -> startNext -> start):
// Step 1: reserve run2 inside BEGIN IMMEDIATE and enter github.jitConfig().
export const startReserve = () => {
  if (busyStart || paused || run2Status !== "queued" || run2Order !== "none") return;
  busyStart = true;
  startingRun = "run2";
  run2Order = "reserved";
  startPhase = "jitConfig";
};

// Step 2a: jitConfig finishes while paused or run2 no longer queued -> release() and exit start.
export const startAbortAfterMint = () => {
  if (startPhase !== "jitConfig") return;
  if (!paused && run2Status === "queued") return;
  if (run2Order === "reserved") run2Order = "none";
  startingRun = "none";
  startPhase = "idle";
  busyStart = false;
};

// Step 2b: jitConfig finishes cleanly -> call buyer.startRunnerJob() (sponsor creates booting row immediately).
export const startCallSponsor = () => {
  if (startPhase !== "jitConfig" || paused || run2Status !== "queued") return;
  startPhase = "startRunnerJob";
  run2SponsorBooting = true;
};

// Step 3a: buyer.startRunnerJob() returns 409/503 refusal -> release() and exit start.
export const startRefused = () => {
  if (startPhase !== "startRunnerJob") return;
  if (run2Order === "reserved") run2Order = "none";
  run2SponsorBooting = false;
  startingRun = "none";
  startPhase = "idle";
  busyStart = false;
};

// Step 3b: buyer.startRunnerJob() succeeds -> observe() writes order_id and exit start.
export const startSucceeded = () => {
  if (startPhase !== "startRunnerJob") return;
  if (run2Order === "reserved") run2Order = "started";
  run2SponsorBooting = false;
  startingRun = "none";
  startPhase = "idle";
  busyStart = false;
};

// Stage "sync" (JitPump.syncActive): can overlap with busyStart, never with another sync.
// Step 1: enter syncActive() and take ledger.active() page snapshot.
export const syncBegin = () => {
  if (busySync) return;
  busySync = true;
  snapHadRun2 = run2Order === "reserved" || run2Order === "started";
  snapRun2Order = run2Order;
  syncPhase = "atRun1";
};

// Step 2: sync(run1) completes (stopping run1 if cancelled or paused) and advances to run2 (or finishes).
export const syncStepRun1 = () => {
  if (syncPhase !== "atRun1") return;
  if (paused && run1Status === "running") run1Status = "paused_cancelled";
  if (run1Status === "user_cancelled" || run1Status === "paused_cancelled") run1Stopped = true;
  if (snapHadRun2) {
    syncPhase = "atRun2";
  } else {
    syncPhase = "idle";
    busySync = false;
  }
};

// Step 3: sync(run2) executes with either fresh DB state (REFRESH_AT_SYNC_TOP) or stale page snapshot.
export const syncStepRun2 = () => {
  if (syncPhase !== "atRun2") return;

  // Refresh from DB at sync() entry if enabled.
  const observedOrder = REFRESH_AT_SYNC_TOP ? run2Order : snapRun2Order;
  if (REFRESH_AT_SYNC_TOP && (observedOrder === "none" || observedOrder === "finished")) {
    syncPhase = "idle";
    busySync = false;
    return;
  }

  // Skip in-flight startingRun before any status mutation or locate() if enabled.
  if (SKIP_STARTING_BEFORE_MUTATION && startingRun === "run2") {
    syncPhase = "idle";
    busySync = false;
    return;
  }

  // Operator pause closes active run.
  if (paused && (run2Status === "queued" || run2Status === "running")) {
    run2Status = "paused_cancelled";
  }

  // Locate order:
  if (observedOrder === "reserved") {
    // Stale snapshot has order_id = null even though DB already recorded order_id ("started").
    if (run2Order === "started") {
      syncUsedStaleLookup = true;
    }
    // Sponsor already lists booting order while startRunnerJob() is still in flight.
    if (run2SponsorBooting && startingRun === "run2") {
      syncRacedBooting = true;
    }
  } else if (observedOrder === "started") {
    if (run2Status === "user_cancelled" || run2Status === "paused_cancelled") {
      run2Order = "finished";
    }
  }

  syncPhase = "idle";
  busySync = false;
};

// Safety invariants:
export const neverCancelUnreleasedRunOnPause = () =>
  !(run2Status === "paused_cancelled" && (run2Order === "none" || startPhase !== "idle"));
export const neverRaceWithInFlightStart = () => !syncRacedBooting;
export const neverBypassOrderIdOnStaleSnapshot = () => !syncUsedStaleLookup;
export const startingRunTracksStartPhase = () => (startingRun === "run2") === (startPhase !== "idle");
export const busySyncTracksSyncPhase = () => busySync === (syncPhase !== "idle");
