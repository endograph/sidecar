import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import ignore from "ignore";

import {
  DEFAULT_PEER,
  DIRTY_CHECKOUT_EXIT,
  DIRTY_STATUS_ARGS,
  HEALTH_BRANCH_PREFIX,
  HEALTH_STALE_AFTER_MS,
  PACKAGE_NAME,
  LOCAL_SYNC_ENV,
  PEER_ENV,
  familyPrimaryRoot,
  SOFT_SYNC_ENV,
  bunGlobalRoot,
  compareVersions,
  installedPackageVersion,
  daemonPidPath,
  ensureDaemonServiceFile,
  findExecutableOnPath,
  findGlobalSidecarExecutable,
  globalSidecarVersion,
  hasGitMetadata,
  isPrimaryGitCheckout,
  logSidecarEvent,
  packageVersion,
  peerNameOf,
  pidIsSidecarDaemon,
  projectDependsOnSidecar,
  readConfig,
  readInstances,
  readReviewDue,
  readSettings,
  reviewDueDir,
  reviewRequired,
  sidecarCommonGitDir,
  sidecarStateDir,
  startDetachedDaemon,
  unregisterInstance,
  writeSettings,
} from "./cli.js";
import type { SidecarInstance } from "./cli.js";

const SKIP_LOCAL_EXEC_ENV = "SIDECAR_SKIP_LOCAL_EXEC";
const GLOBAL_EXEC_ENV = "SIDECAR_GLOBAL_EXEC";
const SKIP_UPDATE_ENV = "SIDECAR_SKIP_UPDATE";

export const WATCH_LIMIT = 100;
const SYNC_TIMEOUT_MS = 10 * 60 * 1000;
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const PRUNE_AFTER_MISSES = 3;
// How long changes collapse before the next settle. Short: settling is local
// and cheap, so this is the floor on how fast one working copy's edit reaches
// its siblings. It doubles as the window a burst of non-user writes — a sync's
// own echo, a sibling's settle — coalesces into before the checkout is asked
// once more whether anything real landed in the middle of it.
const SETTLE_WINDOW_MS = 5000;
const MAX_BACKOFF_CYCLES = 6;
/** Cap for exponential idle backoff on quiet repos (matches fleet health heartbeat cadence). */
export const MAX_IDLE_INTERVAL_SECONDS = 60 * 60;
/**
 * Age at which a clean sibling in a shared store takes the store's single
 * remote-sync slot for a cycle so its per-checkout fleet health heartbeat
 * never goes stale (`HEALTH_STALE_AFTER_MS` = 24h).
 */
export const SIBLING_HEALTH_REFRESH_MS = HEALTH_STALE_AFTER_MS / 2;
const MAX_IDLE_BACKOFF_STEPS = 8;
const CYCLE_DRIFT_TOLERANCE_MS = 5000;

export type DaemonOptions = {
  once: boolean;
  intervalSeconds: number;
  debounceSeconds: number;
};

/**
 * Effective poll interval for a quiet store after `idleCycles` consecutive
 * unchanged cycles: doubles from `baseIntervalSeconds` up to
 * `MAX_IDLE_INTERVAL_SECONDS` (or `baseIntervalSeconds` when already longer).
 */
export function nextCycleIntervalSeconds(baseIntervalSeconds: number, idleCycles: number): number {
  const maxInterval = Math.max(baseIntervalSeconds, MAX_IDLE_INTERVAL_SECONDS);
  if (idleCycles <= 0) return baseIntervalSeconds;
  return Math.min(baseIntervalSeconds * 2 ** Math.min(idleCycles, MAX_IDLE_BACKOFF_STEPS), maxInterval);
}

/**
 * Whether a store is due for a cycle sync at `now` (epoch ms).
 *
 * A store that synced recently (including via watch/remote-due) or has backed
 * off after consecutive quiet cycles is skipped until its effective interval
 * elapses. Peers asking for a base interval longer than the daemon's own poll
 * keep the existing one-cycle lookahead slack so they never slip past their
 * configured cadence.
 */
export function isCycleDue(
  lastSyncAt: number | undefined,
  now: number,
  baseIntervalSeconds: number,
  daemonIntervalSeconds: number,
  idleCycles: number,
): boolean {
  if (lastSyncAt === undefined) return true;
  const effectiveSeconds = nextCycleIntervalSeconds(baseIntervalSeconds, idleCycles);
  const waitMs =
    idleCycles === 0 && baseIntervalSeconds > daemonIntervalSeconds
      ? (baseIntervalSeconds - daemonIntervalSeconds) * 1000
      : Math.max(0, effectiveSeconds * 1000 - CYCLE_DRIFT_TOLERANCE_MS);
  return now - lastSyncAt >= waitMs;
}

export type CycleGroup = {
  key: string;
  representative: SidecarInstance;
  siblings: SidecarInstance[];
};

function storeGroupKey(configPath: PeerKey, sidecarPath?: string): string {
  const commonDir = sidecarPath ? sidecarCommonGitDir(sidecarPath) : undefined;
  return commonDir ? `store:${commonDir}\0${peerName(configPath)}` : `peer:${configPath}`;
}

/**
 * Groups registered instances that share a single Git object store (linked
 * worktrees of one sidecar clone) so a cycle runs one remote sync per store
 * instead of one per worktree. Independent clones and missing checkouts each
 * stay in their own group of one.
 */
export function groupInstancesByStore(instances: SidecarInstance[]): CycleGroup[] {
  const grouped = new Map<string, SidecarInstance[]>();
  for (const instance of instances) {
    const key = storeGroupKey(instance.configPath, instance.sidecarPath);
    const list = grouped.get(key);
    if (list) list.push(instance);
    else grouped.set(key, [instance]);
  }
  const groups: CycleGroup[] = [];
  for (const [key, members] of grouped) {
    const primaryIndex = members.findIndex((member) => isPrimaryGitCheckout(member.sidecarPath));
    const repIndex = primaryIndex >= 0 ? primaryIndex : 0;
    const representative = members[repIndex];
    const siblings = members.filter((_, index) => index !== repIndex);
    groups.push({ key, representative, siblings });
  }
  return groups;
}

/**
 * Whether a peer's sync output and watcher errors must stay out of the
 * daemon's log: a gated peer's can name files nobody has reviewed. A config that cannot be read
 * counts as gated, so the answer fails closed.
 */
function outputIsPrivate(key: PeerKey): boolean {
  try {
    return reviewRequired(readConfig(key, { loadRules: false }));
  } catch {
    return true;
  }
}

/**
 * Everything the daemon tracks is keyed by the peer's config path, not the
 * repo root: a repo with several peers is several sidecars, each with its own
 * checkout, cadence, watcher, and sync, and nothing one does concerns another.
 */
type PeerKey = string;

function peerRoot(key: PeerKey): string {
  return path.dirname(key);
}

function peerName(key: PeerKey): string {
  return peerNameOf(path.basename(key)) ?? DEFAULT_PEER;
}

/** How a log line names a peer: by root, plus the peer when it is not `.sidecar`. */
function peerFields(key: PeerKey): { root: string; peer?: string } {
  const peer = peerName(key);
  return peer === DEFAULT_PEER ? { root: peerRoot(key) } : { root: peerRoot(key), peer };
}

/**
 * A peer's cadence: its own `debounce` and `interval` where set, the
 * daemon's defaults otherwise. Read on every use rather than cached, so an
 * edit to the committed config takes effect at the next trigger — the same
 * moment a synced-in edit from another machine would. An unreadable config
 * means the defaults; the sync itself will report what is wrong.
 */
export function scheduleFor(configPath: PeerKey, defaults: DaemonOptions): { debounceSeconds: number; intervalSeconds: number } {
  try {
    const config = readConfig(configPath);
    return {
      debounceSeconds: config.debounce ?? defaults.debounceSeconds,
      // The daemon polls at its own interval; a repo cannot ask to be seen more often than that.
      intervalSeconds: Math.max(config.interval ?? defaults.intervalSeconds, defaults.intervalSeconds),
    };
  } catch {
    return { debounceSeconds: defaults.debounceSeconds, intervalSeconds: defaults.intervalSeconds };
  }
}

type ChokidarModule = typeof import("chokidar");

type Watcher = {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  close(): Promise<void>;
};

export type DaemonState = {
  options: DaemonOptions;
  syncing: Set<string>;
  syncingFamilies: Set<string>;
  lastRemoteSyncAt: Map<string, number>;
  /** Last remote sync timestamp per shared Git store (or standalone peer). */
  storeLastRemoteSyncAt: Map<string, number>;
  /** Consecutive unchanged cycle count per shared Git store, driving idle backoff. */
  storeIdleCycles: Map<string, number>;
  /** One booked remote round trip per peer, and when it fires (epoch ms). */
  remoteTimers: Map<string, { timer: NodeJS.Timeout; at: number }>;
  pendingTimers: Map<string, NodeJS.Timeout>;
  trailingPending: Set<string>;
  failures: Map<string, number>;
  skipUntilCycle: Map<string, number>;
  misses: Map<string, number>;
  watchers: Map<string, Watcher>;
  cycleCount: number;
  lastWatchCount: number;
  refreshing: boolean;
  refreshPending: boolean;
  registryTimer?: NodeJS.Timeout;
  staleNotified: boolean;
};

export function createDaemonState(options: DaemonOptions): DaemonState {
  return {
    options,
    syncing: new Set(),
    syncingFamilies: new Set(),
    lastRemoteSyncAt: new Map(),
    storeLastRemoteSyncAt: new Map(),
    storeIdleCycles: new Map(),
    remoteTimers: new Map(),
    pendingTimers: new Map(),
    trailingPending: new Set(),
    failures: new Map(),
    skipUntilCycle: new Map(),
    misses: new Map(),
    watchers: new Map(),
    cycleCount: 0,
    lastWatchCount: -1,
    refreshing: false,
    refreshPending: false,
    staleNotified: false,
  };
}

export async function runDaemonLoop(options: DaemonOptions): Promise<number> {
  const state = createDaemonState(options);

  console.log(`sidecar daemon polling every ${options.intervalSeconds}s`);
  logSidecarEvent("daemon-start", {
    intervalSeconds: options.intervalSeconds,
    debounceSeconds: options.debounceSeconds,
    once: options.once,
    pid: process.pid,
  });

  if (options.once) {
    await runCycle(state);
    return 0;
  }

  await acquireDaemonPid();
  installShutdownHandlers();
  await watchRegistry(state);
  await watchReviewDue(state);
  const bootVersion = packageVersion();

  while (true) {
    maybeAdoptNewerInstall(state, bootVersion);
    await runCycle(state);
    ensureDaemonServiceFile();
    await refreshWatchers(state);
    await maybeAutoUpdate();
    await delay(options.intervalSeconds * 1000);
  }
}

// A daemon can keep running old code long after the global install changed:
// an in-place `npm install -g` swaps the files under us, and a rename or
// package-manager switch leaves the service pointing at an abandoned copy.
// Detect both each cycle and hand over to the current install.
function maybeAdoptNewerInstall(state: DaemonState, bootVersion: string): void {
  const diskVersion = packageVersion();
  if (diskVersion !== bootVersion) {
    logSidecarEvent("daemon-stale", { running: bootVersion, installed: diskVersion, reason: "in-place-update" });
    restartAfterUpdate();
    return;
  }

  const onPath = findGlobalSidecarExecutable();
  if (!onPath) return;
  if (realpathOr(onPath) === realpathOr(currentCliPath())) return;
  const pathVersion = globalSidecarVersion(onPath);
  // Same version at a different path is indistinguishable from a bin shim
  // (Windows .cmd) pointing back at us, so only differing versions count.
  if (!pathVersion || pathVersion === diskVersion) return;

  if (process.stdout.isTTY) {
    if (!state.staleNotified) {
      state.staleNotified = true;
      console.log(`sidecar v${pathVersion} is installed at ${onPath}; run \`sidecar daemon restart\` to switch to it`);
    }
    return;
  }

  logSidecarEvent("daemon-stale", {
    running: diskVersion,
    installed: pathVersion,
    executable: onPath,
    reason: "new-install",
  });
  // The current install rewrites the service to point at itself and boots
  // this daemon out; if that fails we simply try again next cycle.
  const child = spawn(onPath, ["daemon", "restart"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env, [SKIP_LOCAL_EXEC_ENV]: "1", [GLOBAL_EXEC_ENV]: "1" },
  });
  child.unref();
}

export type CycleDeps = {
  sync?: (
    state: DaemonState,
    key: PeerKey,
    trigger: string,
    options?: { localOnly?: boolean; skipRemoteArm?: boolean },
  ) => Promise<boolean>;
  isDirty?: (key: PeerKey, sidecarPath?: string) => Promise<boolean>;
  refsFingerprint?: (sidecarPath: string) => Promise<string | undefined>;
  pruneWorktrees?: (sidecarPath: string) => Promise<void>;
};

export async function runCycle(state: DaemonState, deps: CycleDeps = {}): Promise<void> {
  const settings = readSettings();
  if (!settings.daemonEnabled) {
    logSidecarEvent("daemon-skip", { reason: "daemon-disabled" });
    return;
  }

  const doSync = deps.sync ?? syncInstance;
  const checkDirty = deps.isDirty ?? checkoutIsDirty;
  const fingerprint = deps.refsFingerprint ?? repoRefsFingerprint;
  const doPruneWorktrees = deps.pruneWorktrees ?? pruneCheckoutWorktrees;

  state.cycleCount += 1;
  let synced = 0;
  let failed = 0;
  let skipped = 0;

  const live: SidecarInstance[] = [];
  const prunedRemotes = new Set<string>();
  for (const instance of readInstances()) {
    const key: PeerKey = instance.configPath;
    const rootExists = fs.existsSync(instance.root);
    if (!rootExists || !fs.existsSync(instance.configPath)) {
      const reason = rootExists ? "config-missing" : "directory-missing";
      const misses = (state.misses.get(key) ?? 0) + 1;
      state.misses.set(key, misses);
      // Keep the 3-miss grace for missing directories too so a temporarily
      // unmounted volume or a repo being moved on disk is not dropped before
      // it comes back or `repairLinkedCheckout` can reconnect it.
      if (misses >= PRUNE_AFTER_MISSES) {
        pruneInstance(state, key, reason);
        prunedRemotes.add(instance.remote);
      } else {
        logSidecarEvent("daemon-skip", { ...peerFields(key), reason, misses });
      }
      skipped += 1;
      continue;
    }
    state.misses.delete(key);
    live.push(instance);
  }

  const groups = groupInstancesByStore(live);
  // If any checkout was pruned this cycle, run `git worktree prune --expire
  // 1.week.ago` once per surviving nested store for the same remote so
  // long-gone entries are cleaned up without immediately removing a recently
  // moved worktree. Never prune standalone repos, whose worktrees belong to
  // the user.
  if (prunedRemotes.size > 0) {
    for (const group of groups) {
      if (!prunedRemotes.has(group.representative.remote)) continue;
      if (path.resolve(group.representative.sidecarPath) === path.resolve(group.representative.root)) continue;
      if (!hasGitMetadata(group.representative.sidecarPath)) continue;
      await doPruneWorktrees(group.representative.sidecarPath);
    }
  }

  for (const group of groups) {
    const members = [group.representative, ...group.siblings];
    const eligible = members.filter(
      (member) => !state.syncing.has(member.configPath) && state.cycleCount >= (state.skipUntilCycle.get(member.configPath) ?? 0),
    );
    skipped += members.length - eligible.length;
    if (!eligible.length) continue;

    const now = Date.now();
    // If a member's per-checkout health heartbeat is approaching staleness,
    // rotate it into the store's single remote-sync slot for this cycle so
    // clean siblings never go stale in fleet health without multiplying syncs.
    const healthRunner = selectStaleHealthMember(state, eligible, now);
    // Otherwise use the first eligible member (primary when healthy, promoting
    // a sibling automatically if the primary is in failure backoff).
    const runner = healthRunner ?? eligible[0];
    const runnerKey: PeerKey = runner.configPath;

    // Siblings sharing this Git store only need a local-only snapshot if they
    // hold uncommitted edits. Clean siblings are left untouched — the single
    // remote sync below fetches, merges all local inboxes, and settles any
    // sibling that fell behind main.
    let hadLocalActivity = false;
    for (const sibling of eligible) {
      if (sibling === runner) continue;
      const sibKey: PeerKey = sibling.configPath;
      if (state.syncing.has(sibKey)) {
        skipped += 1;
        continue;
      }
      if (!(await checkDirty(sibKey, sibling.sidecarPath))) {
        skipped += 1;
        continue;
      }
      hadLocalActivity = true;
      if (await doSync(state, sibKey, "cycle", { localOnly: true, skipRemoteArm: true })) {
        synced += 1;
      } else {
        failed += 1;
      }
    }

    const baseIntervalSeconds = scheduleFor(runnerKey, state.options).intervalSeconds;
    const lastSyncAt = state.storeLastRemoteSyncAt.get(group.key) ?? state.lastRemoteSyncAt.get(runnerKey);
    const idleCycles = hadLocalActivity ? 0 : (state.storeIdleCycles.get(group.key) ?? 0);
    let shouldRun =
      state.options.once ||
      hadLocalActivity ||
      Boolean(healthRunner) ||
      isCycleDue(lastSyncAt, now, baseIntervalSeconds, state.options.intervalSeconds, idleCycles);

    // Even while backed off, check the runner itself for uncommitted edits so
    // the cycle remains a safety net when watchers are unavailable or miss an
    // event (including standalone repos and independent clones).
    if (!shouldRun && !state.syncing.has(runnerKey) && (await checkDirty(runnerKey, runner.sidecarPath))) {
      hadLocalActivity = true;
      shouldRun = true;
    }

    if (!shouldRun) {
      skipped += 1;
      continue;
    }

    const before = await fingerprint(runner.sidecarPath);
    const ok = await doSync(state, runnerKey, "cycle");
    if (ok) {
      synced += 1;
      const finishedAt = Date.now();
      state.storeLastRemoteSyncAt.set(group.key, finishedAt);
      state.lastRemoteSyncAt.set(runnerKey, finishedAt);
      const after = await fingerprint(runner.sidecarPath);
      if (hadLocalActivity || before === undefined || after === undefined || before !== after) {
        state.storeIdleCycles.set(group.key, 0);
      } else if (!healthRunner) {
        const nextIdle = Math.min((state.storeIdleCycles.get(group.key) ?? 0) + 1, MAX_IDLE_BACKOFF_STEPS);
        state.storeIdleCycles.set(group.key, nextIdle);
      }
    } else {
      failed += 1;
    }
  }
  logSidecarEvent("daemon-cycle", { synced, failed, skipped });
}

function checkoutLastRemoteSyncAt(state: DaemonState, instance: SidecarInstance): number | undefined {
  const inMemory = state.lastRemoteSyncAt.get(instance.configPath);
  if (inMemory !== undefined) return inMemory;
  if (!instance.lastSyncAt) return undefined;
  const parsed = Date.parse(instance.lastSyncAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Picks the stalest eligible member whose own remote heartbeat is due for
 * refresh (`>= SIBLING_HEALTH_REFRESH_MS`), treating a member that has never
 * completed a remote sync as the oldest so it still gets a turn to publish an
 * initial heartbeat. Returns undefined when every member is fresh.
 */
function selectStaleHealthMember(
  state: DaemonState,
  eligible: SidecarInstance[],
  now: number,
): SidecarInstance | undefined {
  if (eligible.length <= 1) return undefined;
  let oldest: SidecarInstance | undefined;
  let oldestAt = Number.POSITIVE_INFINITY;
  for (const member of eligible) {
    const last = checkoutLastRemoteSyncAt(state, member) ?? 0;
    if (now - last < SIBLING_HEALTH_REFRESH_MS) continue;
    if (last < oldestAt) {
      oldestAt = last;
      oldest = member;
    }
  }
  return oldest;
}

function pruneInstance(state: DaemonState, key: PeerKey, reason: "config-missing" | "directory-missing"): void {
  unregisterInstance(key);
  state.misses.delete(key);
  state.failures.delete(key);
  state.skipUntilCycle.delete(key);
  state.lastRemoteSyncAt.delete(key);
  state.trailingPending.delete(key);
  clearTimeout(state.remoteTimers.get(key)?.timer);
  state.remoteTimers.delete(key);
  clearTimeout(state.pendingTimers.get(key));
  state.pendingTimers.delete(key);
  const watcher = state.watchers.get(key);
  if (watcher) {
    state.watchers.delete(key);
    void watcher.close().catch(() => undefined);
  }
  logSidecarEvent("daemon-prune", { ...peerFields(key), reason });
}

async function pruneCheckoutWorktrees(sidecarPath: string): Promise<void> {
  await runChild("git", ["-C", sidecarPath, "worktree", "prune", "--expire", "1.week.ago"], { timeoutMs: 30_000 });
}

async function repoRefsFingerprint(sidecarPath: string): Promise<string | undefined> {
  if (!hasGitMetadata(sidecarPath)) return undefined;
  const result = await runChild(
    "git",
    ["-C", sidecarPath, "--no-optional-locks", "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/", "refs/remotes/origin/"],
    { timeoutMs: 30_000 },
  );
  if (result.status !== 0) return undefined;
  // Exclude fleet health heartbeats so other machines' hourly liveness pings
  // do not look like note activity and defeat idle backoff.
  const healthPrefix = `refs/remotes/origin/${HEALTH_BRANCH_PREFIX}`;
  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith(healthPrefix))
    .join("\n");
}

// The newest install wins: a repo whose project-local sidecar is ahead of the
// daemon syncs with that copy, everything else with the daemon's own. The
// daemon only schedules the work either way.
async function syncInstance(
  state: DaemonState,
  key: PeerKey,
  trigger: string,
  options: { localOnly?: boolean; skipRemoteArm?: boolean } = {},
): Promise<boolean> {
  if (state.syncing.has(key)) return false;
  const root = peerRoot(key);
  if (!fs.existsSync(root) || !fs.existsSync(key)) return false;
  const peer = peerName(key);
  const instanceSidecarPath = readInstances().find((instance) => instance.configPath === key)?.sidecarPath;
  const storeKey = storeGroupKey(key, instanceSidecarPath);
  // Working copies of one repo share a sidecar clone and therefore one sync
  // lock. Two syncing at once means the loser — soft, because the daemon issued
  // it — quietly does nothing and reports success, stranding whatever it was
  // about to capture until the next poll. Serialize the family here instead,
  // where the work can simply be asked for again. Per peer: peers of one
  // family have separate clones and separate locks, so they need not wait.
  const family = `${realpathOr(familyPrimaryRoot(root) ?? root)}\0${peer}`;
  if (state.syncingFamilies.has(family)) {
    logSidecarEvent("daemon-defer", { ...peerFields(key), trigger, reason: "family-busy" });
    state.trailingPending.add(key);
    if (!state.pendingTimers.has(key)) openTrailingWindow(state, key, SETTLE_WINDOW_MS);
    // A deferred remote sync has to be rebooked here: the trailing window only
    // re-syncs a dirty checkout, and a clean one can still owe the remote a
    // push — which would otherwise wait for the interval poll.
    if (!options.localOnly) armRemoteSync(state, key);
    return false;
  }
  state.syncing.add(key);
  state.syncingFamilies.add(family);
  if (trigger !== "cycle") state.storeIdleCycles.set(storeKey, 0);
  // Stamped on the attempt, not the outcome: a remote that is failing must not
  // be retried at the settle cadence.
  if (!options.localOnly) {
    const now = Date.now();
    state.lastRemoteSyncAt.set(key, now);
    state.storeLastRemoteSyncAt.set(storeKey, now);
    clearTimeout(state.remoteTimers.get(key)?.timer);
    state.remoteTimers.delete(key);
  }
  let succeeded = false;
  let dirtyCheckout = false;
  try {
    const localCli = localSidecarCliPath(root);
    const cli = localCli ?? currentCliPath();
    logSidecarEvent("daemon-sync-start", { ...peerFields(key), trigger, local: Boolean(localCli), localOnly: Boolean(options.localOnly) });
    const result = await runChild(process.execPath, [cli, "sync"], {
      cwd: root,
      // Daemon syncs are soft: one that finds a manual sync mid-flight can
      // no-op without it counting as a failure — the next trigger retries.
      // The peer travels as an env var, like every other request the daemon
      // makes of a CLI, so a CLI that predates peers ignores it rather than
      // rejecting an unknown flag.
      env: {
        ...process.env,
        [SKIP_LOCAL_EXEC_ENV]: "1",
        [GLOBAL_EXEC_ENV]: "1",
        [SOFT_SYNC_ENV]: "1",
        [PEER_ENV]: peer,
        ...(options.localOnly ? { [LOCAL_SYNC_ENV]: "1" } : {}),
      },
      timeoutMs: SYNC_TIMEOUT_MS,
    });
    dirtyCheckout = !result.timedOut && result.status === DIRTY_CHECKOUT_EXIT;
    if (result.status === 0) {
      // Backoff is for a remote that keeps failing, and only a round trip
      // shows it has stopped: settling this machine says nothing about it.
      if (!options.localOnly) {
        state.failures.delete(key);
        state.skipUntilCycle.delete(key);
      }
      logSidecarEvent("daemon-sync", { ...peerFields(key), trigger, local: Boolean(localCli) });
      succeeded = true;
    } else {
      // A checkout that changed under the sync is someone still typing, not
      // something failing: no backoff, which would leave the interval poll
      // further and further away from whatever the next edit strands.
      if (!dirtyCheckout) {
        const failures = (state.failures.get(key) ?? 0) + 1;
        state.failures.set(key, failures);
        state.skipUntilCycle.set(key, state.cycleCount + Math.min(2 ** (failures - 1), MAX_BACKOFF_CYCLES));
      }
      // A failed round trip counts from when it gave up, so the follow-up
      // below settles locally rather than retrying a failing remote at once.
      if (!options.localOnly) {
        const now = Date.now();
        state.lastRemoteSyncAt.set(key, now);
        state.storeLastRemoteSyncAt.set(storeKey, now);
      }
      logSidecarEvent("failure", {
        command: "daemon",
        ...peerFields(key),
        trigger,
        // A name from a closed set, safe for a gated peer whose output is not.
        reason: result.timedOut ? "timeout" : dirtyCheckout ? "dirty-checkout" : `exit-${result.status}`,
        message: result.timedOut
          ? "sync timed out"
          : (!outputIsPrivate(key) && result.output.trim().slice(-500)) || `sync exited ${result.status}`,
      });
    }
  } finally {
    state.syncing.delete(key);
    state.syncingFamilies.delete(family);
    if (options.localOnly && !options.skipRemoteArm) armRemoteSync(state, key);
  }
  if (succeeded) {
    if (!options.localOnly) armReviewDue(state, key, "after-sync");
    await followUpTrailingSync(state, key);
  } else {
    followUpFailedSync(state, key, { dirtyCheckout, remote: !options.localOnly });
  }
  return succeeded;
}

/**
 * What a failed sync still owes. Whatever it failed at, edits that landed
 * while it ran are as uncaptured as before it started, and nothing else is
 * coming for them: the watcher already reported them, to this sync. So they
 * get the trailing sync a success would have given them, at the settle
 * cadence — never sooner, so a sync failing on every attempt costs one try
 * per window rather than a loop. That sync is local unless the remote is due,
 * and a local one books the round trip this one could not finish.
 *
 * A sync stopped by the checkout changing under it (DIRTY_CHECKOUT_EXIT) owes
 * the work it was started for, edits or not, and a round trip it never made.
 * Any other failed round trip is left to the interval poll and its backoff.
 */
function followUpFailedSync(state: DaemonState, key: PeerKey, failure: { dirtyCheckout: boolean; remote: boolean }): void {
  if (failure.dirtyCheckout) {
    state.trailingPending.add(key);
    if (failure.remote) armRemoteSync(state, key);
  }
  if (state.trailingPending.has(key) && !state.pendingTimers.has(key)) openTrailingWindow(state, key, SETTLE_WINDOW_MS);
}

// Watch events that arrived during a sync are either edits the sync missed or
// the echo of its own writes. A dirty checkout disambiguates: echo is always
// committed state, a missed save is not. Skipping the clean case is what stops
// every watch sync from scheduling another one forever — and, now that a sync
// fast-forwards its sibling worktrees, what stops one checkout's settle from
// waking every other checkout on the machine.
async function followUpTrailingSync(state: DaemonState, key: PeerKey): Promise<void> {
  if (!state.trailingPending.delete(key)) return;
  await syncIfDirty(state, key, "watch-followup");
}

// Local unless the remote is due, like every other watch-driven sync: an edit
// arriving mid-sync is no more urgent for the remote than one arriving after.
async function syncIfDirty(state: DaemonState, key: PeerKey, trigger: string): Promise<void> {
  if (!(await checkoutIsDirty(key))) return;
  void syncInstance(state, key, trigger, { localOnly: !remoteIsDue(state, key) });
}

async function checkoutIsDirty(key: PeerKey, knownSidecarPath?: string): Promise<boolean> {
  const sidecarPath = knownSidecarPath ?? readInstances().find((instance) => instance.configPath === key)?.sidecarPath;
  if (!sidecarPath || !fs.existsSync(sidecarPath)) return false;
  const result = await runChild("git", ["-C", sidecarPath, "--no-optional-locks", ...DIRTY_STATUS_ARGS], { timeoutMs: 30_000 });
  // A checkout git cannot read is not known to be clean. Syncing it costs one
  // attempt that reports what is wrong; calling it clean would drop the edit
  // that woke us.
  if (result.status !== 0) return true;
  return Boolean(result.stdout.trim());
}

function localSidecarCliPath(root: string): string | undefined {
  if (!projectDependsOnSidecar(root)) return undefined;
  const candidate = path.join(root, "node_modules", PACKAGE_NAME, "dist", "cli.js");
  if (!isFile(candidate)) return undefined;
  const localVersion = installedPackageVersion(root);
  if (localVersion === undefined || compareVersions(localVersion, packageVersion()) <= 0) return undefined;
  return candidate;
}

function currentCliPath(): string {
  return process.argv[1] || fileURLToPath(import.meta.url);
}

export function selectWatchTargets(instances: SidecarInstance[], limit = WATCH_LIMIT): SidecarInstance[] {
  return [...instances]
    .filter((instance) => fs.existsSync(instance.configPath) && fs.existsSync(instance.sidecarPath))
    .sort((left, right) => instanceRecency(right) - instanceRecency(left))
    .slice(0, limit);
}

function instanceRecency(instance: SidecarInstance): number {
  const time = Date.parse(instance.lastSyncAt ?? instance.updatedAt ?? instance.registeredAt);
  return Number.isFinite(time) ? time : 0;
}

let chokidarModule: ChokidarModule | null | undefined;

async function loadChokidar(): Promise<ChokidarModule | null> {
  if (chokidarModule !== undefined) return chokidarModule;
  try {
    chokidarModule = await import("chokidar");
  } catch (error) {
    chokidarModule = null;
    logSidecarEvent("daemon-watch-unavailable", {
      message: error instanceof Error ? error.message : String(error),
    });
    console.log("file watching unavailable; relying on interval sync");
  }
  return chokidarModule;
}

export async function refreshWatchers(state: DaemonState): Promise<void> {
  if (state.refreshing) {
    state.refreshPending = true;
    return;
  }
  state.refreshing = true;
  state.refreshPending = false;
  try {
    const chokidar = await loadChokidar();
    if (!chokidar) return;

    const targets = new Map(
      selectWatchTargets(readInstances()).map((instance) => [instance.configPath as PeerKey, instance.sidecarPath]),
    );
    for (const [key, watcher] of [...state.watchers]) {
      if (targets.has(key)) continue;
      state.watchers.delete(key);
      await watcher.close().catch(() => undefined);
    }
    for (const [key, sidecarPath] of targets) {
      if (state.watchers.has(key)) continue;
      try {
        const watcher = chokidar.watch(sidecarPath, {
          ignored: watchIgnoreMatcher(sidecarPath),
          ignoreInitial: true,
          persistent: true,
        }) as unknown as Watcher;
        watcher.on("all", (...args) => {
          scheduleWatchSync(state, key);
          const changedPath = typeof args[1] === "string" ? path.resolve(args[1]) : "";
          if (changedPath !== path.join(path.resolve(sidecarPath), ".gitignore")) return;
          if (state.watchers.get(key) !== watcher) return;
          // Recreate the watcher so newly included directories are traversed,
          // including ones that the previous rules pruned entirely.
          state.watchers.delete(key);
          void watcher.close().catch(() => undefined).then(() => refreshWatchers(state));
        });
        watcher.on("error", (error) => {
          logSidecarEvent("failure", {
            command: "daemon",
            ...peerFields(key),
            // A filesystem error names the file, and on a gated peer that can be unreviewed content.
            message: outputIsPrivate(key) ? "watcher error" : `watcher error: ${error instanceof Error ? error.message : String(error)}`,
          });
        });
        state.watchers.set(key, watcher);
      } catch (error) {
        logSidecarEvent("failure", {
          command: "daemon",
          ...peerFields(key),
          message: outputIsPrivate(key)
            ? `could not watch ${sidecarPath}`
            : `could not watch ${sidecarPath}: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
    if (state.watchers.size !== state.lastWatchCount) {
      state.lastWatchCount = state.watchers.size;
      logSidecarEvent("daemon-watch", { watching: state.watchers.size });
    }
  } finally {
    state.refreshing = false;
    if (state.refreshPending) await refreshWatchers(state);
  }
}

// Leading + trailing debounce: the first change syncs immediately and opens a
// quiet window; changes during the window collapse into one trailing sync at
// its close, after which the next change leads again.
function scheduleWatchSync(state: DaemonState, key: PeerKey): void {
  if (state.syncing.has(key)) {
    // A save landing mid-sync must not wait for the next interval; mark it
    // pending and let the sync's completion decide whether it was real work
    // or just our own write echo.
    state.trailingPending.add(key);
    return;
  }
  if (state.pendingTimers.has(key)) {
    state.trailingPending.add(key);
    return;
  }
  void beginWatchSync(state, key);
}

/**
 * The leading edge, where a dirty checkout answers both questions at once.
 *
 * Dirty means edits no sync has captured: sync now, and open a settle window
 * behind it to collapse the burst still arriving. Clean means these writes were
 * not the user's — this checkout's own sync echo, or a sibling settling it out
 * of the shared object store — so there is nothing to capture and no sync to
 * run. Syncing anyway is how one checkout's settle woke every other checkout on
 * the machine, each paying a full round trip to discover it had no work.
 *
 * This replaces a timing guard that dropped any change arriving within a few
 * seconds of a sync. Dropping was the wrong verdict twice over: it stranded a
 * real edit until the next interval, a whole poll period away, and it still let
 * echo through whenever the writes landed late. Asking the checkout is exact.
 *
 * The clean case still opens a short window, so the rest of that write burst
 * coalesces into one re-check rather than a git call apiece — and that re-check
 * catches a real edit that landed mid-burst. Short rather than the full
 * debounce because its job is to ask again, not to wait out a burst: borrowing
 * the 60s debounce here would strand an edit made moments after a settle.
 */
async function beginWatchSync(state: DaemonState, key: PeerKey): Promise<void> {
  if (state.syncing.has(key) || state.pendingTimers.has(key)) return;
  const dirty = await checkoutIsDirty(key);
  // The await is a scheduling gap; another event may have led in the meantime.
  if (state.syncing.has(key) || state.pendingTimers.has(key)) return;

  openTrailingWindow(state, key, SETTLE_WINDOW_MS);
  if (dirty) void syncInstance(state, key, "watch", { localOnly: !remoteIsDue(state, key) });
  else state.trailingPending.add(key);
}

/**
 * Books the round trip a local-only sync deferred.
 *
 * Settling leaves work owed to the remote, and once the editing stops there is
 * no further watch event to carry it — without this it would wait for the
 * interval poll, ten minutes away by default, where before it went within the
 * debounce. The delay is the remainder of that debounce, so the cadence is the
 * one `--debounce` asked for however the syncs were triggered.
 */
function armRemoteSync(state: DaemonState, key: PeerKey): void {
  const elapsed = Date.now() - (state.lastRemoteSyncAt.get(key) ?? 0);
  // The floor keeps an overdue sync rebooked against a busy family from
  // retrying in a hot loop instead of at the settle cadence.
  armRemoteAt(state, key, Date.now() + Math.max(SETTLE_WINDOW_MS, scheduleFor(key, state.options).debounceSeconds * 1000 - elapsed), "remote-due");
}

/** Books a round trip for `at` (epoch ms), unless one is booked no later. */
function armRemoteAt(state: DaemonState, key: PeerKey, at: number, trigger: string): void {
  const booked = state.remoteTimers.get(key);
  if (booked && booked.at <= at) return;
  clearTimeout(booked?.timer);
  const timer = setTimeout(() => {
    state.remoteTimers.delete(key);
    void syncInstance(state, key, trigger);
  }, Math.max(0, at - Date.now()));
  state.remoteTimers.set(key, { timer, at });
}

/**
 * Books the round trip that opens a review-gated peer's held review, once the
 * review floor lets it open (see gateUnpublished). The sync that held it
 * recorded when; nothing else is certain to come back by then — the last
 * edit may be long captured, and the approval that published the previous
 * review is not the daemon's sync.
 *
 * `when` says what is asking; see reviewDueAt.
 */
function armReviewDue(state: DaemonState, key: PeerKey, when: ReviewDueCheck): void {
  const at = reviewDueAt(readReviewDue(key), when, Date.now(), scheduleFor(key, state.options).debounceSeconds * 1000, comingBack(state, key));
  if (at !== undefined) armRemoteAt(state, key, at, "review-due");
}

/**
 * Whether something already brings this peer back to the remote: a sync in
 * flight (its end checks again), a round trip booked, or a backoff the
 * interval poll ends.
 */
function comingBack(state: DaemonState, key: PeerKey): boolean {
  return state.syncing.has(key) || state.remoteTimers.has(key) || state.cycleCount < (state.skipUntilCycle.get(key) ?? 0);
}

export type ReviewDueCheck = "start" | "change" | "after-sync";

/**
 * When to come back for a review due at `due` (epoch ms), or undefined to
 * leave it alone.
 *
 * A due time still ahead is booked as is. One already past is a record no
 * sync has acted on, and how soon to retry depends on who noticed:
 * - "start": the daemon starting up finds one left over — go now.
 * - "after-sync": the daemon's own round trip ended without clearing it, so
 *   that sync never reached the gate (it lost the lock to another) or ran a
 *   CLI too old to clear it. Ask again a debounce later, never under the
 *   settle window, so neither case costs more than the cadence the peer keeps.
 * - "change": a record changed, this one or another peer's. If something
 *   already brings this peer back (`comingBack`), leave it: booking now would
 *   override that retry or cut a backoff short. Otherwise go now — a record
 *   written moments ahead (an approval's) is already past by the time the
 *   change is read, and nothing else would come for it before the poll.
 */
export function reviewDueAt(due: number | undefined, when: ReviewDueCheck, now: number, debounceMs: number, comingBack: boolean): number | undefined {
  if (due === undefined) return undefined;
  if (due > now) return due;
  if (when === "start") return now;
  if (when === "after-sync") return now + Math.max(SETTLE_WINDOW_MS, debounceMs);
  return comingBack ? undefined : now;
}

/**
 * Whether this root has gone long enough without reaching the remote to be
 * worth the trip.
 *
 * Settling this machine and syncing with the other machines happen at
 * deliberately different rates. Settling is a local fast-forward out of an
 * object store the sibling worktrees already share, so it can run as often as
 * edits land; the round trip cannot, and `--debounce` is what governs it. One
 * window for both meant the second edit in a burst waited out the full debounce
 * before any sibling saw it — a minute, by default, to move a file between two
 * directories on the same disk.
 */
function remoteIsDue(state: DaemonState, key: PeerKey): boolean {
  const last = state.lastRemoteSyncAt.get(key) ?? 0;
  return Date.now() - last >= scheduleFor(key, state.options).debounceSeconds * 1000;
}

function openTrailingWindow(state: DaemonState, key: PeerKey, delayMs: number): void {
  logSidecarEvent("daemon-watch-debounce", { ...peerFields(key), windowSeconds: Math.round(delayMs / 1000) });
  const timer = setTimeout(() => {
    state.pendingTimers.delete(key);
    if (!state.trailingPending.delete(key)) return;
    if (state.syncing.has(key)) {
      // The running sync's completion handler owns the follow-up.
      state.trailingPending.add(key);
      return;
    }
    void syncIfDirty(state, key, "watch-trailing");
  }, delayMs);
  state.pendingTimers.set(key, timer);
}

// Local installs register repos while the daemon is running; pick those up
// without waiting for the next full cycle.
async function watchRegistry(state: DaemonState): Promise<void> {
  const chokidar = await loadChokidar();
  if (!chokidar) return;
  try {
    const watcher = chokidar.watch(sidecarStateDir(), { ignoreInitial: true, depth: 0 }) as unknown as Watcher;
    watcher.on("all", (...args) => {
      const filePath = typeof args[1] === "string" ? args[1] : "";
      if (path.basename(filePath) !== "instances.json") return;
      if (state.registryTimer) return;
      state.registryTimer = setTimeout(() => {
        state.registryTimer = undefined;
        void refreshWatchers(state);
      }, 5000);
    });
  } catch (error) {
    logSidecarEvent("failure", {
      command: "daemon",
      message: `could not watch registry: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

// Review due times are written by syncs in other processes — the daemon's own
// children and anyone's `sidecar review approve` — so they arrive as files.
// Read them all at start, then again whenever the directory changes.
async function watchReviewDue(state: DaemonState): Promise<void> {
  const scan = (when: ReviewDueCheck) => {
    for (const instance of readInstances()) armReviewDue(state, instance.configPath, when);
  };
  scan("start");
  const chokidar = await loadChokidar();
  if (!chokidar) return;
  try {
    fs.mkdirSync(reviewDueDir(), { recursive: true });
    const watcher = chokidar.watch(reviewDueDir(), { ignoreInitial: true, depth: 0 }) as unknown as Watcher;
    let timer: NodeJS.Timeout | undefined;
    watcher.on("all", () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        scan("change");
      }, 500);
    });
  } catch (error) {
    logSidecarEvent("failure", {
      command: "daemon",
      message: `could not watch review due times: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

export function compileGitignoreMatcher(lines: string[]): (relativePath: string) => boolean {
  const rules = ignore({ ignorecase: false }).add(lines);
  return (relativePath: string) => {
    const normalized = relativePath.split(path.sep).join("/");
    if (!ignore.isPathValid(normalized)) return false;
    // A trailing slash identifies a directory; preserving it is essential for
    // directory-only rules and for negations that reopen a directory.
    return rules.ignores(normalized);
  };
}

export function watchIgnoreMatcher(sidecarPath: string): (candidate: string, stats?: fs.Stats) => boolean {
  let gitignore: ((relativePath: string) => boolean) | undefined;
  try {
    const ignoreFile = path.join(sidecarPath, ".gitignore");
    if (fs.existsSync(ignoreFile)) {
      gitignore = compileGitignoreMatcher(fs.readFileSync(ignoreFile, "utf8").split("\n"));
    }
  } catch {
    // An unreadable .gitignore just means we watch everything.
  }
  const root = path.resolve(sidecarPath);
  return (candidate: string, stats?: fs.Stats) => {
    const relative = path.relative(root, candidate);
    if (!relative) return false;
    const normalized = relative.split(path.sep).join("/");
    if (normalized === ".." || normalized.startsWith("../") || path.isAbsolute(relative)) return true;
    if (normalized === ".git" || normalized.startsWith(".git/")) return true;
    // Rule changes must still be seen when the rules ignore .gitignore itself.
    if (normalized === ".gitignore") return false;
    // Chokidar first asks without stats and then again after statting a path.
    // Do not prune a directory before its directory negations can be applied.
    if (!stats) return false;
    return gitignore ? gitignore(normalized + (stats.isDirectory() ? "/" : "")) : false;
  };
}

export type UpdateResult = {
  status: "updated" | "current" | "skipped" | "failed";
  current: string;
  latest?: string;
  message?: string;
};

// Shared by the daemon's daily check and the manual `sidecar update` command.
export async function checkAndInstallUpdate(): Promise<UpdateResult> {
  const current = packageVersion();
  const npm = findExecutableOnPath(process.platform === "win32" ? "npm.cmd" : "npm");
  if (!npm) return { status: "skipped", current, message: "npm not found on PATH" };

  const view = await runChild(npm, ["view", PACKAGE_NAME, "version"], { timeoutMs: 60_000 });
  const latest = view.stdout.trim();
  if (view.status !== 0 || !/^\d+\.\d+\.\d+$/.test(latest)) {
    return {
      status: "failed",
      current,
      message: `version check failed: ${(latest || view.output.trim()).slice(-200)}`,
    };
  }
  if (compareVersions(latest, current) <= 0) {
    return { status: "current", current, latest };
  }

  // The recorded install source wins; the bun-directory heuristic is the
  // fallback for installs that predate recording. "curl" installs via npm
  // under the hood, so it takes the npm path.
  const source = readSettings().installSource;
  const usesBun = source ? source === "bun" : isInsidePath(realpathOr(currentCliPath()), realpathOr(bunGlobalRoot()));
  const bun = usesBun ? findExecutableOnPath(process.platform === "win32" ? "bun.exe" : "bun") : undefined;
  const installer = bun ?? npm;
  const args = bun
    ? ["add", "-g", `${PACKAGE_NAME}@${latest}`]
    : ["install", "-g", `${PACKAGE_NAME}@${latest}`];
  const install = await runChild(installer, args, { timeoutMs: 5 * 60_000 });
  if (install.status !== 0) {
    return {
      status: "failed",
      current,
      latest,
      message: `install of ${latest} failed: ${install.output.trim().slice(-500)}`,
    };
  }
  return { status: "updated", current, latest };
}

async function maybeAutoUpdate(): Promise<void> {
  if (process.env[SKIP_UPDATE_ENV] === "1") return;
  const settings = readSettings();
  if (!settings.autoUpdate) return;
  const last = settings.lastUpdateCheckAt ? Date.parse(settings.lastUpdateCheckAt) : 0;
  if (Number.isFinite(last) && Date.now() - last < UPDATE_CHECK_INTERVAL_MS) return;
  // Stamp before checking so a failing registry cannot cause a retry storm.
  writeSettings({ ...settings, lastUpdateCheckAt: new Date().toISOString() });

  const result = await checkAndInstallUpdate();
  if (result.status === "updated") {
    logSidecarEvent("daemon-update", { from: result.current, to: result.latest });
    ensureDaemonServiceFile();
    restartAfterUpdate();
    return;
  }
  if (result.status === "current") {
    logSidecarEvent("daemon-update-check", { current: result.current, latest: result.latest });
    return;
  }
  logSidecarEvent("daemon-update-skip", { reason: result.status, message: result.message });
}

function restartAfterUpdate(): void {
  if (process.stdout.isTTY) {
    console.log("sidecar updated; restart this daemon to pick up the new version");
    return;
  }
  removeOwnPidFile();
  // launchd/systemd restart the exited daemon; Windows has no supervisor, so
  // hand off to a detached replacement before exiting.
  if (process.platform === "win32") startDetachedDaemon();
  process.exit(0);
}

async function acquireDaemonPid(): Promise<void> {
  const pidPath = daemonPidPath();
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  while (true) {
    // Exclusive create is the lock: two daemons starting together race the
    // old read-then-write here, and both used to win.
    try {
      fs.writeFileSync(pidPath, `${process.pid}\n`, { encoding: "utf8", flag: "wx" });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = readPid(pidPath);
    if (holder === process.pid) return;
    if (holder && pidIsSidecarDaemon(holder)) {
      logSidecarEvent("daemon-wait", { holder });
      await delay(30_000);
      continue;
    }
    // Stale pid file (crash, reboot, or the pid reused by another process):
    // heal it and take over.
    logSidecarEvent("daemon-pid-heal", { holder: holder ?? null });
    fs.rmSync(pidPath, { force: true });
  }
}

function installShutdownHandlers(): void {
  const shutdown = () => {
    removeOwnPidFile();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("exit", removeOwnPidFile);
}

function removeOwnPidFile(): void {
  try {
    if (readPid(daemonPidPath()) === process.pid) fs.rmSync(daemonPidPath(), { force: true });
  } catch {
    // Losing the pid file race is harmless.
  }
}

function readPid(pidPath: string): number | undefined {
  try {
    const pid = Number(fs.readFileSync(pidPath, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

type ChildResult = { status: number; output: string; stdout: string; timedOut: boolean };

function runChild(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<ChildResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    let stdout = "";
    let timedOut = false;
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-8192);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString("utf8")).slice(-8192);
      append(chunk);
    });
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ status: 1, output: output || String(error), stdout, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, output, stdout, timedOut });
    });
  });
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function realpathOr(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function isInsidePath(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
