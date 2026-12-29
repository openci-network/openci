import { expect, test } from "bun:test";
import { planCommit } from "../src/commit-plan.ts";

const options = { sha: "a".repeat(40), repository: "acme/app", maxJobs: 50, event: { action: "opened", headRef: "topic", baseRef: "main", changedFiles: ["src/a.ts"] } };
const workflow = (name: string, text: string) => ({ path: `.github/workflows/${name}`, text });
const job = (run: string, more = "") => `runs-on: ubuntu-latest\n    ${more}steps: [{ run: ${run} }]`;
const CI = workflow("ci.yml", `on: pull_request\njobs:\n  test:\n    strategy: { matrix: { node: [20, 22] } }\n    ${job("npm test")}\n  lint:\n    ${job("npm run lint", "needs: test\n    ")}\n`);

test("every job and matrix combination of the commit is listed with what it waits for", () => {
  const plan = planCommit([CI, workflow("push.yml", `on: push\njobs:\n  build:\n    ${job("make")}\n`)], options);
  if (plan.kind !== "jobs") throw new Error("no jobs");
  expect(plan.jobs.map(({ jobId, matrix, needs, event }) => [jobId, matrix, needs, event])).toEqual([
    ["test", { node: 20 }, [], "pull_request"], ["test", { node: 22 }, [], "pull_request"], ["lint", {}, ["test"], "pull_request"], ["build", {}, [], "push"],
  ]);
});

test("a job OpenCI cannot run is named with its reason, and one that GitHub skips is not mentioned", () => {
  const plan = planCommit([CI, workflow("more.yml", `on: pull_request\njobs:\n  mac:\n    runs-on: macos-latest\n    steps: [{ run: npm test }]\n  closed:\n    ${job("npm test", "if: github.event.action == 'closed'\n    ")}\n`)], options);
  if (plan.kind !== "jobs") throw new Error("no jobs");
  expect(plan.notRun).toEqual({ named: [{ name: "mac", reason: expect.any(String) }], total: 1, tests: 1 });
  expect(plan.jobs.map((entry) => entry.jobId)).not.toContain("closed");
});

test("a test command whose arguments come from the environment counts, as in a sharded cargo nextest job", () => {
  const shards = workflow("ci.yml", `on: pull_request\njobs:\n  lint:\n    ${job("cargo clippy")}\n  test:\n    strategy: { matrix: { shard: [1, 2] } }\n    ${job("cargo nextest run --locked --no-fail-fast $CRATES")}\n`);
  const plan = planCommit([shards], options);
  expect(plan.kind === "jobs" && plan.jobs.map((entry) => entry.name)).toEqual(["lint", "test (1)", "test (2)"]);
});

test.each([
  ["no workflow", []],
  ["one job only", [workflow("ci.yml", `on: pull_request\njobs:\n  test:\n    ${job("npm test")}\n`)]],
  ["no job that certainly tests", [workflow("ci.yml", `on: pull_request\njobs:\n  a:\n    ${job("npm run lint")}\n  b:\n    ${job("make")}\n`)]],
])("the runner keeps the commit with %s", (_, sources) => expect(planCommit(sources, options)).toEqual({ kind: "single", reason: expect.any(String) }));

test("a matrix combination that is written twice is one job", () => {
  const twice = workflow("ci.yml", `on: pull_request\njobs:\n  test:\n    strategy: { matrix: { node: [20, 20], include: [{ os: a }, { os: a }] } }\n    ${job("npm test")}\n  lint:\n    ${job("npm run lint")}\n`);
  const plan = planCommit([twice], options);
  if (plan.kind !== "jobs") throw new Error("no jobs");
  const keys = plan.jobs.map(({ jobId, matrix }) => JSON.stringify([jobId, matrix]));
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys.length).toBeGreaterThan(1);
});

test("a job that runs although GitHub skips a needed one does not wait for it", () => {
  const always = workflow("ci.yml", `on: pull_request\njobs:\n  deploy:\n    ${job("make deploy", "if: github.event.action == 'closed'\n    ")}\n  unit:\n    ${job("npm test")}\n  report:\n    ${job("npm test", "needs: [deploy, unit]\n    if: ${{ !cancelled() }}\n    ")}\n`);
  const plan = planCommit([always], options);
  expect(plan.kind === "jobs" && plan.jobs.map(({ jobId, needs }) => [jobId, needs])).toEqual([["unit", []], ["report", ["unit"]]]);
});

test("workflows that are too large or make too many jobs stay with the runner, without standing still", () => {
  const jobs = (n: number) => Array.from({ length: n }, (_, i) => `  j${i}: { strategy: { matrix: { a: [${Array.from({ length: 256 }, (_, k) => k)}] } }, runs-on: macos-latest, steps: [{ run: npm test }] }`).join("\n");
  const many = Array.from({ length: 3 }, (_, i) => workflow(`w${i}.yml`, `on: pull_request\njobs:\n${jobs(4)}\n`));
  expect(planCommit([CI, ...many], options)).toMatchObject({ kind: "single", reason: expect.stringContaining("more than 1000 jobs") });
  const large = Array.from({ length: 5 }, (_, i) => workflow(`w${i}.yml`, `on: pull_request\njobs:\n  a:\n    ${job("npm test")}\n#${"x".repeat(250_000)}\n`));
  expect(planCommit([CI, ...large], options)).toEqual({ kind: "single", reason: "the workflow files are too large" });
});

test("only the first of the jobs that are not run are named, and all are counted", () => {
  const mac = `  mac: { strategy: { matrix: { a: [${Array.from({ length: 200 }, (_, k) => k)}] } }, runs-on: macos-latest, steps: [{ run: npm test }] }`;
  const plan = planCommit([CI, workflow("mac.yml", `on: pull_request\njobs:\n${mac}\n`)], options);
  if (plan.kind !== "jobs") throw new Error("no jobs");
  expect([plan.notRun.named.length, plan.notRun.total, plan.notRun.tests]).toEqual([60, 200, 200]);
});

test("matrix combinations are classified independently for isTestJob", () => {
  const linux = workflow(
    "ci.yml",
    `on: pull_request\njobs:\n  check:\n    strategy: { matrix: { cmd: ["echo lint", "pytest"] } }\n    runs-on: ubuntu-latest\n    steps: [{ run: \${{ matrix.cmd }} }]\n`,
  );
  const linuxPlan = planCommit([linux], options);
  expect(linuxPlan.kind).toBe("jobs");
  const mac = workflow(
    "mac.yml",
    `on: pull_request\njobs:\n  check:\n    strategy: { matrix: { cmd: ["echo lint", "pytest"] } }\n    runs-on: macos-latest\n    steps: [{ run: \${{ matrix.cmd }} }]\n`,
  );
  const combined = planCommit([CI, mac], options);
  if (combined.kind !== "jobs") throw new Error("no jobs");
  expect(combined.notRun.total).toBe(2);
  expect(combined.notRun.tests).toBe(1);
});
