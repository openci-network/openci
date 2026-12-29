// Per-repository single-machine limit for JIT runner jobs (server/jit-pump.ts JitLedger.startable, reserve, settle, release).
// Check: npx --yes tla@0.0.24 specs/tla/jit-per-repo-limit.tla.ts -noTE
// Repo 1 queues two jobs (r1a, r1b) and Repo 2 queues one job (r2a). Two concurrent pumps may race to reserve
// orders while Repo 1's active machine starts, runs, settles, or releases.
// Setting ONE_MACHINE_PER_REPO = false reproduces pre-change behavior where Repo 1 starts 2 machines concurrently.
// Setting ONE_MACHINE_PER_REPO = true enforces at most 1 open machine order per repo_id while allowing Repo 2 to
// start its own machine concurrently once Repo 1's machine has booted.

const ONE_MACHINE_PER_REPO = true;

type JobState = "queued" | "starting" | "running" | "done";

let r1a: JobState = "queued";
let r1b: JobState = "queued";
let r2a: JobState = "queued";

const isOpen = (s: JobState) => s === "starting" || s === "running";
const anyStarting = () => r1a === "starting" || r1b === "starting" || r2a === "starting";
const repo1OpenCount = () => (isOpen(r1a) ? 1 : 0) + (isOpen(r1b) ? 1 : 0);

// JitLedger.reserve() inside BEGIN IMMEDIATE: checks machineStarting and (when enabled) REPO_IDLE.
export const reserveR1a = () => {
  if (r1a !== "queued" || anyStarting()) return;
  if (ONE_MACHINE_PER_REPO && repo1OpenCount() > 0) return;
  r1a = "starting";
};

export const reserveR1b = () => {
  if (r1b !== "queued" || anyStarting()) return;
  if (ONE_MACHINE_PER_REPO && repo1OpenCount() > 0) return;
  r1b = "starting";
};

export const reserveR2a = () => {
  if (r2a !== "queued" || anyStarting()) return;
  r2a = "starting";
};

// Machine finishes booting (started_at != null): unblocks machineStarting for OTHER repos, while Repo 1 stays busy.
export const bootedR1a = () => { if (r1a === "starting") r1a = "running"; };
export const bootedR1b = () => { if (r1b === "starting") r1b = "running"; };
export const bootedR2a = () => { if (r2a === "starting") r2a = "running"; };

// Reservation released before start (e.g. jitConfig or startRunnerJob refusal) returns job to queued.
export const releaseR1a = () => { if (r1a === "starting") r1a = "queued"; };
export const releaseR1b = () => { if (r1b === "starting") r1b = "queued"; };
export const releaseR2a = () => { if (r2a === "starting") r2a = "queued"; };

// Machine finishes and settles (finished_at != null): frees the repo slot so queued sibling can start next.
export const settleR1a = () => { if (isOpen(r1a)) r1a = "done"; };
export const settleR1b = () => { if (isOpen(r1b)) r1b = "done"; };
export const settleR2a = () => { if (isOpen(r2a)) r2a = "done"; };

export const atMostOneActiveMachinePerRepo = () => repo1OpenCount() <= 1;
export const atMostOneMachineStarting = () =>
  ((r1a === "starting" ? 1 : 0) + (r1b === "starting" ? 1 : 0) + (r2a === "starting" ? 1 : 0)) <= 1;
