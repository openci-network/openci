import type { Database } from "bun:sqlite";

type CacheStats = { hits: number; misses: number; size: number };

const MAX_HTTP_SERIES = 512;
const escapeLabel = (value: string) => value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("\n", "\\n");

export class Metrics {
  private readonly httpRequests = new Map<string, number>();
  private readonly caches = new Map<string, CacheStats>();

  registerCache(name: string, stats: CacheStats): void {
    this.caches.set(name, stats);
  }

  recordHttp(route: string, status: number): void {
    const key = `${route}\t${status}`;
    const existing = this.httpRequests.get(key);
    if (existing !== undefined) {
      this.httpRequests.set(key, existing + 1);
      return;
    }
    if (this.httpRequests.size >= MAX_HTTP_SERIES) {
      const overflowKey = `OTHER UNMATCHED\t${status}`;
      this.httpRequests.set(overflowKey, (this.httpRequests.get(overflowKey) ?? 0) + 1);
      return;
    }
    this.httpRequests.set(key, 1);
  }

  render(db: Database, now: number): string {
    const lines: string[] = [];

    const queued = db
      .query<{ label: string; n: number }, []>(
        `SELECT COALESCE(r.runner_label, 'unknown') AS label, COUNT(*) AS n
         FROM runs r LEFT JOIN sponsor_orders o ON o.run_id = r.id
         WHERE r.source = 'jit' AND r.status = 'queued' AND o.requested_at IS NULL
         GROUP BY COALESCE(r.runner_label, 'unknown')`,
      )
      .all();
    lines.push("# HELP openci_jit_queue_depth Queued JIT runs awaiting machine dispatch.");
    lines.push("# TYPE openci_jit_queue_depth gauge");
    for (const row of queued) lines.push(`openci_jit_queue_depth{label="${escapeLabel(row.label)}"} ${row.n}`);

    const active = db
      .query<{ provider: string; starting: number; running: number }, []>(
        `SELECT COALESCE(o.provider, 'sponsor') AS provider,
                SUM(CASE WHEN o.started_at IS NULL THEN 1 ELSE 0 END) AS starting,
                SUM(CASE WHEN o.started_at IS NOT NULL THEN 1 ELSE 0 END) AS running
         FROM sponsor_orders o JOIN runs r ON r.id = o.run_id
         WHERE r.source = 'jit' AND o.requested_at IS NOT NULL AND o.finished_at IS NULL
         GROUP BY COALESCE(o.provider, 'sponsor')`,
      )
      .all();
    lines.push("# HELP openci_jit_starting_orders Open JIT orders currently booting.");
    lines.push("# TYPE openci_jit_starting_orders gauge");
    for (const row of active) lines.push(`openci_jit_starting_orders{provider="${escapeLabel(row.provider)}"} ${row.starting}`);
    lines.push("# HELP openci_jit_running_orders Open JIT orders with started machines.");
    lines.push("# TYPE openci_jit_running_orders gauge");
    for (const row of active) lines.push(`openci_jit_running_orders{provider="${escapeLabel(row.provider)}"} ${row.running}`);

    const sessions = db
      .query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?")
      .get(now)!.n;
    lines.push("# HELP openci_sessions_active Active non-expired login sessions.");
    lines.push("# TYPE openci_sessions_active gauge");
    lines.push(`openci_sessions_active ${sessions}`);

    lines.push("# HELP openci_process_rss_bytes Resident set size of the control-plane process in bytes.");
    lines.push("# TYPE openci_process_rss_bytes gauge");
    lines.push(`openci_process_rss_bytes ${process.memoryUsage().rss}`);

    if (this.caches.size > 0) {
      lines.push("# HELP openci_cache_hits_total Singleflight cache hits.");
      lines.push("# TYPE openci_cache_hits_total counter");
      for (const [name, stats] of this.caches) {
        lines.push(`openci_cache_hits_total{cache="${escapeLabel(name)}"} ${stats.hits}`);
      }
      lines.push("# HELP openci_cache_misses_total Singleflight cache misses.");
      lines.push("# TYPE openci_cache_misses_total counter");
      for (const [name, stats] of this.caches) {
        lines.push(`openci_cache_misses_total{cache="${escapeLabel(name)}"} ${stats.misses}`);
      }
      lines.push("# HELP openci_cache_entries Current cached entries.");
      lines.push("# TYPE openci_cache_entries gauge");
      for (const [name, stats] of this.caches) {
        lines.push(`openci_cache_entries{cache="${escapeLabel(name)}"} ${stats.size}`);
      }
    }

    if (this.httpRequests.size > 0) {
      lines.push("# HELP openci_http_requests_total Control-plane HTTP responses by route and status.");
      lines.push("# TYPE openci_http_requests_total counter");
      for (const [key, count] of this.httpRequests) {
        const [route, status] = key.split("\t");
        lines.push(`openci_http_requests_total{route="${escapeLabel(route!)}",status="${escapeLabel(status!)}"} ${count}`);
      }
    }

    return `${lines.join("\n")}\n`;
  }
}
