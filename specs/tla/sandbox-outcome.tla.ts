// Models how runInSandbox (runner/src/sandbox.ts) picks its outcome (#457, #458, #565).
// Check: npx --yes tla@0.0.24 specs/tla/sandbox-outcome.tla.ts -noTE -continue
// State names mirror the implementation variables: stopReason, abortRequested, stdinFailed, phase, killedByKernel, outcome.
type StopReason = "none" | "timeout" | "memory" | "output" | "aborted" | "setup-failed";
// "draining": the sandbox has ended and the rest of its output is still read.
type Phase = "running" | "draining" | "done";
type Outcome = "none" | "exited" | "timeout" | "memory" | "output" | "aborted" | "setup-failed";

let phase: Phase = "running";
let stopReason: StopReason = "none";
let abortRequested = false;
let stdinFailed = false;
let setupError = false;
let jobFailed = false;
let kernelKilled = false; // the kernel's counter rose since the sandbox started
let killedWhileRunning = false; // for the properties only
let killedByKernel = false; // what runInSandbox read when the sandbox ended
let outcome: Outcome = "none";

// stop(reason): the first reason wins.
// onAbort always sets abortRequested, then stop("aborted").
export const timeoutStop = () => {
  if (phase === "done" || stopReason !== "none") return;
  stopReason = "timeout";
};
// The watchdog leaves a sandbox alone that has ended.
export const memoryStop = () => {
  if (phase !== "running" || stopReason !== "none") return;
  stopReason = "memory";
};
export const outputStop = () => {
  if (phase === "done" || stopReason !== "none") return;
  stopReason = "output";
};
export const abortSignal = () => {
  if (phase === "done") return;
  abortRequested = true;
  if (stopReason === "none") stopReason = "aborted";
};
// The start-signal catch: setupError only when nothing stopped the sandbox yet, then stop("setup-failed").
export const stdinWriteFails = () => {
  if (phase !== "running") return;
  stdinFailed = true;
  if (stopReason === "none") {
    setupError = true;
    stopReason = "setup-failed";
  }
};
// The kernel kills something on this machine because memory ran out, at any time.
export const kernelKills = () => {
  if (phase === "done") return;
  kernelKilled = true;
  if (phase === "running") killedWhileRunning = true;
};
export const sandboxEnds = (failed: boolean) => {
  if (phase !== "running") return;
  phase = "draining";
  jobFailed = failed;
  killedByKernel = kernelKilled;
};
// Finish order: abort that caused the stop, setupError, stopReason, a kernel kill of a failed job, exited.
export const finish = () => {
  if (phase !== "draining") return;
  phase = "done";
  if (abortRequested && stopReason === "aborted") outcome = "aborted";
  else if (setupError) outcome = "setup-failed";
  else if (stopReason !== "none") outcome = stopReason;
  else if (killedByKernel && jobFailed) outcome = "memory";
  else outcome = "exited";
};

// An abort that arrives after another stop must not replace it.
export const abortDoesNotOverrideEarlierStop = () => outcome !== "aborted" || stopReason === "aborted";
// A failed stdin write is not a worker abort.
export const abortedMeansAbortSignal = () => outcome !== "aborted" || abortRequested;
// The first stop decides the outcome, whatever fails or fires after it.
export const firstStopDecides = () => phase !== "done" || (stopReason === "none" ? outcome === "exited" || outcome === "memory" : outcome === stopReason);
// Without a stop only a failed job that lost a process to the kernel while it ran is out of memory; any other finished job keeps its result.
export const finishedJobKeepsItsResult = () =>
  phase !== "done" || stopReason !== "none" || (outcome === "memory") === (jobFailed && killedWhileRunning);
