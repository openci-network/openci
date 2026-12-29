import { posix } from "node:path";
import type { DerivedContext } from "./workflow.ts";

// A workflow's setup action asks for a runtime version. The runner mounts one pinned version of Python, Node, Go and Bun, so when the
// request is another version it is installed inside the job (runtime-install.ts); when that is not possible the mounted one runs and
// the check says so. GitHub's setup actions for Java, .NET, Ruby and PHP are not mapped at all: those steps are left out and listed.

export type RuntimeEco = "python" | "node" | "go" | "bun";

export interface RuntimeNote {
  eco: RuntimeEco;
  label: string;
  /** The input that names the version. */
  key: string;
  /** The input that names a file holding the version, when the action has one. */
  fileKey?: string;
  /** A version file the action reads when no version input is given (setup-python's .python-version). */
  defaultFile?: string;
  /** The command that prints the mounted version, as the log note has always shown it. */
  version: string;
}

export const RUNTIME_NOTES: Readonly<Record<string, RuntimeNote>> = {
  "actions/setup-go": { eco: "go", label: "Go", key: "go-version", fileKey: "go-version-file", version: "go version" },
  "actions/setup-node": { eco: "node", label: "Node", key: "node-version", fileKey: "node-version-file", version: "node --version" },
  "oven-sh/setup-bun": { eco: "bun", label: "Bun", key: "bun-version", version: "bun --version" },
  "actions/setup-python": { eco: "python", label: "Python", key: "python-version", fileKey: "python-version-file", defaultFile: ".python-version", version: "python3 --version" },
};

/** What a setup action of the derived job asked for. `spec` is null when the version cannot be known before the job runs. */
export interface RuntimeRequest {
  key: string;
  eco: RuntimeEco;
  label: string;
  spec: string | null;
}

const MAX_SPEC_CHARS = 40;
const MAX_VERSION_FILE_BYTES = 256 * 1024;

const cleanSpec = (text: string): string => Array.from(text.replace(/\s+/g, " ").trim()).slice(0, MAX_SPEC_CHARS).join("");

/** A version written in a file the action points at; null when the file's format is not one the runner reads. */
export function versionFromFile(eco: RuntimeEco, path: string, text: string): string | null {
  const base = posix.basename(path);
  const first = text.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "" && !line.startsWith("#")) ?? "";
  if (eco === "go") {
    if (base === "go.mod") {
      // actions/setup-go reads the toolchain directive first and falls back to the go directive (src/installer.ts parseGoVersionFile).
      const line = /^\s*toolchain\s+go([0-9][0-9A-Za-z.+-]*)\s*$/m.exec(text)?.[1] ?? /^\s*go\s+(\d+\.\d+(?:\.\d+)?)\s*$/m.exec(text)?.[1];
      return cleanSpec(line ?? "") || null;
    }
    if (base === ".go-version") return cleanSpec(first) || null;
    if (base === ".tool-versions") return cleanSpec(/^\s*golang\s+(\S+)\s*$/m.exec(text)?.[1] ?? "") || null;
    return null;
  }
  if (eco === "node" && (base === ".nvmrc" || base === ".node-version")) return cleanSpec(first.replace(/^v/i, "")) || null;
  if (eco === "python" && base === ".python-version") return cleanSpec(first) || null;
  return null;
}

/**
 * What the step asks the runtime to be: its version input, else the version file it names, read from the tree when the tree is here.
 * Null when it asks for no version. `spec` is null when the input is an expression the runner cannot evaluate here, or the file
 * cannot be read: the mounted version then runs and the report says the request was not known.
 */
export function runtimeRequest(runtime: RuntimeNote, inputs: Readonly<Record<string, string>>, unknownInputs: ReadonlySet<string>, ctx: DerivedContext): RuntimeRequest | null {
  const ask = (key: string, spec: string | null): RuntimeRequest => ({ key, eco: runtime.eco, label: runtime.label, spec });
  if (unknownInputs.has(runtime.key)) return ask(runtime.key, null);
  const given = cleanSpec(inputs[runtime.key] ?? "");
  if (given !== "") return ask(runtime.key, given);
  const fileKey = runtime.fileKey;
  if (fileKey !== undefined && unknownInputs.has(fileKey)) return ask(fileKey, null);
  const named = fileKey === undefined ? "" : cleanSpec(inputs[fileKey] ?? "");
  if (named !== "" && fileKey !== undefined) {
    const path = versionFilePath(named);
    if (path === null) return ask(fileKey, null);
    const text = ctx.readFile?.(path, MAX_VERSION_FILE_BYTES) ?? null;
    if (text === null) ctx.versionFileUnread?.(path);
    const spec = text === null ? null : versionFromFile(runtime.eco, path, text);
    return ask(spec === null ? fileKey : runtime.key, spec);
  }
  const fallback = runtime.defaultFile;
  if (fallback === undefined) return null;
  // Like actions/setup-python: no version input and no version-file input means the repository's .python-version, when it has one.
  // A file that is there but cannot be read (directory, too large, unreadable) is an unknown request, not an absent one.
  const text = ctx.readFile?.(fallback, MAX_VERSION_FILE_BYTES) ?? null;
  if (text === null) {
    ctx.versionFileUnread?.(fallback);
    return ctx.pathExists?.(fallback) === true ? ask(runtime.key, null) : null;
  }
  return ask(runtime.key, versionFromFile(runtime.eco, fallback, text));
}

const versionFilePath = (named: string): string | null => {
  const path = posix.normalize(named).replace(/^\.\//, "");
  return path.startsWith("..") || path.startsWith("/") ? null : path;
};

/** One line of the check for a requested version that did not run: the sandbox reports the version it ran instead. */
export function runtimeNote(request: RuntimeRequest, used: string): string {
  return request.spec === null
    ? `${request.key} requested (not known here); ran the mounted ${request.label} ${used}`
    : `${request.key} ${request.spec} requested; ran the mounted ${request.label} ${used}`;
}

const USED_VERSION = /^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]{1,20})?$/;
/** How much of $RUNNER_TEMP/openci-runtimes is read: the job can write it, so its size is bounded here and at the read. */
export const MAX_RUNTIME_REPORT_BYTES = 64 * 1024;

/**
 * The notes for the versions the job could not install. `text` is $RUNNER_TEMP/openci-runtimes, written by openci_runtime inside
 * the sandbox: one line per request, `key<TAB>requested or ?<TAB>version that ran`. Only requests the derived job made count.
 */
export function runtimeNotes(text: string, requests: readonly RuntimeRequest[]): string[] {
  const notes: string[] = [];
  for (const line of text.slice(0, MAX_RUNTIME_REPORT_BYTES).split("\n").slice(0, 100)) {
    const [key, asked, used] = line.split("\t");
    if (key === undefined || asked === undefined || used === undefined || !USED_VERSION.test(used)) continue;
    const request = requests.find((item) => item.key === key && (asked === "?" ? item.spec === null : item.spec === asked));
    if (request === undefined) continue;
    const note = runtimeNote(request, used);
    if (!notes.includes(note)) notes.push(note);
  }
  return notes.slice(0, 20);
}
