import type { Database } from "bun:sqlite";
import { MAX_DISPATCH_LANES } from "./config";
import { DAY_MS, reservation, WAITS, type SponsorJob, type SpendPolicy, type WaitReason } from "./sponsor";
import { Store } from "./store";
import { type CloseReason, deriveRunMeta, isNotStarted, type JobCloseReason, neutralReason, withScope, type RunScope } from "./activity";
import { sanitizeLog } from "./sanitize";
import { balanceSql, NO_LIMIT, syncDirtyBalances } from "./credits";
import type { Visibility } from "./dispatch-github";
import type { RunStatus } from "./types";

export type Ticket = {
  id: string;
  repo: string;
  repo_id: number;
  sha: string;
  user_id: number;
  status: RunStatus;
  requested_at: number | null;
  timeout_sec: number | null;
  started_at: number | null;
  gh_run: number | null;
  gh_job: number | null;
  order_id: string | null;
  state: string | null;
  command: string | null;
  /** The order went out for a bigger runner. */
  bigger: 0 | 1 | null;
  /** The order went out without the job being known to be public. */
  not_public: 0 | 1 | null;
  source: string | null;
  attempt: number | null;
  job_key: string | null;
};

const JOIN = `SELECT r.id,r.user_id,r.repo,r.repo_id,r.sha,r.status,r.command,r.source,
  j.attempt,j.job_key,o.requested_at,o.timeout_sec,o.started_at,o.gh_run,o.gh_job,o.order_id,o.state,o.bigger,o.not_public
  FROM runs r LEFT JOIN sponsor_orders o ON o.run_id=r.id LEFT JOIN run_jobs j ON j.run_id=r.id`;
// 발주·동기화·보이는 실행: 단일 실행(source NULL)과 작업 실행(source 'job'). JIT 은 다른 펌프가 맡는다.
const DISPATCHED = "(r.source IS NULL OR r.source='job')";
// j.needs 의 작업 id(n.value)마다 같은 계획·워크플로 파일의 최신 시도(d)와 그 실행(dr)을 찾는다. 글자의 배열이 아닌 needs 는
// 알 수 없는 작업으로 읽는다: 그 작업은 시작하지 않고 막힌 작업으로 닫히며, 다른 작업을 막지 않는다.
const NEEDS = (job = "j") => `json_each(CASE WHEN NOT json_valid(${job}.needs) THEN '[null]' WHEN json_type(${job}.needs)='array' THEN ${job}.needs ELSE '[null]' END) n
  LEFT JOIN run_jobs d ON n.type='text' AND d.plan_id=${job}.plan_id AND d.workflow_file=${job}.workflow_file AND d.job_id=n.value
    AND NOT EXISTS (SELECT 1 FROM run_jobs later WHERE later.plan_id=d.plan_id
                    AND later.job_key=d.job_key AND later.attempt>d.attempt)
  LEFT JOIN runs dr ON dr.id=d.run_id`;

function blockedReason(need: string | null, status: string | null, skip: string | null): string {
  const id = (need ?? "?").replace(/\s+/g, " ").trim() || "?";
  const state = status === null ? "is unknown"
    : status === "failed" ? "failed"
    : status === "cancelled" ? "was cancelled"
    : status === "error" ? (skip ? "was not run" : "ended with an error")
    : "is unknown";
  return `needed job "${id}" ${state}`.slice(0, 200);
}

/** A run that got no turn for this long ends, so the line cannot grow stale. */
export const MAX_WAIT_MS = DAY_MS;

// 오늘 사용했거나(확정 요금) 예약해 둔(정산 전) 돈. Sponsor 디스패치 레인과 무료 JIT 레인이 같은 일일 상한을 나눠 쓴다.
// 유료 VPS 주문(backend='vps')은 계정별 예산을 따로 쓰므로 Sponsor 일일 상한에서 제외한다.
export function dailySpend(db: Database, now: number): number {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  return db.query<{ total: number }, [number]>(`SELECT COALESCE(SUM(COALESCE(charged_uusd,reserved)),0) total
    FROM sponsor_orders WHERE backend = 'sponsor' AND requested_at IS NOT NULL AND (finished_at IS NULL OR finished_at >= ?)`).get(today)!.total;
}

// 발주했지만 기계가 켜졌다고 아직 확인되지 않은 Sponsor 주문이 있는지(진단·레거시 디스패치용).
// 자체 VPS 주문(backend='vps')은 직렬 부팅 제한 대상이 아니다.
export const machineStarting = (db: Database, only: "any" | "label" = "any") => db.query<{ id: string; label: string | null; at: number }, []>(`SELECT r.id,r.runner_label AS label,o.requested_at AS at
  FROM sponsor_orders o JOIN runs r ON r.id=o.run_id WHERE o.backend = 'sponsor' AND o.requested_at IS NOT NULL AND o.finished_at IS NULL AND o.started_at IS NULL ${only === "label" ? "AND r.source='jit'" : ""}
  ORDER BY o.requested_at LIMIT 1`).get();

// 제한 풀(provider-a 등, 기본값 'restricted')에서 부팅 중인 Sponsor 주문이 하나라도 있는지.
// 2026-12-24 abuse_lockstep 방지: 제한 풀 전체에 대해 동시 부팅 1대 직렬 락을 유지한다. 유료 VPS(backend='vps')는 제외한다.
export const restrictedStarting = (db: Database) => db.query<{ id: string; label: string | null; at: number }, []>(`SELECT r.id,r.runner_label AS label,o.requested_at AS at
  FROM sponsor_orders o JOIN runs r ON r.id=o.run_id
  WHERE o.backend = 'sponsor' AND o.requested_at IS NOT NULL AND o.finished_at IS NULL AND o.started_at IS NULL
    AND o.pool = 'restricted'
  ORDER BY o.requested_at LIMIT 1`).get();

// 해당 저장소가 제한 풀(provider-a 등)에 활성 Sponsor 주문을 이미 갖고 있는지(제한 풀 저장소당 1대 제한).
export const repoRestrictedOpen = (db: Database, repoId: number) => db.query<{ ok: number }, [number]>(`SELECT 1 AS ok
  FROM sponsor_orders o JOIN runs r ON r.id=o.run_id
  WHERE r.repo_id = ? AND r.source = 'jit' AND o.backend = 'sponsor'
    AND o.requested_at IS NOT NULL AND o.finished_at IS NULL
    AND o.pool = 'restricted'
  LIMIT 1`).get(repoId) !== null;

// 작업이 아닌 단일 실행의 계정 한도(라벨 실행에는 계정 한도가 없다): 작업을 뺀 활성 수 < 계정 한도이고 전체 활성 수 < MAX(계정 한도, 작업 한도).
// 전체 활성 수가 이미 계정 한도 미만이면 작업 조건을 평가하지 않도록 OR 로 먼저 줄인다(작업 실행이 없는 계정은 오늘 조건과 같다).
export const nonJobLimitSql = (active: string, nonJobActive: string, activeJobs: string, userLimit: string, jobLimit: string) =>
  `(${active} < ${userLimit} OR (${activeJobs} > 0 AND ${nonJobActive} < ${userLimit} AND ${active} < MAX(${userLimit}, ${jobLimit})))`;

// closeBlocked 한 번에 확인하는 의존 관계 수와 후보 행 수. 첫 호출을 50ms 아래로 묶고 남은 행은 다음 틱이 이어 본다.
const NEEDS_WORK_BUDGET = 4000;
const NEEDS_ROW_BUDGET = 1000;
const NEEDS_CANDIDATE_LIMIT = 4000;

// 주문이 이 계정의 것인지: 내는 계정(payer)이 있으면 그 계정, 없으면 실행의 계정. 삭제한 계정의 열린 주문은 같은 GitHub 번호로 다시 가입한 계정에 잇는다.
const ownedOrderSql = (userColumn: string, order = "o", run = "q") => `(COALESCE(${order}.payer,${run}.user_id)=${userColumn}
  OR ${order}.run_id IN (SELECT l.run_id FROM deleted_runs l JOIN users a ON a.github_id=l.github_id WHERE a.id=${userColumn}))`;

// An account's open orders hold timeout_sec minus the time already run, never below 0 (ms). It pays the order's payer, else the run's user.
// JIT orders have no attempts row: their provider-reported seconds are the elapsed time already spent, so it is not held twice.
export const heldMsSql = (userColumn: string) => `(SELECT COALESCE(SUM(MAX(0, COALESCE(o.timeout_sec,300)*1000 - CASE WHEN q.source='jit' THEN COALESCE(o.seconds,0)*1000 ELSE COALESCE(
    (SELECT MIN($now, t.started_at+t.limit_ms)-t.started_at FROM attempts t WHERE t.run_id=o.run_id),0) END)),0)
  FROM sponsor_orders o JOIN runs q ON q.id=o.run_id
  WHERE o.backend = 'sponsor' AND o.requested_at IS NOT NULL AND o.finished_at IS NULL AND ${ownedOrderSql(userColumn)})`;
export const openJobSql = (userColumn: string) => `EXISTS (SELECT 1 FROM sponsor_orders o JOIN runs q ON q.id=o.run_id
  WHERE o.requested_at IS NOT NULL AND o.finished_at IS NULL AND q.source='job' AND ${ownedOrderSql(userColumn)})`;

/** The log of a run whose job no order of ours carries and whose result is not shown. */
export const UNMATCHED_LOG = "No matching runner job.";

// public_until of a row that is not public: its last check refused it, or got no answer (hidden too, but retried first).
export const REFUSED = 0;
export const UNANSWERED = 1;
export type HiddenState = typeof REFUSED | typeof UNANSWERED;
type HiddenKey = { started_at: number; seq: number };

// N개의 유료 레인(Store.dispatchLanes). 레인마다 주문 한 줄이 발주 전에 남고, 충돌·응답 유실 뒤에는 같은 줄을 sync 만 한다. 두 번째 POST 는 없다.
export type EndStatus = "passed" | "failed" | "error" | "cancelled";
/** What a run is closed with besides its status and log. */
export type FinishMore = {
  reason?: CloseReason | JobCloseReason | null; tests?: number | null;
  /**
   * The runner ran out of memory or disk after this many seconds as GitHub saw the job: free, up to the account's free time a day
   * (Store.shortageFree). They count when the order's own seconds were never read, which nothing fills in later.
   */
  shortage?: number;
};

export class SponsorLedger {
  // Where the walk over hidden rows continues on the next refresh. In memory only: a restart begins again at the newest.
  private readonly retryAfter = new Map<HiddenState, HiddenKey>();

  constructor(readonly db: Database, private store: Store, private now: () => number) {}

  get lanes(): number {
    return this.store.dispatchLanes;
  }

  // 발주됐고 끝나지 않은 주문, 오래된 순. 레인 수가 줄어든 뒤에도 전부 동기화하도록 레인 최댓값까지 읽는다.
  pending(): Ticket[] {
    return this.db.query<Ticket, [number]>(`${JOIN} WHERE o.requested_at IS NOT NULL
      AND o.finished_at IS NULL AND ${DISPATCHED} ORDER BY o.requested_at LIMIT ?`).all(MAX_DISPATCH_LANES);
  }

  // 잔고가 거절선 이하인 계정의 이미 대기 중인 빌드는 시작하지 않는다(거절은 입장에서만 막고 있었다).
  // 같은 계정의 활성 실행과 주문은 아래 active_sources 가 계정 동시 한도에 세어 막는다. 라벨(jit) 실행은 계정 한도가 없으므로 세지 않는다. 세면 라벨 job 이 이어지는 동안 이 레인의 실행이 시작되지 못한다.
  // 작업 실행은 계정 작업 한도와 needs 를 보고, 단일 실행은 작업을 뺀 활성 수와 계정 한도(작업 한도와의 최대값)를 본다.
  next(): Ticket | null {
    if (!this.store.checkRuns) return null;
    const now = this.now();
    const finite = Number.isFinite(this.store.computeBudgetMs);
    const { refuse, backOfQueue } = this.store.credits;
    const needBalance = refuse !== NO_LIMIT || backOfQueue !== NO_LIMIT;
    const checkHeld = refuse !== NO_LIMIT;
    const computeOk = finite ? "(c.open_ms = 0 OR $budgetMs - c.used_ms - c.open_ms >= 1000)" : "1";
    const nonJobOk = nonJobLimitSql("c.active", "c.non_job_active", "c.active_jobs", "c.user_limit", "c.job_limit");
    // With parallel repositories on, every active run of the account counts; with it off, only job runs do, so an account is not held back by its single runs.
    const parallel = this.store.parallelRepos.size > 0;
    const busy = parallel ? "active" : "active_jobs";
    const canStartWithoutCredit = `(${computeOk} AND (c.active < c.job_limit OR ${nonJobOk}))`;
    const creditOk = needBalance ? "b.balance IS NOT NULL AND b.balance > $refuse" : "1";
    const jobHeldOk = checkHeld ? " AND b.balance * 1000 - c.held_ms > $refuse * 1000" : "";
    const nonJobHeldOk = checkHeld ? " AND b.balance * 1000 - c.held_ms > $refuse * 1000" : "";
    const openOrders = finite || checkHeld
      ? `open_orders AS MATERIALIZED (
          SELECT o.run_id, o.timeout_sec, o.payer, q.user_id AS run_user, q.source,
            CASE WHEN q.source='jit' THEN COALESCE(o.seconds,0)*1000 ELSE COALESCE(
              (SELECT MIN($now, t.started_at+t.limit_ms)-t.started_at FROM attempts t WHERE t.run_id=o.run_id),0) END AS elapsed_ms
          FROM sponsor_orders o JOIN runs q ON q.id=o.run_id
          WHERE o.requested_at IS NOT NULL AND o.finished_at IS NULL
        ),`
      : "";
    const openCompute = finite
      ? `open_ms_accounts AS MATERIALIZED (
          SELECT oo.run_id, oo.run_user AS account_id, MAX(0, COALESCE(oo.timeout_sec,300)*1000 - oo.elapsed_ms) AS ms
          FROM open_orders oo WHERE oo.source IS NOT 'jit' AND oo.run_user IS NOT NULL
          UNION
          SELECT oo.run_id, a.id, MAX(0, COALESCE(oo.timeout_sec,300)*1000 - oo.elapsed_ms)
          FROM open_orders oo JOIN deleted_runs l ON l.run_id=oo.run_id JOIN users a ON a.github_id=l.github_id
          WHERE oo.source IS NOT 'jit'
        ),
        open_by_account AS MATERIALIZED (
          SELECT account_id, SUM(ms) AS open_ms FROM open_ms_accounts GROUP BY account_id
        ),
        recent_attempts AS MATERIALIZED (
          SELECT id, user_id, run_id,
            MAX(0, MIN(COALESCE(ended_at, started_at + limit_ms), started_at + limit_ms, $now) - MAX(started_at, $since)) AS ms
          FROM attempts WHERE started_at + limit_ms > $since
        ),
        used_accounts AS MATERIALIZED (
          SELECT id, user_id AS account_id, ms FROM recent_attempts WHERE user_id IS NOT NULL
          UNION
          SELECT ra.id, a.id, ra.ms
          FROM recent_attempts ra JOIN deleted_runs l ON l.run_id=ra.run_id JOIN users a ON a.github_id=l.github_id
        ),
        used_by_account AS MATERIALIZED (
          SELECT account_id, SUM(ms) AS used_ms FROM used_accounts GROUP BY account_id
        ),`
      : "";
    const held = checkHeld
      ? `held_sources AS MATERIALIZED (
          SELECT oo.run_id, COALESCE(oo.payer, oo.run_user) AS account_id,
            MAX(0, COALESCE(oo.timeout_sec,300)*1000 - oo.elapsed_ms) AS ms,
            CASE WHEN oo.source='job' THEN 1 ELSE 0 END AS is_job
          FROM open_orders oo WHERE COALESCE(oo.payer, oo.run_user) IS NOT NULL
          UNION
          SELECT oo.run_id, a.id, MAX(0, COALESCE(oo.timeout_sec,300)*1000 - oo.elapsed_ms),
            CASE WHEN oo.source='job' THEN 1 ELSE 0 END
          FROM open_orders oo JOIN deleted_runs l ON l.run_id=oo.run_id JOIN users a ON a.github_id=l.github_id
        ),
        held_by_account AS MATERIALIZED (
          SELECT account_id, SUM(ms) AS held_ms, MAX(is_job) AS has_open_job
          FROM held_sources WHERE account_id IS NOT NULL GROUP BY account_id
        ),`
      : "";
    const balances = needBalance
      ? `balances AS MATERIALIZED (
          SELECT q.user_id, ${balanceSql("q.user_id")} AS balance
          FROM counts q WHERE ${canStartWithoutCredit.replace(/\bc\./g, "q.")}
        ),`
      : "";
    // Accounts take turns by their last order, not their last start: an order that never got a machine was a turn too. An order
    // that ended over a day ago no longer counts, so only recent rows are read.
    const lastOrders = `last_orders AS MATERIALIZED (
          SELECT account, MAX(at) AS at FROM (
            SELECT COALESCE(o.payer,q.user_id) AS account, o.requested_at AS at FROM sponsor_orders o JOIN runs q ON q.id=o.run_id
            WHERE o.requested_at IS NOT NULL AND o.finished_at IS NULL
            UNION ALL
            SELECT COALESCE(o.payer,q.user_id), o.requested_at FROM sponsor_orders o JOIN runs q ON q.id=o.run_id
            WHERE o.requested_at IS NOT NULL AND o.finished_at > $since
          ) WHERE account IS NOT NULL GROUP BY account
        ),`;
    const sql = `WITH waiting AS MATERIALIZED (
        SELECT r.id, r.user_id, r.source, r.created_at, j.plan_id, j.workflow_file, j.needs, j.needs_state, j.run_id IS NOT NULL AS has_job
        FROM runs r JOIN repos p ON p.id=r.repo_id AND p.enabled=1 AND p.full_name=r.repo
        LEFT JOIN sponsor_orders o ON o.run_id=r.id LEFT JOIN run_jobs j ON j.run_id=r.id
        WHERE r.status='queued' AND ${DISPATCHED} AND r.user_id IS NOT NULL AND o.requested_at IS NULL
      ),
      -- 지금 점유한 실행: 실행 중인 run 과 발주했지만 끝나지 않은 주문. 다른 계정의 job 을 도는 러너는 러너 주인(payer)의 자리를 쓴다.
      active_sources AS MATERIALIZED (
        SELECT x.id, x.user_id, x.source, COALESCE(a.payer, x.user_id) AS account
        FROM sponsor_orders a JOIN runs x ON x.id=a.run_id
        WHERE a.requested_at IS NOT NULL AND a.finished_at IS NULL AND x.source IS NOT 'jit'
        UNION
        SELECT x.id, x.user_id, x.source, COALESCE(a.payer, x.user_id) AS account
        FROM runs x LEFT JOIN sponsor_orders a ON a.run_id=x.id WHERE x.status='running' AND x.source IS NOT 'plan' AND x.source IS NOT 'jit'
      ),
      active_counts AS MATERIALIZED (
        SELECT account, COUNT(*) AS active,
          SUM(CASE WHEN source IS NOT 'job' THEN 1 ELSE 0 END) AS non_job_active,
          SUM(CASE WHEN source='job' THEN 1 ELSE 0 END) AS active_jobs
        FROM active_sources WHERE account IS NOT NULL GROUP BY account
      ),
      ${openOrders}
      ${openCompute}
      ${held}
      counts AS MATERIALIZED (
        SELECT w.user_id,
          COALESCE(ac.active,0) AS active,
          COALESCE(ac.non_job_active,0) AS non_job_active,
          COALESCE(ac.active_jobs,0) AS active_jobs,
          ${this.store.userConcurrencySql("w.user_id")} AS user_limit,
          ${this.store.jobConcurrencySql("w.user_id")} AS job_limit
          ${finite ? ", COALESCE(ob.open_ms,0) AS open_ms, COALESCE(ub.used_ms,0) AS used_ms" : ""}
          ${checkHeld ? ", COALESCE(hb.held_ms,0) AS held_ms, COALESCE(hb.has_open_job,0) AS has_open_job" : ""}
        FROM (SELECT DISTINCT user_id FROM waiting) w
        LEFT JOIN active_counts ac ON ac.account=w.user_id
        ${finite ? "LEFT JOIN open_by_account ob ON ob.account_id=w.user_id LEFT JOIN used_by_account ub ON ub.account_id=w.user_id" : ""}
        ${checkHeld ? "LEFT JOIN held_by_account hb ON hb.account_id=w.user_id" : ""}
      ),
      ${balances}
      ${lastOrders}
      accounts AS MATERIALIZED (
        SELECT c.user_id, ${needBalance ? "b.balance" : "0"} AS balance, c.${busy} AS busy,
          lo.at AS last_order,
          (${creditOk} AND ${computeOk} AND c.active < c.job_limit${jobHeldOk}) AS can_job,
          (${creditOk} AND ${computeOk} AND ${nonJobOk}${nonJobHeldOk}) AS can_nonjob
        FROM counts c ${needBalance ? "LEFT JOIN balances b ON b.user_id=c.user_id" : ""} LEFT JOIN last_orders lo ON lo.account=c.user_id
      )
      SELECT w.id
      FROM waiting w JOIN accounts a ON a.user_id=w.user_id
      WHERE CASE WHEN w.source='job' THEN
            CASE WHEN w.has_job AND a.can_job AND (w.needs='[]' OR w.needs_state='ready') THEN 1 ELSE 0 END
          ELSE a.can_nonjob END
      ORDER BY ${needBalance ? "a.balance <= $back, " : ""}a.busy, a.last_order, w.created_at, w.id LIMIT 1`;
    const picked = this.db.query<{ id: string }, { refuse: number; back: number; now: number; since: number; budgetMs?: number }>(sql)
      .get({
        refuse, back: backOfQueue, now, since: now - DAY_MS,
        ...(finite ? { budgetMs: this.store.computeBudgetMs } : {}),
      });
    if (!picked) return null;
    return this.db.query<Ticket, [string]>(`${JOIN} WHERE r.id=?`).get(picked.id) ?? null;
  }

  /** Ends the runs that waited too long. Read again inside the write lock: another server may just have ordered one of them. */
  closeOverdue() {
    if (this.overdue().length === 0) return;
    this.db.transaction(() => {
      for (const t of this.overdue()) {
        this.finish(t, "error", "This run waited in line for a day.", this.now(), false, null, { reason: "waited-too-long" });
      }
    }).immediate();
  }

  /** Runs that waited in line for MAX_WAIT_MS and were never ordered, oldest first. */
  private overdue(): Ticket[] {
    return this.db.query<Ticket, [number]>(`${JOIN} WHERE r.status='queued' AND o.requested_at IS NULL
      AND ${DISPATCHED} AND r.created_at<=? ORDER BY r.created_at LIMIT 100`).all(this.now() - MAX_WAIT_MS);
  }

  /** Keeps why the run is not ordered yet. Returns whether that is news. */
  waits(ticket: Ticket, reason: WaitReason): boolean {
    return this.db.query(`INSERT INTO sponsor_orders(run_id,state,capacity_limited) VALUES (?1,'waiting',?2)
      ON CONFLICT(run_id) DO UPDATE SET capacity_limited=?2 WHERE requested_at IS NULL AND finished_at IS NULL AND capacity_limited<>?2`).run(ticket.id, reason).changes > 0;
  }

  /** Reserves one paid lane and returns its job seconds plus the bigger-runner label chosen for it (empty when none). */
  reserve(ticket: Ticket, policy: SpendPolicy, rateUusdPerSec: number, biggerLabel: string | null = null, visibility: Visibility = "unknown"): { seconds: number; runnerLabel: string } | null {
    return this.db.transaction(() => {
      // 레인 여유·순서·사용자 한도·일일 상한을 한 즉시 트랜잭션 안에서 함께 본다. 동시에 들어온 틱 둘이 같은 자리를 잡을 수 없다.
      if (machineStarting(this.db, "label")) return null;
      const next = this.next();
      if (this.pending().length >= this.lanes || next?.id !== ticket.id) return null;
      const now = this.now();
      const open = Number.isFinite(this.store.computeBudgetMs)
        ? this.db.query<{ ms: number }, { user: number; now: number }>(`SELECT ${this.store.openComputeSql("$user")} AS ms`)
          .get({ user: ticket.user_id, now })!.ms
        : 0;
      const seconds = Math.min(this.store.remainingComputeSec(ticket.user_id, open), this.store.jobTimeoutSec);
      const reserved = reservation(seconds, rateUusdPerSec);
      if (dailySpend(this.db, now) + reserved > policy.daily) {
        if (this.waits(ticket, WAITS.limit)) console.error("OpenCI: the daily spending limit is reached, so new orders wait");
        return null;
      }
      if (seconds < 1) {
        this.finish(ticket, "error", "Daily compute limit reached.");
        return null;
      }
      // 큰 러너 선호(단일 실행은 저장소, 작업 실행은 그 작업)나 작업 재시도를 예약 트랜잭션 안에서 읽어, 저장하는 bigger 와 실제로 보내는 라벨이 어긋나지 않게 한다.
      // 큰 러너는 몇 대뿐이므로 한 작업이 모자랐다고 같은 저장소의 다른 작업까지 보내지 않는다.
      const bigger = next.source === "job"
        ? (next.attempt ?? 0) > 1 || this.jobNeedsBigger(next)
        : this.needsBigger(next.repo_id);
      const runnerLabel = biggerLabel && bigger ? biggerLabel : "";
      // Only a job confirmed to be public may show in the public activity list before refresh() has checked it.
      const publicUntil = visibility === "public" ? now + 90_000 : visibility === "private" ? REFUSED : UNANSWERED;
      this.db.query(`INSERT INTO sponsor_orders(run_id,state,requested_at,reserved,timeout_sec,public_until,bigger,not_public)
        VALUES (?,'dispatching',?,?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET
        state='dispatching',capacity_limited=0,requested_at=excluded.requested_at,reserved=excluded.reserved,
        timeout_sec=excluded.timeout_sec,public_until=excluded.public_until,bigger=excluded.bigger,not_public=excluded.not_public`).run(ticket.id, now, reserved, seconds, publicUntil, Number(runnerLabel !== ""), Number(visibility !== "public"));
      return { seconds, runnerLabel };
    }).immediate();
  }

  // 같은 저장소+커밋+작업 키가 이미 attempt > 1 로 다시 넣어진 적이 있는지(이전 계획 포함).
  jobRetried(t: Pick<Ticket, "job_key" | "repo_id" | "sha">): boolean {
    if (!t.job_key) return false;
    return this.db.query("SELECT 1 FROM run_jobs x JOIN runs xr ON xr.id=x.run_id WHERE x.job_key=? AND x.attempt>1 AND xr.repo_id=? AND xr.sha=? LIMIT 1")
      .get(t.job_key, t.repo_id, t.sha) !== null;
  }

  /** This job, in any commit of its repository, was too big for a normal runner before, so it asks for a bigger one at once. */
  jobNeedsBigger(t: Pick<Ticket, "job_key" | "repo_id">): boolean {
    if (!t.job_key) return false;
    return this.db.query(`SELECT 1 FROM run_jobs x JOIN runs xr ON xr.id=x.run_id LEFT JOIN sponsor_orders xo ON xo.run_id=x.run_id
      WHERE x.job_key=? AND xr.repo_id=? AND (x.attempt>1 OR xo.close_reason IN ('disk','memory')) LIMIT 1`).get(t.job_key, t.repo_id) !== null;
  }

  // 발주를 보내지 않은 것이 확실할 때만 예약을 되돌린다. run 은 대기열에 남고 정지 스위치가 풀린 뒤 다음 틱에 다시 발주된다.
  release(id: string) {
    this.db.query(`UPDATE sponsor_orders SET state='waiting',requested_at=NULL,reserved=0,timeout_sec=NULL,public_until=0,capacity_limited=0,bigger=0,not_public=0
      WHERE run_id=? AND state='dispatching' AND requested_at IS NOT NULL AND finished_at IS NULL
      AND gh_run IS NULL AND gh_job IS NULL AND order_id IS NULL`).run(id);
  }

  // 발주 POST 직전에 run 이 아직 대기 중인지 다시 읽는다. 취소된 run 에는 유료 발주를 보내지 않는다.
  queued(id: string): boolean {
    return this.db.query<{ queued: number }, [string]>("SELECT 1 queued FROM runs WHERE id=? AND status='queued' AND (source IS NULL OR source='job')").get(id) !== null;
  }

  // Once an order is closed, its result and charge are final; a late second instance must not rewrite them.
  private closed(runId: string): boolean {
    const row = this.db.query<{ finished_at: number | null }, [string]>("SELECT finished_at FROM sponsor_orders WHERE run_id=?").get(runId);
    return row !== null && row.finished_at !== null;
  }

  recordWorkflow(id: string, run: number, job: number | null) {
    this.db.query("UPDATE sponsor_orders SET gh_run=?,gh_job=COALESCE(?,gh_job) WHERE run_id=? AND finished_at IS NULL").run(run, job, id);
  }

  observe(t: Ticket, j: SponsorJob) {
    this.db.transaction(() => {
      const row = this.db.query<{ state: string; started_at: number | null; seconds: number | null; charged_uusd: number | null; ended_at: number | null; finished_at: number | null }, [string]>(
        "SELECT state,started_at,seconds,charged_uusd,ended_at,finished_at FROM sponsor_orders WHERE run_id=?").get(t.id);
      if (!row || row.finished_at !== null) return;
      const now = this.now();
      const started = j.start && j.start <= now ? j.start : null;
      const ended = j.end && started ? j.end : null;
      // A final failure before any runner started is a confirmed zero-cost placement failure.
      const settled = ended !== null || (!started && (j.state === "failed" || j.state === "refused"));
      // sponsor may first give a job the machine of another one and correct it later. A different start is that correction,
      // and everything read from the wrong machine is replaced, whichever of the two ended first.
      const corrected = started !== null && row.started_at !== null && started !== row.started_at;
      // Once a settled observation is recorded, a stale one (no end, or an older end) must not lower seconds or the charge
      // or bring back a running state. A settled observation with a same or newer end is a provider correction and replaces it.
      const settledRow = row.charged_uusd !== null || row.ended_at !== null || ["done", "failed", "refused"].includes(row.state);
      if (settledRow) {
        if (!corrected && (!settled || ended === null || (row.ended_at !== null && ended < row.ended_at))) return;
      } else if (!settled) {
        // Before any settled observation, an older running snapshot must not move a running order backwards.
        if (row.started_at !== null && started === null) return;
        if (!corrected && row.seconds !== null && j.seconds < row.seconds) return;
      }
      this.db.query(`UPDATE sponsor_orders SET order_id=?,state=?,runner=COALESCE(?,runner),
        started_at=COALESCE(?,started_at),seconds=?,charged_uusd=?,seller_uusd=?,
        ended_at=CASE WHEN ? THEN ? ELSE COALESCE(?,ended_at) END,capacity_limited=?,last_seen=? WHERE run_id=?`).run(
        String(j.id), started && !ended ? "running" : j.state, j.runner, started, j.seconds,
        settled ? j.charged : null, settled ? j.seller : null, corrected ? 1 : 0, ended, ended, j.waiting ?? 0, now, t.id);
      if (!started) return;
      // The order was held at the highest price; the machine that runs it has its own. The charge replaces both at the end.
      // Until something is charged, the listing's price is all we have, and it may have dropped after the start: only raise.
      if (j.rate !== null) {
        this.db.query("UPDATE sponsor_orders SET reserved=CASE WHEN ?1>0 THEN ?2 ELSE MAX(reserved,?2) END WHERE run_id=?3")
          .run(j.charged, reservation(t.timeout_sec ?? 300, j.rate), t.id);
      }
      const updated = this.db.query(`UPDATE runs SET status='running',started_at=?,attempts=attempts+1
        WHERE id=? AND status='queued'`).run(started, t.id);
      if (updated.changes) {
        this.db.query("INSERT INTO attempts(run_id,user_id,started_at,limit_ms) VALUES (?,?,?,?)")
          .run(t.id, t.user_id, started, (t.timeout_sec ?? 300) * 1000);
      } else if (corrected) {
        this.db.query("UPDATE runs SET started_at=? WHERE id=? AND status='running'").run(started, t.id);
        this.db.query("UPDATE attempts SET started_at=? WHERE run_id=? AND ended_at IS NULL").run(started, t.id);
      }
    }).immediate();
  }

  // testsRan: 러너가 테스트 판정(passed/failed 보고)을 냈는지. error로 끝나도 이 실행의 초는 사용자 몫이다. 메모리·디스크 부족은 판정이 아니므로 청구하지 않는다.
  // scope: 이 실행이 돌린 범위. 가리고 자른 로그 뒤에 붙인다. 통과·실패일 때만 붙인다: error 는 로그의 마지막 러너 메모를 이유로 보여 준다.
  // more.reason: 러너가 오류를 알린 것이 아닌데 error 로 닫는 이유. 화면과 체크는 로그가 아니라 이 코드의 말을 보여 준다.
  // more.tests: 작업 실행이면 run_jobs.tests 에 같은 트랜잭션으로 남긴다.
  finish(t: Ticket, status: EndStatus, log: string, end = this.now(), testsRan = false, scope?: RunScope | null, more: FinishMore = {}): number {
    return this.db.transaction(() => {
      if (this.closed(t.id)) return 0;
      const kept = sanitizeLog(log, []);
      const stored = status === "passed" || status === "failed" ? withScope(kept, scope) : kept;
      const meta = deriveRunMeta(status, stored);
      const updated = this.db.query(`UPDATE runs SET status=?,finished_at=?,log=?,no_tests=?,coverage_json=?,error_reason=?,disk_shortage=?,meta_ready=1 WHERE id=? AND status IN ('queued','running')`)
        .run(status, end, stored, meta.noTests, meta.coverageJson, meta.errorReason, meta.diskShortage, t.id);
      // bun:sqlite 1.4.0 counts AFTER UPDATE trigger rows in .changes; runs.id is primary key so > 0 means this run updated.
      const won = updated.changes > 0;
      // A run that was cancelled before keeps that end, so it gets no reason either.
      const known = won && (status === "error" || (status === "cancelled" && isNotStarted(more.reason)));
      const reason = known ? more.reason ?? null : null;
      // A run can end before it is ordered; its reason needs the row.
      if (reason !== null) this.db.query("INSERT INTO sponsor_orders(run_id,state) VALUES (?,'waiting') ON CONFLICT(run_id) DO NOTHING").run(t.id);
      this.db.query(`UPDATE sponsor_orders SET state='closed',finished_at=?,capacity_limited=0,tests_ran=MAX(tests_ran,?),neutral_reason=CASE WHEN ? THEN ? ELSE neutral_reason END,close_reason=? WHERE run_id=?`)
        .run(end, testsRan ? 1 : 0, won ? 1 : 0, neutralReason(status, scope), reason, t.id);
      if (won && more.shortage !== undefined) {
        const billed = !this.store.shortageFree(t.user_id, end);
        this.db.query("UPDATE sponsor_orders SET shortage=1,disk_billed=?,seconds=MAX(COALESCE(seconds,0),CASE WHEN COALESCE(seconds,0)=0 OR ended_at IS NULL THEN ? ELSE 0 END) WHERE run_id=?").run(Number(billed), more.shortage, t.id);
      }
      if (won && t.source === "job" && more.tests !== undefined) {
        this.db.query("UPDATE run_jobs SET tests=? WHERE run_id=?").run(more.tests, t.id);
      }
      if (t.user_id !== null) syncDirtyBalances(this.db, t.user_id);
      return won ? 1 : 0;
    }).immediate();
  }

  /**
   * Ends a run whose job ran although no order of ours was ever matched to it: GitHub gave it to another order's runner. Nothing
   * is charged, so the reservation is given back, and a closed order stays closed when one turns up later. What the runner cost is
   * on the order that started it, which keeps its own charge or reservation. Cancelling runs to free their runners must not become
   * a way to run for free: an account is shown only a few such results a day (Store.unmatchedResultAllowed), and the time still
   * counts toward its daily compute limit.
   */
  finishUnmatched(t: Ticket, status: EndStatus, log: string, ran: { start: number; end: number }, testsRan: boolean, scope?: RunScope | null, more: FinishMore = {}): number {
    return this.db.transaction(() => {
      if (this.closed(t.id)) return 0;
      // Another server may have matched an order since `t` was read: then that order settles the run, and its time is counted already.
      if (this.db.query("SELECT 1 FROM sponsor_orders WHERE run_id=? AND order_id IS NOT NULL").get(t.id)) return 0;
      // Also for a run cancelled after its job had finished: the time was used all the same. A run's time is counted once.
      this.db.query(`INSERT INTO attempts(run_id,user_id,started_at,limit_ms,ended_at)
        SELECT ?1,?2,?3,?4,?5 WHERE NOT EXISTS (SELECT 1 FROM attempts WHERE run_id=?1)`)
        .run(t.id, t.user_id, ran.start, (t.timeout_sec ?? 300) * 1000, ran.end);
      this.db.query("UPDATE sponsor_orders SET charged_uusd=0 WHERE run_id=?").run(t.id);
      const result = status === "passed" || status === "failed";
      if (result && !this.store.unmatchedResultAllowed(t.user_id)) return this.finish(t, "error", UNMATCHED_LOG, this.now(), testsRan, null, more);
      return this.finish(t, status, log, this.now(), testsRan, scope, more);
    }).immediate();
  }

  /** An earlier run of this repository ran out of disk, so its next ones ask for a bigger runner at once. */
  needsBigger(repoId: number): boolean {
    return this.db.query("SELECT 1 FROM sponsor_orders o CROSS JOIN runs r ON r.id=o.run_id WHERE o.needs_bigger=1 AND r.repo_id=? LIMIT 1").get(repoId) !== null;
  }

  /**
   * The first shortage on a normal runner ends as our error (not charged) and the same run is queued once more, which
   * now goes to a bigger runner. Both happen in one transaction. A single run is retried for a disk shortage only, once per
   * repository, whose later single runs then start on the bigger runner; a memory shortage of a single run is not retried.
   * A job run is retried once per repository+commit+job_key for either shortage, and only that job starts on the bigger runner
   * in later commits (jobNeedsBigger). A stale report, a second server, a cancel, a new push, a closed PR, a disabled
   * repository or a deleted account cannot add another retry. Returns true when the retry run was queued.
   */
  retryBigger(t: Ticket, log: string, end: number, kind: "disk" | "memory" = "disk", ranSec = 0): boolean {
    return this.db.transaction(() => {
      const run = this.db.query<{ repo_id: number; sha: string; source: string | null; attempt: number | null; job_key: string | null; bigger: number | null }, [string]>(
        `SELECT r.repo_id, r.sha, r.source, j.attempt, j.job_key, o.bigger
         FROM runs r LEFT JOIN run_jobs j ON j.run_id=r.id LEFT JOIN sponsor_orders o ON o.run_id=r.id
         WHERE r.id=? AND r.status IN ('queued','running')`).get(t.id);
      if (!run) return false;
      const job = run.source === "job";
      if (kind === "memory" && !job) return false;
      if (job) {
        if (run.attempt !== 1 || run.bigger === 1 || !run.job_key) return false;
        if (this.jobRetried(run)) return false;
      } else if (this.needsBigger(run.repo_id)) {
        return false;
      }
      const prs = this.db.query<{ pr: number }, [string]>("SELECT pr FROM run_prs WHERE run_id=?").all(t.id);
      if (this.finish(t, "error", log, end, false, null, { shortage: ranSec, ...(job ? { reason: kind } : {}) }) === 0) return false;
      if (!job) this.db.query("UPDATE sponsor_orders SET needs_bigger=1 WHERE run_id=?").run(t.id);
      this.copyRetry(t, job, prs);
      return true;
    }).immediate();
  }

  /**
   * Cancels a run that never got a machine and queues the same commit once more. The caller has seen its workflow run end without
   * running the job, so the two can never both run, and a run without seconds is not charged. A new head, a closed pull request and
   * a disabled repository cancel a queued run, so one that is still queued is still wanted. False: the commit had its second chance.
   */
  retryUnstarted(t: Ticket, log: string): boolean {
    return this.db.transaction(() => {
      const run = this.db.query<{ repo_id: number; sha: string }, [string]>("SELECT repo_id, sha FROM runs WHERE id=? AND status='queued' AND source IS NULL").get(t.id);
      if (!run || this.db.query("SELECT 1 FROM runs r JOIN sponsor_orders o ON o.run_id=r.id WHERE r.repo_id=? AND r.sha=? AND o.close_reason='requeued'").get(run.repo_id, run.sha)) return false;
      const prs = this.db.query<{ pr: number }, [string]>("SELECT pr FROM run_prs WHERE run_id=?").all(t.id);
      if (this.finish(t, "cancelled", log, this.now(), false, null, { reason: "requeued" }) === 0) return false;
      this.copyRetry(t, false, prs);
      return true;
    }).immediate();
  }

  // 같은 트랜잭션에서 정산한 실행의 재시도 실행을 복사해 넣는다(작업 실행이면 run_jobs 도 attempt=2 로).
  private copyRetry(t: Ticket, job: boolean, prs: { pr: number }[]): void {
    const id = crypto.randomUUID();
    this.db.query(`INSERT INTO runs(id,repo_id,repo,sha,ref,pr,user_id,status,created_at,command,source)
      SELECT ?,repo_id,repo,sha,ref,pr,user_id,'queued',?,command,source FROM runs WHERE id=?`).run(id, this.now(), t.id);
    for (const { pr } of prs) this.db.query("INSERT INTO run_prs(run_id,pr) VALUES (?,?)").run(id, pr);
    if (job) {
      this.db.query(`INSERT INTO run_jobs(run_id,plan_id,workflow_file,job_id,matrix,name,needs,skip_reason,job_key,attempt,event,tests)
        SELECT ?,plan_id,workflow_file,job_id,matrix,name,needs,NULL,job_key,2,event,NULL FROM run_jobs WHERE run_id=?`).run(id, t.id);
    }
  }

  /** Data needed to dispatch one job run: workflow file, job id, matrix and event, from the run's job and plan. */
  jobDispatch(id: string) {
    return this.db.query<{ workflow_file: string; job_id: string; matrix: string; event: string; attempt: number; job_key: string; action: string | null; head_ref: string | null; base_ref: string | null }, [string]>(
      `SELECT j.workflow_file,j.job_id,j.matrix,j.event,j.attempt,j.job_key,p.action,p.head_ref,p.base_ref
       FROM run_jobs j JOIN commit_plans p ON p.id=j.plan_id WHERE j.run_id=?`).get(id) ?? null;
  }

  /**
   * Queued job runs whose needs can no longer pass become not-run: status='error' with run_jobs.skip_reason, no order
   * and no charge. NULL needs_state rows are checked in bounded batches; ready/waiting outcomes are stored, and the next
   * call continues with what changed (a job run ended, a new attempt arrived) without rechecking stored rows.
   */
  closeBlocked(): number {
    const selectCandidates = this.db.query<{ run_id: string; deps: number }, [number]>(`
      SELECT j.run_id,
        CASE WHEN json_valid(j.needs) AND json_type(j.needs)='array' THEN json_array_length(j.needs) ELSE 1 END AS deps
      FROM run_jobs j JOIN runs r ON r.id=j.run_id
      LEFT JOIN sponsor_orders o ON o.run_id=r.id
      WHERE j.needs_state IS NULL AND j.needs <> '[]'
        AND r.status='queued' AND r.source='job' AND o.requested_at IS NULL
      LIMIT ?`);
    if (selectCandidates.all(NEEDS_CANDIDATE_LIMIT).length === 0) return 0;
    const selectDeps = this.db.query<{ run_id: string; key: number; type: string | null; need: string | null; dep_status: string | null; dep_skip: string | null }, [string]>(
      `SELECT j.run_id, n.key AS key, n.type AS type, CASE WHEN n.type='text' THEN n.value END AS need,
         dr.status AS dep_status, d.skip_reason AS dep_skip
       FROM json_each(?) b JOIN run_jobs j ON j.run_id=b.value JOIN ${NEEDS("j")}`);
    const mark = this.db.query("UPDATE run_jobs SET needs_state=? WHERE needs_state IS NULL AND run_id IN (SELECT value FROM json_each(?))");
    return this.db.transaction(() => {
      let changed = 0;
      let spent = 0;
      let checkedRows = 0;
      for (;;) {
        if (spent >= NEEDS_WORK_BUDGET || checkedRows >= NEEDS_ROW_BUDGET) break;
        const remainingDeps = NEEDS_WORK_BUDGET - spent;
        const remainingRows = NEEDS_ROW_BUDGET - checkedRows;
        const first = selectCandidates.all(1)[0];
        if (!first) break;
        const firstDeps = Math.max(1, Number(first.deps) || 1);
        const rowLimit = Math.max(1, Math.min(NEEDS_CANDIDATE_LIMIT, remainingRows, Math.ceil(remainingDeps / firstDeps)));
        const candidates = selectCandidates.all(rowLimit);
        const batch: string[] = [];
        let batchDeps = 0;
        for (const candidate of candidates) {
          const deps = Math.max(1, Number(candidate.deps) || 1);
          if (batch.length > 0 && spent + batchDeps + deps > NEEDS_WORK_BUDGET) break;
          batch.push(candidate.run_id);
          batchDeps += deps;
          if (spent + batchDeps >= NEEDS_WORK_BUDGET) break;
        }
        if (batch.length === 0) break;
        type Check = { blocked: boolean; allPassed: boolean; badKey: number; need: string | null; dep_status: string | null; dep_skip: string | null };
        const checks = new Map<string, Check>();
        for (const runId of batch) checks.set(runId, { blocked: false, allPassed: true, badKey: Number.POSITIVE_INFINITY, need: null, dep_status: null, dep_skip: null });
        for (const row of selectDeps.all(JSON.stringify(batch))) {
          const check = checks.get(row.run_id);
          if (!check) continue;
          const status = row.dep_status;
          const bad = row.type !== "text" || status === null || (status !== "queued" && status !== "running" && status !== "passed");
          if (bad) {
            check.blocked = true;
            check.allPassed = false;
            const key = Number(row.key);
            if (key < check.badKey) {
              check.badKey = key;
              check.need = row.need;
              check.dep_status = row.dep_status;
              check.dep_skip = row.dep_skip;
            }
          } else if (status !== "passed") {
            check.allPassed = false;
          }
        }
        const ready: string[] = [];
        const waiting: string[] = [];
        const blocked: { run_id: string; need: string | null; dep_status: string | null; dep_skip: string | null }[] = [];
        for (const runId of batch) {
          const check = checks.get(runId)!;
          if (check.blocked) blocked.push({ run_id: runId, need: check.need, dep_status: check.dep_status, dep_skip: check.dep_skip });
          else if (check.allPassed) ready.push(runId);
          else waiting.push(runId);
        }
        // Store ready/waiting first; closing a blocked run resets same-plan/workflow waiting rows in the same transaction,
        // so any stale state from this batch is cleared by that trigger and checked again below or on the next tick.
        if (ready.length) mark.run("ready", JSON.stringify(ready));
        if (waiting.length) mark.run("waiting", JSON.stringify(waiting));
        for (const row of blocked) {
          const reason = blockedReason(row.need, row.dep_status, row.dep_skip);
          const updated = this.db.query("UPDATE runs SET status='error', finished_at=?, log=? WHERE id=? AND status='queued'").run(this.now(), reason, row.run_id);
          if (updated.changes) {
            this.db.query("UPDATE run_jobs SET skip_reason=? WHERE run_id=?").run(reason, row.run_id);
            changed += 1;
          }
        }
        spent += batchDeps;
        checkedRows += batch.length;
      }
      return changed;
    }).immediate();
  }

  /** A ready plan with no queued or running job left becomes done so the same commit can be planned again. */
  finishPlans(): number {
    const due = () => this.db.query("SELECT 1 FROM commit_plans WHERE state='ready' AND state IN ('reading','ready')\n      AND NOT EXISTS (SELECT 1 FROM run_jobs j JOIN runs r ON r.id=j.run_id\n                      WHERE j.plan_id=commit_plans.id AND r.status IN ('queued','running')) LIMIT 1").get();
    if (!due()) return 0;
    return this.db.transaction(() => {
      if (!due()) return 0;
      return this.db.query(`UPDATE commit_plans SET state='done' WHERE state='ready' AND state IN ('reading','ready')
        AND NOT EXISTS (SELECT 1 FROM run_jobs j JOIN runs r ON r.id=j.run_id
                        WHERE j.plan_id=commit_plans.id AND r.status IN ('queued','running'))`).run().changes;
    }).immediate();
  }

  /** Started rows that passed their last visibility check (or were just ordered) and expire within 30 s, newest first. */
  recent(limit = 30): Ticket[] {
    // The unary + keeps the planner on sponsor_started, which is already in the wanted order.
    return this.db.query<Ticket, [number, number]>(`${JOIN} JOIN repos p ON p.id=r.repo_id AND p.enabled=1
      WHERE o.started_at IS NOT NULL AND ${DISPATCHED} AND +o.public_until > ${UNANSWERED} AND +o.public_until <= ?
      ORDER BY o.started_at DESC LIMIT ?`).all(this.now() + 30_000, limit);
  }

  /** Hidden rows to check again: half the newest, half a walk through the older ones, so each gets its turn. */
  retries(state: HiddenState, limit: number): Ticket[] {
    const newest = this.hidden(state, null, Math.ceil(limit / 2));
    const last = newest.at(-1);
    if (!last) return [];
    const older = (after: HiddenKey) => this.hidden(state, after, limit - newest.length);
    const saved = this.retryAfter.get(state);
    const resume = saved && (saved.started_at < last.started_at || (saved.started_at === last.started_at && saved.seq < last.seq)) ? saved : last;
    let walk = older(resume);
    if (walk.length === 0 && resume !== last) walk = older(last);
    const end = walk.at(-1);
    if (end) this.retryAfter.set(state, end);
    else this.retryAfter.delete(state);
    return [...newest, ...walk];
  }

  // Hidden rows after the given one, newest first.
  private hidden(state: HiddenState, after: HiddenKey | null, limit: number): (Ticket & HiddenKey)[] {
    const from = after ?? { started_at: Number.MAX_SAFE_INTEGER, seq: 0 };
    return this.db.query<Ticket & HiddenKey, [number, number, number, number]>(`${JOIN.replace("SELECT ", "SELECT o.rowid AS seq,")} JOIN repos p ON p.id=r.repo_id AND p.enabled=1
      WHERE o.public_until=? AND (o.started_at,o.rowid) < (?,?) AND ${DISPATCHED}
      ORDER BY o.started_at DESC,o.rowid DESC LIMIT ?`).all(state, from.started_at, from.seq, limit);
  }

  visibility(id: string, result: "public" | HiddenState) {
    this.db.query("UPDATE sponsor_orders SET public_until=? WHERE run_id=?").run(result === "public" ? this.now() + 90_000 : result, id);
  }
}
