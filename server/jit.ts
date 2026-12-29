import type { Database } from "bun:sqlite";
import { deriveRunMeta } from "./activity";
import { REPO_FULL_NAME, type Config } from "./config";
import { DEBT_LOG } from "./credits";
import type { Store } from "./store";
import type { RunStatus } from "./types";

// runs-on 라벨 방식: 사용자가 워크플로의 `runs-on` 을 `openci-2vcpu` 로 바꾸면 GitHub 가 보내는 workflow_job 웹훅 하나가 run 하나가 된다.
// 라벨마다 sponsor runner-jobs 의 크기 하한(minVcpu·minMemoryGiB = vCPU×2)을 보낸다. 그 크기 매물이 없으면 409 no_capacity_for_size.
const RUNNER_SIZES: Readonly<Record<string, { minVcpu: number; minMemoryGiB: number }>> = {
  "openci-2vcpu": { minVcpu: 2, minMemoryGiB: 4 },
  "openci-4vcpu": { minVcpu: 4, minMemoryGiB: 8 },
  "openci-8vcpu": { minVcpu: 8, minMemoryGiB: 16 },
};
const RUNNER_LABEL_ALIASES: Readonly<Record<string, string>> = {
  "openci-2vcpu": "openci-2vcpu",
  "openci-ubuntu-latest": "openci-2vcpu",
  "openci-ubuntu-24.04": "openci-2vcpu",
  "openci-ubuntu-24.04-2vcpu": "openci-2vcpu",
  "openci-ubuntu-latest-2vcpu": "openci-2vcpu",
  "openci-4vcpu": "openci-4vcpu",
  "openci-ubuntu-24.04-4vcpu": "openci-4vcpu",
  "openci-ubuntu-latest-4vcpu": "openci-4vcpu",
  "openci-8vcpu": "openci-8vcpu",
  "openci-ubuntu-24.04-8vcpu": "openci-8vcpu",
  "openci-ubuntu-latest-8vcpu": "openci-8vcpu",
};
export const RUNNER_LABELS: ReadonlySet<string> = new Set(Object.keys(RUNNER_SIZES));
export const runnerSize = (label: string) => RUNNER_SIZES[label] ?? RUNNER_SIZES["openci-2vcpu"]!;
export const JIT_TIMEOUT_SEC = 10800;
// 러너는 자기 라벨과 맞는 job 만 잡는다. GitHub 기본 라벨(self-hosted·linux·x64) 외에는 openci-* 라벨 하나만 허용한다.
// ubuntu-24.04·ubuntu-latest 를 러너에 붙이면 손님의 [self-hosted, ubuntu-24.04] 자체 러너 job 까지 가져갈 수 있어 제외한다.
const BUILTIN_LABELS = new Set(["self-hosted", "linux", "x64"]);
// 같은 크기의 러너는 해당 티어의 표준 라벨과 모든 openci-ubuntu-* 별칭을 함께 달아, 두 기계가 켜진 뒤 job 이 서로 바뀌어도 바로 받을 수 있게 한다.
const TIER_JIT_LABELS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  Object.keys(RUNNER_SIZES).map((tier) => [
    tier,
    Object.entries(RUNNER_LABEL_ALIASES).filter(([, canonical]) => canonical === tier).map(([alias]) => alias),
  ]),
);
export const tierJitLabels = (label: string): readonly string[] => TIER_JIT_LABELS[label] ?? [label];
const SHA = /^[0-9a-f]{40}$/;
const RUNNER_NAME = /^openci-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{8})$/;
const JOB_URL = /^https:\/\/github\.com\/[A-Za-z0-9._/-]{1,300}$/;
const ORG_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const place = (personal: boolean) => (personal ? "personal account" : "organization");
const unlinkedNote = (personal: boolean) => `No OpenCI account is linked to this ${place(personal)} yet, so the job stays queued. Sign in to OpenCI with the GitHub account that installed OpenCI Runners.`;
const JOB_NOTE = "This job runs on an OpenCI runner.";
const MACHINE_DIED_NOTE = "The machine stopped before it took the job. Nothing ran on it and no credits were charged. OpenCI ordered another machine for the same job.";
export const MACHINE_LATE_NOTE = "The machine did not take the job in time. No credits were charged. OpenCI ordered another machine for the same job.";
/** GitHub keeps a queued job this long, so a run we closed can still be picked up. */
const REOPEN_MS = 24 * 3_600_000;
const MACHINE_TAKEN_NOTE = "The machine took another job that OpenCI had stopped following. No credits were charged. OpenCI ordered another machine for this job.";
/** Machines one job may use up before OpenCI gives up on it. */
const MAX_MACHINES = 3;
// 러너 앱 설치를 만든 GitHub 계정과 같은 github_id 로 로그인한 사용자. 크레딧은 그 사용자가 낸다.
export const CONSENT_NOTE = "This repository is private and its admin has not allowed private runs, so no runner was started. An admin can allow them in the OpenCI console, then run the job again. No credits were charged.";
const LINKED_USER = "SELECT u.id FROM runner_installs i JOIN users u ON u.github_id = i.sender_id WHERE i.id =";

export const runnerName = (runId: string) => `openci-${runId}`;

/**
 * Why OpenCI closed a label job's run, kept in sponsor_orders.close_reason by the transaction that closes it. An error costs the
 * customer nothing unless its reason is one of CUSTOMER_CAUSED, so a restart or a later answer about the machine cannot change that.
 */
export type JitCloseReason = "overrun" | "hijacked" | "operator-paused" | "unstarted";
const CUSTOMER_CAUSED: ReadonlySet<JitCloseReason> = new Set(["overrun", "hijacked"]);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isPositiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export type JobLabels = { kind: "other" } | { kind: "ok"; label: string } | { kind: "refused"; label: string; note: string };

export function jobLabels(raw: unknown): JobLabels {
  const unique = [...new Set((Array.isArray(raw) ? raw : []).filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()))];
  const ours = unique.filter((x) => x.startsWith("openci-"));
  if (!ours.length) return { kind: "other" };
  const rawLabel = ours[0]!.slice(0, 64);
  const refuse = (note: string): JobLabels => ({ kind: "refused", label: rawLabel, note });
  if (ours.length > 1) return refuse("Use exactly one openci-* label in runs-on.");
  const canonical = RUNNER_LABEL_ALIASES[rawLabel];
  if (!canonical) return refuse(`Unknown OpenCI runner label "${rawLabel}". Use one of: ${[...RUNNER_LABELS].join(", ")}.`);
  const extra = unique.filter((x) => x !== rawLabel && !BUILTIN_LABELS.has(x));
  if (extra.length) {
    return refuse(`OpenCI runners cannot match the label ${extra.slice(0, 3).map((x) => `"${x.slice(0, 40)}"`).join(", ")}. Use only ${rawLabel}, self-hosted, linux and x64.`);
  }
  return { kind: "ok", label: canonical };
}

export function outcomeOf(conclusion: string | null): "passed" | "failed" | "cancelled" | "error" {
  if (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped") return "passed";
  if (conclusion === "failure" || conclusion === "timed_out") return "failed";
  return conclusion === "cancelled" ? "cancelled" : "error";
}

export type JitRun = { id: string; status: RunStatus; gh_job_id: number | null; repo_id: number; repo: string; gh_install: number | null; user_id: number | null; runner_label: string | null; finished_at: number | null };
export type JitOrder = { run_id: string; ref_run: string | null; order_id: string | null; gh_runner: number | null; state: string; requested_at: number | null; finished_at: number | null };
const inFlight = (run: JitRun) => run.status === "queued" || run.status === "running";
const FIND = "SELECT id, status, gh_job_id, repo_id, repo, gh_install, user_id, runner_label, finished_at FROM runs WHERE source = 'jit' AND";
const ORDER_FIND = "SELECT run_id, ref_run, order_id, gh_runner, state, requested_at, finished_at FROM sponsor_orders WHERE run_id = ?";

export type PickupRule =
  | { kind: "unknown" }
  | { kind: "state"; owner: JitRun | null; runnerRun: JitRun | null }
  | { kind: "foreign"; runnerRun: JitRun }
  | { kind: "close-owner"; owner: JitRun; runnerRun: JitRun | null; reason: "other-runner" | "other-repo" }
  | { kind: "close-runner"; runnerRun: JitRun; owner: JitRun | null; reason: "closed-owner" | "other-repo" }
  | { kind: "run"; action: "normal" | "swap" | "transfer"; run: JitRun; owner: JitRun; runnerRun: JitRun };

// 러너-job 귀속 규칙 한 곳: 지금 이 러너가 실제로 돌리는 job과 그 job의 run·주문을 정한다.
// - 진행 중인 job 의 러너를 멈추지 않는다: 닫힌 러너의 run 이 형제 run 의 job 을 집으면 그 러너의 열린 주문을
//   실제 job 의 run 으로 옮겨(run 이 running 이어도 주문이 함께 간다) 러너가 계속 돌게 한다.
// - running 인 run 에는 늘 주문이 있거나(transfer/swap/normal) 펌프가 GitHub 과 대조한다(orphan 대조).
// - 설치는 항상 gh_install 로 좁혀 다른 설치의 run 으로 넘어가지 않는다.
export class RunnerAttribution {
  constructor(private db: Database) {}

  private runRow(id: string): JitRun | null {
    return this.db.query<JitRun, [string]>(`${FIND} id = ?`).get(id) ?? null;
  }

  private orderRow(runId: string): JitOrder | null {
    return this.db.query<JitOrder, [string]>(ORDER_FIND).get(runId) ?? null;
  }

  private openOrder(runId: string): JitOrder | null {
    const order = this.orderRow(runId);
    return order && order.requested_at !== null && order.finished_at === null ? order : null;
  }

  runForJob(installId: number, jobId: number): JitRun | null {
    return this.db.query<JitRun, [number, number]>(`${FIND} gh_install = ? AND gh_job_id = ?`).get(installId, jobId) ?? null;
  }

  runForRunner(installId: number, runnerName: unknown, runnerId: unknown): JitRun | null {
    const ours = RUNNER_NAME.exec(typeof runnerName === "string" ? runnerName : "");
    if (!ours) return null;
    const key = ours[1]!;
    if (key.length > 8) {
      // 주문이 다른 run 으로 옮겨졌으면 지금 그 러너의 주문을 가진 run 이 러너의 run 이다.
      const holder = this.db.query<{ run_id: string }, [string]>("SELECT run_id FROM sponsor_orders WHERE ref_run = ? AND requested_at IS NOT NULL AND finished_at IS NULL").get(key);
      return this.db.query<JitRun, [number, string]>(`${FIND} gh_install = ? AND id = ?`).get(installId, holder?.run_id ?? key) ?? null;
    }
    if (isPositiveInt(runnerId)) {
      const matched = this.db.query<JitRun, [number, number, string]>(
        `SELECT r.id, r.status, r.gh_job_id, r.repo_id, r.repo, r.gh_install, r.user_id, r.runner_label, r.finished_at FROM runs r JOIN sponsor_orders o ON o.run_id = r.id
         WHERE r.source = 'jit' AND r.gh_install = ? AND o.gh_runner = ? AND r.id GLOB ? LIMIT 1`).get(installId, runnerId, `${key}*`);
      if (matched) return matched;
    }
    return this.db.query<JitRun, [number, string]>(
      `SELECT r.id, r.status, r.gh_job_id, r.repo_id, r.repo, r.gh_install, r.user_id, r.runner_label, r.finished_at FROM runs r LEFT JOIN sponsor_orders o ON o.run_id = r.id
       WHERE r.source = 'jit' AND r.gh_install = ? AND r.id GLOB ?
       ORDER BY (o.gh_runner IS NOT NULL AND o.finished_at IS NULL) DESC, r.rowid LIMIT 1`).get(installId, `${key}*`) ?? null;
  }

  // 기다린 뒤 다시 읽는 현재 run·주문. 주문이 다른 run 으로 옮겨졌으면 order 가 null 이거나 다른 run 의 것이다.
  current(runId: string, installId: number | null = null): { run: JitRun; order: JitOrder | null } | null {
    const run = this.runRow(runId);
    if (!run || (installId !== null && run.gh_install !== installId)) return null;
    return { run, order: this.orderRow(run.id) };
  }

  // 이 run 의 러너가 그 job 을 돌려도 되는지: 같은 설치이고, 같은 저장소이거나 같은 사용자의 것.
  private mayRun(runnerRun: JitRun, owner: JitRun): boolean {
    return runnerRun.gh_install !== null && runnerRun.gh_install === owner.gh_install
      && (runnerRun.repo_id === owner.repo_id || runnerRun.user_id !== null && runnerRun.user_id === owner.user_id);
  }

  // 우리 run 이 없는 job 을, 주문이 아직 열린 우리 러너가 돌리고 있는지. 대기 웹훅을 놓친 job 이다.
  runsUntold(installId: number, jobId: number, runnerName: unknown, runnerId: unknown): boolean {
    if (this.runForJob(installId, jobId)) return false;
    const runnerRun = this.runForRunner(installId, runnerName, runnerId);
    return runnerRun !== null && runnerRun.status !== "running" && this.openOrder(runnerRun.id) !== null;
  }

  // 우리가 오류로 닫은 run 의 job 을, 주문이 아직 열린 우리 러너가 돌리고 있으면 그 두 run. 시간 한도로 닫은 job 은 다시 열지 않는다.
  closedButRunning(installId: number, jobId: number, runnerName: unknown, runnerId: unknown): { owner: JitRun; runnerRun: JitRun } | null {
    const owner = this.runForJob(installId, jobId);
    const runnerRun = this.runForRunner(installId, runnerName, runnerId);
    if (owner?.status !== "error" || !runnerRun || runnerRun.status === "running" || !this.mayRun(runnerRun, owner)) return null;
    const order = this.db.query<{ close_reason: string | null }, [string]>("SELECT close_reason FROM sponsor_orders WHERE run_id = ? AND requested_at IS NOT NULL AND finished_at IS NULL").get(runnerRun.id);
    return order && order.close_reason !== "overrun" ? { owner, runnerRun } : null;
  }

  resolvePickup(installId: number, jobId: number, runnerName: unknown, runnerId: unknown): PickupRule {
    const owner = this.runForJob(installId, jobId);
    const runnerRun = this.runForRunner(installId, runnerName, runnerId);
    if (!owner) {
      if (!runnerRun) return { kind: "unknown" };
      if (!inFlight(runnerRun)) return { kind: "state", owner: null, runnerRun };
      return { kind: "foreign", runnerRun };
    }
    if (!runnerRun) {
      if (!inFlight(owner)) return { kind: "state", owner, runnerRun: null };
      return { kind: "close-owner", owner, runnerRun: null, reason: "other-runner" };
    }
    if (runnerRun.id === owner.id) {
      if (!inFlight(owner)) return { kind: "state", owner, runnerRun };
      return { kind: "run", action: "normal", run: owner, owner, runnerRun };
    }
    const allowed = this.mayRun(runnerRun, owner);
    if (runnerRun.status === "queued" && owner.status === "queued" && allowed) {
      return { kind: "run", action: "swap", run: runnerRun, owner, runnerRun };
    }
    if (runnerRun.status === "queued" && (!inFlight(owner) || !allowed)) {
      return { kind: "close-runner", runnerRun, owner, reason: !inFlight(owner) ? "closed-owner" : "other-repo" };
    }
    if (!inFlight(runnerRun) && inFlight(owner)) {
      if (!allowed) return { kind: "close-owner", owner, runnerRun, reason: "other-repo" };
      if (this.openOrder(owner.id)) return { kind: "run", action: "normal", run: owner, owner, runnerRun };
      if (this.openOrder(runnerRun.id)) return { kind: "run", action: "transfer", run: owner, owner, runnerRun };
      return { kind: "close-owner", owner, runnerRun, reason: "other-runner" };
    }
    return { kind: "state", owner, runnerRun };
  }

  // 이 run 의 열린 주문이 다른 job 으로 넘어가도 초는 러너 주인이 낸다. run 의 주인이 바뀌거나 주문이 옮겨지기 전에 부른다.
  private keepPayer(runId: string): void {
    this.db.query(`UPDATE sponsor_orders SET payer = COALESCE(payer, (SELECT user_id FROM runs WHERE id = run_id), 0)
      WHERE run_id = ? AND requested_at IS NOT NULL AND finished_at IS NULL`).run(runId);
  }

  // 같은 설치·저장소(또는 같은 사용자 조직)의 두 대기 run 사이에서 job 정체성(job 번호·저장소·커밋·주인 등)을 맞바꾼다. 결과는 job 의 주인이 보고, 주문은 run 에 남는다.
  applySwap(runnerRun: JitRun, jobRun: JitRun): void {
    if (runnerRun.id === jobRun.id) return;
    if (runnerRun.gh_install === null || runnerRun.gh_install !== jobRun.gh_install) return;
    type JobIdentity = { user_id: number | null; gh_job_id: number | null; repo_id: number; repo: string; sha: string; runner_label: string | null; log: string | null; created_at: number; is_private: number };
    const read = this.db.query<JobIdentity, [string]>("SELECT user_id, gh_job_id, repo_id, repo, sha, runner_label, log, created_at, is_private FROM runs WHERE id = ?");
    const mine = read.get(runnerRun.id)!;
    const theirs = read.get(jobRun.id)!;
    for (const run of [runnerRun, jobRun]) this.keepPayer(run.id);
    this.db.query("UPDATE runs SET gh_job_id = NULL WHERE id IN (?, ?)").run(runnerRun.id, jobRun.id);
    const write = this.db.query("UPDATE runs SET user_id = ?, gh_job_id = ?, repo_id = ?, repo = ?, sha = ?, runner_label = ?, log = ?, created_at = ?, is_private = ? WHERE id = ?");
    write.run(theirs.user_id, theirs.gh_job_id, theirs.repo_id, theirs.repo, theirs.sha, theirs.runner_label, theirs.log, theirs.created_at, theirs.is_private, runnerRun.id);
    write.run(mine.user_id, mine.gh_job_id, mine.repo_id, mine.repo, mine.sha, mine.runner_label, mine.log, mine.created_at, mine.is_private, jobRun.id);
  }

  // 닫힌 run 의 러너가 형제 run 의 job 을 집었으면, 그 러너의 열린 주문 한 줄을 실제 job 의 run 으로 옮긴다.
  applyTransfer(fromRunId: string, toRunId: string): boolean {
    if (fromRunId === toRunId) return false;
    const from = this.runRow(fromRunId);
    const to = this.runRow(toRunId);
    if (!from || !to || from.gh_install === null || from.gh_install !== to.gh_install) return false;
    const fromOrder = this.openOrder(fromRunId);
    if (!fromOrder) return false;
    const toOrder = this.orderRow(toRunId);
    if (toOrder && (toOrder.requested_at !== null || toOrder.finished_at !== null)) return false;
    // 대기 행에 남아 있던 삭제 대기 러너 번호는 주문을 옮겨도 잃지 않는다.
    const stale = toOrder && toOrder.gh_runner !== null && toOrder.gh_runner !== fromOrder.gh_runner ? toOrder.gh_runner : null;
    const existingStale = this.db.query<{ stale_runner: number | null }, [string]>("SELECT stale_runner FROM sponsor_orders WHERE run_id = ?").get(fromRunId)?.stale_runner ?? null;
    const targetStale = toOrder ? this.db.query<{ stale_runner: number | null }, [string]>("SELECT stale_runner FROM sponsor_orders WHERE run_id = ?").get(toRunId)?.stale_runner ?? null : null;
    const keepStale = stale ?? targetStale;
    if (stale !== null && targetStale !== null && targetStale !== stale) {
      console.error(`OpenCI: transfer ${fromRunId} -> ${toRunId} already has stale_runner ${stale}; runner ${targetStale} needs manual cleanup`);
    }
    if (toOrder) this.db.query("DELETE FROM sponsor_orders WHERE run_id = ?").run(toRunId);
    this.keepPayer(fromRunId);
    // 닫힌 이유와 청구 여부는 닫힌 run 의 것이다. 주문은 이제 실제로 도는 job 의 결과로 정산된다.
    this.db.query("UPDATE sponsor_orders SET run_id = ?, ref_run = COALESCE(ref_run, ?), close_reason = NULL, tests_ran = 0 WHERE run_id = ?").run(toRunId, fromRunId, fromRunId);
    // 러너 주인이 이미 탈퇴했으면 그 빚의 연결(store.ts keepUsage)도 주문을 따라간다.
    this.db.query("UPDATE deleted_runs SET run_id = ? WHERE run_id = ?").run(toRunId, fromRunId);
    if (keepStale !== null) {
      if (existingStale !== null && existingStale !== keepStale) {
        console.error(`OpenCI: transfer ${fromRunId} -> ${toRunId} already has stale_runner ${existingStale}; runner ${keepStale} needs manual cleanup`);
      }
      this.db.query("UPDATE sponsor_orders SET stale_runner = COALESCE(stale_runner, ?) WHERE run_id = ?").run(keepStale, toRunId);
    }
    return true;
  }

  // 러너가 자기 job 대신 돌릴 수 있는 job 후보: 같은 설치·저장소(또는 같은 사용자 조직)·러너 라벨의 대기/실행 중 run 과,
  // closedAfter 뒤에 우리가 오류로 닫은 run(가장 최근 20개).
  siblings(runId: string, installId: number, repoId: number, label: string, userId: number | null, closedAfter: number): { id: string; gh_job_id: number; repo_id: number; repo: string }[] {
    return this.db.query<{ id: string; gh_job_id: number; repo_id: number; repo: string }, [string, number, number, number | null, string, number]>(
      `SELECT r.id,r.gh_job_id,r.repo_id,r.repo FROM runs r WHERE r.source='jit' AND r.id <> ?1 AND r.gh_install = ?2 AND (r.repo_id = ?3 OR (?4 IS NOT NULL AND r.user_id = ?4)) AND r.runner_label = ?5
       AND r.gh_job_id IS NOT NULL AND (r.status IN ('queued','running') OR r.id IN (SELECT c.id FROM runs c WHERE c.source='jit' AND c.status='error'
         AND c.gh_install = ?2 AND c.runner_label = ?5 AND c.gh_job_id IS NOT NULL AND c.finished_at > ?6 ORDER BY c.finished_at DESC LIMIT 20))`)
      .all(runId, installId, repoId, userId, label, closedAfter);
  }
}

export class JitStore {
  readonly rule: RunnerAttribution;

  constructor(private db: Database, private store: Store, private config: Config, private now: () => number) {
    this.rule = new RunnerAttribution(db);
  }

  // 비공개 저장소 신호(서명된 workflow_job의 repository.private=true 또는 GitHub 실시간 조회)를 받으면
  // 해당 저장소의 기존 공개 활동 기록을 즉시 철회한다(B7-rem). 저장소 단위 플래그는 두지 않아 B1도 함께 유지된다.
  revokeRepoPublicActivity(repoId: number): void {
    this.db.transaction(() => {
      this.db.query("UPDATE runs SET is_private = 1 WHERE repo_id = ?").run(repoId);
      this.db.query("UPDATE sponsor_orders SET public_until = 0, not_public = 1 WHERE run_id IN (SELECT id FROM runs WHERE repo_id = ?)").run(repoId);
    }).immediate();
  }

  // personal: 개인 계정용 앱이 보낸 웹훅. 두 앱은 비밀값이 달라 서명으로 구분된다.
  webhook(payload: unknown, delivery: string, personal = false): Json {
    const body = isObject(payload) ? payload : {};
    const job = isObject(body.workflow_job) ? body.workflow_job : null;
    if (typeof body.action !== "string" || !job || !isPositiveInt(job.id)) return { ignored: "payload" };
    const repository = isObject(body.repository) ? body.repository : {};
    if (repository.private === true && isPositiveInt(repository.id)) {
      this.revokeRepoPublicActivity(repository.id);
    }
    if (body.action === "queued") return this.queued(body, job, delivery, personal);
    if (body.action === "in_progress" || body.action === "completed") {
      const installation = isObject(body.installation) ? body.installation : {};
      if (!isPositiveInt(installation.id)) return { ignored: "payload" };
      const installId = installation.id;
      // 우리 라벨이 없는 job 은 OpenCI 가 받지 않는다. 그 밖의 모르는 job 은 우리가 대기 웹훅을 놓친 것일 수 있다.
      // 비공개 저장소의 job 도 admin 의 동의가 없으면 받지 않는다.
      const { action } = body;
      return this.db.transaction((): Json => {
        const foreign = jobLabels(job.labels).kind === "other" || repository.private === true && !this.allowsPrivate(repository.id, installId);
        if (!foreign && this.rule.runsUntold(installId, job.id as number, job.runner_name, job.runner_id)) this.queued(body, job, delivery, personal);
        return this.observed(action, job, installId, foreign);
      }).immediate();
    }
    return { ignored: "action" };
  }

  // 설치 이벤트: 앱마다 자기가 맡은 종류의 계정만 기록한다. 조직용 앱을 개인 계정에 설치하면 job 을 받지 않으므로 기록할 것이 없다.
  installation(payload: unknown, personal = false): Json {
    const body = isObject(payload) ? payload : {};
    const installation = isObject(body.installation) ? body.installation : {};
    const account = isObject(installation.account) ? installation.account : {};
    const sender = isObject(body.sender) ? body.sender : {};
    if (!isPositiveInt(installation.id)) return { ignored: "payload" };
    const id = installation.id;
    if (body.action === "created") {
      if (account.type !== (personal ? "User" : "Organization")) return { ignored: personal ? "organization" : "personal" };
      const org = account.login;
      const senderId = sender.id;
      if (typeof org !== "string" || !ORG_LOGIN.test(org) || !isPositiveInt(senderId)) return { ignored: "payload" };
      this.db.transaction(() => {
        this.db.query(`INSERT INTO runner_installs(id, org, sender_id, created_at, personal) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET org = excluded.org, sender_id = excluded.sender_id, personal = excluded.personal`).run(id, org, senderId, this.now(), personal ? 1 : 0);
        this.db.query("DELETE FROM runner_install_deletions WHERE id = ?").run(id);
      }).immediate();
      return { installed: true };
    }
    if (body.action !== "deleted" && body.action !== "suspend") return { ignored: "action" };
    if (body.action === "deleted") {
      this.db.transaction(() => {
        this.db.query("DELETE FROM runner_installs WHERE id = ?").run(id);
        this.db.query(`INSERT INTO runner_install_deletions(id, deleted_at) VALUES (?, ?)
          ON CONFLICT(id) DO UPDATE SET deleted_at = excluded.deleted_at`).run(id, this.now());
      }).immediate();
    }
    // A suspended installation answers 403 on every token request, so a running order could never be settled; close active runs too.
    const active = this.db.query<{ id: string; status: RunStatus }, [number]>("SELECT id, status FROM runs WHERE source = 'jit' AND status IN ('queued', 'running') AND gh_install = ?").all(id);
    const note = body.action === "suspend" ? `OpenCI Runners is suspended on this ${place(personal)}.` : `OpenCI Runners is no longer installed on this ${place(personal)}.`;
    for (const run of active) this.close(run.id, "cancelled", note, run.status === "queued" ? "unstarted" : null);
    return { removed: true };
  }

  // 러너 앱이 설치된 조직과 개인 계정. owned 는 이 사용자가 직접 설치한 곳이다.
  // orgLogins 를 주면 해당 사용자가 설치한 행과 그 조직 이름에 해당하는 행만 인덱스 조회한다.
  installs(userId: number, orgLogins?: readonly string[]): { id: number; org: string; personal: boolean; owned: boolean }[] {
    if (orgLogins !== undefined) {
      const lowers = [...new Set(orgLogins.map((login) => login.toLowerCase()))];
      return this.db.query<{ id: number; org: string; personal: number; owned: number }, [number, string]>(
        `SELECT i.id, i.org, i.personal,
                EXISTS (SELECT 1 FROM users u WHERE u.id = ?1 AND u.github_id = i.sender_id) AS owned
         FROM runner_installs i
         WHERE i.sender_id = (SELECT github_id FROM users WHERE id = ?1)
            OR lower(i.org) IN (SELECT value FROM json_each(?2))
         ORDER BY i.id`,
      ).all(userId, JSON.stringify(lowers)).map((row) => ({ ...row, personal: row.personal === 1, owned: row.owned === 1 }));
    }
    return this.db.query<{ id: number; org: string; personal: number; owned: number }, [number]>(
      `SELECT i.id, i.org, i.personal, EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.github_id = i.sender_id) AS owned
       FROM runner_installs i ORDER BY i.id`).all(userId).map((row) => ({ ...row, personal: row.personal === 1, owned: row.owned === 1 }));
  }

  // installation.created 웹훅이 유실된 설치를 API 조회 결과로 안전하게 백필한다. 삭제 기록이 있거나 이미 설치 행이 있으면 건드리지 않는다.
  upsertInstall(id: number, org: string, senderId: number, personal: boolean): boolean {
    if (!isPositiveInt(id) || !ORG_LOGIN.test(org) || !isPositiveInt(senderId)) return false;
    return this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM runner_install_deletions WHERE id = ?").get(id)) return false;
      const inserted = this.db.query(
        "INSERT OR IGNORE INTO runner_installs(id, org, sender_id, created_at, personal) VALUES (?, ?, ?, ?, ?)",
      ).run(id, org, senderId, this.now(), personal ? 1 : 0);
      return inserted.changes > 0;
    }).immediate();
  }

  // 이 설치에서 온 저장소의 비공개 job 을 받을지: admin 의 동의가 살아 있거나, 동의를 받기 전부터 있던 설치이고 admin 이 거둔 적이 없다.
  allowsPrivate(repoId: unknown, installId: number): boolean {
    return isPositiveInt(repoId) && this.db.query(`SELECT 1 WHERE EXISTS (SELECT 1 FROM private_consents WHERE repo_id = ?1 AND install_id = ?2 AND withdrawn_at IS NULL)
      OR (EXISTS (SELECT 1 FROM runner_installs WHERE id = ?2 AND private_ok = 1) AND NOT EXISTS (SELECT 1 FROM private_consents WHERE repo_id = ?1 AND install_id = ?2))`)
      .get(repoId, installId) !== null;
  }

  // 콘솔 표시용. 조직 이름이 바뀌어 설치를 이름으로 찾지 못해도 저장소 번호로 동의를 찾는다.
  hasConsent(repoId: number): boolean {
    return this.db.query(`SELECT 1 FROM private_consents WHERE repo_id = ? AND withdrawn_at IS NULL
      AND install_id NOT IN (SELECT id FROM runner_install_deletions)`).get(repoId) !== null;
  }

  // 부르는 쪽이 이 GitHub 계정이 지금 admin 임을 확인한 뒤에만 부른다.
  allowPrivate(repoId: number, installId: number, githubId: number): void {
    this.db.transaction(() => {
      if (this.allowsPrivate(repoId, installId)) return;
      this.endConsent(repoId);
      this.db.query("INSERT INTO private_consents(repo_id, install_id, github_id, consented_at) VALUES (?, ?, ?, ?)").run(repoId, installId, githubId, this.now());
    }).immediate();
  }

  // 새 비공개 job 은 받지 않고, 받았지만 아직 시작하지 않은 것은 닫는다. 도는 job 은 끝까지 둔다.
  withdrawPrivate(repoId: number, installId: number, githubId: number, isPrivate: boolean): void {
    this.db.transaction(() => {
      this.endConsent(repoId);
      if (this.allowsPrivate(repoId, installId)) {
        this.db.query("INSERT INTO private_consents(repo_id, install_id, github_id, withdrawn_at) VALUES (?, ?, ?, ?)").run(repoId, installId, githubId, this.now());
      }
      if (!isPrivate) return;
      const waiting = this.db.query<{ id: string }, [number]>("SELECT id FROM runs WHERE source = 'jit' AND status = 'queued' AND repo_id = ?").all(repoId);
      for (const { id } of waiting) this.close(id, "error", CONSENT_NOTE, "unstarted");
    }).immediate();
  }

  private endConsent(repoId: number): void {
    this.db.query("UPDATE private_consents SET withdrawn_at = ? WHERE repo_id = ? AND withdrawn_at IS NULL").run(this.now(), repoId);
  }

  // 이 설치로 저장소를 연결한 GitHub 계정.
  installer(installId: number): number | null {
    return this.db.query<{ sender_id: number }, [number]>("SELECT sender_id FROM runner_installs WHERE id = ?").get(installId)?.sender_id ?? null;
  }

  private isPaidUser(userId: number): boolean {
    return this.db.query<{ tier: string }, [number]>("SELECT tier FROM account_plans WHERE user_id = ?").get(userId)?.tier === "paid";
  }

  // 로그인한 사용자가 나중에 생겨도 기다리던 job 이 풀리고 다른 계정의 러너가 이미 도는 job 의 결과도 보이도록, 진행 중인 run 에 사용자를 붙인다.
  adopt(): void {
    const rows = this.db.query<{ id: string; status: string; user: number | null }, []>(
      `SELECT r.id, r.status, (${LINKED_USER} r.gh_install) AS user FROM runs r
       WHERE r.source = 'jit' AND r.status IN ('queued','running') AND r.user_id IS NULL AND r.gh_install IS NOT NULL`).all();
    for (const row of rows) {
      if (row.user === null) continue;
      this.db.query(`UPDATE runs SET user_id = ?, log = CASE WHEN status = 'running' OR log LIKE '%https://github.com/%' THEN log ELSE ? END
        WHERE id = ? AND status IN ('queued','running')`).run(row.user, JOB_NOTE, row.id);
      if (row.status === "queued" && !this.isPaidUser(row.user) && this.store.credit(row.user).standing === "refused") {
        const meta = deriveRunMeta("error", DEBT_LOG);
        this.db.query(`UPDATE runs SET status = 'error', finished_at = ?, log = ?,
            user_id = COALESCE(user_id, (${LINKED_USER} runs.gh_install)),
            no_tests = ?, coverage_json = ?, error_reason = ?, disk_shortage = ?, meta_ready = 1
          WHERE id = ? AND status = 'queued'`)
          .run(this.now(), DEBT_LOG, meta.noTests, meta.coverageJson, meta.errorReason, meta.diskShortage, row.id);
      }
    }
  }

  private queued(body: Json, job: Json, delivery: string, personal: boolean): Json {
    const found = jobLabels(job.labels);
    if (found.kind === "other") return { ignored: "label" };
    if (!this.config.sponsorOnly) return { ignored: "unsupported" };
    const repository = isObject(body.repository) ? body.repository : {};
    const owner = isObject(repository.owner) ? repository.owner : {};
    const installation = isObject(body.installation) ? body.installation : {};
    const sha = typeof job.head_sha === "string" ? job.head_sha.toLowerCase() : "";
    const name = repository.full_name;
    if (!isPositiveInt(repository.id) || typeof name !== "string" || !REPO_FULL_NAME.test(name) || !isPositiveInt(installation.id) || !SHA.test(sha)) {
      return { ignored: "payload" };
    }
    // 앱은 자기가 맡은 종류의 계정 job 만 받는다. 받지 않은 job 은 GitHub 대기열에 그대로 남는다.
    if (owner.type !== (personal ? "User" : "Organization")) return { ignored: personal ? "organization" : "personal" };
    if (!this.store.isApprovable(name)) return { ignored: "repository" };
    const branch = typeof repository.default_branch === "string" && repository.default_branch ? repository.default_branch : "main";
    const isPrivate = repository.private === true ? 1 : 0;
    const repoId = repository.id;
    const installId = installation.id;
    const jobId = job.id as number;
    const link = typeof job.html_url === "string" && JOB_URL.test(job.html_url) ? job.html_url : null;
    return this.db.transaction((): Json => {
      if (repository.private !== false && !this.allowsPrivate(repoId, installId)) return { ignored: "consent" };
      const now = this.now();
      const existing = this.db.query<{ id: string }, [number]>("SELECT id FROM runs WHERE gh_job_id = ?").get(jobId);
      if (existing) {
        this.store.linkDelivery(delivery, existing.id, now);
        return { runId: existing.id, created: false };
      }
      // 삭제가 기록된 설치의 늦은 queued 웹훅은 run 을 만들지 않는다. 설치 행이 없다는 것만으로는 삭제와 설치 생성 웹훅보다 먼저 도착한 경우를 구분할 수 없으므로, 삭제 기록이 있을 때만 무시한다.
      if (this.db.query("SELECT 1 FROM runner_install_deletions WHERE id = ?").get(installId)) return { ignored: "install" };
      // runs 는 저장소 행이 필요하다. 대시보드에서 켜지 않은 저장소는 설치 번호 0 인 꺼진 행으로 둔다. 메인 앱의 설치 번호는 켤 때 채워진다.
      // 비공개 여부는 순서가 보장되지 않는 저장소 플래그 대신 각 run(runs.is_private)과 실시간 GitHub 조회로 판정한다(B1/B2).
      this.db.query(`INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (?, ?, 0, ?, ?)
        ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`)
        .run(repoId, name, branch, now);
      const userId = this.db.query<{ id: number }, [number]>(`${LINKED_USER} ?`).get(installId)?.id ?? null;
      const refused = found.kind === "refused" ? found.note
        : userId !== null && !this.isPaidUser(userId) && this.store.credit(userId).standing === "refused" ? DEBT_LOG : null;
      const id = crypto.randomUUID();
      const status = refused ? "error" : "queued";
      const log = refused ?? (userId === null ? unlinkedNote(personal) : link ? `${JOB_NOTE} Its output is on GitHub: ${link}` : null);
      const meta = deriveRunMeta(status, log);
      this.db.query(`INSERT INTO runs(id, repo_id, repo, sha, pr, user_id, status, created_at, finished_at, log, gh_job_id, runner_label, source, gh_install, gh_personal, is_private, no_tests, coverage_json, error_reason, disk_shortage, meta_ready)
        VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'jit', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, repoId, name, sha, userId, status, now, refused ? now : null, log, jobId, found.label, installId, personal ? 1 : 0, isPrivate, meta.noTests, meta.coverageJson, meta.errorReason, meta.diskShortage, refused ? 1 : 0);
      this.store.linkDelivery(delivery, id, now);
      return { runId: id, created: true, ...(refused ? { refused: true } : {}) };
    }).immediate();
  }

  // GitHub에서 형제 job 의 실제 러너가 닫힌 러너임을 확인했을 때 웹훅과 같은 귀속 규칙을 적용한다.
  pickupInProgress(installId: number, jobId: number, runnerName: string | null, runnerId: number | null): Json {
    return this.observed("in_progress", { id: jobId, runner_name: runnerName, runner_id: runnerId, conclusion: null }, installId);
  }

  // 이 run 의 러너가 돌리고 있을 수 있는 다른 job.
  siblings(run: { id: string; gh_install: number; repo_id: number; label: string; user_id: number | null }) {
    return this.rule.siblings(run.id, run.gh_install, run.repo_id, run.label, run.user_id, this.now() - REOPEN_MS);
  }

  // 러너-job 귀속 규칙(RunnerAttribution.resolvePickup)이 정한 결과만 적용한다.
  // foreign: 우리 run 이 없는 job 이 OpenCI 가 받지 않는 job 이라고 확인됐는지.
  private observed(action: "in_progress" | "completed", job: Json, installId: number, foreign = false): Json {
    const jobId = job.id as number;
    return this.db.transaction((): Json => {
      if (action === "in_progress") this.reopen(installId, jobId, job.runner_name, job.runner_id);
      const pickup = this.rule.resolvePickup(installId, jobId, job.runner_name, job.runner_id);
      if (pickup.kind === "unknown") return { ignored: "unknown" };
      if (pickup.kind === "state") {
        // 새 기계를 이미 주문해 닫은 run 의 러너가 남의 job 을 돌리고 있었다.
        // 시작 전에 취소돼 무료가 된 run 의 러너도 같다.
        if (foreign && pickup.owner === null && pickup.runnerRun && (pickup.runnerRun.status === "error" || this.closedUnstarted(pickup.runnerRun.id))) this.keepReason(pickup.runnerRun.id, "hijacked");
        return { ignored: "state" };
      }
      if (pickup.kind === "foreign") {
        // A runner created for an org carries GitHub's built-in self-hosted labels, so it can also pick a job that is not an OpenCI job. Never adopt it.
        if (foreign) this.close(pickup.runnerRun.id, "error", "The OpenCI runner picked up a job that was not an OpenCI job.", "hijacked");
        else this.closeTaken(pickup.runnerRun, "The OpenCI runner picked up a job that OpenCI was not told about.");
        return { ignored: "foreign" };
      }
      if (pickup.kind === "close-owner") {
        const log = pickup.reason === "other-repo"
          ? "The job was picked up by a runner from another repository."
          : action === "completed" && job.conclusion === "cancelled" ? "The job was cancelled on GitHub." : "The job was picked up by another runner.";
        // 우리 기계가 시작한 적 없는 job 이다. 이 주문의 초는 손님이 내지 않는다.
        this.close(pickup.owner.id, "cancelled", log, pickup.owner.status === "queued" ? "unstarted" : null);
        return { cancelled: true };
      }
      if (pickup.kind === "close-runner") {
        if (pickup.reason === "closed-owner") this.closeTaken(pickup.runnerRun, "The OpenCI runner picked up a job whose OpenCI run has already closed.");
        else this.close(pickup.runnerRun.id, "error", "The OpenCI runner picked up a job that belongs to another repository.");
        return { ignored: "state" };
      }
      let run = pickup.run;
      if (pickup.action === "swap") this.rule.applySwap(pickup.runnerRun, pickup.owner);
      else if (pickup.action === "transfer") {
        if (!this.rule.applyTransfer(pickup.runnerRun.id, pickup.owner.id)) return { ignored: "state" };
        run = pickup.owner;
      }
      if (!inFlight(run)) return { ignored: "state" };
      if (action === "in_progress") {
        this.db.query("UPDATE runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'").run(this.now(), run.id);
        return { running: true };
      }
      const status = outcomeOf(typeof job.conclusion === "string" ? job.conclusion : null);
      const link = typeof job.html_url === "string" && JOB_URL.test(job.html_url) ? ` Its output is on GitHub: ${job.html_url}` : "";
      this.close(run.id, status, status === "error" ? `GitHub ended the job with an unexpected result.${link}` : `This job ran on an OpenCI runner.${link}`);
      return { status };
    }).immediate();
  }

  // 기계가 job 을 집기 전에 죽었거나(queued) VPS 유실 뒤 GitHub 이 job 을 queued 로 되돌린 run(running)을 닫고,
  // 같은 GitHub job 을 새 run 으로 대기열의 같은 자리에 넣는다. 닫힌 run 에는 죽은 기계의 주문과 요금이 그대로 남는다.
  // sponsor 은 같은 ref 에 새 기계를 주지 않으므로 run 번호를 바꿔야 한다. attempts 는 앞서 죽은 기계 수다. MAX_MACHINES 대째면 false.
  orderAgain(id: string, jobId: number, note = MACHINE_DIED_NOTE, reason: JitCloseReason | null = null, allowRunning = false): boolean {
    return this.db.transaction(() => {
      const statusFilter = allowRunning ? "status IN ('queued', 'running')" : "status = 'queued'";
      const old = this.db.query<{ attempts: number }, [string, number]>(`SELECT attempts FROM runs WHERE id = ? AND gh_job_id = ? AND ${statusFilter}`).get(id, jobId);
      if (!old || old.attempts + 1 >= MAX_MACHINES) return false;
      const { log } = this.db.query<{ log: string | null }, [string]>("SELECT log FROM runs WHERE id = ?").get(id)!;
      this.close(id, "error", note, reason);
      this.queueAgain(id, jobId, log, old.attempts + 1);
      return true;
    }).immediate();
  }

  // 닫힌 run 의 GitHub job 을 새 run 으로 옮긴다. gh_job_id 는 하나뿐이어야 하므로 옛 run 에서 뗀 뒤 넣는다.
  private queueAgain(id: string, jobId: number, log: string | null, attempts: number): void {
    this.db.query("UPDATE runs SET gh_job_id = NULL WHERE id = ?").run(id);
    this.db.query(`INSERT INTO runs(id, repo_id, repo, sha, pr, user_id, status, attempts, created_at, log, gh_job_id, runner_label, source, gh_install, gh_personal, is_private)
      SELECT ?, repo_id, repo, sha, pr, user_id, 'queued', ?, created_at, ?, ?, runner_label, source, gh_install, gh_personal, is_private FROM runs WHERE id = ?`)
      .run(crypto.randomUUID(), attempts, log, jobId, id);
  }

  // 우리가 오류로 닫은 job 을 우리 기계가 돌리고 있으면 다시 연다. 그다음은 대기 중이던 job 을 집은 것과 같은 귀속 규칙을 따른다.
  // 다른 기계가 집었으면 닫힌 run 에는 이미 정산한 주문이 있을 수 있으므로 새 run 으로 옮긴다.
  private reopen(installId: number, jobId: number, runnerName: unknown, runnerId: unknown): void {
    const found = this.rule.closedButRunning(installId, jobId, runnerName, runnerId);
    if (!found) return;
    const { owner, runnerRun } = found;
    if (owner.id !== runnerRun.id) return this.queueAgain(owner.id, jobId, JOB_NOTE, 0);
    this.db.query("UPDATE runs SET status = 'queued', finished_at = NULL, log = ?, no_tests = 0, coverage_json = NULL, error_reason = NULL, disk_shortage = 0, meta_ready = 0 WHERE id = ?").run(JOB_NOTE, owner.id);
    this.keepReason(owner.id, null);
  }

  // 러너를 다른 job 이 가져간 것은 손님 탓이 아니므로, 아직 기다리는 job 은 새 기계로 다시 발주한다. 그 기계는 가져간 job 을 끝까지 돌린다.
  private closeTaken(run: JitRun, log: string): void {
    if (run.status === "queued" && run.gh_job_id !== null && this.orderAgain(run.id, run.gh_job_id, MACHINE_TAKEN_NOTE)) return;
    this.close(run.id, "error", log);
  }

  // 다음 adopt 전에 끝나는 run 도 그사이 로그인한 주인에게 결과가 보이게 닫으면서 연결한다.
  close(id: string, status: Exclude<RunStatus, "queued" | "running">, log: string, reason: JitCloseReason | null = null): boolean {
    const meta = deriveRunMeta(status, log);
    return this.db.transaction(() => {
      const closed = this.db.query(`UPDATE runs SET status = ?, finished_at = ?, log = ?,
          user_id = COALESCE(user_id, (${LINKED_USER} runs.gh_install)),
          no_tests = ?, coverage_json = ?, error_reason = ?, disk_shortage = ?, meta_ready = 1
        WHERE id = ? AND status IN ('queued', 'running')`)
        .run(status, this.now(), log, meta.noTests, meta.coverageJson, meta.errorReason, meta.diskShortage, id).changes > 0;
      if (closed) this.keepReason(id, reason);
      return closed;
    }).immediate();
  }

  private closedUnstarted(id: string): boolean {
    return this.db.query("SELECT 1 FROM sponsor_orders WHERE run_id = ? AND close_reason = 'unstarted'").get(id) !== null;
  }

  // 열린 주문에 닫은 이유와 청구 여부를 적는다. 정산이 끝난 주문은 바꾸지 않는다.
  private keepReason(id: string, reason: JitCloseReason | null): void {
    this.db.query("UPDATE sponsor_orders SET close_reason = ?, tests_ran = ? WHERE run_id = ? AND requested_at IS NOT NULL AND finished_at IS NULL")
      .run(reason, reason !== null && CUSTOMER_CAUSED.has(reason) ? 1 : 0, id);
  }
}
