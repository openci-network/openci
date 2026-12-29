import type { RunnerJob } from "./sponsor";

export type BackendKind = "sponsor" | "vps";

export type VpsNodeHealth = {
  ok: boolean;
  totalVcpu: number;
  totalMemGib: number;
  reservedMemGib: number;
  swapOff: boolean;
  activeJobs: number;
};

/**
 * Parameters sent from the control plane to a VPS agent to boot a disposable VM.
 * Plaintext `jitconfig` is intentionally excluded: the guest VM fetches an X25519-sealed
 * `jitconfig` after boot by exchanging the single-use `bootToken`.
 */
export type VpsStartInput = {
  ref: string;
  bootToken: string;
  maxSeconds: number;
  minVcpu: number;
  minMemoryGiB: number;
};

export type VpsNodeTarget = {
  id: string;
  url: string;
};

export interface VpsAgentClient {
  health(node: VpsNodeTarget): Promise<VpsNodeHealth>;
  startJob(node: VpsNodeTarget, input: VpsStartInput): Promise<RunnerJob>;
  job(node: VpsNodeTarget, jobId: string): Promise<RunnerJob | null>;
  jobs(node: VpsNodeTarget): Promise<RunnerJob[]>;
  stopJob(node: VpsNodeTarget, jobId: string): Promise<void>;
}
