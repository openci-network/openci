import { Database as SqliteDatabase } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config";
import { account, creditPolicy, leaderboard, rebuildAccountBalances, syncDirtyBalances } from "./credits";
import { openDb } from "./db";
import { ChargeFill } from "./sponsor-charge";
import { Store } from "./store";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_SPONSOR_ONLY: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!loaded.ok) throw new Error("bad config");
const dbs: ReturnType<typeof openDb>[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function rawBalance(db: ReturnType<typeof openDb>, userId: number) {
  const earned = db.query<{ n: number }, [number]>(
    "SELECT COALESCE(SUM(seconds), 0) AS n FROM credit_contributions WHERE user_id = ?",
  ).get(userId)!.n;
  const directSpent = db.query<{ n: number }, [number]>(
    `SELECT COALESCE((SELECT SUM(o.seconds) FROM sponsor_orders o JOIN runs u ON u.id = o.run_id
       WHERE u.user_id = ?1 AND o.payer IS NULL AND o.seconds > 0 AND (u.status <> 'error' OR o.tests_ran = 1 OR o.disk_billed = 1)), 0)
     + COALESCE((SELECT SUM(o.seconds) FROM sponsor_orders o JOIN runs u ON u.id = o.run_id
       WHERE o.payer = ?1 AND o.seconds > 0 AND (u.status <> 'error' OR o.tests_ran = 1 OR o.disk_billed = 1)), 0) AS n`,
  ).get(userId)!.n;
  const debt = db.query<{ n: number }, [number]>(
    `SELECT COALESCE((SELECT d.debt FROM deleted_usage d JOIN users a ON a.github_id = d.github_id WHERE a.id = ?1), 0)
     + COALESCE((SELECT SUM(o.seconds) FROM deleted_runs l JOIN users a ON a.github_id = l.github_id
         JOIN sponsor_orders o ON o.run_id = l.run_id JOIN runs u ON u.id = l.run_id
         WHERE a.id = ?1 AND l.owed = 1 AND o.seconds > 0 AND (u.status <> 'error' OR o.tests_ran = 1 OR o.disk_billed = 1)), 0) AS n`,
  ).get(userId)!.n;
  const spent = directSpent + debt;
  return { earned, spent, balance: earned - spent };
}

test("materialized account_balances stays exact across contributions, orders, raw status/verdict flips, payer swaps and account deletion", async () => {
  const db = openDb(":memory:");
  dbs.push(db);
  let now = 1_800_000_000_000;
  const store = new Store(db, loaded.config, () => now);
  const policy = creditPolicy({});

  const u1 = store.upsertUser("u1@example.test", 101);
  const u2 = store.upsertUser("u2@example.test", 102);
  db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'o/r1', 1, 'main', 1)");

  const assertExact = (ids: number[]) => {
    for (const id of ids) {
      const mat = account(db, id, policy);
      const raw = rawBalance(db, id);
      expect({ earned: mat.earned, spent: mat.spent, balance: mat.balance }).toEqual(raw);
    }
  };

  // Contributions update earned incrementally without marking spent dirty
  db.run("INSERT INTO credit_contributions(user_id, seconds, since, until, at) VALUES (?, 500, 1, 2, 2)", [u1]);
  expect(db.query<{ earned: number; dirty: number }, [number]>("SELECT earned, dirty FROM account_balances WHERE user_id = ?").get(u1))
    .toEqual({ earned: 500, dirty: 0 });
  assertExact([u1, u2]);

  // Run + sponsor_order insert marks u1 dirty; read-only account() computes exact balance without writing
  db.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at) VALUES ('r1', 1, 'o/r1', 'a', ?, 'passed', 10)", [u1]);
  db.run("INSERT INTO sponsor_orders(run_id, state, requested_at, finished_at, seconds) VALUES ('r1', 'closed', 10, 20, 120)");
  const beforeRead = db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
  assertExact([u1, u2]);
  expect(db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n).toBe(beforeRead);
  // syncDirtyBalances refreshes the materialized row once, then repeated calls are a no-op
  expect(syncDirtyBalances(db, u1)).toBe(1);
  expect(syncDirtyBalances(db, u1)).toBe(0);
  assertExact([u1, u2]);

  const dirty = (uid: number) => db.query<{ dirty: number }, [number]>("SELECT dirty FROM account_balances WHERE user_id = ?").get(uid)?.dirty;

  // Flip status to error -> uncharged; flip tests_ran=1 -> charged; flip tests_ran=0, disk_billed=1 -> charged.
  // Syncing to clean before each mutation verifies the SQLite triggers always flip dirty back to 1, including compound updates.
  expect(dirty(u1)).toBe(0);
  db.run("UPDATE runs SET status = 'error' WHERE id = 'r1'");
  expect(dirty(u1)).toBe(1);
  assertExact([u1, u2]);
  syncDirtyBalances(db, u1);
  expect(dirty(u1)).toBe(0);

  db.run("UPDATE sponsor_orders SET tests_ran = 1 WHERE run_id = 'r1'");
  expect(dirty(u1)).toBe(1);
  assertExact([u1, u2]);
  syncDirtyBalances(db, u1);

  db.run("UPDATE sponsor_orders SET tests_ran = 0, disk_billed = 1 WHERE run_id = 'r1'");
  expect(dirty(u1)).toBe(1);
  assertExact([u1, u2]);
  syncDirtyBalances(db, u1);

  // Compound update touching tests_ran alongside non-billing column last_seen must still trigger dirty = 1
  db.run("UPDATE sponsor_orders SET tests_ran = 1, last_seen = 999 WHERE run_id = 'r1'");
  expect(dirty(u1)).toBe(1);
  assertExact([u1, u2]);
  syncDirtyBalances(db, u1);

  // Payer override transfers charge from u1 to u2 and marks both accounts dirty
  db.run("UPDATE sponsor_orders SET payer = ? WHERE run_id = 'r1'", [u2]);
  expect([dirty(u1), dirty(u2)]).toEqual([1, 1]);
  assertExact([u1, u2]);
  expect(leaderboard(db, policy).board).toEqual([
    { rank: 1, earned: 500, spent: 0, balance: 500 },
    { rank: 2, earned: 0, spent: 120, balance: -120 },
  ]);

  // ChargeFill.fillJit updating charged_uusd on a closed order succeeds even when ab_sponsor_upd trigger runs alongside it
  db.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, source) VALUES ('r2', 1, 'o/r1', 'b', ?, 'passed', ?, 'jit')", [u1, now - 5_000]);
  db.run("INSERT INTO sponsor_orders(run_id, order_id, state, requested_at, finished_at, seconds, charged_uusd, provider) VALUES ('r2', 'rj_chargefill0001', 'closed', ?, ?, 30, NULL, 'sponsor')", [now - 5_000, now - 1_000]);
  syncDirtyBalances(db);
  const seenProviders: (string | undefined)[] = [];
  const logs: string[] = [];
  const fill = new ChargeFill(db, () => now, (m) => logs.push(m));
  await fill.fillJit({
    listings: async () => new Map([["box-1", { provider: true, rate: 2 }]]),
    runnerJob: async (id, _listings, provider) => {
      seenProviders.push(provider);
      return { id, ref: "r2", status: "done", runner: "box-1", start: now - 5_000, end: now - 1_000, seconds: 30, charged: 60, rate: 2, providerListing: true, noCharge: false };
    },
    runnerJobs: async () => [],
  });
  expect(seenProviders).toEqual(["sponsor"]);
  expect(logs).toEqual(["charge fill r2: filled 60 uusd from sponsor order rj_chargefill0001"]);
  expect(db.query<{ charged_uusd: number | null }, []>("SELECT charged_uusd FROM sponsor_orders WHERE run_id = 'r2'").get()).toEqual({ charged_uusd: 60 });
  assertExact([u1, u2]);

  // Deleting u2 keeps debt under github_id=102 and re-signing up inherits it accurately
  store.deleteUser(u2);
  const u2Again = store.upsertUser("u2@example.test", 102);
  assertExact([u1, u2Again]);
  expect(account(db, u2Again, policy).balance).toBe(-120);

  // Full rebuild preserves identical balances
  expect(rebuildAccountBalances(db)).toBe(2);
  assertExact([u1, u2Again]);

  // syncDirtyBalances on a nonexistent/deleted userId is an atomic no-op (no FK failure, no bogus row)
  expect(syncDirtyBalances(db, 999_999)).toBe(0);
  expect(db.query("SELECT 1 FROM account_balances WHERE user_id = 999999").get()).toBeNull();
});

test("openDb upgrades a legacy pre-2pool database without pool/provider/listing columns, recreates triggers and indexes, and marks compound public_until updates dirty", () => {
  const dir = mkdtempSync(join(tmpdir(), "openci-legacy-db-"));
  dirs.push(dir);
  const path = join(dir, "legacy.sqlite");
  // Simulate a production database from commit 0cd7309 (pre-2pool sponsor_orders, old runs_checks_due, old ab_sponsor_upd).
  const raw = new SqliteDatabase(path);
  raw.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, github_id INTEGER UNIQUE, created_at INTEGER NOT NULL);
    CREATE TABLE repos (id INTEGER PRIMARY KEY, full_name TEXT NOT NULL, installation_id INTEGER NOT NULL, default_branch TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, enabled_by INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE runs (id TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, repo TEXT NOT NULL, pr INTEGER, sha TEXT NOT NULL, user_id INTEGER, status TEXT NOT NULL, lease TEXT, leased_at INTEGER, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, log TEXT, check_id INTEGER, check_stage TEXT, check_tries INTEGER NOT NULL DEFAULT 0, check_next_at INTEGER, check_reported INTEGER NOT NULL DEFAULT 0, gh_job_id INTEGER, runner_label TEXT, source TEXT, gh_install INTEGER, gh_personal INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX runs_checks_due ON runs(created_at, id) WHERE check_stage IS NULL;
    CREATE TABLE sponsor_orders (run_id TEXT PRIMARY KEY, order_id TEXT, state TEXT NOT NULL, runner TEXT, requested_at INTEGER, started_at INTEGER, ended_at INTEGER, finished_at INTEGER, seconds INTEGER, reserved INTEGER NOT NULL DEFAULT 0, charged_uusd INTEGER, capacity_limited INTEGER NOT NULL DEFAULT 0, last_seen INTEGER, tests_ran INTEGER NOT NULL DEFAULT 0, neutral_reason TEXT, bigger INTEGER NOT NULL DEFAULT 0, disk_billed INTEGER NOT NULL DEFAULT 0, needs_bigger INTEGER NOT NULL DEFAULT 0, not_public INTEGER NOT NULL DEFAULT 0, public_until INTEGER, payer INTEGER, gh_runner INTEGER, close_reason TEXT, ref_run TEXT);
    CREATE TABLE account_balances (user_id INTEGER PRIMARY KEY, earned INTEGER NOT NULL DEFAULT 0, spent INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 1);
    CREATE TRIGGER ab_sponsor_upd AFTER UPDATE OF seconds, payer, tests_ran, disk_billed ON sponsor_orders WHEN OLD.public_until IS NEW.public_until BEGIN UPDATE account_balances SET dirty = 1; END;
    INSERT INTO users(id, email, github_id, created_at) VALUES (1, 'legacy@example.test', 401, 1);
    INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'o/r', 1, 'main', 1);
    INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at) VALUES ('legacy-run', 1, 'o/r', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'error', 10);
    INSERT INTO sponsor_orders(run_id, state, requested_at, finished_at, seconds) VALUES ('legacy-run', 'closed', 10, 20, 45);
  `);
  raw.close();

  const db = openDb(path);
  dbs.push(db);
  // 1. sponsor_orders_restricted_starting index was created AFTER ALTER TABLE ADD COLUMN pool
  const restrictedIdx = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'sponsor_orders_restricted_starting'").get();
  expect(restrictedIdx?.sql).toContain("pool = 'restricted'");
  // 2. runs_checks_due was upgraded to exclude JIT runs
  const checksIdx = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'runs_checks_due'").get();
  expect(checksIdx?.sql).toContain("runs.source IS NULL OR runs.source = 'plan'");
  // 3. ab_sponsor_upd was upgraded so compound updates touching both tests_ran and public_until still mark dirty = 1
  const trig = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'ab_sponsor_upd'").get();
  expect(trig?.sql).not.toContain("public_until");
  syncDirtyBalances(db, 1);
  expect(db.query<{ dirty: number }, []>("SELECT dirty FROM account_balances WHERE user_id = 1").get()).toEqual({ dirty: 0 });
  db.run("UPDATE sponsor_orders SET tests_ran = 1, public_until = 999999 WHERE run_id = 'legacy-run'");
  expect(db.query<{ dirty: number }, []>("SELECT dirty FROM account_balances WHERE user_id = 1").get()).toEqual({ dirty: 1 });
  expect(account(db, 1, creditPolicy({})).spent).toBe(45);
});

test("ChargeFill.fillJit fetches listings per provider so one provider failure never poisons another provider's charge settlement", async () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, loaded.config, () => now);
  const u1 = store.upsertUser("fill@example.test", 501);
  db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'o/r1', 1, 'main', 1)");
  db.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, source) VALUES ('rf-1', 1, 'o/r1', 'a', ?, 'passed', ?, 'jit')", [u1, now - 5_000]);
  db.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, source) VALUES ('rf-2', 1, 'o/r1', 'b', ?, 'passed', ?, 'jit')", [u1, now - 5_000]);
  db.run("INSERT INTO sponsor_orders(run_id, order_id, state, requested_at, finished_at, seconds, charged_uusd, provider) VALUES ('rf-1', 'rj_fb00000000000001', 'closed', ?, ?, 20, NULL, 'sponsor')", [now - 5_000, now - 1_000]);
  db.run("INSERT INTO sponsor_orders(run_id, order_id, state, requested_at, finished_at, seconds, charged_uusd, provider) VALUES ('rf-2', 'rj_vp00000000000002', 'closed', ?, ?, 20, NULL, 'vps')", [now - 5_000, now - 1_000]);

  const queriedListings: (string | undefined)[] = [];
  const fill = new ChargeFill(db, () => now, () => {});
  await fill.fillJit({
    listings: async (provider) => {
      queriedListings.push(provider);
      if (provider === "vps") throw new Error("vps down");
      return new Map([["box-1", { provider: true, rate: 2 }]]);
    },
    runnerJob: async (id, listings, provider) => ({
      id,
      ref: provider === "sponsor" ? "rf-1" : "rf-2",
      status: "done",
      runner: "box-1",
      start: now - 5_000,
      end: now - 1_000,
      seconds: 20,
      charged: 40,
      rate: 2,
      providerListing: listings.get("box-1")?.provider ?? false,
      noCharge: false,
    }),
    runnerJobs: async () => [],
  });
  expect(queriedListings.sort()).toEqual(["sponsor", "vps"]);
  // Sponsor order settled despite vps listings() failing; vps order stayed NULL for retry.
  expect(db.query<{ charged_uusd: number | null }, []>("SELECT charged_uusd FROM sponsor_orders WHERE run_id = 'rf-1'").get()).toEqual({ charged_uusd: 40 });
  expect(db.query<{ charged_uusd: number | null }, []>("SELECT charged_uusd FROM sponsor_orders WHERE run_id = 'rf-2'").get()).toEqual({ charged_uusd: null });
});

test("account_balances triggers handle sponsor_orders DELETE, contribution UPDATE/DELETE, and isolate backend='vps' orders + upgrade backfill", () => {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, loaded.config, () => now);
  const u1 = store.upsertUser("trig@example.test", 601);
  const u2 = store.upsertUser("trig2@example.test", 602);
  const policy = creditPolicy({});

  db.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'o/r1', 1, 'main', 1)");
  // Contribution INSERT -> UPDATE -> DELETE
  db.run("INSERT INTO credit_contributions(user_id, since, until, seconds, at) VALUES (?, 1, 2, 100, ?)", [u1, now]);
  expect(account(db, u1, policy).earned).toBe(100);
  db.run("UPDATE credit_contributions SET seconds = 140 WHERE user_id = ? AND since = 1", [u1]);
  expect(account(db, u1, policy).earned).toBe(140);
  db.run("UPDATE credit_contributions SET user_id = ? WHERE user_id = ? AND since = 1", [u2, u1]);
  expect(account(db, u1, policy).earned).toBe(0);
  expect(account(db, u2, policy).earned).toBe(140);
  db.run("DELETE FROM credit_contributions WHERE user_id = ? AND since = 1", [u2]);
  expect(account(db, u2, policy).earned).toBe(0);

  // Sponsor order INSERT -> sync -> DELETE marks dirty and recalculates spent=0
  db.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, source) VALUES ('fb-del', 1, 'o/r1', 'a', ?, 'passed', ?, 'jit')", [u1, now]);
  db.run("INSERT INTO sponsor_orders(run_id, state, requested_at, finished_at, seconds, backend) VALUES ('fb-del', 'closed', ?, ?, 55, 'sponsor')", [now, now]);
  syncDirtyBalances(db, u1);
  expect(account(db, u1, policy).spent).toBe(55);
  db.run("DELETE FROM sponsor_orders WHERE run_id = 'fb-del'");
  expect(db.query<{ dirty: number }, [number]>("SELECT dirty FROM account_balances WHERE user_id = ?").get(u1)?.dirty).toBe(1);
  expect(account(db, u1, policy).spent).toBe(0);

  // Paid VPS order (backend='vps') never dirties or increments free credit account_balances.spent
  syncDirtyBalances(db, u1);
  db.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, source) VALUES ('vps-iso', 1, 'o/r1', 'b', ?, 'passed', ?, 'jit')", [u1, now]);
  db.run("INSERT INTO sponsor_orders(run_id, state, requested_at, finished_at, seconds, backend, provider, pool) VALUES ('vps-iso', 'closed', ?, ?, 300, 'vps', 'vps', 'free')", [now, now]);
  expect(db.query<{ dirty: number }, [number]>("SELECT dirty FROM account_balances WHERE user_id = ?").get(u1)?.dirty).toBe(0);
  expect(account(db, u1, policy).spent).toBe(0);

  // #681 -> #682 migration: existing backend='vps' orders with default sponsor/restricted are corrected to vps/free
  const dir = mkdtempSync(join(tmpdir(), "openci-vps-mig-"));
  const migPath = join(dir, "state.sqlite");
  const pre = openDb(migPath);
  pre.run("INSERT INTO users(id, email, github_id, created_at) VALUES (1, 'v@test.dev', 91, 1)");
  pre.run("INSERT INTO repos(id, full_name, installation_id, default_branch, updated_at) VALUES (1, 'o/v', 1, 'main', 1)");
  pre.run("INSERT INTO runs(id, repo_id, repo, sha, user_id, status, created_at, source) VALUES ('old-vps', 1, 'o/v', 'a', 1, 'running', 1, 'jit')");
  pre.run("INSERT INTO sponsor_orders(run_id, state, requested_at, backend, provider, pool) VALUES ('old-vps', 'running', 1, 'vps', 'sponsor', 'restricted')");
  pre.close();
  const post = openDb(migPath);
  dbs.push(post);
  expect(post.query<{ provider: string; pool: string }, []>("SELECT provider, pool FROM sponsor_orders WHERE run_id = 'old-vps'").get()).toEqual({ provider: "vps", pool: "free" });
});
