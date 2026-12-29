import type { Database } from "bun:sqlite";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { DEFAULT_CACHE_TTL_MS, REPO_FULL_NAME, type Config } from "./config";
import { ApiTokens, MAX_ACTIVE_TOKENS, MAX_TOKEN_NAME } from "./api-tokens";
import { SingleflightCache } from "./cache";
import { DuplicateCheckLeft, GitHubError, isValidRef, RefNotFoundError, RepoUnavailableError, type RunnerApps } from "./github";
import { Metrics } from "./metrics";
import { runPool } from "./provider";
import { RateLimiter } from "./ratelimit";
import { activity, closeReasonText, decorateRuns, hasActiveSponsorRun, type Activity } from "./activity";
import type { Capacity } from "./capacity";
import { leaderboard, syncDirtyBalances } from "./credits";
import { JitStore, runnerName, tierJitLabels } from "./jit";
import { LOCALES } from "./locales";
import { PendingLogins } from "./oauth-pending";
import { PendingRevocations } from "./revocations";
import { Sessions, randomToken, type Session } from "./sessions";
import { Store, toRepository, type AdoptNameResult, type WorkerOutcome } from "./store";
import type { Account, GitHubApi, InstalledRepository, PullRequestSnapshot, Repository, RunnersApi } from "./types";
import { isValidX25519PublicKey, sealForGuest } from "./vps-crypto";
import { AccountPlans, VpsBootTokens, VpsNodes } from "./vps-store";

// 세션마다 뒤에 무작위 값을 붙인 자기 쿠키를 쓴다. 늦게 온 응답이 다른 세션의 쿠키를 덮어쓰거나 지우지 못한다(#512).
// 붙이지 않은 이름은 이전 버전이 준 쿠키다.
const SID_COOKIE = "__Host-openci_sid";
const OAUTH_COOKIE = "__Host-openci_oauth";
const BROWSER_COOKIE = /^__Host-openci_browser_([A-Za-z0-9_-]{43})$/;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_LOG_INPUT = 1_000_000;
const WORKER_ONLINE_MS = 90_000;
const SHA = /^[0-9a-f]{40}$/;
const RUN_ID = /^[0-9a-f-]{36}$/;
const DELIVERY_ID = /^[A-Za-z0-9-]{8,64}$/;
const NEXT_PATH = new RegExp(`^(?:${LOCALES.map((locale) => locale.home).join("|")})app(?:/runs(?:/[a-zA-Z0-9_-]+)?)?/?$`);
const PR_ACTIONS = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);
const WORKER_OUTCOMES = new Set<string>(["passed", "failed", "error"]);
const REVOCATION_EVENTS = new Set(["installation", "installation_repositories", "repository", "github_app_authorization"]);
const REPO_LOST_ACTIONS = new Set(["privatized", "deleted", "transferred"]);
const RUNNER_REPO_LOST_ACTIONS = new Set(["deleted", "transferred"]);
const SUBMIT_WINDOW_MS = 60_000;
const API_REQUESTS_PER_MINUTE = 30;
// 비공개 실행 허용 요청은 대상 조직의 GitHub 호출 한도(시간당 5,000회)를 요청마다 4회 쓴다. 권한 없는 사람이 그 한도를 다 쓰지 못하게 한다.
const CONSENT_WINDOW_MS = 60 * 60_000;
const CONSENTS_PER_ACCOUNT = 60;
const REFUSED_CONSENTS_PER_OWNER = 200;
// 거절은 이 간격의 배수에만 답한다. 걸린 시간으로 비공개 저장소가 있는지 알 수 없게 한다.
const CONSENT_REFUSAL_STEP_MS = 3_000;
const MAX_API_BODY_BYTES = 16 * 1024;
const MAX_COMMAND_BYTES = 4096;
const API_RUN_KEYS = ["repo", "sha", "branch", "command"];
const TOKEN_ID = /^\/api\/tokens\/(\d{1,15})$/;
// 틱 한 번이 이어서 폐기하는 수. 밀린 토큰이 많아도 종료(settle)가 오래 기다리지 않는다.
const REVOKES_PER_TICK = 20;
const REVOKE_CONCURRENCY = 5;
const PUBLIC_CACHE_HEADERS = {
  activity: { "cache-control": "public, max-age=3, s-maxage=5, stale-while-revalidate=10" },
  credits: { "cache-control": "public, max-age=5, s-maxage=10, stale-while-revalidate=20" },
  capacity: { "cache-control": "public, max-age=30, s-maxage=60, stale-while-revalidate=120" },
} as const;
const REVOKE_PENDING_MESSAGE =
  "GitHub token revocation is pending and will be retried; to remove access now, visit https://github.com/settings/applications";

export type AppDeps = {
  config: Config;
  db: Database;
  github: GitHubApi | null;
  runners?: RunnersApi | null;
  personalRunners?: RunnersApi | null;
  runnerApps?: Pick<RunnerApps, "job" | "jitConfig" | "deleteRunner"> | null;
  now?: () => number;
  log?: (message: string) => void;
  capacity?: () => Promise<Capacity>;
  wait?: (ms: number) => Promise<unknown>;
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function respond(status: number, body: unknown, headers: HeadersInit = {}): Response {
  const all = new Headers(SECURITY_HEADERS);
  for (const [name, value] of new Headers(headers)) name === "set-cookie" ? all.append(name, value) : all.set(name, value);
  return Response.json(body, { status, headers: all });
}

function redirect(location: string, cookies: string[]): Response {
  const headers = new Headers({ ...SECURITY_HEADERS, location });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function cookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

function readCookies(req: Request): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return out;
}

function sameSecret(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// 오류의 글(message·name·stack)은 쓰지 않는다. 토큰이 섞여 들어와도 로그에는 HTTP 상태 숫자만 남는다.
function describeRevokeError(error: unknown): string {
  return error instanceof GitHubError && error.status !== undefined ? `GitHub responded ${error.status}` : "no GitHub response";
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readText(req: Request, max: number): Promise<string> {
  const text = await req.text();
  if (Buffer.byteLength(text) > max) throw new HttpError(413, "Request body is too large");
  return text;
}

async function readObject(req: Request, max: number): Promise<Json> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readText(req, max));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Body must be valid JSON");
  }
  if (!isObject(parsed)) throw new HttpError(400, "Body must be a JSON object");
  return parsed;
}

async function readJson(req: Request, max: number, keys: readonly string[]): Promise<Json> {
  const parsed = await readObject(req, max);
  const actual = Object.keys(parsed);
  if (actual.length !== keys.length || !keys.every((key) => key in parsed)) {
    throw new HttpError(400, `Body must contain exactly: ${keys.join(", ") || "no fields"}`);
  }
  return parsed;
}

function claimScope(body: Json) {
  const size = Object.keys(body).length;
  if (!size) return undefined;
  const { repo, sha, prOnly } = body;
  if (size === 2 && typeof repo === "string" && REPO_FULL_NAME.test(repo)) {
    if (typeof sha === "string" && SHA.test(sha)) return { repo, sha };
    if (prOnly === true) return { repo, sha: null };
  }
  throw new HttpError(400, "Expected an empty object, repo and sha, or repo and prOnly:true");
}

export function createApp(deps: AppDeps) {
  const { config, github } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.error(message));
  const store = new Store(deps.db, config, now);
  const jit = new JitStore(deps.db, store, config, now);
  for (const source of [github, deps.runners, deps.personalRunners]) source?.hearNames((repoId, fullName) => store.hearName(repoId, fullName));
  store.recoverDeliveries();
  const sessions = new Sessions(deps.db, config.github.clientSecret, config.sessionTtlMs, now, config.github.previousClientSecret);
  const revocations = new PendingRevocations(deps.db, config.github.clientSecret, now, config.github.previousClientSecret);
  const pendings = new PendingLogins(config.github.clientSecret, now, config.github.previousClientSecret);
  const userSubmits = new RateLimiter(config.limits.submitPerMinute, SUBMIT_WINDOW_MS, now);
  const repoSubmits = new RateLimiter(config.limits.submitPerMinute, SUBMIT_WINDOW_MS, now);
  const apiTokens = new ApiTokens(deps.db, now);
  const apiRequests = new RateLimiter(API_REQUESTS_PER_MINUTE, SUBMIT_WINDOW_MS, now);
  const consentsByAccount = new RateLimiter(CONSENTS_PER_ACCOUNT, CONSENT_WINDOW_MS, now);
  const refusedByOwner = new RateLimiter(REFUSED_CONSENTS_PER_OWNER, CONSENT_WINDOW_MS, now);
  const wait = deps.wait ?? Bun.sleep;
  const cacheTtl = config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const activityCache = new SingleflightCache<string, Activity>(1, now);
  const creditsCache = new SingleflightCache<string, ReturnType<typeof leaderboard>>(1, now);
  const workerOnlineCache = new SingleflightCache<string, boolean>(1, now);
  const reposCache = new SingleflightCache<string, Account[]>(2000, now);
  const metrics = new Metrics();
  metrics.registerCache("activity", activityCache);
  metrics.registerCache("credits", creditsCache);
  metrics.registerCache("worker_online", workerOnlineCache);
  metrics.registerCache("github_accounts", reposCache);
  const tokenCacheKey = (token: string) => createHash("sha256").update(token).digest("hex");
  const accountPlans = new AccountPlans(deps.db, now);
  const vpsNodes = new VpsNodes(deps.db, now);
  const vpsBootTokens = new VpsBootTokens(deps.db, now);
  let workerSeen = 0;
  let syncing: Promise<void> | null = null;
  let syncAgain = false;
  let revoking: Promise<void> | null = null;
  let naming: Promise<void> | null = null;
  let nameAgain = false;
  let planning: Promise<void> | null = null;
  let planAgain = false;
  const groupCleanups = new Set<Promise<void>>();
  let stopping = false;

  function api(): GitHubApi {
    if (!github) throw new HttpError(503, "GitHub is not configured");
    return github;
  }

  // 운영자 정지 파일이 있으면 정지다. 내용은 보지 않는다.
  function paused(): boolean {
    return config.stopFile !== null && existsSync(config.stopFile);
  }

  function requireRunning(): void {
    if (paused()) throw new HttpError(503, "OpenCI is paused by the operator");
  }

  function requireCheckRuns(): void {
    if (!store.checkRuns) throw new HttpError(410, closeReasonText("use-runs-on"));
  }

  function requireSubmitSlot(userId: number): void {
    // 탈퇴 뒤 다시 가입해도 같은 GitHub 계정이면 창 안의 기록이 남아 제한을 피할 수 없다.
    const key = store.submitKey(userId);
    if (key !== undefined && !userSubmits.allow(key)) throw new HttpError(429, "Too many submissions; wait a minute");
  }

  async function viaGitHub<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      if (error instanceof RepoUnavailableError) {
        throw new HttpError(409, "The GitHub App installation was revoked or the repository is not public");
      }
      if (error instanceof RefNotFoundError) {
        // GitHub의 422(커밋 없음)·409(빈 저장소)는 장애가 아니라 입력 문제다.
        if (error.status === 409) throw new HttpError(409, "The repository is empty");
        throw new HttpError(404, "The branch or commit was not found in this repository");
      }
      log(`github request failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new HttpError(502, "GitHub request failed");
    }
  }

  function currentSession(req: Request): { sid: string; session: Session } | undefined {
    // 버전을 오가며 로그인하면 살아 있는 세션 쿠키가 둘일 수 있다. 가장 나중에 로그인한 것을 쓴다.
    let newest: { sid: string; session: Session } | undefined;
    for (const sid of sidCookies(req).values()) {
      const session = sessions.get(sid);
      if (session && (!newest || session.expiresAt > newest.session.expiresAt)) newest = { sid, session };
    }
    return newest;
  }

  function sidCookies(req: Request): Map<string, string> {
    return new Map([...readCookies(req)].filter(([name]) => name === SID_COOKIE || name.startsWith(`${SID_COOKIE}_`)));
  }

  // 요청이 들고 온 세션 쿠키를 지운다. 그 세션들을 끝낸 뒤에만 쓴다.
  const clearSidCookies = (req: Request) => [...sidCookies(req).keys()].map((name) => cookie(name, "", 0));

  function requireOrigin(req: Request): void {
    if (req.headers.get("origin") !== config.origin) throw new HttpError(403, "Cross-origin request rejected");
  }

  function requireSession(req: Request, mutating: boolean): { sid: string; session: Session } {
    if (mutating) requireOrigin(req);
    const found = currentSession(req);
    if (!found) throw new HttpError(401, "Sign in required");
    if (mutating) {
      if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
        throw new HttpError(415, "Content-Type must be application/json");
      }
      const token = req.headers.get("x-csrf-token");
      if (!token || !sameSecret(token, found.session.csrf)) throw new HttpError(403, "Invalid CSRF token");
    }
    return found;
  }

  // Authorization 헤더가 있으면 개인 API 토큰만 본다(세션·CSRF 경로와 섞지 않는다). 헤더가 없으면 null.
  // 옛 버전 서버는 폐기한 토큰의 api_tokens.id 를 다시 쓸 수 있으므로(INTEGER PRIMARY KEY 행 재사용),
  // 재사용되지 않는 token_hash 로 요청 한도를 센다.
  function bearer(req: Request): { userId: number; tokenId: number; tokenHash: string } | null {
    const header = req.headers.get("authorization");
    if (header === null) return null;
    const found = apiTokens.authenticate(header);
    if (!found) throw new HttpError(401, "Invalid API token");
    if (!apiRequests.allow(found.tokenHash)) throw new HttpError(429, "Too many requests; wait a minute");
    return found;
  }

  function requireWorkerToken(req: Request): void {
    const header = req.headers.get("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token || !sameSecret(token, config.workerToken)) throw new HttpError(401, "Invalid worker token");
  }

  function requireWorker(req: Request): void {
    requireWorkerToken(req);
    workerSeen = now();
  }

  function requireVpsAdmin(req: Request): void {
    if (!config.vpsAdminToken) throw new HttpError(404, "Not found");
    const header = req.headers.get("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token || !sameSecret(token, config.vpsAdminToken)) throw new HttpError(401, "Invalid VPS admin token");
  }

  function authenticateVpsNode(req: Request): { scopedNodeId: string | null } {
    const nodeTokens = config.vpsNodeTokens;
    const hasNodeTokens = nodeTokens !== undefined && nodeTokens.size > 0;
    if (!hasNodeTokens && !config.vpsAgentToken) throw new HttpError(404, "Not found");
    const header = req.headers.get("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) throw new HttpError(401, "Invalid VPS agent token");
    if (hasNodeTokens) {
      let matchedNodeId: string | null = null;
      for (const [id, secret] of nodeTokens!) {
        if (sameSecret(token, secret)) matchedNodeId = id;
      }
      if (matchedNodeId !== null) return { scopedNodeId: matchedNodeId };
    }
    if (config.vpsAgentToken && sameSecret(token, config.vpsAgentToken)) {
      return { scopedNodeId: null };
    }
    throw new HttpError(401, "Invalid VPS agent token");
  }

  function assertVpsNodeAuthorized(auth: { scopedNodeId: string | null }, nodeId: string): void {
    if (auth.scopedNodeId !== null && auth.scopedNodeId !== nodeId) {
      throw new HttpError(403, "VPS token is not authorized for this node");
    }
    if (auth.scopedNodeId === null && config.vpsNodeTokens?.has(nodeId)) {
      throw new HttpError(403, "VPS node requires its dedicated token");
    }
  }

  // 비공개 전환된 저장소의 기존 공개 활동 기록(public_until·not_public)을 즉시 철회한다. JIT 실행 자체는 취소하지 않는다.
  // 저장소 단위 stale flag(repos.is_private)를 두지 않아, publicized 뒤 늦은 privatized/queued 가 새 공개 실행을 영구 숨기지 않는다(B1).
  function markRepoPrivate(repoId: number): void {
    deps.db.query("UPDATE runs SET is_private = 1 WHERE repo_id = ?").run(repoId);
    deps.db.query("UPDATE sponsor_orders SET public_until = 0, not_public = 1 WHERE run_id IN (SELECT id FROM runs WHERE repo_id = ?)").run(repoId);
  }

  function kick(): void {
    if (!github) return;
    syncAgain = true;
    if (syncing) return;
    syncing = (async () => {
      while (syncAgain) {
        syncAgain = false;
        await syncChecks(github);
      }
    })().catch((error) => {
      // 주로 DB 오류다(다른 서버가 잠금을 오래 쥠). 보낼 것은 DB 에 남아 있으므로 다음 틱이 다시 시도한다.
      log(`check update stopped: ${error instanceof Error ? `${error.name}: ${error.message}` : "unknown error"}`);
    }).finally(() => {
      syncing = null;
    });
  }

  async function syncChecks(gh: GitHubApi): Promise<void> {
    for (let item = store.claimCheck(); item; item = store.claimCheck()) {
      try {
        const checkId = await gh.check(item.repo, item.sha, item.id, item.conclusion, item.checkId ?? undefined, item.note, item.sent);
        store.checkReported(item.id, item.stage, checkId, item.lease);
      } catch (error) {
        // 결과는 보냈고 중복 정리만 실패했다. 처음이면 보낸 것을 저장하고, 정리는 새 횟수로 다시 시도한다.
        if (error instanceof DuplicateCheckLeft && !item.sent) store.checkReported(item.id, item.stage, error.checkId, item.lease, true);
        else store.checkFailed(item.id, item.stage, item.lease);
        log(`check update failed for ${item.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // 이미 보낸 폐기 요청은 거둘 수 없다. 로그인은 그동안 폐기가 시작된 토큰을 모아 두었다가, 받은 토큰이 그 안에 있으면 세션을 만들지 않는다.
  const revokesInFlight = new Set<{ token: string }>();
  const loginsInFlight = new Set<{ revoked: Set<string>; browsers: string[]; replaced: boolean }>();

  // 404 는 GitHub 에 그런 토큰이 없다는 뜻이다(만료됐거나 이미 폐기됨). 더 할 일이 없으므로 끝난 것으로 본다.
  async function revokeOnGitHub(gh: GitHubApi, token: string): Promise<void> {
    const call = { token };
    revokesInFlight.add(call);
    for (const { revoked } of loginsInFlight) revoked.add(token);
    try {
      await gh.revoke(token);
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) throw error;
    } finally {
      revokesInFlight.delete(call);
    }
  }

  // 토큰은 부르기 전에 이미 pending_revocations 에 있어야 한다. 그래야 응답을 기다리다 프로세스가 멈춰도 틱이 이어서 폐기한다.
  async function revokeStored(token: string, stored = true): Promise<boolean> {
    if (!github) return false;
    try {
      await revokeOnGitHub(github, token);
    } catch (error) {
      log(`revoke failed: ${describeRevokeError(error)}; ${stored ? "will retry" : "not stored, will not retry"}`);
      return false;
    }
    revocations.done(token);
    return true;
  }

  const releaseTokens = (tokens: string[], delayMs?: number) => sessions.release(tokens, (token) => revocations.add(token, delayMs));

  // 세션이 되지 못한 로그인 토큰을 버린다. 다른 세션이 쓰는 토큰이면 그대로 둔다(#503). 보관에 실패해도 폐기는 시도하고, 로그인 오류 안내는 그대로 나간다.
  // 새 로그인에 밀린 로그인이면(later) 보관만 한다. 새 로그인이 같은 토큰을 받으면 폐기를 취소하고, 아니면 틱이 폐기한다.
  async function discardLoginToken(token: string, later = false): Promise<void> {
    let stored = true;
    try {
      if (!releaseTokens([token]).length || later) return;
    } catch {
      stored = false;
      log("pending revoke could not be stored");
    }
    try {
      await revokeStored(token, stored);
    } catch {
      log("pending revoke could not be cleared");
    }
  }

  function kickRevokes(): void {
    if (!github || revoking) return;
    const gh = github;
    revoking = (async () => {
      const batch = revocations.due(REVOKES_PER_TICK);
      if (batch.length === 0) return;
      const attempt = async (token: string): Promise<boolean> => {
        // 선조회 배치 대기 중 재로그인·지연 재등록·만료된 토큰은 폐기하지 않는다.
        if (!revocations.isDue(token)) return true;
        try {
          await revokeOnGitHub(gh, token);
        } catch (error) {
          revocations.failed(token);
          log(`revoke retry failed: ${describeRevokeError(error)}`);
          // 응답이 아예 없으면 나머지도 제한 시간까지 기다리게 된다. 다음 틱에 이어서 한다.
          if (!(error instanceof GitHubError && error.status !== undefined)) return false;
          return true;
        }
        revocations.done(token);
        return true;
      };
      // 첫 토큰으로 GitHub 도달 가능 여부를 확인한 뒤 나머지를 병렬 처리한다. 장애 시 한 번만 묻고 끝낸다.
      if (!await attempt(batch[0]!)) return;
      let stopped = false;
      const failures = await runPool(batch.slice(1), REVOKE_CONCURRENCY, async (token) => {
        if (stopped) return;
        try {
          if (!await attempt(token)) stopped = true;
        } catch (error) {
          stopped = true;
          throw error;
        }
      });
      if (failures.length) throw failures[0];
    })().catch(() => {
      // DB 오류. 행은 남아 있으므로 다음 틱이 다시 시도한다.
      log("revoke retry stopped: database error");
    }).finally(() => {
      revoking = null;
    });
  }

  // 종료할 때 남은 이름 확인을 시작하지 않는다. 요청은 DB 에 남아 다음 시작 뒤에 이어진다.
  function stop(): void {
    stopping = true;
  }

  async function settle(): Promise<void> {
    while (syncing || revoking || naming || planning || groupCleanups.size > 0) {
      await Promise.all([syncing, revoking, naming, planning, ...groupCleanups]);
    }
  }

  function tick(): void {
    store.expireLeases();
    store.endCheckRuns();
    store.purge();
    syncDirtyBalances(deps.db);
    sessions.sweep((token) => {
      reposCache.invalidate(tokenCacheKey(token));
      revocations.add(token, 0);
    });
    userSubmits.sweep();
    repoSubmits.sweep();
    apiRequests.sweep();
    consentsByAccount.sweep();
    refusedByOwner.sweep();
    store.sweepNames();
    const dropped = revocations.sweep();
    if (dropped > 0) log(`pending revoke expired: ${dropped} dropped`);
    kickRevokes();
    kickNames();
    kickPlans();
    store.plans.sync();
    kick();
  }

  async function adminRepo(session: Session, repoId: unknown): Promise<Repository> {
    if (!isPositiveInt(repoId)) throw new HttpError(400, "repoId must be a positive integer");
    const repos = await viaGitHub(api().repositories(session.token));
    const repo = repos.find((candidate) => candidate.id === repoId);
    if (!repo) throw new HttpError(404, "Repository not found or you are not an admin of it");
    return repo;
  }

  // 허용된 이름의 저장소만 돌려준다. 허용된 이름이면 뒤따르는 resolve 가 순서를 정하므로, 거절할 때만 순서를 보고 다시 묻는다.
  async function approvedAdminRepo(session: Session, repoId: unknown): Promise<Repository> {
    for (let retried = false; ; retried = true) {
      const mark = store.nameMark();
      const repo = await adminRepo(session, repoId);
      if (store.isApprovable(repo.fullName)) return repo;
      if (!store.nameUnordered(repo.id, repo.fullName, mark)) throw new HttpError(403, "This repository is not approved by the operator");
      if (retried) throw new HttpError(409, "Repository name changed; try again");
    }
  }

  // GitHub 에 묻고 그 답의 저장소 이름을 반영한다(규칙은 Store.hearName). 그 사이 온 다른 답과 순서를 알 수 없으면
  // 한 번 더 묻는다. 그래도 알 수 없으면 "unordered" 이고, 호출자는 다시 시도할 수 있는 오류로 끝낸다.
  async function askNamed<T extends { fullName: string }>(repoId: number, ask: () => Promise<T>): Promise<T & { adopted: AdoptNameResult; nameMark: number }> {
    for (let retried = false; ; retried = true) {
      const mark = store.nameMark();
      const answer = await ask();
      const adopted = store.adoptName(repoId, answer.fullName, mark);
      if (adopted !== "unordered" || retried) return { ...answer, adopted, nameMark: store.nameMark() };
    }
  }

  const resolveNamed = (gh: GitHubApi, repo: Repository, ref: string) => askNamed(repo.id, () => gh.resolve(repo, ref));

  // 웹훅이 알려 온 이름 변경을 GitHub 에 확인한다. 요청은 DB 에 남아 있으므로 실패하거나 프로세스가 멈춰도 틱이 다시 묻는다.
  function kickNames(): void {
    if (!github) return;
    const gh = github;
    nameAgain = true;
    if (naming) return;
    naming = (async () => {
      while (nameAgain && !stopping) {
        nameAgain = false;
        for (let row = store.nextNameCheck(); row && !stopping; row = store.nextNameCheck()) {
          const repo = toRepository(row);
          try {
            const { adopted } = await askNamed(repo.id, () => gh.currentName(repo));
            if (adopted === "unordered") store.nameCheckFailed(repo.id);
          } catch (error) {
            store.nameCheckFailed(repo.id);
            log(`repository ${repo.id} name check failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    })().catch(() => {
      log("name check stopped: database error");
    }).finally(() => {
      naming = null;
    });
  }

  // 커밋의 워크플로를 읽어 작업마다 실행을 만든다. 읽지 못하면 계획이 DB 에 남아 틱이 다시 한다.
  function kickPlans(): void {
    if (!github || !store.checkRuns) return;
    const gh = github;
    planAgain = true;
    if (planning) return;
    planning = (async () => {
      while (planAgain && !stopping) {
        planAgain = false;
        for (let next = paused() ? null : store.plans.claim(); next && !stopping; next = paused() ? null : store.plans.claim()) {
          const { plan, repo } = next;
          try {
            store.plans.read(plan, repo, await gh.commitFiles(repo, plan.sha, plan.pr));
          } catch (error) {
            store.plans.failed(plan, error instanceof GitHubError ? error.message : "its workflows could not be planned");
            log(`commit plan ${plan.id} could not read ${repo.fullName}@${plan.sha}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    })().catch((error) => {
      log(`commit plans stopped: ${error instanceof Error ? `${error.name}: ${error.message}` : "unknown error"}`);
    }).finally(() => {
      planning = null;
    });
  }

  function repoView(repo: Repository, enabled: Set<number>, privateAllowed = false) {
    return {
      id: repo.id,
      fullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
      approved: store.isApprovable(repo.fullName),
      enabled: enabled.has(repo.id),
      ...(repo.private ? { private: true, privateAllowed } : {}),
      pushedAt: repo.pushedAt,
    };
  }

  // 콘솔의 조직 카드. OpenCI 앱이 설치된 계정에, 이 사용자가 러너 앱만 설치한 계정을 더한다.
  function accountViews(accounts: Account[], userId: number) {
    const settings = (login: string, org: boolean, id: number) =>
      `https://github.com/${org ? `organizations/${login}/` : ""}settings/installations/${id}`;
    const installs = new Map(jit.installs(userId, accounts.map((account) => account.login)).map((install) => [install.org.toLowerCase(), install]));
    const view = (login: string, org: boolean, app: Account | null) => {
      const runners = installs.get(login.toLowerCase());
      return {
        login,
        org,
        suspended: app?.suspended ?? false,
        appUrl: app ? settings(login, org, app.installationId) : null,
        runners: runners !== undefined,
        runnersUrl: runners?.owned ? settings(login, !runners.personal, runners.id) : null,
      };
    };
    const seen = new Set(accounts.map((account) => account.login.toLowerCase()));
    return [
      ...accounts.map((account) => view(account.login, account.org, account)),
      ...[...installs.values()].filter((install) => install.owned && !seen.has(install.org.toLowerCase())).map((install) => view(install.org, !install.personal, null)),
    ];
  }

  const MAX_BROWSER_COOKIES = 4;

  // 브라우저를 구분하는 무작위 값은 쿠키 이름에 둔다. 첫 로그인 두 개가 엇갈려 값이 둘 생겨도 서로 덮어쓰지 않고 함께 온다.
  function browserIds(req: Request): string[] {
    return [...readCookies(req).keys()].flatMap((name) => BROWSER_COOKIE.exec(name)?.[1] ?? []).slice(0, MAX_BROWSER_COOKIES);
  }

  // 같은 브라우저가 로그인을 새로 시작하거나 이어 가거나, 로그아웃하거나 계정을 지우면 아직 끝나지 않은 이전 로그인은 세션을 만들지 않는다.
  function replaceLogins(browsers: string[]): void {
    for (const flight of loginsInFlight) if (flight.browsers.some((id) => browsers.includes(id))) flight.replaced = true;
  }

  async function authStart(req: Request, url: URL): Promise<Response> {
    const gh = api();
    const lang = url.searchParams.get("lang");
    const locale = lang === null ? LOCALES[0] : LOCALES.find(({ code }) => code === lang);
    if (!locale) throw new HttpError(400, `lang must be one of ${LOCALES.map(({ code }) => code).join(", ")}`);
    const requested = url.searchParams.get("next");
    if (requested !== null && (requested.length > 200 || !NEXT_PATH.test(requested))) {
      throw new HttpError(400, "next must be a local /app path");
    }
    const { state, verifier } = pendings.start(requested ?? `${locale.home}app/`);
    const known = browserIds(req);
    replaceLogins(known);
    const browsers = known.length ? known : [randomToken()];
    // 이 로그인이 만들 세션보다 먼저 사라지지 않게 한다.
    const browserAge = Math.floor(config.sessionTtlMs / 1000) + 600;
    return redirect(gh.authorizeUrl(state, verifier), [cookie(OAUTH_COOKIE, state, 600), ...browsers.map((id) => cookie(`__Host-openci_browser_${id}`, "1", browserAge))]);
  }

  async function authCallback(req: Request, url: URL): Promise<Response> {
    const gh = api();
    const clear = cookie(OAUTH_COOKIE, "", 0);
    const state = url.searchParams.get("state") ?? "";
    const bound = readCookies(req).get(OAUTH_COOKIE);
    const flight = { revoked: new Set<string>(), browsers: browserIds(req), replaced: false };
    let nextBase = "/app/";
    const fail = (code: string) => {
      // 새로 시작한 로그인이 있으면 그 쿠키를 지우지 않는다.
      return redirect(`${nextBase}${nextBase.includes("?") ? "&" : "?"}login_error=${code}`, flight.replaced ? [] : [clear]);
    };
    if (!bound || !state || !sameSecret(bound, state)) return fail("state");
    const pending = pendings.take(state);
    if (!pending) return fail("state");
    nextBase = pending.next;
    const code = url.searchParams.get("code") ?? "";
    if (url.searchParams.has("error") || !code || code.length > 512) return fail("denied");

    let login: { email: string; token: string; githubId: number };
    for (const call of revokesInFlight) flight.revoked.add(call.token);
    replaceLogins(flight.browsers);
    loginsInFlight.add(flight);
    try {
      login = await gh.login(code, pending.verifier, (token) => discardLoginToken(token, flight.replaced));
    } catch (error) {
      log(`github login failed: ${error instanceof Error ? error.message : String(error)}`);
      return fail("failed");
    } finally {
      loginsInFlight.delete(flight);
    }
    if (flight.revoked.has(login.token)) {
      log("github login failed: its token is being revoked");
      return fail("failed");
    }
    if (flight.replaced) {
      await discardLoginToken(login.token, true);
      return fail("failed");
    }
    const email = login.email.trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      await discardLoginToken(login.token);
      return fail("failed");
    }
    let retired: string[] = [];
    const created = deps.db.transaction(() => {
      const made = sessions.create(store.upsertUser(email, login.githubId), email, login.token, flight.browsers[0]);
      // 같은 토큰이 폐기를 기다리고 있었다면 이제 이 세션이 쓴다. 재시도가 살아 있는 세션을 끊지 않게 한다.
      if (made) {
        revocations.done(login.token);
        // 이 브라우저의 쿠키가 새 세션으로 바뀌므로 이전 세션은 여기서 끝낸다(#512). 다른 기기의 세션은 그대로 둔다.
        retired = releaseTokens(sessions.endBrowser({ sids: [...sidCookies(req).values()], browsers: flight.browsers, keep: made.sid }), 0);
      }
      return made;
    }).immediate();
    for (const token of retired) reposCache.invalidate(tokenCacheKey(token));
    if (!created) {
      await discardLoginToken(login.token);
      return fail("busy");
    }
    kickRevokes();
    const maxAge = Math.floor(config.sessionTtlMs / 1000);
    return redirect(pending.next, [clear, cookie(`${SID_COOKIE}_${randomToken(6)}`, created.sid, maxAge), ...clearSidCookies(req)]);
  }

  async function me(req: Request): Promise<Response> {
    const found = currentSession(req);
    const body: Json = {
      ready: github !== null,
      loggedIn: !!found,
      workerOnline: config.sponsorOnly
        ? workerOnlineCache.getSync("online", cacheTtl.workerOnline, () => hasActiveSponsorRun(deps.db, now()))
        : workerSeen > 0 && now() - workerSeen < WORKER_ONLINE_MS,
      publicRepos: config.publicRepos,
      paused: paused(),
    };
    if (github) body.installUrl = github.installUrl(randomToken(12));
    else body.error = "OpenCI is not configured yet";
    if (deps.runners) body.runnersUrl = deps.runners.installUrl();
    if (deps.personalRunners) body.personalRunnersUrl = deps.personalRunners.installUrl();
    if (found) {
      // 다른 계정이 이 이메일을 새로 인증했으면 다음 로그인까지 이메일이 없다(store.ts upsertUser).
      if (!found.session.email.startsWith("moved ")) body.email = found.session.email;
      body.csrf = found.session.csrf;
      body.credits = store.credit(found.session.userId);
    }
    return respond(200, body);
  }

  async function logout(req: Request): Promise<Response> {
    requireOrigin(req);
    if (currentSession(req)) requireSession(req, true);
    // 보관과 삭제는 함께 커밋되거나 함께 취소된다. 토큰이 어디에도 없는 순간이 없다.
    // 쿠키의 세션이 이미 끝났어도, 다시 로그인한 응답이 아직 닿지 않은 이 브라우저의 새 세션이 있으면 함께 끝낸다(#512).
    const unused = deps.db.transaction(() => releaseTokens(sessions.endBrowser({ sids: [...sidCookies(req).values()], browsers: browserIds(req) }))).immediate();
    for (const token of unused) reposCache.invalidate(tokenCacheKey(token));
    replaceLogins(browserIds(req));
    const revoked = !(await Promise.all(unused.map((token) => revokeStored(token)))).includes(false);
    const body = revoked ? { ok: true } : { ok: true, revocation: "pending", message: REVOKE_PENDING_MESSAGE };
    return respond(200, body, clearSidCookies(req).map((line) => ["set-cookie", line] as [string, string]));
  }

  async function deleteAccount(req: Request): Promise<Response> {
    const { session } = requireSession(req, true);
    const tokens = deps.db.transaction(() => {
      // 응답이 이 브라우저의 세션 쿠키를 모두 지우므로 그 세션들도 함께 끝낸다.
      const held = [...sessions.userTokens(session.userId), ...sessions.endBrowser({ sids: [...sidCookies(req).values()], browsers: browserIds(req) })];
      store.deleteUser(session.userId);
      return releaseTokens(held);
    }).immediate();
    for (const token of tokens) reposCache.invalidate(tokenCacheKey(token));
    replaceLogins(browserIds(req));
    // 폐기를 모두 바로 시작한다. 하나씩 기다리면 그 사이 같은 토큰으로 로그인한 세션의 토큰을 폐기할 수 있다.
    const pending = (await Promise.all(tokens.map((token) => revokeStored(token)))).includes(false);
    kick();
    const body = pending ? { ok: true, revocation: "pending", message: REVOKE_PENDING_MESSAGE } : { ok: true };
    return respond(200, body, clearSidCookies(req).map((line) => ["set-cookie", line] as [string, string]));
  }

  async function listRepos(req: Request): Promise<Response> {
    const { session } = requireSession(req, false);
    const accounts = await viaGitHub(
      reposCache.getOrLoad(tokenCacheKey(session.token), cacheTtl.repos, () => api().accounts(session.token)),
    );
    const enabled = store.enabledRepoIds();
    const installs = new Map(jit.installs(session.userId, accounts.map((a) => a.login)).map((install) => [install.org.toLowerCase(), install.id]));
    const allowed = (repo: Repository) => {
      const install = installs.get(repo.fullName.split("/")[0]!.toLowerCase());
      return jit.hasConsent(repo.id) || install !== undefined && jit.allowsPrivate(repo.id, install);
    };
    return respond(200, {
      repos: accounts.flatMap((account) => account.repositories.map((repo) => repoView(repo, enabled, allowed(repo)))),
      accounts: accountViews(accounts, session.userId),
    });
  }

  // 비공개 저장소의 runs-on job 을 받을지. 앱을 누가 설치했는지와 관계없이 지금 admin 인 사람만 정한다.
  async function setPrivateRuns(req: Request): Promise<Response> {
    const { session } = requireSession(req, true);
    const { repo: name, allow } = await readJson(req, 1024, ["repo", "allow"]);
    if (typeof name !== "string" || !REPO_FULL_NAME.test(name)) throw new HttpError(400, "repo must be owner/name");
    if (typeof allow !== "boolean") throw new HttpError(400, "allow must be true or false");
    const githubId = store.githubId(session.userId);
    if (githubId === null) throw new HttpError(401, "Sign in required");
    const owner = name.split("/")[0]!.toLowerCase();
    if (!consentsByAccount.allow(githubId) || !refusedByOwner.allow(owner)) throw new HttpError(429, "Too many attempts; try again in an hour");
    const askedAt = now();
    let found: InstalledRepository | null = null;
    try {
      for (const app of [deps.runners, deps.personalRunners]) found ??= app ? await viaGitHub(app.adminRepository(name, githubId)) : null;
    } finally {
      if (found) refusedByOwner.forgive(owner);
      else await wait(CONSENT_REFUSAL_STEP_MS - (now() - askedAt) % CONSENT_REFUSAL_STEP_MS);
    }
    if (!found) throw new HttpError(404, "OpenCI Runners is not installed on this repository, or you are not an admin of it");
    // GitHub 을 기다리는 동안 로그아웃하거나 계정을 지웠을 수 있다.
    if (currentSession(req)?.session.userId !== session.userId || store.githubId(session.userId) !== githubId) throw new HttpError(401, "Sign in required");
    if (allow) jit.allowPrivate(found.id, found.installationId, githubId);
    else jit.withdrawPrivate(found.id, found.installationId, githubId, found.private);
    kick();
    return respond(200, { id: found.id, fullName: found.fullName, allowed: allow });
  }

  async function enableRepo(req: Request): Promise<Response> {
    const { session } = requireSession(req, true);
    requireCheckRuns();
    const body = await readJson(req, 1024, ["repoId"]);
    requireSubmitSlot(session.userId);
    const revocationSeq = store.revocationSeq();
    const repo = await approvedAdminRepo(session, body.repoId);
    if (!isPositiveInt(repo.installationId)) throw new HttpError(409, "Install the GitHub App on this repository first");
    // resolve 와 목록을 물은 동안 다른 이름의 답이 없었을 때만 켠다. 두 답이 서로 달라도 마찬가지로 둘 다 한 번 더 묻는다(#493).
    for (let retried = false; ; retried = true) {
      const mark = store.nameMark();
      const resolved = await viaGitHub(api().resolve(repo, repo.defaultBranch));
      // GitHub 응답을 기다리는 동안 계정이 삭제되거나 철회 웹훅이 저장소·설치를 닫았을 수 있다. 세션을 다시 확인하고,
      // 활성화 트랜잭션 안에서도 계정 존재를 다시 확인해 enabled_by FK 오류(500)를 내지 않는다.
      const current = currentSession(req);
      if (!current || current.session.userId !== session.userId) throw new HttpError(401, "Sign in required");
      // GitHub 응답을 기다리는 동안 저장소가 이전되었거나 관리자에서 빠졌을 수 있다: 사용자 토큰 목록으로 관리자임을 다시 확인한다.
      const liveRepo = await adminRepo(session, body.repoId);
      // 이 조회를 기다리는 동안에도 계정이 삭제되고 그 rowid 가 새 계정에 재사용될 수 있다. 마지막 대기 뒤에 세션을 다시 확인한다.
      const confirmed = currentSession(req);
      if (!confirmed || confirmed.session.userId !== session.userId) throw new HttpError(401, "Sign in required");
      const enabled = store.enableRepo(liveRepo, session.userId, revocationSeq, mark);
      if (enabled === "user-missing") throw new HttpError(401, "Sign in required");
      if (enabled === "revoked") throw new HttpError(409, "The repository or its installation was revoked while enabling it");
      if (enabled === "rejected") throw new HttpError(403, "This repository is not approved by the operator");
      if (enabled === "enabled") return respond(200, { repo: repoView(liveRepo, new Set([liveRepo.id])) });
      if (retried) throw new HttpError(409, "Repository name changed while enabling it; try again");
    }
  }

  async function createRun(req: Request): Promise<Response> {
    const { session } = requireSession(req, true);
    requireCheckRuns();
    const body = await readJson(req, 1024, ["repoId"]);
    requireRunning();
    requireSubmitSlot(session.userId);
    const repo = await approvedAdminRepo(session, body.repoId);
    if (store.getRepo(repo.id)?.enabled !== 1) throw new HttpError(409, "Enable this repository first");
    // 목록의 이름은 저장하지 않는다. resolve 가 실패하면 저장된 이름이 그대로 남아야 한다(#494).
    store.updateInstallation(repo.id, repo.installationId, repo.defaultBranch);
    const { sha, adopted, nameMark } = await viaGitHub(resolveNamed(api(), repo, repo.defaultBranch));
    // 운영자가 GitHub 응답을 기다리는 동안 정지 파일을 만들었을 수 있다.
    requireRunning();
    if (!SHA.test(sha)) throw new HttpError(502, "GitHub returned an invalid commit");
    // The account may be deleted while GitHub resolves the ref; revalidate the session before enqueueing.
    const current = requireSession(req, true);
    if (current.session.userId !== session.userId) throw new HttpError(401, "Sign in required");
    if (adopted === "rejected") throw new HttpError(403, "This repository is not approved by the operator");
    if (adopted === "unordered") throw new HttpError(409, "Repository name changed while starting the run; try again");
    const result = store.enqueue({ repo: store.getRepo(repo.id)!, sha, ref: repo.defaultBranch, pr: null, userId: session.userId, nameMark });
    if (!result.ok) throw new HttpError(result.reason === "debt" ? 402 : ["disabled", "conflict", "renamed"].includes(result.reason) ? 409 : 429, result.message);
    kick();
    return respond(result.created ? 201 : 200, { run: result.run });
  }

  async function createApiRun(req: Request, auth: { userId: number; tokenId: number }): Promise<Response> {
    requireCheckRuns();
    const body = await readObject(req, MAX_API_BODY_BYTES);
    requireRunning();
    const unknown = Object.keys(body).find((key) => !API_RUN_KEYS.includes(key));
    if (unknown) throw new HttpError(400, `Unknown field: ${unknown}`);
    const { repo: name, sha, branch, command } = body;
    if (typeof name !== "string" || !REPO_FULL_NAME.test(name)) throw new HttpError(400, "repo must be owner/name");
    if (sha !== undefined && (typeof sha !== "string" || !SHA.test(sha.toLowerCase()))) throw new HttpError(400, "sha must be 40 hex characters");
    if (branch !== undefined && (typeof branch !== "string" || !isValidRef(branch))) throw new HttpError(400, "branch is not a valid branch name");
    if (sha !== undefined && branch !== undefined) throw new HttpError(400, "Give sha or branch, not both");
    if (command !== undefined && (typeof command !== "string" || Buffer.byteLength(command) > MAX_COMMAND_BYTES)) {
      throw new HttpError(400, `command must be a string of at most ${MAX_COMMAND_BYTES} bytes`);
    }
    if (typeof command === "string" && command.includes("\0")) throw new HttpError(400, "command must not contain NUL");
    requireSubmitSlot(auth.userId);
    // 비활성 옛 행이 같은 이름으로 남아 있을 수 있으므로 이름만이 아니라 요청자가 켠 활성 행을 고른다(#417).
    const row = store.getRepoByName(name, auth.userId);
    if (!store.isApproved(row) || row.enabled_by !== auth.userId) throw new HttpError(403, "This repository is not enabled by you");
    const ref = typeof sha === "string" ? sha.toLowerCase() : typeof branch === "string" ? branch : row.default_branch;
    const resolved = await viaGitHub(resolveNamed(api(), toRepository(row), ref));
    // 운영자가 GitHub 응답을 기다리는 동안 정지 파일을 만들었을 수 있다.
    requireRunning();
    if (!SHA.test(resolved.sha)) throw new HttpError(502, "GitHub returned an invalid commit");
    // The owner and token may be deleted and their rowids reused while GitHub resolves the ref; re-authenticate before enqueueing.
    const current = apiTokens.authenticate(req.headers.get("authorization") ?? "");
    if (!current || current.userId !== auth.userId || current.tokenId !== auth.tokenId) {
      throw new HttpError(401, "Invalid API token");
    }
    // GitHub 응답을 기다리는 동안 다른 관리자가 저장소 이름을 바꾸거나 다시 활성화했을 수 있다.
    // 오래된 스냅샷 대신 현재 행을 다시 읽어 소유권을 확인하고 그 이름으로 큐잉한다.
    const liveRepo = store.getRepo(row.id);
    if (!liveRepo || liveRepo.enabled !== 1) throw new HttpError(403, "This repository is disabled");
    if (liveRepo.enabled_by !== auth.userId) throw new HttpError(403, "This repository is not enabled by you");
    if (resolved.adopted === "rejected") throw new HttpError(403, "This repository is not approved by the operator");
    if (resolved.adopted === "unordered") throw new HttpError(409, "Repository name changed while starting the run; try again");
    const result = store.enqueue({
      repo: store.getRepo(row.id)!,
      sha: resolved.sha,
      ref: typeof sha === "string" ? null : ref,
      pr: null,
      userId: auth.userId,
      command: command?.trim() ? command : null,
      nameMark: resolved.nameMark,
    });
    if (!result.ok) throw new HttpError(result.reason === "debt" ? 402 : result.reason === "conflict" || result.reason === "renamed" ? 409 : result.reason === "disabled" ? 403 : 429, result.message);
    kick();
    return respond(result.created ? 201 : 200, { id: result.run.id, url: `${config.origin}/app/runs/${result.run.id}` });
  }

  function showApiRun(auth: { userId: number }, id: string): Response {
    const run = RUN_ID.test(id) ? store.get(id, auth.userId) : undefined;
    if (!run) throw new HttpError(404, "Run not found");
    return respond(200, {
      status: run.status,
      exitCode: run.status === "passed" ? 0 : null,
      log: run.log ?? "",
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      ...(run.noTests ? { noTests: true } : {}),
    });
  }

  function listTokens(req: Request): Response {
    const { session } = requireSession(req, false);
    return respond(200, { tokens: apiTokens.list(session.userId) });
  }

  async function createToken(req: Request): Promise<Response> {
    const { session } = requireSession(req, true);
    const body = await readObject(req, 1024);
    // 본문을 기다리는 동안 계정이 삭제되었을 수 있다. 세션을 다시 확인하고, 토큰 생성은 계정 확인과 한 트랜잭션으로 한다.
    if (!currentSession(req)) throw new HttpError(401, "Sign in required");
    const unknown = Object.keys(body).find((key) => key !== "name");
    if (unknown) throw new HttpError(400, `Unknown field: ${unknown}`);
    const name = body.name ?? "";
    if (typeof name !== "string" || name.trim().length > MAX_TOKEN_NAME) throw new HttpError(400, `name must be at most ${MAX_TOKEN_NAME} characters`);
    const created = apiTokens.create(session.userId, name.trim());
    if (!created.ok) {
      if (created.reason === "user-missing") throw new HttpError(401, "Sign in required");
      throw new HttpError(409, `You can have at most ${MAX_ACTIVE_TOKENS} API tokens; revoke one first`);
    }
    return respond(201, { token: created.token, ...created.info });
  }

  function revokeToken(req: Request, id: string): Response {
    const { session } = requireSession(req, true);
    if (!apiTokens.revoke(session.userId, Number(id))) throw new HttpError(404, "Token not found");
    return respond(200, { ok: true });
  }

  function listRuns(req: Request): Response {
    const { session } = requireSession(req, false);
    return respond(200, { runs: decorateRuns(deps.db, store.list(session.userId), now()) });
  }

  function showRun(req: Request, id: string): Response {
    const { session } = requireSession(req, false);
    const run = RUN_ID.test(id) ? store.get(id, session.userId) : undefined;
    if (!run) throw new HttpError(404, "Run not found");
    return respond(200, { run: decorateRuns(deps.db, [run], now())[0] });
  }

  function webhook(req: Request): Promise<Response> {
    const gh = api();
    return receive(req, gh.verifyWebhook.bind(gh), (event) => event === "pull_request" || REVOCATION_EVENTS.has(event),
      (event, payload, delivery) => (event === "pull_request" ? handlePullRequest(gh, payload, delivery).finally(kickNames) : applyOnce(delivery, () => handleRevocation(event, payload))));
  }

  // 러너 앱(조직용 OpenCI Runners, 개인 계정용 앱)의 웹훅은 앱마다 다른 비밀값으로 서명을 확인하고, 맞는 앱이 계정 종류를 정한다. 둘 다 설정이 없으면 이 경로는 없는 것이다.
  function runnersWebhook(req: Request): Promise<Response> {
    const { runners, personalRunners } = deps;
    if (!runners && !personalRunners) throw new HttpError(404, "Not found");
    let personal = false;
    const verify = (raw: string, signature: string) => {
      personal = personalRunners?.verifyWebhook(raw, signature) ?? false;
      return personal || (runners?.verifyWebhook(raw, signature) ?? false);
    };
    return receive(
      req,
      verify,
      (event) => event === "workflow_job" || event === "installation" || event === "repository" || event === "installation_repositories",
      (event, payload, delivery) => {
        const targetApp = personal ? personalRunners : runners;
        if (event === "installation") {
          const body = isObject(payload) ? payload : {};
          const inst = isObject(body.installation) ? body.installation : {};
          // 서명 검증된 삭제/정지/권한변경/정지해제 웹훅이면 DB 커밋 실패 여부와 무관하게 인메모리 설치 토큰 캐시를 즉시 무효화한다.
          if ((body.action === "deleted" || body.action === "suspend" || body.action === "unsuspend" || body.action === "new_permissions_accepted") && isPositiveInt(inst.id)) {
            if (targetApp && "invalidateInstallation" in targetApp && typeof targetApp.invalidateInstallation === "function") {
              (targetApp.invalidateInstallation as (id: number) => void)(inst.id);
            }
          }
          return applyOnce(delivery, () => jit.installation(payload, personal));
        }
        if (event === "workflow_job") {
          const isPrivJob = isObject(payload) && isObject(payload.repository) && payload.repository.private === true;
          const res = applyOnce(delivery, () => jit.webhook(payload, delivery, personal));
          if (isPrivJob) activityCache.clear();
          return res;
        }
        // DB 커밋 실패와 무관하게 서명된 저장소 제거/삭제 웹훅에 해당하는 토큰 캐시를 applyOnce 이전에 무효화한다.
        const parsedLoss = parseRunnerRepoLoss(event, payload);
        if (parsedLoss && parsedLoss.installationId !== null && targetApp && "invalidateRepo" in targetApp && typeof targetApp.invalidateRepo === "function") {
          const invRepo = targetApp.invalidateRepo.bind(targetApp) as (installationId: number, repoId: number) => void;
          for (const repo of parsedLoss.affected) invRepo(parsedLoss.installationId, repo.id);
        }
        let targets: { installationId: number; repoId: number; fullName: string }[] = [];
        const result = applyOnce(delivery, () => {
          const handled = handleRunnerRepoLoss(parsedLoss, personal);
          targets = handled.targets;
          return handled.result;
        });
        if (!personal && runners && "removeRepoFromGroup" in runners && typeof runners.removeRepoFromGroup === "function") {
          const remove = runners.removeRepoFromGroup.bind(runners) as (target: { installationId: number; repoId: number; fullName: string }) => Promise<void>;
          for (const target of targets) {
            const task = remove(target)
              .catch((error) => log(`runner group cleanup failed for ${target.fullName}: ${error instanceof Error ? error.message : String(error)}`))
              .finally(() => { groupCleanups.delete(task); });
            groupCleanups.add(task);
          }
        }
        return result;
      },
    );
  }

  function parseRunnerRepoLoss(event: string, payload: unknown): {
    kind: "removed" | "privatized" | "publicized";
    installationId: number | null;
    repoId?: number;
    affected: { id: number; fullName: string | null }[];
  } | null {
    const body = isObject(payload) ? payload : {};
    const installation = isObject(body.installation) ? body.installation : {};
    const installationId = isPositiveInt(installation.id) ? installation.id : null;
    const affected: { id: number; fullName: string | null }[] = [];
    if (event === "repository" && String(body.action) === "privatized" && isObject(body.repository) && isPositiveInt(body.repository.id)) {
      return { kind: "privatized", installationId, repoId: body.repository.id, affected };
    }
    if (event === "repository" && String(body.action) === "publicized" && isObject(body.repository) && isPositiveInt(body.repository.id)) {
      return { kind: "publicized", installationId, repoId: body.repository.id, affected };
    }
    if (event === "repository" && RUNNER_REPO_LOST_ACTIONS.has(String(body.action)) && isObject(body.repository) && isPositiveInt(body.repository.id)) {
      const fullName = typeof body.repository.full_name === "string" && REPO_FULL_NAME.test(body.repository.full_name) ? body.repository.full_name : null;
      affected.push({ id: body.repository.id, fullName });
      return { kind: "removed", installationId, affected };
    }
    if (event === "installation_repositories" && body.action === "removed" && Array.isArray(body.repositories_removed)) {
      for (const item of body.repositories_removed) {
        if (isObject(item) && isPositiveInt(item.id)) {
          const fullName = typeof item.full_name === "string" && REPO_FULL_NAME.test(item.full_name) ? item.full_name : null;
          affected.push({ id: item.id, fullName });
        }
      }
      return { kind: "removed", installationId, affected };
    }
    return null;
  }

  function handleRunnerRepoLoss(parsed: ReturnType<typeof parseRunnerRepoLoss>, personal = false): {
    result: Json;
    targets: { installationId: number; repoId: number; fullName: string }[];
  } {
    if (!parsed) return { result: { ignored: "action" }, targets: [] };
    if (parsed.kind === "privatized" && parsed.repoId !== undefined) {
      reposCache.clear();
      activityCache.clear();
      markRepoPrivate(parsed.repoId);
      return { result: { privatized: true }, targets: [] };
    }
    if (parsed.kind === "publicized" && parsed.repoId !== undefined) {
      reposCache.clear();
      activityCache.clear();
      return { result: { publicized: true }, targets: [] };
    }
    const { installationId, affected } = parsed;
    const reason = "The repository is no longer available to OpenCI Runners.";
    const targets: { installationId: number; repoId: number; fullName: string }[] = [];
    const personalFlag = personal ? 1 : 0;
    for (const repo of affected) {
      const active = installationId !== null
        ? deps.db
            .query<{ id: string; status: string }, [number, number, number]>(
              "SELECT id, status FROM runs WHERE source = 'jit' AND gh_personal = ? AND status IN ('queued', 'running') AND repo_id = ? AND gh_install = ?",
            )
            .all(personalFlag, repo.id, installationId)
        : deps.db
            .query<{ id: string; status: string }, [number, number]>(
              "SELECT id, status FROM runs WHERE source = 'jit' AND gh_personal = ? AND status IN ('queued', 'running') AND repo_id = ?",
            )
            .all(personalFlag, repo.id);
      for (const run of active) jit.close(run.id, "cancelled", reason, run.status === "queued" ? "unstarted" : null);
      if (installationId !== null && !personal && repo.fullName) {
        targets.push({ installationId, repoId: repo.id, fullName: repo.fullName });
      }
    }
    return { result: { removed: true }, targets };
  }

  // 처리와 완료 기록을 함께 커밋한다. 그 사이에 멈추면 둘 다 없던 일이 되고, 재전송이 이미 적용한 해지를 다시 적용하지 않는다(#526).
  function applyOnce(delivery: string, apply: () => Json): Json {
    const result = deps.db.transaction(() => {
      const applied = apply();
      store.completeDelivery(delivery);
      return applied;
    }).immediate();
    kick();
    return result;
  }

  async function receive(
    req: Request,
    verify: (raw: string, signature: string) => boolean,
    accepts: (event: string) => boolean,
    handle: (event: string, payload: unknown, delivery: string) => Promise<Json> | Json,
  ): Promise<Response> {
    const raw = await readText(req, MAX_BODY_BYTES);
    const signature = req.headers.get("x-hub-signature-256");
    if (!signature || !verify(raw, signature)) throw new HttpError(401, "Invalid webhook signature");
    const event = req.headers.get("x-github-event") ?? "";
    const delivery = req.headers.get("x-github-delivery") ?? "";
    if (!DELIVERY_ID.test(delivery)) throw new HttpError(400, "Missing delivery id");
    if (event === "ping") return respond(200, { ok: true });
    if (!accepts(event)) return respond(200, { ignored: "event" });

    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new HttpError(400, "Body must be valid JSON");
    }
    const claim = store.claimDelivery(delivery);
    if (claim === "duplicate") return respond(200, { duplicate: true });
    if (claim === "inflight") {
      return respond(503, { error: "Webhook delivery is already in progress; redeliver later" });
    }
    try {
      const result = await handle(event, payload, delivery);
      store.completeDelivery(delivery);
      return respond(200, result);
    } catch (error) {
      store.releaseDelivery(delivery);
      log(`webhook ${delivery} failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new HttpError(502, "Webhook processing failed; redeliver later");
    }
  }

  // 서명된 설치 철회·저장소 비공개/삭제 이벤트: 활성화를 풀고 진행 중 run 을 취소한다.
  function handleRevocation(event: string, payload: unknown): Json {
    const body = isObject(payload) ? payload : {};
    const action = String(body.action ?? "");
    const installation = isObject(body.installation) ? body.installation : {};
    const repository = isObject(body.repository) ? body.repository : {};
    if (event === "installation" && (action === "deleted" || action === "suspend") && isPositiveInt(installation.id)) {
      reposCache.clear();
      activityCache.clear();
      store.disableInstallation(installation.id);
    } else if (event === "installation_repositories" && action === "removed" && Array.isArray(body.repositories_removed)) {
      reposCache.clear();
      activityCache.clear();
      store.disableRepos(body.repositories_removed.flatMap((item) => (isObject(item) && isPositiveInt(item.id) ? [item.id] : [])));
    } else if (event === "repository" && REPO_LOST_ACTIONS.has(action) && isPositiveInt(repository.id)) {
      reposCache.clear();
      activityCache.clear();
      if (action === "privatized") markRepoPrivate(repository.id);
      store.disableRepos([repository.id], action === "privatized");
    } else if (event === "repository" && action === "publicized" && isPositiveInt(repository.id)) {
      reposCache.clear();
      activityCache.clear();
      return { publicized: true };
    } else if (event === "github_app_authorization" && action === "revoked") {
      reposCache.clear();
      return { revoked: true };
    } else {
      // 설치 생성·정지해제·권한변경·저장소 추가/공개/이름변경 시 /api/repos 캐시가 최대 45초 낡아 보이지 않도록 즉시 비운다.
      if (
        (event === "installation" && (action === "created" || action === "unsuspend" || action === "new_permissions_accepted"))
        || (event === "installation_repositories" && action === "added")
        || (event === "repository" && (action === "publicized" || action === "renamed"))
      ) {
        reposCache.clear();
      }
      return { ignored: "action" };
    }
    return { disabled: true };
  }

  const githubTime = (value: unknown): number | null => {
    const at = typeof value === "string" ? Date.parse(value) : NaN;
    return Number.isNaN(at) ? null : at;
  };

  // GitHub 의 답이 지금까지 본 열림·닫힘보다 오래된 것이면 그 답 대신 본 것 중 가장 늦은 상태를 따른다(#525).
  async function readPull(gh: GitHubApi, repo: Repository, pr: number): Promise<PullRequestSnapshot> {
    const pull = await gh.pullRequest(repo, pr);
    if (pull.updatedAt === undefined) return pull;
    const seen = store.prTimes(repo.id, pr);
    const openedAt = seen.opened_at ?? 0;
    const closedAt = seen.closed_at ?? 0;
    if (pull.updatedAt >= Math.max(openedAt, closedAt)) {
      if (pull.state === "open") store.sawPrOpen(repo.id, pr, pull.updatedAt, pull.headSha);
      return pull;
    }
    return seen.opened_sha !== null && openedAt > closedAt ? { state: "open", headSha: seen.opened_sha } : { ...pull, state: "closed" };
  }

  async function handlePullRequest(gh: GitHubApi, payload: unknown, deliveryId: string): Promise<Json> {
    if (!isObject(payload)) return { ignored: "payload" };
    const { action, pull_request: pr, repository, installation } = payload;
    if (typeof action !== "string" || !isObject(pr) || !isObject(repository) || !isObject(installation)) {
      return { ignored: "payload" };
    }
    const repoId = repository.id;
    const fullName = repository.full_name;
    if (!isPositiveInt(repoId) || typeof fullName !== "string" || !isPositiveInt(pr.number)) return { ignored: "payload" };
    let row = store.getRepo(repoId);
    if (!row) return { ignored: "repository" };
    // 저장된 것과 다른 허용된 이름을 들으면 확인을 요청해 둔다. 이 전달이 어떻게 끝나든 이름 변경을 놓치지 않는다.
    // 어느 쪽이 지금 이름인지는 payload 가 아니라 GitHub 의 답이 정한다(늦게 온 옛 이름일 수 있다, #489).
    const nameAllowed = REPO_FULL_NAME.test(fullName) && store.isApprovable(fullName);
    if (nameAllowed && store.isApproved(row) && row.full_name.toLowerCase() !== fullName.toLowerCase()) store.requestNameCheck(repoId);
    // 웹훅은 순서가 바뀌어 올 수 있다. 열림과 닫힘의 순서는 도착 순서가 아니라 GitHub 이 적은 시각으로 정한다(#525).
    const openAt = pr.state === "open" ? githubTime(pr.updated_at) : null;
    const head = isObject(pr.head) ? pr.head : {};
    const headSha = typeof head.sha === "string" ? head.sha.toLowerCase() : "";
    if (openAt !== null && SHA.test(headSha)) store.sawPrOpen(repoId, pr.number, openAt, headSha);
    if (action === "closed") {
      // 저장소가 꺼진 동안 온 닫힘도 기록해야 다시 켠 뒤 늦게 끝나는 전달이 닫힌 PR 의 run 을 만들지 못한다(#471).
      // 저장소는 이름이 아니라 id 로 식별하므로 어떤 이름으로 온 닫힘이든 기록한다(#488).
      if (!store.cancelPr(repoId, pr.number, deliveryId, githubTime(pr.closed_at) ?? githubTime(pr.updated_at))) return { ignored: "reopened" };
      kick();
      return { cancelled: true };
    }
    if (!store.isApproved(row)) return { ignored: "repository" };
    // 허용 목록은 이름 기준이라 목록에 없는 이름으로 온 이벤트는 무시한다.
    if (!nameAllowed) return { ignored: "repository" };
    if (!PR_ACTIONS.has(action)) return { ignored: "action" };
    const base = isObject(pr.base) ? pr.base : {};
    const headRepo = isObject(head.repo) ? head.repo : {};
    const baseRepo = isObject(base.repo) ? base.repo : {};
    if (pr.state !== "open" || headRepo.id !== repoId || baseRepo.id !== repoId) return { ignored: "fork" };
    if (!SHA.test(headSha)) return { ignored: "payload" };
    const captured = store.capturePrGeneration(repoId, pr.number, action, openAt);
    if (captured === null) return { ignored: "closed" };
    let generation = captured.generation;
    const event = { action, baseRef: typeof base.ref === "string" ? base.ref : "", headRef: typeof head.ref === "string" ? head.ref : "" };

    if (isPositiveInt(installation.id)) {
      const branch = typeof repository.default_branch === "string" && repository.default_branch ? repository.default_branch : row.default_branch;
      store.updateInstallation(repoId, installation.id, branch);
      row = store.getRepo(repoId)!;
    }
    // 닫힌 PR 을 다시 여는 전달은 게이트를 열기 전에 GitHub 에서 실제 PR 상태를 확인한다.
    // 이 확인을 일찍 해야 paused·rate·unavailable·stale 로 200 을 돌려주며 끝나도 열린 PR 의
    // 게이트가 닫힌 채 남지 않는다. 저장소가 unavailable 이라 상태를 확인할 수 없으면 이 전달은
    // 재전달되지 않으므로 게이트를 닫아 두지 않는다(닫힌 PR 실행은 아래 현재 상태 확인이 막는다).
    let pull: PullRequestSnapshot | null = null;
    if (captured.reopen) {
      try {
        pull = await readPull(gh, toRepository(row), pr.number);
      } catch (error) {
        if (!(error instanceof RepoUnavailableError)) throw error;
      }
      if (pull?.state === "closed" || (pull === null && action !== "reopened")) return { ignored: "closed" };
      const reopened = store.reopenPrGate(repoId, pr.number, captured.generation);
      if (reopened === null) return { ignored: "closed" };
      generation = reopened;
      if (pull === null) return { ignored: "unavailable" };
    }
    if (paused()) return { ignored: "paused" };
    if (!repoSubmits.allow(repoId)) return { ignored: "rate" };
    const headRevision = store.allocateHeadRevision(repoId, pr.number, headSha);
    let sha: string;
    let adopted: AdoptNameResult;
    let nameMark: number;
    try {
      ({ sha, adopted, nameMark } = await resolveNamed(gh, toRepository(row), headSha));
    } catch (error) {
      if (error instanceof RepoUnavailableError) return { ignored: "unavailable" };
      // GitHub에 그 head 커밋이 없거나(422) 저장소가 비어 있음(409): 장애가 아니라 재전송해도 결과가 같으므로 재전송을 요청하지 않는다.
      if (error instanceof RefNotFoundError) return { ignored: "stale" };
      throw error;
    }
    // GitHub 응답을 기다리는 동안 운영자가 정지 파일을 만들었을 수 있다.
    if (paused()) return { ignored: "paused" };
    if (sha.toLowerCase() !== headSha) return { ignored: "stale" };
    if (adopted === "rejected") return { ignored: "repository" };
    // 전달을 완료로 남기면 재전송이 중복으로 버려져 run 이 영영 없어진다. 오류로 끝내 재전송을 받는다(#492).
    if (adopted === "unordered") throw new Error("repository name changed while resolving the pull request head");
    row = store.getRepo(repoId)!;
    if (pull === null) {
      try {
        pull = await readPull(gh, toRepository(row), pr.number);
      } catch (error) {
        if (error instanceof RepoUnavailableError) return { ignored: "unavailable" };
        throw error;
      }
    }
    // GitHub 응답을 기다리는 동안 운영자가 정지 파일을 만들었을 수 있다.
    if (paused()) return { ignored: "paused" };
    // GitHub 에서 PR 이 이미 닫혀 있으면 게이트를 다시 열지도, run 을 만들지도 않는다.
    // 오래된 웹훅 재전달이 나중의 닫힘을 덮어쓰지 못하게 한다.
    if (pull.state !== "open") return { ignored: "closed" };
    for (let rechecked = false; ; rechecked = true) {
      // GitHub 응답을 기다리는 동안 계정이 삭제되거나 다른 계정이 저장소를 다시 켰을 수 있다.
      // 최신 저장소 행을 다시 읽고, enqueue 트랜잭션 안에서도 현재 소유자를 다시 확인한다.
      const current = store.getRepo(repoId);
      if (!store.isApproved(current) || current.enabled_by === null) return { ignored: "repository" };
      const result = store.enqueue({ repo: current, sha: headSha, pr: pr.number, userId: current.enabled_by, generation, deliveryId, headRevision, prHeadSha: pull.headSha, nameMark, event });
      if (!result.ok && result.reason === "renamed" && !rechecked) {
        // PR 상태를 읽는 동안 다른 이름의 답이 왔다. 이름만 다시 묻는다.
        const repo = toRepository(current);
        try {
          ({ adopted, nameMark } = await askNamed(repoId, () => gh.currentName(repo)));
        } catch (error) {
          if (error instanceof RepoUnavailableError) return { ignored: "unavailable" };
          throw error;
        }
        if (paused()) return { ignored: "paused" };
        if (adopted === "rejected") return { ignored: "repository" };
        if (adopted === "ok") continue;
      }
      if (!result.ok && result.reason === "renamed") throw new Error("repository name changed while queueing the pull request head");
      kickPlans();
      kick();
      return result.ok ? { runId: result.run.id, created: result.created } : { ignored: result.reason === "disabled" ? "repository" : result.reason };
    }
  }

  async function internal(req: Request, name: string): Promise<Response> {
    requireWorker(req);
    if (name === "claim") {
      const scope = claimScope(await readObject(req, 1024));
      if (paused()) return new Response(null, { status: 204, headers: SECURITY_HEADERS });
      const job = store.claim(scope);
      kick();
      return job ? respond(200, job) : new Response(null, { status: 204, headers: SECURITY_HEADERS });
    }
    const body = name === "complete"
      ? await readJson(req, MAX_LOG_INPUT + 4096, ["id", "lease", "status", "log"])
      : await readJson(req, 2048, ["id", "lease"]);
    const { id, lease } = leaseFields(body);
    if (name === "release") {
      // 작업 전 반납은 정지 중에도 대기로 돌려둔다(실행 중이던 작업이 아니므로 취소하지 않는다).
      const result = store.release(id, lease);
      kick();
      return result === "ok" ? respond(200, { ok: true }) : respond(409, { error: "Lease is no longer valid" });
    }
    if (paused()) {
      store.cancelLeased(id, lease);
      kick();
      return respond(409, { error: "OpenCI is paused by the operator" });
    }
    if (name === "heartbeat") {
      return store.heartbeat(id, lease) === "ok" ? respond(200, { ok: true }) : respond(409, { error: "Lease is no longer valid" });
    }
    if (typeof body.status !== "string" || !WORKER_OUTCOMES.has(body.status)) throw new HttpError(400, "Invalid status");
    if (typeof body.log !== "string" || body.log.length > MAX_LOG_INPUT) throw new HttpError(400, "Invalid log");
    const result = store.complete(id, lease, body.status as WorkerOutcome, body.log);
    kick();
    return result === "ok" ? respond(200, { ok: true }) : respond(409, { error: "Lease is no longer valid" });
  }

  function leaseFields(body: Json): { id: string; lease: string } {
    const { id, lease } = body;
    if (typeof id !== "string" || !RUN_ID.test(id)) throw new HttpError(400, "Invalid id");
    if (typeof lease !== "string" || lease.length < 16 || lease.length > 128) throw new HttpError(400, "Invalid lease");
    return { id, lease };
  }

  // VPS 일회용 MicroVM 부팅 후 virtio-vsock 중계로 호출되는 지연 암호화 부트스트랩.
  // boot_token을 DB에서 원자적으로 1회 소비한 뒤 이 시점에 GitHub jitConfig를 발급하고, 게스트 임시 X25519 공개키로 암호화해 반환한다.
  async function vpsBootstrap(req: Request): Promise<Response> {
    const auth = authenticateVpsNode(req);
    requireRunning();
    if (!deps.runnerApps) throw new HttpError(503, "Runner apps are not configured");
    const body = await readJson(req, 4096, ["nodeId", "bootToken", "pubkey"]);
    const { nodeId, bootToken, pubkey } = body;
    if (typeof nodeId !== "string" || !nodeId.length || nodeId.length > 64) throw new HttpError(400, "Invalid nodeId");
    assertVpsNodeAuthorized(auth, nodeId);
    if (typeof bootToken !== "string" || !bootToken.length) throw new HttpError(400, "Invalid bootToken");
    if (!isValidX25519PublicKey(pubkey)) throw new HttpError(400, "Invalid X25519 pubkey");

    const consumed = vpsBootTokens.consumeAtomic(bootToken, nodeId);
    if (!consumed.ok) {
      throw new HttpError(consumed.reason === "reused" || consumed.reason === "expired" ? 410 : 401, `Boot token ${consumed.reason}`);
    }
    const row = deps.db.query<{
      id: string;
      repo: string;
      repo_id: number;
      status: string;
      runner_label: string | null;
      gh_install: number | null;
      gh_personal: number;
      gh_job_id: number | null;
      run_is_private: number;
      backend: string;
      vps_node: string | null;
      finished_at: number | null;
    }, [string]>(
      `SELECT r.id, r.repo, r.repo_id, r.status, r.runner_label, r.gh_install, r.gh_personal, r.gh_job_id,
              r.is_private AS run_is_private,
              o.backend, o.vps_node, o.finished_at
       FROM runs r JOIN sponsor_orders o ON o.run_id = r.id
       WHERE r.id = ? AND r.source = 'jit'`,
    ).get(consumed.runId);
    if (!row || row.status !== "queued" || row.backend !== "vps" || row.vps_node !== nodeId || row.finished_at !== null || row.gh_install === null || row.gh_job_id === null || !row.runner_label) {
      throw new HttpError(409, "Run is no longer eligible for bootstrap");
    }
    // 비공개 저장소는 관리자 private_ok 동의 없이 러너를 발급하지 않는다(C-4/B2).
    if (row.run_is_private === 1 && !jit.allowsPrivate(row.repo_id, row.gh_install)) {
      throw new HttpError(403, "Private repository consent is required");
    }
    const target = { installationId: row.gh_install, repoId: row.repo_id, fullName: row.repo, personal: row.gh_personal === 1 };
    // 웹훅 미도착/개인 계정 설치에서도 실시간 GitHub 저장소 가시성과 job 상태를 직접 확인한다(B2).
    let flow: Awaited<ReturnType<RunnerApps["job"]>>;
    try {
      flow = await deps.runnerApps.job(target, row.gh_job_id);
    } catch (error) {
      if (error instanceof RepoUnavailableError) throw new HttpError(409, "Repository is unavailable to OpenCI Runners");
      log(`vps bootstrap GitHub job check failed for ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
      throw new HttpError(502, "Failed to verify repository visibility on GitHub");
    }
    if (!flow || flow.status !== "queued") {
      throw new HttpError(409, "Run is no longer queued on GitHub");
    }
    const livePrivate = flow.private === true;
    if (livePrivate) {
      // GitHub 실시간 조회가 비공개임을 확인했으므로 해당 저장소의 기존 공개 활동까지 함께 철회한다(B7-rem).
      markRepoPrivate(row.repo_id);
      activityCache.clear();
    }
    // runnerApps.job() 대기 도중 privatized 웹훅이나 run 취소가 도착했는지 민팅 전에 재확인한다.
    const beforeMint = deps.db.query<{ status: string; finished_at: number | null; run_is_private: number }, [string]>(
      `SELECT r.status, o.finished_at, r.is_private AS run_is_private
       FROM runs r JOIN sponsor_orders o ON o.run_id = r.id WHERE r.id = ?`,
    ).get(row.id);
    if (!beforeMint || beforeMint.status !== "queued" || beforeMint.finished_at !== null) {
      throw new HttpError(409, "Run is no longer eligible for bootstrap");
    }
    if ((beforeMint.run_is_private === 1 || livePrivate) && !jit.allowsPrivate(row.repo_id, row.gh_install)) {
      throw new HttpError(403, "Private repository consent is required");
    }
    let made: { runnerId: number; encoded: string };
    try {
      made = await deps.runnerApps.jitConfig(target, runnerName(row.id), tierJitLabels(row.runner_label));
    } catch (error) {
      if (error instanceof RepoUnavailableError) throw new HttpError(409, "Repository is unavailable to OpenCI Runners");
      log(`vps bootstrap jitConfig failed for ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
      throw new HttpError(502, "Failed to mint runner configuration");
    }
    deps.db.query("UPDATE sponsor_orders SET gh_runner = ? WHERE run_id = ? AND (finished_at IS NULL OR gh_runner IS NULL)").run(made.runnerId, row.id);
    const cleanupMintedRunner = async () => {
      let deleted = false;
      try {
        await deps.runnerApps!.deleteRunner(target, made.runnerId);
        deleted = true;
      } catch (error) {
        if (error instanceof RepoUnavailableError) deleted = true;
        else log(`vps bootstrap runner cleanup for ${row.id} pending: ${error instanceof Error ? error.message : String(error)}`);
      }
      // Only clear gh_runner once deleted (or repo gone); otherwise leave gh_runner set so JitPump.cleanupClosed retries.
      if (deleted) deps.db.query("UPDATE sponsor_orders SET gh_runner = NULL WHERE run_id = ?").run(row.id);
    };
    const after = deps.db.query<{ status: string; repo_id: number; runner_label: string | null; vps_node: string | null; finished_at: number | null; run_is_private: number }, [string]>(
      `SELECT r.status, r.repo_id, r.runner_label, o.vps_node, o.finished_at, r.is_private AS run_is_private
       FROM runs r JOIN sponsor_orders o ON o.run_id = r.id WHERE r.id = ?`,
    ).get(row.id);
    const lostConsent = after !== null && (after.run_is_private === 1 || livePrivate) && !jit.allowsPrivate(row.repo_id, row.gh_install);
    if (paused() || !after || after.status !== "queued" || after.finished_at !== null || after.repo_id !== row.repo_id || after.runner_label !== row.runner_label || after.vps_node !== nodeId || lostConsent) {
      await cleanupMintedRunner();
      throw new HttpError(lostConsent ? 403 : 409, lostConsent ? "Private repository consent is required" : "Run was closed while minting runner configuration");
    }
    let envelope: ReturnType<typeof sealForGuest>;
    try {
      envelope = sealForGuest(pubkey, made.encoded, { runId: row.id, nodeId, tokenHash: consumed.tokenHash });
    } catch (error) {
      await cleanupMintedRunner();
      log(`vps bootstrap seal failed for ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
      throw new HttpError(400, "Failed to seal runner configuration for guest public key");
    }
    return respond(200, { runId: row.id, nodeId, tokenHash: consumed.tokenHash, envelope });
  }

  async function upsertVpsNode(req: Request): Promise<Response> {
    requireVpsAdmin(req);
    const body = await readObject(req, 4096);
    if (typeof body.id !== "string" || typeof body.url !== "string") {
      throw new HttpError(400, "id and url must be strings");
    }
    if (typeof body.totalVcpu !== "number" || typeof body.totalMemGib !== "number") {
      throw new HttpError(400, "totalVcpu and totalMemGib must be numbers");
    }
    if (body.reservedMemGib !== undefined && typeof body.reservedMemGib !== "number") {
      throw new HttpError(400, "reservedMemGib must be a number");
    }
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      throw new HttpError(400, "enabled must be a boolean");
    }
    if (body.swapOff !== undefined && typeof body.swapOff !== "boolean") {
      throw new HttpError(400, "swapOff must be a boolean");
    }
    try {
      const node = vpsNodes.upsert({
        id: body.id,
        url: body.url,
        totalVcpu: body.totalVcpu,
        totalMemGib: body.totalMemGib,
        ...(body.reservedMemGib !== undefined ? { reservedMemGib: body.reservedMemGib } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.swapOff !== undefined ? { swapOff: body.swapOff } : {}),
      });
      return respond(200, { node });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "Invalid VPS node");
    }
  }

  async function vpsNodeHeartbeat(req: Request, nodeId: string): Promise<Response> {
    const auth = authenticateVpsNode(req);
    assertVpsNodeAuthorized(auth, nodeId);
    const body = await readObject(req, 2048);
    if (typeof body.swapOff !== "boolean") throw new HttpError(400, "swapOff must be a boolean");
    if (body.totalVcpu !== undefined && typeof body.totalVcpu !== "number") throw new HttpError(400, "totalVcpu must be a number");
    if (body.totalMemGib !== undefined && typeof body.totalMemGib !== "number") throw new HttpError(400, "totalMemGib must be a number");
    if (body.reservedMemGib !== undefined && typeof body.reservedMemGib !== "number") throw new HttpError(400, "reservedMemGib must be a number");
    let ok: boolean;
    try {
      ok = vpsNodes.recordHeartbeat(nodeId, {
        swapOff: body.swapOff,
        ...(body.totalVcpu !== undefined ? { totalVcpu: body.totalVcpu } : {}),
        ...(body.totalMemGib !== undefined ? { totalMemGib: body.totalMemGib } : {}),
        ...(body.reservedMemGib !== undefined ? { reservedMemGib: body.reservedMemGib } : {}),
      });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "Invalid heartbeat payload");
    }
    if (!ok) throw new HttpError(404, "VPS node not found");
    return respond(200, { ok: true });
  }

  async function setPlan(req: Request, userIdRaw: string): Promise<Response> {
    requireVpsAdmin(req);
    const userId = Number(userIdRaw);
    const body = await readObject(req, 2048);
    if (body.tier !== "free" && body.tier !== "paid") {
      throw new HttpError(400, "tier must be free or paid");
    }
    if (body.repoConcurrency !== undefined && typeof body.repoConcurrency !== "number") {
      throw new HttpError(400, "repoConcurrency must be a number");
    }
    if (body.maxTimeoutSec !== undefined && typeof body.maxTimeoutSec !== "number") {
      throw new HttpError(400, "maxTimeoutSec must be a number");
    }
    if (body.dailyBudgetUusd !== undefined && body.dailyBudgetUusd !== null && typeof body.dailyBudgetUusd !== "number") {
      throw new HttpError(400, "dailyBudgetUusd must be null or a number");
    }
    if (body.rateUusdPerSec !== undefined && typeof body.rateUusdPerSec !== "number") {
      throw new HttpError(400, "rateUusdPerSec must be a number");
    }
    try {
      const plan = accountPlans.set(userId, {
        tier: body.tier,
        ...(body.repoConcurrency !== undefined ? { repoConcurrency: body.repoConcurrency } : {}),
        ...(body.maxTimeoutSec !== undefined ? { maxTimeoutSec: body.maxTimeoutSec } : {}),
        ...(body.dailyBudgetUusd !== undefined ? { dailyBudgetUusd: body.dailyBudgetUusd } : {}),
        ...(body.rateUusdPerSec !== undefined ? { rateUusdPerSec: body.rateUusdPerSec } : {}),
      });
      return respond(200, { plan });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "Invalid plan");
    }
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    switch (`${req.method} ${path}`) {
      case "GET /healthz":
        return respond(200, { ok: true });
      case "GET /internal/metrics": {
        requireWorkerToken(req);
        return new Response(metrics.render(deps.db, now()), {
          status: 200,
          headers: { ...SECURITY_HEADERS, "content-type": "text/plain; version=0.0.4; charset=utf-8" },
        });
      }
      case "GET /api/activity":
        return respond(200, activityCache.getSync("activity", cacheTtl.activity, () => activity(deps.db, now())), PUBLIC_CACHE_HEADERS.activity);
      case "GET /api/credits":
        return respond(200, creditsCache.getSync("credits", cacheTtl.credits, () => leaderboard(deps.db, store.credits)), PUBLIC_CACHE_HEADERS.credits);
      case "GET /api/capacity":
        if (!deps.capacity) return respond(503, { error: "Capacity unavailable" });
        return respond(200, await deps.capacity().catch(() => { throw new HttpError(502, "Capacity unavailable"); }), PUBLIC_CACHE_HEADERS.capacity);
      case "GET /auth/github":
        return authStart(req, url);
      case "GET /auth/callback":
        return authCallback(req, url);
      case "GET /api/me":
        return me(req);
      case "POST /api/logout":
        return logout(req);
      case "POST /api/delete-account":
        return deleteAccount(req);
      case "GET /api/repos":
        return listRepos(req);
      case "POST /api/repos":
        return enableRepo(req);
      case "POST /api/private-runs":
        return setPrivateRuns(req);
      case "GET /api/runs":
        return listRuns(req);
      case "GET /api/tokens":
        return listTokens(req);
      case "POST /api/tokens":
        return createToken(req);
      case "POST /api/runs": {
        const auth = bearer(req);
        return auth ? createApiRun(req, auth) : createRun(req);
      }
      case "POST /webhooks/github":
        return webhook(req);
      case "POST /webhooks/runners":
        return runnersWebhook(req);
      case "POST /internal/vps/bootstrap":
        return vpsBootstrap(req);
      case "GET /internal/vps/nodes":
        requireVpsAdmin(req);
        return respond(200, { nodes: vpsNodes.list() });
      case "POST /internal/vps/nodes":
        return upsertVpsNode(req);
    }
    const vpsHbMatch = req.method === "POST" ? /^\/internal\/vps\/nodes\/([a-z0-9][a-z0-9._-]{0,63})\/heartbeat$/.exec(path) : null;
    if (vpsHbMatch) return vpsNodeHeartbeat(req, vpsHbMatch[1]!);
    const planMatch = /^\/internal\/plans\/(\d{1,15})$/.exec(path);
    if (planMatch && req.method === "GET") {
      requireVpsAdmin(req);
      return respond(200, { plan: accountPlans.get(Number(planMatch[1]!)) });
    }
    if (planMatch && req.method === "PUT") return setPlan(req, planMatch[1]!);
    const runMatch = req.method === "GET" ? /^\/api\/runs\/([^/]+)$/.exec(path) : null;
    if (runMatch) {
      const auth = bearer(req);
      return auth ? showApiRun(auth, runMatch[1]!) : showRun(req, runMatch[1]!);
    }
    const tokenMatch = req.method === "DELETE" ? TOKEN_ID.exec(path) : null;
    if (tokenMatch) return revokeToken(req, tokenMatch[1]!);
    const internalMatch = req.method === "POST" ? /^\/internal\/(claim|heartbeat|complete|release)$/.exec(path) : null;
    if (internalMatch && !config.sponsorOnly) return internal(req, internalMatch[1]!);
    throw new HttpError(404, "Not found");
  }

  const KNOWN_ROUTES = new Set([
    "GET /healthz",
    "GET /internal/metrics",
    "GET /api/activity",
    "GET /api/credits",
    "GET /api/capacity",
    "GET /auth/github",
    "GET /auth/callback",
    "GET /api/me",
    "POST /api/logout",
    "POST /api/delete-account",
    "GET /api/repos",
    "POST /api/repos",
    "POST /api/private-runs",
    "GET /api/runs",
    "POST /api/runs",
    "GET /api/tokens",
    "POST /api/tokens",
    "POST /webhooks/github",
    "POST /webhooks/runners",
    "POST /internal/claim",
    "POST /internal/heartbeat",
    "POST /internal/complete",
    "POST /internal/release",
    "POST /internal/vps/bootstrap",
    "GET /internal/vps/nodes",
    "POST /internal/vps/nodes",
  ]);

  function metricRoute(method: string, path: string): string {
    const exact = `${method} ${path}`;
    if (KNOWN_ROUTES.has(exact)) return exact;
    if (method === "POST" && /^\/internal\/vps\/nodes\/[a-z0-9][a-z0-9._-]{0,63}\/heartbeat$/.test(path)) {
      return "POST /internal/vps/nodes/:id/heartbeat";
    }
    if ((method === "GET" || method === "PUT") && /^\/internal\/plans\/\d{1,15}$/.test(path)) {
      return `${method} /internal/plans/:userId`;
    }
    if (method === "GET" && /^\/api\/runs\/[^/]+$/.test(path)) return "GET /api/runs/:id";
    if (method === "DELETE" && TOKEN_ID.test(path)) return "DELETE /api/tokens/:id";
    return "OTHER UNMATCHED";
  }

  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const routeLabel = metricRoute(req.method, url.pathname);
    try {
      const res = await route(req);
      metrics.recordHttp(routeLabel, res.status);
      return res;
    } catch (error) {
      if (error instanceof HttpError) {
        const headers: HeadersInit = error.status === 401 && (url.pathname.startsWith("/internal/") || req.headers.has("authorization"))
          ? { "www-authenticate": "Bearer" }
          : {};
        metrics.recordHttp(routeLabel, error.status);
        return respond(error.status, { error: error.message }, headers);
      }
      log(`unhandled error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      metrics.recordHttp(routeLabel, 500);
      return respond(500, { error: "Internal server error" });
    }
  }

  return { fetch, tick, settle, stop };
}

export type App = ReturnType<typeof createApp>;

export function listen(app: App, port: number) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    // nginx upstream keepalive_timeout(50s) 보다 길게 유지해 유휴 소켓 재사용 시 간헐적 502를 방지한다.
    idleTimeout: 65,
    maxRequestBodySize: MAX_BODY_BYTES,
    fetch: (req) => app.fetch(req),
  });
}
