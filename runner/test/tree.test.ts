import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractTarGz } from "../src/archive.ts";
import { chooseCommand } from "../src/command.ts";
import { detectProject } from "../src/project.ts";
import { hasTreePath, listTree, readTreeFileNoFollow } from "../src/tree.ts";
import { buildTarGz, type TarEntry } from "./helpers/tar.ts";

const LIMITS = { maxUnpackedBytes: 1024 * 1024, maxFileBytes: 512 * 1024, maxEntries: 100 };
const roots: string[] = [];

function extracted(entries: readonly TarEntry[]): { root: string; skippedLinks: number } {
  const sandbox = mkdtempSync(join(tmpdir(), "openci-tree-"));
  roots.push(sandbox);
  const root = join(sandbox, "src");
  const result = extractTarGz(buildTarGz(entries), root, LIMITS);
  return { root, skippedLinks: result.skippedLinks };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("listTree symlinks", () => {
  test("an in-tree .openci.yml link is listed and its command beats auto-detection", () => {
    const { root } = extracted([
      { name: "repo-abc/" },
      { name: "repo-abc/ci/" },
      { name: "repo-abc/ci/openci.yml", data: "command: echo from-yml\n" },
      { name: "repo-abc/.openci.yml", type: "2", linkname: "ci/openci.yml" },
      { name: "repo-abc/go.mod", data: "module example.com/demo\n" },
    ]);
    const files = listTree(root);
    expect(files.map(({ path }) => path)).toContain(".openci.yml");
    expect(chooseCommand(root, files, null)).toBe("echo from-yml");
  });

  test("an in-tree .openci.yml link chain resolves to its target", () => {
    const { root } = extracted([
      { name: "repo-abc/" },
      { name: "repo-abc/ci/" },
      { name: "repo-abc/ci/openci.yml", data: "command: echo chained\n" },
      { name: "repo-abc/link.yml", type: "2", linkname: "ci/openci.yml" },
      { name: "repo-abc/.openci.yml", type: "2", linkname: "link.yml" },
    ]);
    expect(chooseCommand(root, listTree(root), null)).toBe("echo chained");
  });

  test("symlinked go.mod and package.json are detected as projects", () => {
    const go = extracted([
      { name: "repo-abc/" },
      { name: "repo-abc/config/" },
      { name: "repo-abc/config/go.mod", data: "module example.com/demo\n" },
      { name: "repo-abc/go.mod", type: "2", linkname: "config/go.mod" },
    ]);
    expect(detectProject(listTree(go.root))?.ecosystem).toBe("go");

    const node = extracted([
      { name: "repo-abc/" },
      { name: "repo-abc/config/" },
      { name: "repo-abc/config/package.json", data: '{"name":"demo"}\n' },
      { name: "repo-abc/package.json", type: "2", linkname: "config/package.json" },
      { name: "repo-abc/test/" },
      { name: "repo-abc/test/a.js", data: "// test\n" },
    ]);
    expect(detectProject(listTree(node.root))?.ecosystem).toBe("node");
  });

  test("links that leave the extracted tree are still dropped before listing", () => {
    const { root, skippedLinks } = extracted([
      { name: "repo-abc/" },
      { name: "repo-abc/ci/" },
      { name: "repo-abc/ci/openci.yml", data: "command: echo in-tree\n" },
      { name: "repo-abc/.openci.yml", type: "2", linkname: "../outside.yml" },
      { name: "repo-abc/abs.yml", type: "2", linkname: "/etc/passwd" },
      { name: "repo-abc/go.mod", type: "2", linkname: "../../outside.mod" },
    ]);
    expect(skippedLinks).toBe(3);
    for (const path of [".openci.yml", "abs.yml", "go.mod"]) expect(lstatSync(join(root, path), { throwIfNoEntry: false })).toBeUndefined();
    const files = listTree(root);
    expect(files.map(({ path }) => path).sort()).toEqual(["ci/openci.yml"]);
    expect(chooseCommand(root, files, null)).toBeNull();
    expect(detectProject(files)).toBeNull();
  });

  test("directory, dangling and looping links are skipped without throwing", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "openci-tree-links-"));
    roots.push(sandbox);
    const root = join(sandbox, "src");
    mkdirSync(join(root, "dir"), { recursive: true });
    writeFileSync(join(root, "dir", "file.txt"), "x\n");
    writeFileSync(join(root, "ok.txt"), "ok\n");
    symlinkSync("dir", join(root, "dir-link"));
    symlinkSync("missing", join(root, "broken"));
    symlinkSync("loop", join(root, "loop"));
    expect(listTree(root).map(({ path }) => path).sort()).toEqual(["dir/file.txt", "ok.txt"]);
  });
});

describe("reading the report a job wrote (readTreeFileNoFollow)", () => {
  const report = "root/runner-temp/openci-runtimes";
  const tree = (): { root: string; outside: string } => {
    const sandbox = mkdtempSync(join(tmpdir(), "openci-nofollow-"));
    roots.push(sandbox);
    const root = join(sandbox, "root");
    const outside = join(sandbox, "host-secret.txt");
    mkdirSync(join(root, "root", "runner-temp"), { recursive: true });
    writeFileSync(outside, "HOST-FILE\n");
    return { root, outside };
  };

  test("reads a regular file inside the root", () => {
    const { root } = tree();
    writeFileSync(join(root, report), "python-version\t3.12\t3.13.18\n");
    expect(readTreeFileNoFollow(root, report, 1024)).toBe("python-version\t3.12\t3.13.18\n");
    expect(hasTreePath(root, report)).toBe(true);
    expect(hasTreePath(root, "root/runner-temp/missing")).toBe(false);
  });

  test("does not follow a link to a host file, inside or outside the root", () => {
    const { root, outside } = tree();
    writeFileSync(join(root, "root", "runner-temp", "inside.txt"), "inside\n");
    symlinkSync(outside, join(root, report));
    expect(readTreeFileNoFollow(root, report, 1024)).toBeNull();
    rmSync(join(root, report));
    symlinkSync(join(root, "root", "runner-temp", "inside.txt"), join(root, report));
    expect(readTreeFileNoFollow(root, report, 1024)).toBeNull();
  });

  test("returns null for a link loop, a missing file, a directory, too large a file, or a parent link leaving the root", () => {
    const { root, outside } = tree();
    symlinkSync(join(root, report), join(root, report));
    expect(readTreeFileNoFollow(root, report, 1024)).toBeNull();
    expect(readTreeFileNoFollow(root, "root/runner-temp/absent", 1024)).toBeNull();
    rmSync(join(root, report));
    mkdirSync(join(root, report));
    expect(readTreeFileNoFollow(root, report, 1024)).toBeNull();
    rmSync(join(root, report), { recursive: true });
    writeFileSync(join(root, report), "x".repeat(2048));
    expect(readTreeFileNoFollow(root, report, 1024)).toBeNull();
    rmSync(join(root, "root", "runner-temp"), { recursive: true });
    const hostDir = join(root, "..", "host-dir");
    mkdirSync(hostDir, { recursive: true });
    writeFileSync(join(hostDir, "openci-runtimes"), "HOST\n");
    symlinkSync(hostDir, join(root, "root", "runner-temp"));
    expect(readTreeFileNoFollow(root, report, 1024)).toBeNull();
    expect(outside.endsWith("host-secret.txt")).toBe(true);
  });

  test("returns null at once for a FIFO, never waiting for a writer", () => {
    const { root } = tree();
    const fifo = join(root, "root", "runner-temp", "openci-runtimes");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    const started = performance.now();
    expect(readTreeFileNoFollow(root, "root/runner-temp/openci-runtimes", 1024)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  }, 5000);

  test("returns null, without throwing, when the parent directory cannot be read", () => {
    if (process.getuid?.() === 0) return;
    const { root } = tree();
    writeFileSync(join(root, report), "ok\n");
    chmodSync(join(root, "root", "runner-temp"), 0o000);
    try {
      expect(readTreeFileNoFollow(root, report, 1024)).toBeNull();
    } finally {
      chmodSync(join(root, "root", "runner-temp"), 0o755);
    }
  });
});
