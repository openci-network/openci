import { createHash, createHmac, createPrivateKey, createSign, timingSafeEqual, type KeyObject } from 'node:crypto'
import { posix } from 'node:path'
import { ACTION_PATH, MAX_WORKFLOW_BYTES, MAX_WORKFLOW_FILES, WORKFLOW_PATH } from '../runner/src/workflow.ts'
import type { CommitFiles, PullRequestSnapshot } from './types'

import type { Account, AppInstallation, InstalledRepository, NameListener, Repository, ResolvedRef } from './types'
import type { RunnerGroupMode } from './config'

export type { Repository }

type Config = {
  appId: string
  clientId: string
  clientSecret: string
  privateKey: string
  slug: string
  origin: string
  webhookSecret: string
}

type Stage = 'queued' | 'in_progress' | 'success' | 'failure' | 'cancelled' | 'neutral'
type CheckNote = { title: string; summary: string }

// GitHub 는 요약이 65,535 를 넘으면 체크를 받지 않는다. 글자가 아니라 바이트로 센다(한글은 한 글자가 3바이트).
const MAX_SUMMARY_BYTES = 60_000
const MAX_SUMMARY_LINES = 200

/** GitHub cuts a longer title of a check itself, also in the middle of a character pair. */
const MAX_TITLE_CHARS = 255

function fitTitle(title: string): string {
  const chars = Array.from(title)
  return chars.length <= MAX_TITLE_CHARS ? title : `${chars.slice(0, MAX_TITLE_CHARS - 1).join('')}…`
}

/** The summary within GitHub's limit. A line that does not fit goes as a whole: a cut one could lose the backtick that keeps a name from being a link. */
function fitSummary(summary: string): string {
  let bytes = 0
  const lines = summary.split('\n')
  const kept = lines.slice(0, MAX_SUMMARY_LINES).filter((line) => {
    const size = Buffer.byteLength(line) + 1
    if (bytes + size > MAX_SUMMARY_BYTES) return false
    bytes += size
    return true
  })
  return kept.length === lines.length ? summary : `${kept.join('\n')}\n\n…`
}

type Call = { method?: string; auth?: string; body?: unknown; accept?: string }

/** The check was sent, but another open check of the run is left; only that is to be tried again. */
export class DuplicateCheckLeft extends Error {
  constructor(readonly checkId: number, cause: unknown) {
    super(`duplicate check not closed: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'DuplicateCheckLeft'
  }
}

/** Carries only the HTTP status and a suspended flag; never a response body, header or token. */
export class GitHubError extends Error {
  readonly status: number | undefined
  /** GitHub answered 403 because the installation is suspended (a permanent state, not a rate limit). */
  readonly suspended: boolean
  constructor(message: string, status?: number, suspended = false) {
    super(message)
    this.name = 'GitHubError'
    this.status = status
    this.suspended = suspended
  }
}

/** The installation no longer covers the repository (HTTP 404/422), or the repository is no longer public. */
export class RepoUnavailableError extends GitHubError {
  constructor(message: string, status?: number, suspended = false) {
    super(message, status, suspended)
    this.name = 'RepoUnavailableError'
  }
}

/** The commits lookup answered 422 (no commit for the ref) or 409 (empty repository): the ref cannot be resolved, not an outage. */
export class RefNotFoundError extends GitHubError {
  constructor(message: string, status?: number) {
    super(message, status)
    this.name = 'RefNotFoundError'
  }
}

const GONE_STATUSES = new Set([404, 422])
const API = 'https://api.github.com'
const WEB = 'https://github.com'
const TIMEOUT_MS = 10_000
const MAX_LINK_PAGES = 10
const GROUP_CACHE_TTL_MS = 5 * 60_000
const MAX_GROUP_CACHE_ENTRIES = 2000
// 조직 RunnersApp 설치 토큰 인메모리 캐시(GitHub 유효기간 60분 중 45분만 재사용). 개인 앱 administration:write 토큰은 캐시하지 않는다.
const INSTALL_TOKEN_TTL_MS = 45 * 60_000
const INSTALL_TOKEN_SAFETY_MS = 5 * 60_000
const MAX_TOKEN_CACHE_ENTRIES = 5000
/** After this long in one check(), no further duplicate is closed: with the last request it must end well within CHECK_LEASE_MS. */
const CLEANUP_MS = 60_000
const PAGE_SIZE = 100
/** GitHub lists 3,000 changed files at most; past this many pages they count as unknown. */
const CHANGED_PAGES = 10
/** Workflows and local actions read for one commit, and their size together. */
const MAX_COMMIT_FILES = 48
const MAX_COMMIT_BYTES = 1024 * 1024
const CHECK_NAME = 'OpenCI'
/** GitHub keeps at most 1000 check runs of one name on a commit. */
const CHECK_PAGES = 10
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/
const SHA = /^[0-9a-f]{40}$/i
const FULL_NAME = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/
const RUN_ID = /^[A-Za-z0-9][\w.-]{0,127}$/
const RUNNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const UNSAFE_REF = /[\x00-\x20\x7f~^:?*[\\]/

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0

function required(name: string, value: unknown): string {
  if (!isText(value)) throw new GitHubError(`${name} is required`)
  return value
}

function assertRepository(repo: Repository): void {
  if (!isId(repo?.id) || !isId(repo.installationId) || !FULL_NAME.test(String(repo.fullName))) {
    throw new GitHubError('invalid repository')
  }
}

/** Git ref -> URL path. Rejects anything that could leave the commits endpoint or is not a valid ref. */
function refPath(ref: string): string {
  if (!isText(ref) || ref.length > 255 || UNSAFE_REF.test(ref) || ref.includes('..') || ref.includes('@{')) {
    throw new GitHubError('invalid ref')
  }
  const segments = ref.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment.endsWith('.lock'))) {
    throw new GitHubError('invalid ref')
  }
  return segments.map(encodeURIComponent).join('/')
}

export function isValidRef(ref: string): boolean {
  try {
    refPath(ref)
    return true
  } catch {
    return false
  }
}

export class GitHub {
  readonly #appId: number
  readonly #clientId: string
  readonly #clientSecret: string
  readonly #slug: string
  readonly #origin: string
  readonly #http: AppTransport

  readonly #clock: () => number

  constructor(config: Config, request: typeof fetch = fetch, clock: () => number = () => performance.now()) {
    this.#clock = clock
    if (!/^\d+$/.test(String(config.appId))) throw new GitHubError('invalid appId')
    if (!/^[A-Za-z0-9-]+$/.test(String(config.slug))) throw new GitHubError('invalid slug')
    this.#appId = Number(config.appId)
    this.#clientId = required('clientId', config.clientId)
    this.#clientSecret = required('clientSecret', config.clientSecret)
    this.#slug = config.slug
    this.#origin = parseOrigin(config.origin)
    this.#http = new AppTransport(this.#clientId, config.privateKey, config.webhookSecret, request)
  }

  hearNames(listener: NameListener): void {
    this.#http.heard = listener
  }

  installUrl(state: string): string {
    const url = new URL(`${WEB}/apps/${this.#slug}/installations/new`)
    url.searchParams.set('state', required('state', state))
    return url.toString()
  }

  authorizeUrl(state: string, verifier: string): string {
    if (!VERIFIER.test(String(verifier))) throw new GitHubError('invalid PKCE verifier')
    const url = new URL(`${WEB}/login/oauth/authorize`)
    url.searchParams.set('client_id', this.#clientId)
    url.searchParams.set('redirect_uri', `${this.#origin}/auth/callback`)
    url.searchParams.set('state', required('state', state))
    url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'))
    url.searchParams.set('code_challenge_method', 'S256')
    return url.toString()
  }

  /** `discard` gets the token of a login that fails after GitHub granted it: only the caller knows whether another session uses that token. */
  async login(code: string, verifier: string, discard: (token: string) => Promise<void>): Promise<{ email: string; token: string; githubId: number }> {
    required('code', code)
    if (!VERIFIER.test(String(verifier))) throw new GitHubError('invalid PKCE verifier')
    // GitHub reports a rejected code with HTTP 200 and an "error" field.
    const granted = await this.#http.json(`${WEB}/login/oauth/access_token`, {
      method: 'POST',
      accept: 'application/json',
      body: {
        client_id: this.#clientId,
        client_secret: this.#clientSecret,
        code,
        redirect_uri: `${this.#origin}/auth/callback`,
        code_verifier: verifier,
      },
    })
    if (!isObject(granted) || !isText(granted.access_token) || String(granted.token_type).toLowerCase() !== 'bearer') {
      throw new GitHubError('login rejected')
    }
    const token = granted.access_token
    try {
      const emails = await this.#http.json(`${API}/user/emails?per_page=${PAGE_SIZE}`, { auth: `Bearer ${token}` })
      const primary = Array.isArray(emails)
        ? emails.find((entry) => isObject(entry) && entry.primary === true && entry.verified === true && isText(entry.email) && entry.email.includes('@'))
        : undefined
      if (!primary) throw new GitHubError('no verified primary email')
      // The account id links this user to the organizations whose OpenCI Runners installation they made.
      const profile = await this.#http.json(`${API}/user`, { auth: `Bearer ${token}` })
      if (!isObject(profile) || !isId(profile.id)) throw new GitHubError('invalid GitHub response')
      return { email: primary.email, token, githubId: profile.id }
    } catch (error) {
      await discard(token)
      throw error
    }
  }

  async revoke(token: string): Promise<void> {
    const basic = Buffer.from(`${this.#clientId}:${this.#clientSecret}`).toString('base64')
    await this.#http.fetch(
      `${API}/applications/${encodeURIComponent(this.#clientId)}/token`,
      { method: 'DELETE', auth: `Basic ${basic}`, body: { access_token: required('token', token) } },
      204,
    )
  }

  /** GitHub accounts this app is installed on, each with the repositories on which the user is admin. */
  async accounts(token: string): Promise<Account[]> {
    const accounts: Account[] = []
    for (const { installation, repositories } of await this.#installed(token, false)) {
      const account = installation.account
      if (!isObject(account) || !isText(account.login)) throw new GitHubError('invalid GitHub response')
      accounts.push({
        login: account.login,
        org: account.type === 'Organization',
        installationId: installation.id,
        suspended: isSuspended(installation),
        repositories,
      })
    }
    return accounts
  }

  /** Public repositories of this app's active installations on which the user is admin. */
  async repositories(token: string): Promise<Repository[]> {
    const found = new Map<number, Repository>()
    for (const { repositories } of await this.#installed(token, true)) for (const repo of repositories) found.set(repo.id, repo)
    return [...found.values()]
  }

  /** Installations: follows Link rel="next" up to MAX_LINK_PAGES; repositories: every page, until GitHub returns a short one. A suspended installation lists none. */
  async #installed(token: string, publicOnly: boolean): Promise<{ installation: Record<string, unknown> & { id: number }; repositories: Repository[] }[]> {
    const auth = `Bearer ${required('token', token)}`
    const allInstallations: unknown[] = []
    const prefix = `${API}/user/installations?`
    let nextUrl: string | null = `${prefix}per_page=${PAGE_SIZE}`
    for (let page = 0; nextUrl && page < MAX_LINK_PAGES; page += 1) {
      const { data: installed, link } = await this.#http.jsonPage(nextUrl, { auth })
      if (!isObject(installed) || !Array.isArray(installed.installations)) throw new GitHubError('invalid GitHub response')
      allInstallations.push(...installed.installations)
      nextUrl = nextPageUrl(link, prefix)
    }

    const found = []
    for (const installation of allInstallations) {
      if (!isObject(installation) || !isId(installation.id)) continue
      if (installation.app_id !== undefined && installation.app_id !== this.#appId) continue
      const repositories = new Map<number, Repository>()
      for (let page = 1; !isSuspended(installation); page += 1) {
        const query = page === 1 ? `per_page=${PAGE_SIZE}` : `per_page=${PAGE_SIZE}&page=${page}`
        const listing = await this.#http.json(`${API}/user/installations/${installation.id}/repositories?${query}`, { auth })
        if (!isObject(listing) || !Array.isArray(listing.repositories)) throw new GitHubError('invalid GitHub response')
        for (const item of listing.repositories) {
          const repo = adminRepository(item, installation.id, publicOnly)
          if (repo) repositories.set(repo.id, repo)
        }
        if (listing.repositories.length < PAGE_SIZE) break
      }
      found.push({ installation: { ...installation, id: installation.id }, repositories: [...repositories.values()] })
    }
    return found
  }

  async resolve(repo: Repository, ref: string): Promise<ResolvedRef> {
    const path = refPath(ref)
    const access = await this.#access(repo, { contents: 'read' })
    let res: Response
    try {
      res = await this.#http.fetch(
        `${API}/repos/${access.fullName}/commits/${path}`,
        { auth: `Bearer ${access.token}`, accept: 'application/vnd.github.sha' },
        200,
      )
    } catch (error) {
      // GitHub answers 422 ("No commit found for SHA: <ref>") for a ref it cannot find and 409 ("Git Repository is empty.") for an empty repository.
      if (error instanceof GitHubError && (error.status === 422 || error.status === 409)) {
        throw new RefNotFoundError(error.message, error.status)
      }
      throw error
    }
    const sha = (await res.text().catch(() => '')).trim().toLowerCase()
    if (!SHA.test(sha) || (SHA.test(ref) && sha !== ref.toLowerCase())) throw new GitHubError('invalid GitHub response')
    return { sha, fullName: access.fullName }
  }

  async currentName(repo: Repository): Promise<{ fullName: string }> {
    const { fullName } = await this.#access(repo, { contents: 'read' })
    return { fullName }
  }

  async pullRequest(repo: Repository, pr: number): Promise<PullRequestSnapshot> {
    if (!isId(pr)) throw new GitHubError('invalid pull request')
    const access = await this.#access(repo, { pull_requests: 'read' })
    const result = await this.#http.unlessGone(
      this.#http.json(`${API}/repos/${access.fullName}/pulls/${pr}`, { auth: `Bearer ${access.token}` }),
    )
    if (
      !isObject(result) ||
      !isObject(result.head) ||
      !isText(result.head.sha) ||
      !SHA.test(result.head.sha) ||
      (result.state !== 'open' && result.state !== 'closed')
    ) {
      throw new GitHubError('invalid GitHub response')
    }
    const updatedAt = isText(result.updated_at) ? Date.parse(result.updated_at) : NaN
    return { state: result.state, headSha: result.head.sha.toLowerCase(), ...(Number.isNaN(updatedAt) ? {} : { updatedAt }) }
  }

  async commitFiles(repo: Repository, sha: string, pr: number): Promise<CommitFiles | null> {
    if (!SHA.test(sha) || !isId(pr)) throw new GitHubError('invalid commit')
    const access = await this.#access(repo, { contents: 'read', pull_requests: 'read' })
    const auth = `Bearer ${access.token}`
    const base = `${API}/repos/${access.fullName}`
    const tree = await this.#http.json(`${base}/git/trees/${sha}?recursive=1`, { auth })
    if (!isObject(tree) || !Array.isArray(tree.tree)) throw new GitHubError('invalid GitHub response')
    if (tree.truncated !== false) return null
    const files = tree.tree.flatMap((item: unknown) =>
      isObject(item) && item.type === 'blob' && item.mode !== '120000' && isText(item.path) && isText(item.sha) && SHA.test(item.sha)
        ? [{ path: item.path, sha: item.sha, size: Number(item.size) }] : [])
    if (files.some(({ path }) => path === '.openci.yml')) return { workflows: [], actions: {}, ownCommand: true, changed: null }
    // The same files, in the same order and number, as the runner reads from the source.
    const listed = (pattern: RegExp) => files.filter(({ path }) => pattern.test(path)).sort((a, b) => a.path.localeCompare(b.path)).slice(0, MAX_WORKFLOW_FILES).filter(({ size }) => size <= MAX_WORKFLOW_BYTES)
    const wanted = { workflows: listed(WORKFLOW_PATH), actions: listed(ACTION_PATH) }
    const all = [...wanted.workflows, ...wanted.actions]
    if (all.length > MAX_COMMIT_FILES || all.reduce((sum, { size }) => sum + size, 0) > MAX_COMMIT_BYTES) return null
    const read = async (found: typeof all) => {
      const texts: { path: string; text: string }[] = []
      for (const { path, sha: blob } of found) {
        const res = await this.#http.fetch(`${base}/git/blobs/${blob}`, { auth, accept: 'application/vnd.github.raw+json' }, 200)
        texts.push({ path, text: await res.text() })
      }
      return texts
    }
    const workflows = await read(wanted.workflows)
    const actions = Object.fromEntries((await read(wanted.actions)).map(({ path, text }) => [posix.dirname(path), text]))
    const changed: string[] = []
    for (let page = 1; ; page++) {
      const list = await this.#http.json(`${base}/pulls/${pr}/files?per_page=${PAGE_SIZE}&page=${page}`, { auth })
      if (!Array.isArray(list)) throw new GitHubError('invalid GitHub response')
      for (const item of list) if (isObject(item) && isText(item.filename)) changed.push(item.filename)
      if (list.length < PAGE_SIZE) break
      if (page === CHANGED_PAGES) return { workflows, actions, ownCommand: false, changed: null }
    }
    return { workflows, actions, ownCommand: false, changed }
  }

  verifyWebhook(raw: string, signature: string): boolean {
    return this.#http.verifyWebhook(raw, signature)
  }

  /**
   * Creates or updates the check run of one run and returns its id. A create first looks for the check an earlier attempt left
   * behind: a server that died, or a create whose answer was lost. A result also closes every other open check of the run, so
   * a duplicate from a server without this rule does not stay pending on the pull request. If only that fails, it throws
   * DuplicateCheckLeft; the retry passes `sent` and closes what is still open without sending the result again.
   */
  async check(repo: Repository, sha: string, runId: string, stage: Stage, checkId?: number, note?: CheckNote, sent = false): Promise<number> {
    if (!SHA.test(String(sha))) throw new GitHubError('invalid sha')
    if (!RUN_ID.test(String(runId))) throw new GitHubError('invalid run id')
    if (checkId !== undefined && !isId(checkId)) throw new GitHubError('invalid check id')
    const running = stage === 'queued' || stage === 'in_progress'
    if (!running && !['success', 'failure', 'cancelled', 'neutral'].includes(stage)) throw new GitHubError('invalid stage')

    const begun = this.#clock()
    const access = await this.#access(repo, { checks: 'write' })
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    const body = {
      details_url: `${this.#origin}/app/runs/${runId}`,
      external_id: runId,
      ...(running ? { status: stage } : { status: 'completed', conclusion: stage, completed_at: now }),
      ...(stage === 'in_progress' ? { started_at: now } : {}),
      ...(note ? { output: { title: fitTitle(note.title), summary: fitSummary(note.summary) } } : {}),
    }
    const url = `${API}/repos/${access.fullName}/check-runs`
    const auth = `Bearer ${access.token}`
    const send = async (id?: number): Promise<number> => {
      const result =
        id === undefined
          ? await this.#http.json(url, { method: 'POST', auth, body: { name: CHECK_NAME, head_sha: sha.toLowerCase(), ...body } }, 201)
          : await this.#http.json(`${url}/${id}`, { method: 'PATCH', auth, body }, 200)
      if (!isObject(result) || !isId(result.id)) throw new GitHubError('invalid GitHub response')
      return result.id
    }
    const known = checkId === undefined ? await this.#checksOf(access.fullName, auth, sha, runId) : []
    const closing = sent && !running && checkId !== undefined
    const id = closing ? checkId : await send(checkId ?? known[0]?.id)
    if (running) return id
    let left: unknown
    const keep = (error: unknown) => { left ??= error }
    const all = checkId === undefined ? known : await this.#checksOf(access.fullName, auth, sha, runId).catch((error) => { keep(error); return [] })
    // One that GitHub refuses must not keep the others open, but many that time out must not outlive the caller's lease.
    for (const [index, other] of all.filter((check) => check.open && (closing || check.id !== id)).entries()) {
      if (index > 0 && this.#clock() - begun >= CLEANUP_MS) {
        keep(new GitHubError('no time left to close the other checks'))
        break
      }
      await send(other.id).catch(keep)
    }
    if (left !== undefined) throw new DuplicateCheckLeft(id, left)
    return id
  }

  /** This app's check runs for one run of OpenCI. */
  async #checksOf(fullName: string, auth: string, sha: string, runId: string): Promise<{ id: number; open: boolean }[]> {
    const found: { id: number; open: boolean }[] = []
    for (let page = 1; page <= CHECK_PAGES; page++) {
      const query = `check_name=${CHECK_NAME}&app_id=${this.#appId}&filter=all&per_page=${PAGE_SIZE}&page=${page}`
      const list = await this.#http.json(`${API}/repos/${fullName}/commits/${sha.toLowerCase()}/check-runs?${query}`, { auth })
      if (!isObject(list) || !Array.isArray(list.check_runs)) throw new GitHubError('invalid GitHub response')
      for (const item of list.check_runs) {
        if (!isObject(item) || !isId(item.id) || item.external_id !== runId) continue
        if (isObject(item.app) && item.app.id === this.#appId) found.push({ id: item.id, open: item.status !== 'completed' })
      }
      if (list.check_runs.length < PAGE_SIZE) break
    }
    return found
  }

  /** Installation token limited to this one repository; see AppTransport.access. */
  #access(repo: Repository, permissions: Permissions): Promise<{ token: string; fullName: string }> {
    assertRepository(repo)
    return this.#http.access(repo.installationId, repo.id, permissions)
  }
}

type Permissions = Record<string, 'read' | 'write'>

/** JWT-signed app calls, installation tokens and webhook signatures, shared by the OpenCI app and the OpenCI Runners app. */
class AppTransport {
  readonly #iss: string
  readonly #key: KeyObject
  readonly #webhookSecret: string
  readonly #request: (input: string, init: RequestInit) => Promise<Response>
  /** Called with the id and name of every repository in any JSON response, before the caller sees the response. */
  heard: NameListener = () => {}

  constructor(iss: string, privateKey: unknown, webhookSecret: unknown, request: typeof fetch) {
    this.#iss = iss
    this.#webhookSecret = required('webhookSecret', webhookSecret)
    try {
      // Env files commonly store the PEM with literal "\n" sequences.
      this.#key = createPrivateKey(required('privateKey', privateKey).replace(/\\n/g, '\n'))
    } catch {
      throw new GitHubError('invalid privateKey')
    }
    this.#request = (input, init) => request(input, init)
  }

  verifyWebhook(raw: string, signature: string): boolean {
    const match = /^sha256=([0-9a-f]{64})$/i.exec(String(signature))
    if (!match || typeof raw !== 'string') return false
    const expected = createHmac('sha256', this.#webhookSecret).update(raw).digest()
    return timingSafeEqual(expected, Buffer.from(match[1]!, 'hex'))
  }

  /** A short-lived installation token, optionally limited to one repository, along with GitHub's expires_at when provided. */
  async tokenWithExpiry(installationId: number, permissions: Permissions, repositoryId?: number): Promise<{ token: string; expiresAt: number | null }> {
    const created = await this.unlessGone(
      this.json(
        `${API}/app/installations/${installationId}/access_tokens`,
        { method: 'POST', auth: `Bearer ${this.#jwt()}`, body: { ...(repositoryId === undefined ? {} : { repository_ids: [repositoryId] }), permissions } },
        201,
      ),
    )
    if (!isObject(created) || !isText(created.token)) throw new GitHubError('invalid GitHub response')
    const parsedExpiry = isText(created.expires_at) ? Date.parse(created.expires_at) : NaN
    return { token: created.token, expiresAt: Number.isNaN(parsedExpiry) ? null : parsedExpiry }
  }

  /** A short-lived installation token, optionally limited to one repository. */
  async token(installationId: number, permissions: Permissions, repositoryId?: number): Promise<string> {
    return (await this.tokenWithExpiry(installationId, permissions, repositoryId)).token
  }

  /**
   * Mints a token limited to one repository, which also proves the installation is active and still covers it,
   * and reads the repository's live name (requiring it to be public when `publicOnly` is true).
   */
  async access(installationId: number, repositoryId: number, permissions: Permissions, publicOnly = true): Promise<{ token: string; fullName: string; private: boolean }> {
    const token = await this.token(installationId, permissions, repositoryId)
    return { token, ...await this.live(token, repositoryId, publicOnly) }
  }

  /** The repository's current name and visibility, optionally confirming that it is public. */
  async live(token: string, repositoryId: number, publicOnly = false): Promise<{ fullName: string; private: boolean }> {
    const live = await this.unlessGone(this.json(`${API}/repositories/${repositoryId}`, { auth: `Bearer ${token}` }))
    if (!isObject(live) || live.id !== repositoryId || !isText(live.full_name) || !FULL_NAME.test(live.full_name)) {
      throw new GitHubError('invalid GitHub response')
    }
    if (publicOnly && live.private !== false) throw new RepoUnavailableError('repository is not public')
    // The live name, looked up by id: a stale name could redirect (and downgrade a POST) or hit a different repository.
    return { fullName: live.full_name, private: live.private !== false }
  }

  /** Reads an installation using the app's JWT; null when GitHub answers 404. */
  async installation(installationId: number): Promise<AppInstallation | null> {
    if (!isId(installationId)) throw new GitHubError('invalid installation id')
    return this.#readInstallation(`${API}/app/installations/${installationId}`)
  }

  /** The installation of this app that covers a repository; null when there is none. */
  async repositoryInstallation(fullName: string): Promise<AppInstallation | null> {
    return this.#readInstallation(`${API}/repos/${fullName}/installation`)
  }

  async #readInstallation(url: string): Promise<AppInstallation | null> {
    let data: unknown
    try {
      data = await this.json(url, { auth: `Bearer ${this.#jwt()}` })
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null
      throw error
    }
    return parseInstallation(data)
  }

  async unlessGone<T>(work: Promise<T>): Promise<T> {
    try {
      return await work
    } catch (error) {
      if (error instanceof GitHubError && error.status !== undefined && (GONE_STATUSES.has(error.status) || error.suspended)) {
        throw new RepoUnavailableError(error.message, error.status, error.suspended)
      }
      throw error
    }
  }

  #jwt(): string {
    const now = Math.floor(Date.now() / 1000)
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    // iat is backdated 60s for clock drift; exp stays well inside GitHub's 10 minute maximum.
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: now - 60, exp: now + 540, iss: this.#iss })}`
    return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(this.#key).toString('base64url')}`
  }

  async fetch(url: string, call: Call, expected: number): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: call.accept ?? 'application/vnd.github+json',
      'User-Agent': CHECK_NAME,
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (call.auth) headers.Authorization = call.auth
    if (call.body !== undefined) headers['Content-Type'] = 'application/json'
    let res: Response
    try {
      res = await this.#request(url, {
        method: call.method ?? 'GET',
        headers,
        body: call.body === undefined ? undefined : JSON.stringify(call.body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch {
      throw new GitHubError('GitHub unreachable')
    }
    if (res.status !== expected) {
      // A suspended installation answers 403 forever; a rate limit also uses 403, so read only enough of the body to tell them apart.
      let suspended = false
      if (res.status === 403) suspended = /installation (?:has been|is) suspended/i.test(await res.text().catch(() => ''))
      else void res.body?.cancel().catch(() => undefined)
      throw new GitHubError(`GitHub responded ${res.status}`, res.status, suspended)
    }
    return res
  }

  async json(url: string, call: Call, expected = 200): Promise<unknown> {
    return (await this.jsonPage(url, call, expected)).data
  }

  async jsonPage(url: string, call: Call, expected = 200): Promise<{ data: unknown; link: string | null }> {
    const res = await this.fetch(url, call, expected)
    const link = res.headers.get('link')
    try {
      const data = JSON.parse(await res.text(), (_key, value: unknown) => {
        if (isObject(value) && isId(value.id) && isText(value.full_name)) this.heard(value.id, value.full_name)
        return value
      })
      return { data, link }
    } catch {
      throw new GitHubError('invalid GitHub response')
    }
  }
}

function nextPageUrl(link: string | null, allowedPrefix: string): string | null {
  if (!link) return null
  for (const part of link.split(',')) {
    const match = /^\s*<([^>]+)>\s*(?:;.*)?\brel="next"(?:\s*;.*|\s*)$/i.exec(part)
    if (!match) continue
    const candidate = match[1]!
    if (candidate.startsWith(allowedPrefix)) return candidate
  }
  return null
}

/** A repository whose job gets a runner: the runner app's installation on its owner, the repository, its current name and whether the owner is a personal account. */
export type RunnerTarget = { installationId: number; repoId: number; fullName: string; personal?: boolean }

type RunnersConfig = { appId: string; privateKey: string; webhookSecret: string; slug: string; groupMode?: RunnerGroupMode }

/** The shared runner group name OpenCI used historically (and in `shared` mode). */
export const RUNNER_GROUP = 'OpenCI'

/** Runner group name for a repository in `per-repo` isolation mode. */
export const repoRunnerGroup = (repoId: number) => `${RUNNER_GROUP}-${repoId}`

/**
 * The separate, optional "OpenCI Runners" app for organizations only: Self-hosted runners (write) on the
 * organization, Actions (read) and Metadata (read) on repositories, and no repository Administration.
 */
export class RunnersApp {
  readonly #slug: string
  readonly #groupMode: RunnerGroupMode
  readonly #now: () => number
  protected readonly http: AppTransport
  protected readonly accountType: AppInstallation['type'] = 'Organization'
  /** Runner group id per cache key (org or org:repoId), periodically re-verified. */
  readonly #groups = new Map<string, { id: number; at: number }>()
  /** Group creation in flight per cache key, shared by concurrent calls that listed before it existed. */
  readonly #creatingGroups = new Map<string, Promise<number>>()
  /** In-memory cache of installation tokens (org runners & single-repo actions:read) to stay well under GitHub's 15k/hr App JWT limit. */
  readonly #tokens = new Map<string, { token: string; expiresAt: number }>()
  /** Singleflight token mint entries per cache key; invalidated entries are deleted immediately so new callers never coalesce onto revoked mints. */
  readonly #mintingTokens = new Map<string, { promise: Promise<string>; invalidated: boolean }>()

  constructor(config: RunnersConfig, request: typeof fetch = fetch, now: () => number = Date.now) {
    if (!/^\d+$/.test(String(config.appId))) throw new GitHubError('invalid appId')
    if (!/^[A-Za-z0-9-]+$/.test(String(config.slug))) throw new GitHubError('invalid slug')
    this.#slug = config.slug
    this.#groupMode = config.groupMode ?? 'per-repo'
    this.#now = now
    this.http = new AppTransport(config.appId, config.privateKey, config.webhookSecret, request)
  }

  /** Drops all cached and in-flight tokens for an installation (called immediately on installation deleted/suspend webhooks). */
  invalidateInstallation(installationId: number): void {
    const prefix = `${installationId}:`
    for (const key of this.#tokens.keys()) {
      if (key.startsWith(prefix)) this.#tokens.delete(key)
    }
    for (const [key, flight] of this.#mintingTokens) {
      if (key.startsWith(prefix)) {
        flight.invalidated = true
        this.#mintingTokens.delete(key)
      }
    }
  }

  /** Drops the cached/in-flight single-repo actions:read token when a repository is removed or deleted. */
  invalidateRepo(installationId: number, repoId: number): void {
    const key = `${installationId}:actions:${repoId}`
    this.#tokens.delete(key)
    const flight = this.#mintingTokens.get(key)
    if (flight) {
      flight.invalidated = true
      this.#mintingTokens.delete(key)
    }
  }

  async #getCachedToken(key: string, installationId: number, permissions: Permissions, repositoryId?: number): Promise<{ token: string; cached: boolean }> {
    const now = this.#now()
    const hit = this.#tokens.get(key)
    if (hit && hit.expiresAt > now) return { token: hit.token, cached: true }
    if (hit) this.#tokens.delete(key)
    let flight = this.#mintingTokens.get(key)
    if (!flight) {
      const created: { promise: Promise<string>; invalidated: boolean } = { promise: undefined as unknown as Promise<string>, invalidated: false }
      const promise = (async () => {
        const minted = await this.http.tokenWithExpiry(installationId, permissions, repositoryId)
        const settledAt = this.#now()
        const expiresAt = minted.expiresAt !== null
          ? Math.min(settledAt + INSTALL_TOKEN_TTL_MS, minted.expiresAt - INSTALL_TOKEN_SAFETY_MS)
          : settledAt + INSTALL_TOKEN_TTL_MS
        if (!created.invalidated && expiresAt > settledAt) {
          this.#tokens.delete(key)
          while (this.#tokens.size >= MAX_TOKEN_CACHE_ENTRIES) {
            const oldest = this.#tokens.keys().next().value
            if (oldest === undefined) break
            this.#tokens.delete(oldest)
          }
          this.#tokens.set(key, { token: minted.token, expiresAt })
        }
        return minted.token
      })()
      created.promise = promise
      flight = created
      this.#mintingTokens.set(key, created)
      const done = () => {
        if (this.#mintingTokens.get(key) === created) this.#mintingTokens.delete(key)
      }
      void promise.then(done, done)
    }
    return { token: await flight.promise, cached: false }
  }

  async #withCachedToken<T>(key: string, installationId: number, permissions: Permissions, repositoryId: number | undefined, work: (token: string) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let token: string | undefined
      let cached = false
      try {
        ;({ token, cached } = await this.#getCachedToken(key, installationId, permissions, repositoryId))
        return await work(token)
      } catch (error) {
        if (error instanceof GitHubError && error.status === 401) {
          if (this.#tokens.get(key)?.token === token) this.#tokens.delete(key)
          if (cached && attempt === 0) continue
        }
        if (error instanceof GitHubError && error.suspended) {
          this.invalidateInstallation(installationId)
          if (!(error instanceof RepoUnavailableError)) {
            throw new RepoUnavailableError(error.message, error.status, true)
          }
        } else if (error instanceof RepoUnavailableError) {
          if (token === undefined || this.#tokens.get(key)?.token === token) this.#tokens.delete(key)
        }
        throw error
      }
    }
    throw new GitHubError('unreachable')
  }

  hearNames(listener: NameListener): void {
    this.http.heard = listener
  }

  installUrl(): string {
    return `${WEB}/apps/${this.#slug}/installations/new`
  }

  verifyWebhook(raw: string, signature: string): boolean {
    return this.http.verifyWebhook(raw, signature)
  }

  async installation(installationId: number): Promise<AppInstallation | null> {
    return this.http.installation(installationId)
  }

  /** Whether the GitHub account with this id is an admin of the repository right now. */
  async isAdmin(target: RunnerTarget, accountId: number): Promise<boolean> {
    if (!isId(accountId)) throw new GitHubError('invalid account id')
    assertTarget(target)
    const { token, fullName } = await this.http.access(target.installationId, target.repoId, { metadata: 'read' }, false)
    const auth = `Bearer ${token}`
    try {
      const account = await this.http.json(`${API}/user/${accountId}`, { auth })
      if (!isObject(account) || account.id !== accountId || !isText(account.login)) throw new GitHubError('invalid GitHub response')
      const access = await this.http.json(`${API}/repos/${fullName}/collaborators/${encodeURIComponent(account.login)}/permission`, { auth })
      // The login was read a moment ago and may belong to another account by now.
      return isObject(access) && access.permission === 'admin' && isObject(access.user) && access.user.id === accountId
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return false
      throw error
    }
  }

  /** The repository, when this app is installed on it and the GitHub account with this id is an admin of it right now; otherwise null. */
  async adminRepository(fullName: string, accountId: number): Promise<InstalledRepository | null> {
    if (!FULL_NAME.test(fullName)) throw new GitHubError('invalid repository name')
    const installation = await this.http.repositoryInstallation(fullName)
    if (!installation || installation.suspended || installation.type !== this.accountType) return null
    try {
      const token = await this.http.token(installation.id, { metadata: 'read' })
      const repo = await this.http.unlessGone(this.http.json(`${API}/repos/${fullName}`, { auth: `Bearer ${token}` }))
      if (!isObject(repo) || !isId(repo.id) || !isText(repo.full_name) || !FULL_NAME.test(repo.full_name)) throw new GitHubError('invalid GitHub response')
      const target = { installationId: installation.id, repoId: repo.id, fullName: repo.full_name, personal: installation.type === 'User' }
      return await this.isAdmin(target, accountId)
        ? { id: repo.id, fullName: repo.full_name, installationId: installation.id, private: repo.private !== false }
        : null
    } catch (error) {
      if (error instanceof RepoUnavailableError) return null
      throw error
    }
  }

  /** One Actions job as GitHub sees it; null when GitHub no longer has it. */
  async job(target: RunnerTarget, jobId: number): Promise<{ status: string; conclusion: string | null; private?: true; runnerName?: string | null; runnerId?: number | null; startedAt?: number | null; completedAt?: number | null } | null> {
    if (!isId(jobId)) throw new GitHubError('invalid job id')
    assertTarget(target)
    return this.#withCachedToken(
      `${target.installationId}:actions:${target.repoId}`,
      target.installationId,
      { actions: 'read' },
      target.repoId,
      async (token) => {
        const live = await this.http.live(token, target.repoId, false)
        let job: unknown
        try {
          job = await this.http.json(`${API}/repos/${live.fullName}/actions/jobs/${jobId}`, { auth: `Bearer ${token}` })
        } catch (error) {
          if (error instanceof GitHubError && error.status === 404) return null
          throw error
        }
        if (!isObject(job) || !isText(job.status)) throw new GitHubError('invalid GitHub response')
        const out: { status: string; conclusion: string | null; private?: true; runnerName?: string | null; runnerId?: number | null; startedAt?: number | null; completedAt?: number | null } = {
          status: job.status, conclusion: isText(job.conclusion) ? job.conclusion : null };
        if (live.private) out.private = true;
        if (isText(job.runner_name)) out.runnerName = job.runner_name;
        if (isId(job.runner_id)) out.runnerId = job.runner_id;
        const startedAt = isText(job.started_at) ? Date.parse(job.started_at) : NaN;
        const completedAt = isText(job.completed_at) ? Date.parse(job.completed_at) : NaN;
        if (Number.isFinite(startedAt)) out.startedAt = startedAt;
        if (Number.isFinite(completedAt)) out.completedAt = completedAt;
        return out
      },
    )
  }

  /**
   * A one-time runner for exactly one job, registered in the organization's OpenCI runner group, which only the
   * repositories OpenCI served can use. The encoded configuration goes only to the caller: it is never logged,
   * cached or put in an error message.
   */
  async jitConfig(target: RunnerTarget, name: string, labels: string | readonly string[]): Promise<{ runnerId: number; encoded: string }> {
    const labelList = normalizeRunnerLabels(name, labels)
    const org = organization(target)
    const groupName = this.#groupMode === 'per-repo' ? repoRunnerGroup(target.repoId) : RUNNER_GROUP
    const key = this.#groupKey(org, groupName)
    return this.#withCachedToken(`${target.installationId}:org_runners`, target.installationId, ORG_RUNNERS, undefined, async (token) => {
      const auth = `Bearer ${token}`
      let groupId = await this.http.unlessGone(this.#group(org, groupName, auth))
      try {
        await this.http.fetch(`${API}/orgs/${org}/actions/runner-groups/${groupId}/repositories/${target.repoId}`, { method: 'PUT', auth }, 204)
      } catch (error) {
        if (error instanceof GitHubError && error.status === 422) {
          throw new RepoUnavailableError(error.message, error.status, error.suspended)
        }
        if (!(error instanceof GitHubError && error.status === 404)) throw error
        // The group was deleted in the organization settings: forget it and make it again once.
        if (this.#groups.get(key)?.id === groupId) this.#groups.delete(key)
        groupId = await this.http.unlessGone(this.#group(org, groupName, auth))
        // A second 404 here means the organization or the repository is gone, not the group: stop retrying.
        await this.http.unlessGone(
          this.http.fetch(`${API}/orgs/${org}/actions/runner-groups/${groupId}/repositories/${target.repoId}`, { method: 'PUT', auth }, 204),
        )
      }
      const made = await this.http.unlessGone(
        this.http.json(
          `${API}/orgs/${org}/actions/runners/generate-jitconfig`,
          { method: 'POST', auth, body: { name, runner_group_id: groupId, labels: labelList, work_folder: '_work' } },
          201,
        ),
      )
      return madeRunner(made)
    })
  }

  #groupKey(org: string, groupName: string): string {
    return `${org.toLowerCase()}:${groupName}`
  }

  #cachedGroupId(org: string, groupName: string): number | undefined {
    const key = this.#groupKey(org, groupName)
    const entry = this.#groups.get(key)
    if (!entry) return undefined
    if (this.#now() - entry.at >= GROUP_CACHE_TTL_MS) {
      this.#groups.delete(key)
      return undefined
    }
    return entry.id
  }

  #rememberGroup(org: string, groupName: string, id: number): void {
    const now = this.#now()
    for (const [k, entry] of this.#groups) {
      if (now - entry.at >= GROUP_CACHE_TTL_MS) this.#groups.delete(k)
    }
    const key = this.#groupKey(org, groupName)
    this.#groups.delete(key)
    while (this.#groups.size >= MAX_GROUP_CACHE_ENTRIES) {
      const oldest = this.#groups.keys().next().value
      if (oldest === undefined) break
      this.#groups.delete(oldest)
    }
    this.#groups.set(key, { id, at: now })
  }

  async #findGroup(org: string, groupName: string, auth: string): Promise<Record<string, unknown> | undefined> {
    for (let page = 1; page <= MAX_LINK_PAGES; page++) {
      const list = await this.http.json(`${API}/orgs/${encodeURIComponent(org)}/actions/runner-groups?per_page=100&page=${page}`, { auth })
      const groups = isObject(list) && Array.isArray(list.runner_groups) ? list.runner_groups : []
      const found = groups.find((group): group is Record<string, unknown> => isObject(group) && group.name === groupName)
      if (found) return found
      if (groups.length < 100) break
    }
    return undefined
  }

  /** The organization's runner group id, created when missing; concurrent calls for one group share one creation. */
  async #group(org: string, groupName: string, auth: string): Promise<number> {
    const key = this.#groupKey(org, groupName)
    const known = this.#cachedGroupId(org, groupName)
    if (known !== undefined) return known
    const found = await this.#findGroup(org, groupName, auth)
    if (found) {
      if (!isId(found.id)) throw new GitHubError('invalid GitHub response')
      const id = found.id
      if (found.allows_public_repositories !== true || found.visibility !== 'selected') {
        await this.http.fetch(`${API}/orgs/${org}/actions/runner-groups/${id}`, { method: 'PATCH', auth, body: { name: groupName, visibility: 'selected', allows_public_repositories: true } }, 200)
      }
      this.#rememberGroup(org, groupName, id)
      return id
    }
    // Another call may have created the group while this one listed.
    const created = this.#cachedGroupId(org, groupName)
    if (created !== undefined) return created
    let creating = this.#creatingGroups.get(key)
    if (!creating) {
      creating = this.#createGroup(org, groupName, auth)
      this.#creatingGroups.set(key, creating)
      const settled = creating
      const done = () => {
        if (this.#creatingGroups.get(key) === settled) this.#creatingGroups.delete(key)
      }
      void creating.then(done, done)
    }
    return creating
  }

  /** Creates the organization's runner group once and remembers its id for later calls. */
  async #createGroup(org: string, groupName: string, auth: string): Promise<number> {
    const made = await this.http.json(
      `${API}/orgs/${org}/actions/runner-groups`,
      { method: 'POST', auth, body: { name: groupName, visibility: 'selected', allows_public_repositories: true } },
      201,
    )
    if (!isObject(made) || !isId(made.id)) throw new GitHubError('invalid GitHub response')
    this.#rememberGroup(org, groupName, made.id)
    return made.id
  }

  /** Removes a repository from its OpenCI runner group (and legacy shared OpenCI group in per-repo mode). Never deletes the group itself so customer-added repositories or in-flight runners cannot be affected. Missing group or repository (404) counts as removed. */
  async removeRepoFromGroup(target: RunnerTarget): Promise<void> {
    const org = organization(target)
    return this.#withCachedToken(`${target.installationId}:org_runners`, target.installationId, ORG_RUNNERS, undefined, async (token) => {
      const auth = `Bearer ${token}`
      const perRepoGroup = repoRunnerGroup(target.repoId)
      const names = this.#groupMode === 'per-repo' ? [perRepoGroup, RUNNER_GROUP] : [RUNNER_GROUP]
      let firstError: unknown
      for (const groupName of names) {
        const isPerRepo = this.#groupMode === 'per-repo' && groupName === perRepoGroup
        try {
          let groupId = this.#cachedGroupId(org, groupName)
          if (groupId === undefined) {
            const found = await this.#findGroup(org, groupName, auth)
            if (!found) continue
            if (!isId(found.id)) throw new GitHubError('invalid GitHub response')
            groupId = found.id
          }
          try {
            await this.http.fetch(`${API}/orgs/${org}/actions/runner-groups/${groupId}/repositories/${target.repoId}`, { method: 'DELETE', auth }, 204)
          } catch (error) {
            if (!(error instanceof GitHubError && error.status === 404)) throw error
          }
        } catch (error) {
          firstError ??= error
        } finally {
          if (isPerRepo) this.#groups.delete(this.#groupKey(org, groupName))
        }
      }
      if (firstError) throw firstError
    })
  }

  /** Removes a runner that never took its job. Already gone (404) counts as removed. */
  async deleteRunner(target: RunnerTarget, runnerId: number): Promise<void> {
    if (!isId(runnerId)) throw new GitHubError('invalid runner id')
    const org = organization(target)
    await this.#withCachedToken(`${target.installationId}:org_runners`, target.installationId, ORG_RUNNERS, undefined, async (token) => {
      try {
        await this.http.fetch(`${API}/orgs/${org}/actions/runners/${runnerId}`, { method: 'DELETE', auth: `Bearer ${token}` }, 204)
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error
      }
    })
  }
}

/**
 * The separate app for repositories of a personal account. GitHub registers runners there only with repository
 * Administration, which can also change or delete the repository. So organizations never see that permission, and this
 * class uses it only to register and remove runners, each time with a token for the one repository that is revoked right after.
 */
export class PersonalRunnersApp extends RunnersApp {
  protected override readonly accountType = 'User'
  readonly #report: (message: string) => void

  constructor(config: RunnersConfig, report: (message: string) => void = console.error, request: typeof fetch = fetch) {
    super(config, request)
    this.#report = report
  }

  override async jitConfig(target: RunnerTarget, name: string, labels: string | readonly string[]): Promise<{ runnerId: number; encoded: string }> {
    const labelList = normalizeRunnerLabels(name, labels)
    return this.#administer(target, async (runners, auth) => madeRunner(await this.http.unlessGone(
      // Repositories have no runner groups: 1 is the only one GitHub accepts here.
      this.http.json(`${runners}/generate-jitconfig`, { method: 'POST', auth, body: { name, runner_group_id: 1, labels: labelList, work_folder: '_work' } }, 201),
    )))
  }

  override async deleteRunner(target: RunnerTarget, runnerId: number): Promise<void> {
    if (!isId(runnerId)) throw new GitHubError('invalid runner id')
    await this.#administer(target, async (runners, auth) => {
      try {
        await this.http.fetch(`${runners}/${runnerId}`, { method: 'DELETE', auth }, 204)
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error
      }
    })
  }

  override async removeRepoFromGroup(_target: RunnerTarget): Promise<void> {
    // Personal repositories do not have runner groups.
  }

  async #administer<T>(target: RunnerTarget, use: (runners: string, auth: string) => Promise<T>): Promise<T> {
    assertTarget(target)
    const token = await this.http.token(target.installationId, { administration: 'write' }, target.repoId)
    const auth = `Bearer ${token}`
    try {
      return await use(`${API}/repos/${(await this.http.live(token, target.repoId)).fullName}/actions/runners`, auth)
    } finally {
      // The runner is already registered or removed: losing that result over an unrevoked token would leak the runner.
      await this.http.fetch(`${API}/installation/token`, { method: 'DELETE', auth }, 204).catch((error: unknown) => {
        this.#report(`OpenCI: runner token for repository ${target.repoId} not revoked: ${error instanceof Error ? error.message : 'unknown'}`)
      })
    }
  }
}

/** Sends each repository to the app that serves it: OpenCI Runners for organizations, the personal app for personal accounts. */
export class RunnerApps {
  constructor(private organizations: RunnersApp | null, private personal: PersonalRunnersApp | null) {}

  #app(target: RunnerTarget): RunnersApp {
    const app = target.personal ? this.personal : this.organizations
    if (!app) throw new RepoUnavailableError('runner app is not configured')
    return app
  }

  async job(target: RunnerTarget, jobId: number) {
    return this.#app(target).job(target, jobId)
  }

  async jitConfig(target: RunnerTarget, name: string, labels: string | readonly string[]) {
    return this.#app(target).jitConfig(target, name, labels)
  }

  async installation(installationId: number, personal = false): Promise<AppInstallation | null> {
    const app = personal ? this.personal : this.organizations
    if (!app) throw new RepoUnavailableError('runner app is not configured')
    return app.installation(installationId)
  }

  async deleteRunner(target: RunnerTarget, runnerId: number) {
    return this.#app(target).deleteRunner(target, runnerId)
  }

  async removeRepoFromGroup(target: RunnerTarget): Promise<void> {
    return this.#app(target).removeRepoFromGroup(target)
  }

  async isAdmin(target: RunnerTarget, accountId: number) {
    return this.#app(target).isAdmin(target, accountId)
  }

  invalidateInstallation(installationId: number, personal = false): void {
    (personal ? this.personal : this.organizations)?.invalidateInstallation(installationId)
  }

  invalidateRepo(installationId: number, repoId: number, personal = false): void {
    (personal ? this.personal : this.organizations)?.invalidateRepo(installationId, repoId)
  }
}

const ORG_RUNNERS: Permissions = { organization_self_hosted_runners: 'write' }

function normalizeRunnerLabels(name: string, labels: string | readonly string[]): string[] {
  if (!RUNNER_NAME.test(String(name))) throw new GitHubError('invalid runner name')
  const list = typeof labels === 'string' ? [labels] : [...labels]
  if (!list.length || list.some((label) => !RUNNER_NAME.test(String(label)))) throw new GitHubError('invalid runner name')
  return list
}

function parseInstallation(data: unknown): AppInstallation {
  if (!isObject(data) || !isId(data.id) || !isObject(data.account) || !isId(data.account.id) || !isText(data.account.login)) {
    throw new GitHubError('invalid GitHub response')
  }
  const type = data.account.type
  if (type !== 'Organization' && type !== 'User') throw new GitHubError('invalid GitHub response')
  return { id: data.id, accountId: data.account.id, login: data.account.login, type, suspended: isSuspended(data) }
}

function madeRunner(made: unknown): { runnerId: number; encoded: string } {
  if (!isObject(made) || !isObject(made.runner) || !isId(made.runner.id) || !isText(made.encoded_jit_config)) {
    throw new GitHubError('invalid GitHub response')
  }
  return { runnerId: made.runner.id, encoded: made.encoded_jit_config }
}

function assertTarget(target: RunnerTarget): void {
  if (!isId(target?.installationId) || !isId(target.repoId) || !FULL_NAME.test(String(target.fullName))) throw new GitHubError('invalid repository')
}

function organization(target: RunnerTarget): string {
  assertTarget(target)
  return target.fullName.split('/')[0]!
}

function parseOrigin(origin: string): string {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    throw new GitHubError('invalid origin')
  }
  if (!/^https?:$/.test(url.protocol) || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new GitHubError('invalid origin')
  }
  return url.origin
}

function adminRepository(item: unknown, installationId: number, publicOnly: boolean): Repository | undefined {
  if (!isObject(item) || !isId(item.id) || !isText(item.full_name) || !FULL_NAME.test(item.full_name) || !isText(item.default_branch)) return undefined
  if (typeof item.private !== 'boolean' || (publicOnly && item.private) || !isObject(item.permissions) || item.permissions.admin !== true) return undefined
  const pushedAt = isText(item.pushed_at) ? Date.parse(item.pushed_at) : NaN
  return {
    id: item.id,
    fullName: item.full_name,
    installationId,
    defaultBranch: item.default_branch,
    ...(item.private ? { private: true } : {}),
    ...(Number.isNaN(pushedAt) ? {} : { pushedAt }),
  }
}

function isSuspended(installation: Record<string, unknown>): boolean {
  return installation.suspended_at !== null && installation.suspended_at !== undefined
}
