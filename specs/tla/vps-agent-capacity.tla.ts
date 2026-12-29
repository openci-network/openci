// VpsAgent VM lifecycle & 8 GiB OOM hardcap under concurrent start/stop/shutdown
// (vps/agent/agent.ts startJob, stopJobById, stopAll, relayBootstrap, onVmExited).
// Check: npx --yes tla@0.0.24 specs/tla/vps-agent-capacity.tla.ts -noTE
//
// Bounds:
// - One 8 GiB host with 2 GiB reserved => 6 GiB usable RAM; each openci-2vcpu VM requires 4 GiB => max 1 concurrent VM.
// - Two jobs (j1, j2) competing for startJob (split across async createOverlay and async spawn),
//   interleaved with stopJobById, stopAll (SIGTERM), relayBootstrap, and onVmExited (exitCode 0 or 1).
// What is left out: vsock transport bytes, TAP kernel netlink calls, wall-clock seconds calculation.
//
// Mutation checks (setting any flag below to false reproduces a real pre-fix VPS-B5 / Review #2 defect with exit 12):
// - RECHECK_STATUS_AFTER_AWAIT = false: stop(j1) during createOverlay frees capacity so j2 starts, then j1 spawns anyway -> 2 live VMs (8 GiB > 6 GiB usable, OOM!).
// - STOP_ALL_INCLUDES_STARTING = false: stopAll() only kills procs and misses a job awaiting createOverlay, leaving a live/starting job after shutdown.
// - WAIT_FOR_RUNNER_STARTED = false: relayBootstrap marks job "running" before guest actually spawns actions/runner, so a failed guest boot powers off with exit 0 and becomes "done" (Review #2).

const RECHECK_STATUS_AFTER_AWAIT = true;
const STOP_ALL_INCLUDES_STARTING = true;
const WAIT_FOR_RUNNER_STARTED = true;

const USABLE_MEM_GIB = 6;
const VM_MEM_GIB = 4;

type JobStatus = "none" | "starting" | "running" | "done" | "stopped" | "failed";
type LaunchPhase = "idle" | "creating_overlay" | "spawning" | "done";

let shuttingDown = false;

let j1Status: JobStatus = "none";
let j1Phase: LaunchPhase = "idle";
let j1ProcAlive = false;
let j1Relayed = false;
let j1RunnerLaunched = false;

let j2Status: JobStatus = "none";
let j2Phase: LaunchPhase = "idle";
let j2ProcAlive = false;
let j2Relayed = false;
let j2RunnerLaunched = false;

function reservedMem(): number {
  let mem = 0;
  if (j1Status === "starting" || j1Status === "running") mem += VM_MEM_GIB;
  if (j2Status === "starting" || j2Status === "running") mem += VM_MEM_GIB;
  return mem;
}

function liveVmMem(): number {
  let mem = 0;
  if (j1ProcAlive) mem += VM_MEM_GIB;
  if (j2ProcAlive) mem += VM_MEM_GIB;
  return mem;
}

// --- Job 1 lifecycle ---

export const j1StartBegin = () => {
  if (shuttingDown || j1Status !== "none") return;
  if (reservedMem() + VM_MEM_GIB > USABLE_MEM_GIB) return;
  j1Status = "starting";
  j1Phase = "creating_overlay";
};

export const j1OverlayDone = () => {
  if (j1Phase !== "creating_overlay") return;
  if (RECHECK_STATUS_AFTER_AWAIT && (shuttingDown || j1Status !== "starting")) {
    j1Phase = "done";
    return;
  }
  j1Phase = "spawning";
};

export const j1SpawnDone = () => {
  if (j1Phase !== "spawning") return;
  // Driver spawned QEMU process
  if (RECHECK_STATUS_AFTER_AWAIT && (shuttingDown || j1Status !== "starting")) {
    // Agent immediately kills the process and aborts
    j1ProcAlive = false;
    j1Phase = "done";
    return;
  }
  j1ProcAlive = true;
  j1Phase = "done";
};

export const j1RelayBootstrap = () => {
  if (!j1ProcAlive || j1Status !== "starting" || j1Relayed) return;
  j1Relayed = true;
  if (!WAIT_FOR_RUNNER_STARTED) {
    // Pre-fix bug (Review #2): transitioned to running immediately on control-plane 200 before guest spawned run.sh
    j1Status = "running";
  }
};

export const j1RunnerStarted = () => {
  if (!j1ProcAlive || !j1Relayed || j1RunnerLaunched) return;
  if (j1Status !== "starting" && j1Status !== "running") return;
  j1RunnerLaunched = true;
  j1Status = "running";
};

export const j1ExitZero = () => {
  if (!j1ProcAlive) return;
  j1ProcAlive = false;
  if (j1Status === "starting" || j1Status === "running") {
    j1Status = j1Status === "running" ? "done" : "failed";
  }
};

export const j1ExitNonZero = () => {
  if (!j1ProcAlive) return;
  j1ProcAlive = false;
  if (j1Status === "starting" || j1Status === "running") {
    j1Status = "failed";
  }
};

export const j1Stop = () => {
  if (j1Status !== "starting" && j1Status !== "running") return;
  j1Status = "stopped";
  j1ProcAlive = false;
};

// --- Job 2 lifecycle ---

export const j2StartBegin = () => {
  if (shuttingDown || j2Status !== "none") return;
  if (reservedMem() + VM_MEM_GIB > USABLE_MEM_GIB) return;
  j2Status = "starting";
  j2Phase = "creating_overlay";
};

export const j2OverlayDone = () => {
  if (j2Phase !== "creating_overlay") return;
  if (RECHECK_STATUS_AFTER_AWAIT && (shuttingDown || j2Status !== "starting")) {
    j2Phase = "done";
    return;
  }
  j2Phase = "spawning";
};

export const j2SpawnDone = () => {
  if (j2Phase !== "spawning") return;
  if (RECHECK_STATUS_AFTER_AWAIT && (shuttingDown || j2Status !== "starting")) {
    j2ProcAlive = false;
    j2Phase = "done";
    return;
  }
  j2ProcAlive = true;
  j2Phase = "done";
};

export const j2RelayBootstrap = () => {
  if (!j2ProcAlive || j2Status !== "starting" || j2Relayed) return;
  j2Relayed = true;
  if (!WAIT_FOR_RUNNER_STARTED) j2Status = "running";
};

export const j2RunnerStarted = () => {
  if (!j2ProcAlive || !j2Relayed || j2RunnerLaunched) return;
  if (j2Status !== "starting" && j2Status !== "running") return;
  j2RunnerLaunched = true;
  j2Status = "running";
};

export const j2ExitZero = () => {
  if (!j2ProcAlive) return;
  j2ProcAlive = false;
  if (j2Status === "starting" || j2Status === "running") {
    j2Status = j2Status === "running" ? "done" : "failed";
  }
};

export const j2Stop = () => {
  if (j2Status !== "starting" && j2Status !== "running") return;
  j2Status = "stopped";
  j2ProcAlive = false;
};

// --- Agent graceful shutdown (SIGTERM -> stopAll) ---

export const agentStopAll = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  if (STOP_ALL_INCLUDES_STARTING) {
    if (j1Status === "starting" || j1Status === "running") j1Status = "stopped";
    if (j2Status === "starting" || j2Status === "running") j2Status = "stopped";
  } else {
    // Pre-fix bug: only stopped jobs already present in this.procs
    if (j1ProcAlive) j1Status = "stopped";
    if (j2ProcAlive) j2Status = "stopped";
  }
  j1ProcAlive = false;
  j2ProcAlive = false;
};

// --- Safety Invariants ---

export const InvCapacityHardcap = () => liveVmMem() <= USABLE_MEM_GIB;
export const InvNoZombieVmOnStoppedJob = () =>
  (j1Status !== "stopped" || !j1ProcAlive) && (j2Status !== "stopped" || !j2ProcAlive);
export const InvNoLiveVmAfterShutdown = () =>
  !shuttingDown || (!j1ProcAlive && !j2ProcAlive);
export const InvNoActiveJobAfterShutdown = () =>
  !shuttingDown || (j1Status !== "starting" && j1Status !== "running" && j2Status !== "starting" && j2Status !== "running");
export const InvDoneRequiresRunnerStarted = () =>
  (j1Status !== "done" || j1RunnerLaunched) && (j2Status !== "done" || j2RunnerLaunched);
