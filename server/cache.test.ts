import { afterEach, expect, test } from "bun:test";
import { SingleflightCache } from "./cache";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { openDb } from "./db";
import type { GitHubApi } from "./types";

const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

test("SingleflightCache deduplicates concurrent loads, expires by TTL, and respects invalidation during flight", async () => {
  let time = 1_000;
  const cache = new SingleflightCache<string, number>(2, () => time);
  let calls = 0;
  const gate = Promise.withResolvers<number>();
  const p1 = cache.getOrLoad("a", 500, () => { calls++; return gate.promise; });
  const p2 = cache.getOrLoad("a", 500, () => { calls++; return gate.promise; });
  gate.resolve(42);
  expect(await Promise.all([p1, p2])).toEqual([42, 42]);
  expect(calls).toBe(1);
  expect(cache.hits).toBe(1);
  expect(cache.misses).toBe(1);

  // Cached hit before TTL
  expect(await cache.getOrLoad("a", 500, () => 99)).toBe(42);
  expect(cache.hits).toBe(2);

  // Expired after TTL
  time += 500;
  expect(await cache.getOrLoad("a", 500, () => 99)).toBe(99);
  expect(cache.misses).toBe(2);

  // Bounded eviction keeps at most maxEntries
  cache.getSync("b", 500, () => 2);
  cache.getSync("c", 500, () => 3);
  expect(cache.size).toBe(2);

  // Invalidation while load is in-flight prevents storing stale result
  const slow = Promise.withResolvers<number>();
  const staleLoad = cache.getOrLoad("x", 500, () => slow.promise);
  cache.invalidate("x");
  slow.resolve(111);
  expect(await staleLoad).toBe(111);
  expect(await cache.getOrLoad("x", 500, () => 222)).toBe(222);
});

test("public endpoints expose cache headers, /api/me avoids full activity query, and /internal/metrics requires worker token", async () => {
  const loaded = loadConfig({
    OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_SPONSOR_ONLY: "1",
    OPENCI_WORKER_TOKEN: "w".repeat(40), GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b",
    GITHUB_APP_SLUG: "test", GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy",
  });
  if (!loaded.ok) throw new Error("bad config");
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  const github: GitHubApi = {
    hearNames: () => {}, authorizeUrl: () => "", login: async () => ({ email: "a@b.test", token: "tok", githubId: 1 }),
    revoke: async () => {}, accounts: async () => [], repositories: async () => [],
    resolve: async () => { throw new Error("unused"); }, currentName: async () => { throw new Error("unused"); },
    pullRequest: async () => { throw new Error("unused"); }, commitFiles: async () => null,
    verifyWebhook: () => false, check: async () => 1, installUrl: () => "https://github.com/apps/test/installations/new",
  };
  const app = createApp({ config: loaded.config, db, github, now: () => time });

  const act = await app.fetch(new Request("https://openci.test/api/activity"));
  expect(act.status).toBe(200);
  expect(act.headers.get("cache-control")).toContain("s-maxage=5");

  const cred = await app.fetch(new Request("https://openci.test/api/credits"));
  expect(cred.status).toBe(200);
  expect(cred.headers.get("cache-control")).toContain("s-maxage=10");

  // /internal/metrics requires exact worker bearer token and does NOT mark workerOnline
  expect((await app.fetch(new Request("https://openci.test/internal/metrics"))).status).toBe(401);
  expect((await app.fetch(new Request("https://openci.test/internal/metrics", {
    headers: { authorization: `Bearer ${"z".repeat(40)}` },
  }))).status).toBe(401);
  // Random unmatched 404 paths must collapse to OTHER UNMATCHED (no unbounded HTTP metric cardinality)
  for (let i = 0; i < 12; i++) {
    expect((await app.fetch(new Request(`https://openci.test/nonexistent-probe-${i}/sub`))).status).toBe(404);
  }
  const metricsRes = await app.fetch(new Request("https://openci.test/internal/metrics", {
    headers: { authorization: `Bearer ${"w".repeat(40)}` },
  }));
  expect(metricsRes.status).toBe(200);
  const meAfterScrape = await (await app.fetch(new Request("https://openci.test/api/me"))).json() as { workerOnline: boolean };
  expect(meAfterScrape.workerOnline).toBe(false);
  const body = await metricsRes.text();
  expect(body).toContain("openci_jit_queue_depth");
  expect(body).toContain("openci_cache_hits_total");
  expect(body).toContain("openci_http_requests_total");
  expect(body).toContain("openci_process_rss_bytes");
  expect(body).toContain('route="OTHER UNMATCHED"');
  expect(body).not.toContain("nonexistent-probe-");

  // Prometheus 0.0.4: cache metric families must be emitted in contiguous non-interleaved blocks
  const lines = body.split("\n");
  for (const family of ["openci_cache_hits_total", "openci_cache_misses_total", "openci_cache_entries"]) {
    const first = lines.findIndex((l) => l.startsWith(`# HELP ${family} `));
    const sampleIndices = lines.map((l, i) => (l.startsWith(`${family}{`) ? i : -1)).filter((i) => i >= 0);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(sampleIndices.length).toBeGreaterThan(1);
    expect(sampleIndices[0]).toBe(first + 2);
    expect(sampleIndices.at(-1)! - sampleIndices[0]!).toBe(sampleIndices.length - 1);
  }
});
