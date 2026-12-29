export { canonicalMatrix, runJobKey } from "../runner/src/job-key.ts";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const CHECK_BUDGET_VERSION = 1;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  github_id INTEGER
);
CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY,
  full_name TEXT NOT NULL,
  installation_id INTEGER NOT NULL,
  default_branch TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  enabled_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  repo TEXT NOT NULL,
  sha TEXT NOT NULL,
  ref TEXT,
  pr INTEGER,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_hash TEXT,
  lease_expires_at INTEGER,
  deadline_at INTEGER,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  log TEXT,
  check_id INTEGER,
  check_stage TEXT,
  check_tries INTEGER NOT NULL DEFAULT 0,
  check_next_at INTEGER NOT NULL DEFAULT 0,
  check_lease_until INTEGER NOT NULL DEFAULT 0,
  gh_job_id INTEGER,
  runner_label TEXT,
  source TEXT,
  gh_install INTEGER,
  gh_personal INTEGER NOT NULL DEFAULT 0,
  is_private INTEGER NOT NULL DEFAULT 0,
  command TEXT,
  no_tests INTEGER NOT NULL DEFAULT 0,
  coverage_json TEXT,
  error_reason TEXT,
  disk_shortage INTEGER NOT NULL DEFAULT 0,
  meta_ready INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS runs_status_created ON runs(status, created_at);
CREATE INDEX IF NOT EXISTS runs_repo_created ON runs(repo_id, created_at);
CREATE INDEX IF NOT EXISTS runs_user_created ON runs(user_id, created_at);
CREATE INDEX IF NOT EXISTS repos_enabled_by ON repos(enabled_by);
CREATE INDEX IF NOT EXISTS runs_repo_sha ON runs(repo_id, sha);
-- dueChecks() retry branch (DUE_CHECKS_SQL UNION ALL right side): matching stage, tries > 0 and backoff elapsed.
CREATE INDEX IF NOT EXISTS runs_checks_retry ON runs(check_tries, check_next_at, created_at, id) WHERE check_tries > 0;
CREATE INDEX IF NOT EXISTS runs_log_retention ON runs(finished_at) WHERE log IS NOT NULL;
-- 같은 head 를 함께 쓰는 PR 들. runs.pr 은 지금 이 run 을 필요로 하는 소유 PR 이고(다른 PR 이 남으면 releasePr 이 그 PR 로 넘긴다), 나머지 PR 은 여기에 남는다.
CREATE TABLE IF NOT EXISTS run_prs (
  run_id TEXT NOT NULL REFERENCES runs(id),
  pr INTEGER NOT NULL,
  PRIMARY KEY (run_id, pr)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS run_prs_pr ON run_prs(pr);
-- run 이 종료(취소·완료·오류)되면 더 이상 공유할 필요가 없으므로 run_prs 행을 지운다.
CREATE TRIGGER IF NOT EXISTS run_prs_clear AFTER UPDATE OF status ON runs
WHEN NEW.status NOT IN ('queued', 'running')
BEGIN
  DELETE FROM run_prs WHERE run_id = NEW.id;
END;
-- 커밋의 워크플로 작업들을 따로 실행하기 위한 계획. state: reading, ready, done, single, cancelled.
-- 진행 중(reading·ready)인 계획은 저장소+커밋마다 하나이고, done/single/cancelled 뒤에는 같은 커밋을 다시 계획할 수 있다.
CREATE TABLE IF NOT EXISTS commit_plans (
  id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  sha TEXT NOT NULL,
  pr INTEGER,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  event TEXT NOT NULL,
  action TEXT,
  base_ref TEXT,
  head_ref TEXT,
  state TEXT NOT NULL,
  read_tries INTEGER NOT NULL DEFAULT 0,
  read_next_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  -- 이 커밋의 체크를 가진 실행(source 'plan'). 돌리지 않는 작업은 실행을 만들지 않고 이름과 이유만 not_run(JSON 배열)에 남긴다.
  run_id TEXT REFERENCES runs(id),
  not_run TEXT NOT NULL DEFAULT '{"named":[],"total":0,"tests":0}',
  -- 자리가 없어 기다리는 작업 수(0 = 아직 모름)와, 작업마다 돌리지 않고 실행 하나로 돌린 이유.
  jobs INTEGER NOT NULL DEFAULT 0,
  reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS commit_plans_active ON commit_plans(repo_id, sha) WHERE state IN ('reading', 'ready');
CREATE INDEX IF NOT EXISTS commit_plans_repo_sha ON commit_plans(repo_id, sha);
CREATE INDEX IF NOT EXISTS commit_plans_due ON commit_plans(read_next_at) WHERE state = 'reading';
CREATE INDEX IF NOT EXISTS commit_plans_pr ON commit_plans(pr) WHERE pr IS NOT NULL;
-- 같은 커밋을 함께 쓰는 PR 들.
CREATE TABLE IF NOT EXISTS commit_plan_prs (
  plan_id INTEGER NOT NULL REFERENCES commit_plans(id),
  pr INTEGER NOT NULL,
  PRIMARY KEY (plan_id, pr)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS commit_plan_prs_pr ON commit_plan_prs(pr);
-- 계획이 펼친 작업 하나와 그 실행. job_key 는 워크플로 파일, 작업 id, 정규화한 matrix JSON 으로 만든 안정된 키다.
-- attempt 는 같은 계획에서 같은 작업을 몇 번째로 실행하는지다(메모리·디스크 부족으로 큰 러너에 다시 넣은 실행 = 2).
CREATE TABLE IF NOT EXISTS run_jobs (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  plan_id INTEGER NOT NULL REFERENCES commit_plans(id),
  workflow_file TEXT NOT NULL,
  job_id TEXT NOT NULL,
  matrix TEXT NOT NULL DEFAULT '{}',
  name TEXT NOT NULL,
  needs TEXT NOT NULL DEFAULT '[]',
  skip_reason TEXT,
  job_key TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  event TEXT NOT NULL DEFAULT 'pull_request',
  tests INTEGER,
  -- NULL = needs 를 아직 확인하지 않음. 'ready' = 모든 의존 작업 통과, 'waiting' = 아직 통과할 수 있음. needs='[]' 는 확인하지 않는다.
  needs_state TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS run_jobs_plan_attempt ON run_jobs(plan_id, job_key, attempt);
CREATE INDEX IF NOT EXISTS run_jobs_plan_job ON run_jobs(plan_id, workflow_file, job_id, job_key, attempt);
CREATE INDEX IF NOT EXISTS run_jobs_job_key ON run_jobs(job_key);
CREATE TABLE IF NOT EXISTS sponsor_orders (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  -- provider 주문을 시작한 원래 run id(ref). 주문이 다른 run 으로 옮겨져도 공급자 job 을 다시 찾는 데 쓴다.
  ref_run TEXT,
  -- 주문 이동으로 대기 행에서 밀려난 삭제 대기 러너 번호. 정리될 때까지 보관한다.
  stale_runner INTEGER,
  order_id TEXT UNIQUE,
  gh_run INTEGER UNIQUE,
  gh_job INTEGER UNIQUE,
  state TEXT NOT NULL,
  requested_at INTEGER,
  reserved INTEGER NOT NULL DEFAULT 0,
  timeout_sec INTEGER,
  runner TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  -- 공급자가 보고한 job 종료 시각(runner_ended_at). 늦은 관찰이 더 새로운 관찰을 덮지 않게 한다.
  ended_at INTEGER,
  seconds INTEGER,
  charged_uusd INTEGER,
  seller_uusd INTEGER,
  last_seen INTEGER,
  capacity_limited INTEGER NOT NULL DEFAULT 0,
  public_until INTEGER NOT NULL DEFAULT 0,
  tests_ran INTEGER NOT NULL DEFAULT 0,
  -- 실패했지만 코드 탓이 아니라 체크를 neutral 로 보낸 이유의 코드(activity.ts neutralReason). 그 밖의 실행은 NULL. 요금 계산에는 쓰지 않는다.
  neutral_reason TEXT,
  -- 우리 쪽 사정으로 error 가 된 이유의 코드(activity.ts CloseReason). 그 밖의 실행은 NULL. 요금 계산에는 쓰지 않는다.
  close_reason TEXT,
  -- 큰 러너로 보낸 실행이 러너 서명 보고에서 디스크 부족으로 끝났을 때 그 초를 청구했는지.
  disk_billed INTEGER NOT NULL DEFAULT 0,
  shortage INTEGER NOT NULL DEFAULT 0,
  gh_runner INTEGER,
  -- 큰 러너 라벨로 발주했는지, 그리고 러너가 디스크 부족을 알렸는지(그 저장소는 다음부터 큰 러너로 간다).
  bigger INTEGER NOT NULL DEFAULT 0,
  needs_bigger INTEGER NOT NULL DEFAULT 0,
  -- 공개로 확인하지 않고 보냈는지. 이런 작업은 러너가 디스크로 옮기지 않으므로 공간 부족을 청구하지 않는다(#536).
  not_public INTEGER NOT NULL DEFAULT 0,
  -- GitHub 가 이 러너에 다른 run 의 job 을 줬을 때, 초를 낼 러너 주인의 계정. NULL 이면 run 의 계정이 내고, 0 이면 그 계정이 삭제됐다.
  payer INTEGER,
  -- 컴퓨트 공급자 이름('sponsor', 'vps'), 지정 매물 이름, 풀 구분('restricted' | 'free').
  -- 알 수 없는 Sponsor 행은 fail-closed 로 'restricted' 취급해 provider-a 직렬 부팅·저장소당 1대 계약을 보존한다.
  provider TEXT NOT NULL DEFAULT 'sponsor',
  listing TEXT,
  pool TEXT NOT NULL DEFAULT 'restricted',
  -- 주문 실행 백엔드: 'sponsor' (무료/기본) 또는 'vps' (유료 자체 KVM VPS 풀).
  backend TEXT NOT NULL DEFAULT 'sponsor',
  -- backend='vps' 일 때 배정된 VPS 노드 id 와 주문 시점 초당 단가(실행 중 플랜 변경과 무관하게 고정).
  vps_node TEXT,
  vps_rate_uusd_per_sec INTEGER
);
CREATE INDEX IF NOT EXISTS sponsor_active ON sponsor_orders(state, started_at);
CREATE INDEX IF NOT EXISTS sponsor_orders_running ON sponsor_orders(state, finished_at) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS sponsor_recent ON sponsor_orders(public_until, started_at);
CREATE INDEX IF NOT EXISTS sponsor_pending ON sponsor_orders(requested_at)
  WHERE requested_at IS NOT NULL AND finished_at IS NULL;
CREATE TABLE IF NOT EXISTS account_plans (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tier TEXT NOT NULL DEFAULT 'free' CHECK (tier IN ('free', 'paid')),
  repo_concurrency INTEGER NOT NULL DEFAULT 1 CHECK (repo_concurrency >= 1 AND repo_concurrency <= 40),
  max_timeout_sec INTEGER NOT NULL DEFAULT 10800 CHECK (max_timeout_sec >= 60 AND max_timeout_sec <= 86400),
  daily_budget_uusd INTEGER CHECK (daily_budget_uusd IS NULL OR daily_budget_uusd >= 0),
  rate_uusd_per_sec INTEGER NOT NULL DEFAULT 0 CHECK (rate_uusd_per_sec >= 0),
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vps_nodes (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  total_vcpu INTEGER NOT NULL CHECK (total_vcpu >= 1),
  total_mem_gib INTEGER NOT NULL CHECK (total_mem_gib >= 2),
  reserved_mem_gib REAL NOT NULL DEFAULT 2 CHECK (reserved_mem_gib >= 1.5),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  swap_off INTEGER NOT NULL DEFAULT 0 CHECK (swap_off IN (0, 1)),
  healthy INTEGER NOT NULL DEFAULT 1 CHECK (healthy IN (0, 1)),
  last_heartbeat_at INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vps_boot_tokens (
  token_hash TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  node_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS vps_boot_tokens_run ON vps_boot_tokens(run_id);
CREATE INDEX IF NOT EXISTS sponsor_started ON sponsor_orders(started_at DESC, public_until);
CREATE INDEX IF NOT EXISTS sponsor_ended ON sponsor_orders(started_at + seconds * 1000, started_at, finished_at)
  WHERE finished_at IS NOT NULL AND seconds IS NOT NULL AND seconds >= 0 AND started_at IS NOT NULL;
-- 일일 지출 합계는 미종료 예약과 오늘 종료된 주문만 읽는다. 이전 날짜의 종료 주문은 건너뛴다.
CREATE INDEX IF NOT EXISTS sponsor_spend ON sponsor_orders(finished_at, requested_at);
-- 운영자가 고치는 중 돌린 확인 실행. 공개 활동에서 "내부 확인 실행"으로 묶여 접힌다(지우지 않는다).
CREATE TABLE IF NOT EXISTS check_runs (
  run_id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
-- 실행 시도 한 번 = 한 행. 컴퓨트 사용량의 유일한 장부다. 종료 시각은 아래 트리거가 runs 상태 변화에서 채운다.
-- 러너 앱이 설치된 계정(조직이면 OpenCI Runners, 개인이면 personal=1 인 개인용 앱)과 설치한 GitHub 계정. 그 계정과 같은 github_id 의 사용자가 job 의 크레딧·동시 실행 한도를 진다.
CREATE TABLE IF NOT EXISTS runner_installs (
  id INTEGER PRIMARY KEY,
  org TEXT NOT NULL,
  sender_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  personal INTEGER NOT NULL DEFAULT 0,
  -- 비공개 저장소의 동의를 받기 전부터 있던 설치. 동의 없이 비공개 job 을 받는다(openci#680).
  private_ok INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS runner_installs_sender ON runner_installs(sender_id);
CREATE INDEX IF NOT EXISTS runner_installs_org_lower ON runner_installs(lower(org));
-- 제거(deleted)된 설치 번호. 설치 행이 없다는 것만으로는 삭제와 설치 생성 웹훅보다 먼저 도착한 queued 를 구분할 수 없어 삭제만 따로 기록한다.
CREATE TABLE IF NOT EXISTS runner_install_deletions (
  id INTEGER PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);
-- 비공개 저장소의 job 을 받아도 된다는 저장소 admin 의 동의. withdrawn_at 이 없는 행만 유효하고, 다른 설치(이전·재설치)에는 이어지지 않는다.
-- 동의 없이 받던 설치(runner_installs.private_ok)에서 거두면 consented_at 이 없는 행을 남긴다.
CREATE TABLE IF NOT EXISTS private_consents (
  id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  install_id INTEGER NOT NULL,
  github_id INTEGER,
  consented_at INTEGER,
  withdrawn_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS private_consents_active ON private_consents(repo_id) WHERE withdrawn_at IS NULL;
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  started_at INTEGER NOT NULL,
  limit_ms INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS attempts_user_started ON attempts(user_id, started_at);
CREATE INDEX IF NOT EXISTS attempts_open ON attempts(run_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS attempts_run ON attempts(run_id, started_at, limit_ms);
CREATE TRIGGER IF NOT EXISTS attempts_close AFTER UPDATE OF status ON runs
WHEN OLD.status = 'running' AND NEW.status <> 'running'
BEGIN
  UPDATE attempts SET ended_at = MAX(started_at, COALESCE(NEW.finished_at, OLD.lease_expires_at, started_at))
  WHERE run_id = NEW.id AND ended_at IS NULL;
END;
-- 체크 단계는 runs.status 에서 파생된다. 상태가 바뀌면 곧 단계가 바뀌므로, 그 순간 체크 재시도 예산(횟수·백오프)을
-- 새 단계 몫으로 돌린다. 그래서 예산은 언제나 '지금 단계'의 것이 되고, 단계가 그대로면 저장된 예산이 그대로 산다.
CREATE TRIGGER IF NOT EXISTS runs_check_reset AFTER UPDATE OF status ON runs
WHEN OLD.status <> NEW.status
BEGIN
  UPDATE runs SET check_stage = NULL, check_tries = 0, check_next_at = 0 WHERE id = NEW.id;
END;
CREATE TABLE IF NOT EXISTS credit_contributions (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seconds INTEGER NOT NULL,
  since INTEGER NOT NULL,
  until INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS credit_contributions_user ON credit_contributions(user_id);
-- 계정별 적립·사용 크레딧 구체화 표. 원장 행이 바뀌면 트리거가 dirty=1 로 표시하고 조회·정산 시 해당 계정만 O(1) 갱신한다.
CREATE TABLE IF NOT EXISTS account_balances (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  earned INTEGER NOT NULL DEFAULT 0,
  spent INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 1
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS account_balances_dirty ON account_balances(user_id) WHERE dirty = 1;
-- 환불 가드가 만드는 원장. 옛 스크립트가 작업 실행을 다른 작업의 사본으로 환불하지 못하게 막는다.
CREATE TABLE IF NOT EXISTS credit_refunds (
  run_id TEXT PRIMARY KEY,
  first_run_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  repo TEXT NOT NULL,
  sha TEXT NOT NULL,
  pr INTEGER,
  seconds INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS credit_refunds_same_job BEFORE INSERT ON credit_refunds
WHEN (SELECT job_key FROM run_jobs WHERE run_id = NEW.run_id) IS NOT (SELECT job_key FROM run_jobs WHERE run_id = NEW.first_run_id)
BEGIN
  SELECT RAISE(ABORT, 'refund runs must be the same workflow job');
END;
-- 옛 환불 스크립트(23b10f6)는 credit_refunds 없이 credit_contributions 에 바로 넣어, 어느 실행의 환불인지 남기지 않는다.
-- 작업 실행이 생긴 뒤에는 실행의 환불(since = until = 실행의 생성 시각, at 은 그 뒤)을 credit_refunds 에 같은 at 으로 적힌 만큼만 받는다.
-- 프로모션 지급은 at 이 since 와 같아 환불이 아니다.
CREATE TRIGGER IF NOT EXISTS credit_contributions_refund_recorded BEFORE INSERT ON credit_contributions
WHEN NEW.since = NEW.until AND NEW.at <> NEW.since
  AND EXISTS (SELECT 1 FROM run_jobs)
  AND EXISTS (SELECT 1 FROM runs WHERE user_id = NEW.user_id AND created_at = NEW.since)
  AND (
    SELECT COUNT(*) FROM credit_refunds cr JOIN runs r ON r.id = cr.run_id
    WHERE cr.user_id = NEW.user_id AND cr.seconds = NEW.seconds AND cr.at = NEW.at AND r.created_at = NEW.since
  ) <= (
    SELECT COUNT(*) FROM credit_contributions c
    WHERE c.user_id = NEW.user_id AND c.seconds = NEW.seconds AND c.at = NEW.at AND c.since = NEW.since AND c.until = NEW.since
  )
BEGIN
  SELECT RAISE(ABORT, 'refund contribution needs its credit_refunds row');
END;
-- 운영자가 사유를 적어 돌려준 실행. credit_refunds 는 '어느 실행의 사본인가'를 적는 표라 따로 둔다.
-- 한 실행은 두 표를 통틀어 한 번만 돌려준다. contribution_id 는 같은 트랜잭션에서 넣은 적립 행이다.
-- user_id 와 contribution_id 는 환불한 때의 번호다. 계정을 지우면 다른 계정이 같은 번호를 쓸 수 있다.
-- 운영자가 돌려준 실행을 '남겨 둔 청구'로 삼은 환불도 막는다. run_refunds 를 모르는 옛 가드가 사본까지 돌려주면 묶음의 청구가 하나도 남지 않는다.
CREATE TABLE IF NOT EXISTS run_refunds (
  run_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  seconds INTEGER NOT NULL CHECK (seconds > 0),
  reason TEXT NOT NULL CHECK (reason <> ''),
  contribution_id INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS run_refunds_once BEFORE INSERT ON run_refunds
WHEN EXISTS (SELECT 1 FROM credit_refunds WHERE run_id = NEW.run_id)
BEGIN
  SELECT RAISE(ABORT, 'run is already refunded as a duplicate');
END;
CREATE TRIGGER IF NOT EXISTS credit_refunds_once BEFORE INSERT ON credit_refunds
WHEN EXISTS (SELECT 1 FROM run_refunds WHERE run_id IN (NEW.run_id, NEW.first_run_id))
BEGIN
  SELECT RAISE(ABORT, 'run is already refunded by an operator');
END;
CREATE TABLE IF NOT EXISTS credit_sync (
  name TEXT PRIMARY KEY,
  until INTEGER NOT NULL
);
-- 홍보 크레딧 1회 지급 장부. 지급 행과 같은 트랜잭션으로 커밋돼 재시도·동시 실행에서도 한 번만 지급한다.
CREATE TABLE IF NOT EXISTS promo_grants (
  login TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  credits INTEGER NOT NULL,
  at INTEGER NOT NULL,
  reason TEXT NOT NULL
);
-- 삭제한 계정이 남긴 빚. 같은 GitHub 계정이 다시 가입하면 이어서 센다(store.ts keepUsage·purge).
CREATE TABLE IF NOT EXISTS deleted_usage (
  github_id INTEGER PRIMARY KEY,
  deleted_at INTEGER NOT NULL,
  debt INTEGER NOT NULL
);
-- 삭제한 계정의 run 중 아직 정산되지 않았거나 켜진 한도, 주문 없는 결과 횟수 또는 자원 부족의 무료 시간의 최근 24시간에 드는 것. owed 면 그 주문의 초를 debt 에 더해 센다.
CREATE TABLE IF NOT EXISTS deleted_runs (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  github_id INTEGER NOT NULL,
  owed INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS deleted_runs_github ON deleted_runs(github_id);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS delivery_claims (
  id TEXT PRIMARY KEY,
  claimed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0
);
-- 철회 웹훅이 저장소·설치를 닫은 기록. GitHub 응답을 기다리는 활성화가 그 사이 도착한 철회를 알아채도록 남긴다.
CREATE TABLE IF NOT EXISTS revocations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  installation_id INTEGER,
  repo_id INTEGER,
  created_at INTEGER NOT NULL DEFAULT 0
);
-- 개인 API 토큰. 원문은 저장하지 않고 sha256 만 둔다. 계정을 지우면 함께 사라진다.
CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  hint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens(user_id);
-- 지금까지 쓴 가장 큰 토큰 번호. 폐기한 토큰의 번호를 다시 쓰면 오래된 탭의 폐기가 새 토큰을 지운다(#511).
-- 이 표가 생기기 전에 폐기된 번호는 알 수 없으므로 백만을 건너뛰고 시작한다. 트리거라서 옛 버전 서버가 만든 토큰도 센다.
CREATE TABLE IF NOT EXISTS api_token_ids (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  last INTEGER NOT NULL
);
INSERT OR IGNORE INTO api_token_ids(one, last) SELECT 1, COALESCE(MAX(id), 0) + 1000000 FROM api_tokens;
CREATE TRIGGER IF NOT EXISTS api_tokens_last_id AFTER INSERT ON api_tokens
BEGIN
  UPDATE api_token_ids SET last = MAX(last, NEW.id);
END;
-- 로그인 세션. 쿠키 값은 sha256 만, GitHub 토큰·CSRF 값은 sealed 에 암호화해 둔다(sessions.ts). 계정을 지우면 함께 사라진다.
CREATE TABLE IF NOT EXISTS sessions (
  sid_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sealed BLOB NOT NULL,
  expires_at INTEGER NOT NULL,
  -- 로그인한 브라우저의 쿠키 값(sha256). 한 브라우저에는 세션을 하나만 둔다(#512).
  browser_hash TEXT,
  token_hash TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);
-- 폐기할 GitHub 토큰. 세션을 지우는 트랜잭션에서 함께 넣는다. 토큰 해시를 키로 두고 토큰은 sealed 에 암호화해 둔다(revocations.ts). 폐기가 끝나면 지우고, 만료되면 버린다.
CREATE TABLE IF NOT EXISTS pending_revocations (
  token_hash TEXT PRIMARY KEY,
  sealed BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS pending_revocations_due ON pending_revocations(next_attempt_at);
-- 웹훅이 저장된 것과 다른 이름을 알려 와 GitHub 에 지금 이름을 물어야 하는 저장소. 답을 받으면 지운다.
CREATE TABLE IF NOT EXISTS pending_name_checks (
  repo_id INTEGER PRIMARY KEY REFERENCES repos(id),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pull_request_gate (
  repo_id INTEGER NOT NULL,
  pr INTEGER NOT NULL,
  closed INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  -- GitHub 이 알려 준 시각(UTC ms): 열린 상태를 본 가장 늦은 시각과 그때의 head, 적용한 가장 늦은 닫힘의 시각(#525).
  opened_at INTEGER,
  opened_sha TEXT,
  closed_at INTEGER,
  PRIMARY KEY (repo_id, pr)
);
CREATE TABLE IF NOT EXISTS delivery_runs (
  delivery_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pull_request_revisions (
  repo_id INTEGER NOT NULL,
  pr INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  committed_revision INTEGER NOT NULL,
  latest_sha TEXT,
  PRIMARY KEY (repo_id, pr)
);
`;

export function openDb(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  // busy_timeout을 먼저 걸어야 WAL 전환과 스키마 적용이 다른 프로세스의 잠금을 기다린다.
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA temp_store = MEMORY");
  if (path !== ":memory:") db.run("PRAGMA cache_size = -65536");
  db.run(SCHEMA);
  // 이전 스키마로 만들어진 DB에는 나중에 추가된 컬럼을 채운다. 새 DB는 SCHEMA에 이미 들어 있다.
  // 확인과 ALTER 사이에 다른 프로세스가 먼저 채울 수 있으므로 쓰기 잠금 안에서 다시 확인한다.
  db.transaction(() => {
    const sponsorColumns = db.query<{ name: string }, []>("PRAGMA table_info(sponsor_orders)").all();
    if (!sponsorColumns.some((column) => column.name === "tests_ran")) {
      db.run("ALTER TABLE sponsor_orders ADD COLUMN tests_ran INTEGER NOT NULL DEFAULT 0");
    }
    if (!sponsorColumns.some((column) => column.name === "gh_runner")) db.run("ALTER TABLE sponsor_orders ADD COLUMN gh_runner INTEGER");
    if (!sponsorColumns.some((column) => column.name === "ref_run")) db.run("ALTER TABLE sponsor_orders ADD COLUMN ref_run TEXT");
    if (!sponsorColumns.some((column) => column.name === "stale_runner")) db.run("ALTER TABLE sponsor_orders ADD COLUMN stale_runner INTEGER");
    if (!sponsorColumns.some((column) => column.name === "ended_at")) db.run("ALTER TABLE sponsor_orders ADD COLUMN ended_at INTEGER");
    if (!sponsorColumns.some((column) => column.name === "neutral_reason")) db.run("ALTER TABLE sponsor_orders ADD COLUMN neutral_reason TEXT");
    if (!sponsorColumns.some((column) => column.name === "close_reason")) db.run("ALTER TABLE sponsor_orders ADD COLUMN close_reason TEXT");
    if (!sponsorColumns.some((column) => column.name === "payer")) db.run("ALTER TABLE sponsor_orders ADD COLUMN payer INTEGER");
    if (!sponsorColumns.some((column) => column.name === "provider")) db.run("ALTER TABLE sponsor_orders ADD COLUMN provider TEXT NOT NULL DEFAULT 'sponsor'");
    if (!sponsorColumns.some((column) => column.name === "listing")) db.run("ALTER TABLE sponsor_orders ADD COLUMN listing TEXT");
    if (!sponsorColumns.some((column) => column.name === "pool")) db.run("ALTER TABLE sponsor_orders ADD COLUMN pool TEXT NOT NULL DEFAULT 'restricted'");
    db.run("CREATE INDEX IF NOT EXISTS sponsor_payer ON sponsor_orders(payer) WHERE payer IS NOT NULL");
    db.run("CREATE INDEX IF NOT EXISTS sponsor_orders_running ON sponsor_orders(state, finished_at) WHERE finished_at IS NULL");
    db.run("DROP INDEX IF EXISTS sponsor_orders_provider_starting");
    db.run(`CREATE INDEX IF NOT EXISTS sponsor_orders_restricted_starting ON sponsor_orders(requested_at)
      WHERE requested_at IS NOT NULL AND finished_at IS NULL AND started_at IS NULL AND pool = 'restricted'`);
    // payer 를 모르는 이전 버전이 주문을 되돌리거나 계정을 지워도 옛 계정이 남지 않는다. 비면 run 의 계정이 낸다.
    // run 의 계정과 내는 계정이 다른 주문이 있으면 이전 버전은 둘 중 누구도 지울 수 없다. 빚을 틀린 계정에 남기기 때문이다. Store.deleteUser 는 먼저 정리하고 지운다.
    db.run(`CREATE TRIGGER IF NOT EXISTS sponsor_payer_released AFTER UPDATE OF requested_at ON sponsor_orders
      WHEN NEW.requested_at IS NULL AND NEW.payer IS NOT NULL
      BEGIN UPDATE sponsor_orders SET payer = NULL WHERE run_id = NEW.run_id; END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS sponsor_payer_kept BEFORE DELETE ON users
      WHEN EXISTS (SELECT 1 FROM sponsor_orders o JOIN runs r ON r.id = o.run_id WHERE o.payer = OLD.id AND r.user_id IS NOT OLD.id)
        OR EXISTS (SELECT 1 FROM runs r JOIN sponsor_orders o ON o.run_id = r.id WHERE r.user_id = OLD.id AND o.payer <> OLD.id)
      BEGIN SELECT RAISE(ABORT, 'this account shares a runner order with another account'); END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS sponsor_payer_deleted AFTER DELETE ON users
      BEGIN UPDATE sponsor_orders SET payer = NULL WHERE payer = OLD.id; END`);
    for (const name of ["bigger", "needs_bigger", "disk_billed", "not_public", "shortage"]) {
      if (!sponsorColumns.some((column) => column.name === name)) db.run(`ALTER TABLE sponsor_orders ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
    }
    if (!sponsorColumns.some((column) => column.name === "backend")) db.run("ALTER TABLE sponsor_orders ADD COLUMN backend TEXT NOT NULL DEFAULT 'sponsor'");
    if (!sponsorColumns.some((column) => column.name === "vps_node")) db.run("ALTER TABLE sponsor_orders ADD COLUMN vps_node TEXT");
    if (!sponsorColumns.some((column) => column.name === "vps_rate_uusd_per_sec")) db.run("ALTER TABLE sponsor_orders ADD COLUMN vps_rate_uusd_per_sec INTEGER");
    // #681이 먼저 배포된 DB에서 #682로 업그레이드할 때 기존 backend='vps' 주문이 sponsor/restricted로 오분류되지 않게 보정한다(Review #682).
    db.run("UPDATE sponsor_orders SET provider = 'vps', pool = 'free' WHERE backend = 'vps' AND (provider = 'sponsor' OR pool = 'restricted')");
    db.run("CREATE INDEX IF NOT EXISTS sponsor_backend_open ON sponsor_orders(backend, requested_at) WHERE requested_at IS NOT NULL AND finished_at IS NULL");
    const vpsNodeColumns = db.query<{ name: string }, []>("PRAGMA table_info(vps_nodes)").all();
    if (!vpsNodeColumns.some((column) => column.name === "healthy")) db.run("ALTER TABLE vps_nodes ADD COLUMN healthy INTEGER NOT NULL DEFAULT 1");
    db.run("CREATE INDEX IF NOT EXISTS sponsor_needs_bigger ON sponsor_orders(run_id) WHERE needs_bigger = 1");
    db.run("CREATE INDEX IF NOT EXISTS sponsor_shortage ON sponsor_orders(finished_at) WHERE shortage = 1");
    // runs-on 라벨(JIT) 실행: GitHub job 하나가 run 하나다. source 는 JIT 만 'jit' 이고 기존 run 은 NULL 이다.
    const runColumns = db.query<{ name: string }, []>("PRAGMA table_info(runs)").all();
    for (const column of ["gh_job_id INTEGER", "runner_label TEXT", "source TEXT", "gh_install INTEGER", "command TEXT", "ref TEXT", "check_lease_until INTEGER NOT NULL DEFAULT 0", "gh_personal INTEGER NOT NULL DEFAULT 0", "is_private INTEGER NOT NULL DEFAULT 0", "no_tests INTEGER NOT NULL DEFAULT 0", "coverage_json TEXT", "error_reason TEXT", "disk_shortage INTEGER NOT NULL DEFAULT 0", "meta_ready INTEGER NOT NULL DEFAULT 0"]) {
      if (!runColumns.some((existing) => existing.name === column.split(" ")[0])) db.run(`ALTER TABLE runs ADD COLUMN ${column}`);
    }
    const installColumns = db.query<{ name: string }, []>("PRAGMA table_info(runner_installs)").all();
    if (!installColumns.some((column) => column.name === "personal")) db.run("ALTER TABLE runner_installs ADD COLUMN personal INTEGER NOT NULL DEFAULT 0");
    // 열을 처음 넣는 이 순간에 있는 설치만 표시한다. 그 뒤의 설치는 기본값 0 이라 동의가 필요하다.
    if (!installColumns.some((column) => column.name === "private_ok")) {
      db.run("ALTER TABLE runner_installs ADD COLUMN private_ok INTEGER NOT NULL DEFAULT 0");
      db.run("UPDATE runner_installs SET private_ok = 1");
    }
    db.run("CREATE INDEX IF NOT EXISTS runner_installs_sender ON runner_installs(sender_id)");
    db.run("CREATE INDEX IF NOT EXISTS runner_installs_org_lower ON runner_installs(lower(org))");
    const planColumns = db.query<{ name: string }, []>("PRAGMA table_info(commit_plans)").all();
    if (!planColumns.some((column) => column.name === "run_id")) db.run("ALTER TABLE commit_plans ADD COLUMN run_id TEXT REFERENCES runs(id)");
    if (!planColumns.some((column) => column.name === "not_run")) db.run(`ALTER TABLE commit_plans ADD COLUMN not_run TEXT NOT NULL DEFAULT '{"named":[],"total":0,"tests":0}'`);
    if (!planColumns.some((column) => column.name === "jobs")) db.run("ALTER TABLE commit_plans ADD COLUMN jobs INTEGER NOT NULL DEFAULT 0");
    if (!planColumns.some((column) => column.name === "reason")) db.run("ALTER TABLE commit_plans ADD COLUMN reason TEXT");
    db.run("CREATE INDEX IF NOT EXISTS commit_plans_run ON commit_plans(run_id) WHERE run_id IS NOT NULL");
    const runJobColumns = db.query<{ name: string }, []>("PRAGMA table_info(run_jobs)").all();
    if (!runJobColumns.some((column) => column.name === "event")) db.run("ALTER TABLE run_jobs ADD COLUMN event TEXT NOT NULL DEFAULT 'pull_request'");
    if (!runJobColumns.some((column) => column.name === "tests")) db.run("ALTER TABLE run_jobs ADD COLUMN tests INTEGER");
    if (!runJobColumns.some((column) => column.name === "needs_state")) db.run("ALTER TABLE run_jobs ADD COLUMN needs_state TEXT");
    db.run("CREATE INDEX IF NOT EXISTS run_jobs_needs_checked ON run_jobs(plan_id, workflow_file) WHERE needs_state IS NOT NULL");
    // 같은 계획·워크플로 파일의 대기 작업은 의존 작업이 끝나거나 새 시도가 들어오면 다시 확인해야 한다. 상태 변경과 같은 트랜잭션에서 NULL 로 되돌린다.
    db.run(`CREATE TRIGGER IF NOT EXISTS run_jobs_needs_run_changed AFTER UPDATE OF status ON runs
      WHEN OLD.status <> NEW.status AND EXISTS (SELECT 1 FROM run_jobs WHERE run_id = OLD.id)
      BEGIN
        UPDATE run_jobs SET needs_state = NULL
        WHERE needs_state IS NOT NULL
          AND (plan_id, workflow_file) = (SELECT plan_id, workflow_file FROM run_jobs WHERE run_id = OLD.id)
          AND EXISTS (SELECT 1 FROM runs w WHERE w.id = run_jobs.run_id AND w.status = 'queued' AND w.source = 'job');
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS run_jobs_needs_added AFTER INSERT ON run_jobs
      BEGIN
        UPDATE run_jobs SET needs_state = NULL
        WHERE needs_state IS NOT NULL
          AND plan_id = NEW.plan_id AND workflow_file = NEW.workflow_file
          AND EXISTS (SELECT 1 FROM runs w WHERE w.id = run_jobs.run_id AND w.status = 'queued' AND w.source = 'job');
      END`);
    // 07b4841a 의 옛 트리거는 같은 이름으로 남아 있으면 IF NOT EXISTS 로 바뀌지 않는다. 새 이름으로 만들고 옛 이름은 있을 때만 한 번 지운다.
    if (db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='trigger' AND name='run_jobs_needs_updated'").get()) {
      db.run("DROP TRIGGER run_jobs_needs_updated");
    }
    db.run(`CREATE TRIGGER IF NOT EXISTS run_jobs_needs_changed AFTER UPDATE OF needs, job_id, plan_id, workflow_file, job_key, attempt, run_id ON run_jobs
      WHEN NEW.needs IS NOT OLD.needs OR NEW.job_id IS NOT OLD.job_id OR NEW.plan_id IS NOT OLD.plan_id
        OR NEW.workflow_file IS NOT OLD.workflow_file OR NEW.job_key IS NOT OLD.job_key
        OR NEW.attempt IS NOT OLD.attempt OR NEW.run_id IS NOT OLD.run_id
      BEGIN
        UPDATE run_jobs SET needs_state = NULL
        WHERE needs_state IS NOT NULL
          AND ((plan_id = OLD.plan_id AND workflow_file = OLD.workflow_file)
            OR (plan_id = NEW.plan_id AND workflow_file = NEW.workflow_file))
          AND EXISTS (SELECT 1 FROM runs w WHERE w.id = run_jobs.run_id AND w.status = 'queued' AND w.source = 'job');
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS run_jobs_needs_deleted AFTER DELETE ON run_jobs
      BEGIN
        UPDATE run_jobs SET needs_state = NULL
        WHERE needs_state IS NOT NULL
          AND plan_id = OLD.plan_id AND workflow_file = OLD.workflow_file
          AND EXISTS (SELECT 1 FROM runs w WHERE w.id = run_jobs.run_id AND w.status = 'queued' AND w.source = 'job');
      END`);
    const gateColumns = db.query<{ name: string }, []>("PRAGMA table_info(pull_request_gate)").all();
    for (const [name, type] of [["opened_at", "INTEGER"], ["opened_sha", "TEXT"], ["closed_at", "INTEGER"]] as const) {
      if (!gateColumns.some((column) => column.name === name)) db.run(`ALTER TABLE pull_request_gate ADD COLUMN ${name} ${type}`);
    }
    // PR head 우선순위 판정에 쓰는 최신 도착 sha.
    const revisionColumns = db.query<{ name: string }, []>("PRAGMA table_info(pull_request_revisions)").all();
    if (!revisionColumns.some((existing) => existing.name === "latest_sha")) {
      db.run("ALTER TABLE pull_request_revisions ADD COLUMN latest_sha TEXT");
    }
    // 같은 커밋의 활성 run 은 하나지만, 한 커밋에서 JIT job 여러 개가 동시에 돌 수 있으므로 JIT 는 제외한다.
    db.run("DROP INDEX IF EXISTS runs_active_sha");
    const activeCommit = db.query<{ sql: string | null }, []>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'runs_active_commit'").get();
    if (activeCommit?.sql && !activeCommit.sql.includes("plan")) db.run("DROP INDEX runs_active_commit");
    db.run("CREATE UNIQUE INDEX IF NOT EXISTS runs_active_commit ON runs(repo_id, sha) WHERE status IN ('queued', 'running') AND (source IS NULL OR source = 'plan')");
    const userColumns = db.query<{ name: string }, []>("PRAGMA table_info(users)").all();
    if (!userColumns.some((column) => column.name === "github_id")) db.run("ALTER TABLE users ADD COLUMN github_id INTEGER");
    const sessionColumns = db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all();
    if (!sessionColumns.some((column) => column.name === "browser_hash")) db.run("ALTER TABLE sessions ADD COLUMN browser_hash TEXT");
    if (!sessionColumns.some((column) => column.name === "token_hash")) db.run("ALTER TABLE sessions ADD COLUMN token_hash TEXT NOT NULL DEFAULT ''");
    const claimColumns = db.query<{ name: string }, []>("PRAGMA table_info(delivery_claims)").all();
    if (!claimColumns.some((column) => column.name === "expires_at")) db.run("ALTER TABLE delivery_claims ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0");
    const revocationColumns = db.query<{ name: string }, []>("PRAGMA table_info(revocations)").all();
    if (!revocationColumns.some((column) => column.name === "created_at")) db.run("ALTER TABLE revocations ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
    db.run("CREATE INDEX IF NOT EXISTS deliveries_received ON deliveries(received_at)");
    db.run("CREATE INDEX IF NOT EXISTS delivery_runs_created ON delivery_runs(created_at)");
    db.run("CREATE INDEX IF NOT EXISTS attempts_end ON attempts(started_at + limit_ms)");
    db.run("CREATE INDEX IF NOT EXISTS sessions_token_hash ON sessions(token_hash)");
    db.run("CREATE INDEX IF NOT EXISTS sessions_browser_hash ON sessions(browser_hash)");
    db.run("CREATE UNIQUE INDEX IF NOT EXISTS users_github ON users(github_id) WHERE github_id IS NOT NULL");
    // 계정의 GitHub 번호는 만들 때 정해지고 바뀌지 않는다. 이메일로 계정을 찾던 옛 버전이 같은 DB 에서 돌아도
    // 계정을 다른 사람에게 넘기거나 둘로 나누지 못하고, 그 로그인만 실패한다.
    db.run(`CREATE TRIGGER IF NOT EXISTS users_github_fixed BEFORE UPDATE OF github_id ON users
      WHEN NEW.github_id IS NOT OLD.github_id
      BEGIN SELECT RAISE(ABORT, 'the GitHub id of an account never changes'); END`);
    db.run("CREATE UNIQUE INDEX IF NOT EXISTS runs_gh_job ON runs(gh_job_id) WHERE gh_job_id IS NOT NULL");
    db.run("CREATE INDEX IF NOT EXISTS runs_jit_queue ON runs(created_at) WHERE source = 'jit' AND status = 'queued'");
    // dueChecks() 부분 인덱스: 커밋 체크 대상(source IS NULL OR source = 'plan')만 포함해 JIT 실행 이력이 매 웹훅 kick()을 느리게 하지 않게 한다.
    const checksDueSql = db.query<{ sql: string | null }, []>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'runs_checks_due'").get()?.sql;
    if (checksDueSql && !checksDueSql.includes("source")) db.run("DROP INDEX runs_checks_due");
    db.run(`CREATE INDEX IF NOT EXISTS runs_checks_due ON runs(created_at, id)
      WHERE (runs.source IS NULL OR runs.source = 'plan')
        AND (runs.check_stage IS NULL OR runs.check_stage <> CASE runs.status WHEN 'queued' THEN 'queued' WHEN 'running' THEN 'in_progress' WHEN 'passed' THEN 'success' WHEN 'failed' THEN 'failure' WHEN 'cancelled' THEN 'cancelled' ELSE 'neutral' END)`);
    // 계정 잔액 구체화 트리거: 마이그레이션/테스트에서 DROP COLUMN 되는 선택 컬럼(tests_ran, disk_billed 등)은 참조하지 않는다.
    db.run(`CREATE TRIGGER IF NOT EXISTS ab_users_ins AFTER INSERT ON users
      BEGIN
        INSERT OR IGNORE INTO account_balances(user_id, earned, spent, dirty) VALUES (NEW.id, 0, 0, 0);
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS ab_contrib_ins AFTER INSERT ON credit_contributions
      BEGIN
        INSERT INTO account_balances(user_id, earned, spent, dirty) VALUES (NEW.user_id, NEW.seconds, 0, 1)
        ON CONFLICT(user_id) DO UPDATE SET earned = earned + excluded.earned;
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS ab_contrib_del AFTER DELETE ON credit_contributions
      BEGIN
        UPDATE account_balances SET earned = earned - OLD.seconds WHERE user_id = OLD.user_id;
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS ab_contrib_upd AFTER UPDATE OF user_id, seconds ON credit_contributions
      BEGIN
        UPDATE account_balances SET earned = earned - OLD.seconds WHERE user_id = OLD.user_id;
        INSERT INTO account_balances(user_id, earned, spent, dirty) VALUES (NEW.user_id, NEW.seconds, 0, 1)
        ON CONFLICT(user_id) DO UPDATE SET earned = earned + excluded.earned;
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS ab_sponsor_ins AFTER INSERT ON sponsor_orders
      WHEN NEW.backend = 'sponsor' AND NEW.seconds IS NOT NULL AND NEW.seconds > 0
      BEGIN
        UPDATE account_balances SET dirty = 1
        WHERE dirty = 0 AND user_id IN (NEW.payer, (SELECT user_id FROM runs WHERE id = NEW.run_id));
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS ab_sponsor_del AFTER DELETE ON sponsor_orders
      WHEN OLD.backend = 'sponsor' AND OLD.seconds IS NOT NULL AND OLD.seconds > 0
      BEGIN
        UPDATE account_balances SET dirty = 1
        WHERE dirty = 0 AND user_id IN (OLD.payer, (SELECT user_id FROM runs WHERE id = OLD.run_id));
      END`);
    // 기존 DB 에 구버전 ab_sponsor_upd 트리거가 있으면 최신 정의로 교체한다.
    const abSponsorUpdSql = db.query<{ sql: string | null }, []>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'ab_sponsor_upd'").get()?.sql;
    if (abSponsorUpdSql && (!abSponsorUpdSql.includes("dirty = 0") || abSponsorUpdSql.includes("public_until") || !abSponsorUpdSql.includes("backend"))) db.run("DROP TRIGGER ab_sponsor_upd");
    db.run(`CREATE TRIGGER IF NOT EXISTS ab_sponsor_upd AFTER UPDATE ON sponsor_orders
      WHEN (OLD.backend = 'sponsor' OR NEW.backend = 'sponsor')
        AND (COALESCE(OLD.seconds, 0) > 0 OR COALESCE(NEW.seconds, 0) > 0)
      BEGIN
        UPDATE account_balances SET dirty = 1
        WHERE dirty = 0 AND user_id IN (
          OLD.payer, NEW.payer,
          (SELECT user_id FROM runs WHERE id = OLD.run_id),
          (SELECT user_id FROM runs WHERE id = NEW.run_id)
        );
      END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS ab_runs_upd AFTER UPDATE OF status, user_id ON runs
      WHEN (OLD.status IS NOT NEW.status OR OLD.user_id IS NOT NEW.user_id)
        AND EXISTS (SELECT 1 FROM sponsor_orders WHERE run_id = NEW.id AND seconds > 0)
      BEGIN
        UPDATE account_balances SET dirty = 1
        WHERE dirty = 0 AND user_id IN (OLD.user_id, NEW.user_id, (SELECT payer FROM sponsor_orders WHERE run_id = NEW.id));
      END`);
    // 기존 사용자 중 account_balances 행이 없거나 비어 있으면 부팅 시 1회 채운다.
    db.run(`INSERT OR IGNORE INTO account_balances(user_id, earned, spent, dirty)
      SELECT id, 0, 0, 1 FROM users`);
  }).immediate();
  // 종료된 run 이 남긴 예전 run_prs 행 정리(트리거 도입 전 데이터 포함). 활성 run 의 공유 행만 유지한다.
  db.run("DELETE FROM run_prs WHERE run_id NOT IN (SELECT id FROM runs WHERE status IN ('queued', 'running'))");
  migrateCheckBudget(db);
  return db;
}

// 0483967 시점 코드는 실패를 횟수·백오프로만 세고(check_tries·check_next_at) 시도한 단계는 성공에서만 적었다(check_stage).
// 그래서 정착한 실행(더는 상태가 바뀌지 않는 실행)의 마지막 체크는 한 번도 확정되지 않았고, 그 횟수는 지금 단계의 몫으로
// 볼 수 없다. 한 번만 예산을 돌려 새 코드가 유한한 새 예산으로 최종 판정을 배달하게 한다(#14). 대기·실행 중인 행은
// 지금 단계의 예산이므로 그대로 둔다. 이후의 모든 단계 전환은 runs_check_reset 트리거가 맡는다.
function migrateCheckBudget(db: Database): void {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
  if (version >= CHECK_BUDGET_VERSION) return;
  db.transaction(() => {
    db.query(
      "UPDATE runs SET check_stage = NULL, check_tries = 0, check_next_at = 0 WHERE check_tries > 0 AND status NOT IN ('queued', 'running')",
    ).run();
    db.run(`PRAGMA user_version = ${CHECK_BUDGET_VERSION}`);
  }).immediate();
}
