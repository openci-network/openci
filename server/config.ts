import { readFileSync } from "node:fs";
import { creditPolicy, type CreditPolicy } from "./credits";

// Infinity는 "제한 없음"이다. 공개 저장소 모드가 아니면 아래 세 항목은 꺼져 있다.
export type Limits = {
  accountActive: number;
  accountRunning: number;
  accountPerHour: number;
  accountPerDay: number;
  accountComputeSecPerDay: number;
  repoActive: number;
  repoPerDay: number;
  submitPerMinute: number;
};

export type RunnerGroupMode = "per-repo" | "shared";
export type RunnersConfig = { appId: string; privateKey: string; webhookSecret: string; slug: string; groupMode?: RunnerGroupMode };

export type Config = {
  port: number;
  origin: string;
  dbPath: string;
  allowlist: ReadonlySet<string>;
  workerToken: string;
  github: {
    appId: string;
    clientId: string;
    clientSecret: string;
    previousClientSecret?: string;
    privateKey: string;
    slug: string;
    webhookSecret: string;
  };
  // 선택 사항인 두 번째 GitHub 앱(OpenCI Runners). 없으면 runs-on 라벨 경로가 꺼진다.
  // 러너 그룹은 조직마다 앱이 'OpenCI'(선택한 저장소만·공개 허용)를 찾거나 만든다. 그래서 설정에 그룹 번호가 없다.
  runners?: RunnersConfig | null;
  // 개인 계정 저장소용 앱. 저장소 Administration 권한이 있어야 해서 조직용 앱과 나눈다. 없으면 개인 계정의 job 은 받지 않는다.
  personalRunners?: RunnersConfig | null;
  // 유료 계정용 자체 KVM VPS 에이전트 인증 토큰(선택, 단일 노드용). 32자 이상.
  vpsAgentToken?: string | null;
  // 노드별 VPS 에이전트 토큰(선택, 'node-id:token,...'). 설정 시 각 노드는 자기 토큰으로만 bootstrap/heartbeat 인증 가능.
  vpsNodeTokens?: ReadonlyMap<string, string>;
  // VPS 노드·계정 플랜 관리 API(/internal/vps/nodes, /internal/plans/:userId) 전용 관리자 토큰(선택). 32자 이상, 에이전트 토큰과 분리.
  vpsAdminToken?: string | null;
  publicRepos: boolean;
  // 체크 방식(OpenCI 가 손님 워크플로를 읽어 대신 돌리는 실행)은 끝났다. 운영에서 켜는 설정은 없고 loadConfig 도 넣지 않는다.
  // 이미 발주한 실행을 정산하는 코드를 시험할 때만 true 로 둔다. 그 코드를 지울 때 함께 지운다.
  checkRuns?: boolean;
  sponsorOnly?: boolean;
  stopFile: string | null;
  limits: Limits;
  credits?: CreditPolicy;
  jobTimeoutSec: number;
  // 디스패치 레인 수: 동시에 발주해 둘 수 있는 미완료 주문의 최대 개수(전체 합). 없으면 DEFAULT_DISPATCH_LANES.
  dispatchLanes?: number;
  // 주문 없이 끝난 job의 결과(요금 0)를 한 계정에 24시간 동안 보여 주는 횟수. 없으면 DEFAULT_UNMATCHED_RESULTS.
  unmatchedResultsPerDay?: number;
  // 메모리·디스크가 모자라 끝난 실행을 한 계정에 하루(UTC) 동안 무료로 하는 기기 시간(초). 없으면 DEFAULT_FREE_SHORTAGE_SEC.
  freeShortageSecPerDay?: number;
  // 사용자별 동시 점유 한도 예외(user id -> 개수). 목록에 없는 사용자는 DEFAULT_USER_CONCURRENCY(디스패치) / jitAccountConcurrency(JIT).
  userConcurrency?: ReadonlyMap<number, number>;
  // 무료 계정의 전체 동시 JIT 잡 상한(모든 저장소 합산). 기본 DEFAULT_JIT_ACCOUNT_CONCURRENCY(2). 하루 사용량 제한은 없음.
  jitAccountConcurrency?: number;
  // 한 틱에서 병렬 기동할 최대 JIT 잡 수(자유 풀 기준; 제한 풀은 항상 1대 직렬). 기본 DEFAULT_JIT_MAX_CONCURRENT_STARTS(8).
  jitMaxConcurrentStarts?: number;
  // 제한 풀(전역 직렬 부팅 1대 + 저장소당 1대)로 분류할 공급처 이름(소문자). 기본 'provider-a'.
  restrictedProviders?: ReadonlySet<string>;
  // 정상 실행(running) 중인 JIT 주문의 공급자 폴링 최소 간격(ms). 기본 DEFAULT_JIT_RUNNING_POLL_MS(15000).
  jitRunningPollMs?: number;
  // 공급자별 시작 최소 간격(ms). Sponsor lockstep 방지용 선택 값(기본 0).
  sponsorStartPacingMs?: number;
  // Sponsor 10분 롤링 시작 횟수 선택 브레이크(미설정 또는 0 이면 무제한 Infinity).
  sponsorStartsPer10Min?: number;
  // 공개·사용자 응답 인메모리 캐시 TTL(ms). 0 이면 캐시 비활성.
  cacheTtlMs?: { activity: number; credits: number; workerOnline: number; repos: number };
  // 병렬 작업을 켤 저장소(owner/name, 소문자). 비어 있으면 꺼짐.
  parallelRepos?: ReadonlySet<string>;
  // 계정당 동시 작업 한도. 없으면 DEFAULT_PARALLEL_ACCOUNT_JOBS.
  parallelAccountJobs?: number;
  leaseTtlMs: number;
  sessionTtlMs: number;
};

export const DEFAULT_LIMITS: Limits = {
  accountActive: 2,
  accountRunning: Infinity,
  accountPerHour: 10,
  accountPerDay: 30,
  accountComputeSecPerDay: Infinity,
  repoActive: 3,
  repoPerDay: 60,
  submitPerMinute: Infinity,
};

/** Unfinished runs an account may have. They wait in line; one past this is refused with its reason. */
export const MAX_WAITING = 200;

// OPENCI_PUBLIC_REPOS=1 한도: 계정당 동시 실행 1(대기열 공정성)과 끝없이 쌓이지 않게 하는 대기 상한만 남기고 횟수·하루 시간 한도는 띈다.
// 돈 상한은 sponsor 하루 지출(spendPolicy)이 따로 지킨다.
export const PUBLIC_LIMITS: Limits = {
  accountActive: MAX_WAITING,
  accountRunning: 1,
  accountPerHour: Infinity,
  accountPerDay: Infinity,
  accountComputeSecPerDay: Infinity,
  repoActive: Infinity,
  repoPerDay: Infinity,
  submitPerMinute: Infinity,
};

export const MAX_JOB_TIMEOUT_SEC = 600;
export const DEFAULT_DISPATCH_LANES = 3;
export const DEFAULT_PARALLEL_DISPATCH_LANES = 7;
/** sponsor lists only the 50 newest orders of the account. Orders sent in one tick must all be on that list once, or their numbers are never learned; runs-on orders share it. */
export const MAX_DISPATCH_LANES = 40;
export const MAX_USER_CONCURRENCY = 1000;
export const DEFAULT_USER_CONCURRENCY = 1;
export const DEFAULT_JIT_ACCOUNT_CONCURRENCY = 2;
export const DEFAULT_JIT_MAX_CONCURRENT_STARTS = 8;
export const MAX_JIT_CONCURRENT_STARTS = 100;
export const DEFAULT_JIT_RUNNING_POLL_MS = 15_000;
export const DEFAULT_RESTRICTED_PROVIDERS: ReadonlySet<string> = new Set(["provider-a"]);
export const DEFAULT_CACHE_TTL_MS = { activity: 3_000, credits: 10_000, workerOnline: 3_000, repos: 45_000 } as const;
export const DEFAULT_UNMATCHED_RESULTS = 3;
export const DEFAULT_FREE_SHORTAGE_SEC = 10_800;
export const DEFAULT_PARALLEL_ACCOUNT_JOBS = 4;
export const PUBLIC_JOB_TIMEOUT_SEC = 10800;

export const REPO_FULL_NAME = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;
const VPS_NODE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// 항목은 `node-id:token`(쉼표 구분). 노드별 토큰을 분리해 한 노드가 다른 노드의 heartbeat/bootstrap을 위조하지 못하게 한다.
export function parseVpsNodeTokens(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const colon = entry.indexOf(":");
    if (colon <= 0) throw new Error("OPENCI_VPS_NODE_TOKENS entry must be nodeId:token");
    const nodeId = entry.slice(0, colon).trim();
    const token = entry.slice(colon + 1).trim();
    if (!VPS_NODE_ID.test(nodeId) || token.length < 32 || out.has(nodeId)) {
      throw new Error(`OPENCI_VPS_NODE_TOKENS entry is invalid for node: ${nodeId || "(empty)"}`);
    }
    out.set(nodeId, token);
  }
  return out;
}

// 항목은 `owner/name` 또는 `owner/name:go`. 승인된 템플릿은 go 하나뿐이다.
export function parseAllowlist(raw: string): Set<string> {
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const [name, template, extra] = entry.split(":");
    if (name === undefined || extra !== undefined || (template !== undefined && template !== "go") || !REPO_FULL_NAME.test(name)) {
      throw new Error(`OPENCI_ALLOWLIST entry is invalid: ${entry}`);
    }
    out.add(name.toLowerCase());
  }
  return out;
}

// 항목은 `사용자id:개수`(예: `4:3`). 비어 있으면 예외 없음. 중복·0·범위 밖은 오타이므로 시작하지 않는다.
export function parseUserConcurrency(raw: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const match = /^([1-9]\d*):([1-9]\d*)$/.exec(entry);
    const user = Number(match?.[1]);
    const limit = Number(match?.[2]);
    if (!match || !Number.isSafeInteger(user) || limit > MAX_USER_CONCURRENCY || out.has(user)) {
      throw new Error(`OPENCI_USER_CONCURRENCY entry is invalid: ${entry}`);
    }
    out.set(user, limit);
  }
  return out;
}

// 항목은 `owner/name`(쉼표 구분). 비어 있으면 꺼짐. 형식이 틀린 항목은 오타이므로 시작하지 않는다.
export function parseParallelRepos(raw: string): Set<string> {
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    if (!REPO_FULL_NAME.test(entry)) throw new Error(`OPENCI_PARALLEL_REPOS entry is invalid: ${entry}`);
    out.add(entry.toLowerCase());
  }
  return out;
}

const PROVIDER_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// 제한 풀(전역 직렬 부팅 1대 + 저장소당 1대) 대상 공급처 목록. 미지정 시 기본 'provider-a'.
export function parseRestrictedProviders(raw: string | undefined): Set<string> {
  if (raw === undefined || raw.trim() === "") return new Set(DEFAULT_RESTRICTED_PROVIDERS);
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (!PROVIDER_SLUG.test(entry)) throw new Error(`OPENCI_RESTRICTED_PROVIDERS entry is invalid: ${entry}`);
    out.add(entry);
  }
  return out.size > 0 ? out : new Set(DEFAULT_RESTRICTED_PROVIDERS);
}

function parallelAccountJobs(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_PARALLEL_ACCOUNT_JOBS;
  if (!/^\d+$/.test(raw)) throw new Error(`OPENCI_PARALLEL_ACCOUNT_JOBS must be an integer from 1 to ${MAX_DISPATCH_LANES}`);
  const jobs = Number(raw);
  if (jobs < 1 || jobs > MAX_DISPATCH_LANES) throw new Error(`OPENCI_PARALLEL_ACCOUNT_JOBS must be an integer from 1 to ${MAX_DISPATCH_LANES}`);
  return jobs;
}

function dispatchLanes(raw: string | undefined, parallel: boolean): number {
  if (raw === undefined || raw === "") return parallel ? DEFAULT_PARALLEL_DISPATCH_LANES : DEFAULT_DISPATCH_LANES;
  const lanes = Number(raw);
  if (!/^\d+$/.test(raw) || lanes < 1 || lanes > MAX_DISPATCH_LANES) {
    throw new Error(`OPENCI_DISPATCH_LANES must be an integer from 1 to ${MAX_DISPATCH_LANES}`);
  }
  return lanes;
}

function freeShortageSec(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_FREE_SHORTAGE_SEC;
  if (!/^\d{1,6}$/.test(raw)) throw new Error("OPENCI_FREE_SHORTAGE_SEC_PER_DAY must be an integer from 0 to 999999");
  return Number(raw);
}

function unmatchedResults(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_UNMATCHED_RESULTS;
  if (!/^\d{1,4}$/.test(raw)) throw new Error("OPENCI_UNMATCHED_RESULTS_PER_DAY must be an integer from 0 to 9999");
  return Number(raw);
}

export const MAX_SPONSOR_STARTS_PER_10M = 10_000;

function sponsorStartsPer10Min(raw: string | undefined): number {
  if (raw === undefined || raw === "" || raw === "0") return Infinity;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`OPENCI_SPONSOR_STARTS_PER_10M must be 0 (unlimited) or an integer from 1 to ${MAX_SPONSOR_STARTS_PER_10M}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n > MAX_SPONSOR_STARTS_PER_10M) {
    throw new Error(`OPENCI_SPONSOR_STARTS_PER_10M must be 0 (unlimited) or an integer from 1 to ${MAX_SPONSOR_STARTS_PER_10M}`);
  }
  return n;
}

function boundedInt(raw: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

// 비밀값은 NAME_FILE(파일 경로)을 우선하고 없을 때만 NAME 환경변수를 쓴다.
function secret(env: Record<string, string | undefined>, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").replace(/\r?\n$/, "");
  return env[name] || undefined;
}

// 정확히 "1"만 켠다. 비었거나 "0"이면 닫힘이고, 그 밖의 값은 오타이므로 시작하지 않는다.
function optIn(env: Record<string, string | undefined>, name: string): boolean {
  const value = env[name];
  if (value === undefined || value === "" || value === "0") return false;
  if (value === "1") return true;
  throw new Error(`${name} must be 1 or 0`);
}

export type ConfigResult =
  | { ok: true; config: Config }
  | { ok: false; missing: string[] };

function runnerGroupMode(raw: string | undefined): RunnerGroupMode {
  if (raw === undefined || raw === "" || raw === "per-repo") return "per-repo";
  if (raw === "shared") return "shared";
  throw new Error("OPENCI_RUNNER_GROUP_MODE must be per-repo or shared");
}

/** One optional runner app. Its four settings come together or not at all: some without the others is a typo, so the server does not start. */
function runnersApp(env: Record<string, string | undefined>, prefix: string, missing: string[], groupMode?: RunnerGroupMode): RunnersConfig | null {
  const values = {
    appId: env[`${prefix}_APP_ID`],
    privateKey: secret(env, `${prefix}_PRIVATE_KEY`),
    webhookSecret: secret(env, `${prefix}_WEBHOOK_SECRET`),
    slug: env[`${prefix}_SLUG`],
  };
  const { appId, privateKey, webhookSecret, slug } = values;
  if (appId && privateKey && webhookSecret && slug) return { appId, privateKey, webhookSecret, slug, ...(groupMode ? { groupMode } : {}) };
  const names = { appId: `${prefix}_APP_ID`, privateKey: `${prefix}_PRIVATE_KEY(_FILE)`, webhookSecret: `${prefix}_WEBHOOK_SECRET(_FILE)`, slug: `${prefix}_SLUG` };
  const absent = (Object.keys(values) as (keyof typeof values)[]).filter((key) => !values[key]);
  if (absent.length < 4) missing.push(...absent.map((key) => names[key]));
  return null;
}

export function loadConfig(env: Record<string, string | undefined>): ConfigResult {
  const publicRepos = optIn(env, "OPENCI_PUBLIC_REPOS");
  const values = {
    origin: env.OPENCI_ORIGIN,
    allowlist: env.OPENCI_ALLOWLIST,
    workerToken: secret(env, "OPENCI_WORKER_TOKEN"),
    appId: env.GITHUB_APP_ID,
    clientId: env.GITHUB_CLIENT_ID,
    clientSecret: secret(env, "GITHUB_CLIENT_SECRET"),
    privateKey: secret(env, "GITHUB_PRIVATE_KEY"),
    slug: env.GITHUB_APP_SLUG,
    webhookSecret: secret(env, "GITHUB_WEBHOOK_SECRET"),
  };
  const names: Record<keyof typeof values, string> = {
    origin: "OPENCI_ORIGIN",
    allowlist: "OPENCI_ALLOWLIST",
    workerToken: "OPENCI_WORKER_TOKEN(_FILE)",
    appId: "GITHUB_APP_ID",
    clientId: "GITHUB_CLIENT_ID",
    clientSecret: "GITHUB_CLIENT_SECRET(_FILE)",
    privateKey: "GITHUB_PRIVATE_KEY(_FILE)",
    slug: "GITHUB_APP_SLUG",
    webhookSecret: "GITHUB_WEBHOOK_SECRET(_FILE)",
  };
  const missing = (Object.keys(values) as (keyof typeof values)[])
    .filter((key) => !values[key] && !(key === "allowlist" && publicRepos))
    .map((key) => names[key]);
  const groupMode = runnerGroupMode(env.OPENCI_RUNNER_GROUP_MODE);
  const runners = runnersApp(env, "OPENCI_RUNNERS", missing, groupMode);
  const personalRunners = runnersApp(env, "OPENCI_PERSONAL_RUNNERS", missing);
  if (missing.length) return { ok: false, missing };

  if (runners && personalRunners && runners.webhookSecret === personalRunners.webhookSecret) {
    throw new Error("OPENCI_RUNNERS_WEBHOOK_SECRET and OPENCI_PERSONAL_RUNNERS_WEBHOOK_SECRET must be different");
  }

  let originUrl: URL;
  try {
    originUrl = new URL(values.origin!);
  } catch {
    throw new Error("OPENCI_ORIGIN is invalid");
  }
  const loopback = originUrl.hostname === "127.0.0.1" || originUrl.hostname === "localhost" || originUrl.hostname === "[::1]";
  if (
    (originUrl.protocol !== "https:" && !(originUrl.protocol === "http:" && loopback)) ||
    originUrl.username ||
    originUrl.password ||
    originUrl.pathname !== "/" ||
    originUrl.search ||
    originUrl.hash
  ) {
    throw new Error("OPENCI_ORIGIN must be an https origin (or http on loopback) with no path, query, fragment, or credentials");
  }
  const origin = originUrl.origin;
  const previousClientSecret = secret(env, "GITHUB_CLIENT_SECRET_PREVIOUS");
  const workerToken = values.workerToken!;
  if (workerToken.length < 32) throw new Error("OPENCI_WORKER_TOKEN must be at least 32 characters");
  const vpsAgentToken = secret(env, "OPENCI_VPS_AGENT_TOKEN") ?? null;
  if (vpsAgentToken !== null && vpsAgentToken.length < 32) throw new Error("OPENCI_VPS_AGENT_TOKEN must be at least 32 characters");
  const vpsNodeTokens = parseVpsNodeTokens(secret(env, "OPENCI_VPS_NODE_TOKENS") ?? "");
  const vpsAdminToken = secret(env, "OPENCI_VPS_ADMIN_TOKEN") ?? null;
  if (vpsAdminToken !== null && vpsAdminToken.length < 32) throw new Error("OPENCI_VPS_ADMIN_TOKEN must be at least 32 characters");
  if (vpsAdminToken !== null && (vpsAdminToken === vpsAgentToken || [...vpsNodeTokens.values()].includes(vpsAdminToken))) {
    throw new Error("OPENCI_VPS_ADMIN_TOKEN must be distinct from VPS agent/node tokens");
  }
  const uniqueNodeTokens = new Set(vpsNodeTokens.values());
  if (uniqueNodeTokens.size !== vpsNodeTokens.size) {
    throw new Error("OPENCI_VPS_NODE_TOKENS must use a distinct token per node");
  }
  const port = Number(env.OPENCI_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("OPENCI_PORT is invalid");
  const parallelRepos = parseParallelRepos(env.OPENCI_PARALLEL_REPOS ?? "");
  const lanes = dispatchLanes(env.OPENCI_DISPATCH_LANES, parallelRepos.size > 0);
  const userConcurrency = parseUserConcurrency(env.OPENCI_USER_CONCURRENCY ?? "");

  return {
    ok: true,
    config: {
      port,
      origin,
      dbPath: env.OPENCI_DB || "data/openci.sqlite",
      allowlist: parseAllowlist(values.allowlist ?? ""),
      workerToken,
      github: {
        appId: values.appId!,
        clientId: values.clientId!,
        clientSecret: values.clientSecret!,
        ...(previousClientSecret ? { previousClientSecret } : {}),
        privateKey: values.privateKey!,
        slug: values.slug!,
        webhookSecret: values.webhookSecret!,
      },
      runners,
      personalRunners,
      vpsAgentToken,
      vpsNodeTokens,
      vpsAdminToken,
      publicRepos,
      sponsorOnly: optIn(env, "OPENCI_SPONSOR_ONLY"),
      stopFile: env.OPENCI_STOP_FILE || null,
      limits: publicRepos ? PUBLIC_LIMITS : DEFAULT_LIMITS,
      credits: creditPolicy(env),
      jobTimeoutSec: publicRepos ? PUBLIC_JOB_TIMEOUT_SEC : MAX_JOB_TIMEOUT_SEC,
      dispatchLanes: lanes,
      unmatchedResultsPerDay: unmatchedResults(env.OPENCI_UNMATCHED_RESULTS_PER_DAY),
      freeShortageSecPerDay: freeShortageSec(env.OPENCI_FREE_SHORTAGE_SEC_PER_DAY),
      userConcurrency,
      jitAccountConcurrency: boundedInt(env.OPENCI_JIT_ACCOUNT_CONCURRENCY, "OPENCI_JIT_ACCOUNT_CONCURRENCY", DEFAULT_JIT_ACCOUNT_CONCURRENCY, 1, MAX_USER_CONCURRENCY),
      jitMaxConcurrentStarts: boundedInt(env.OPENCI_JIT_MAX_CONCURRENT_STARTS, "OPENCI_JIT_MAX_CONCURRENT_STARTS", DEFAULT_JIT_MAX_CONCURRENT_STARTS, 1, MAX_JIT_CONCURRENT_STARTS),
      restrictedProviders: parseRestrictedProviders(env.OPENCI_RESTRICTED_PROVIDERS),
      jitRunningPollMs: boundedInt(env.OPENCI_JIT_RUNNING_POLL_MS, "OPENCI_JIT_RUNNING_POLL_MS", DEFAULT_JIT_RUNNING_POLL_MS, 0, 20_000),
      sponsorStartPacingMs: boundedInt(env.OPENCI_SPONSOR_START_PACING_MS, "OPENCI_SPONSOR_START_PACING_MS", 0, 0, 60_000),
      sponsorStartsPer10Min: sponsorStartsPer10Min(env.OPENCI_SPONSOR_STARTS_PER_10M),
      cacheTtlMs: { ...DEFAULT_CACHE_TTL_MS },
      parallelRepos,
      parallelAccountJobs: parallelAccountJobs(env.OPENCI_PARALLEL_ACCOUNT_JOBS),
      leaseTtlMs: 60_000,
      sessionTtlMs: 8 * 3600_000,
    },
  };
}
