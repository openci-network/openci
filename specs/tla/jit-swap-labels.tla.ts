// JitPump.start() awaits isAdmin, jitConfig, and startRunnerJob while a concurrent workflow_job(in_progress) webhook
// can swap Run A and Run B's jobs even AFTER BOTH runners have already been minted and started (server/jit.ts
// tierJitLabels, applySwap; server/jit-pump.ts reserve, start).
// Check: npx --yes tla@0.0.24 specs/tla/jit-swap-labels.tla.ts -noTE
// Run A starts with ["openci-ubuntu-24.04"] ("alias") and Run B starts with ["openci-2vcpu"] ("canonical").
// Run A's runner may pick up Run B's "canonical" job before isAdmin, during jitConfig, OR AFTER Run B's machine has
// already started. When USE_TIER_COMPLETE_LABELS = false (minting narrow per-job labels), a post-start swap leaves
// Run B's already-started "canonical" runner unable to pick up Run A's "alias" job (stalling for 5 minutes).
// When USE_TIER_COMPLETE_LABELS = true, every runner of a tier carries all openci-* aliases for that tier ("all"),
// without attaching generic ubuntu-* labels (so non-OpenCI [self-hosted, ubuntu-24.04] jobs can never be hijacked).

const USE_TIER_COMPLETE_LABELS = true;

type JobNeeds = "canonical" | "alias";
type RunnerHas = "canonical" | "alias" | "all";
type Phase = "idle" | "checkingAdmin" | "minting" | "started" | "aborted";

let runANeeds: JobNeeds = "alias";
let runBNeeds: JobNeeds = "canonical";
let swapped = false;

let phase: Phase = "idle";
let mintedHas: RunnerHas = "canonical";
let startedCannotMatch = false;

const satisfies = (has: RunnerHas, needs: JobNeeds) => has === "all" || has === needs;

// start(runB) begins and awaits github.isAdmin().
export const beginStartB = () => {
  if (phase !== "idle") return;
  phase = "checkingAdmin";
};

// Concurrent in_progress webhook: runA's runner picks up runB's "canonical" job -> applySwap swaps jobs.
// Allowed in EVERY phase, including AFTER runB's runner has already started!
export const webhookSwap = () => {
  if (swapped) return;
  const prevA = runANeeds;
  runANeeds = runBNeeds;
  runBNeeds = prevA;
  swapped = true;
  if (phase === "started" && !satisfies(mintedHas, runBNeeds)) {
    startedCannotMatch = true;
  }
};

// isAdmin finishes -> ledger.reserve() locks and returns current row -> awaits jitConfig.
export const reserveAndMint = () => {
  if (phase !== "checkingAdmin") return;
  mintedHas = USE_TIER_COMPLETE_LABELS ? "all" : runBNeeds;
  phase = "minting";
};

// jitConfig finishes -> afterMint checks current row before starting machine.
export const finishMint = () => {
  if (phase !== "minting") return;
  if (!satisfies(mintedHas, runBNeeds)) {
    // Pre-start mismatch detected (if narrow labels were used); abort and retry next tick.
    phase = "aborted";
    return;
  }
  phase = "started";
};

export const startedRunnerCanMatchSwappedJob = () => !startedCannotMatch;
