import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchDir } from "../../test-support/scratch.ts";
import { parseBatchArgs, runBatchJob } from "../src/batch-job.ts";
import { loadBatchConfig, type Limits } from "../src/config.ts";
import { machineMemory, readMachineMemory } from "../src/procfs.ts";
import { runInSandbox, type SandboxResult } from "../src/sandbox.ts";
import { BATCH_REPO, sourceArchive } from "./helpers/batch-world.ts";
import { SHA } from "./helpers/harness.ts";

const MB = 1024 * 1024;
const limits: Limits = {
  maxArchiveBytes: MB, maxUnpackedBytes: MB, maxFileBytes: MB, maxEntries: 10, maxTimeoutSec: 60,
  memoryBytes: 300 * MB, maxProcs: 100, maxLogBytes: 16384, tmpBytes: 64 * MB, cpus: 2,
};

/** A stand-in for bwrap runs the job, so no namespaces are needed, and the machine's memory is given, so other programs do not matter. */
describe("the memory limit of a job (#565)", () => {
  let dir: string;
  beforeAll(() => { dir = scratchDir("openci-memory-"); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (job: string, availableMb?: { before: number; during: () => number }, oomKills = () => 0): Promise<SandboxResult> =>
    runBwrap(`#!/bin/bash\nprintf '{"child-pid": %d}\\n' "$$" >&3\nread -r -n 1\ncode=0\n${job}\nprintf '{"exit-code": %d}\\n' "$code" >&3\n`, availableMb, oomKills);
  const runBwrap = async (script: string, availableMb?: { before: number; during: () => number }, oomKills = () => 0): Promise<SandboxResult> => {
    const bwrapPath = join(dir, "bwrap");
    writeFileSync(bwrapPath, script, { mode: 0o755 });
    let reads = 0;
    return runInSandbox(
      { bwrapPath, prlimitPath: "/bin/true", workDir: dir, limits },
      {
        srcDir: dir, statusFile: join(dir, "status"), timeoutSec: 60, argv: ["true"], rootfs: { rootDir: dir, env: {}, readOnlyMounts: [] },
        ...(availableMb ? { machine: { availableBytes: () => (reads++ === 0 ? availableMb.before : availableMb.during()) * MB, oomKills } } : {}),
      } as unknown as Parameters<typeof runInSandbox>[1],
    );
  };
  const outcome = async (...args: Parameters<typeof run>): Promise<string> => (await run(...args)).outcome;
  const plenty = { before: 1000, during: () => 1000 };
  const takes400Mb = "python3 -c 'import time; x = bytearray(b\"x\" * (400 << 20)); time.sleep(2)'";

  test("on its own machine a job may take as much as its limit, and is stopped above it", async () => {
    expect(await outcome("sleep 1", { before: 1000, during: () => 700 })).toBe("exited");
    expect(await outcome("exec sleep 30", { before: 1000, during: () => 699 })).toBe("memory");
  }, 60_000);

  test("a machine with less memory than the limit stops the job before its memory is gone", async () => {
    expect(await outcome("sleep 1", { before: 350, during: () => 128 })).toBe("exited");
    expect(await outcome("exec sleep 30", { before: 350, during: () => 127 })).toBe("memory");
    expect(await outcome("exec sleep 30", { before: 350, during: () => 0 })).toBe("memory");
  }, 60_000);

  test("the sizes of the processes count only where the machine is shared", async () => {
    expect(await outcome(takes400Mb, { before: 1000, during: () => 1000 })).toBe("exited");
    expect(await outcome(takes400Mb)).toBe("memory");
  }, 60_000);

  test("a finished job whose output is still open keeps its result", async () => {
    const finished = join(dir, "finished");
    const job = `{ sleep 0.5; touch "${finished}"; sleep 1; } & disown`;
    expect(await outcome(job, { before: 1000, during: () => (existsSync(finished) ? 0 : 1000) })).toBe("exited");
  }, 60_000);

  test("the kernel chooses the job and what it starts first, and only on the job's own machine", async () => {
    const own = readFileSync("/proc/self/oom_score_adj", "utf8").trim();
    expect((await run("bash -c 'cat /proc/self/oom_score_adj'", plenty)).log.trim()).toBe("1000");
    expect((await run("bash -c 'cat /proc/self/oom_score_adj'")).log.trim()).toBe(own);
    expect(readFileSync("/proc/self/oom_score_adj", "utf8").trim()).toBe(own);
  }, 60_000);

  // Root may write to any process, so only another user sees the refusal.
  test.skipIf(process.getuid?.() === 0)("a job whose score cannot be raised still runs and its log says so once", async () => {
    const refusesWrites = "import ctypes, os; ctypes.CDLL(None).prctl(4, 0, 0, 0, 0); os.write(3, b'{\"child-pid\": %d}\\n' % os.getpid()); os.read(0, 1); os.write(3, b'{\"exit-code\": 0}\\n')";
    writeFileSync(join(dir, "refuses.py"), refusesWrites);
    const result = await runBwrap(`#!/bin/bash\nexec python3 "${join(dir, "refuses.py")}"\n`, plenty);
    expect(result.outcome).toBe("exited");
    expect(result.log.split("could not make the kernel choose the job first when memory runs out: EACCES").length).toBe(2);
  }, 60_000);

  test("a job the kernel stopped for lack of memory ends as out of memory, one that passed all the same passes", async () => {
    let kills = 7;
    const killedOnce = () => kills++;
    expect(await outcome("code=137", plenty, killedOnce)).toBe("memory");
    expect(await outcome("kill -9 $$", plenty, killedOnce)).toBe("memory");
    expect(await outcome("", plenty, killedOnce)).toBe("exited");
    expect(await outcome("code=137", plenty, () => 7)).toBe("exited");
  }, 60_000);

  test("a kill after a failed job ended does not change its result", async () => {
    const drained = join(dir, "drained");
    const job = `{ sleep 1; touch "${drained}"; } & disown; code=1`;
    expect(await outcome(job, plenty, () => (existsSync(drained) ? 1 : 0))).toBe("exited");
    expect(existsSync(drained)).toBe(true);
  }, 60_000);

  test("the number of kills that cannot be read at the end is noted and the job keeps its result", async () => {
    let reads = 0;
    const result = await run("code=1", plenty, () => { if (reads++ > 0) throw new Error("unreadable"); return 0; });
    expect({ outcome: result.outcome, exitCode: result.exitCode }).toEqual({ outcome: "exited", exitCode: 1 });
    expect(result.log).toContain("could not check the job's memory and disk: unreadable");
  }, 60_000);

  test("the machine's memory is what the kernel says is available and the free swap", () => {
    writeFileSync(join(dir, "meminfo"), "MemTotal: 9000 kB\nMemFree: 100 kB\nMemAvailable:    2000 kB\nSwapTotal: 5000 kB\nSwapFree:   300 kB\n");
    writeFileSync(join(dir, "vmstat"), "oom_kill_other 1\noom_kill 42\n");
    expect(readMachineMemory(dir).availableBytes()).toBe(2300 * 1024);
    expect(readMachineMemory(dir).oomKills()).toBe(42);
    writeFileSync(join(dir, "meminfo"), "MemAvailable: 2000 kB\n");
    writeFileSync(join(dir, "vmstat"), "nr_free_pages 1\n");
    expect(() => readMachineMemory(dir).availableBytes()).toThrow("SwapFree");
    expect(() => readMachineMemory(dir).oomKills()).toThrow("oom_kill");
    expect(machineMemory.availableBytes()).toBeGreaterThan(0);
    expect(machineMemory.oomKills()).toBeGreaterThanOrEqual(0);
  });

  test("a failed reading is noted once and the next readings still stop the job", async () => {
    let failures = 0;
    const during = () => {
      if (failures++ < 6) throw new Error("unreadable");
      return 0;
    };
    // The log keeps the start and the end of a long output, and the reading fails between them.
    const result = await run("head -c 10000 /dev/zero | tr '\\0' x; sleep 0.8; head -c 40000 /dev/zero | tr '\\0' x; exec sleep 30", { before: 1000, during });
    expect(result.outcome).toBe("memory");
    expect(result.log.split("could not check the job's memory and disk: unreadable").length).toBe(2);
  }, 60_000);

  test("every sandbox of a batch job is measured by the machine", async () => {
    const scores = join(dir, "scores"), goRoot = join(dir, "go"), rootfs = join(dir, "rootfs"), bwrap = join(dir, "bwrap");
    for (const at of [join(goRoot, "bin"), join(rootfs, "bin"), join(rootfs, "tmp")]) mkdirSync(at, { recursive: true });
    for (const program of [join(goRoot, "bin/go"), join(rootfs, "bin/bash")]) writeFileSync(program, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(bwrap, `#!/bin/bash\nprintf '{"child-pid": %d}\\n' "$$" >&3\nread -r -n 1\ncode=0\ncase " $* " in *" list "*) kind=probe ;; *entry.sh*) kind=command ;; *) kind=test code=1; echo 'missing go.sum entry' ;; esac\necho "$kind $(cat /proc/self/oom_score_adj)" >>'${scores}'\nprintf '{"exit-code": %d}\\n' "$code" >&3\n`, { mode: 0o755 });
    const goProject = { "go.mod": "module example.com/demo\n\ngo 1.21\n", "a_test.go": "package demo\n" };
    for (const files of [goProject, { ".openci.yml": 'command: "true"\n' }]) {
      const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(sourceArchive(files)) });
      try {
        const cfg = loadBatchConfig({ OPENCI_WORK_DIR: join(dir, "work"), OPENCI_ARCHIVE_BASE: `http://127.0.0.1:${server.port}`, OPENCI_BWRAP: bwrap, OPENCI_PRLIMIT: "/bin/true", OPENCI_GOROOT: goRoot, OPENCI_ROOTFS: rootfs });
        await runBatchJob(cfg, parseBatchArgs([BATCH_REPO, SHA, "60"], 600));
      } finally {
        await server.stop(true);
      }
    }
    expect([...new Set(readFileSync(scores, "utf8").trim().split("\n"))].sort()).toEqual(["command 1000", "probe 1000", "test 1000"]);
  }, 60_000);
});
