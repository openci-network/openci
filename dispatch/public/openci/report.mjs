// Turns the batch runner's single JSON line into the one log marker the workflow emits:
//   OPENCI_REPORT:<base64 of UTF-8 JSON {"status":"passed|failed|error","log":"..."[, "limit":"memory"][, "scope":{...}]}>
// scope is what the run covered (runner/src/run-scope.ts); it is small and bounded there, so only the log is cut.
// The whole marker line is capped at MAX_LINE_BYTES. Exit code 0 only for "passed".
import { readFileSync } from "node:fs";

const MARKER = "OPENCI_REPORT:";
const MAX_LINE_BYTES = 8000;
const CUT = "\n[... log truncated ...]\n";
const STATUSES = new Set(["passed", "failed", "error"]);

function parse(path) {
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { status: "error", log: "the runner produced no result" };
  }
  const line = raw.split("\n").filter((l) => l.trim() !== "").pop() ?? "";
  try {
    const doc = JSON.parse(line);
    if (doc !== null && typeof doc === "object" && STATUSES.has(doc.status) && typeof doc.log === "string") {
      // Only the runner-observed memory limit is billable; any other or absent value keeps the old report shape.
      return {
        status: doc.status,
        log: doc.log,
        ...(doc.limit === "memory" ? { limit: "memory" } : {}),
        ...(doc.scope !== undefined ? { scope: doc.scope } : {}),
      };
    }
  } catch {
    // fall through to the error report below
  }
  return { status: "error", log: "the runner produced an unreadable result" };
}

const encode = (report) => MARKER + Buffer.from(JSON.stringify(report), "utf8").toString("base64");

/** Keeps the start and, preferably, the end of the log; the end is where test failures are reported. */
function fit(report) {
  const whole = encode(report);
  if (Buffer.byteLength(whole) <= MAX_LINE_BYTES) return whole;
  const chars = Array.from(report.log);
  const render = (keep) => {
    const head = Math.floor(keep / 4);
    return chars.slice(0, head).join("") + CUT + chars.slice(chars.length - (keep - head)).join("");
  };
  let lo = 0;
  let hi = chars.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(encode({ ...report, log: render(mid) })) <= MAX_LINE_BYTES) lo = mid;
    else hi = mid - 1;
  }
  const fitted = encode({ ...report, log: render(lo) });
  if (Buffer.byteLength(fitted) <= MAX_LINE_BYTES) return fitted;
  let trimmed = { ...report, log: render(lo) };
  if (trimmed.scope !== null && typeof trimmed.scope === "object" && !Array.isArray(trimmed.scope)) {
    const scope = { ...trimmed.scope };
    for (const field of ["notRun", "leftOut", "runtimes"]) {
      if (Array.isArray(scope[field])) {
        while (scope[field].length > 0 && Buffer.byteLength(encode({ ...trimmed, scope })) > MAX_LINE_BYTES) {
          scope[field] = scope[field].slice(0, -1);
        }
        const candidate = encode({ ...trimmed, scope });
        if (Buffer.byteLength(candidate) <= MAX_LINE_BYTES) return candidate;
      }
    }
  }
  if (trimmed.scope !== undefined && Buffer.byteLength(encode(trimmed)) > MAX_LINE_BYTES) {
    const { scope: _dropped, ...withoutScope } = trimmed;
    trimmed = withoutScope;
  }
  const withoutScope = encode(trimmed);
  if (Buffer.byteLength(withoutScope) <= MAX_LINE_BYTES) return withoutScope;
  return encode({ ...trimmed, log: "" });
}

const report = parse(process.argv[2] ?? "");
process.stdout.write(`${fit(report)}\n`);
process.exit(report.status === "passed" ? 0 : 1);
