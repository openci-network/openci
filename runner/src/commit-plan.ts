import { interpolate, UNKNOWN } from "./expression.ts";
import { analyzeJob, isTestJob, matrixValue, triggers, type WorkflowSource } from "./workflow.ts";
import { listWorkflowJobs, type ListWorkflowJobsOptions, type WorkflowJobEntry } from "./workflow-jobs.ts";
import { runJobKey } from "./job-key.ts";
import { asObj, asText, parseYaml, type Obj } from "./yaml.ts";

/** One job and matrix combination to run by itself, as the server gives it to the runner (job_b64). */
export interface PlannedJob {
  file: string;
  jobId: string;
  matrix: Obj;
  name: string;
  needs: string[];
  event: "push" | "pull_request";
}

/** Jobs that OpenCI does not run: the first MAX_NAMED by name, how many there are, and how many of all test. */
export interface NotRun {
  named: { name: string; reason: string }[];
  total: number;
  tests: number;
}

/** `single` leaves the commit to the runner, which picks one job or its own test command as before. */
export type CommitPlan = { kind: "single"; reason: string } | { kind: "jobs"; jobs: PlannedJob[]; notRun: NotRun };

/** Workflows larger than this together, or with more jobs, are not planned: the server must not stand still for one commit. */
export const MAX_PLAN_CHARS = 1024 * 1024;
const MAX_PLAN_JOBS = 1000;
const MAX_NAMED = 60;

const runs = ({ verdict }: WorkflowJobEntry): boolean => verdict.kind === "run" || verdict.kind === "partial";

/**
 * Every workflow job of a commit that OpenCI can run, and why it does not run the others. Unless one of them clearly tests, the commit
 * stays with the runner, whose own choice may find tests that no workflow job names. Jobs GitHub skips are in neither list, and no job
 * waits for one: a job that runs although a needed one was skipped (`always()`) does so on GitHub as well.
 */
export function planCommit(sources: readonly WorkflowSource[], options: ListWorkflowJobsOptions): CommitPlan {
  if (sources.reduce((sum, { text }) => sum + text.length, 0) > MAX_PLAN_CHARS) return { kind: "single", reason: "the workflow files are too large" };
  const entries = listWorkflowJobs(sources, options);
  const counted = entries.filter(({ verdict }) => verdict.kind !== "github-skips");
  if (counted.length > MAX_PLAN_JOBS) return { kind: "single", reason: `the workflows have more than ${MAX_PLAN_JOBS} jobs` };
  const keyOf = ({ file, jobId }: WorkflowJobEntry, id = jobId): string => JSON.stringify([file, id]);
  // The same combination can be written twice; GitHub names both alike, and one says all there is to know.
  const seen = new Set<string>();
  const jobs = counted.filter(runs).filter((entry) => {
    const key = runJobKey(entry.file, entry.jobId, entry.matrix);
    return !seen.has(key) && seen.add(key) !== undefined;
  });
  if (jobs.length === 0 || counted.length < 2) return { kind: "single", reason: "there are not two jobs to run" };
  const workflows = new Map(sources.filter(({ path }) => counted.some(({ file }) => file === path)).map(({ path, text }) => [path, asObj(parseYaml(text))]));
  const eventOf = (file: string): PlannedJob["event"] => (triggers(workflows.get(file)?.on).has("pull_request") ? "pull_request" : "push");
  const testJobs = new Map<string, boolean>();
  const tests = (entry: WorkflowJobEntry): boolean => {
    const { file, jobId, matrix } = entry, workflow = workflows.get(file), job = asObj(asObj(workflow?.jobs)?.[jobId]);
    if (!workflow || !job) return false;
    const key = runJobKey(file, jobId, matrix), known = testJobs.get(key);
    if (known !== undefined) return known;
    let commands = (Array.isArray(job.steps) ? job.steps : [])
      .map((step) => interpolate(asText(asObj(step)?.run) ?? "", (path) => (path[0] === "matrix" ? matrixValue(matrix, path.slice(1)) : UNKNOWN)))
      .join("\n");
    if (runs(entry)) {
      const { action, headRef, baseRef } = options.event;
      const event = eventOf(file) === "push" ? { name: "push" as const, action: "", headRef: "", baseRef: "" } : { name: "pull_request" as const, action, headRef, baseRef };
      commands = analyzeJob({ file, id: jobId, job, workflow, matrix }, { sha: options.sha, repository: options.repository, actions: options.actions, event }).derived?.script ?? commands;
    }
    const found = isTestJob(jobId, job, commands);
    testJobs.set(key, found);
    return found;
  };
  if (!jobs.some(tests)) return { kind: "single", reason: "no job that OpenCI can run clearly tests" };
  const waitedFor = new Set(jobs.map((entry) => keyOf(entry)));
  const left = counted.filter((entry) => !runs(entry));
  return {
    kind: "jobs",
    jobs: jobs.map((entry) => ({ file: entry.file, jobId: entry.jobId, matrix: entry.matrix, name: entry.name, needs: entry.needs.filter((id) => waitedFor.has(keyOf(entry, id))), event: eventOf(entry.file) })),
    notRun: {
      named: left.slice(0, MAX_NAMED).flatMap(({ name, verdict }) => (verdict.kind === "not-run" ? [{ name, reason: verdict.reason }] : [])),
      total: left.length,
      tests: left.filter(tests).length,
    },
  };
}
