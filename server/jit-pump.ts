import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import type { BackendKind } from "./backend";
import { DEFAULT_JIT_MAX_CONCURRENT_STARTS, DEFAULT_RESTRICTED_PROVIDERS, type Config } from "./config";
import { balanceSql, NO_LIMIT, syncDirtyBalances } from "./credits";
import { dailySpend, repoRestrictedOpen, restrictedStarting } from "./sponsor-ledger";
import { Sponsor, SponsorError, sponsorBase, reservation, spendPolicy, WAITS, type Listing, type PoolKind, type RunnerJob, type SpendPolicy, type WaitReason } from "./sponsor";
import { GitHubError, RepoUnavailableError, type RunnerApps, type RunnerTarget } from "./github";
import { CONSENT_NOTE, JIT_TIMEOUT_SEC, type JitCloseReason, JitStore, MACHINE_LATE_NOTE, outcomeOf, runnerName, runnerSize, tierJitLabels } from "./jit";
import { amountVerdict, ChargeFill } from "./sponsor-charge";
import { SponsorProvider, MultiProviderRouter, runPool, type ComputeProvider, type ProviderCapabilities, type ProviderName } from "./provider";
import { Store } from "./store";
import type { RunStatus } from "./types";
import { HttpVpsAgentClient, VpsBackend } from "./vps-backend";
import { AccountPlans, computeNodeCapacity, VPS_HEARTBEAT_TTL_MS, type PlanTier, type VpsNode, type VpsNodes } from "./vps-store";

const START_WINDOW_MS = 10 * 60_000 + 5_000;
const SYNC_CONCURRENCY = 16;
const LINE_STOPPED_MS = 5 * 60_000;
const RETRY_AFTER_MS = 30_000;
const LISTING_FAILED_MS = 5 * 60_000;
// 시작 응답을 잃어버린 주문을 ref 로 찾아보는 기간. sponsor 시작 요청 제한(75초)보다 길다.
const START_LOST_MS = 180_000;
// How often a start is asked for when sponsor could not carry it out, as many times as it tries an order of its own.
const MAX_LOST_STARTS = 3;
const COMPLETED_WEBHOOK_WAIT_MS = 120_000;
// 활성 job 의 GitHub 상태 대조 간격. GitHub API 한도를 지키면서 취소 감지 지연을 이 간격 안으로 묶는다.
const JOB_RECHECK_MS = 60_000;
// 활성 주문은 한 번에 이만큼씩 키셋(requested_at, id)으로 이어 읽는다. 상한 없이 모든 활성 주문을 동기화한다.
const ACTIVE_PAGE = 100;
type ActiveCursor = { requestedAt: number; id: string };
// 닫힌 run 의 러너 정리도 키셋(finished_at, id) 쪽을 이어 읽는다. 계속 실패하는 앞 쪽이 새 행을 가리지 않는다.
const CLOSED_PAGE = 20;
type ClosedCursor = { finishedAt: number; id: string };
const RUNNER_EXIT_GRACE_MS = 60_000;
const RUNNER_OVERRUN_MS = 60_000;
/** Unstarted JIT orders (job.start === null) are stopped after 10 minutes instead of waiting for the full 3-hour job timeout. */
export const UNSTARTED_JIT_MS = 10 * 60_000;
/** How much longer an unstarted order may wait for GitHub to confirm that another machine can take its job. No other machine starts meanwhile. */
const REPLACE_CONFIRM_MS = 5 * 60_000;
/** A running machine whose GitHub job is still queued after 5 minutes is replaced. */
export const UNPICKED_RUNNING_MS = 5 * 60_000;
// 한도+overrun 을 넘긴 job 에 정지 요청을 보내는 최대 횟수(접수된 요청만 센다)와 요청 사이 간격. 그래도 provider 가 running 이면 정산한다.
const MAX_OVERRUN_STOPS = 2;
/** Cap consecutive failed stopRunnerJob calls so an unresponsive provider cannot deadlock machineStarting forever. */
const MAX_STOP_FAILURES = 5;
const OVERRUN_STOP_RETRY_MS = 60_000;
const OVERRUN_NOTE = "The OpenCI runner exceeded the job timeout.";
const UNSTARTED_NOTE = "The OpenCI runner did not start in time.";
const UNTAKEN_NOTE = "The machines OpenCI ordered stopped before they took the job. No credits were charged. Cancel this job on GitHub and run it again.";
const SIZE_NOTE = "no runner of this size: no OpenCI runner of this size is online right now. Try again later; no credits were charged.";
const ACCESS_NOTE = "OpenCI Runners cannot register a runner for this organization. Check that the app is installed on the organization with the Self-hosted runners permission and includes this repository.";
const PERSONAL_ACCESS_NOTE = "OpenCI cannot register a runner for this repository. Check that the OpenCI app for personal accounts is installed for it with the permissions it asks for.";
const NOT_ADMIN_NOTE = "The GitHub account that connected this repository to OpenCI is not an admin of it, so no runner was started. An admin of the repository has to install the OpenCI app for personal accounts. No credits were charged.";

type JitOrderRow = { state: string; started_at: number | null; seconds: number | null; ended_at: number | null; finished_at: number | null; close_reason: string | null; tests_ran: number; run_status: RunStatus; run_started: number | null; run_finished: number | null; account: number | null };
type JitSnapshot = { started: number | null; settled: boolean; ended: number | null; seconds: number };

export type JitTicket = {
  id: string;
  repo: string;
  repo_id: number;
  user_id: number | null;
  status: RunStatus;
  label: string;
  gh_install: number | null;
  gh_personal: number;
  gh_job_id: number | null;
  created_at: number;
  run_finished: number | null;
  is_private: number;
  requested_at: number | null;
  started_at?: number | null;
  ref_run: string | null;
  order_id: string | null;
  gh_runner: number | null;
  close_reason: string | null;
  provider?: string | null;
  listing?: string | null;
  pool?: PoolKind | null;
  backend: BackendKind;
  vps_node: string | null;
  order_timeout_sec: number | null;
  vps_rate_uusd_per_sec: number | null;
  plan_tier: PlanTier;
  repo_concurrency: number;
  max_timeout_sec: number;
  daily_budget_uusd: number | null;
  plan_rate_uusd_per_sec: number;
};

const JOIN = `SELECT r.id,r.repo,r.repo_id,r.user_id,r.status,r.runner_label AS label,r.gh_install,r.gh_personal,r.gh_job_id,r.created_at,r.finished_at AS run_finished,
  r.is_private,
  o.requested_at,o.started_at,o.ref_run,o.order_id,o.gh_runner,o.close_reason,o.provider,o.listing,o.pool,
  COALESCE(o.backend,'sponsor') AS backend,o.vps_node,o.timeout_sec AS order_timeout_sec,o.vps_rate_uusd_per_sec,
  COALESCE(ap.tier,'free') AS plan_tier,
  COALESCE(ap.repo_concurrency,1) AS repo_concurrency,
  CASE WHEN COALESCE(ap.tier,'free')='paid' THEN COALESCE(ap.max_timeout_sec,${JIT_TIMEOUT_SEC}) ELSE MIN(COALESCE(ap.max_timeout_sec,${JIT_TIMEOUT_SEC}),${JIT_TIMEOUT_SEC}) END AS max_timeout_sec,
  ap.daily_budget_uusd,
  COALESCE(ap.rate_uusd_per_sec,0) AS plan_rate_uusd_per_sec
  FROM runs r LEFT JOIN sponsor_orders o ON o.run_id=r.id LEFT JOIN account_plans ap ON ap.user_id=r.user_id`;

// 유료 VPS 플랜의 저장소별 동시성 제한(무료 티어는 항상 1, C-1).
const REPO_HAS_ROOM = `(SELECT COUNT(*) FROM sponsor_orders o2 JOIN runs r2 ON r2.id=o2.run_id
  WHERE o2.finished_at IS NULL AND o2.requested_at IS NOT NULL AND r2.source='jit' AND r2.repo_id=r.repo_id) < (CASE WHEN COALESCE(ap.tier, 'free') = 'paid' THEN COALESCE(ap.repo_concurrency, 1) ELSE 1 END)`;

// 무료 Sponsor 계정의 열린 JIT 주문 수: applyTransfer(keepPayer)로 A의 러너가 B의 job 을 집어도
// payer(A)와 run 소유자(B) 양쪽 모두에 대해 run 당 1회 카운트한다(Review #682 #2). 유료 VPS 주문은 제외한다.
const accountOpenSql = (userCol: string) => `(SELECT COUNT(*) FROM sponsor_orders o2 JOIN runs r2 ON r2.id=o2.run_id
  WHERE o2.backend='sponsor' AND o2.finished_at IS NULL AND o2.requested_at IS NOT NULL AND r2.source='jit'
    AND (o2.payer = ${userCol} OR r2.user_id = ${userCol}
      OR o2.run_id IN (SELECT l.run_id FROM deleted_runs l JOIN users a ON a.github_id=l.github_id WHERE a.id=${userCol})))`;

// 제한 풀(provider-a 등)에서는 저장소당 동시 1대만 허용한다. 자유 풀(VPS)은 이 제약을 받지 않는다.
const REPO_RESTRICTED_IDLE_FROM_OPEN = `NOT EXISTS (SELECT 1 FROM open_orders rr WHERE rr.repo_id=r.repo_id AND rr.source='jit' AND rr.pool='restricted')`;

// 열린 Sponsor 주문을 1회만 집계해 계정별 동시 JIT 수(open_jit: payer+run소유자 모두, run당 1회)와 보류 시간(held_ms: payer만)을 O(O)로 계산한다.
// CAST(owner_id AS INTEGER) 로 affinity 를 INTEGER 로 맞춰 SQLite 가 자동 커버링 인덱스를 생성하게 하고,
// deleted_runs·users 는 CROSS JOIN 으로 조인 순서를 고정해 ANALYZE 이후에도 users 풀스캔을 방지한다.
const OPEN_ORDERS_CTE = `WITH open_orders AS MATERIALIZED (
  SELECT o2.run_id, q.source, q.repo_id, o2.pool,
    COALESCE(o2.payer, q.user_id) AS bill_user,
    q.user_id AS run_user,
    MAX(0, COALESCE(o2.timeout_sec, 300) * 1000 - CASE WHEN q.source = 'jit' THEN COALESCE(o2.seconds, 0) * 1000
      ELSE COALESCE((SELECT MIN($now, t.started_at + t.limit_ms) - t.started_at FROM attempts t WHERE t.run_id = o2.run_id), 0) END) AS held_ms
  FROM sponsor_orders o2 JOIN runs q ON q.id = o2.run_id
  WHERE o2.backend = 'sponsor' AND o2.finished_at IS NULL AND o2.requested_at IS NOT NULL
),
open_jit_by_user AS MATERIALIZED (
  SELECT CAST(owner_id AS INTEGER) AS user_id, COUNT(*) AS open_jit
  FROM (
    SELECT bill_user AS owner_id, run_id FROM open_orders WHERE source = 'jit' AND bill_user IS NOT NULL
    UNION
    SELECT run_user AS owner_id, run_id FROM open_orders WHERE source = 'jit' AND run_user IS NOT NULL
    UNION
    SELECT a.id AS owner_id, oo.run_id
    FROM open_orders oo
    CROSS JOIN deleted_runs l ON l.run_id = oo.run_id
    CROSS JOIN users a ON a.github_id = l.github_id
    WHERE oo.source = 'jit'
  )
  GROUP BY CAST(owner_id AS INTEGER)
),
open_held_by_user AS MATERIALIZED (
  SELECT CAST(owner_id AS INTEGER) AS user_id, SUM(held_ms) AS held_ms
  FROM (
    SELECT bill_user AS owner_id, run_id, held_ms FROM open_orders WHERE bill_user IS NOT NULL
    UNION
    SELECT a.id AS owner_id, oo.run_id, oo.held_ms
    FROM open_orders oo
    CROSS JOIN deleted_runs l ON l.run_id = oo.run_id
    CROSS JOIN users a ON a.github_id = l.github_id
  )
  GROUP BY CAST(owner_id AS INTEGER)
)`;

export type ReserveOptions = {
  provider?: ProviderName;
  listing?: string;
  pool?: PoolKind;
  onlyRestricted?: boolean;
  meteredSpend?: boolean;
  excludeRunIds?: ReadonlySet<string>;
  markGlobalWait?: boolean;
};

type RepoRow = { repo: string; repo_id: number; gh_install: number | null; gh_personal: number };
const runnerTarget = (row: RepoRow): RunnerTarget => ({ installationId: row.gh_install!, repoId: row.repo_id, fullName: row.repo, personal: row.gh_personal === 1 });

// JIT 주문도 sponsor_orders 에 run_id 로 한 줄이다. 그래서 크레딧(spentSql)·일일 지출·활동 집계가 디스패치 주문과 같은 장부를 읽는다.
export class JitLedger {
  readonly plans: AccountPlans;

  constructor(readonly db: Database, private store: Store, readonly jit: JitStore, private now: () => number) {
    this.plans = new AccountPlans(db, now);
  }

  private accountHasRoomSql(userCol = "r.user_id"): string {
    return `${accountOpenSql(userCol)} < ${this.store.jitAccountConcurrencySql(userCol)}`;
  }

  accountConcurrencyFor(userId: number): number {
    return this.store.jitAccountConcurrencyFor(userId);
  }

  openCountForAccount(userId: number): number {
    return this.db.query<{ n: number }, [number]>(`SELECT ${accountOpenSql("?1")} AS n`).get(userId)!.n;
  }

  // after 보다 뒤의 주문만 requested_at, id 순서로 최대 ACTIVE_PAGE 건 돌려준다. 커서가 없으면 첫 쪽이다.
  active(after: ActiveCursor | null = null): JitTicket[] {
    return this.db.query<JitTicket, [number | null, string | null]>(`${JOIN} WHERE r.source='jit' AND o.requested_at IS NOT NULL
      AND o.finished_at IS NULL AND (?1 IS NULL OR o.requested_at > ?1 OR (o.requested_at = ?1 AND r.id > ?2))
      ORDER BY o.requested_at, r.id LIMIT ${ACTIVE_PAGE}`).all(after?.requestedAt ?? null, after?.id ?? null);
  }

  activeOnVpsNode(nodeId: string): JitTicket[] {
    return this.db.query<JitTicket, [string]>(`${JOIN} WHERE r.source='jit' AND o.backend='vps' AND o.vps_node=?
      AND o.requested_at IS NOT NULL AND o.finished_at IS NULL ORDER BY o.requested_at, r.id`).all(nodeId);
  }

  // 닫힌 JIT run 중 러너 삭제가 실패해 gh_runner 가 남은 것들. 진행 중 주문(requested_at 있음, finished_at 없음)은 건드리지 않는다.
  // after 보다 뒤의 행만 finished_at, id 순서로 최대 CLOSED_PAGE 건 돌려준다. 커서가 없으면 첫 쪽이다.
  closedRunners(after: ClosedCursor | null = null): { id: string; repo: string; repo_id: number; gh_install: number; gh_personal: number; gh_runner: number; finished_at: number }[] {
    return this.db.query<{ id: string; repo: string; repo_id: number; gh_install: number; gh_personal: number; gh_runner: number; finished_at: number }, [number | null, string | null]>(
      `SELECT r.id,r.repo,r.repo_id,r.gh_install,r.gh_personal,o.gh_runner,COALESCE(r.finished_at,0) AS finished_at
       FROM runs r JOIN sponsor_orders o ON o.run_id=r.id
       WHERE r.source='jit' AND r.status IN ('passed','failed','cancelled','error') AND o.gh_runner IS NOT NULL
       AND r.gh_install IS NOT NULL AND (o.requested_at IS NULL OR o.finished_at IS NOT NULL)
       AND (?1 IS NULL OR COALESCE(r.finished_at,0) > ?1 OR (COALESCE(r.finished_at,0) = ?1 AND r.id > ?2))
       ORDER BY COALESCE(r.finished_at,0), r.id LIMIT ${CLOSED_PAGE}`).all(after?.finishedAt ?? null, after?.id ?? null);
  }

  // 주문 이동으로 대기 행에서 밀려난 삭제 대기 러너 번호들. 정리될 때까지 보관한다.
  staleRunners(): { id: string; repo: string; repo_id: number; gh_install: number; gh_personal: number; gh_runner: number }[] {
    return this.db.query<{ id: string; repo: string; repo_id: number; gh_install: number; gh_personal: number; gh_runner: number }, []>(
      `SELECT r.id,r.repo,r.repo_id,r.gh_install,r.gh_personal,o.stale_runner AS gh_runner FROM runs r JOIN sponsor_orders o ON o.run_id=r.id
       WHERE r.source='jit' AND o.stale_runner IS NOT NULL AND r.gh_install IS NOT NULL`).all();
  }

  clearStaleRunner(id: string) {
    this.db.query("UPDATE sponsor_orders SET stale_runner=NULL WHERE run_id=?").run(id);
  }

  // 온 순서대로 다음 run. 무료 계정은 전체(모든 저장소 합산) 동시 2개 제한이며 하루 사용량 제한은 없다.
  // 동시 실행 수가 적은 계정이 먼저 배정되도록 공정 정렬한다.
  // 줄은 라벨(기계 크기)마다 따로다. full 에 든 라벨은 이번 틱에 맞는 기계가 없으니 건너뛴다. seen 은 이번 틱에 이미 고른 run 이다.
  // 잔고가 거절선 이하인 계정의 이미 대기 중인 run 도 시작하지 않는다.
  // 연결된 사용자가 없는 조직의 run 은 주문하지 않고 대기열에 둔다(JitStore.adopt 가 사용자가 생기면 붙인다).
  hasWaitingAhead(label: string, beforeOrAt: number, excludeRunId: string, onlyRestricted = false): boolean {
    const repoGuard = onlyRestricted ? `AND ${REPO_RESTRICTED_IDLE_FROM_OPEN}` : "";
    return this.db.query<{ ok: number }, { label: string; beforeOrAt: number; excludeRunId: string; now: number }>(
      `${OPEN_ORDERS_CTE}
       SELECT 1 AS ok FROM runs r LEFT JOIN sponsor_orders o ON o.run_id=r.id
       LEFT JOIN account_plans ap ON ap.user_id=r.user_id
       LEFT JOIN open_jit_by_user oj ON oj.user_id = r.user_id
       WHERE r.source='jit' AND r.status='queued' AND o.requested_at IS NULL
       AND +r.user_id IS NOT NULL AND r.gh_install IS NOT NULL
       AND COALESCE(ap.tier,'free')='free'
       AND COALESCE(oj.open_jit, 0) < ${this.store.jitAccountConcurrencySql("r.user_id")} ${repoGuard}
       AND r.runner_label=$label AND r.created_at<=$beforeOrAt AND r.id<>$excludeRunId LIMIT 1`,
    ).get({ label, beforeOrAt, excludeRunId, now: this.now() }) !== null;
  }

  // restingInstalls 에 든 설치는 GitHub 확인이 방금 실패해 쉬는 중이다.
  next(
    full: ReadonlySet<string> = new Set(),
    seen: ReadonlySet<string> = new Set(),
    busyAccounts: ReadonlySet<number> = new Set(),
    onlyRestricted = false,
    restingInstalls: ReadonlySet<number> = new Set(),
  ): JitTicket | null {
    const repoGuard = onlyRestricted ? `AND ${REPO_RESTRICTED_IDLE_FROM_OPEN}` : "";
    return this.startable(
      `r.runner_label NOT IN (SELECT value FROM json_each($full)) AND r.id NOT IN (SELECT value FROM json_each($seen)) AND +r.user_id NOT IN (SELECT value FROM json_each($busyAccounts)) AND r.gh_install NOT IN (SELECT value FROM json_each($resting)) ${repoGuard}`,
      {
        full: JSON.stringify([...full]),
        seen: JSON.stringify([...seen]),
        busyAccounts: JSON.stringify([...busyAccounts]),
        resting: JSON.stringify([...restingInstalls]),
      },
      "free",
    );
  }

  // 유료 KVM VPS 풀 다음 대기 잡 조회(Sponsor 2-pool 제한과 완전히 분리).
  nextPaid(full: ReadonlySet<string> = new Set(), seen: ReadonlySet<string> = new Set(), restingInstalls: ReadonlySet<number> = new Set()): JitTicket | null {
    return this.startable(
      "r.runner_label NOT IN (SELECT value FROM json_each($full)) AND r.id NOT IN (SELECT value FROM json_each($seen)) AND r.gh_install NOT IN (SELECT value FROM json_each($resting))",
      {
        full: JSON.stringify([...full]),
        seen: JSON.stringify([...seen]),
        resting: JSON.stringify([...restingInstalls]),
      },
      "paid",
    );
  }

  startableQuery(which: string, params: Record<string, string>, tier: PlanTier = "free"): { sql: string; queryParams: Record<string, string | number> } {
    if (tier === "paid") {
      return {
        sql: `${JOIN}
         WHERE r.source='jit' AND r.status='queued' AND o.requested_at IS NULL
           AND ${which}
           AND r.user_id IS NOT NULL AND r.gh_install IS NOT NULL
           AND COALESCE(ap.tier,'free')='paid'
           AND ${REPO_HAS_ROOM}
           AND (o.last_seen IS NULL OR o.last_seen <= $lastSeen)
         ORDER BY r.created_at, r.id LIMIT 1`,
        queryParams: { lastSeen: this.now() - RETRY_AFTER_MS, ...params },
      };
    }
    const checkRefuse = this.store.credits.refuse !== NO_LIMIT;
    const checkBack = this.store.credits.backOfQueue !== NO_LIMIT;
    const balanceGuard = checkRefuse
      ? `AND ${balanceSql("r.user_id")} > $refuse AND ${balanceSql("r.user_id")} * 1000 - COALESCE(oh.held_ms, 0) > $refuse * 1000`
      : "";
    const orderByBalance = checkBack ? `${balanceSql("r.user_id")} <= $back, ` : "";
    const queryParams: Record<string, string | number> = { lastSeen: this.now() - RETRY_AFTER_MS, now: this.now(), ...params };
    if (checkRefuse) queryParams.refuse = this.store.credits.refuse;
    if (checkBack) queryParams.back = this.store.credits.backOfQueue;
    return {
      sql: `${OPEN_ORDERS_CTE}
       ${JOIN}
       LEFT JOIN open_jit_by_user oj ON oj.user_id = r.user_id
       LEFT JOIN open_held_by_user oh ON oh.user_id = r.user_id
       WHERE r.source='jit' AND r.status='queued' AND o.requested_at IS NULL
         AND ${which}
         AND +r.user_id IS NOT NULL AND r.gh_install IS NOT NULL
         AND COALESCE(ap.tier,'free')='free'
         AND COALESCE(oj.open_jit, 0) < ${this.store.jitAccountConcurrencySql("r.user_id")}
         AND (o.last_seen IS NULL OR o.last_seen <= $lastSeen)
         ${balanceGuard}
       ORDER BY ${orderByBalance}COALESCE(oj.open_jit, 0) ASC, r.created_at, r.id LIMIT 1`,
      queryParams,
    };
  }

  private startable(which: string, params: Record<string, string>, tier: PlanTier = "free"): JitTicket | null {
    const { sql, queryParams } = this.startableQuery(which, params, tier);
    return this.db.query<JitTicket, Record<string, string | number>>(sql).get(queryParams);
  }

  // 하루 상한에서 job 한 건의 최악 비용(고른 매물의 초당 단가 x 제한 시간)을 미리 잡는다(자체 VPS 등 meteredSpend=false 는 제외).
  // 제한 풀('restricted', 예: provider-a)은 전역 1대 직렬 부팅 락 + 저장소당 1대 제한을 트랜잭션 안에서 강제한다.
  // 자유 풀('free', VPS)은 병렬 기동을 허용하며, 모든 풀을 합산해 계정 동시 한도(무료 2개)를 원자적으로 지킨다.
  reserve(t: JitTicket, policy: SpendPolicy, rateUusdPerSec: number, opts: ReserveOptions = {}): JitTicket | null {
    const provider = opts.provider ?? "sponsor";
    const listing = opts.listing ?? null;
    const pool: PoolKind = opts.pool ?? "restricted";
    const onlyRestricted = opts.onlyRestricted ?? (pool === "restricted");
    const meteredSpend = opts.meteredSpend ?? true;
    const markGlobalWait = opts.markGlobalWait ?? true;
    return this.db.transaction(() => {
      if (pool === "restricted" && restrictedStarting(this.db)) return null;
      // 고른 뒤 GitHub 을 기다리는 동안 닫혔거나 swap 으로 내용이 바뀌었거나 계정/저장소 동시 한도에 닿았을 수 있다.
      const current = this.startable("r.id = $id", { id: t.id }, "free");
      if (!current) return null;
      if (pool === "restricted" && repoRestrictedOpen(this.db, current.repo_id)) return null;
      const now = this.now();
      const timeoutSec = current.max_timeout_sec;
      const reserved = meteredSpend ? reservation(timeoutSec, rateUusdPerSec) : 0;
      if (meteredSpend && dailySpend(this.db, now) + reserved > policy.daily) {
        if (markGlobalWait && this.wait(WAITS.limit, null, opts.excludeRunIds, onlyRestricted)) {
          console.error("OpenCI: the daily spending limit is reached, so new runner jobs wait");
        }
        return null;
      }
      this.db.query(`INSERT INTO sponsor_orders(run_id,ref_run,state,requested_at,reserved,timeout_sec,public_until,not_public,last_seen,provider,listing,pool,backend,vps_node)
        VALUES (?,?,'dispatching',?,?,?,0,?,?,?,?,?,'sponsor',NULL) ON CONFLICT(run_id) DO UPDATE SET
        ref_run=excluded.ref_run,state='dispatching',capacity_limited=0,requested_at=excluded.requested_at,reserved=excluded.reserved,
        timeout_sec=excluded.timeout_sec,public_until=0,not_public=excluded.not_public,last_seen=excluded.last_seen,provider=excluded.provider,listing=excluded.listing,pool=excluded.pool,backend='sponsor',vps_node=NULL`)
        .run(current.id, current.id, now, reserved, timeoutSec, current.is_private, now, provider, listing, pool);
      // 이 계정이 동시 실행 상한에 도달했으면 같은 계정의 남은 대기 행에 남아 있던 용량/한도 대기 표시를 지운다.
      if (current.user_id !== null && this.openCountForAccount(current.user_id) >= this.accountConcurrencyFor(current.user_id)) {
        this.db.query(`UPDATE sponsor_orders SET capacity_limited=0
          WHERE requested_at IS NULL AND finished_at IS NULL AND capacity_limited<>0
          AND EXISTS (SELECT 1 FROM runs r WHERE r.id=sponsor_orders.run_id AND r.source='jit' AND r.status='queued' AND r.user_id=?)`).run(current.user_id);
      }
      // 자유 풀이 없는 상태(제한 풀 단독)에서 이 저장소가 제한 풀 1대를 잡았으면 같은 저장소의 남은 대기 행 표시도 지운다.
      if (pool === "restricted" && onlyRestricted) {
        this.db.query(`UPDATE sponsor_orders SET capacity_limited=0
          WHERE requested_at IS NULL AND finished_at IS NULL AND capacity_limited<>0
          AND EXISTS (SELECT 1 FROM runs r WHERE r.id=sponsor_orders.run_id AND r.source='jit' AND r.status='queued' AND r.repo_id=?)`).run(current.repo_id);
      }
      return current;
    }).immediate();
  }

  // 유료 계정용 자체 KVM VPS 예약: Sponsor 직렬 부팅·10분 30회·$5 글로벌 상한과 완전히 분리된다.
  // 트랜잭션 안에서 노드의 호스트 예약 RAM 차감 후 잔여 용량, 헬스/하트비트 신선도, 계정별 일일 예산을 다시 검증해 동시 틱 오버커밋을 막는다.
  reserveVps(t: JitTicket, nodeId: string, nodes: VpsNodes, heartbeatTtlMs = VPS_HEARTBEAT_TTL_MS): JitTicket | null {
    return this.db.transaction(() => {
      const current = this.startable("r.id = $id", { id: t.id }, "paid");
      if (!current || current.user_id === null) return null;
      const now = this.now();
      const node = nodes.get(nodeId);
      if (!node || !node.enabled || !node.swapOff || !node.healthy || node.lastHeartbeatAt === null || now - node.lastHeartbeatAt > heartbeatTtlMs) {
        return null;
      }
      const size = runnerSize(current.label);
      const activeOnNode = nodes.activeSizesByNode().get(nodeId) ?? [];
      const cap = computeNodeCapacity(node, activeOnNode);
      if (cap.freeVcpu < size.minVcpu || cap.freeMemGib < size.minMemoryGiB) return null;
      const timeoutSec = current.max_timeout_sec;
      const rate = current.plan_rate_uusd_per_sec;
      const reserved = reservation(timeoutSec, rate);
      if (current.daily_budget_uusd !== null && this.plans.dailyVpsSpend(current.user_id, now) + reserved > current.daily_budget_uusd) {
        this.waitRun(current.id, WAITS.limit, true);
        return null;
      }
      this.db.query(`INSERT INTO sponsor_orders(run_id,ref_run,state,requested_at,reserved,timeout_sec,public_until,not_public,last_seen,provider,listing,pool,backend,vps_node,vps_rate_uusd_per_sec)
        VALUES (?,?,'dispatching',?,?,?,0,?,?,'vps',?,'free','vps',?,?) ON CONFLICT(run_id) DO UPDATE SET
        ref_run=excluded.ref_run,state='dispatching',capacity_limited=0,requested_at=excluded.requested_at,reserved=excluded.reserved,
        timeout_sec=excluded.timeout_sec,public_until=0,not_public=excluded.not_public,last_seen=excluded.last_seen,provider='vps',listing=excluded.listing,pool='free',backend='vps',vps_node=excluded.vps_node,vps_rate_uusd_per_sec=excluded.vps_rate_uusd_per_sec`)
        .run(current.id, current.id, now, reserved, timeoutSec, current.is_private, now, nodeId, nodeId, rate);
      return { ...current, provider: "vps", listing: nodeId, pool: "free" as const, backend: "vps" as const, vps_node: nodeId, order_timeout_sec: timeoutSec, vps_rate_uusd_per_sec: rate };
    }).immediate();
  }

  waitRun(runId: string, reason: WaitReason, touchLastSeen = true): void {
    this.db.query(`INSERT INTO sponsor_orders(run_id,state,capacity_limited,last_seen)
      VALUES (?,'waiting',?,?) ON CONFLICT(run_id) DO UPDATE SET
      state='waiting',capacity_limited=excluded.capacity_limited,last_seen=COALESCE(excluded.last_seen,sponsor_orders.last_seen)
      WHERE sponsor_orders.requested_at IS NULL AND sponsor_orders.finished_at IS NULL`).run(runId, reason, touchLastSeen ? this.now() : null);
  }

  // 돈 상한과 sponsor 계정 한도는 기다리는 무료 라벨 실행 모두에게 같으므로 모두 RETRY_AFTER_MS 쉰다. 처음 이 이유로 기다리는 실행이 있으면 true.
  wait(reason: typeof WAITS.limit, label?: null, excludeRunIds?: ReadonlySet<string>, onlyRestricted?: boolean, excludeUserIds?: ReadonlySet<number>): boolean;
  // 기계를 기다리는 것은 그 라벨의 줄뿐이다. last_seen 을 그대로 두어, 자리가 나면 다음 틱에 바로 배정한다.
  wait(reason: typeof WAITS.runner, label: string, excludeRunIds?: ReadonlySet<string>, onlyRestricted?: boolean, excludeUserIds?: ReadonlySet<number>): boolean;
  wait(reason: WaitReason, label: string | null = null, excludeRunIds?: ReadonlySet<string>, onlyRestricted = false, excludeUserIds?: ReadonlySet<number>): boolean {
    const repoGuard = onlyRestricted ? `AND ${REPO_RESTRICTED_IDLE_FROM_OPEN}` : "";
    const excluded = excludeRunIds && excludeRunIds.size > 0 ? JSON.stringify([...excludeRunIds]) : "[]";
    const excludedUsers = excludeUserIds && excludeUserIds.size > 0 ? JSON.stringify([...excludeUserIds]) : "[]";
    const now = this.now();
    const hasRoom = `COALESCE(oj.open_jit, 0) < ${this.store.jitAccountConcurrencySql("r.user_id")}`;
    return this.db.transaction(() => {
      const news = this.db.query<{ ok: number }, { reason: number; label: string | null; excluded: string; excludedUsers: string; now: number }>(
        `${OPEN_ORDERS_CTE}
         SELECT 1 AS ok FROM runs r LEFT JOIN sponsor_orders o ON o.run_id=r.id
         LEFT JOIN account_plans ap ON ap.user_id=r.user_id
         LEFT JOIN open_jit_by_user oj ON oj.user_id = r.user_id
         WHERE r.source='jit' AND r.status='queued' AND COALESCE(ap.tier,'free')='free'
           AND o.requested_at IS NULL AND o.finished_at IS NULL AND COALESCE(o.capacity_limited,0)<>$reason AND ($label IS NULL OR r.runner_label=$label)
           AND +r.user_id IS NOT NULL AND ${hasRoom} ${repoGuard}
           AND r.id NOT IN (SELECT value FROM json_each($excluded))
           AND +r.user_id NOT IN (SELECT value FROM json_each($excludedUsers)) LIMIT 1`,
      ).get({ reason, label, excluded, excludedUsers, now }) !== null;
      this.db.query<unknown, { reason: number; lastSeen: number | null; label: string | null; excluded: string; excludedUsers: string; now: number }>(
        `${OPEN_ORDERS_CTE}
         INSERT INTO sponsor_orders(run_id,state,capacity_limited,last_seen)
         SELECT r.id,'waiting',$reason,$lastSeen FROM runs r
         LEFT JOIN account_plans ap ON ap.user_id=r.user_id
         LEFT JOIN open_jit_by_user oj ON oj.user_id = r.user_id
         WHERE r.source='jit' AND r.status='queued' AND COALESCE(ap.tier,'free')='free' AND ($label IS NULL OR r.runner_label=$label)
           AND +r.user_id IS NOT NULL AND ${hasRoom} ${repoGuard}
           AND r.id NOT IN (SELECT value FROM json_each($excluded))
           AND +r.user_id NOT IN (SELECT value FROM json_each($excludedUsers))
         ON CONFLICT(run_id) DO UPDATE SET state='waiting',capacity_limited=excluded.capacity_limited,last_seen=COALESCE(excluded.last_seen,sponsor_orders.last_seen)
         WHERE sponsor_orders.requested_at IS NULL AND sponsor_orders.finished_at IS NULL`,
      ).run({ reason, lastSeen: label === null ? now : null, label, excluded, excludedUsers, now });
      return news;
    }).immediate();
  }

  // 발주를 기다리는 무료 라벨 job 수와 그중 가장 먼저 온 시각. 계정 동시 한도나 제한 풀 저장소 1대 제한에 걸려 기다리는 잡은 빼고,
  // 실제 기기·부팅 대기에 걸린 잡만 센다. blockingRunId 자신 때문에 막힌 같은 저장소 대기 잡은 포함한다.
  waiting(onlyRestricted = false, blockingRunId: string | null = null): { jobs: number; since: number } {
    const repoGuard = onlyRestricted
      ? `AND NOT EXISTS (SELECT 1 FROM open_orders rr WHERE rr.repo_id=r.repo_id AND rr.source='jit' AND rr.pool='restricted' AND ($blocking IS NULL OR rr.run_id<>$blocking))`
      : "";
    return this.db.query<{ jobs: number; since: number }, { now: number; blocking: string | null }>(
      `${OPEN_ORDERS_CTE}
       SELECT COUNT(*) AS jobs, COALESCE(MIN(r.created_at),0) AS since FROM runs r LEFT JOIN sponsor_orders o ON o.run_id=r.id
       LEFT JOIN account_plans ap ON ap.user_id=r.user_id
       LEFT JOIN open_jit_by_user oj ON oj.user_id = r.user_id
       WHERE r.source='jit' AND r.status='queued' AND +r.user_id IS NOT NULL AND o.requested_at IS NULL
         AND COALESCE(ap.tier,'free')='free'
         AND COALESCE(oj.open_jit, 0) < ${this.store.jitAccountConcurrencySql("r.user_id")} ${repoGuard}`,
    ).get({ now: this.now(), blocking: blockingRunId })!;
  }

  // 이 시각 뒤에 해당 공급자로 발주한 Sponsor 시각들. 서버를 다시 켜도 공급자별 시작 한도를 이어서 센다. VPS 시작은 세지 않는다.
  startsSince(since: number, provider?: ProviderName): number[] {
    if (provider !== undefined) {
      return this.db.query<{ at: number }, [number, string]>(
        "SELECT o.requested_at AS at FROM sponsor_orders o JOIN runs r ON r.id=o.run_id WHERE r.source='jit' AND o.backend='sponsor' AND o.requested_at > ? AND o.provider = ?",
      ).all(since, provider).map((row) => row.at);
    }
    return this.db.query<{ at: number }, [number]>("SELECT o.requested_at AS at FROM sponsor_orders o JOIN runs r ON r.id=o.run_id WHERE r.source='jit' AND o.backend='sponsor' AND o.requested_at > ?").all(since).map((row) => row.at);
  }

  // 시작되지 않은 것이 확실할 때만 예약을 되돌린다. cooldown=true 면 RETRY_AFTER_MS 뒤에 다시 뽑히고, false 면 다른 공급자로 즉시 재시도한다.
  release(id: string, reason: WaitReason = WAITS.runner, cooldown = true) {
    this.db.query(`UPDATE sponsor_orders SET state='waiting',requested_at=NULL,reserved=0,capacity_limited=?,last_seen=?,listing=NULL,pool='restricted',vps_node=NULL,vps_rate_uusd_per_sec=NULL
      WHERE run_id=? AND order_id IS NULL AND finished_at IS NULL`).run(cooldown ? reason : 0, cooldown ? this.now() : null, id);
  }

  /**
   * Settles a lost active VPS order (agent 404 or dead node heartbeat):
   * - "unstarted": job never ran on this VM -> 0s / 0 uUSD, close_reason='unstarted' (does NOT burn 2/day deadMachineFree quota, N-3).
   * - "machine-died": VM died mid-run -> 0s / 0 uUSD, close_reason='machine-died'.
   * - "completed": job already completed on GitHub -> bill from observed seconds, GitHub job timestamps,
   *   or elapsed fallback from an actual execution start time (never from requested_at waiting time, B5/B6).
   */
  settleLostVpsOrder(
    t: JitTicket,
    mode: "machine-died" | "unstarted" | "completed",
    timing?: { startedAt?: number | null; completedAt?: number | null },
  ): boolean {
    return this.db.transaction(() => {
      const row = this.row(t.id);
      if (!row || row.finished_at !== null) return false;
      const now = this.now();
      const alreadyExempt = row.close_reason === "unstarted" || row.close_reason === "operator-paused";
      const billedError = row.close_reason === "hijacked" || row.close_reason === "overrun";
      // Never infer unstarted from row.run_started === null, and keep hijacked/overrun billed even when mode is unstarted/machine-died (B6-hijacked).
      const effectiveMode = alreadyExempt ? row.close_reason! : (billedError ? "completed" : mode);
      if (effectiveMode === "completed") {
        const maxSec = t.order_timeout_sec ?? t.max_timeout_sec ?? JIT_TIMEOUT_SEC;
        const observedSec = Math.max(0, row.seconds ?? 0);
        // For hijacked orders, ignore the original job's GitHub timing (another runner may have run it); bill only our VM's runtime.
        const ghStarted = row.close_reason === "hijacked" ? null : (timing?.startedAt ?? null);
        const ghCompleted = row.close_reason === "hijacked" ? null : (timing?.completedAt ?? null);
        const ghSec = ghStarted !== null && ghCompleted !== null && ghCompleted >= ghStarted
          ? Math.max(1, Math.ceil((ghCompleted - ghStarted) / 1000))
          : null;
        let fallbackSec = 0;
        if (observedSec === 0 && ghSec === null) {
          // Only bill elapsed runtime from a real execution start timestamp; never charge pre-start waiting time from requested_at (B6).
          const startMs = row.started_at ?? row.run_started ?? ghStarted;
          const endMs = ghCompleted ?? row.run_finished ?? t.run_finished ?? now;
          if (startMs !== null && endMs >= startMs) {
            fallbackSec = Math.max(1, Math.ceil((endMs - startMs) / 1000));
          }
        }
        const seconds = Math.min(maxSec, Math.max(observedSec, ghSec ?? 0, fallbackSec));
        const startedAt = row.started_at ?? ghStarted ?? row.run_started;
        const vpsRate = t.vps_rate_uusd_per_sec ?? t.plan_rate_uusd_per_sec;
        return this.db.query(
          `UPDATE sponsor_orders SET state='closed',started_at=COALESCE(started_at,?),finished_at=?,seconds=?,charged_uusd=?,capacity_limited=0,last_seen=?
           WHERE run_id=? AND backend='vps' AND finished_at IS NULL`,
        ).run(startedAt, now, seconds, seconds * vpsRate, now, t.id).changes > 0;
      }
      return this.db.query(
        `UPDATE sponsor_orders SET state='closed',finished_at=?,seconds=0,charged_uusd=0,close_reason=?,tests_ran=0,capacity_limited=0,last_seen=?
         WHERE run_id=? AND backend='vps' AND finished_at IS NULL`,
      ).run(now, effectiveMode, now, t.id).changes > 0;
    }).immediate();
  }

  // 시작을 기다리는 동안 설치 웹훅이 run 을 닫았을 수 있다. 지금 상태를 다시 읽는다.
  status(id: string): RunStatus | null {
    return this.db.query<{ status: RunStatus }, [string]>("SELECT status FROM runs WHERE id = ?").get(id)?.status ?? null;
  }

  // GitHub 이 아직 러너를 기다린다고 답한 job 의 run 을 대기열로 돌려 새로 발주한다.
  requeue(id: string, jobId: number) {
    this.db.query(`UPDATE runs SET status='queued',started_at=NULL WHERE id=? AND gh_job_id=? AND status='running'
      AND NOT EXISTS (SELECT 1 FROM sponsor_orders o WHERE o.run_id=runs.id AND o.requested_at IS NOT NULL AND o.finished_at IS NULL)`).run(id, jobId);
  }

  // 진행 중(running)인데 열린 주문이 없는 JIT run. 규칙이 주문을 옮기지 못한 예외도 GitHub 과 대조해 닫는다.
  orphans(): { id: string; repo: string; repo_id: number; gh_install: number; gh_personal: number; gh_job_id: number }[] {
    return this.db.query<{ id: string; repo: string; repo_id: number; gh_install: number; gh_personal: number; gh_job_id: number }, []>(
      `SELECT r.id,r.repo,r.repo_id,r.gh_install,r.gh_personal,r.gh_job_id FROM runs r
       WHERE r.source='jit' AND r.status='running' AND r.gh_install IS NOT NULL AND r.gh_job_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM sponsor_orders o WHERE o.run_id=r.id AND o.requested_at IS NOT NULL AND o.finished_at IS NULL)`).all();
  }

  setRunner(id: string, runnerId: number | null) {
    // Closed orders are final, except that runner cleanup (dropRunner -> setRunner(id, null)) must still clear gh_runner.
    this.db.query("UPDATE sponsor_orders SET gh_runner=? WHERE run_id=? AND (finished_at IS NULL OR ? IS NULL)").run(runnerId, id, runnerId);
  }

  closeReason(runId: string): string | null {
    return this.db.query<{ close_reason: string | null }, [string]>("SELECT close_reason FROM sponsor_orders WHERE run_id=?").get(runId)?.close_reason ?? null;
  }

  private row(id: string): JitOrderRow | null {
    return this.db.query<JitOrderRow, [string]>(
      `SELECT o.state,o.started_at,o.seconds,o.ended_at,o.finished_at,o.close_reason,o.tests_ran,r.status AS run_status,r.started_at AS run_started,r.finished_at AS run_finished,COALESCE(o.payer,r.user_id) AS account
       FROM sponsor_orders o JOIN runs r ON r.id=o.run_id WHERE o.run_id=?`).get(id) ?? null;
  }

  private snapshot(j: RunnerJob, now: number): JitSnapshot {
    return {
      started: j.start !== null && j.start <= now ? j.start : null,
      settled: j.end !== null || ["done", "stopped", "failed"].includes(j.status),
      ended: j.end,
      seconds: j.seconds,
    };
  }

  // One latest-observation rule for both observe() and settle(): once a settled observation is recorded, a stale one
  // (no end, or an older end) must not lower seconds or bring back a running state. A settled observation with a
  // same or newer end is a provider correction and replaces it.
  private stale(row: JitOrderRow, snapshot: JitSnapshot): boolean {
    const settledRow = row.ended_at !== null || ["done", "stopped", "failed"].includes(row.state);
    if (settledRow) {
      if (!snapshot.settled) return true;
      if (snapshot.ended === null) {
        if (row.ended_at !== null || (row.seconds !== null && snapshot.seconds < row.seconds)) return true;
      } else if (row.ended_at !== null && snapshot.ended < row.ended_at) return true;
    } else if (!snapshot.settled) {
      if (row.started_at !== null && snapshot.started === null) return true;
      if (row.seconds !== null && snapshot.seconds < row.seconds) return true;
    }
    return false;
  }

  // Returns false for a stale observation of an open order so callers do not settle or act on it;
  // a missing or closed row writes nothing and returns true.
  observe(t: JitTicket, j: RunnerJob): boolean {
    return this.db.transaction(() => {
      const row = this.row(t.id);
      if (!row || row.finished_at !== null) return true;
      const now = this.now();
      const snapshot = this.snapshot(j, now);
      if (this.stale(row, snapshot)) return false;
      const state = j.status === "starting" ? "dispatching" : j.status;
      this.db.query(`UPDATE sponsor_orders SET order_id=?,state=?,runner=COALESCE(?,runner),started_at=COALESCE(started_at,?),
        seconds=?,ended_at=COALESCE(?,ended_at),capacity_limited=0,last_seen=?,reserved=COALESCE(?,reserved) WHERE run_id=? AND finished_at IS NULL`)
        .run(j.id, state, j.runner, snapshot.started, j.seconds, j.end, now, j.rate === null ? null : reservation(t.order_timeout_sec ?? t.max_timeout_sec ?? JIT_TIMEOUT_SEC, j.rate), t.id);
      return true;
    }).immediate();
  }

  // 청구액을 알면 확정하고, 모르면(주문을 잃음) 예약액이 그날 지출로 남는다.
  // 시작 전(start=null)에 끝난 job 은 고객 초(seconds)를 0으로 두되, 공급자가 보고한 우리 지출(charged_uusd)은 그대로 적는다.
  // 운영자가 멈춘 job 과 우리 기계가 시작한 적 없는 job 의 초도 손님이 내지 않는다.
  // 도는 중에 기계가 사라진 것은 우리 고장인지 손님이 끈 것인지 알 수 없다. 계정마다 하루 몇 번까지만 무료이고(Store.deadMachineFree), 그 뒤는 청구하고 로그로 알린다.
  // 제한 시간을 넘긴 job 은 제한 시간까지만 낸다.
  // 오류로 닫힌 run 의 청구 여부는 닫을 때 이미 적혔다(JitStore.close). 여기서는 정하지 않는다.
  // A settle with a snapshot older than the row's current observation is a no-op, leaving the row open for the newer pump/tick.
  settle(t: JitTicket, j: RunnerJob | null, listingsRead = true, meteredSpend = true): boolean {
    return this.db.transaction(() => {
      const row = this.row(t.id);
      if (!row || row.finished_at !== null) return false;
      const now = this.now();
      // A lost job has no snapshot; like the base behavior it still closes the row and keeps recorded seconds,
      // so the account's open-order slot is freed. A non-null snapshot must pass the shared latest check.
      if (j !== null && this.stale(row, this.snapshot(j, now))) return false;
      const end = j?.end ?? now;
      const died = j !== null && j.start !== null && j.status === "failed" && row.close_reason === null
        && (row.run_status === "failed" || row.run_status === "error" && row.run_started !== null);
      const freeDeath = died && this.store.deadMachineFree(row.account, end);
      // 미시작(j.start=null), 운영자 정지, unstarted(GitHub 미수신 교체/외부 러너 선점), 무료 dead-machine 한도 내 죽음만 0초 정산한다(N-1).
      const ours = j !== null && j.start === null || freeDeath || row.close_reason === "operator-paused" || row.close_reason === "unstarted";
      const read = j?.seconds ?? row.seconds;
      const maxSec = t.order_timeout_sec ?? t.max_timeout_sec ?? JIT_TIMEOUT_SEC;
      const seconds = ours ? 0 : row.close_reason === "overrun" && read !== null ? Math.min(read, maxSec) : read;
      const terminal = j !== null && ["done", "stopped", "failed"].includes(j.status);
      const vpsRate = t.vps_rate_uusd_per_sec ?? t.plan_rate_uusd_per_sec;
      // VPS 주문은 sponsor-charge 백필 대상이 아니므로 닫힐 때 항상 charged_uusd 를 확정해 예약액 고착을 막는다(C-2).
      const charged = t.backend === "vps"
        ? (ours ? 0 : (seconds !== null ? seconds * vpsRate : 0))
        : !meteredSpend
          ? 0
          : (terminal && amountVerdict(j, listingsRead).final ? j!.charged : null);
      this.db.query(`UPDATE sponsor_orders SET state='closed',finished_at=?,seconds=?,charged_uusd=?,
        capacity_limited=0,last_seen=? WHERE run_id=? AND finished_at IS NULL`)
        .run(end, seconds, charged, now, t.id);
      if (died) this.db.query("UPDATE sponsor_orders SET close_reason='machine-died',tests_ran=? WHERE run_id=?").run(freeDeath ? 0 : 1, t.id);
      if (died && !freeDeath) console.error(`OpenCI: dead machine charged: account ${row.account} is past today's free ones, run ${t.id} costs ${seconds} seconds`);
      if (t.backend === "sponsor" && row.account !== null && row.account > 0) syncDirtyBalances(this.db, row.account);
      return true;
    }).immediate();
  }
}

const RAN_NOTE = "This job ran on an OpenCI runner.";
const UNSTARTED_JOB_NOTE = "The job ended on GitHub before an OpenCI runner started it. No credits were charged.";
// GitHub 이 끝났다고 답한 대기 중 job 을 우리 기계가 시작한 적이 있는지. 러너 이름이 없으면 취소·건너뜀 job 은 시작 전으로 본다.
const endReason = (t: JitTicket, flow: { conclusion: string | null; runnerName?: string | null }): JitCloseReason | null =>
  t.status === "queued" && (flow.runnerName ? flow.runnerName !== runnerName(t.ref_run ?? t.id) : flow.conclusion === "cancelled" || flow.conclusion === "skipped") ? "unstarted" : null;

// 손님의 job 이 제한 시간을 다 쓴 것인지, 우리 기계가 늦은 것인지.
const overrunReason = (status: RunStatus, note: string): JitCloseReason | null => status === "running" && note === OVERRUN_NOTE ? "overrun" : null;

type Partners = {
  github: Pick<RunnerApps, "job" | "jitConfig" | "deleteRunner" | "isAdmin"> & Partial<Pick<RunnerApps, "installation">>;
  buyer: Pick<Sponsor, "policy" | "market" | "lockedRooms" | "startRunnerJob" | "runnerJob" | "runnerJobs" | "stopRunnerJob">;
  router?: MultiProviderRouter;
  restrictedSuppliers?: ReadonlySet<string>;
  maxStartsPerTick?: number;
  startPacingMs?: number;
  startsPer10Min?: number;
  runningPollMs?: number;
  vps?: VpsBackend | null;
  stopped: () => boolean;
  log: (message: string) => void;
};

const PERSONAL_BACKFILL_LIMIT = 3;
const PERSONAL_BACKFILL_BACKOFF_MS = 5 * 60_000;

// runs-on 라벨 job 의 유료 레인. 디스패치 레인(Pump)과 따로 돌고, 일일 지출 상한만 같은 장부로 나눠 쓴다.
export class JitPump {
  private readonly charges: ChargeFill;
  private readonly router: MultiProviderRouter;
  private readonly maxStartsPerTick: number;
  private readonly runningPollMs: number;
  private lastHasFreePool = false;
  private lastHasRestrictedPool = true;

  constructor(private ledger: JitLedger, private partners: Partners, private now = Date.now) {
    this.charges = new ChargeFill(ledger.db, now, partners.log);
    this.maxStartsPerTick = partners.maxStartsPerTick ?? DEFAULT_JIT_MAX_CONCURRENT_STARTS;
    this.runningPollMs = partners.runningPollMs ?? 0;
    this.router = partners.router ?? new MultiProviderRouter([
      new SponsorProvider(partners.buyer, {
        maxConcurrentStarts: this.maxStartsPerTick,
        ...(partners.startPacingMs !== undefined ? { startPacingMs: partners.startPacingMs } : {}),
        ...(partners.startsPer10Min !== undefined ? { startsPer10Min: partners.startsPer10Min } : {}),
      }, partners.restrictedSuppliers ?? DEFAULT_RESTRICTED_PROVIDERS),
    ]);
  }

  private providerOf(name: string | null | undefined): ComputeProvider {
    return this.router.provider(name);
  }

  // end 없이 끝났다고 본 sponsor job 의 첫 관찰 시각. 이 시각부터 웹훅 유예를 재서 영원히 기다리지 않는다.
  private terminalSince = new Map<string, number>();
  // 공급자·풀·라벨별 휴식 시각(기계 부족 거절 시 해당 공급자의 그 풀·라벨만 쉰다. 타 풀·공급자는 계속 가용).
  private readonly providerRestingUntil = new Map<string, number>();
  // 공급자별 계정/예산 한도 휴식 시각(402/429/daily_budget 시 해당 공급자만 쉬고 타 공급자로 오버플로한다).
  private readonly providerLimitUntil = new Map<ProviderName, number>();
  // GitHub 확인이 실패한 설치(호출 한도 소진 등)의 job 이 쉬는 시각. 그 설치만 쉬고 다른 손님의 job 은 이어서 시작한다.
  private readonly restingInstalls = new Map<number, number>();
  // 이번 틱의 시작 단계에서 처음 난 GitHub 오류. 단계를 다 돈 뒤 로그에 남도록 던진다.
  private startFailure: unknown;
  // 줄을 막았다고 이미 알린 주문의 run.
  private reportedStop: string | null = null;
  // 시작에 실패한 매물(Sponsor)과 실패한 VPS 노드를 마지막에 고르는 시각까지.
  private readonly failingUntil = new Map<string, number>();
  private readonly vpsFailingUntil = new Map<string, number>();
  // 도는 주문의 매물 이름, 주문의 ref 별. 켜진 뒤 공급처가 잠가 실패한 매물도 미룰 수 있게 한다.
  private readonly listingOf = new Map<string, string>();
  // 공급자별로 DB 에 남지 않는(거절되어 해제된) 시작 시도의 시각.
  private readonly refusedAt = new Map<ProviderName, number[]>();
  // 공급자별 마지막 시작 시도 시각(startPacingMs 적용용).
  private readonly lastStartAt = new Map<ProviderName, number>();
  // 활성 job 의 GitHub 상태를 마지막으로 대조한 시각. 이 간격 안에는 다시 묻지 않는다.
  private recheckedAt = new Map<string, number>();
  // 정상 실행(running) 중인 주문의 마지막 공급자 조회 시각. runningPollMs 동안 불필요한 5초 반복 폴링을 줄인다.
  private lastSyncedAt = new Map<string, number>();
  // UNPICKED_RUNNING_MS 검사의 GitHub job 대조를 마지막으로 수행한 시각. queued 상태가 유지돼도 5초마다 묻지 않도록 JOB_RECHECK_MS 로 제한한다.
  private unpickedCheckedAt = new Map<string, number>();
  // 러너가 우리 job 이 아닌 것을 도는 중이라고 처음 본 run. 다음 확인에서도 그러면 가로채인 것이다.
  private busyElsewhere = new Set<string>();
  // 한도+overrun 을 넘겼거나 시작 전 한도를 넘긴 job 에 보낸 정지 요청 횟수와 실패 횟수, 마지막 시각, 닫을 때 남길 이유와 상한.
  private overrunStops = new Map<string, { count: number; failed: number; at: number; note: string; max: number }>();
  // 한 틱 안에서 terminal job 의 providerListing 확인용 공급자별 listings 캐시.
  private tickListings = new Map<ProviderName, Promise<ReadonlyMap<string, Listing> | null>>();
  // 한 틱 안에서 order_id=null 주문을 ref 로 찾을 때 공급자별 runnerJobs() 중복 호출 방지 캐시.
  private tickRunnerJobs = new Map<ProviderName, Promise<RunnerJob[]>>();
  // Starts that left no job behind, by run. In memory only: a restart allows the tries again.
  private lostStarts = new Map<string, number>();
  // 닫힌 run 러너 정리에서 마지막으로 본 쪽의 끝. 다음 틱은 이 뒤부터 읽는다.
  private closedAfter: ClosedCursor | null = null;
  // 개인 계정 runner_installs 백필 시도 시각(설치 번호별 5분 백오프).
  private readonly personalBackfillAt = new Map<number, number>();

  private get jit() {
    return this.ledger.jit;
  }

  // 기다린 뒤 다시 읽는 현재 run·주문. 주문이 다른 run 으로 옮겨졌거나 닫혔으면 null.
  private refresh(t: JitTicket): JitTicket | null {
    const fresh = this.jit.rule.current(t.id, t.gh_install);
    if (!fresh || !fresh.order || fresh.order.requested_at === null || fresh.order.finished_at !== null) return null;
    const meta = this.ledger.db.query<{ started_at: number | null; provider: string | null; listing: string | null; pool: PoolKind | null; backend: BackendKind | null; vps_node: string | null; timeout_sec: number | null; vps_rate_uusd_per_sec: number | null }, [string]>(
      "SELECT started_at, provider, listing, pool, backend, vps_node, timeout_sec, vps_rate_uusd_per_sec FROM sponsor_orders WHERE run_id = ?",
    ).get(t.id);
    return { ...t, status: fresh.run.status, gh_job_id: fresh.run.gh_job_id, run_finished: fresh.run.finished_at,
      ref_run: fresh.order.ref_run ?? fresh.order.run_id,
      label: fresh.run.runner_label ?? t.label,
      order_id: fresh.order.order_id, gh_runner: fresh.order.gh_runner, close_reason: this.ledger.closeReason(t.id),
      requested_at: fresh.order.requested_at, started_at: meta?.started_at ?? t.started_at ?? null,
      gh_install: fresh.run.gh_install, repo: fresh.run.repo, repo_id: fresh.run.repo_id,
      provider: meta?.provider ?? t.provider ?? "sponsor", listing: meta?.listing ?? t.listing ?? null,
      pool: meta?.pool ?? t.pool ?? "restricted",
      backend: meta?.backend ?? t.backend ?? "sponsor",
      vps_node: meta?.vps_node ?? t.vps_node ?? null,
      order_timeout_sec: meta?.timeout_sec ?? t.order_timeout_sec ?? null,
      vps_rate_uusd_per_sec: meta?.vps_rate_uusd_per_sec ?? t.vps_rate_uusd_per_sec ?? null };
  }

  // 지금 도는 단계. 앞 틱이 기계가 켜지기를 기다리는 동안에도 다음 틱이 도는 job 을 동기화·정지하고,
  // Sponsor 75초 부팅이 유료 VPS 시작을 막지 않도록 백엔드별 시작 단계를 따로 겹침 방지한다.
  private readonly busy = new Set<"sync" | "start-sponsor" | "start-vps" | "settle">();
  // 지금 시작 요청을 보내고 있는 run 들. 답이 오기 전에 sync 가 같은 주문을 함께 만지거나 잃어버린 주문으로 보지 않게 한다.
  private readonly startingRuns = new Set<string>();

  private isStarting(t: Pick<JitTicket, "id" | "ref_run">): boolean {
    return this.startingRuns.has(t.id) || (t.ref_run !== null && this.startingRuns.has(t.ref_run));
  }

  /** Runs one stage unless an earlier tick is still in it. */
  private async alone(stage: "sync" | "start-sponsor" | "start-vps" | "settle", work: () => Promise<void>): Promise<void> {
    if (this.busy.has(stage)) return;
    this.busy.add(stage);
    try {
      await work();
    } finally {
      this.busy.delete(stage);
    }
  }

  /** One pass: sync the open orders, start waiting jobs (VPS and Sponsor independently), then fill charges and installs. */
  async tick() {
    if (this.busy.has("sync")) return;
    const failures: unknown[] = [];
    try {
      await this.alone("sync", () => this.syncActive());
    } catch (error) {
      failures.push(error);
    }
    const startStages: Promise<void>[] = [this.alone("start-sponsor", () => this.startWaitingSponsor())];
    if (this.partners.vps) startStages.unshift(this.alone("start-vps", () => this.startWaitingVps()));
    for (const res of await Promise.allSettled(startStages)) {
      if (res.status === "rejected") failures.push(res.reason);
    }
    try {
      await this.alone("settle", () => this.settleClosed());
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw failures[0];
  }

  private async syncActive(): Promise<void> {
    let failure: unknown;
    try {
      try {
        this.jit.adopt();
      } catch (error) {
        failure ??= error;
      }
      await this.cleanupClosed();
      if (this.partners.vps) {
        try {
          await this.partners.vps.pollHeartbeats();
          await this.handleDeadVpsNodes();
        } catch (error) {
          failure ??= error;
        }
      }
      // 스캔 이전 키만 정리 대상으로 삼아 sync 도중 겹쳐 완료된 start() 의 새 상태(listingOf 등)를 지우지 않는다.
      const preScanIds = new Set([
        ...this.terminalSince.keys(),
        ...this.lastSyncedAt.keys(),
        ...this.unpickedCheckedAt.keys(),
        ...this.overrunStops.keys(),
        ...this.recheckedAt.keys(),
        ...this.lostStarts.keys(),
        ...this.busyElsewhere,
      ]);
      const preScanRefs = new Set(this.listingOf.keys());
      // 쪽을 이어 읽으며 활성 주문을 제한 병렬(SYNC_CONCURRENCY)로 동기화한다. 다음 쪽은 항상 이전 쪽 마지막 키보다 뒤라서 끝난다.
      const activeIds = new Set<string>();
      const activeRefs = new Set<string>();
      let after: ActiveCursor | null = null;
      for (;;) {
        const page = this.ledger.active(after);
        for (const t of page) {
          activeIds.add(t.id);
          activeRefs.add(t.ref_run ?? t.id);
        }
        const pageFailures = await runPool(page, SYNC_CONCURRENCY, (t) => this.sync(t));
        if (pageFailures.length) failure ??= pageFailures[0];
        if (page.length < ACTIVE_PAGE) break;
        const last = page[page.length - 1]!;
        after = { requestedAt: last.requested_at!, id: last.id };
      }
      await this.cleanupStaleRunners();
      const orphanIds = await this.reconcileOrphans();
      // 다른 프로세스가 정산했거나 transfer 로 사라진 run 의 인메모리 추적 상태를 정리해 누수를 막는다.
      for (const map of [this.terminalSince, this.lastSyncedAt, this.unpickedCheckedAt, this.overrunStops] as Map<string, unknown>[]) {
        for (const id of map.keys()) {
          if (preScanIds.has(id) && !activeIds.has(id) && !this.startingRuns.has(id)) map.delete(id);
        }
      }
      for (const id of this.recheckedAt.keys()) {
        if (preScanIds.has(id) && !activeIds.has(id) && !orphanIds.has(id) && !this.startingRuns.has(id)) this.recheckedAt.delete(id);
      }
      for (const id of this.lostStarts.keys()) {
        if (preScanIds.has(id) && !activeIds.has(id) && !this.startingRuns.has(id) && this.ledger.status(id) !== "queued") this.lostStarts.delete(id);
      }
      for (const id of this.busyElsewhere) {
        if (preScanIds.has(id) && !activeIds.has(id) && !this.startingRuns.has(id)) this.busyElsewhere.delete(id);
      }
      for (const id of this.listingOf.keys()) {
        if (preScanRefs.has(id) && !activeRefs.has(id) && !this.startingRuns.has(id)) this.listingOf.delete(id);
      }
      if (failure) throw failure;
    } finally {
      this.tickListings.clear();
      this.tickRunnerJobs.clear();
    }
  }

  private async settleClosed(): Promise<void> {
    let failure: unknown;
    try {
      await this.charges.fillJit({
        listings: (provider) => this.router.listingsFor(provider),
        runnerJob: (id, listings, provider) => this.providerOf(provider).runnerJob(id, listings),
        runnerJobs: (listings, provider) => this.providerOf(provider).runnerJobs(listings),
      });
    } catch (error) {
      failure = error;
    }
    // 개인 계정 설치 백필은 GitHub API 지연이 기계 동기화·정지·발주를 늦추지 않도록 틱 맨 뒤에서 수행한다.
    try {
      if (!this.partners.stopped() && await this.backfillPersonalInstalls()) this.jit.adopt();
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
  }

  // installation.created 웹훅이 유실된 개인 계정 대기 잡의 설치 정보를 App JWT로 백필한다.
  private async backfillPersonalInstalls(): Promise<boolean> {
    if (!this.partners.github.installation) return false;
    const now = this.now();
    for (const [id, at] of this.personalBackfillAt) {
      if (now - at >= PERSONAL_BACKFILL_BACKOFF_MS) this.personalBackfillAt.delete(id);
    }
    const skip = JSON.stringify([...this.personalBackfillAt.keys()]);
    const pending = this.ledger.db.query<{ gh_install: number }, [string, number]>(
      `SELECT DISTINCT r.gh_install FROM runs r
       WHERE r.source = 'jit' AND r.status = 'queued' AND r.gh_personal = 1 AND r.user_id IS NULL AND r.gh_install IS NOT NULL
         AND r.gh_install NOT IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM runner_installs i WHERE i.id = r.gh_install)
         AND NOT EXISTS (SELECT 1 FROM runner_install_deletions d WHERE d.id = r.gh_install)
       ORDER BY r.gh_install LIMIT ?`,
    ).all(skip, PERSONAL_BACKFILL_LIMIT);
    let backfilled = false;
    for (const { gh_install: installId } of pending) {
      this.personalBackfillAt.set(installId, now);
      try {
        const inst = await this.partners.github.installation(installId, true);
        if (inst && !inst.suspended && inst.type === "User") {
          if (this.jit.upsertInstall(inst.id, inst.login, inst.accountId, true)) {
            this.personalBackfillAt.delete(installId);
            backfilled = true;
          }
        }
      } catch (error) {
        if (error instanceof RepoUnavailableError) continue;
        this.partners.log(`personal install backfill for ${installId} pending: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return backfilled;
  }

  // 닫힌 run 의 일회용 러너 삭제가 실패했으면 다음 틱 또는 쪽을 다 돈 뒤 다시 지운다.
  // 쪽을 이어 읽어 실패한 오래된 행이 새 행을 가리지 않게 하고, 끝에 닿으면 처음부터 다시 돈다.
  private async cleanupClosed() {
    let rows = this.ledger.closedRunners(this.closedAfter);
    if (this.closedAfter && rows.length === 0) {
      // 지난 쪽이 끝이었다. 같은 틱에서 첫 쪽부터 다시 지운다.
      this.closedAfter = null;
      rows = this.ledger.closedRunners(null);
    }
    for (const row of rows) {
      await this.dropRunner(row.id, runnerTarget(row), row.gh_runner);
    }
    const last = rows[rows.length - 1];
    this.closedAfter = rows.length < CLOSED_PAGE || !last ? null : { finishedAt: last.finished_at, id: last.id };
  }

  private async cleanupStaleRunners() {
    for (const row of this.ledger.staleRunners()) {
      try {
        await this.partners.github.deleteRunner(runnerTarget(row), row.gh_runner);
        this.ledger.clearStaleRunner(row.id);
      } catch (error) {
        if (error instanceof RepoUnavailableError) {
          this.ledger.clearStaleRunner(row.id);
          continue;
        }
        this.partners.log(`stale runner cleanup for ${row.id} pending: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // 닫힌 러너가 실제로 형제 job 을 실행 중인지 GitHub job 의 runner_name 으로 확인한다.
  // 일시 오류는 "모름"으로 돌려 이번 틱에는 멈추지 않고 다음 틱에 다시 확인한다.
  private async runningSibling(ticket: JitTicket): Promise<{ jobId: number; runnerName: string | null; runnerId: number | null } | "none" | "unknown"> {
    if (ticket.gh_install === null) return "none";
    const runner = runnerName(ticket.ref_run ?? ticket.id);
    for (const sibling of this.jit.siblings({ ...ticket, gh_install: ticket.gh_install })) {
      let flow: Awaited<ReturnType<Partners["github"]["job"]>>;
      try {
        flow = await this.partners.github.job(runnerTarget({ ...ticket, repo_id: sibling.repo_id, repo: sibling.repo }), sibling.gh_job_id);
      } catch (error) {
        if (error instanceof RepoUnavailableError) continue;
        this.partners.log(`sibling job check for ${ticket.id} failed: ${error instanceof Error ? error.message : String(error)}`);
        return "unknown";
      }
      if (flow && flow.status === "in_progress" && flow.runnerName === runner) {
        return { jobId: sibling.gh_job_id, runnerName: flow.runnerName, runnerId: flow.runnerId ?? null };
      }
    }
    return "none";
  }

  // 러너를 멈춰도 남의 job 이 죽지 않는지 답한다. GitHub 가 등록을 지웠으면(이미 없어진 것 포함) 도는 job 도, 새로 받을 job 도 없다.
  // 422 는 러너가 job 을 도는 중이라는 답이라, 그것이 취소된 run 자신의 job 이거나 가로채인 것으로 확인됐을 때만 멈춘다.
  // 그 밖에는 우리가 먼저 닫은 다른 job 을 돌리고 있을 수 있다. 앱이 정지·삭제됐으면 그 설치의 run 은
  // 웹훅이 이미 모두 닫았다. 나머지(장애·시간 초과·한도)는 모르는 것이므로 멈추지 않고 다음 틱에 다시 묻는다.
  private async deregister(t: JitTicket): Promise<boolean> {
    if (!t.gh_runner) return true;
    const { github, log } = this.partners;
    const gone = (error: unknown) => error instanceof RepoUnavailableError || error instanceof GitHubError && error.suspended;
    let failure: unknown;
    try {
      await github.deleteRunner(runnerTarget(t), t.gh_runner);
      this.ledger.setRunner(t.id, null);
      return true;
    } catch (error) {
      if (gone(error)) {
        this.ledger.setRunner(t.id, null);
        return true;
      }
      failure = error;
    }
    if (failure instanceof GitHubError && failure.status === 422) {
      if (t.close_reason === "hijacked" || t.close_reason === "overrun") return true;
      if (t.gh_job_id !== null) {
        try {
          const flow = await github.job(runnerTarget(t), t.gh_job_id);
          if (flow?.status === "in_progress" && flow.runnerName === runnerName(t.ref_run ?? t.id)) {
            // 우리가 오류로 닫았지만 아직 돌고 있다. 멈추지 않고 다시 연다. 취소된 job 만 멈춘다.
            if (t.status !== "error") return true;
            this.jit.pickupInProgress(t.gh_install!, t.gh_job_id, flow.runnerName, flow.runnerId ?? null);
            return false;
          }
        } catch (error) {
          // 저장소나 앱이 없어졌으면 그 job 의 결과를 더 받을 수 없다.
          if (gone(error)) return true;
          failure = error;
        }
      }
    }
    log(`runner of ${t.id} not stopped: ${failure instanceof Error ? failure.message : String(failure)}`);
    return false;
  }

  // running 인데 열린 주문이 없는 run 은 GitHub job 상태와 대조한다. 끝났거나 사라졌으면 run 을 닫고,
  // 아직 러너를 기다리면 대기열로 돌리고, 진행 중이면 다음 대조 간격까지 둔다(규칙이 만든 running run 은 항상 주문을 가지므로 예외 복구용).
  private async reconcileOrphans(): Promise<Set<string>> {
    const seen = new Set<string>();
    for (const row of this.ledger.orphans()) {
      seen.add(row.id);
      const now = this.now();
      const last = this.recheckedAt.get(row.id);
      if (last !== undefined && now - last < JOB_RECHECK_MS) continue;
      this.recheckedAt.set(row.id, now);
      const fresh = this.jit.rule.current(row.id, row.gh_install);
      if (!fresh || fresh.run.status !== "running" || fresh.run.gh_job_id === null) continue;
      if (fresh.order && fresh.order.requested_at !== null && fresh.order.finished_at === null) continue;
      const jobId = fresh.run.gh_job_id;
      let flow: { status: string; conclusion: string | null } | null;
      try {
        flow = await this.partners.github.job(runnerTarget(row), jobId);
      } catch (error) {
        if (!(error instanceof RepoUnavailableError)) {
          // 한 orphan 의 GitHub 오류가 같은 틱의 다른 계정 시작을 막지 않게 한다.
          this.partners.log(`orphan reconciliation for ${row.id} failed: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        flow = null;
      }
      const after = this.jit.rule.current(row.id, row.gh_install);
      if (!after || after.run.gh_job_id !== jobId) continue;
      if (flow === null || flow.status === "completed") {
        const outcome = flow === null ? "error" : outcomeOf(flow.conclusion);
        this.jit.close(row.id, outcome, flow === null ? "The OpenCI runner stopped before the job finished." : RAN_NOTE);
      } else if (flow.status === "queued") this.ledger.requeue(row.id, jobId);
    }
    return seen;
  }

  private isPoolResting(provider: ProviderName, pool: PoolKind, label: string, now: number): boolean {
    return (this.providerRestingUntil.get(`${provider}:${pool}:${label}`) ?? 0) > now;
  }

  private isProviderRestingForLabel(provider: ComputeProvider, label: string, now: number, hasRestrictedPool: boolean, hasFreePool: boolean): boolean {
    const capPool = provider.capabilities.pool;
    if (capPool === "restricted") return this.isPoolResting(provider.name, "restricted", label, now);
    if (capPool === "free") return this.isPoolResting(provider.name, "free", label, now);
    // mixed 공급자(Sponsor): 현재 열려 있는 풀(들)이 모두 휴식 중일 때만 공급자 전체가 휴식 중이다.
    const rAvail = hasRestrictedPool && !this.isPoolResting(provider.name, "restricted", label, now);
    const fAvail = hasFreePool && !this.isPoolResting(provider.name, "free", label, now);
    if (!hasRestrictedPool && !hasFreePool) {
      return this.isPoolResting(provider.name, "restricted", label, now) && this.isPoolResting(provider.name, "free", label, now);
    }
    return !rAvail && !fAvail;
  }

  private hasOtherAvailableProvider(excluded: ProviderName, now: number, label?: string): boolean {
    return this.router.providers.some((p) => {
      if (p.name === excluded) return false;
      if ((this.providerLimitUntil.get(p.name) ?? 0) > now) return false;
      if (label !== undefined && this.isProviderRestingForLabel(p, label, now, this.lastHasRestrictedPool, this.lastHasFreePool)) return false;
      return true;
    });
  }

  // 하트비트가 끊긴 VPS 노드의 진행 중 주문은 GitHub 실제 상태를 확인한 뒤 단일 트랜잭션으로 정산·재큐잉한다.
  private async handleDeadVpsNodes(): Promise<void> {
    const vps = this.partners.vps;
    if (!vps) return;
    for (const node of vps.deadNodes()) {
      for (const initial of this.ledger.activeOnVpsNode(node.id)) {
        await this.reconcileLostVpsOrder(initial, `vps node ${node.id} heartbeat lost`);
      }
    }
  }

  // 하트비트 만료 노드 또는 에이전트 재시작(404)으로 사라진 VPS 주문을 GitHub 실제 상태와 대조해 단일 트랜잭션으로 복구·정산한다.
  private async reconcileLostVpsOrder(initial: JitTicket, causeLabel: string): Promise<void> {
    const vps = this.partners.vps;
    if (!vps) return;
    const { github, log } = this.partners;
    const gone = (error: unknown) => error instanceof RepoUnavailableError || (error instanceof GitHubError && error.suspended);
    const t = this.refresh(initial);
    if (!t || this.isStarting(t)) return;
    vps.tokens.revokeForRun(t.id);
    let runnerBusy = false;
    let runnerDeleted = false;
    if (t.gh_runner) {
      try {
        await github.deleteRunner(runnerTarget(t), t.gh_runner);
        this.ledger.setRunner(t.id, null);
        runnerDeleted = true;
      } catch (error) {
        if (gone(error)) {
          this.ledger.setRunner(t.id, null);
          runnerDeleted = true;
        } else if (error instanceof GitHubError && error.status === 422) {
          runnerBusy = true;
        } else {
          log(`${causeLabel}: runner cleanup for ${t.id} deferred: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
      }
    }
    let flow: { status: string; conclusion: string | null; runnerName?: string | null; runnerId?: number | null; startedAt?: number | null; completedAt?: number | null } | null = null;
    if (t.gh_job_id !== null) {
      try {
        flow = await github.job(runnerTarget(t), t.gh_job_id);
      } catch (error) {
        if (gone(error)) {
          flow = null;
        } else {
          log(`${causeLabel}: GitHub check for ${t.id} deferred: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
      }
    }
    const flowTiming = flow ? { startedAt: flow.startedAt, completedAt: flow.completedAt } : undefined;
    const isBilledClose = (reason: string | null) => reason === "hijacked" || reason === "overrun";
    const timingFor = (reason: string | null) => (reason === "hijacked" ? undefined : flowTiming);
    const after = this.refresh(t);
    if (!after || this.isStarting(after)) return;
    if (runnerBusy) {
      if (flow?.status === "completed") {
        const otherRunner = Boolean(flow.runnerName && flow.runnerName !== runnerName(after.ref_run ?? after.id));
        const reason = after.close_reason === "unstarted" || otherRunner ? "unstarted" : endReason(after, flow);
        const mode: "unstarted" | "completed" = isBilledClose(after.close_reason)
          ? "completed"
          : (after.close_reason === "operator-paused" || reason === "unstarted" ? "unstarted" : "completed");
        this.ledger.db.transaction(() => {
          this.jit.close(after.id, outcomeOf(flow!.conclusion), reason ? UNSTARTED_JOB_NOTE : RAN_NOTE, reason);
          this.ledger.settleLostVpsOrder(after, mode, timingFor(after.close_reason));
        }).immediate();
        this.clearTrackers(after.id);
        log(`${causeLabel}: job ${after.id} already completed on GitHub, settled ${mode}`);
      } else if (flow?.status === "in_progress" && after.status === "queued" && after.gh_job_id !== null && flow.runnerName) {
        this.jit.pickupInProgress(after.gh_install!, after.gh_job_id, flow.runnerName, flow.runnerId ?? null);
        log(`${causeLabel}: runner still in_progress on GitHub for ${after.id}; deferred settlement`);
      } else {
        log(`${causeLabel}: GitHub returned 422 busy for ${after.id}; deferred settlement`);
      }
      return;
    }
    let settledMode: "machine-died" | "unstarted" | "completed" | null = null;
    this.ledger.db.transaction(() => {
      const cur = this.refresh(after);
      if (!cur || this.isStarting(cur)) return;

      if (flow?.status === "completed") {
        const otherRunner = Boolean(flow.runnerName && flow.runnerName !== runnerName(cur.ref_run ?? cur.id));
        const reason = cur.close_reason === "unstarted" || otherRunner ? "unstarted" : endReason(cur, flow);
        this.jit.close(cur.id, outcomeOf(flow.conclusion), reason ? UNSTARTED_JOB_NOTE : RAN_NOTE, reason);
        settledMode = isBilledClose(cur.close_reason)
          ? "completed"
          : (cur.close_reason === "operator-paused" || reason === "unstarted" ? "unstarted" : "completed");
        this.ledger.settleLostVpsOrder(cur, settledMode, timingFor(cur.close_reason));
        return;
      }

      if (flow?.status === "in_progress") {
        if (!flow.runnerName) return;
        if (cur.status === "queued" && cur.gh_job_id !== null) {
          const prevJobId = cur.gh_job_id;
          this.jit.pickupInProgress(cur.gh_install!, prevJobId, flow.runnerName, flow.runnerId ?? null);
          const post = this.refresh(cur);
          if (!post || post.status === "running") return;
          if (post.status === "queued" && post.gh_job_id !== null) {
            if (post.gh_job_id !== prevJobId) {
              if (!this.jit.orderAgain(post.id, post.gh_job_id, undefined, "unstarted")) {
                this.jit.close(post.id, "error", "The OpenCI runner stopped before the job started.", "unstarted");
              }
            } else {
              this.jit.close(post.id, "cancelled", "The job was already picked up or cancelled on GitHub.", "unstarted");
            }
          }
          settledMode = "unstarted";
          this.ledger.settleLostVpsOrder(post, settledMode);
          return;
        }
        if (cur.status === "running") {
          if (!runnerDeleted && flow.runnerName === runnerName(cur.ref_run ?? cur.id)) return;
          this.jit.close(cur.id, "error", "The OpenCI runner stopped before the job finished.");
          settledMode = "machine-died";
          this.ledger.settleLostVpsOrder(cur, settledMode);
          return;
        }
        settledMode = cur.status === "passed" || cur.status === "failed" || isBilledClose(cur.close_reason)
          ? "completed"
          : (cur.close_reason === "unstarted" || cur.close_reason === "operator-paused" ? "unstarted" : "machine-died");
        this.ledger.settleLostVpsOrder(cur, settledMode, timingFor(cur.close_reason));
        return;
      }

      if (flow?.status === "queued") {
        if ((cur.status === "queued" || cur.status === "running") && cur.gh_job_id !== null) {
          const wasQueued = cur.status === "queued";
          if (!this.jit.orderAgain(cur.id, cur.gh_job_id, undefined, wasQueued ? "unstarted" : null, true)) {
            this.jit.close(
              cur.id,
              "error",
              wasQueued ? "The OpenCI runner stopped before the job started." : "The OpenCI runner stopped before the job finished.",
              wasQueued ? "unstarted" : null,
            );
          }
          settledMode = wasQueued ? "unstarted" : "machine-died";
          this.ledger.settleLostVpsOrder(cur, settledMode, timingFor(cur.close_reason));
          return;
        }
        settledMode = cur.status === "passed" || cur.status === "failed" || isBilledClose(cur.close_reason) ? "completed" : "unstarted";
        this.ledger.settleLostVpsOrder(cur, settledMode, timingFor(cur.close_reason));
        return;
      }

      if (cur.status === "queued") {
        this.jit.close(cur.id, "cancelled", UNSTARTED_JOB_NOTE, "unstarted");
        settledMode = "unstarted";
      } else if (cur.status === "running") {
        this.jit.close(cur.id, "error", "The OpenCI runner stopped before the job finished.");
        settledMode = "machine-died";
      } else {
        settledMode = cur.status === "passed" || cur.status === "failed" || isBilledClose(cur.close_reason)
          ? "completed"
          : (cur.close_reason === "unstarted" || cur.close_reason === "operator-paused" ? "unstarted" : "machine-died");
      }
      this.ledger.settleLostVpsOrder(cur, settledMode, timingFor(cur.close_reason));
    }).immediate();
    if (settledMode !== null) {
      this.clearTrackers(after.id);
      log(`${causeLabel}: settled order ${after.id} as ${settledMode}`);
    }
  }

  private clearTrackers(runId: string): void {
    this.terminalSince.delete(runId);
    this.recheckedAt.delete(runId);
    this.lastSyncedAt.delete(runId);
    this.unpickedCheckedAt.delete(runId);
    this.busyElsewhere.delete(runId);
    this.overrunStops.delete(runId);
    this.lostStarts.delete(runId);
  }

  // 제한 풀(provider-a 등: 전역 1대 직렬 부팅 + 저장소당 1대)을 우선 배정하고,
  // 제한 풀이 부팅 중이거나 해당 저장소가 이미 제한 풀 1대를 점유 중이거나 가득 찼을 때 자유 풀(VPS)로 병렬 오버플로한다.
  private async startWaitingSponsor(): Promise<void> {
    this.reportStoppedLine();
    if (this.partners.stopped()) return;
    const seen = new Set<string>();
    this.startFailure = undefined;
    let startedThisTick = 0;

    while (startedThisTick < this.maxStartsPerTick && !this.partners.stopped()) {
      const now = this.now();
      const windowStart = now - START_WINDOW_MS;
      const windowRemaining = new Map<ProviderName, number>();
      const exhaustedProviders = new Set<ProviderName>();
      let anyProviderHasBudget = false;
      for (const provider of this.router.providers) {
        if ((this.providerLimitUntil.get(provider.name) ?? 0) > now) {
          exhaustedProviders.add(provider.name);
          windowRemaining.set(provider.name, 0);
          continue;
        }
        if (provider.capabilities.startPacingMs > 0) {
          const last = this.lastStartAt.get(provider.name);
          if (last !== undefined && now - last < provider.capabilities.startPacingMs) {
            exhaustedProviders.add(provider.name);
            windowRemaining.set(provider.name, 0);
            continue;
          }
        }
        const cap = provider.capabilities.startsPer10Min;
        const refused = (this.refusedAt.get(provider.name) ?? []).filter((at) => at > windowStart);
        this.refusedAt.set(provider.name, refused);
        if (!Number.isFinite(cap)) {
          windowRemaining.set(provider.name, Infinity);
          anyProviderHasBudget = true;
        } else {
          const dbStarts = this.ledger.startsSince(windowStart, provider.name);
          const rem = Math.max(0, cap - (dbStarts.length + refused.length));
          windowRemaining.set(provider.name, rem);
          if (rem > 0) anyProviderHasBudget = true;
          else exhaustedProviders.add(provider.name);
        }
      }
      if (!anyProviderHasBudget) break;
      const activeProviders = this.router.providers.filter((p) => !exhaustedProviders.has(p.name));
      const full = new Set<string>();
      const restingLabels = new Set<string>();
      for (const [key, end] of this.providerRestingUntil) {
        if (end <= now) this.providerRestingUntil.delete(key);
        else {
          const parts = key.split(":");
          const label = parts.slice(2).join(":");
          if (label) restingLabels.add(label);
        }
      }
      const failing = new Set<string>();
      for (const [key, end] of this.failingUntil) {
        if (end <= now) this.failingUntil.delete(key);
        else failing.add(key);
      }
      for (const [provider, end] of this.providerLimitUntil) {
        if (end <= now) this.providerLimitUntil.delete(provider);
      }
      const restingInstalls = new Set<number>();
      for (const [installId, end] of this.restingInstalls) {
        if (end <= now) this.restingInstalls.delete(installId);
        else restingInstalls.add(installId);
      }
      // 휴식 키가 활성인 동안에는 기억값(lastHasFreePool/lastHasRestrictedPool)으로 full 을 미리 막지 않고,
      // 대기 잡이 존재하면 최신 routedRooms()를 먼저 조회해 방금 열린 풀을 즉시 반영한다(Review #682 #1).
      if (!this.ledger.next(new Set(), seen, new Set(), false, restingInstalls)) break;

      const rooms = await this.router.routedRooms({ excludeProviders: exhaustedProviders });
      this.lastHasFreePool = rooms.hasFreePool;
      this.lastHasRestrictedPool = rooms.hasRestrictedPool;
      // 자리를 묻는 동안 정지 스위치가 켜졌을 수 있다.
      if (this.partners.stopped()) break;

      // 실제 이번 틱 rooms.hasRestrictedPool / hasFreePool 기준으로 full 라벨을 구성한다.
      for (const label of restingLabels) {
        if (activeProviders.every((p) => this.isProviderRestingForLabel(p, label, now, rooms.hasRestrictedPool, rooms.hasFreePool))) {
          full.add(label);
        }
      }

      const onlyRestricted = !rooms.hasFreePool;
      let restrictedBooting = restrictedStarting(this.ledger.db) !== null;
      // 자유 풀이 없고 제한 풀에 이미 부팅 중인 기계가 있으면 아무 잡도 시작할 수 없으므로 즉시 돌아간다.
      if (restrictedBooting && onlyRestricted) break;

      const waveFull = new Set(full);
      const waveSeen = new Set(seen);
      const waveBusyAccounts = new Set<number>();
      const waveExhaustedProviders = new Set<ProviderName>(exhaustedProviders);
      const plannedByAccount = new Map<number, number>();
      const plannedByProvider = new Map<ProviderName, number>();
      const plannedRestrictedRepos = new Set<number>();
      const batch: { ticket: JitTicket; provider: ProviderName; listing: string; rate: number; pool: PoolKind; capabilities: ProviderCapabilities }[] = [];

      for (
        let t = this.ledger.next(waveFull, waveSeen, waveBusyAccounts, onlyRestricted, restingInstalls);
        t && startedThisTick + batch.length < this.maxStartsPerTick;
        t = this.ledger.next(waveFull, waveSeen, waveBusyAccounts, onlyRestricted, restingInstalls)
      ) {
        waveSeen.add(t.id);
        if (t.user_id !== null) {
          const currentOpen = this.ledger.openCountForAccount(t.user_id);
          const planned = plannedByAccount.get(t.user_id) ?? 0;
          const limit = this.ledger.accountConcurrencyFor(t.user_id);
          if (currentOpen + planned >= limit) {
            waveBusyAccounts.add(t.user_id);
            continue;
          }
        }
        // rooms() 를 호출하기 전에 한도·페이싱·전 풀 휴식 공급자 및 (공급자, 풀) 단위 휴식을 정확히 제외한다(Review B1).
        let ticketExcluded: Set<ProviderName> | undefined;
        let ticketExcludedRestricted: Set<ProviderName> | undefined;
        let ticketExcludedFree: Set<ProviderName> | undefined;
        let anyRestrictedUnrested = false;
        let anyFreeUnrested = false;
        for (const p of activeProviders) {
          if (waveExhaustedProviders.has(p.name) || this.isProviderRestingForLabel(p, t.label, now, rooms.hasRestrictedPool, rooms.hasFreePool)) {
            (ticketExcluded ??= new Set()).add(p.name);
            continue;
          }
          if (p.capabilities.pool === "restricted" || (p.capabilities.pool === "mixed" && rooms.hasRestrictedPool)) {
            if (this.isPoolResting(p.name, "restricted", t.label, now)) (ticketExcludedRestricted ??= new Set()).add(p.name);
            else anyRestrictedUnrested = true;
          }
          if (p.capabilities.pool === "free" || (p.capabilities.pool === "mixed" && rooms.hasFreePool)) {
            if (this.isPoolResting(p.name, "free", t.label, now)) (ticketExcludedFree ??= new Set()).add(p.name);
            else anyFreeUnrested = true;
          }
        }
        if (ticketExcluded && ticketExcluded.size >= activeProviders.length) {
          waveFull.add(t.label);
          continue;
        }
        const noOnlinePools = !rooms.hasRestrictedPool && !rooms.hasFreePool;
        const repoBlockedOnRestricted = plannedRestrictedRepos.has(t.repo_id) || repoRestrictedOpen(this.ledger.db, t.repo_id);
        const allowRestricted = !restrictedBooting && !repoBlockedOnRestricted && anyRestrictedUnrested;
        const allowFree = rooms.hasFreePool && anyFreeUnrested;
        if (!noOnlinePools && !allowRestricted && !allowFree) {
          if (restrictedBooting && onlyRestricted) break;
          if (!anyRestrictedUnrested && !anyFreeUnrested) waveFull.add(t.label);
          continue;
        }

        const ahead = [...full].filter((label) => this.ledger.hasWaitingAhead(label, t.created_at, t.id, onlyRestricted)).map(runnerSize);
        const room = rooms(runnerSize(t.label), ahead, failing, {
          allowRestricted,
          allowFree,
          excludeProviders: ticketExcluded,
          excludeRestrictedProviders: ticketExcludedRestricted,
          excludeFreeProviders: ticketExcludedFree,
        });
        if (room.kind === "free") {
          seen.add(t.id);
          if (room.pool === "restricted") {
            restrictedBooting = true;
            plannedRestrictedRepos.add(t.repo_id);
          }
          const nextProviderPlanned = (plannedByProvider.get(room.provider) ?? 0) + 1;
          plannedByProvider.set(room.provider, nextProviderPlanned);
          const providerRem = windowRemaining.get(room.provider) ?? 0;
          if (
            nextProviderPlanned >= providerRem
            || nextProviderPlanned >= room.capabilities.maxConcurrentStarts
            || room.capabilities.startPacingMs > 0
          ) {
            waveExhaustedProviders.add(room.provider);
          }
          if (t.user_id !== null) {
            const nextPlanned = (plannedByAccount.get(t.user_id) ?? 0) + 1;
            plannedByAccount.set(t.user_id, nextPlanned);
            if (this.ledger.openCountForAccount(t.user_id) + nextPlanned >= this.ledger.accountConcurrencyFor(t.user_id)) {
              waveBusyAccounts.add(t.user_id);
            }
          }
          batch.push({ ticket: t, provider: room.provider, listing: room.listing, rate: room.rate, pool: room.pool, capabilities: room.capabilities });
          if (restrictedBooting && onlyRestricted) break;
          if (activeProviders.every((p) => waveExhaustedProviders.has(p.name))) break;
          continue;
        }
        if (room.kind === "busy") {
          // 제한 풀 자리가 남아 있고 실제로 휴식 중이 아닌데(anyRestrictedUnrested) 부팅 락·저장소 1대 제한 때문에 못 들어간 경우만
          // 교차 웨이브 seen 에 넣지 않는다. 제한 풀 전체가 휴식(!anyRestrictedUnrested)이면 일반 busy 로 처리해 O(N^2) 스캔과 capacity_limited 누락을 막는다(Review B2).
          if (room.restrictedBlocked && anyRestrictedUnrested) {
            if (restrictedBooting) waveFull.add(t.label);
            continue;
          }
          seen.add(t.id);
          // 페이싱/한도 때문에 일부 공급자를 제외한 상태에서는 용량 부족(WAITS.runner)으로 잘못 표시하지 않는다.
          if (exhaustedProviders.size === 0 && (!ticketExcluded || ticketExcluded.size === 0)) {
            const excludeIds = new Set([...this.startingRuns, ...batch.map((b) => b.ticket.id)]);
            this.ledger.wait(WAITS.runner, t.label, excludeIds, onlyRestricted, waveBusyAccounts);
            full.add(t.label);
          }
          waveFull.add(t.label);
        } else {
          seen.add(t.id);
          // 켜진 기계 중 이 크기가 하나도 없으면 기다려도 자리가 나지 않는다.
          this.jit.close(t.id, "error", SIZE_NOTE);
        }
      }

      if (batch.length === 0) break;
      const restingBefore = this.restingInstalls.size;
      for (const item of batch) this.startingRuns.add(item.ticket.id);
      const results = await Promise.allSettled(
        batch.map(async (item) => {
          try {
            await this.start(item.ticket, item.provider, item.listing, item.rate, item.pool, item.capabilities, onlyRestricted);
          } finally {
            this.startingRuns.delete(item.ticket.id);
          }
        }),
      );
      startedThisTick += batch.length;
      const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (rejected) throw rejected.reason;
      // 제한 풀 기동이 응답에서 이미 부팅 완료(started_at 기록)되었거나 취소/거절로 풀렸으면, 또는
      // GitHub 확인 실패로 설치가 휴식에 들어갔으면 다음 웨이브에서 다른 설치·제한 풀 잡을 이어서 기동한다.
      const hadRestricted = batch.some((item) => item.pool === "restricted");
      const restingGrew = this.restingInstalls.size > restingBefore;
      if ((!hadRestricted && !restingGrew) || (hadRestricted && restrictedStarting(this.ledger.db) !== null && !restingGrew)) break;
    }
    if (this.startFailure !== undefined) throw this.startFailure;
  }

  private async startWaitingVps(): Promise<void> {
    const vps = this.partners.vps;
    if (!vps || this.partners.stopped()) return;
    const now = this.now();
    const failing = new Set([...this.vpsFailingUntil].filter(([, end]) => end > now).map(([key]) => key));
    const resting = new Set([...this.restingInstalls].filter(([, end]) => end > now).map(([key]) => key));
    const full = new Set<string>();
    const seen = new Set<string>();
    const launches: Promise<void>[] = [];
    let vpsFailure: unknown;
    for (let i = 0; i < this.maxStartsPerTick; i++) {
      if (this.partners.stopped()) break;
      const t = this.ledger.nextPaid(full, seen, resting);
      if (!t) break;
      seen.add(t.id);
      const picked = vps.pickNode(runnerSize(t.label), failing);
      if (picked.kind === "none") {
        this.jit.close(t.id, "error", SIZE_NOTE);
        continue;
      }
      if (picked.kind === "busy") {
        this.ledger.waitRun(t.id, WAITS.runner, false);
        full.add(t.label);
        continue;
      }
      // reserveVps 직전부터 startingRuns 에 등록해 예약~startVm 사이 동시 sync 개입을 원천 차단한다.
      this.startingRuns.add(t.id);
      let prepared: { reserved: JitTicket; node: VpsNode } | null = null;
      try {
        prepared = await this.prepareVpsStart(t, picked.node, (err) => { vpsFailure ??= err; });
      } catch (err) {
        this.startingRuns.delete(t.id);
        throw err;
      }
      if (!prepared) {
        this.startingRuns.delete(t.id);
        continue;
      }
      const { reserved, node } = prepared;
      if (reserved.id !== t.id) {
        this.startingRuns.delete(t.id);
        this.startingRuns.add(reserved.id);
      }
      launches.push((async () => {
        try {
          const job = await vps.startVm(node, {
            ref: reserved.id,
            maxSeconds: reserved.order_timeout_sec ?? reserved.max_timeout_sec,
            size: runnerSize(reserved.label),
          });
          this.ledger.observe(reserved, job);
        } catch (error) {
          this.vpsFailingUntil.set(node.id, this.now() + LISTING_FAILED_MS);
          if (!(error instanceof SponsorError) || (error.status >= 500 && error.status !== 503)) {
            this.partners.log(`vps runner job for ${reserved.id} on ${node.id} uncertain: ${error instanceof Error ? error.message : String(error)}`);
            throw error;
          }
          this.ledger.release(reserved.id, WAITS.runner);
          this.partners.log(`vps runner job for ${reserved.id} on ${node.id} not started: ${error.message}`);
        } finally {
          this.startingRuns.delete(reserved.id);
        }
      })());
    }
    if (launches.length) {
      const results = await Promise.allSettled(launches);
      const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (rejected) throw rejected.reason;
    }
    if (vpsFailure !== undefined) throw vpsFailure;
  }

  private async prepareVpsStart(t: JitTicket, node: VpsNode, onTransient: (err: unknown) => void): Promise<{ reserved: JitTicket; node: VpsNode } | null> {
    const { github, vps } = this.partners;
    if (!vps) return null;
    const repo = runnerTarget(t);
    try {
      if (t.gh_runner) {
        await github.deleteRunner(repo, t.gh_runner);
        this.ledger.setRunner(t.id, null);
      }
      if (this.partners.stopped()) return null;
      const at = this.jit.rule.current(t.id, t.gh_install)?.run;
      if (!at || at.status !== "queued" || at.gh_job_id === null) return null;
      const jobId = at.gh_job_id;
      const flow = await github.job(repo, jobId);
      const afterJob = this.jit.rule.current(t.id, t.gh_install)?.run;
      if (!afterJob || afterJob.status !== "queued" || afterJob.gh_job_id !== jobId) return null;
      if (flow === null || flow.status === "completed" || flow.status === "in_progress") {
        if (flow && this.jit.rule.runForRunner(t.gh_install!, flow.runnerName, flow.runnerId)) {
          this.jit.pickupInProgress(t.gh_install!, jobId, flow.runnerName ?? null, flow.runnerId ?? null);
          const after = this.jit.rule.current(t.id, t.gh_install)?.run;
          if (after?.status !== "queued" || after.gh_job_id !== jobId) return null;
        }
        this.jit.close(t.id, "cancelled", "The job was already picked up or cancelled on GitHub.");
        return null;
      }
      if (t.gh_personal === 1) {
        const installer = this.jit.installer(t.gh_install!);
        if (installer === null) return null;
        if (!await github.isAdmin(repo, installer)) {
          this.jit.close(t.id, "error", NOT_ADMIN_NOTE);
          return null;
        }
      }
      if (flow.private) {
        this.jit.revokeRepoPublicActivity(t.repo_id);
        if (!this.jit.allowsPrivate(t.repo_id, t.gh_install!)) {
          this.jit.close(t.id, "error", CONSENT_NOTE);
          return null;
        }
      }
      if (this.partners.stopped()) return null;
    } catch (error) {
      if (!(error instanceof RepoUnavailableError)) {
        this.restingInstalls.set(t.gh_install!, this.now() + RETRY_AFTER_MS);
        onTransient(error);
      } else {
        this.jit.close(t.id, "error", t.gh_personal === 1 ? PERSONAL_ACCESS_NOTE : ACCESS_NOTE);
      }
      return null;
    }
    const reserved = this.ledger.reserveVps(t, node.id, vps.nodes, vps.heartbeatTtlMs);
    if (!reserved) return null;
    if (reserved.label !== t.label || reserved.repo_id !== t.repo_id) {
      this.ledger.release(reserved.id);
      return null;
    }
    return { reserved, node };
  }

  // 제한 풀에 오래 켜지지 않는 주문이 있으면서 대기 잡도 함께 쌓이면 운영 감시용으로 주문마다 한 번 로그에 남긴다.
  private reportStoppedLine() {
    const blocking = restrictedStarting(this.ledger.db);
    if (!blocking || blocking.id === this.reportedStop) return;
    const waiting = this.ledger.waiting(!this.lastHasFreePool, blocking.id);
    if (waiting.jobs === 0 || this.now() - Math.max(blocking.at, waiting.since) < LINE_STOPPED_MS) return;
    this.reportedStop = blocking.id;
    this.partners.log(`label line stopped: ${waiting.jobs} jobs wait for order ${blocking.id} (${blocking.label ?? "console or API run"}), whose machine is not up after ${Math.floor((this.now() - blocking.at) / 60_000)} minutes`);
  }

  private async start(t: JitTicket, providerName: ProviderName, listing: string, rate: number, pool: PoolKind, capabilities: ProviderCapabilities, onlyRestricted: boolean): Promise<void> {
    const provider = this.providerOf(providerName);
    const { github } = this.partners;
    const repo = runnerTarget(t);
    try {
      if (t.gh_runner) {
        await github.deleteRunner(repo, t.gh_runner);
        this.ledger.setRunner(t.id, null);
      }
      if (this.partners.stopped()) return;
      const at = this.jit.rule.current(t.id, t.gh_install)?.run;
      if (!at || at.status !== "queued" || at.gh_job_id === null) return;
      const jobId = at.gh_job_id;
      const flow = await github.job(repo, jobId);
      // 기다린 뒤 job 번호나 run 상태가 바뀌었으면 옛 job 의 답으로 닫지 않는다.
      const afterJob = this.jit.rule.current(t.id, t.gh_install)?.run;
      if (!afterJob || afterJob.status !== "queued" || afterJob.gh_job_id !== jobId) return;
      if (flow === null || flow.status === "completed" || flow.status === "in_progress") {
        // 함께 도는 우리 러너가 이 job 을 먼저 집었고 웹훅이 아직 안 왔을 수 있다. 닫으면 도는 job 의 러너까지 멈추므로 웹훅과 같은 규칙으로 맞바꾼다.
        if (flow && this.jit.rule.runForRunner(t.gh_install!, flow.runnerName, flow.runnerId)) {
          this.jit.pickupInProgress(t.gh_install!, jobId, flow.runnerName ?? null, flow.runnerId ?? null);
          // 규칙이 아무것도 바꾸지 않았으면 아래에서 닫는다. 그대로 두면 이 run 이 맨 앞에 남아 줄 전체를 막는다.
          const after = this.jit.rule.current(t.id, t.gh_install)?.run;
          if (after?.status !== "queued" || after.gh_job_id !== jobId) return;
        }
        this.jit.close(t.id, "cancelled", "The job was already picked up or cancelled on GitHub.");
        return;
      }
      if (t.gh_personal === 1) {
        // 저장소의 admin 이 연결한 것만 받는다. 권한은 연결한 뒤에도 바뀔 수 있어 주문할 때마다 확인한다.
        const installer = this.jit.installer(t.gh_install!);
        if (installer === null) return;
        if (!await github.isAdmin(repo, installer)) {
          this.jit.close(t.id, "error", NOT_ADMIN_NOTE);
          return;
        }
      }
      // 받은 뒤 비공개로 바뀌었거나 동의를 거둔 저장소일 수 있다. 예약 바로 앞에서 본다.
      if (flow.private) {
        this.jit.revokeRepoPublicActivity(t.repo_id);
        if (!this.jit.allowsPrivate(t.repo_id, t.gh_install!)) {
          this.jit.close(t.id, "error", CONSENT_NOTE);
          return;
        }
      }
      if (this.partners.stopped()) return;
    } catch (error) {
      return this.refuse(t, error);
    }
    // 같은 웨이브의 형제 잡이 이미 공급자 429/한도 거절을 받았으면 불필요한 GitHub 러너 발급·재시도를 건너뛴다.
    if ((this.providerLimitUntil.get(providerName) ?? 0) > this.now()) return;
    const otherProviderAvailable = this.hasOtherAvailableProvider(providerName, this.now());
    const siblingStarting = new Set([...this.startingRuns].filter((id) => id !== t.id));
    const reserved = this.ledger.reserve(t, provider.policy, rate, {
      provider: providerName,
      listing,
      pool,
      onlyRestricted,
      meteredSpend: capabilities.meteredSpend,
      excludeRunIds: siblingStarting,
      markGlobalWait: !otherProviderAvailable,
    });
    if (!reserved) {
      if (otherProviderAvailable && capabilities.meteredSpend && dailySpend(this.ledger.db, this.now()) + reservation(JIT_TIMEOUT_SEC, rate) > provider.policy.daily) {
        this.providerLimitUntil.set(providerName, this.now() + RETRY_AFTER_MS);
      }
      return;
    }
    // await 중 swap 으로 크기 티어 또는 저장소(admin 과 비공개 동의를 확인한 대상)가 바뀌었으면 예약을 풀고 다음 틱에 새 내용으로 다시 확인한다.
    if (reserved.label !== t.label || reserved.repo_id !== t.repo_id) {
      this.ledger.release(reserved.id);
      return;
    }
    const target = runnerTarget(reserved);
    const labels = tierJitLabels(reserved.label);
    let made: Awaited<ReturnType<typeof github.jitConfig>>;
    try {
      made = await github.jitConfig(target, runnerName(reserved.id), labels);
    } catch (error) {
      this.ledger.release(reserved.id);
      return this.refuse(reserved, error);
    }
    // 러너 번호는 지우기 전에 적어 둔다. 삭제가 실패(설치 정지 중 403 등)해도 다음 틱이나 쪽을 다 돈 뒤 cleanupClosed 가 다시 지운다.
    this.ledger.setRunner(reserved.id, made.runnerId);
    // jitConfig 를 기다리는 동안 설치가 중단·삭제되거나 swap 으로 repo·크기 라벨이 달라지거나 정지 스위치가 켜지면
    // 예약을 풀고 방금 만든 러너를 지우며 시작하지 않는다.
    const afterMint = this.jit.rule.current(reserved.id, reserved.gh_install)?.run;
    if (this.partners.stopped() || !afterMint || afterMint.status !== "queued" || afterMint.repo_id !== reserved.repo_id || (afterMint.runner_label ?? reserved.label) !== reserved.label) {
      this.ledger.release(reserved.id);
      await this.dropRunner(reserved.id, target, made.runnerId);
      return;
    }
    let job: RunnerJob;
    const attemptAt = this.now();
    this.lastStartAt.set(providerName, attemptAt);
    this.listingOf.set(reserved.id, listing);
    try {
      job = await provider.startRunnerJob({ jitconfig: made.encoded, ref: reserved.id, maxSeconds: reserved.max_timeout_sec, maxRate: rate, listing, ...runnerSize(reserved.label) });
    } catch (error) {
      // Sponsor error.retry_safe 가 명시되면 이를 우선 신뢰한다(true=기기 생성 미전송 확정, false=불명확).
      const limit = error instanceof SponsorError && ([402, 429].includes(error.status) || error.code === "daily_budget");
      if (!limit) this.failingUntil.set(listing, this.now() + LISTING_FAILED_MS);
      const safeToRelease = error instanceof SponsorError
        && (error.retrySafe !== undefined ? error.retrySafe : !(error.status >= 500 && error.status !== 503));
      if (!safeToRelease) throw error;
      const list = this.refusedAt.get(providerName) ?? [];
      list.push(attemptAt);
      this.refusedAt.set(providerName, list);
      const failNow = this.now();
      const canFallbackPool = !limit && pool === "restricted" && !onlyRestricted && !this.isPoolResting(providerName, "free", reserved.label, failNow);
      const canFallback = canFallbackPool || this.hasOtherAvailableProvider(providerName, failNow, limit ? undefined : reserved.label);
      this.ledger.release(reserved.id, limit ? WAITS.limit : WAITS.runner, !canFallback);
      await this.dropRunner(reserved.id, target, made.runnerId);
      this.partners.log(`runner job for ${reserved.id} not started: ${error.message}`);
      if (limit) {
        this.providerLimitUntil.set(providerName, failNow + RETRY_AFTER_MS);
        if (!canFallback) this.ledger.wait(WAITS.limit, null, this.startingRuns, onlyRestricted);
      } else {
        this.providerRestingUntil.set(`${providerName}:${pool}:${reserved.label}`, failNow + RETRY_AFTER_MS);
        if (!canFallback) this.ledger.wait(WAITS.runner, reserved.label, this.startingRuns, onlyRestricted);
      }
      return;
    }
    this.ledger.observe(t, job);
  }

  // 설치·권한 문제는 이 job 의 오류로 닫는다. GitHub 장애나 호출 한도 같은 일시 오류면 그 설치의 job 만 RETRY_AFTER_MS 쉬게 한다.
  private refuse(t: JitTicket, error: unknown): void {
    if (!(error instanceof RepoUnavailableError)) {
      this.restingInstalls.set(t.gh_install!, this.now() + RETRY_AFTER_MS);
      this.startFailure ??= error;
      return;
    }
    this.jit.close(t.id, "error", t.gh_personal === 1 ? PERSONAL_ACCESS_NOTE : ACCESS_NOTE);
  }

  private async dropRunner(id: string, repo: RunnerTarget, runnerId: number) {
    try {
      await this.partners.github.deleteRunner(repo, runnerId);
      this.ledger.setRunner(id, null);
    } catch (error) {
      if (error instanceof RepoUnavailableError) {
        this.ledger.setRunner(id, null);
        return;
      }
      this.partners.log(`runner cleanup for ${id} pending: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async resolveTerminalJob(t: JitTicket, job: RunnerJob): Promise<{ job: RunnerJob; listingsRead: boolean }> {
    if (t.backend === "vps" || job.providerListing || job.start === null || job.noCharge || job.end === null) {
      return { job, listingsRead: true };
    }
    const provider = this.providerOf(t.provider);
    let pending = this.tickListings.get(provider.name);
    if (!pending) {
      pending = provider.marketListings().catch(() => null);
      this.tickListings.set(provider.name, pending);
    }
    const listings = await pending;
    if (listings === null) return { job, listingsRead: false };
    const fresh = await provider.runnerJob(job.id, listings).catch(() => null);
    if (fresh === null) return { job, listingsRead: false };
    return { job: fresh, listingsRead: true };
  }

  private async stopBackendJob(t: JitTicket, jobId: string): Promise<void> {
    if (t.backend === "vps") {
      const vps = this.partners.vps;
      if (!vps) return;
      vps.tokens.revokeForRun(t.id);
      const node = t.vps_node ? vps.nodes.get(t.vps_node) : null;
      if (!node) return;
      await vps.agent.stopJob(node, jobId);
      return;
    }
    await this.providerOf(t.provider).stopRunnerJob(jobId);
  }

  private async locate(t: JitTicket): Promise<RunnerJob | "pending" | "lost"> {
    if (this.isStarting(t)) return "pending";
    if (t.backend === "vps") {
      const vps = this.partners.vps;
      const node = vps && t.vps_node ? vps.nodes.get(t.vps_node) : null;
      if (!vps || !node) return "lost";
      if (t.order_id) {
        const found = await vps.agent.job(node, t.order_id);
        return found ?? "lost";
      }
      const listed = await vps.agent.jobs(node);
      const found = listed.find((j) => j.ref === (t.ref_run ?? t.id));
      if (found) return found;
      return this.now() - (t.requested_at ?? 0) > START_LOST_MS ? "lost" : "pending";
    }
    const provider = this.providerOf(t.provider);
    if (t.order_id) {
      try {
        return await provider.runnerJob(t.order_id);
      } catch (error) {
        if (error instanceof SponsorError && error.status === 404) return "lost";
        throw error;
      }
    }
    let pendingList = this.tickRunnerJobs.get(provider.name);
    if (!pendingList) {
      pendingList = provider.runnerJobs();
      this.tickRunnerJobs.set(provider.name, pendingList);
    }
    const found = (await pendingList).find((j) => j.ref === (t.ref_run ?? t.id));
    if (found) return found;
    return this.now() - (t.requested_at ?? 0) > START_LOST_MS ? "lost" : "pending";
  }

  // 블루/그린 2프로세스 배포 중 다른 서버가 jitConfig 대기 중(order_id·gh_runner·started_at 모두 없음)일 때
  // 정지 스위치가 켜지면, 발주 서버의 afterMint 가 안전하게 release 할 수 있도록 90초 유예한다.
  private inPauseGrace(ticket: JitTicket, now: number): boolean {
    return ticket.order_id === null
      && ticket.gh_runner === null
      && ticket.started_at === null
      && ticket.requested_at !== null
      && now - ticket.requested_at < 90_000;
  }

  private async sync(t: JitTicket) {
    const { buyer } = this.partners;
    // 앞선 sync await 동안 start() 가 이 주문을 시작·해제했을 수 있어, 상태 변경·조회 전에 DB 최신 행을 다시 읽고 시작 중인 run 은 건너뛴다.
    const current = this.refresh(t);
    if (!current || this.isStarting(current)) return;
    let ticket = current;
    let status = ticket.status;
    const pollNow = this.now();
    if (this.partners.stopped() && this.inPauseGrace(ticket, pollNow)) return;
    if ((status === "queued" || status === "running") && this.partners.stopped()) {
      this.jit.close(ticket.id, "cancelled", "OpenCI is paused by the operator.", "operator-paused");
      status = "cancelled";
    }
    // 정상 실행(running) 중인 주문은 runningPollMs 간격 안에서 공급자 반복 폴링을 건너뛴다.
    // 부팅 중(started_at=null), 대기(queued), 종료/취소, 정지 스위치, 타임아웃/늦은 시작 임박, GitHub 대조 시점은 즉시 폴링한다.
    if (this.runningPollMs > 0
      && status === "running"
      && ticket.order_id !== null
      && ticket.started_at != null
      && !this.partners.stopped()
      && !this.overrunStops.has(ticket.id)) {
      const runDeadline = (ticket.order_timeout_sec ?? ticket.max_timeout_sec ?? JIT_TIMEOUT_SEC) * 1000 + RUNNER_OVERRUN_MS;
      const lateStart = ticket.requested_at !== null && ticket.started_at - ticket.requested_at > runDeadline;
      const nearTimeout = pollNow - ticket.started_at > runDeadline || lateStart;
      const recheckDue = (this.recheckedAt.get(ticket.id) ?? -Infinity) + JOB_RECHECK_MS <= pollNow;
      const lastSync = this.lastSyncedAt.get(ticket.id);
      if (!nearTimeout && !recheckDue && lastSync !== undefined && pollNow - lastSync < this.runningPollMs) {
        return;
      }
    }
    const job = await this.locate(ticket);
    // 기다린 뒤에는 현재 run·주문을 다시 읽는다. 주문이 다른 run 으로 옮겨졌거나 닫혔으면 이 티켓은 끝이다.
    const refreshed = this.refresh(ticket);
    if (!refreshed || this.isStarting(refreshed)) return;
    ticket = refreshed;
    status = ticket.status;
    if (this.partners.stopped() && this.inPauseGrace(ticket, this.now())) return;
    if ((status === "queued" || status === "running") && this.partners.stopped()) {
      this.jit.close(ticket.id, "cancelled", "OpenCI is paused by the operator.", "operator-paused");
      status = "cancelled";
    }
    if (job === "pending") return;
    if (job === "lost") {
      if (ticket.backend === "vps") {
        await this.reconcileLostVpsOrder(ticket, `vps job ${ticket.order_id ?? ticket.id} lost on node ${ticket.vps_node ?? "unknown"}`);
        return;
      }
      return this.conclude(ticket, status, null);
    }
    // A stale snapshot must not drive a settle, stop or close with older seconds or charge.
    if (!this.ledger.observe(ticket, job)) return;
    const now = this.now();
    if (job.status === "starting" || job.status === "running") {
      if (job.status === "running" && status === "running") this.lastSyncedAt.set(ticket.id, now);
      // GitHub이 job을 이미 끝냈는데 완료 웹훅이 오지 않았을 수 있다. run 이 아직 진행 중이면 GitHub 의 job 상태를 대조해 먼저 닫는다.
      if (status === "queued" || status === "running") {
        const last = this.recheckedAt.get(ticket.id);
        if (last === undefined || now - last >= JOB_RECHECK_MS) {
          const at = this.refresh(ticket);
          if (!at) return;
          ticket = at;
          status = ticket.status;
          const jobId = ticket.gh_job_id;
          if (jobId === null) return;
          this.recheckedAt.set(ticket.id, now);
          const flow = await this.partners.github.job(runnerTarget(ticket), jobId)
            .catch((error) => { if (error instanceof RepoUnavailableError) return null; throw error; });
          const after = this.refresh(ticket);
          // The job number or order changed while GitHub was answering; discard the old job's answer (#502).
          if (!after || after.gh_job_id !== jobId) return;
          ticket = after;
          status = ticket.status;
          // 시작 웹훅을 놓쳤다. 러너 이름이 아직 없으면 누가 집었는지 모르므로 다음에 다시 묻는다.
          if (status === "queued" && flow?.status === "in_progress") {
            if (flow.runnerName) this.jit.pickupInProgress(ticket.gh_install!, jobId, flow.runnerName, flow.runnerId ?? null);
            return;
          }
          if (status === "queued" || status === "running") {
            if (flow === null || flow.status === "completed") {
              const outcome = flow === null ? "error" : outcomeOf(flow.conclusion);
              const reason = flow && endReason(ticket, flow);
              this.jit.close(ticket.id, outcome, flow === null ? "The OpenCI runner stopped before the job finished." : reason ? UNSTARTED_JOB_NOTE : RAN_NOTE, reason);
              status = this.ledger.status(ticket.id) ?? outcome;
            }
          }
        }
      }
      // 기계는 켜졌는데 job 을 집지 않았다. 놀고 있으면 새 기계로 바꾸고, 다른 job 을 도는 중이면 그것이 우리 job 인지 확인한다.
      if (job.status === "running" && job.start !== null && status === "queued" && now - job.start >= UNPICKED_RUNNING_MS && ticket.gh_job_id !== null
        && now - (this.unpickedCheckedAt.get(ticket.id) ?? -Infinity) >= JOB_RECHECK_MS) {
        this.unpickedCheckedAt.set(ticket.id, now);
        const replaced = await this.replaceMachine(ticket, MACHINE_LATE_NOTE, true);
        // 닫힌 옛 run 의 기계는 다음 틱에 평소 순서로 멈추고 정산한다.
        if (replaced === "none") this.jit.close(ticket.id, "error", UNTAKEN_NOTE);
        if (replaced !== "busy") {
          this.busyElsewhere.delete(ticket.id);
          return;
        }
        const sibling = await this.runningSibling(ticket);
        if (sibling === "unknown") return;
        if (sibling !== "none") {
          this.jit.pickupInProgress(ticket.gh_install!, sibling.jobId, sibling.runnerName, sibling.runnerId);
          return;
        }
        // GitHub 은 러너가 바빠진 뒤에도 잠시 job 을 대기 중이라고 답할 수 있다. 두 번 이어서 확인된 뒤에만 닫는다.
        if (!this.busyElsewhere.has(ticket.id)) {
          this.busyElsewhere.add(ticket.id);
          return;
        }
        if (this.refresh(ticket)?.status === "queued") {
          this.jit.close(ticket.id, "error", "The OpenCI runner picked up a job that was not an OpenCI job.", "hijacked");
        }
        return;
      }
      const over = status !== "queued" && status !== "running";
      const exited = over && (status !== "passed" && status !== "failed" || now - (ticket.run_finished ?? now) >= RUNNER_EXIT_GRACE_MS);
      // start 를 보고하지 않은 job 은 UNSTARTED_JIT_MS (10분) 뒤 시작되지 않은 것으로 보고 정지·정산한다. GitHub 이 도는 중이라고 한 job 은 아니다.
      // 한도+overrun 을 넘겼거나 한도+overrun 을 넘겨 늦게 시작한 job 은 runDeadline 으로 정지한다.
      const runDeadline = (ticket.order_timeout_sec ?? ticket.max_timeout_sec ?? JIT_TIMEOUT_SEC) * 1000 + RUNNER_OVERRUN_MS;
      const deadline = job.start !== null || status === "running" ? runDeadline : UNSTARTED_JIT_MS;
      const late = ticket.requested_at !== null && job.start !== null && job.start - ticket.requested_at > runDeadline;
      const overrun = job.start !== null
        ? now - job.start > deadline || late
        : ticket.requested_at !== null && now - ticket.requested_at > deadline;
      if (overrun || this.overrunStops.has(ticket.id)) return this.stopOverrun(ticket, status, job);
      if (exited) {
        const stopCheck = this.refresh(ticket);
        if (!stopCheck) return;
        // 진행 중인 job 의 러너를 멈추지 않는다: 정지 스위치나 시간 초과가 아닌 취소/오류 러너가
        // 실제로 형제 job 을 실행 중이면(GitHub job 의 runner_name) 같은 귀속 규칙을 적용하고 멈추지 않는다.
        if ((status === "cancelled" || status === "error") && !this.partners.stopped()) {
          const sibling = await this.runningSibling(stopCheck);
          if (sibling === "unknown") return;
          if (sibling !== "none") {
            this.jit.pickupInProgress(stopCheck.gh_install!, sibling.jobId, sibling.runnerName, sibling.runnerId);
            return;
          }
        }
        // 정지 스위치는 무엇이 돌든 멈춘다. 그 밖에는 러너가 다른 job 을 새로 받을 수 없게 한 뒤에만 멈춘다.
        if (!this.partners.stopped() && !await this.deregister(stopCheck)) return;
        // The lookups awaited GitHub; re-read the order so a webhook that moved it during the wait is not stopped.
        if (!this.refresh(stopCheck)) return;
        await this.stopBackendJob(stopCheck, job.id);
      }
      return;
    }
    await this.conclude(ticket, status, job);
  }

  // 한도+overrun 을 넘긴 job 은 접수된 정지 요청이 상한(보통 MAX_OVERRUN_STOPS)이 될 때까지 OVERRUN_STOP_RETRY_MS 간격으로 다시 보내고,
  // 그 뒤에도 provider 가 running 이면 run 과 주문을 정산한다. 접수되지 않은 요청이 MAX_STOP_FAILURES 번 이어지면 예약을 유지한 채 닫아
  // machineStarting 교착을 푼다. start 를 한 번도 보고하지 않은 job 은 접수된 정지 요청 한 번과 러너 삭제로 바로 정산한다.
  private async stopOverrun(t: JitTicket, status: RunStatus, job: RunnerJob) {
    const fresh = this.refresh(t);
    if (!fresh) return;
    t = fresh;
    status = t.status;
    const now = this.now();
    // 켜지지 않은 기계의 job 은 새 기계로 넘기고, 이 주문만 아래에서 멈추고 정산한다. GitHub 이 답하지 않아도 끝없이 기다리지는 않는다.
    if (job.start === null && status === "queued" && t.requested_at !== null && now - t.requested_at <= UNSTARTED_JIT_MS + REPLACE_CONFIRM_MS) {
      const replaced = await this.replaceMachine(t, MACHINE_LATE_NOTE, true);
      if (replaced === "taken" || replaced === "busy" || replaced === "unsure") return;
      const after = this.refresh(t);
      if (!after) return;
      t = after;
      status = t.status;
    }
    let seen = this.overrunStops.get(t.id);
    if (!seen) {
      const runDeadline = (t.order_timeout_sec ?? t.max_timeout_sec ?? JIT_TIMEOUT_SEC) * 1000 + RUNNER_OVERRUN_MS;
      const neverStarted = job.start === null;
      const late = !neverStarted && t.requested_at !== null && job.start! - t.requested_at > runDeadline;
      seen = { count: 0, failed: 0, at: now, note: neverStarted || late ? UNSTARTED_NOTE : OVERRUN_NOTE, max: neverStarted ? 1 : MAX_OVERRUN_STOPS };
      this.overrunStops.set(t.id, seen);
    } else {
      // 정지가 거절된 사이에 늦게라도 시작한 job 은 달리는 job 이므로 같은 상한(두 번)까지 정지를 확인한다.
      if (job.start !== null && seen.max === 1) seen.max = MAX_OVERRUN_STOPS;
      if (seen.count < seen.max && now - seen.at < OVERRUN_STOP_RETRY_MS) return;
    }
    if (seen.count < seen.max) {
      seen.at = now;
      try {
        await this.stopBackendJob(t, job.id);
      } catch (error) {
        seen.failed += 1;
        if (seen.failed >= MAX_STOP_FAILURES) {
          this.partners.log(`runner stop for ${t.id} failed ${seen.failed} times; settling as error and keeping reservation: ${error instanceof Error ? error.message : String(error)}`);
          if (status === "queued" || status === "running") {
            this.jit.close(t.id, "error", seen.note, overrunReason(status, seen.note));
            status = this.ledger.status(t.id) ?? "error";
          }
          if ((status === "cancelled" || status === "error" || job.start === null) && t.gh_runner) await this.dropRunner(t.id, runnerTarget(t), t.gh_runner);
          this.ledger.settle(t, null, false, this.providerOf(t.provider).capabilities.meteredSpend);
          this.terminalSince.delete(t.id);
          this.recheckedAt.delete(t.id);
          this.lastSyncedAt.delete(t.id);
          this.unpickedCheckedAt.delete(t.id);
          this.busyElsewhere.delete(t.id);
          this.overrunStops.delete(t.id);
          return;
        }
        // 정지가 접수되지 않았으면 상한 전에는 정산하지 않는다. job 이 계속 돌 수 있으므로 다음 간격에 다시 요청한다.
        this.partners.log(`runner stop for ${t.id} not accepted: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const after = this.refresh(t);
      if (!after) return;
      t = after;
      status = t.status;
      seen.count += 1;
      if (seen.count < seen.max) return;
    }
    if (status === "queued" || status === "running") {
      this.jit.close(t.id, "error", seen.note, overrunReason(status, seen.note));
      status = this.ledger.status(t.id) ?? "error";
    }
    // 끝까지 돈 job 의 일회용 러너는 스스로 사라지므로, 취소·오류로 끝났거나 시작조차 안 한 경우만 GitHub 에서 지운다.
    if ((status === "cancelled" || status === "error" || job.start === null) && t.gh_runner) await this.dropRunner(t.id, runnerTarget(t), t.gh_runner);
    this.ledger.settle(t, job, true, this.providerOf(t.provider).capabilities.meteredSpend);
    this.terminalSince.delete(t.id);
    this.recheckedAt.delete(t.id);
    this.lastSyncedAt.delete(t.id);
    this.unpickedCheckedAt.delete(t.id);
    this.busyElsewhere.delete(t.id);
    this.overrunStops.delete(t.id);
  }

  /**
   * A start that failed on sponsor's side (HTTP 502) leaves no job, and sponsor does not try it again. While GitHub still waits for
   * a runner the run goes back to the queue (openci#615). It keeps its ref, for which sponsor never makes a second job.
   */
  private async startAgain(t: JitTicket): Promise<boolean> {
    const lost = (this.lostStarts.get(t.id) ?? 0) + 1;
    if (lost >= MAX_LOST_STARTS || t.order_id !== null || t.gh_job_id === null) return false;
    const flow = await this.partners.github.job(runnerTarget(t), t.gh_job_id)
      .catch((error) => { if (error instanceof RepoUnavailableError) return null; throw error; });
    if (flow?.status !== "queued") return false;
    const after = this.refresh(t);
    if (!after || after.status !== "queued" || after.gh_job_id !== t.gh_job_id || after.order_id !== null) return after === null;
    this.lostStarts.set(t.id, lost);
    if (after.backend === "vps") this.partners.vps?.tokens.revokeForRun(t.id);
    this.ledger.release(t.id);
    if (after.gh_runner) await this.dropRunner(t.id, runnerTarget(after), after.gh_runner);
    return true;
  }

  /**
   * 기계가 job 을 집기 전에 죽었거나 늦으면 같은 job 을 새 기계로 다시 발주한다. 그대로 닫으면 GitHub 의 job 이 맡을 러너 없이 계속 기다린다.
   * 러너 등록을 먼저 지우면 그 러너는 더 집을 수 없으므로, 그다음에 GitHub 이 아직 맡은 러너 없이 대기 중이라고 답할 때만 넘긴다.
   * `alive`: 기계가 살아 있으면 GitHub 이 러너를 지우지 않을 때(422, 어떤 job 을 도는 중) 넘기지 않고 `busy` 로 답한다. 죽은 기계의 422 는 지난 상태다.
   * `taken`: 이 job 은 이미 시작했거나 끝났다. `unsure`: GitHub 의 답을 받지 못했다. `none`: 더 넘길 수 없다. 옛 주문은 부른 쪽이 정산한다.
   */
  private async replaceMachine(t: JitTicket, note?: string, alive = false): Promise<"replaced" | "taken" | "busy" | "unsure" | "none"> {
    const { github, log } = this.partners;
    let busy = false;
    if (t.gh_runner) {
      try {
        await github.deleteRunner(runnerTarget(t), t.gh_runner);
        this.ledger.setRunner(t.id, null);
      } catch (error) {
        const gone = error instanceof RepoUnavailableError || error instanceof GitHubError && error.suspended;
        busy = error instanceof GitHubError && error.status === 422;
        if (!gone && !busy) {
          log(`runner of ${t.id} not replaced: ${error instanceof Error ? error.message : String(error)}`);
          return "unsure";
        }
      }
    }
    const beforeJob = this.refresh(t);
    const jobId = beforeJob?.gh_job_id;
    if (!beforeJob || !jobId) return "none";
    const flow = await github.job(runnerTarget(beforeJob), jobId)
      .catch((error) => { if (error instanceof RepoUnavailableError) return null; throw error; });
    const at = this.refresh(t);
    if (!at || at.status !== "queued" || at.gh_job_id !== jobId) return "taken";
    if (flow === null) return "none";
    if (flow.status !== "queued" || flow.runnerName) {
      if (flow.status === "in_progress" && flow.runnerName) this.jit.pickupInProgress(at.gh_install!, jobId, flow.runnerName, flow.runnerId ?? null);
      return "taken";
    }
    if (busy && alive) return "busy";
    if (!this.jit.orderAgain(t.id, jobId, note, t.backend === "vps" ? "unstarted" : null)) return "none";
    // Sponsor 공급처가 잠그는 중일 수 있으므로 해당 공급자·풀·라벨만 30초 쉬고, VPS 실패는 해당 노드만 후순위로 미룬다.
    if (t.backend === "vps") {
      if (t.vps_node) this.vpsFailingUntil.set(t.vps_node, this.now() + LISTING_FAILED_MS);
    } else {
      this.providerRestingUntil.set(`${this.providerOf(at.provider).name}:${at.pool ?? "restricted"}:${at.label}`, this.now() + RETRY_AFTER_MS);
    }
    return "replaced";
  }

  private close(t: JitTicket, job: RunnerJob | null, listingsRead = true) {
    const ref = t.ref_run ?? t.id;
    const listing = this.listingOf.get(ref) ?? t.listing;
    if (listing && job?.status === "failed") this.failingUntil.set(listing, this.now() + LISTING_FAILED_MS);
    if (t.backend === "vps" && t.vps_node && job?.status === "failed") this.vpsFailingUntil.set(t.vps_node, this.now() + LISTING_FAILED_MS);
    this.listingOf.delete(ref);
    this.ledger.settle(t, job, listingsRead, this.providerOf(t.provider).capabilities.meteredSpend);
    this.terminalSince.delete(t.id);
    this.recheckedAt.delete(t.id);
    this.lastSyncedAt.delete(t.id);
    this.unpickedCheckedAt.delete(t.id);
    this.busyElsewhere.delete(t.id);
    this.overrunStops.delete(t.id);
    this.lostStarts.delete(t.id);
  }

  // 주문이 끝났다. job 의 결과는 GitHub 웹훅이 정하고, 오지 않으면 GitHub 에 직접 묻는다.
  private async conclude(t: JitTicket, current: RunStatus, job: RunnerJob | null) {
    const now = this.now();
    let ticket = this.refresh(t);
    if (!ticket) return;
    let status = ticket.status;
    if (job === null && status === "queued" && await this.startAgain(ticket)) return;
    // 멈춘 채 시작한 적이 없는 기계는, 늦어서 우리가 멈춘 직후 서버가 다시 켜진 것이다.
    if (job !== null && status === "queued" && (job.status === "failed" || job.status === "stopped" && job.start === null)) {
      if (await this.replaceMachine(ticket) === "unsure" && now - (job.end ?? ticket.requested_at ?? 0) < REPLACE_CONFIRM_MS) return;
      const at = this.refresh(ticket);
      if (!at) return;
      ticket = at;
      status = ticket.status;
    }
    if (status === "queued" || status === "running") {
      if (job?.start != null) {
        if (job.end === null && !this.terminalSince.has(ticket.id)) this.terminalSince.set(ticket.id, now);
        const ended = job.end ?? this.terminalSince.get(ticket.id)!;
        if (now - ended < COMPLETED_WEBHOOK_WAIT_MS) return;
      }
      let flow: { status: string; conclusion: string | null; runnerName?: string | null } | null = null;
      if (job !== null) {
        const at = this.refresh(ticket);
        if (!at) return;
        ticket = at;
        const jobId = ticket.gh_job_id;
        if (jobId !== null) {
          flow = await this.partners.github.job(runnerTarget(ticket), jobId)
            .catch((error) => { if (error instanceof RepoUnavailableError) return null; throw error; });
          const after = this.refresh(ticket);
          // The job number or order changed while GitHub was answering; discard the old job's answer (#502).
          if (!after || after.gh_job_id !== jobId) return;
          ticket = after;
          status = ticket.status;
        }
      }
      if (status === "queued" || status === "running") {
        if (flow?.status === "completed") {
          status = outcomeOf(flow.conclusion);
          const reason = endReason(ticket, flow);
          this.jit.close(ticket.id, status, reason ? UNSTARTED_JOB_NOTE : RAN_NOTE, reason);
        } else {
          const untaken = status === "queued" && flow?.status === "queued";
          status = "error";
          this.jit.close(ticket.id, status, job === null ? "The OpenCI runner did not start." : untaken
            ? UNTAKEN_NOTE
            : job.start === null
            ? "The OpenCI runner could not start." : "The OpenCI runner stopped before the job finished.");
        }
      }
    }
    // 끝까지 돈 job 의 일회용 러너는 스스로 사라진다. 그렇지 않거나 시작조차 안 한 경우만 GitHub 에서 지운다.
    if ((status === "cancelled" || status === "error" || job?.start === null) && ticket.gh_runner) await this.dropRunner(ticket.id, runnerTarget(ticket), ticket.gh_runner);
    if (ticket.backend === "vps") this.partners.vps?.tokens.revokeForRun(ticket.id);
    const resolved = job !== null && (job.status === "done" || job.status === "stopped" || job.status === "failed")
      ? await this.resolveTerminalJob(ticket, job)
      : { job, listingsRead: true };
    this.close(ticket, resolved.job, resolved.listingsRead);
  }
}

export function createJitPump(config: Config, db: Database, github: Partners["github"] | null, env: Record<string, string | undefined>, log: (message: string) => void) {
  if (!github || !config.sponsorOnly || env.OPENCI_BUY !== "1") return null;
  if (!config.stopFile || !config.publicRepos) throw new Error("buyer requires a stop switch and public limits");
  const store = new Store(db, config, Date.now);
  const buyer = new Sponsor(readFileSync(env.OPENCI_BUYER_KEY_FILE ?? "", "utf8").trim(), spendPolicy(env), sponsorBase(env));
  const hasVpsAuth = Boolean(config.vpsAgentToken) || (config.vpsNodeTokens?.size ?? 0) > 0;
  const vps = hasVpsAuth
    ? new VpsBackend(db, new HttpVpsAgentClient({ defaultToken: config.vpsAgentToken, nodeTokens: config.vpsNodeTokens }), Date.now, log)
    : null;
  const ledger = new JitLedger(db, store, new JitStore(db, store, config, Date.now), Date.now);
  return new JitPump(ledger, {
    github,
    buyer,
    vps,
    restrictedSuppliers: config.restrictedProviders,
    maxStartsPerTick: config.jitMaxConcurrentStarts,
    startPacingMs: config.sponsorStartPacingMs,
    startsPer10Min: config.sponsorStartsPer10Min,
    runningPollMs: config.jitRunningPollMs,
    stopped: () => existsSync(config.stopFile!),
    log,
  });
}
