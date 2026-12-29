// Overlapping JitPump.tick() stages (syncActive / parallel startWaiting) and startingRuns set ownership (server/jit-pump.ts).
// Check: bunx tla@0.0.24 specs/tla/jit-tick-overlap.tla.ts -noTE
//
// Models three jobs:
// - run1: already running with an open order; may be cancelled while tick 1 starts run2 and run3 in parallel.
// - run2, run3: two queued jobs added to startingRuns BEFORE reserve() (mirroring startWaiting() batch setup),
//   then stepping independently through preReserve -> reserve -> jitConfig -> startRunnerJob -> succeeded / refused / 5xx-lost.
// Meanwhile, tick 2 runs syncActive() concurrently, interleaving syncEnter (refresh + startingRuns guard) and
// syncFinish (post-locate refresh + startingRuns guard) across concurrent start transitions, and operator pause
// can turn on at any step.

const SKIP_STARTING_BEFORE_MUTATION = true;
const REFRESH_AT_SYNC_TOP = true;

type RunStatus = "queued" | "running" | "user_cancelled" | "paused_cancelled";
type OrderState = "none" | "reserved" | "started" | "finished";
type StartPhase = "idle" | "preReserve" | "jitConfig" | "startRunnerJob";
type SyncPhase = "idle" | "atRun1" | "atRun2Enter" | "atRun2Await" | "atRun3Enter" | "atRun3Await";

let run1Status: RunStatus = "running";
let run1Stopped = false;

let run2Status: RunStatus = "queued";
let run2Order: OrderState = "none";
let run2StartPhase: StartPhase = "idle";
let run2InStartingSet = false;

let run3Status: RunStatus = "queued";
let run3Order: OrderState = "none";
let run3StartPhase: StartPhase = "idle";
let run3InStartingSet = false;

let paused = false;
let peerGraceExpired = false;
let busySync = false;

let syncPhase: SyncPhase = "idle";
let snapHadRun2 = false;
let snapRun2Order: OrderState = "none";
let snapHadRun3 = false;
let snapRun3Order: OrderState = "none";
let syncObsOrder: OrderState = "none";

let syncRacedBooting = false;
let syncUsedStaleLookup = false;

export const operatorPause = () => { if (!paused) paused = true; };
export const expirePeerGrace = () => { if (!peerGraceExpired) peerGraceExpired = true; };
export const cancelRun1 = () => { if (run1Status === "running") run1Status = "user_cancelled"; };
export const cancelRun2 = () => { if (run2Status === "queued") run2Status = "user_cancelled"; };
export const cancelRun3 = () => { if (run3Status === "queued") run3Status = "user_cancelled"; };

// Parallel startWaiting() adds run2 / run3 to startingRuns BEFORE awaiting github.job() and calling reserve().
export const startEnqueueRun2 = () => {
  if (run2InStartingSet || paused || run2Status !== "queued" || run2Order !== "none") return;
  run2InStartingSet = true;
  run2StartPhase = "preReserve";
};

export const startEnqueueRun3 = () => {
  if (run3InStartingSet || paused || run3Status !== "queued" || run3Order !== "none") return;
  run3InStartingSet = true;
  run3StartPhase = "preReserve";
};

export const startPreReserveAbortRun2 = () => {
  if (run2StartPhase !== "preReserve" || (!paused && run2Status === "queued")) return;
  run2InStartingSet = false;
  run2StartPhase = "idle";
};

export const startPreReserveAbortRun3 = () => {
  if (run3StartPhase !== "preReserve" || (!paused && run3Status === "queued")) return;
  run3InStartingSet = false;
  run3StartPhase = "idle";
};

export const startReserveRun2 = () => {
  if (run2StartPhase !== "preReserve" || paused || run2Status !== "queued" || run2Order !== "none") return;
  run2Order = "reserved";
  run2StartPhase = "jitConfig";
};

export const startReserveRun3 = () => {
  if (run3StartPhase !== "preReserve" || paused || run3Status !== "queued" || run3Order !== "none") return;
  run3Order = "reserved";
  run3StartPhase = "jitConfig";
};

export const startAbortRun2 = () => {
  if (run2StartPhase !== "jitConfig" || (!paused && run2Status === "queued")) return;
  if (run2Order === "reserved") run2Order = "none";
  run2InStartingSet = false;
  run2StartPhase = "idle";
};

export const startAbortRun3 = () => {
  if (run3StartPhase !== "jitConfig" || (!paused && run3Status === "queued")) return;
  if (run3Order === "reserved") run3Order = "none";
  run3InStartingSet = false;
  run3StartPhase = "idle";
};

export const startCallProviderRun2 = () => {
  if (run2StartPhase !== "jitConfig" || paused || run2Status !== "queued") return;
  run2StartPhase = "startRunnerJob";
};

export const startCallProviderRun3 = () => {
  if (run3StartPhase !== "jitConfig" || paused || run3Status !== "queued") return;
  run3StartPhase = "startRunnerJob";
};

export const startRefusedRun2 = () => {
  if (run2StartPhase !== "startRunnerJob") return;
  if (run2Order === "reserved") run2Order = "none";
  run2InStartingSet = false;
  run2StartPhase = "idle";
};

export const startRefusedRun3 = () => {
  if (run3StartPhase !== "startRunnerJob") return;
  if (run3Order === "reserved") run3Order = "none";
  run3InStartingSet = false;
  run3StartPhase = "idle";
};

// 5xx / lost HTTP response: start() throws without releasing the reservation, and finally removes it from startingRuns
// so sync() can later locate or time out the unconfirmed order.
export const startFailed5xxRun2 = () => {
  if (run2StartPhase !== "startRunnerJob") return;
  run2InStartingSet = false;
  run2StartPhase = "idle";
};

export const startFailed5xxRun3 = () => {
  if (run3StartPhase !== "startRunnerJob") return;
  run3InStartingSet = false;
  run3StartPhase = "idle";
};

export const startSucceededRun2 = () => {
  if (run2StartPhase !== "startRunnerJob") return;
  if (run2Order === "reserved") run2Order = "started";
  run2InStartingSet = false;
  run2StartPhase = "idle";
};

export const startSucceededRun3 = () => {
  if (run3StartPhase !== "startRunnerJob") return;
  if (run3Order === "reserved") run3Order = "started";
  run3InStartingSet = false;
  run3StartPhase = "idle";
};

export const syncBegin = () => {
  if (busySync) return;
  busySync = true;
  snapHadRun2 = run2Order === "reserved" || run2Order === "started";
  snapRun2Order = run2Order;
  snapHadRun3 = run3Order === "reserved" || run3Order === "started";
  snapRun3Order = run3Order;
  syncObsOrder = "none";
  syncPhase = "atRun1";
};

export const syncStepRun1 = () => {
  if (syncPhase !== "atRun1") return;
  if (paused && run1Status === "running") run1Status = "paused_cancelled";
  if (run1Status === "user_cancelled" || run1Status === "paused_cancelled") run1Stopped = true;
  if (snapHadRun2) syncPhase = "atRun2Enter";
  else if (snapHadRun3) syncPhase = "atRun3Enter";
  else { syncPhase = "idle"; busySync = false; }
};

export const syncEnterRun2 = () => {
  if (syncPhase !== "atRun2Enter") return;
  const observedOrder = REFRESH_AT_SYNC_TOP ? run2Order : snapRun2Order;
  const skip = (REFRESH_AT_SYNC_TOP && (observedOrder === "none" || observedOrder === "finished"))
    || (SKIP_STARTING_BEFORE_MUTATION && run2InStartingSet);
  if (skip) {
    if (snapHadRun3) syncPhase = "atRun3Enter";
    else { syncPhase = "idle"; busySync = false; }
    return;
  }
  const inPauseGrace2 = observedOrder === "reserved" && !peerGraceExpired;
  if (paused && !inPauseGrace2 && (run2Status === "queued" || run2Status === "running")) run2Status = "paused_cancelled";
  if (observedOrder === "reserved") {
    if (run2Order === "started") syncUsedStaleLookup = true;
    if (run2StartPhase === "startRunnerJob" && run2InStartingSet) syncRacedBooting = true;
  }
  syncObsOrder = observedOrder;
  syncPhase = "atRun2Await";
};

export const syncFinishRun2 = () => {
  if (syncPhase !== "atRun2Await") return;
  const refreshedOrder = run2Order;
  if (refreshedOrder !== "none" && refreshedOrder !== "finished" && !run2InStartingSet) {
    const inPauseGrace2 = refreshedOrder === "reserved" && !peerGraceExpired;
    if (paused && !inPauseGrace2 && (run2Status === "queued" || run2Status === "running")) run2Status = "paused_cancelled";
    if (syncObsOrder === "started" && (run2Status === "user_cancelled" || run2Status === "paused_cancelled")) {
      run2Order = "finished";
    } else if (syncObsOrder === "reserved" && refreshedOrder === "reserved" && (run2Status === "user_cancelled" || run2Status === "paused_cancelled")) {
      // Lost/5xx order settled after cancellation (only once peer-process pause grace has expired or user cancelled).
      run2Order = "finished";
    }
  }
  syncObsOrder = "none";
  if (snapHadRun3) syncPhase = "atRun3Enter";
  else { syncPhase = "idle"; busySync = false; }
};

export const syncEnterRun3 = () => {
  if (syncPhase !== "atRun3Enter") return;
  const observedOrder = REFRESH_AT_SYNC_TOP ? run3Order : snapRun3Order;
  const skip = (REFRESH_AT_SYNC_TOP && (observedOrder === "none" || observedOrder === "finished"))
    || (SKIP_STARTING_BEFORE_MUTATION && run3InStartingSet);
  if (skip) {
    syncPhase = "idle";
    busySync = false;
    return;
  }
  const inPauseGrace3 = observedOrder === "reserved" && !peerGraceExpired;
  if (paused && !inPauseGrace3 && (run3Status === "queued" || run3Status === "running")) run3Status = "paused_cancelled";
  if (observedOrder === "reserved") {
    if (run3Order === "started") syncUsedStaleLookup = true;
    if (run3StartPhase === "startRunnerJob" && run3InStartingSet) syncRacedBooting = true;
  }
  syncObsOrder = observedOrder;
  syncPhase = "atRun3Await";
};

export const syncFinishRun3 = () => {
  if (syncPhase !== "atRun3Await") return;
  const refreshedOrder = run3Order;
  if (refreshedOrder !== "none" && refreshedOrder !== "finished" && !run3InStartingSet) {
    const inPauseGrace3 = refreshedOrder === "reserved" && !peerGraceExpired;
    if (paused && !inPauseGrace3 && (run3Status === "queued" || run3Status === "running")) run3Status = "paused_cancelled";
    if (syncObsOrder === "started" && (run3Status === "user_cancelled" || run3Status === "paused_cancelled")) {
      run3Order = "finished";
    } else if (syncObsOrder === "reserved" && refreshedOrder === "reserved" && (run3Status === "user_cancelled" || run3Status === "paused_cancelled")) {
      run3Order = "finished";
    }
  }
  syncObsOrder = "none";
  syncPhase = "idle";
  busySync = false;
};

export const neverCancelUnreleasedRunOnPause = () =>
  !(run2Status === "paused_cancelled" && (run2Order === "none" || run2StartPhase !== "idle" || (run2Order === "reserved" && !peerGraceExpired)))
  && !(run3Status === "paused_cancelled" && (run3Order === "none" || run3StartPhase !== "idle" || (run3Order === "reserved" && !peerGraceExpired)));
export const neverRaceWithInFlightStart = () => !syncRacedBooting;
export const neverBypassOrderIdOnStaleSnapshot = () => !syncUsedStaleLookup;
export const startingRunsTrackStartPhase = () =>
  (run2InStartingSet === (run2StartPhase !== "idle")) && (run3InStartingSet === (run3StartPhase !== "idle"));
export const busySyncTracksSyncPhase = () => busySync === (syncPhase !== "idle");
