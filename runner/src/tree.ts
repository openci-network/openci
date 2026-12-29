import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

export interface TreeFile {
  path: string;
  executable: boolean;
}

/** UTF-8 text of a listed file, or null when it is missing, not a regular file, unreadable, or larger than `maxBytes`. */
export function readTreeText(root: string, path: string, maxBytes: number): string | null {
  const file = join(root, path);
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > maxBytes) return null;
    return readFileSync(file, "utf8");
  } catch {
    // A missing or unreadable parent, a link loop, or the file going away between the stat and the read.
    return null;
  }
}

/** Whether anything (file, directory or link) is at `path` in the tree; false when it cannot be checked. */
export function hasTreePath(root: string, path: string): boolean {
  try {
    return lstatSync(join(root, path), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/**
 * UTF-8 text of a regular file inside `root`, or null. `path` is resolved inside `root` and must stay there; the last link is
 * opened with O_NOFOLLOW so a symbolic link is never followed. Missing files, link loops, permissions and size all return null,
 * never throw: this reads files a job may have written (the openci-runtimes report).
 */
export function readTreeFileNoFollow(root: string, path: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    const base = realpathSync(root);
    const candidate = resolve(base, path);
    if (candidate !== base && !candidate.startsWith(base + sep)) return null;
    // The parents must resolve inside the root; the last component itself is opened without following any link.
    const real = join(realpathSync(dirname(candidate)), basename(candidate));
    if (real !== base && !real.startsWith(base + sep)) return null;
    // O_NONBLOCK: opening a FIFO or device would otherwise wait for a writer or hang the runner on a finished job's report.
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let used = 0;
    for (let got = readSync(fd, buffer, used, maxBytes + 1 - used, null); got > 0; got = readSync(fd, buffer, used, maxBytes + 1 - used, null)) {
      used += got;
      if (used > maxBytes) return null;
    }
    return buffer.subarray(0, used).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The descriptor is already closed or gone; nothing more to release.
      }
    }
  }
}

export function listTree(root: string, dir = ""): TreeFile[] {
  const files: TreeFile[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    // Archive extraction drops links that leave the tree, so an in-tree link to a regular file is listed
    // under its own path (a symlinked .openci.yml, go.mod or package.json must match its exact name).
    // Directory and dangling links stay out so listing cannot loop or duplicate the target tree.
    if (entry.isSymbolicLink()) {
      try {
        const target = statSync(join(root, path), { throwIfNoEntry: false });
        if (target?.isFile()) files.push({ path, executable: (target.mode & 0o111) !== 0 });
      } catch {
        // Dangling or looping links are not regular files.
      }
      continue;
    }
    if (entry.isDirectory()) files.push(...listTree(root, path));
    else files.push({ path, executable: (statSync(join(root, path)).mode & 0o111) !== 0 });
  }
  return files;
}
