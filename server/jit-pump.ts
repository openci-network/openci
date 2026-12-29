import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import type { Config } from "./config";
import { balanceSql, NO_LIMIT } from "./credits";
import { dailySpend, heldMsSql, machineStarting } from "./sponsor-ledger";
import { Sponsor, SponsorError, sponsorBase, reservation, spendPolicy, WAITS, type Listing, type RunnerJob, type SpendPolicy, type WaitReason } from "./sponsor";
import { GitHubError, RepoUnavailableError, type RunnerApps, type RunnerTarget } from "./github";
import { CONSENT_NOTE, JIT_TIMEOUT_SEC, type JitCloseReason, JitStore, MACHINE_LATE_NOTE, outcomeOf, runnerName, runnerSize, tierJitLabels } from "./jit";
import { amountVerdict, ChargeFill } from "./sponsor-charge";
import { Store } from "./store";
import type { RunStatus } from "./types";

// sponsor 은 계정마다 10분에 30번까지 시작을 받고 거절한 시도도 센다. 두 서버의 시계와 응답 시간 차이만큼 조금 더 길게 센다.
const MAX_STARTS_PER_WINDOW = 30;
const START_WINDOW_MS = 10 * 60_000 + 5_000;
const MAX_STARTS_PER_TICK = 5;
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
const ACTIVE_PAGE = 20;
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

type JitOrderRow = { state: string; started_at: number | null; seconds: number | null; ended_at: number | null; finished_at: number | null; close_reason: string | null; run_status: RunStatus; run_started: number | null; account: number | null };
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
  requested_at: number | null;
  ref_run: string | null;
  order_id: string | null;
  gh_runner: number | null;
  close_reason: string | null;
};

const JOIN = `SELECT r.id,r.repo,r.repo_id,r.user_id,r.status,r.runner_label AS label,r.gh_install,r.gh_personal,r.gh_job_id,r.created_at,r.finished_at AS run_finished,
  o.requested_at,o.ref_run,o.order_id,o.gh_runner,o.close_reason
  FROM runs r LEFT JOIN sponsor_orders o ON o.run_id=r.id`;
// 같은 저장소(repo_id)의 JIT 실행은 한 번에 한 기계(열린 주문 1건)에서만 돌고, 같은 저장소의 나머지 잡은 대기열에서 기다린다.
// 비상관 IN 서브쿼리로 sponsor_spend(finished_at, requested_at) 인덱스를 타게 해 과거 runs 이력이 커져도 현재 활성 주문 수에만 비례한다.
const REPO_IDLE = `r.repo_id NOT IN (SELECT r2.repo_id FROM sponsor_orders o2 JOIN runs r2 ON r2.id=o2.run_id
  WHERE o2.finished_at IS NULL AND o2.requested_at IS NOT NULL AND r2.source='jit' AND r2.repo_id IS NOT NULL)`;

type RepoRow = { repo: string; repo_id: number; gh_install: number | null; gh_personal: number };
const runnerTarget = (row: RepoRow): RunnerTarget => ({ installationId: row.gh_install!, repoId: row.repo_id, fullName: row.repo, personal: row.gh_personal === 1 });

// JIT 주문도 sponsor_orders 에 run_id 로 한 줄이다. 그래서 크레딧(spentSql)·일일 지출·활동 집계가 디스패치 주문과 같은 장부를 읽는다.
export class JitLedger {
  constructor(readonly db: Database, private store: Store, readonly jit: JitStore, private now: () => number) {}

  // after 보다 뒤의 주문만 requested_at, id 순서로 최대 ACTIVE_PAGE 건 돌려준다. 커서가 없으면 첫 쪽이다.
  active(after: ActiveCursor | null = null): JitTicket[] {
    return this.db.query<JitTicket, [number | null, string | null]>(`${JOIN} WHERE r.source='jit' AND o.requested_at IS NOT NULL
      AND o.finished_at IS NULL AND (?1 IS NULL OR o.requested_at > ?1 OR (o.requested_at = ?1 AND r.id > ?2))
      ORDER BY o.requested_at, r.id LIMIT ${ACTIVE_PAGE}`).all(after?.requestedAt ?? null, after?.id ?? null);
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

  // 온 순서대로 다음 run. 같은 저장소(repo_id)는 한 번에 한 기계(열린 주문 1건)에서만 돌고 나머지 잡은 대기열에 두며,
  // 다른 저장소의 잡은 비어 있는 기계(Sponsor.lockedRooms)에 바로 별도 기계를 띄운다.
  // 줄은 라벨(기계 크기)마다 따로다. full 에 든 라벨은 이번 틱에 맞는 기계가 없으니 건너뛴다. seen 은 이번 틱에 이미 고른 run 이다.
  // 잔고가 거절선 이하인 계정의 이미 대기 중인 run 도 시작하지 않는다.
  // 연결된 사용자가 없는 조직의 run 은 주문하지 않고 대기열에 둔다(JitStore.adopt 가 사용자가 생기면 붙인다).
  hasWaitingAhead(label: string, beforeOrAt: number, excludeRunId: string): boolean {
    return this.db.query<{ ok: number }, [string, number, string]>(
      `SELECT 1 AS ok FROM runs r LEFT JOIN sponsor_orders o ON o.run_id=r.id
       WHERE r.source='jit' AND r.status='queued' AND o.requested_at IS NULL
       AND r.user_id IS NOT NULL AND r.gh_install IS NOT NULL
       AND ${REPO_IDLE}
       AND r.runner_label=? AND r.created_at<=? AND r.id<>? LIMIT 1`
    ).get(label, beforeOrAt, excludeRunId) !== null;
  }

  // resting 에 든 설치는 GitHub 확인이 방금 실패해 쉬는 중이다.
  next(full: ReadonlySet<string> = new Set(), seen: ReadonlySet<string> = new Set(), resting: ReadonlySet<number> = new Set()): JitTicket | null {
    return this.startable("r.runner_label NOT IN (SELECT value FROM json_each($full)) AND r.id NOT IN (SELECT value FROM json_each($seen)) AND r.gh_install NOT IN (SELECT value FROM json_each($resting))",
      { full: JSON.stringify([...full]), seen: JSON.stringify([...seen]), resting: JSON.stringify([...resting]) });
  }

  private startable(which: string, params: Record<string, string>): JitTicket | null {
    const checkHeld = this.store.credits.refuse !== NO_LIMIT;
    const held = checkHeld
      ? `AND ${balanceSql("r.user_id")} * 1000 - ${heldMsSql("r.user_id")} > $refuse * 1000`
      : "";
    return this.db.query<JitTicket, Record<string, string | number>>(`${JOIN} WHERE r.source='jit' AND r.status='queued' AND o.requested_at IS NULL
      AND ${which}
      AND r.user_id IS NOT NULL AND r.gh_install IS NOT NULL
      AND ${REPO_IDLE}
      AND (o.last_seen IS NULL OR o.last_seen <= $lastSeen)
      AND ${balanceSql("r.user_id")} > $refuse ${held}
      ORDER BY ${balanceSql("r.user_id")} <= $back,r.created_at,r.id LIMIT 1`)
      .get({ lastSeen: this.now() - RETRY_AFTER_MS, back: this.store.credits.backOfQueue, refuse: this.store.credits.refuse, now: this.now(), ...params });
  }

  // 하루 상한에서 job 한 건의 최악 비용(고른 매물의 초당 단가 x 제한 시간)을 미리 잡는다. 끝나면 실제 청구액으로 바뀐다.
  // await 동안 swap 으로 바뀐 runner_label·repo 등을 놓치지 않도록 트랜잭션 안에서 다시 읽은 최신 티켓을 반환한다.
  reserve(t: JitTicket, policy: SpendPolicy, rateUusdPerSec: number): JitTicket | null {
    return this.db.transaction(() => {
      if (machineStarting(this.db)) return null;
      // 고른 뒤 GitHub 을 기다리는 동안 닫혔거나 swap 으로 내용이 바뀌었을 수 있다.
      const current = this.startable("r.id = $id", { id: t.id });
      if (!current) return null;
      const now = this.now();
      const reserved = reservation(JIT_TIMEOUT_SEC, rateUusdPerSec);
      if (dailySpend(this.db, now) + reserved > policy.daily) {
        if (this.wait(WAITS.limit)) console.error("OpenCI: the daily spending limit is reached, so new runner jobs wait");
        return null;
      }
      this.db.query(`INSERT INTO sponsor_orders(run_id,ref_run,state,requested_at,reserved,timeout_sec,last_seen)
        VALUES (?,?,'dispatching',?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET
        ref_run=excluded.ref_run,state='dispatching',capacity_limited=0,requested_at=excluded.requested_at,reserved=excluded.reserved,
        timeout_sec=excluded.timeout_sec,last_seen=excluded.last_seen`).run(current.id, current.id, now, reserved, JIT_TIMEOUT_SEC, now);
      // 이 저장소에 활성 기계가 생겼으므로 같은 저장소의 다른 대기 행에 남아 있던 용량/한도 대기 표시는 지운다.
      // 바깥 sponsor_spend(finished_at, requested_at)로 현재 미발주 waiting 행만 좁힌 뒤 runs PK 를 O(1) 조회한다.
      this.db.query(`UPDATE sponsor_orders SET capacity_limited=0
        WHERE requested_at IS NULL AND finished_at IS NULL AND capacity_limited<>0
        AND EXISTS (SELECT 1 FROM runs r WHERE r.id=sponsor_orders.run_id AND r.source='jit' AND r.status='queued' AND r.repo_id=?)`).run(current.repo_id);
      return current;
    }).immediate();
  }

  // 돈 상한과 sponsor 계정 한도는 기다리는 라벨 실행 모두에게 같으므로 모두 RETRY_AFTER_MS 쉰다. 처음 이 이유로 기다리는 실행이 있으면 true.
  wait(reason: typeof WAITS.limit): boolean;
  // 기계를 기다리는 것은 그 라벨의 줄뿐이다. last_seen 을 그대로 두어, 자리가 나면 다음 틱에 바로 배정한다.
  wait(reason: typeof WAITS.runner, label: string): boolean;
  wait(reason: WaitReason, label: string | null = null): boolean {
    return this.db.transaction(() => {
      const news = this.db.query(`SELECT 1 FROM runs r LEFT JOIN sponsor_orders o ON o.run_id=r.id WHERE r.source='jit' AND r.status='queued'
        AND o.requested_at IS NULL AND o.finished_at IS NULL AND COALESCE(o.capacity_limited,0)<>?1 AND (?2 IS NULL OR r.runner_label=?2) AND ${REPO_IDLE} LIMIT 1`).get(reason, label) !== null;
      this.db.query(`INSERT INTO sponsor_orders(run_id,state,capacity_limited,last_seen)
        SELECT r.id,'waiting',?1,?2 FROM runs r WHERE r.source='jit' AND r.status='queued' AND (?3 IS NULL OR r.runner_label=?3) AND ${REPO_IDLE}
        ON CONFLICT(run_id) DO UPDATE SET state='waiting',capacity_limited=excluded.capacity_limited,last_seen=COALESCE(excluded.last_seen,sponsor_orders.last_seen)
        WHERE sponsor_orders.requested_at IS NULL AND sponsor_orders.finished_at IS NULL`).run(reason, label === null ? this.now() : null, label);
      return news;
    }).immediate();
  }

  // 발주를 기다리는 라벨 job 수와 그중 가장 먼저 온 시각. 다른 저장소의 이미 실행 중인 기계 때문에 기다리는 잡은 빼고,
  // 지금 켜지지 않고 있는 주문(blockingRunId)에 막힌 잡만 센다.
  waiting(blockingRunId: string | null = null): { jobs: number; since: number } {
    return this.db.query<{ jobs: number; since: number }, [string | null]>(`SELECT COUNT(*) AS jobs, COALESCE(MIN(r.created_at),0) AS since FROM runs r LEFT JOIN sponsor_orders o ON o.run_id=r.id
      WHERE r.source='jit' AND r.status='queued' AND r.user_id IS NOT NULL AND o.requested_at IS NULL
      AND r.repo_id NOT IN (SELECT r2.repo_id FROM sponsor_orders o2 JOIN runs r2 ON r2.id=o2.run_id
        WHERE o2.finished_at IS NULL AND o2.requested_at IS NOT NULL AND r2.source='jit' AND r2.repo_id IS NOT NULL AND (?1 IS NULL OR r2.id <> ?1))`).get(blockingRunId)!;
  }

  // 이 시각 뒤에 발주한 시각들. 서버를 다시 켜도 시작 한도를 이어서 센다.
  startsSince(since: number): number[] {
    return this.db.query<{ at: number }, [number]>("SELECT o.requested_at AS at FROM sponsor_orders o JOIN runs r ON r.id=o.run_id WHERE r.source='jit' AND o.requested_at > ?").all(since).map((row) => row.at);
  }

  // 시작되지 않은 것이 확실할 때만 예약을 되돌린다. run 은 대기열에 남고 RETRY_AFTER_MS 뒤에 다시 뽑힌다.
  release(id: string, reason: WaitReason = WAITS.runner) {
    this.db.query(`UPDATE sponsor_orders SET state='waiting',requested_at=NULL,reserved=0,capacity_limited=?,last_seen=?
      WHERE run_id=? AND order_id IS NULL AND finished_at IS NULL`).run(reason, this.now(), id);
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
      `SELECT o.state,o.started_at,o.seconds,o.ended_at,o.finished_at,o.close_reason,r.status AS run_status,r.started_at AS run_started,COALESCE(o.payer,r.user_id) AS account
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
        .run(j.id, state, j.runner, snapshot.started, j.seconds, j.end, now, j.rate === null ? null : reservation(JIT_TIMEOUT_SEC, j.rate), t.id);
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
  settle(t: JitTicket, j: RunnerJob | null, listingsRead = true): boolean {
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
      const ours = j !== null && j.start === null || freeDeath || row.close_reason === "operator-paused" || row.close_reason === "unstarted";
      const read = j?.seconds ?? row.seconds;
      const seconds = ours ? 0 : row.close_reason === "overrun" && read !== null ? Math.min(read, JIT_TIMEOUT_SEC) : read;
      const terminal = j !== null && ["done", "stopped", "failed"].includes(j.status);
      const charged = terminal && amountVerdict(j, listingsRead).final ? j!.charged : null;
      this.db.query(`UPDATE sponsor_orders SET state='closed',finished_at=?,seconds=?,charged_uusd=?,
        capacity_limited=0,last_seen=? WHERE run_id=? AND finished_at IS NULL`)
        .run(end, seconds, charged, now, t.id);
      if (died) this.db.query("UPDATE sponsor_orders SET close_reason='machine-died',tests_ran=? WHERE run_id=?").run(freeDeath ? 0 : 1, t.id);
      if (died && !freeDeath) console.error(`OpenCI: dead machine charged: account ${row.account} is past today's free ones, run ${t.id} costs ${seconds} seconds`);
      return true;
    }).immediate();
  }
}

const RAN_NOTE = "This job ran on an OpenCI runner.";
const UNSTARTED_JOB_NOTE = "The job ended on GitHub before an OpenCI runner started it. No credits were charged.";
// GitHub 이 끝났다고 답한 대기 중 job 을 우리 기계가 시작한 적이 있는지. 러너 이름이 없으면 취소된 job 만 시작 전으로 본다.
const endReason = (t: JitTicket, flow: { conclusion: string | null; runnerName?: string | null }): JitCloseReason | null =>
  t.status === "queued" && (flow.runnerName ? flow.runnerName !== runnerName(t.ref_run ?? t.id) : flow.conclusion === "cancelled") ? "unstarted" : null;

// 손님의 job 이 제한 시간을 다 쓴 것인지, 우리 기계가 늦은 것인지.
const overrunReason = (status: RunStatus, note: string): JitCloseReason | null => status === "running" && note === OVERRUN_NOTE ? "overrun" : null;

type Partners = {
  github: Pick<RunnerApps, "job" | "jitConfig" | "deleteRunner" | "isAdmin"> & Partial<Pick<RunnerApps, "installation">>;
  buyer: Pick<Sponsor, "policy" | "market" | "lockedRooms" | "startRunnerJob" | "runnerJob" | "runnerJobs" | "stopRunnerJob">;
  stopped: () => boolean;
  log: (message: string) => void;
};

const PERSONAL_BACKFILL_LIMIT = 3;
const PERSONAL_BACKFILL_BACKOFF_MS = 5 * 60_000;

// runs-on 라벨 job 의 유료 레인. 디스패치 레인(Pump)과 따로 돌고, 일일 지출 상한만 같은 장부로 나눠 쓴다.
export class JitPump {
  private readonly charges: ChargeFill;

  constructor(private ledger: JitLedger, private partners: Partners, private now = Date.now) {
    this.charges = new ChargeFill(ledger.db, now, partners.log);
  }

  // end 없이 끝났다고 본 sponsor job 의 첫 관찰 시각. 이 시각부터 웹훅 유예를 재서 영원히 기다리지 않는다.
  private terminalSince = new Map<string, number>();
  // GitHub 확인이 실패한 설치(호출 한도 소진 등)의 job 이 쉬는 시각. 그 설치만 쉬고 다른 손님의 job 은 이어서 시작한다.
  private readonly restingInstalls = new Map<number, number>();
  // 이번 틱의 시작 단계에서 처음 난 GitHub 오류. 단계를 다 돈 뒤 로그에 남도록 던진다.
  private startFailure: unknown;
  // 발주가 기계 부족으로 거절된 라벨의 줄이 쉬는 시각. 맨 앞만 쉬게 하면 같은 크기의 뒤 job 이 앞지른다.
  private readonly restingUntil = new Map<string, number>();
  // 줄을 막았다고 이미 알린 주문의 run.
  private reportedStop: string | null = null;
  // 시작에 실패한 매물을 마지막에 고르는 시각까지. 발주마다 매물을 지정하므로 안 뜨는 매물을 계속 고르지 않게 한다.
  private readonly failingUntil = new Map<string, number>();
  // 도는 주문의 매물 이름, 주문의 ref 별. 켜진 뒤 공급처가 잠가 실패한 매물도 미룰 수 있게 한다.
  private readonly listingOf = new Map<string, string>();
  // DB 에 남지 않는(거절되어 해제된) 시작 시도의 시각. DB 의 시작 시각과 합쳐 블루/그린 두 슬롯이 한도를 함께 지킨다.
  private refusedAt: number[] = [];
  // 활성 job 의 GitHub 상태를 마지막으로 대조한 시각. 이 간격 안에는 다시 묻지 않는다.
  private recheckedAt = new Map<string, number>();
  // UNPICKED_RUNNING_MS 검사의 GitHub job 대조를 마지막으로 수행한 시각. queued 상태가 유지돼도 5초마다 묻지 않도록 JOB_RECHECK_MS 로 제한한다.
  private unpickedCheckedAt = new Map<string, number>();
  // 러너가 우리 job 이 아닌 것을 도는 중이라고 처음 본 run. 다음 확인에서도 그러면 가로채인 것이다.
  private busyElsewhere = new Set<string>();
  // 한도+overrun 을 넘겼거나 시작 전 한도를 넘긴 job 에 보낸 정지 요청 횟수와 실패 횟수, 마지막 시각, 닫을 때 남길 이유와 상한.
  private overrunStops = new Map<string, { count: number; failed: number; at: number; note: string; max: number }>();
  // 한 틱 안에서 terminal job 의 providerListing 확인용 listings 캐시.
  private tickListings: Promise<ReadonlyMap<string, Listing> | null> | null = null;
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
    return { ...t, status: fresh.run.status, gh_job_id: fresh.run.gh_job_id, ref_run: fresh.order.ref_run ?? fresh.order.run_id,
      order_id: fresh.order.order_id, gh_runner: fresh.order.gh_runner, close_reason: this.ledger.closeReason(t.id),
      requested_at: fresh.order.requested_at, gh_install: fresh.run.gh_install, repo: fresh.run.repo, repo_id: fresh.run.repo_id };
  }

  // 지금 도는 단계. 앞 틱이 기계가 켜지기를 기다리는 동안에도 다음 틱이 도는 job 을 동기화·정지하도록 단계마다 따로 겹침을 막는다.
  private readonly busy = new Set<"sync" | "start" | "settle">();
  // 지금 시작 요청을 보내고 있는 run. 답이 오기 전에 sync 가 같은 주문을 함께 만지거나 잃어버린 주문으로 보지 않게 한다.
  private startingRun: string | null = null;

  private isStarting(t: Pick<JitTicket, "id" | "ref_run">): boolean {
    return this.startingRun !== null && (this.startingRun === t.id || this.startingRun === t.ref_run);
  }

  /** Runs one stage unless an earlier tick is still in it. */
  private async alone(stage: "sync" | "start" | "settle", work: () => Promise<void>): Promise<void> {
    if (this.busy.has(stage)) return;
    this.busy.add(stage);
    try {
      await work();
    } finally {
      this.busy.delete(stage);
    }
  }

  /** One pass: sync the open orders, start waiting jobs, then fill charges and installs. Ticks may overlap; a stage never does. */
  async tick() {
    if (this.busy.has("sync")) return;
    const failures: unknown[] = [];
    for (const [stage, work] of [["sync", () => this.syncActive()], ["start", () => this.startWaiting()], ["settle", () => this.settleClosed()]] as const) {
      try {
        await this.alone(stage, work);
      } catch (error) {
        failures.push(error);
      }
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
      // 쪽을 이어 읽으며 활성 주문을 모두 동기화한다. 다음 쪽은 항상 이전 쪽 마지막 키보다 뒤라서 끝난다.
      let after: ActiveCursor | null = null;
      for (;;) {
        const page = this.ledger.active(after);
        for (const t of page) {
          try {
            await this.sync(t);
          } catch (error) {
            failure ??= error;
          }
        }
        if (page.length < ACTIVE_PAGE) break;
        const last = page[page.length - 1]!;
        after = { requestedAt: last.requested_at!, id: last.id };
      }
      await this.cleanupStaleRunners();
      await this.reconcileOrphans();
      if (failure) throw failure;
    } finally {
      this.tickListings = null;
    }
  }

  private async settleClosed(): Promise<void> {
    let failure: unknown;
    try {
      await this.charges.fillJit({
        listings: async () => (await this.partners.buyer.market()).listings,
        runnerJob: (id, listings) => this.partners.buyer.runnerJob(id, listings),
        runnerJobs: (listings) => this.partners.buyer.runnerJobs(listings),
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
  private async reconcileOrphans() {
    for (const row of this.ledger.orphans()) {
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
  }

  // 한 건을 시작해 기계가 켜졌다고 확인한 뒤에만 다음 건을 시작한다(machineStarting).
  private async startWaiting(): Promise<void> {
    this.reportStoppedLine();
    const seen = new Set<string>();
    this.startFailure = undefined;
    for (let i = 0; i < MAX_STARTS_PER_TICK; i++) {
      if (!await this.startNext(seen)) break;
    }
    if (this.startFailure !== undefined) throw this.startFailure;
  }

  // 켜지지 않는 주문 하나가 라벨 줄 전체를 막는다. LINE_STOPPED_MS 넘게 막으면 그 주문마다 한 번 로그에 남긴다. 운영 감시가 이 줄을 읽어 알린다.
  private reportStoppedLine() {
    const blocking = machineStarting(this.ledger.db);
    if (!blocking || blocking.id === this.reportedStop) return;
    const waiting = this.ledger.waiting(blocking.id);
    if (waiting.jobs === 0 || this.now() - Math.max(blocking.at, waiting.since) < LINE_STOPPED_MS) return;
    this.reportedStop = blocking.id;
    this.partners.log(`label line stopped: ${waiting.jobs} jobs wait for order ${blocking.id} (${blocking.label ?? "console or API run"}), whose machine is not up after ${Math.floor((this.now() - blocking.at) / 60_000)} minutes`);
  }

  // 온 순서대로 맞는 기계가 비어 있는 첫 job 을 시작한다. 시작할 것이 없으면 false.
  // 기계가 없으면 GitHub 에 묻기 전에 멈춘다. 대기가 길어도 GitHub API 한도를 쓰지 않는다.
  private async startNext(seen: Set<string>): Promise<boolean> {
    const now = this.now();
    const windowStart = now - START_WINDOW_MS;
    this.refusedAt = this.refusedAt.filter((at) => at > windowStart);
    const dbStarts = this.ledger.startsSince(windowStart);
    const until = <K>(times: ReadonlyMap<K, number>) => new Set([...times].filter(([, end]) => end > now).map(([key]) => key));
    const full = until(this.restingUntil);
    const failing = until(this.failingUntil);
    const next = () => this.ledger.next(full, seen, until(this.restingInstalls));
    if (dbStarts.length + this.refusedAt.length >= MAX_STARTS_PER_WINDOW || this.partners.stopped() || machineStarting(this.ledger.db) || !next()) return false;
    const rooms = await this.partners.buyer.lockedRooms();
    // 자리를 묻는 동안 정지 스위치가 켜졌을 수 있다.
    if (this.partners.stopped()) return false;
    for (let t = next(); t; t = next()) {
      seen.add(t.id);
      // full 중 실제로 이 job 보다 먼저(또는 같은 시각에) 기다리는 job 이 있는 라벨의 기계만 남긴다.
      const ahead = [...full].filter((label) => this.ledger.hasWaitingAhead(label, t.created_at, t.id)).map(runnerSize);
      const room = rooms(runnerSize(t.label), ahead, failing);
      if (room.kind === "free") {
        this.startingRun = t.id;
        try {
          await this.start(t, room.listing, room.rate);
        } finally {
          this.startingRun = null;
        }
        return true;
      }
      if (room.kind === "busy") {
        this.ledger.wait(WAITS.runner, t.label);
        full.add(t.label);
      } else {
        // 켜진 기계 중 이 크기가 하나도 없으면 기다려도 자리가 나지 않는다.
        this.jit.close(t.id, "error", SIZE_NOTE);
      }
    }
    return false;
  }

  private async start(t: JitTicket, listing: string, rate: number): Promise<void> {
    const { buyer, github } = this.partners;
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
      if (flow.private && !this.jit.allowsPrivate(t.repo_id, t.gh_install!)) {
        this.jit.close(t.id, "error", CONSENT_NOTE);
        return;
      }
      if (this.partners.stopped()) return;
    } catch (error) {
      return this.refuse(t, error);
    }
    const reserved = this.ledger.reserve(t, buyer.policy, rate);
    if (!reserved) return;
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
    this.listingOf.set(reserved.id, listing);
    try {
      job = await buyer.startRunnerJob({ jitconfig: made.encoded, ref: reserved.id, maxSeconds: JIT_TIMEOUT_SEC, maxRate: rate, listing, ...runnerSize(reserved.label) });
    } catch (error) {
      // 요청이 거절됐거나 만들어진 것이 없다고 sponsor 이 답했다. 응답이 없거나 5xx 면 시작됐을 수 있으므로 sync 가 ref 로 찾는다.
      const limit = error instanceof SponsorError && ([402, 429].includes(error.status) || error.code === "daily_budget");
      if (!limit) this.failingUntil.set(listing, this.now() + LISTING_FAILED_MS);
      if (!(error instanceof SponsorError) || error.status >= 500 && error.status !== 503) throw error;
      this.refusedAt.push(attemptAt);
      this.ledger.release(reserved.id, limit ? WAITS.limit : WAITS.runner);
      await this.dropRunner(reserved.id, target, made.runnerId);
      this.partners.log(`runner job for ${reserved.id} not started: ${error.message}`);
      if (limit) {
        this.ledger.wait(WAITS.limit);
      } else {
        this.ledger.wait(WAITS.runner, reserved.label);
        this.restingUntil.set(reserved.label, this.now() + RETRY_AFTER_MS);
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

  private async resolveTerminalJob(job: RunnerJob): Promise<{ job: RunnerJob; listingsRead: boolean }> {
    if (job.providerListing || job.start === null || job.noCharge || job.end === null) {
      return { job, listingsRead: true };
    }
    const listings = await (this.tickListings ??= this.partners.buyer.market().then((m) => m.listings).catch(() => null));
    if (listings === null) return { job, listingsRead: false };
    const fresh = await this.partners.buyer.runnerJob(job.id, listings).catch(() => null);
    if (fresh === null) return { job, listingsRead: false };
    return { job: fresh, listingsRead: true };
  }

  private async locate(t: JitTicket): Promise<RunnerJob | "pending" | "lost"> {
    if (this.isStarting(t)) return "pending";
    const { buyer } = this.partners;
    if (t.order_id) {
      try {
        return await buyer.runnerJob(t.order_id);
      } catch (error) {
        if (error instanceof SponsorError && error.status === 404) return "lost";
        throw error;
      }
    }
    const found = (await buyer.runnerJobs()).find((j) => j.ref === (t.ref_run ?? t.id));
    if (found) return found;
    return this.now() - (t.requested_at ?? 0) > START_LOST_MS ? "lost" : "pending";
  }

  private async sync(t: JitTicket) {
    const { buyer } = this.partners;
    // 앞선 sync await 동안 start() 가 이 주문을 시작·해제했을 수 있어, 상태 변경·조회 전에 DB 최신 행을 다시 읽고 시작 중인 run 은 건너뛴다.
    const current = this.refresh(t);
    if (!current || this.isStarting(current)) return;
    let ticket = current;
    let status = ticket.status;
    if ((status === "queued" || status === "running") && this.partners.stopped()) {
      this.jit.close(ticket.id, "cancelled", "OpenCI is paused by the operator.", "operator-paused");
      status = "cancelled";
    }
    const job = await this.locate(ticket);
    // 기다린 뒤에는 현재 run·주문을 다시 읽는다. 주문이 다른 run 으로 옮겨졌거나 닫혔으면 이 티켓은 끝이다.
    const refreshed = this.refresh(ticket);
    if (!refreshed || this.isStarting(refreshed)) return;
    ticket = refreshed;
    status = ticket.status;
    if ((status === "queued" || status === "running") && this.partners.stopped()) {
      this.jit.close(ticket.id, "cancelled", "OpenCI is paused by the operator.", "operator-paused");
      status = "cancelled";
    }
    if (job === "pending") return;
    if (job === "lost") return this.conclude(ticket, status, null);
    // A stale snapshot must not drive a settle, stop or close with older seconds or charge.
    if (!this.ledger.observe(ticket, job)) return;
    const now = this.now();
    if (job.status === "starting" || job.status === "running") {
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
      const runDeadline = JIT_TIMEOUT_SEC * 1000 + RUNNER_OVERRUN_MS;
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
        await buyer.stopRunnerJob(job.id);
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
      const runDeadline = JIT_TIMEOUT_SEC * 1000 + RUNNER_OVERRUN_MS;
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
        await this.partners.buyer.stopRunnerJob(job.id);
      } catch (error) {
        seen.failed += 1;
        if (seen.failed >= MAX_STOP_FAILURES) {
          this.partners.log(`runner stop for ${t.id} failed ${seen.failed} times; settling as error and keeping reservation: ${error instanceof Error ? error.message : String(error)}`);
          if (status === "queued" || status === "running") {
            this.jit.close(t.id, "error", seen.note, overrunReason(status, seen.note));
            status = this.ledger.status(t.id) ?? "error";
          }
          if ((status === "cancelled" || status === "error" || job.start === null) && t.gh_runner) await this.dropRunner(t.id, runnerTarget(t), t.gh_runner);
          this.ledger.settle(t, null, false);
          this.terminalSince.delete(t.id);
          this.recheckedAt.delete(t.id);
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
    this.ledger.settle(t, job);
    this.terminalSince.delete(t.id);
    this.recheckedAt.delete(t.id);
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
    const jobId = this.refresh(t)?.gh_job_id;
    if (!jobId) return "none";
    const flow = await github.job(runnerTarget(t), jobId)
      .catch((error) => { if (error instanceof RepoUnavailableError) return null; throw error; });
    const at = this.refresh(t);
    if (!at || at.status !== "queued" || at.gh_job_id !== jobId) return "taken";
    if (flow === null) return "none";
    if (flow.status !== "queued" || flow.runnerName) {
      if (flow.status === "in_progress" && flow.runnerName) this.jit.pickupInProgress(t.gh_install!, jobId, flow.runnerName, flow.runnerId ?? null);
      return "taken";
    }
    if (busy && alive) return "busy";
    if (!this.jit.orderAgain(t.id, jobId, note)) return "none";
    // 공급처가 잠그는 중일 수 있으므로 바로 다음 기계를 켜지 않는다.
    this.restingUntil.set(t.label, this.now() + RETRY_AFTER_MS);
    return "replaced";
  }

  private close(t: JitTicket, job: RunnerJob | null, listingsRead = true) {
    const ref = t.ref_run ?? t.id;
    const listing = this.listingOf.get(ref);
    if (listing && job?.status === "failed") this.failingUntil.set(listing, this.now() + LISTING_FAILED_MS);
    this.listingOf.delete(ref);
    this.ledger.settle(t, job, listingsRead);
    this.terminalSince.delete(t.id);
    this.recheckedAt.delete(t.id);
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
    const resolved = job !== null && (job.status === "done" || job.status === "stopped" || job.status === "failed")
      ? await this.resolveTerminalJob(job)
      : { job, listingsRead: true };
    this.close(ticket, resolved.job, resolved.listingsRead);
  }
}

export function createJitPump(config: Config, db: Database, github: Partners["github"] | null, env: Record<string, string | undefined>, log: (message: string) => void) {
  if (!github || !config.sponsorOnly || env.OPENCI_BUY !== "1") return null;
  if (!config.stopFile || !config.publicRepos) throw new Error("buyer requires a stop switch and public limits");
  const store = new Store(db, config, Date.now);
  const buyer = new Sponsor(readFileSync(env.OPENCI_BUYER_KEY_FILE ?? "", "utf8").trim(), spendPolicy(env), sponsorBase(env));
  const ledger = new JitLedger(db, store, new JitStore(db, store, config, Date.now), Date.now);
  return new JitPump(ledger, { github, buyer, stopped: () => existsSync(config.stopFile!), log });
}
