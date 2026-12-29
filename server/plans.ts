import type { Database } from "bun:sqlite";
import { planCommit, type CommitPlan, type NotRun } from "../runner/src/commit-plan.ts";
import { code, memoryLimitGb } from "./activity";
import { runJobKey } from "./db";
import { toRepository, type RepoRow } from "./store";
import type { CheckNote, CommitFiles, Repository, RunStatus } from "./types";

/** Jobs of one commit that run by themselves; the rest is named as not run. */
const MAX_COMMIT_JOBS = 50;
/** A plan waits while its jobs would take the queue above these, so nothing is dropped and no other account waits behind it. */
const MAX_REPO_QUEUED = 100;
const MAX_ACCOUNT_QUEUED = 200;
/** One server reads a plan at a time. After this long another one may, and the late answer of the first is not used. */
const READ_LEASE_MS = 120_000;
const MAX_READS = 5;
const ROOM_WAIT_MS = 30_000;
const MAX_LISTED = 60;
const MAX_NAME = 150;
const MAX_TITLED = 3;

/** What the workflow triggers are read against. */
export type PlanEvent = { action: string; baseRef: string; headRef: string };
type PlanRow = { id: number; repo_id: number; run_id: string; sha: string; pr: number; user_id: number | null; action: string | null; base_ref: string | null; head_ref: string | null; read_tries: number };
type JobRow = { run_id: string; name: string; status: RunStatus; started_at: number | null; skip_reason: string | null; tests: number | null; neutral: number; close_reason?: string | null; memory_log?: string | null };

/** What a commit whose jobs run by themselves came to: the state of its one check, and the words. */
export type PlanResult = { status: RunStatus; neutral: boolean; startedAt: number | null; note: CheckNote };

const oneLine = (text: string): string => Array.from(text.replace(/[\s\p{C}]+/gu, " ").trim()).slice(0, MAX_NAME).join("");

/**
 * Puts the jobs of one commit together. A failed job fails the commit. A job that OpenCI could not finish, or whose failure is not
 * the code's, leaves it open, which is neutral, and so is a pass in which no job printed a test result or in which a test job of the
 * commit was not run here: no more is claimed than was seen.
 */
export function planResult(jobs: readonly JobRow[], notRun: NotRun, origin: string): PlanResult {
  const active = jobs.filter(({ status }) => status === "queued" || status === "running");
  const passed = jobs.filter(({ status }) => status === "passed");
  const failed = jobs.filter(({ status, neutral }) => status === "failed" && neutral === 0);
  const cancelled = jobs.filter(({ status }) => status === "cancelled");
  // A job whose need did not pass never started; GitHub skips it as well.
  const skipped = jobs.filter(({ status, skip_reason }) => status === "error" && skip_reason !== null);
  const open = jobs.filter(({ status, neutral, skip_reason }) => (status === "error" && skip_reason === null) || (status === "failed" && neutral !== 0));
  const total = jobs.length + notRun.total, ran = passed.length + failed.length;
  const starts = jobs.flatMap(({ started_at }) => started_at ?? []);
  const startedAt = starts.length > 0 ? Math.min(...starts) : null;
  if (active.length > 0) {
    const done = jobs.length - active.length;
    return {
      status: startedAt === null && done === 0 ? "queued" : "running", neutral: false, startedAt,
      note: { title: `${done} of ${jobs.length} jobs finished / 작업 ${jobs.length}개 중 ${done}개 끝남`, summary: "Each workflow job runs by itself. / 워크플로 작업을 하나씩 따로 돌립니다." },
    };
  }
  const tests = passed.reduce((sum, job) => sum + (job.tests ?? 0), 0);
  const parts = [[passed, "passed"], [failed, "failed"], [cancelled, "cancelled"], [open, "without a result"], [skipped, "skipped"]] as const;
  const counts = parts.flatMap(([list, word]) => (list.length > 0 ? [`${list.length} ${word}`] : [])).join(", ");
  const list = (title: string, lines: string[], all = lines.length): string[] =>
    all === 0 ? [] : [`${title}:`, ...lines.slice(0, MAX_LISTED).map((line) => `- ${line}`), ...(all > MAX_LISTED ? [`- … ${all - MAX_LISTED} more`] : []), ""];
  // The title is one short line on GitHub, so it names a few; the summary has the rest.
  const more = notRun.total - Math.min(notRun.named.length, MAX_TITLED);
  const left = notRun.total === 0 ? "" : [...notRun.named.slice(0, MAX_TITLED).map(({ name }) => Array.from(oneLine(name)).slice(0, 30).join("")), ...(more > 0 ? [`+${more}`] : [])].join(", ");
  const link = (job: JobRow): string => `[${code(oneLine(job.name))}](${origin}/app/runs/${job.run_id})`;
  // A shortage has its own words here, so that nobody has to open the run to see that a bigger machine is what it needs.
  const why = ({ close_reason, memory_log }: JobRow): string => {
    if (close_reason === "disk") return ": not enough disk / 디스크 부족";
    if (close_reason !== "memory") return "";
    const gb = memoryLimitGb(memory_log ?? null);
    return gb === null ? ": not enough memory / 메모리 부족" : `: needs more than ${gb} GB of memory / 메모리를 ${gb} GB보다 많이 씀`;
  };
  return {
    status: failed.length > 0 ? "failed" : cancelled.length > 0 ? "cancelled" : open.length > 0 || passed.length === 0 ? "error" : "passed",
    neutral: tests === 0 || notRun.tests > 0,
    startedAt,
    note: {
      title: `Ran ${ran} of ${total} jobs: ${counts}${left && `, not run: ${left}`} / 작업 ${total}개 중 ${ran}개 실행`,
      summary: [
        ...(tests === 0 && passed.length > 0 && failed.length === 0 ? ["OpenCI found no test results in the logs, so this is not a pass of your tests. / 로그에서 시험 결과를 찾지 못해, 시험이 통과한 것으로 볼 수 없습니다.", ""] : []),
        ...(notRun.tests > 0 && passed.length > 0 && failed.length === 0 ? [`${notRun.tests} test job(s) of this commit were not run here, so this is not a pass of all your tests. / 이 커밋의 시험 작업 ${notRun.tests}개는 여기서 돌리지 않아, 시험이 모두 통과한 것으로 볼 수 없습니다.`, ""] : []),
        ...list("Failed / 실패", failed.map(link)),
        ...list("No result: this does not say that your code is wrong / 결과 없음: 코드의 잘못이라는 뜻이 아님", open.map((job) => `${link(job)}${why(job)}`)),
        ...list("Cancelled / 취소됨", cancelled.map(link)),
        ...list("Skipped because a needed job did not pass / 앞 작업이 통과하지 않아 건너뜀", skipped.map(link)),
        ...list("Passed / 통과", passed.map((job) => `${link(job)}${job.tests ? ` (${job.tests} tests)` : ""}`)),
        ...list("Not run by OpenCI / OpenCI가 돌리지 않음", notRun.named.map(({ name, reason }) => `${code(oneLine(name))}: ${code(oneLine(reason))}`), notRun.total),
      ].join("\n").trim(),
    },
  };
}

/**
 * Commits whose workflow jobs run by themselves (OPENCI_PARALLEL_REPOS). Such a commit has one run of source 'plan' that holds its
 * check and its page but is never ordered, and one run of source 'job' for each job. Store.enqueue makes the first with a plan in
 * state 'reading'; this class reads the workflows, adds the jobs, and brings their results together.
 */
export class Plans {
  constructor(private db: Database, private origin: string, private now: () => number) {}

  /** Makes the run just queued for a pull request one that holds the jobs of its commit together. */
  open(runId: string, event: PlanEvent): void {
    this.db.query("UPDATE runs SET source = 'plan' WHERE id = ?").run(runId);
    this.db.query(`INSERT INTO commit_plans(repo_id, sha, pr, user_id, event, action, base_ref, head_ref, state, created_at, run_id)
      SELECT repo_id, sha, pr, user_id, 'pull_request', ?, ?, ?, 'reading', created_at, id FROM runs WHERE id = ?`).run(event.action, event.baseRef, event.headRef, runId);
  }

  /** Another pull request has the same head, so the jobs go on when the first one lets go of them. */
  share(runId: string, pr: number): void {
    this.db.query("INSERT OR IGNORE INTO commit_plan_prs(plan_id, pr) SELECT id, ? FROM commit_plans WHERE run_id = ? AND state IN ('reading', 'ready')").run(pr, runId);
    this.db.query(`INSERT OR IGNORE INTO run_prs(run_id, pr) SELECT j.run_id, ? FROM commit_plans p JOIN run_jobs j ON j.plan_id = p.id JOIN runs r ON r.id = j.run_id
      WHERE p.run_id = ? AND r.status IN ('queued', 'running')`).run(pr, runId);
  }

  /** Takes the next plan to read for this server. One whose jobs did not fit is not read from GitHub again before there is room for them. */
  claim(): { plan: PlanRow; repo: Repository } | null {
    return this.db.transaction(() => {
      const now = this.now();
      const plan = this.db.query<PlanRow, [number, number, number]>(`SELECT p.* FROM commit_plans p WHERE p.state = 'reading' AND p.run_id IS NOT NULL AND p.read_next_at <= ?
        AND (p.jobs = 0 OR ((SELECT COUNT(*) FROM runs r WHERE r.repo_id = p.repo_id AND r.source = 'job' AND r.status = 'queued') + p.jobs <= ?
          AND (SELECT COUNT(*) FROM runs r WHERE r.user_id = p.user_id AND r.source = 'job' AND r.status = 'queued') + p.jobs <= ?))
        ORDER BY p.read_next_at, p.id LIMIT 1`).get(now, MAX_REPO_QUEUED, MAX_ACCOUNT_QUEUED);
      if (!plan) return null;
      if (plan.read_tries >= MAX_READS) {
        // Every reader before this one stopped without an answer.
        this.single(plan, "reading it did not end");
        return this.claim();
      }
      this.db.query("UPDATE commit_plans SET read_tries = read_tries + 1, read_next_at = ? WHERE id = ?").run(now + READ_LEASE_MS, plan.id);
      return { plan: { ...plan, read_tries: plan.read_tries + 1 }, repo: toRepository(this.db.query<RepoRow, [number]>("SELECT * FROM repos WHERE id = ?").get(plan.repo_id)!) };
    }).immediate();
  }

  read(plan: PlanRow, repo: Repository, files: CommitFiles | null): void {
    // The repository's own command says what to run, and a tree that GitHub cuts may hide a workflow.
    const found: CommitPlan = files === null ? { kind: "single", reason: "its files are too many to read" } : files.ownCommand ? { kind: "single", reason: "the repository names its own command" } : planCommit(files.workflows, {
      sha: plan.sha, repository: repo.fullName, actions: files.actions, maxJobs: MAX_COMMIT_JOBS,
      event: { action: plan.action ?? "", headRef: plan.head_ref ?? "", baseRef: plan.base_ref ?? "", changedFiles: files.changed },
    });
    this.db.transaction(() => {
      if (!this.holds(plan)) return;
      if (found.kind === "single") return this.single(plan, found.reason);
      const queued = (column: "repo_id" | "user_id", id: number | null) =>
        this.db.query<{ n: number }, [number | null]>(`SELECT COUNT(*) n FROM runs WHERE ${column} = ? AND source = 'job' AND status = 'queued'`).get(id)!.n;
      if (queued("repo_id", plan.repo_id) + found.jobs.length > MAX_REPO_QUEUED || queued("user_id", plan.user_id) + found.jobs.length > MAX_ACCOUNT_QUEUED) {
        // Waiting for room is no failed try.
        this.db.query("UPDATE commit_plans SET read_tries = 0, jobs = ?, read_next_at = ? WHERE id = ?").run(found.jobs.length, this.now() + ROOM_WAIT_MS, plan.id);
        return;
      }
      const run = this.db.prepare(`INSERT INTO runs(id, repo_id, repo, sha, ref, pr, user_id, status, created_at, source)
        SELECT ?, repo_id, repo, sha, ref, pr, user_id, 'queued', created_at, 'job' FROM runs WHERE id = ?`);
      const job = this.db.prepare(`INSERT INTO run_jobs(run_id, plan_id, workflow_file, job_id, matrix, name, needs, job_key, event) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const { file, jobId, matrix, name, needs, event } of found.jobs) {
        const id = crypto.randomUUID(), key = runJobKey(file, jobId, matrix);
        run.run(id, plan.run_id);
        job.run(id, plan.id, file, jobId, JSON.stringify(JSON.parse(key)[2]), oneLine(name), JSON.stringify(needs), key, event);
      }
      this.db.query("INSERT INTO run_prs(run_id, pr) SELECT j.run_id, p.pr FROM run_jobs j JOIN commit_plan_prs p ON p.plan_id = j.plan_id WHERE j.plan_id = ?").run(plan.id);
      this.db.query("UPDATE commit_plans SET state = 'ready', not_run = ? WHERE id = ?").run(JSON.stringify(found.notRun), plan.id);
    }).immediate();
  }

  /** GitHub did not answer, or its answer could not be planned. After a few tries the runner reads the commit itself, as for any other repository. */
  failed(plan: PlanRow, reason: string): void {
    this.db.transaction(() => {
      if (!this.holds(plan)) return;
      if (plan.read_tries >= MAX_READS) return this.single(plan, reason);
      this.db.query("UPDATE commit_plans SET read_next_at = ? WHERE id = ?").run(this.now() + 15_000 * 2 ** plan.read_tries, plan.id);
    }).immediate();
  }

  /** Brings the run that holds the check to where its jobs are. */
  sync(): boolean {
    const open = this.db.query<{ id: number; run_id: string; not_run: string }, [number | null]>(`SELECT p.id, p.run_id, p.not_run FROM runs r JOIN commit_plans p ON p.run_id = r.id
      WHERE r.source = 'plan' AND r.status IN ('queued', 'running') AND p.state IN ('ready', 'done') AND p.id = COALESCE(?, p.id)`);
    let changed = false;
    for (const { id } of open.all(null)) {
      changed = this.db.transaction(() => {
        const plan = open.get(id);
        if (!plan) return false;
        const { status, startedAt, note } = this.result(plan.id, plan.not_run);
        if (status === "queued") return false;
        if (status === "running") {
          return this.db.query("UPDATE runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'").run(startedAt ?? this.now(), plan.run_id).changes > 0;
        }
        this.db.query("UPDATE commit_plans SET state = 'done' WHERE id = ?").run(plan.id);
        this.db.query("UPDATE runs SET status = ?, started_at = COALESCE(started_at, ?), finished_at = ?, log = ? WHERE id = ?")
          .run(status, startedAt, this.now(), `${note.title}\n\n${note.summary.replace(/\[`([^\n]*?)`\]\((\S+?)\)/g, "$1  $2").replaceAll("`", "")}\n`, plan.run_id);
        return true;
      }).immediate() || changed;
    }
    return changed;
  }

  private result(planId: number, notRun: string): PlanResult {
    const jobs = this.db.query<JobRow, [number]>(`SELECT j.run_id, j.name, r.status, r.started_at, j.skip_reason, j.tests,
        EXISTS (SELECT 1 FROM sponsor_orders o WHERE o.run_id = j.run_id AND o.neutral_reason IS NOT NULL) AS neutral,
        o.close_reason, CASE WHEN o.close_reason = 'memory' THEN r.log END AS memory_log
      FROM run_jobs j JOIN runs r ON r.id = j.run_id LEFT JOIN sponsor_orders o ON o.run_id = j.run_id
      WHERE j.plan_id = ? AND j.attempt = (SELECT MAX(x.attempt) FROM run_jobs x WHERE x.plan_id = j.plan_id AND x.job_key = j.job_key)
      ORDER BY j.workflow_file, j.rowid`).all(planId);
    return planResult(jobs, JSON.parse(notRun) as NotRun, this.origin);
  }

  /** The check of the run: its words, and whether a pass is only neutral. */
  note(runId: string): PlanResult | null {
    const plan = this.db.query<{ id: number; not_run: string; state: string }, [string]>("SELECT id, not_run, state FROM commit_plans WHERE run_id = ?").get(runId);
    return plan && (plan.state === "ready" || plan.state === "done") ? this.result(plan.id, plan.not_run) : null;
  }

  private holds(plan: PlanRow): boolean {
    return this.db.query("SELECT 1 FROM commit_plans p JOIN runs r ON r.id = p.run_id WHERE p.id = ? AND p.state = 'reading' AND p.read_tries = ? AND r.status = 'queued'").get(plan.id, plan.read_tries) !== null;
  }

  // The run that would have held the jobs together becomes an ordinary one, with the same check. The plan keeps why.
  private single(plan: PlanRow, reason: string): void {
    this.db.query("UPDATE commit_plans SET state = 'single', reason = ? WHERE id = ?").run(oneLine(reason), plan.id);
    this.db.query("UPDATE runs SET source = NULL WHERE id = ?").run(plan.run_id);
  }
}
