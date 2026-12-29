import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNTIME_HELPER, RUNTIME_INSTALL_PATH } from "../src/install-scripts.ts";
import { RUNTIME_INSTALL_SOURCE } from "../src/runtime-install.ts";
import { RUNTIME_NOTES, runtimeNote, runtimeNotes, runtimeRequest, versionFromFile } from "../src/runtime-version.ts";

const CTX = { sha: "0123456789abcdef0123456789abcdef01234567", repository: "example/demo" };
const read = (files: Record<string, string>) => ({ ...CTX, readFile: (path: string) => files[path] ?? null });

describe("version files a setup action points at", () => {
  test.each<[string, "go" | "node" | "python", string, string, string | null]>([
    ["go.mod's go line", "go", "go.mod", "module example.com/demo\n\ngo 1.22\n", "1.22"],
    ["go.mod's toolchain line before its go line", "go", "go.mod", "module example.com/demo\n\ngo 1.22.0\n\ntoolchain go1.23.4\n", "1.23.4"],
    ["go.mod's toolchain line when it has no go line", "go", "go.mod", "module example.com/demo\n\ntoolchain go1.23.4\n", "1.23.4"],
    ["a newer go.mod's go line", "go", "go.mod", "module example.com/demo\n\ngo 1.24.2\n", "1.24.2"],
    [".go-version", "go", ".go-version", "1.25.1\n", "1.25.1"],
    [".tool-versions", "go", ".tool-versions", "nodejs 20.11.0\ngolang 1.26.3\nruby 3.3.0\n", "1.26.3"],
    [".nvmrc", "node", ".nvmrc", "v20.11.0\n", "20.11.0"],
    [".nvmrc with lts", "node", ".nvmrc", "lts/iron\n", "lts/iron"],
    [".node-version", "node", ".node-version", "# comment\n20\n", "20"],
    [".python-version", "python", ".python-version", "3.12\n", "3.12"],
    ["a nested go.mod", "go", "services/api/go.mod", "module example.com/api\n\ngo 1.21.5\n", "1.21.5"],
    ["a file the runner does not read", "node", "package.json", '{"engines":{"node":">=20"}}', null],
    ["a go.mod without a go line", "go", "go.mod", "module example.com/demo\n", null],
    ["an empty file", "python", ".python-version", "\n", null],
  ])("%s", (_name, eco, path, text, expected) => {
    expect(versionFromFile(eco, path, text)).toBe(expected);
  });
});

describe("the version a setup action asks for", () => {
  const go = RUNTIME_NOTES["actions/setup-go"]!;
  const node = RUNTIME_NOTES["actions/setup-node"]!;

  test("comes from the version input when it is given", () => {
    expect(runtimeRequest(go, { "go-version": "1.26", "go-version-file": "go.mod" }, new Set(), CTX)).toEqual({ key: "go-version", eco: "go", label: "Go", spec: "1.26" });
  });

  test("is null when no version or version file is given", () => {
    expect(runtimeRequest(go, {}, new Set(), CTX)).toBeNull();
    expect(runtimeRequest(go, { "go-version": "  " }, new Set(), CTX)).toBeNull();
  });

  test("comes from the version file when only that is given", () => {
    expect(runtimeRequest(go, { "go-version-file": "./go.mod" }, new Set(), read({ "go.mod": "module m\n\ngo 1.22.1\n" }))).toEqual({ key: "go-version", eco: "go", label: "Go", spec: "1.22.1" });
  });

  test("is unknown when the input is an expression or the file cannot be read here", () => {
    expect(runtimeRequest(node, { "node-version": "" }, new Set(["node-version"]), CTX)).toEqual({ key: "node-version", eco: "node", label: "Node", spec: null });
    expect(runtimeRequest(node, { "node-version-file": ".nvmrc" }, new Set(), CTX)).toEqual({ key: "node-version-file", eco: "node", label: "Node", spec: null });
    expect(runtimeRequest(node, { "node-version-file": "../outside" }, new Set(), read({ "../outside": "20" }))).toEqual({ key: "node-version-file", eco: "node", label: "Node", spec: null });
    expect(runtimeRequest(go, { "go-version-file": "go.mod" }, new Set(), read({ "go.mod": "module m\n" }))).toEqual({ key: "go-version-file", eco: "go", label: "Go", spec: null });
  });

  test("setup-python without a version input reads the repository's .python-version, as GitHub does", () => {
    const python = RUNTIME_NOTES["actions/setup-python"]!;
    expect(runtimeRequest(python, {}, new Set(), read({ ".python-version": "3.12\n" }))).toEqual({ key: "python-version", eco: "python", label: "Python", spec: "3.12" });
    expect(runtimeRequest(python, { "python-version-file": "" }, new Set(), read({ ".python-version": "3.11\n" }))).toEqual({ key: "python-version", eco: "python", label: "Python", spec: "3.11" });
    expect(runtimeRequest(python, {}, new Set(), read({}))).toBeNull();
    expect(runtimeRequest(python, {}, new Set(), read({ ".python-version": "\n" }))).toEqual({ key: "python-version", eco: "python", label: "Python", spec: null });
    expect(runtimeRequest(go, {}, new Set(), read({ ".python-version": "3.12\n" }))).toBeNull();
  });

  test("a version file that is there but cannot be read is an unknown request, not an absent one", () => {
    const python = RUNTIME_NOTES["actions/setup-python"]!;
    const unread: string[] = [];
    const blocked = { ...CTX, readFile: () => null, pathExists: (path: string) => path === ".python-version", versionFileUnread: (path: string) => unread.push(path) };
    expect(runtimeRequest(python, {}, new Set(), blocked)).toEqual({ key: "python-version", eco: "python", label: "Python", spec: null });
    expect(unread).toEqual([".python-version"]);
    const none: string[] = [];
    expect(runtimeRequest(python, {}, new Set(), { ...CTX, readFile: () => null, pathExists: () => false, versionFileUnread: (path: string) => none.push(path) })).toBeNull();
    expect(none).toEqual([".python-version"]);
    const named: string[] = [];
    expect(runtimeRequest(go, { "go-version-file": "go.mod" }, new Set(), { ...CTX, readFile: () => null, versionFileUnread: (path: string) => named.push(path) })).toEqual({ key: "go-version-file", eco: "go", label: "Go", spec: null });
    expect(named).toEqual(["go.mod"]);
  });
});

describe("the note for a requested version that did not run", () => {
  const request = { key: "python-version", eco: "python" as const, label: "Python", spec: "3.12" };
  test("names the request and the mounted version that ran", () => {
    expect(runtimeNote(request, "3.13.18")).toBe("python-version 3.12 requested; ran the mounted Python 3.13.18");
  });

  test("says so when the request could not be known", () => {
    expect(runtimeNote({ ...request, spec: null }, "3.13.18")).toBe("python-version requested (not known here); ran the mounted Python 3.13.18");
  });

  test.each<[string, string, string[]]>([
    ["a line of the report", "python-version\t3.12\t3.13.18\n", ["python-version 3.12 requested; ran the mounted Python 3.13.18"]],
    ["an unknown request", "go-version-file\t?\t1.27.5", ["go-version-file requested (not known here); ran the mounted Go 1.27.5"]],
    ["a request the job did not make", "node-version\t20\t24.24.0", []],
    ["another requested version", "python-version\t3.11\t3.13.18", []],
    ["a version that is not one", "python-version\t3.12\t$(id)\n", []],
    ["a line without all three fields", "python-version\t3.12\n", []],
    ["the same line twice", "python-version\t3.12\t3.13.18\npython-version\t3.12\t3.13.18\n", ["python-version 3.12 requested; ran the mounted Python 3.13.18"]],
  ])("reads %s of openci-runtimes", (_name, text, expected) => {
    const requests = [request, { key: "go-version-file", eco: "go" as const, label: "Go", spec: null }];
    expect(runtimeNotes(text, requests)).toEqual(expected);
  });
});

describe("openci_runtime in the sandbox shell", () => {
  test("the helper runs the installer the rootfs writes", () => {
    expect(RUNTIME_HELPER.split(`/opt/bun/bin/bun ${RUNTIME_INSTALL_PATH}`).length).toBe(2);
  });

  /** Runs the real helper with the installer path swapped for a stub that prints `installer`, on a PATH with no python. */
  const runHelper = (eco: string, spec: string, installer: string) => {
    const dir = mkdtempSync(join(tmpdir(), "openci-runtime-helper-"));
    try {
      const bin = join(dir, "bin");
      const runnerTemp = join(dir, "runner_temp");
      const githubPath = join(dir, "github_path");
      const lnLog = join(dir, "ln.log");
      mkdirSync(bin);
      mkdirSync(runnerTemp);
      writeFileSync(githubPath, "");
      const tool = (name: string, body: string): void => {
        writeFileSync(join(bin, name), body);
        chmodSync(join(bin, name), 0o755);
      };
      tool("python3", "#!/bin/sh\necho 'Python 3.13.18'\n");
      tool("node", "#!/bin/sh\necho v24.24.0\n");
      tool("go", "#!/bin/sh\necho 'go version go1.27.5 linux/amd64'\n");
      tool("ln", `#!/bin/sh\nprintf '%s\\n' "$*" >>${JSON.stringify(lnLog)}\n`);
      for (const real of ["/usr/bin/head", "/usr/bin/awk"]) if (existsSync(real)) symlinkSync(real, join(bin, real.slice(real.lastIndexOf("/") + 1)));
      const installerPath = join(dir, "installer.sh");
      writeFileSync(installerPath, "#!/bin/sh\nprintf '%s\\n' \"$OPENCI_STUB_RESULT\"\n");
      chmodSync(installerPath, 0o755);
      const helper = RUNTIME_HELPER.replace(`/opt/bun/bin/bun ${RUNTIME_INSTALL_PATH}`, `/bin/sh ${JSON.stringify(installerPath)}`);
      const script = `${helper}
openci_note() { printf 'note %s\\n' "$*"; }
openci_runtime 'actions/setup-python@v5' ${eco} ${eco === "python" ? "python-version" : eco === "node" ? "node-version" : "go-version"} '${spec}'
`;
      const proc = Bun.spawnSync(["/bin/bash", "-c", script], { env: { PATH: bin, HOME: dir, GITHUB_PATH: githubPath, RUNNER_TEMP: runnerTemp, OPENCI_STUB_RESULT: installer }, stdout: "pipe", stderr: "pipe", timeout: 15000 });
      const report = join(runnerTemp, "openci-runtimes");
      return { code: proc.exitCode, err: proc.stderr.toString(), note: proc.stdout.toString().trim(), ln: existsSync(lnLog) ? readFileSync(lnLog, "utf8").trim() : "", githubPath: readFileSync(githubPath, "utf8"), report: existsSync(report) ? readFileSync(report, "utf8") : "" };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("the mounted version that is the request runs, and python still exists as a command", () => {
    const r = runHelper("python", "3.12", "satisfied 3.13.18");
    expect(r.code).toBe(0);
    expect(r.note).toBe("note actions/setup-python@v5: requested python-version 3.12, using the mounted Python: Python 3.13.18");
    expect(r.ln).toMatch(/-s \S+\/python3 \/usr\/local\/bin\/python$/);
    expect(r.report).toBe("");
    expect(r.githubPath).toBe("");
  });

  test("a request that cannot be installed reports the mounted version that ran and still provides python", () => {
    const r = runHelper("python", "3.12", "unavailable 3.13.18");
    expect(r.code).toBe(0);
    expect(r.ln).toMatch(/-s \S+\/python3 \/usr\/local\/bin\/python$/);
    expect(r.report).toBe("python-version\t3.12\t3.13.18\n");
    expect(r.githubPath).toBe("");
  });

  test("an installed version goes first on PATH through GITHUB_PATH", () => {
    const r = runHelper("python", "3.12", "installed 3.12.16 /opt/openci-home/.openci/runtimes/python-3.12.16");
    expect(r.code).toBe(0);
    expect(r.githubPath).toBe("/opt/openci-home/.openci/runtimes/python-3.12.16/bin\n");
    expect(r.ln).toBe("");
    expect(r.report).toBe("");
  });

  test("a runtime other than python is not given the python command, and its failed request is reported", () => {
    const r = runHelper("node", "22", "unavailable 24.24.0");
    expect(r.code).toBe(0);
    expect(r.ln).toBe("");
    expect(r.report).toBe("node-version\t22\t24.24.0\n");
    expect(r.note).toBe("note actions/setup-python@v5: requested node-version 22, using the mounted Node: v24.24.0");
  });
});

describe("the installer inside the sandbox", () => {
  const run = (eco: string, spec: string, mounted: string): { code: number | null; out: string } => {
    const dir = mkdtempSync(join(tmpdir(), "openci-runtime-install-"));
    try {
      const file = join(dir, "runtime.js");
      return (() => {
        Bun.write(file, RUNTIME_INSTALL_SOURCE);
        const proc = Bun.spawnSync([process.execPath, file, eco, spec, mounted], { env: { HOME: dir }, stdout: "pipe", stderr: "pipe", timeout: 15000 });
        return { code: proc.exitCode, out: `${proc.stdout.toString()}${proc.stderr.toString()}`.trim() };
      })();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test.each<[string, string, string, string, string]>([
    ["the mounted minor already is the request", "python", "3.13", "3.13.18", "satisfied 3.13.18"],
    ["the mounted version is the exact request", "node", "v24.24.0", "24.24.0", "satisfied 24.24.0"],
    ["a Go minor", "go", "1.27.x", "1.27.5", "satisfied 1.27.5"],
    ["a Bun minor", "bun", "1.4", "1.4.5", "satisfied 1.4.5"],
    ["a request that is not known", "python", "?", "3.13.18", "unavailable 3.13.18"],
    ["a spec the runner does not read", "python", "pypy-3.10", "3.13.18", "unavailable 3.13.18"],
    ["a range the runner does not read", "node", ">=20", "24.24.0", "unavailable 24.24.0"],
  ])("%s: %s %s -> %s", (_name, eco, spec, mounted, expected) => {
    const result = run(eco, spec, mounted);
    expect(result.code).toBe(0);
    expect(result.out).toBe(expected);
  }, 20000);

  /** Runs runtime.js with a stubbed fetch whose bodies come from `routes` (URL prefix -> text or bytes). */
  const runWithFetch = (eco: string, spec: string, mounted: string, routes: Record<string, string | Uint8Array>, installed?: (home: string) => void): string => {
    const dir = mkdtempSync(join(tmpdir(), "openci-runtime-fetch-"));
    try {
      const file = join(dir, "runtime.js");
      const encoded = Object.fromEntries(Object.entries(routes).map(([url, body]) => [url, typeof body === "string" ? { text: body } : { b64: Buffer.from(body).toString("base64") }]));
      const stub = `const ROUTES = ${JSON.stringify(encoded)};
globalThis.fetch = async (url) => {
  const key = Object.keys(ROUTES).find((k) => String(url).startsWith(k));
  if (key === undefined) return new Response("not found", { status: 404 });
  const body = ROUTES[key];
  return new Response(body.text !== undefined ? body.text : Buffer.from(body.b64, "base64"), { status: 200 });
};
`;
      writeFileSync(file, stub + RUNTIME_INSTALL_SOURCE);
      const proc = Bun.spawnSync([process.execPath, file, eco, spec, mounted], { env: { HOME: dir }, stdout: "pipe", stderr: "pipe", timeout: 15000 });
      installed?.(dir);
      return `${proc.stdout.toString()}${proc.stderr.toString()}`.trim();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  /** A real tar.gz with one executable at the path runtime.js checks, so an unchecked install would succeed. */
  const tgz = (bin: string): Uint8Array => {
    const dir = mkdtempSync(join(tmpdir(), "openci-runtime-tgz-"));
    try {
      mkdirSync(join(dir, "pkg", "bin"), { recursive: true });
      writeFileSync(join(dir, "pkg", "bin", bin), "#!/bin/sh\necho ok\n");
      chmodSync(join(dir, "pkg", "bin", bin), 0o755);
      const file = join(dir, "a.tgz");
      Bun.spawnSync(["tar", "-czf", file, "-C", dir, "pkg"]);
      return readFileSync(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const goArchive = tgz("go");
  const bunArchive = tgz("bun");
  const goList = (sha: string | undefined): string =>
    JSON.stringify([{ version: "go1.99.0", stable: true, files: [{ os: "linux", arch: "amd64", kind: "archive", filename: "go1.99.0.linux-amd64.tar.gz", ...(sha === undefined ? {} : { sha256: sha }) }] }]);
  const goArchiveUrl = "https://go.dev/dl/go1.99.0.linux-amd64.tar.gz";
  const bunArchiveUrl = "https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-1.99.0.tgz";
  const bunMeta = (integrity: string | undefined): string =>
    JSON.stringify({ "dist-tags": { latest: "1.99.0" }, versions: { "1.99.0": { dist: { tarball: "https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-1.99.0.tgz", ...(integrity === undefined ? {} : { integrity }) } } } });

  test.each<[string, string]>([
    ["a Go release list entry without a checksum", goList(undefined)],
    ["a Go release list entry with an empty checksum", goList("")],
    ["a Go release list entry with a checksum that is not sha256", goList("abc123")],
  ])("%s is not installed", (_name, list) => {
    expect(runWithFetch("go", "1.99.0", "1.27.5", { "https://go.dev/dl/?mode=json": list, [goArchiveUrl]: goArchive })).toBe("unavailable 1.27.5");
  });

  test("a Go archive that does not match the published checksum is not installed", () => {
    const out = runWithFetch("go", "1.99.0", "1.27.5", { "https://go.dev/dl/?mode=json": goList("0".repeat(64)), [goArchiveUrl]: goArchive });
    expect(out).toContain("sha256 mismatch");
    expect(out).toContain("unavailable 1.27.5");
  });

  test("an installed Bun comes with bunx, which the npm archive lacks", () => {
    const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(bunArchive).digest("base64")}`;
    let bunx = "";
    const out = runWithFetch("bun", "1.99.0", "1.4.5", { [bunArchiveUrl]: bunArchive, "https://registry.npmjs.org/@oven/bun-linux-x64": bunMeta(integrity) }, (home) => {
      bunx = readlinkSync(join(home, ".openci/runtimes/bun-1.99.0/bin/bunx"));
    });
    expect(out).toContain("installed 1.99.0 ");
    expect(bunx).toBe("bun");
  });

  test.each<[string, string | undefined]>([
    ["an empty sha512 in the npm integrity field", "sha512-"],
    ["no npm integrity field", undefined],
    ["a sha512 that is too short to be one", "sha512-AAAA"],
  ])("%s is not installed for Bun", (_name, integrity) => {
    expect(runWithFetch("bun", "1.99.0", "1.4.5", { "https://registry.npmjs.org/@oven/bun-linux-x64": bunMeta(integrity), [bunArchiveUrl]: bunArchive })).toBe("unavailable 1.4.5");
  });

  test("an uppercase sha256 checksum from the release list is accepted", () => {
    const upper = new Bun.CryptoHasher("sha256").update(goArchive).digest("hex").toUpperCase();
    const out = runWithFetch("go", "1.99.0", "1.27.5", { "https://go.dev/dl/?mode=json": goList(upper), [goArchiveUrl]: goArchive });
    expect(out).toContain("installed 1.99.0 ");
  });

  test("a Bun tarball outside https://registry.npmjs.org is rejected", () => {
    const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(bunArchive).digest("base64")}`;
    const evilMeta = JSON.stringify({ "dist-tags": { latest: "1.99.0" }, versions: { "1.99.0": { dist: { tarball: "https://evil.example/bun.tgz", integrity } } } });
    expect(runWithFetch("bun", "1.99.0", "1.4.5", { "https://registry.npmjs.org/@oven/bun-linux-x64": evilMeta, "https://evil.example/bun.tgz": bunArchive })).toBe("unavailable 1.4.5");
  });

  test("resolvePython downloads the archive from the resolved SHA256SUMS tag URL", () => {
    const pyArchive = tgz("python3");
    const pySha = new Bun.CryptoHasher("sha256").update(pyArchive).digest("hex");
    const sums = `${pySha}  cpython-3.12.9+20250201-x86_64-unknown-linux-gnu-install_only.tar.gz\n`;
    const pinnedUrl = "https://github.com/astral-sh/python-build-standalone/releases/download/20250201/cpython-3.12.9+20250201-x86_64-unknown-linux-gnu-install_only.tar.gz";
    const dir = mkdtempSync(join(tmpdir(), "openci-runtime-py-"));
    try {
      const file = join(dir, "runtime.js");
      const stub = `globalThis.fetch = async (url) => {
  const s = String(url);
  if (s.endsWith("/latest/download/SHA256SUMS")) {
    const res = new Response(${JSON.stringify(sums)}, { status: 200 });
    Object.defineProperty(res, "url", { value: "https://github.com/astral-sh/python-build-standalone/releases/download/20250201/SHA256SUMS" });
    return res;
  }
  if (s === ${JSON.stringify(pinnedUrl)}) return new Response(Buffer.from(${JSON.stringify(Buffer.from(pyArchive).toString("base64"))}, "base64"), { status: 200 });
  return new Response("unexpected url: " + s, { status: 404 });
};
`;
      writeFileSync(file, stub + RUNTIME_INSTALL_SOURCE);
      const proc = Bun.spawnSync([process.execPath, file, "python", "3.12", "3.13.18"], { env: { HOME: dir }, stdout: "pipe", stderr: "pipe", timeout: 15000 });
      expect(`${proc.stdout.toString()}${proc.stderr.toString()}`.trim()).toContain("installed 3.12.9 ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolvePython pins tarball URL to the hop-1 tag location across a 2-hop redirect", () => {
    const pyArchive = tgz("python3");
    const pySha = new Bun.CryptoHasher("sha256").update(pyArchive).digest("hex");
    const sums = `${pySha}  cpython-3.12.9+20250101-x86_64-unknown-linux-gnu-install_only.tar.gz\n`;
    const hop1Url = "https://github.com/astral-sh/python-build-standalone/releases/download/20250101/SHA256SUMS";
    const hop2Url = "https://release-assets.githubusercontent.com/signed-asset?sig=abc";
    const pinnedUrl = "https://github.com/astral-sh/python-build-standalone/releases/download/20250101/cpython-3.12.9+20250101-x86_64-unknown-linux-gnu-install_only.tar.gz";
    const dir = mkdtempSync(join(tmpdir(), "openci-runtime-py-2hop-"));
    try {
      const file = join(dir, "runtime.js");
      const stub = `globalThis.fetch = async (url, options = {}) => {
  const s = String(url);
  if (s === "https://github.com/astral-sh/python-build-standalone/releases/latest/download/SHA256SUMS") {
    if (options.redirect === "manual") return new Response(null, { status: 302, headers: { location: ${JSON.stringify(hop1Url)} } });
    return new Response("expected redirect: manual on hop 1", { status: 500 });
  }
  if (s === ${JSON.stringify(hop1Url)}) {
    if (options.redirect === "follow") {
      const res = new Response(${JSON.stringify(sums)}, { status: 200 });
      Object.defineProperty(res, "url", { value: ${JSON.stringify(hop2Url)} });
      return res;
    }
    return new Response(null, { status: 302, headers: { location: ${JSON.stringify(hop2Url)} } });
  }
  if (s === ${JSON.stringify(pinnedUrl)}) return new Response(Buffer.from(${JSON.stringify(Buffer.from(pyArchive).toString("base64"))}, "base64"), { status: 200 });
  return new Response("unexpected url: " + s, { status: 404 });
};
`;
      writeFileSync(file, stub + RUNTIME_INSTALL_SOURCE);
      const proc = Bun.spawnSync([process.execPath, file, "python", "3.12", "3.13.18"], { env: { HOME: dir }, stdout: "pipe", stderr: "pipe", timeout: 15000 });
      expect(`${proc.stdout.toString()}${proc.stderr.toString()}`.trim()).toContain("installed 3.12.9 ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
