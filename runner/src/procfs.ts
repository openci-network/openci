import { readdirSync, readFileSync, writeFileSync } from "node:fs";

function listProcesses(): Map<number, number[]> {
  const children = new Map<number, number[]>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "latin1");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const siblings = children.get(ppid);
      if (siblings) siblings.push(Number(entry));
      else children.set(ppid, [Number(entry)]);
    } catch {
      continue;
    }
  }
  return children;
}

export function descendants(root: number): number[] {
  const children = listProcesses();
  const found: number[] = [];
  const queue = [root];
  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    for (const child of children.get(pid) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

function kernelNumber(file: string, name: RegExp): number {
  const match = name.exec(readFileSync(file, "utf8"));
  if (!match) throw new Error(`${file} has no ${name.source}`);
  return Number(match[1]);
}

/** The memory of a machine that runs one job at a time. */
export interface MachineMemory {
  /** What a program can still get: the kernel's own estimate, with the file cache it can drop counted as free, and the free swap. */
  availableBytes(): number;
  /** Processes the kernel has killed since it started because memory ran out. */
  oomKills(): number;
}

export const readMachineMemory = (proc: string): MachineMemory => ({
  availableBytes: () => (kernelNumber(`${proc}/meminfo`, /^MemAvailable:\s+(\d+) kB/m) + kernelNumber(`${proc}/meminfo`, /^SwapFree:\s+(\d+) kB/m)) * 1024,
  oomKills: () => kernelNumber(`${proc}/vmstat`, /^oom_kill (\d+)/m),
});

export const machineMemory = readMachineMemory("/proc");

/** Makes the kernel choose this process first when memory runs out. What it starts later inherits this. */
export function killFirstWhenOutOfMemory(pid: number): void {
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, "1000");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // The process is already gone.
    if (code !== "ENOENT" && code !== "ESRCH") throw e;
  }
}

export function residentBytes(pid: number): number {
  try {
    const match = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return match ? Number(match[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}

export function sigkill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
}
