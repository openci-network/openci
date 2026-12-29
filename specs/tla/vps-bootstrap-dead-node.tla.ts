// Paid VPS bootstrap, single-use boot token, startingRuns protection, and dead-node settlement
// (server/app.ts vpsBootstrap, server/vps-store.ts VpsBootTokens, server/jit-pump.ts startWaitingVps & handleDeadVpsNodes).
// Check: npx --yes tla@0.0.24 specs/tla/vps-bootstrap-dead-node.tla.ts -noTE
//
// Bounds:
// - 1 paid run (run1) initially queued for job1 on node1, with 1 single-use boot token minted during startVm.
// - A healthy sibling node2 initially holds siblingJob (queued) and may pick up job1 on GitHub (causing applySwap).
// - GitHub job1 may become in_progress (self runner, healthy sibling runner, or runnerName=null) or completed_success.
// - Competes with guest bootstrap + replay, seal failure, run cancellation, and node1 heartbeat loss.
// What is left out: multi-node scheduling weights, HTTP retry backoff timers, cryptographic primitives.
//
// Mutation checks (setting any flag below to false reproduces a real pre-fix defect with exit 12):
// - CHECK_GITHUB_AND_422_ON_DEAD_NODE = false: dead node double-orders an in_progress job or overwrites completed(passed) with error (CP-B5).
// - REQUEUE_SWAPPED_AND_KEEP_RUNNING_ORDER = false: pickupInProgress followed by unconditional settleDeadVpsNode strands swapped siblingJob in queued with a closed order, settles a running run's order, or double-orders when runnerName is null (CP-B5 recheck).
// - PROTECT_STARTING_BEFORE_RESERVE = false: overlapping sync/dead-node settles a run between reserveVps and startVm (CP-NOTE).
// - CLEANUP_RUNNER_ON_SEAL_FAIL = false: sealForGuest failure leaks a minted GitHub runner (CP-B3).

const CHECK_GITHUB_AND_422_ON_DEAD_NODE = true;
const REQUEUE_SWAPPED_AND_KEEP_RUNNING_ORDER = true;
const PROTECT_STARTING_BEFORE_RESERVE = true;
const CLEANUP_RUNNER_ON_SEAL_FAIL = true;

type RunState = "queued" | "running" | "passed" | "error" | "cancelled";
type OrderState = "none" | "reserved" | "started" | "settled";
type TokenState = "none" | "minted" | "consumed" | "revoked";
type StartPhase = "idle" | "reserved" | "done";
type BootPhase = "idle" | "minted_gh" | "done";
type GhState = "queued" | "in_progress_self" | "in_progress_sibling" | "in_progress_unknown_runner" | "completed_success";
type SiblingJobState = "on_node2" | "swapped_waiting_requeue" | "requeued_fresh" | "stranded_closed_order";

let runState: RunState = "queued";
let orderState: OrderState = "none";
let tokenState: TokenState = "none";
let startingProtected = false;
let startPhase: StartPhase = "idle";
let bootPhase: BootPhase = "idle";

let nodeAlive = true;
let agentRestarted404 = false;
let ghRunnerRegistered = false;
let ghRunnerBusy422 = false;
let ghState: GhState = "queued";
let siblingJob: SiblingJobState = "on_node2";

let sealedDeliveries = 0;
let activeOrdersForJob1 = 0;
let leakedRunnerAfterSealFail = false;
let doubleOrderedBusyJob = false;
let overwroteCompletedJob = false;
let deadNodeSettledDuringStart = false;

// --- Stage: startWaitingVps (prepareVpsStart -> reserveVps -> startVm) ---

export const vpsReserve = () => {
  if (startPhase !== "idle" || runState !== "queued" || orderState !== "none") return;
  if (PROTECT_STARTING_BEFORE_RESERVE) startingProtected = true;
  orderState = "reserved";
  activeOrdersForJob1 = 1;
  startPhase = "reserved";
};

export const vpsStartVm = () => {
  if (startPhase !== "reserved") return;
  if (!PROTECT_STARTING_BEFORE_RESERVE) startingProtected = true;
  if (orderState === "reserved") {
    orderState = "started";
    tokenState = "minted";
  }
  startingProtected = false;
  startPhase = "done";
};

// --- External events: node heartbeat loss, run cancel, GitHub progress ---

export const nodeLoseHeartbeat = () => {
  if (!nodeAlive || orderState === "none" || orderState === "settled") return;
  nodeAlive = false;
};

// Review #3: vps-agent restarts with live heartbeat, losing in-memory job table (GET /v1/jobs/:id -> 404).
export const agentRestartLoseJob = () => {
  if (agentRestarted404 || orderState !== "started") return;
  agentRestarted404 = true;
};

export const cancelRun = () => {
  if (runState !== "queued") return;
  runState = "cancelled";
};

export const ghSelfPickupBusy = () => {
  if (!ghRunnerRegistered || ghState !== "queued") return;
  ghState = "in_progress_self";
  ghRunnerBusy422 = true;
};

// Self runner picked up job1 before gh_runner was cleared or without 422
export const ghSelfPickupNo422 = () => {
  if (orderState !== "started" || ghState !== "queued") return;
  ghState = "in_progress_self";
  ghRunnerBusy422 = false;
};

// Healthy sibling node2's runner picked up job1 (run1's runner on node1 stays idle -> deleteRunner 204)
export const ghSiblingPickup = () => {
  if (orderState !== "started" || ghState !== "queued") return;
  ghState = "in_progress_sibling";
  ghRunnerBusy422 = false;
};

// GitHub reports in_progress before populating runner_name
export const ghInProgressUnknownRunner = () => {
  if (orderState !== "started" || ghState !== "queued") return;
  ghState = "in_progress_unknown_runner";
  ghRunnerBusy422 = false;
};

export const ghCompleteSuccess = () => {
  if (ghState !== "in_progress_self" && ghState !== "in_progress_sibling") return;
  ghState = "completed_success";
  ghRunnerBusy422 = false;
};

// --- Stage: POST /internal/vps/bootstrap ---

export const bootstrapConsumeAndMint = () => {
  if (bootPhase !== "idle" || tokenState !== "minted") return;
  tokenState = "consumed";
  if (runState !== "queued" || orderState !== "started") {
    bootPhase = "done";
    return;
  }
  ghRunnerRegistered = true;
  bootPhase = "minted_gh";
};

export const bootstrapReplayRejected = () => {
  if (tokenState !== "consumed" && tokenState !== "revoked") return;
};

export const bootstrapFinishOk = () => {
  if (bootPhase !== "minted_gh") return;
  if (runState !== "queued" || orderState !== "started") {
    ghRunnerRegistered = false;
    bootPhase = "done";
    return;
  }
  sealedDeliveries += 1;
  bootPhase = "done";
};

export const bootstrapFinishSealFail = () => {
  if (bootPhase !== "minted_gh") return;
  if (CLEANUP_RUNNER_ON_SEAL_FAIL) {
    ghRunnerRegistered = false;
  } else {
    leakedRunnerAfterSealFail = true;
  }
  bootPhase = "done";
};

// --- Stage: reconcileLostVpsOrder (called by both handleDeadVpsNodes and sync() on 404 lost VPS job) ---

export const handleDeadNode = () => {
  if (nodeAlive && !agentRestarted404) return;
  if (orderState !== "reserved" && orderState !== "started") return;
  if (startingProtected) return;

  if (startPhase === "reserved") {
    deadNodeSettledDuringStart = true;
  }

  if (tokenState === "minted") tokenState = "revoked";

  if (!CHECK_GITHUB_AND_422_ON_DEAD_NODE) {
    if (ghRunnerBusy422 && runState === "queued") doubleOrderedBusyJob = true;
    if (ghState === "completed_success") overwroteCompletedJob = true;
    ghRunnerRegistered = false;
    if (runState === "queued") {
      activeOrdersForJob1 = ghRunnerBusy422 ? 2 : 1;
      runState = "error";
    } else if (runState === "running") {
      runState = "error";
      activeOrdersForJob1 = 0;
    }
    orderState = "settled";
    return;
  }

  if (ghRunnerRegistered && ghRunnerBusy422) {
    if (ghState === "in_progress_self" && runState === "queued") {
      runState = "running";
    }
    return;
  }

  const runnerDeleted = ghRunnerRegistered;
  ghRunnerRegistered = false;

  if (ghState === "completed_success") {
    runState = "passed";
    orderState = "settled";
    activeOrdersForJob1 = 0;
    return;
  }

  if (ghState === "in_progress_unknown_runner") {
    if (REQUEUE_SWAPPED_AND_KEEP_RUNNING_ORDER) {
      // Defer until GitHub populates runnerName; never double-order.
      return;
    }
    // Pre-fix bug: fell through to orderAgain() -> double-order!
    doubleOrderedBusyJob = true;
    activeOrdersForJob1 = 2;
    runState = "error";
    orderState = "settled";
    return;
  }

  if (ghState === "in_progress_self") {
    if (runState === "queued") {
      runState = "running";
      if (!REQUEUE_SWAPPED_AND_KEEP_RUNNING_ORDER) {
        // Pre-fix bug: unconditionally settled dead order on the now-running run.
        orderState = "settled";
        activeOrdersForJob1 = 0;
      }
      return;
    }
    if (runState === "running") {
      if (REQUEUE_SWAPPED_AND_KEEP_RUNNING_ORDER && !runnerDeleted) return;
      runState = "error";
      orderState = "settled";
      activeOrdersForJob1 = 0;
      return;
    }
    orderState = "settled";
    activeOrdersForJob1 = 0;
    return;
  }

  if (ghState === "in_progress_sibling") {
    if (runState === "queued") {
      // pickupInProgress applies swap: node2 now runs job1, run1 receives siblingJob (still queued).
      if (REQUEUE_SWAPPED_AND_KEEP_RUNNING_ORDER) {
        // Re-check post-swap run1 -> orderAgain moves siblingJob to a fresh queued run and closes run1.
        siblingJob = "requeued_fresh";
        runState = "error";
        orderState = "settled";
        activeOrdersForJob1 = 1; // owned by healthy node2
        return;
      }
      // Pre-fix bug: unconditionally called settleDeadVpsNode(run1) leaving siblingJob stranded in queued with a closed order!
      siblingJob = "stranded_closed_order";
      orderState = "settled";
      activeOrdersForJob1 = 1;
      return;
    }
    if (runState === "running") runState = "error";
    orderState = "settled";
    activeOrdersForJob1 = 0;
    return;
  }

  // ghState === "queued"
  if (runState === "queued") {
    // orderAgain closes old run1 as error and creates a fresh queued run for job1
    runState = "error";
    orderState = "settled";
    activeOrdersForJob1 = 1;
    return;
  }
  if (runState === "running") runState = "error";
  orderState = "settled";
  activeOrdersForJob1 = 0;
};

// --- Safety Invariants ---

export const InvSingleBootDelivery = () => sealedDeliveries <= 1;
export const InvNoLeakedRunnerOnSealFail = () => !leakedRunnerAfterSealFail;
export const InvNoDoubleOrderOnBusyRunner = () => !doubleOrderedBusyJob && activeOrdersForJob1 <= 1;
export const InvNoOverwriteCompletedJob = () => !overwroteCompletedJob;
export const InvNoDeadNodeSettleDuringStart = () => !deadNodeSettledDuringStart;
export const InvNoSettledDeadOrderOnOpenRun = () =>
  orderState !== "settled" || (runState !== "running" && runState !== "queued");
export const InvNoStrandedSwappedSibling = () => siblingJob !== "stranded_closed_order";
