// Concurrent personal runner_installs API backfill (server/jit-pump.ts backfillPersonalInstalls)
// racing with installation.created and installation.deleted webhooks (server/jit.ts upsertInstall, installation),
// plus SQL backoff exclusion so dead/404 installs cannot starve later valid installs.
// Check: npx --yes tla@0.0.24 specs/tla/install-backfill.tla.ts -noTE
// Setting GUARD_DELETION_AND_EXISTING = false reproduces resurrection of deleted installs or owner overwrite.
// Setting SQL_EXCLUDE_BACKOFF = false reproduces starvation of install 2 when install 1 is backed off.

const GUARD_DELETION_AND_EXISTING = true;
const SQL_EXCLUDE_BACKOFF = true;

type Owner = "none" | "orig" | "backfill";

// Install 1: missing/404 install; Install 2: valid install that may also receive created/deleted webhooks.
let install2Owner: Owner = "none";
let install2Deleted = false;
let install1BackedOff = false;
let backfillRead2: "idle" | "fetched" = "idle";
let install2Attempted = false;

let resurrectedDeleted = false;
let overwroteOwner = false;
let starvedValid = false;

// Backfill tick picks an install to query. Model capacity = 1 slot (representing LIMIT) with install 1 ordered before install 2.
export const backfillTick = () => {
  // Choose first eligible install: install 1 (always returns 404 -> backed off) or install 2.
  if (!install1BackedOff) {
    install1BackedOff = true;
    return;
  }
  if (!SQL_EXCLUDE_BACKOFF) {
    // Pre-fix bug: SQL LIMIT returned only backed-off install 1 and JS loop skipped it, starving install 2.
    if (install2Owner === "none" && !install2Deleted) starvedValid = true;
    return;
  }
  if (backfillRead2 === "idle" && install2Owner === "none" && !install2Deleted) {
    backfillRead2 = "fetched";
    install2Attempted = true;
  }
};

// Backfill HTTP response arrives after await and calls upsertInstall(2, ..., "backfill").
export const backfillCommit = () => {
  if (backfillRead2 !== "fetched") return;
  backfillRead2 = "idle";
  if (GUARD_DELETION_AND_EXISTING) {
    if (install2Deleted || install2Owner !== "none") return;
    install2Owner = "backfill";
  } else {
    if (install2Deleted) resurrectedDeleted = true;
    if (install2Owner === "orig") overwroteOwner = true;
    install2Owner = "backfill";
  }
};

// Concurrent installation.created webhook records authoritative owner.
export const webhookCreated = () => {
  if (install2Deleted) return;
  install2Owner = "orig";
};

// Concurrent installation.deleted webhook removes install and writes tombstone.
export const webhookDeleted = () => {
  install2Owner = "none";
  install2Deleted = true;
};

export const deletedInstallNeverResurrected = () => !resurrectedDeleted;
export const existingInstallOwnerNotOverwritten = () => !overwroteOwner;
export const validInstallNotStarvedByBackoff = () => !starvedValid;
