import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { afterEach, describe, expect, test, vi } from "vitest";

import {
  MAX_IDLE_INTERVAL_SECONDS,
  SIBLING_HEALTH_REFRESH_MS,
  compileGitignoreMatcher,
  createDaemonState,
  groupInstancesByStore,
  isCycleDue,
  nextCycleIntervalSeconds,
  refreshWatchers,
  reviewDueAt,
  runCycle,
  scheduleFor,
  selectWatchTargets,
  watchIgnoreMatcher,
} from "../src/daemon.js";
import type { SidecarInstance } from "../src/cli.js";
import * as cli from "../src/cli.js";

const { watch } = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock("chokidar", () => ({ watch }));

const tempRoots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  watch.mockReset();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("compileGitignoreMatcher", () => {
  test("matches basenames, anchored paths, directories, and globs", () => {
    const matches = compileGitignoreMatcher([
      "# comment",
      "",
      "*.log",
      "build/",
      "/top-only",
      "docs/*.tmp",
      "!keep.log",
    ]);

    expect(matches("debug.log")).toBe(true);
    expect(matches("nested/deep/debug.log")).toBe(true);
    expect(matches("debug.log.txt")).toBe(false);
    expect(matches("build")).toBe(false);
    expect(matches("build/")).toBe(true);
    expect(matches("build/output.txt")).toBe(true);
    expect(matches("nested/build/output.txt")).toBe(true);
    expect(matches("top-only")).toBe(true);
    expect(matches("nested/top-only")).toBe(false);
    expect(matches("docs/scratch.tmp")).toBe(true);
    expect(matches("docs/nested/scratch.tmp")).toBe(false);
    expect(matches("notes.md")).toBe(false);
    expect(matches("keep.log")).toBe(false);
    expect(matches("nested/keep.log")).toBe(false);
  });

  test("supports double-star patterns and native path separators", () => {
    const matches = compileGitignoreMatcher(["cache/**/blob", "*.swp"]);

    expect(matches("cache/a/b/blob")).toBe(true);
    expect(matches("cache/blob")).toBe(true);
    expect(matches("cache/blob/extra")).toBe(true);
    expect(matches(path.join("nested", "file.swp"))).toBe(true);
    expect(matches("cache-other/blob")).toBe(false);
  });

  test("applies negations in order and requires excluded parents to be reopened", () => {
    const matches = compileGitignoreMatcher([
      "*.md", "!keep.md", "private/keep.md", "closed/", "!closed/keep.md",
      "open/*", "!open/notes/", "open/notes/*", "!open/notes/keep.md",
    ]);
    expect(matches("keep.md")).toBe(false);
    expect(matches("private/keep.md")).toBe(true);
    expect(matches("closed/keep.md")).toBe(true);
    expect(matches("open/notes/")).toBe(false);
    expect(matches("open/notes/keep.md")).toBe(false);
    expect(matches("open/notes/draft.md")).toBe(true);
  });

  test("preserves escapes, significant spaces, character classes, and case", () => {
    const matches = compileGitignoreMatcher([
      String.raw`\#literal`, String.raw`\!literal`, String.raw`space\ `,
      " leading", "trailing   ", "report[0-9].txt", "secret?.txt", "UPPER",
    ]);
    expect(matches("#literal")).toBe(true);
    expect(matches("!literal")).toBe(true);
    expect(matches("space ")).toBe(true);
    expect(matches("space")).toBe(false);
    expect(matches(" leading")).toBe(true);
    expect(matches("leading")).toBe(false);
    expect(matches("trailing")).toBe(true);
    expect(matches("report3.txt")).toBe(true);
    expect(matches("reporta.txt")).toBe(false);
    expect(matches("secret1.txt")).toBe(true);
    expect(matches("secret12.txt")).toBe(false);
    expect(matches("upper")).toBe(false);
    expect(matches("UPPER")).toBe(true);
    expect(matches("")).toBe(false);
    expect(matches("../outside")).toBe(false);
  });
});

describe("watchIgnoreMatcher", () => {
  test("uses directory stats before pruning and always watches root ignore rules", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-watch-ignore-"));
    tempRoots.push(root);
    fs.writeFileSync(path.join(root, ".gitignore"), "*\n!notes/\nnotes/*\n!notes/keep.md\n!cache\ncache/\n!file-dir\nfile-dir/\n");
    fs.mkdirSync(path.join(root, "notes"));
    fs.mkdirSync(path.join(root, "cache"));
    fs.writeFileSync(path.join(root, "notes/keep.md"), "keep");
    fs.writeFileSync(path.join(root, "notes/drop.md"), "drop");
    fs.writeFileSync(path.join(root, "file-dir"), "not a directory");
    const matches = watchIgnoreMatcher(root);
    const check = (relative: string) => {
      const candidate = path.join(root, relative);
      return matches(candidate, fs.statSync(candidate));
    };

    expect(matches(path.join(root, "notes"))).toBe(false);
    expect(check("notes")).toBe(false);
    expect(check("notes/keep.md")).toBe(false);
    expect(check("notes/drop.md")).toBe(true);
    expect(check("cache")).toBe(true);
    expect(check("file-dir")).toBe(false);
    expect(check(".gitignore")).toBe(false);
    expect(matches(path.join(root, ".git"))).toBe(true);
    expect(matches(path.join(root, ".git/config"))).toBe(true);
    expect(matches(path.join(root, "../outside"))).toBe(true);
  });

  test("does not mistake a filename beginning with two dots for a parent path", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-watch-ignore-"));
    tempRoots.push(root);
    fs.writeFileSync(path.join(root, "..notes"), "keep");
    const candidate = path.join(root, "..notes");
    expect(watchIgnoreMatcher(root)(candidate, fs.statSync(candidate))).toBe(false);
  });
});

describe("watcher refresh", () => {
  test("reloads changed rules and queues refresh requests made during another refresh", async () => {
    const instance = makeInstance("reload", undefined);
    const ignorePath = path.join(instance.sidecarPath, ".gitignore");
    fs.writeFileSync(ignorePath, "notes/\n");
    fs.mkdirSync(path.join(instance.sidecarPath, "notes"));
    const notesPath = path.join(instance.sidecarPath, "notes");
    const notesStats = fs.statSync(notesPath);
    const instances = vi.spyOn(cli, "readInstances").mockReturnValue([instance]);
    vi.spyOn(cli, "logSidecarEvent").mockImplementation(() => undefined);

    const initial = Object.assign(new EventEmitter(), { close: vi.fn(async () => undefined) });
    const replacement = Object.assign(new EventEmitter(), { close: vi.fn(async () => undefined) });
    watch.mockReturnValueOnce(initial).mockReturnValueOnce(replacement);
    const state = createDaemonState({ once: false, intervalSeconds: 600, debounceSeconds: 60 });
    // Mark the peer as syncing so events queue another sync without spawning anything.
    state.syncing.add(instance.configPath);
    await refreshWatchers(state);
    expect(watch.mock.calls[0][1].ignored(notesPath, notesStats)).toBe(true);

    let finishClose!: () => void;
    const stale = {
      on: vi.fn(),
      close: vi.fn(() => new Promise<void>((resolve) => { finishClose = resolve; })),
    };
    state.watchers.set("removed-peer", stale);
    const inProgress = refreshWatchers(state);
    await vi.waitFor(() => expect(stale.close).toHaveBeenCalledOnce());

    fs.writeFileSync(ignorePath, "notes/*\n!notes/keep.md\n");
    initial.emit("all", "change", ignorePath);
    await vi.waitFor(() => expect(state.refreshPending).toBe(true));
    expect(initial.close).toHaveBeenCalledOnce();

    finishClose();
    await inProgress;
    expect(instances).toHaveBeenCalledTimes(3);
    expect(state.refreshing).toBe(false);
    expect(state.refreshPending).toBe(false);
    expect(watch).toHaveBeenCalledTimes(2);
    expect(state.watchers.get(instance.configPath)).toBe(replacement);
    const reloaded = watch.mock.calls[1][1].ignored;
    expect(reloaded(notesPath, notesStats)).toBe(false);
    const fileStats = fs.statSync(ignorePath);
    expect(reloaded(path.join(notesPath, "keep.md"), fileStats)).toBe(false);
    expect(reloaded(path.join(notesPath, "drop.md"), fileStats)).toBe(true);
    expect(state.trailingPending.has(instance.configPath)).toBe(true);
  });
});

describe("selectWatchTargets", () => {
  test("keeps the most recently synced instances within the limit", () => {
    const instances = [
      makeInstance("stale", "2026-01-01T00:00:00.000Z"),
      makeInstance("recent", "2026-07-01T00:00:00.000Z"),
      makeInstance("middle", "2026-04-01T00:00:00.000Z"),
      makeInstance("never", undefined),
    ];

    const targets = selectWatchTargets(instances, 2);

    expect(targets.map((instance) => instance.root)).toEqual([instances[1].root, instances[2].root]);
  });

  test("skips instances whose config or checkout is gone", () => {
    const healthy = makeInstance("healthy", "2026-06-01T00:00:00.000Z");
    const missingCheckout = makeInstance("no-checkout", "2026-07-01T00:00:00.000Z");
    fs.rmSync(missingCheckout.sidecarPath, { recursive: true, force: true });
    const missingConfig = makeInstance("no-config", "2026-07-02T00:00:00.000Z");
    fs.rmSync(missingConfig.configPath, { force: true });

    const targets = selectWatchTargets([healthy, missingCheckout, missingConfig], 10);

    expect(targets.map((instance) => instance.root)).toEqual([healthy.root]);
  });
});

function makeInstance(name: string, lastSyncAt: string | undefined): SidecarInstance {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `sidecar-unit-${name}-`));
  tempRoots.push(root);
  const configPath = path.join(root, ".sidecar");
  const sidecarPath = path.join(root, "sidecar");
  fs.writeFileSync(configPath, 'remote = "git@example.com:x.git"\n', "utf8");
  fs.mkdirSync(sidecarPath, { recursive: true });
  return {
    root,
    configPath,
    sidecarPath,
    remote: "git@example.com:x.git",
    branch: "main",
    inbox: "sidecar-inbox/test/abc",
    registeredAt: "2025-01-01T00:00:00.000Z",
    updatedAt: lastSyncAt ?? "2025-01-01T00:00:00.000Z",
    lastSyncAt,
  };
}

describe("scheduleFor", () => {
  const defaults = { once: false, intervalSeconds: 600, debounceSeconds: 60 };

  test("takes the repo's own debounce and interval, with the daemon cycle as the floor on interval", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-schedule-"));
    tempRoots.push(root);
    fs.writeFileSync(path.join(root, ".sidecar"), 'remote = "git@github.com:org/repo.git"\ndebounce = "10m"\ninterval = "1h"\n', "utf8");
    expect(scheduleFor(path.join(root, ".sidecar"), defaults)).toEqual({ debounceSeconds: 600, intervalSeconds: 3600 });
    fs.writeFileSync(path.join(root, ".sidecar"), 'remote = "git@github.com:org/repo.git"\ninterval = 30\n', "utf8");
    expect(scheduleFor(path.join(root, ".sidecar"), defaults)).toEqual({ debounceSeconds: 60, intervalSeconds: 600 });
  });

  test("falls back to the daemon defaults when the config is absent or unreadable", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-schedule-"));
    tempRoots.push(root);
    expect(scheduleFor(path.join(root, ".sidecar"), defaults)).toEqual({ debounceSeconds: 60, intervalSeconds: 600 });
    fs.writeFileSync(path.join(root, ".sidecar"), "remote = [\n", "utf8");
    expect(scheduleFor(path.join(root, ".sidecar"), defaults)).toEqual({ debounceSeconds: 60, intervalSeconds: 600 });
  });
});

describe("reviewDueAt", () => {
  const now = 1_000_000;

  test("books a due time still ahead as is, whoever asks", () => {
    for (const when of ["start", "change", "after-sync"] as const) {
      for (const comingBack of [false, true]) {
        expect(reviewDueAt(now + 30_000, when, now, 60_000, comingBack)).toBe(now + 30_000);
      }
    }
  });

  test("leaves a peer without a due review alone", () => {
    expect(reviewDueAt(undefined, "start", now, 60_000, false)).toBeUndefined();
    expect(reviewDueAt(undefined, "change", now, 60_000, false)).toBeUndefined();
  });

  test("an overdue review goes now at start", () => {
    expect(reviewDueAt(now - 1, "start", now, 60_000, false)).toBe(now);
  });

  test("a change goes now for an overdue review nothing else will come back for", () => {
    // An approval writes its due time moments ahead; the debounced scan reads
    // it after it has passed, with no retry booked to catch it.
    expect(reviewDueAt(now - 400, "change", now, 60_000, false)).toBe(now);
  });

  test("a change leaves an overdue review to whatever already brings the peer back", () => {
    // Booking now would override a booked retry or cut a backoff short.
    expect(reviewDueAt(now - 1, "change", now, 60_000, true)).toBeUndefined();
  });

  test("an overdue review a sync left behind waits a debounce, and never less than the settle window", () => {
    expect(reviewDueAt(now - 1, "after-sync", now, 60_000, false)).toBe(now + 60_000);
    expect(reviewDueAt(now - 1, "after-sync", now, 0, false)).toBe(now + 5000);
  });
});

function seedGitCheckout(dir: string): void {
  fs.mkdirSync(path.join(dir, ".git", "objects"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/sidecar-inbox/u/main\n", "utf8");
}

function seedLinkedWorktreeCheckout(primarySidecar: string, wtSidecar: string, name: string): void {
  const wtGitDir = path.join(primarySidecar, ".git", "worktrees", name);
  fs.mkdirSync(wtGitDir, { recursive: true });
  fs.writeFileSync(path.join(wtGitDir, "HEAD"), `ref: refs/heads/sidecar-inbox/u/${name}\n`, "utf8");
  fs.writeFileSync(path.join(wtGitDir, "commondir"), "../..\n", "utf8");
  fs.mkdirSync(wtSidecar, { recursive: true });
  fs.writeFileSync(path.join(wtSidecar, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");
}

describe("idle cycle backoff", () => {
  test("doubles the poll interval on consecutive quiet cycles up to the cap", () => {
    expect(nextCycleIntervalSeconds(600, 0)).toBe(600);
    expect(nextCycleIntervalSeconds(600, 1)).toBe(1200);
    expect(nextCycleIntervalSeconds(600, 2)).toBe(2400);
    expect(nextCycleIntervalSeconds(600, 3)).toBe(MAX_IDLE_INTERVAL_SECONDS);
    expect(nextCycleIntervalSeconds(600, 10)).toBe(MAX_IDLE_INTERVAL_SECONDS);
    // A peer already configured for a longer interval stays at that interval.
    expect(nextCycleIntervalSeconds(7200, 0)).toBe(7200);
    expect(nextCycleIntervalSeconds(7200, 5)).toBe(7200);
  });

  test("skips recently synced and idle-backed-off stores until due", () => {
    const t0 = 10_000_000;
    expect(isCycleDue(undefined, t0, 600, 600, 0)).toBe(true);
    // Recent watch sync 60s ago skips the next default cycle.
    expect(isCycleDue(t0, t0 + 60_000, 600, 600, 0)).toBe(false);
    expect(isCycleDue(t0, t0 + 600_000, 600, 600, 0)).toBe(true);
    // After 1 quiet cycle, waits 1200s instead of 600s.
    expect(isCycleDue(t0, t0 + 600_000, 600, 600, 1)).toBe(false);
    expect(isCycleDue(t0, t0 + 1_200_000, 600, 600, 1)).toBe(true);
    // Configured interval longer than daemon poll keeps one-cycle lookahead slack.
    expect(isCycleDue(t0, t0 + 2_999_000, 3600, 600, 0)).toBe(false);
    expect(isCycleDue(t0, t0 + 3_000_000, 3600, 600, 0)).toBe(true);
  });
});

describe("groupInstancesByStore", () => {
  test("groups linked worktrees with their primary clone and isolates independent clones and missing checkouts", () => {
    const primary = makeInstance("primary", undefined);
    seedGitCheckout(primary.sidecarPath);
    const wt1 = makeInstance("wt1", undefined);
    seedLinkedWorktreeCheckout(primary.sidecarPath, wt1.sidecarPath, "wt1");
    const wt2 = makeInstance("wt2", undefined);
    seedLinkedWorktreeCheckout(primary.sidecarPath, wt2.sidecarPath, "wt2");
    const independent = makeInstance("independent", undefined);
    seedGitCheckout(independent.sidecarPath);
    const missingCheckout = makeInstance("missing", undefined);
    fs.rmSync(missingCheckout.sidecarPath, { recursive: true, force: true });

    // Put a linked worktree first to confirm the primary clone is still elected representative.
    const groups = groupInstancesByStore([wt1, primary, independent, wt2, missingCheckout]);

    expect(groups).toHaveLength(3);
    const shared = groups.find((g) => g.representative === primary)!;
    expect(shared.siblings).toEqual([wt1, wt2]);
    expect(groups.find((g) => g.representative === independent)?.siblings).toEqual([]);
    expect(groups.find((g) => g.representative === missingCheckout)?.siblings).toEqual([]);
  });
  test("keeps distinct peers separate even if they point at the same store", () => {
    const primary = makeInstance("peer-a", undefined);
    seedGitCheckout(primary.sidecarPath);
    const secondPeerConfig = path.join(primary.root, ".sidecar.notes");
    fs.writeFileSync(secondPeerConfig, 'remote = "git@example.com:y.git"\n', "utf8");
    const secondPeer: SidecarInstance = { ...primary, configPath: secondPeerConfig };

    const groups = groupInstancesByStore([primary, secondPeer]);

    expect(groups).toHaveLength(2);
    expect(groups.every((g) => g.siblings.length === 0)).toBe(true);
  });
});

describe("runCycle", () => {
  test("deduplicates linked worktrees to one remote sync and snapshots only dirty siblings", async () => {
    const primary = makeInstance("family-primary", undefined);
    seedGitCheckout(primary.sidecarPath);
    const cleanSibling = makeInstance("family-clean", undefined);
    seedLinkedWorktreeCheckout(primary.sidecarPath, cleanSibling.sidecarPath, "clean");
    const dirtySibling = makeInstance("family-dirty", undefined);
    seedLinkedWorktreeCheckout(primary.sidecarPath, dirtySibling.sidecarPath, "dirty");

    vi.spyOn(cli, "readSettings").mockReturnValue({ daemonEnabled: true, autoUpdate: false });
    vi.spyOn(cli, "readInstances").mockReturnValue([cleanSibling, primary, dirtySibling]);
    vi.spyOn(cli, "logSidecarEvent").mockImplementation(() => undefined);

    const calls: Array<{ key: string; trigger: string; localOnly?: boolean; skipRemoteArm?: boolean }> = [];
    const state = createDaemonState({ once: false, intervalSeconds: 600, debounceSeconds: 60 });

    await runCycle(state, {
      isDirty: async (key) => key === dirtySibling.configPath,
      refsFingerprint: async () => "refs/heads/main aaa",
      sync: async (_state, key, trigger, options) => {
        calls.push({ key, trigger, localOnly: options?.localOnly, skipRemoteArm: options?.skipRemoteArm });
        return true;
      },
    });

    expect(calls).toEqual([
      { key: dirtySibling.configPath, trigger: "cycle", localOnly: true, skipRemoteArm: true },
      { key: primary.configPath, trigger: "cycle", localOnly: undefined, skipRemoteArm: undefined },
    ]);
  });

  test("backs off quiet cycles and resets immediately when refs change or runner becomes dirty", async () => {
    const repo = makeInstance("quiet", undefined);
    seedGitCheckout(repo.sidecarPath);
    vi.spyOn(cli, "readSettings").mockReturnValue({ daemonEnabled: true, autoUpdate: false });
    vi.spyOn(cli, "readInstances").mockReturnValue([repo]);
    vi.spyOn(cli, "logSidecarEvent").mockImplementation(() => undefined);

    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let currentRef = "refs/heads/main aaa";
    let dirty = false;
    let syncedCount = 0;

    const state = createDaemonState({ once: false, intervalSeconds: 600, debounceSeconds: 60 });
    const deps = {
      isDirty: async () => dirty,
      refsFingerprint: async () => currentRef,
      sync: async () => {
        syncedCount += 1;
        return true;
      },
    };

    // Cycle 1: first sync runs; refs unchanged -> idleCycles becomes 1 (next interval 1200s).
    await runCycle(state, deps);
    expect(syncedCount).toBe(1);

    // Cycle 2 at +600s: clean and backed off -> skipped.
    now += 600_000;
    await runCycle(state, deps);
    expect(syncedCount).toBe(1);

    // Cycle 3 at +1200s: runs; remote change arrives during sync -> idleCycles resets to 0.
    now += 600_000;
    await runCycle(state, {
      ...deps,
      sync: async () => {
        syncedCount += 1;
        currentRef = "refs/heads/main bbb";
        return true;
      },
    });
    expect(syncedCount).toBe(2);

    // Cycle 4 at +600s: runs on base cadence because remote activity reset backoff, then backs off again.
    now += 600_000;
    await runCycle(state, deps);
    expect(syncedCount).toBe(3);

    // Cycle 5 at +600s: would be skipped by idle backoff, but a dirty runner still syncs immediately.
    now += 600_000;
    dirty = true;
    await runCycle(state, deps);
    expect(syncedCount).toBe(4);
  });

  test("promotes a healthy sibling when the primary is in failure backoff", async () => {
    const primary = makeInstance("backoff-primary", undefined);
    seedGitCheckout(primary.sidecarPath);
    const siblingA = makeInstance("backoff-sib-a", undefined);
    seedLinkedWorktreeCheckout(primary.sidecarPath, siblingA.sidecarPath, "a");
    const siblingB = makeInstance("backoff-sib-b", undefined);
    seedLinkedWorktreeCheckout(primary.sidecarPath, siblingB.sidecarPath, "b");

    vi.spyOn(cli, "readSettings").mockReturnValue({ daemonEnabled: true, autoUpdate: false });
    vi.spyOn(cli, "readInstances").mockReturnValue([primary, siblingA, siblingB]);
    vi.spyOn(cli, "logSidecarEvent").mockImplementation(() => undefined);

    const state = createDaemonState({ once: false, intervalSeconds: 600, debounceSeconds: 60 });
    state.skipUntilCycle.set(primary.configPath, 10);

    const calls: Array<{ key: string; localOnly?: boolean }> = [];
    await runCycle(state, {
      isDirty: async (key) => key === siblingB.configPath,
      refsFingerprint: async () => "refs/heads/main aaa",
      sync: async (_state, key, _trigger, options) => {
        calls.push({ key, localOnly: options?.localOnly });
        return true;
      },
    });

    expect(calls).toEqual([
      { key: siblingB.configPath, localOnly: true },
      { key: siblingA.configPath, localOnly: undefined },
    ]);
  });

  test("rotates a clean sibling approaching health staleness into the store's single remote sync", async () => {
    const now = Date.parse("2026-12-09T12:00:00.000Z");
    vi.spyOn(Date, "now").mockReturnValue(now);

    const primary = makeInstance("health-primary", new Date(now - 60_000).toISOString());
    seedGitCheckout(primary.sidecarPath);
    const freshSibling = makeInstance("health-fresh", new Date(now - 30 * 60_000).toISOString());
    seedLinkedWorktreeCheckout(primary.sidecarPath, freshSibling.sidecarPath, "fresh");
    const staleSibling = makeInstance("health-stale", new Date(now - SIBLING_HEALTH_REFRESH_MS - 60_000).toISOString());
    seedLinkedWorktreeCheckout(primary.sidecarPath, staleSibling.sidecarPath, "stale");

    vi.spyOn(cli, "readSettings").mockReturnValue({ daemonEnabled: true, autoUpdate: false });
    vi.spyOn(cli, "readInstances").mockReturnValue([primary, freshSibling, staleSibling]);
    vi.spyOn(cli, "logSidecarEvent").mockImplementation(() => undefined);

    const state = createDaemonState({ once: false, intervalSeconds: 600, debounceSeconds: 60 });
    const groupKey = groupInstancesByStore([primary, freshSibling, staleSibling])[0].key;
    state.storeLastRemoteSyncAt.set(groupKey, now - 60_000);
    state.storeIdleCycles.set(groupKey, 3);

    const syncedKeys: string[] = [];
    await runCycle(state, {
      isDirty: async () => false,
      refsFingerprint: async () => "refs/heads/main aaa",
      sync: async (_state, key) => {
        syncedKeys.push(key);
        return true;
      },
    });

    // Only the stale sibling runs the store's single remote sync; primary is not synced twice.
    expect(syncedKeys).toEqual([staleSibling.configPath]);
  });

  test("rotates a never-remotely-synced sibling for health and skips members currently syncing", async () => {
    const now = Date.parse("2026-12-09T12:00:00.000Z");
    vi.spyOn(Date, "now").mockReturnValue(now);

    const primary = makeInstance("never-primary", new Date(now - 60_000).toISOString());
    seedGitCheckout(primary.sidecarPath);
    const syncingSibling = makeInstance("never-syncing", undefined);
    seedLinkedWorktreeCheckout(primary.sidecarPath, syncingSibling.sidecarPath, "syncing");
    const neverSyncedSibling = makeInstance("never-synced", undefined);
    seedLinkedWorktreeCheckout(primary.sidecarPath, neverSyncedSibling.sidecarPath, "never");

    vi.spyOn(cli, "readSettings").mockReturnValue({ daemonEnabled: true, autoUpdate: false });
    vi.spyOn(cli, "readInstances").mockReturnValue([primary, syncingSibling, neverSyncedSibling]);
    vi.spyOn(cli, "logSidecarEvent").mockImplementation(() => undefined);

    const state = createDaemonState({ once: false, intervalSeconds: 600, debounceSeconds: 60 });
    state.syncing.add(syncingSibling.configPath);
    const groupKey = groupInstancesByStore([primary, syncingSibling, neverSyncedSibling])[0].key;
    state.storeLastRemoteSyncAt.set(groupKey, now - 60_000);
    state.storeIdleCycles.set(groupKey, 3);

    const syncedKeys: string[] = [];
    await runCycle(state, {
      isDirty: async () => false,
      refsFingerprint: async () => "refs/heads/main aaa",
      sync: async (_state, key) => {
        syncedKeys.push(key);
        return true;
      },
    });

    expect(syncedKeys).toEqual([neverSyncedSibling.configPath]);
  });

  test("drops missing directories after 3 misses and prunes worktrees on surviving nested stores", async () => {
    const surviving = makeInstance("surviving", undefined);
    seedGitCheckout(surviving.sidecarPath);
    const gone = makeInstance("gone", undefined);
    fs.rmSync(gone.root, { recursive: true, force: true });
    const missingConfigOnly = makeInstance("missing-config", undefined);
    fs.rmSync(missingConfigOnly.configPath, { force: true });

    vi.spyOn(cli, "readSettings").mockReturnValue({ daemonEnabled: true, autoUpdate: false });
    vi.spyOn(cli, "readInstances").mockReturnValue([surviving, gone, missingConfigOnly]);
    const unregister = vi.spyOn(cli, "unregisterInstance").mockImplementation(() => undefined);
    const log = vi.spyOn(cli, "logSidecarEvent").mockImplementation(() => undefined);
    const prunedStores: string[] = [];

    const state = createDaemonState({ once: false, intervalSeconds: 600, debounceSeconds: 60 });
    const deps = {
      isDirty: async () => false,
      refsFingerprint: async () => "refs/heads/main aaa",
      pruneWorktrees: async (sidecarPath: string) => { prunedStores.push(sidecarPath); },
      sync: async () => true,
    };

    // Miss 1 and 2: keep the 3-miss grace for unmounted volumes / moved repos.
    await runCycle(state, deps);
    await runCycle(state, deps);
    expect(unregister).not.toHaveBeenCalled();
    expect(prunedStores).toEqual([]);
    expect(log).toHaveBeenCalledWith("daemon-skip", { root: gone.root, reason: "directory-missing", misses: 1 });
    expect(log).toHaveBeenCalledWith("daemon-skip", { root: missingConfigOnly.root, reason: "config-missing", misses: 1 });

    // Miss 3: both are pruned and surviving nested store runs `git worktree prune`.
    await runCycle(state, deps);
    expect(unregister).toHaveBeenCalledWith(gone.configPath);
    expect(unregister).toHaveBeenCalledWith(missingConfigOnly.configPath);
    expect(prunedStores).toEqual([surviving.sidecarPath]);
    expect(log).toHaveBeenCalledWith("daemon-prune", { root: gone.root, reason: "directory-missing" });
    expect(log).toHaveBeenCalledWith("daemon-prune", { root: missingConfigOnly.root, reason: "config-missing" });
  });
});
