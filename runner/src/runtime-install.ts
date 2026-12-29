// The program the sandbox runs (under the mounted Bun, as /opt/openci/runtime.js) when a setup action asks for a runtime version
// other than the mounted one. It resolves the request against the runtime's own release list, downloads the archive, checks the
// checksum that list publishes, unpacks it under ~/.openci/runtimes and prints one line:
//   installed <version> <dir>   the requested version is now in <dir> (openci_runtime puts <dir>/bin on PATH through GITHUB_PATH)
//   satisfied <version>         the mounted runtime is the requested version already
//   unavailable <version>       the request could not be met here; <version> is the mounted runtime that runs instead
// The caller (openci_runtime in install-scripts.ts) passes the mounted version, so this program needs no runtime of its own.
// Usage: bun runtime.js <python|node|go|bun> <spec> <mounted-version>
export const RUNTIME_INSTALL_SOURCE = String.raw`const fs = require("node:fs");
const eco = process.argv[2];
const spec = String(process.argv[3] || "").trim().toLowerCase().replace(/^v/, "");
const mounted = String(process.argv[4] || "").trim();
const HOME = process.env.HOME || "/root";
const out = (line) => { console.log(line); process.exit(0); };
if (!spec || spec === "?") out("unavailable " + mounted);

const SHA256 = /^[0-9a-f]{64}$/i;
const SHA512 = /^[A-Za-z0-9+/]{64,}={0,2}$/;
const num = (v) => { const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(v)); return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null; };
const cmp = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };

// What the spec asks: exact x.y.z, a minor x.y(.x), a major x(.x), or a keyword of the runtime.
function parseSpec(s) {
  if (/^\d+\.\d+\.\d+$/.test(s)) return { kind: "exact", parts: s.split(".").map(Number) };
  let m = /^(\d+)\.(\d+)(?:\.(?:x|\*))?$/.exec(s);
  if (m) return { kind: "minor", parts: [Number(m[1]), Number(m[2])] };
  m = /^(\d+)(?:\.(?:x|\*))?$/.exec(s);
  if (m) return { kind: "major", parts: [Number(m[1])] };
  if (eco === "node") {
    if (s === "lts/*") return { kind: "lts", name: null };
    m = /^lts\/([a-z]+)$/.exec(s);
    if (m) return { kind: "lts", name: m[1] };
    if (s === "node" || s === "current" || s === "latest") return { kind: "latest" };
  }
  if (eco === "go" && (s === "stable" || s === "oldstable")) return { kind: s };
  if (eco === "bun" && (s === "latest" || s === "canary")) return { kind: s };
  return null;
}
const matches = (p, v) => {
  const q = num(v);
  if (!p || !q) return false;
  if (p.kind === "exact") return cmp(q, p.parts) === 0;
  if (p.kind === "minor") return q[0] === p.parts[0] && q[1] === p.parts[1];
  if (p.kind === "major") return q[0] === p.parts[0];
  return false;
};
const parsed = parseSpec(spec);
if (!parsed) out("unavailable " + mounted);
if (parsed.kind !== "lts" && parsed.kind !== "latest" && parsed.kind !== "stable" && parsed.kind !== "oldstable" && parsed.kind !== "canary") {
  if (matches(parsed, mounted)) out("satisfied " + mounted);
}

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
const PYTHON_BASE = "https://github.com/astral-sh/python-build-standalone/releases/latest/download/";
const PYTHON_TAG_SUMS = /^https:\/\/github\.com\/astral-sh\/python-build-standalone\/releases\/download\/[^/]+\/SHA256SUMS$/;
async function fetchUrl(url, ms, redirect) {
  const options = { redirect: redirect || "follow", signal: AbortSignal.timeout(ms || 15000) };
  if (proxy) options.proxy = proxy;
  return await fetch(url, options);
}
async function get(url, ms) {
  const res = await fetchUrl(url, ms, "follow");
  if (!res.ok) throw new Error("HTTP " + res.status + " for " + url);
  return res;
}
async function text(url, ms) { return await (await get(url, ms)).text(); }
async function json(url, ms) { return JSON.parse(await text(url, ms)); }
const MAX_BYTES = 400 * 1024 * 1024;
async function save(url, file) {
  const res = await get(url, 120000);
  const length = Number(res.headers.get("content-length") || 0);
  if (length > MAX_BYTES) throw new Error("archive is too large");
  const reader = res.body ? res.body.getReader() : null;
  if (!reader) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_BYTES) throw new Error("archive is too large");
    await Bun.write(file, bytes);
    return;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("archive is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  await Bun.write(file, bytes);
}
const hex = (algo, bytes) => new Bun.CryptoHasher(algo).update(bytes).digest("hex");
const base64 = (algo, bytes) => new Bun.CryptoHasher(algo).update(bytes).digest("base64");
function unpack(file, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const proc = Bun.spawnSync(["tar", "-xzf", file, "-C", dir, "--strip-components=1", "--no-same-owner"], { stdout: "ignore", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error("tar failed: " + proc.stderr.toString().trim().slice(0, 120));
}

async function resolvePython() {
  const latestSumsUrl = PYTHON_BASE + "SHA256SUMS";
  const firstRes = await fetchUrl(latestSumsUrl, 15000, "manual");
  let sumsRes = firstRes;
  let baseUrl = PYTHON_BASE;
  if (firstRes.status === 301 || firstRes.status === 302 || firstRes.status === 303 || firstRes.status === 307 || firstRes.status === 308) {
    const location = firstRes.headers.get("location");
    if (!location) throw new Error("HTTP " + firstRes.status + " without Location for " + latestSumsUrl);
    const hop1 = new URL(location, latestSumsUrl).href;
    if (PYTHON_TAG_SUMS.test(hop1)) baseUrl = hop1.slice(0, -"SHA256SUMS".length);
    sumsRes = await get(hop1);
  } else {
    if (!firstRes.ok) throw new Error("HTTP " + firstRes.status + " for " + latestSumsUrl);
    if (firstRes.url && PYTHON_TAG_SUMS.test(firstRes.url)) baseUrl = firstRes.url.slice(0, -"SHA256SUMS".length);
  }
  const sums = await sumsRes.text();
  let best = null;
  for (const raw of sums.split("\n")) {
    const m = /^([0-9a-f]{64})\s+\*?(cpython-(\d+\.\d+\.\d+)\+\d+-x86_64-unknown-linux-gnu-install_only\.tar\.gz)$/.exec(raw.trim());
    if (!m || !matches(parsed, m[3])) continue;
    if (best === null || cmp(num(m[3]), num(best.version)) > 0) best = { version: m[3], name: m[2], sha256: m[1] };
  }
  if (!best) return null;
  return { version: best.version, url: baseUrl + best.name, sha256: best.sha256, bin: "bin/python3", args: ["--version"], python: true };
}

async function resolveNode() {
  const list = await json("https://nodejs.org/dist/index.json");
  let best = null;
  for (const entry of list) {
    const m = /^v(\d+\.\d+\.\d+)$/.exec(String(entry.version));
    if (!m) continue;
    if (parsed.kind === "lts") {
      if (!entry.lts) continue;
      if (parsed.name && String(entry.lts).toLowerCase() !== parsed.name) continue;
    } else if (parsed.kind !== "latest" && !matches(parsed, m[1])) continue;
    if (best === null || cmp(num(m[1]), num(best)) > 0) best = m[1];
  }
  if (!best) return null;
  const sums = await text("https://nodejs.org/dist/v" + best + "/SHASUMS256.txt");
  const line = sums.split("\n").map((l) => l.trim()).find((l) => l.endsWith("node-v" + best + "-linux-x64.tar.gz"));
  const sha256 = line?.split(/\s+/)[0] || "";
  if (!SHA256.test(sha256)) return null;
  return { version: best, url: "https://nodejs.org/dist/v" + best + "/node-v" + best + "-linux-x64.tar.gz", sha256, bin: "bin/node", args: ["--version"] };
}

async function resolveGo() {
  const list = await json("https://go.dev/dl/?mode=json&include=all");
  const versions = [];
  for (const entry of list) {
    const m = /^go(\d+\.\d+\.\d+)$/.exec(String(entry.version));
    if (m) versions.push({ version: m[1], stable: !!entry.stable, files: entry.files || [] });
  }
  versions.sort((a, b) => cmp(num(b.version), num(a.version)));
  const stable = versions.filter((v) => v.stable);
  let pick = null;
  if (parsed.kind === "stable") pick = stable[0] || null;
  else if (parsed.kind === "oldstable") {
    const top = stable[0] ? num(stable[0].version) : null;
    pick = top ? stable.find((v) => num(v.version)[0] !== top[0] || num(v.version)[1] !== top[1]) || null : null;
  } else pick = versions.find((v) => matches(parsed, v.version)) || null;
  if (!pick) return null;
  const file = pick.files.find((f) => f.os === "linux" && f.arch === "amd64" && f.kind === "archive" && f.filename === "go" + pick.version + ".linux-amd64.tar.gz");
  if (!file || !SHA256.test(String(file.sha256 || ""))) return null;
  return { version: pick.version, url: "https://go.dev/dl/" + file.filename, sha256: String(file.sha256), bin: "bin/go", args: ["version"] };
}

async function resolveBun() {
  const meta = await json("https://registry.npmjs.org/@oven/bun-linux-x64");
  const tags = meta["dist-tags"] || {};
  const versions = Object.keys(meta.versions || {});
  let pick = null;
  if (parsed.kind === "latest") pick = tags.latest || null;
  else if (parsed.kind === "canary") pick = tags.canary || null;
  else {
    const found = versions.filter((v) => /^\d+\.\d+\.\d+$/.test(v) && matches(parsed, v));
    found.sort((a, b) => cmp(num(b), num(a)));
    pick = found[0] || null;
  }
  if (!pick || !meta.versions[pick]) return null;
  const dist = meta.versions[pick].dist || {};
  const integrity = String(dist.integrity || "").split(/\s+/).find((token) => token.startsWith("sha512-")) || "";
  const sha512 = integrity.slice(7);
  if (!dist.tarball || !SHA512.test(sha512)) return null;
  let parsedUrl;
  try { parsedUrl = new URL(String(dist.tarball)); } catch { return null; }
  if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "registry.npmjs.org") return null;
  return { version: pick, url: dist.tarball, sha512, bin: "bin/bun", args: ["--version"] };
}

try {
  const resolved = eco === "python" ? await resolvePython() : eco === "node" ? await resolveNode() : eco === "go" ? await resolveGo() : eco === "bun" ? await resolveBun() : null;
  if (!resolved) out("unavailable " + mounted);
  // Never install what no published checksum covers: a missing or empty field is not a pass.
  if (!(resolved.sha256 && SHA256.test(resolved.sha256)) && !(resolved.sha512 && SHA512.test(resolved.sha512))) out("unavailable " + mounted);
  if (resolved.version === mounted) out("satisfied " + mounted);
  const file = "/tmp/openci-runtime-" + eco + ".tgz";
  await save(resolved.url, file);
  const bytes = new Uint8Array(await Bun.file(file).arrayBuffer());
  if (resolved.sha256 && hex("sha256", bytes) !== resolved.sha256.toLowerCase()) throw new Error("sha256 mismatch");
  if (resolved.sha512 && base64("sha512", bytes) !== resolved.sha512) throw new Error("sha512 mismatch");
  const dir = HOME + "/.openci/runtimes/" + eco + "-" + resolved.version;
  fs.rmSync(dir, { recursive: true, force: true });
  unpack(file, dir);
  fs.rmSync(file, { force: true });
  const bin = dir + "/" + resolved.bin;
  if (!fs.existsSync(bin)) throw new Error("no " + resolved.bin + " in the archive");
  if (resolved.python && !fs.existsSync(dir + "/bin/python")) fs.symlinkSync("python3", dir + "/bin/python");
  // As provision.sh does for the mounted Bun: the npm archive has no bunx.
  if (eco === "bun" && !fs.existsSync(dir + "/bin/bunx")) fs.symlinkSync("bun", dir + "/bin/bunx");
  out("installed " + resolved.version + " " + dir);
} catch (error) {
  process.stderr.write("[openci] runtime " + eco + " " + spec + ": " + (error && error.message ? error.message : String(error)) + "\n");
  out("unavailable " + mounted);
}
`;
