import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../src/git.js", async (original) => ({
  ...await original<typeof import("../src/git.js")>(),
  currentBranch: vi.fn(),
  ensureCommitIdentity: vi.fn(),
  fetch: vi.fn(),
  git: vi.fn(),
  gitCommonDir: vi.fn(),
  gitDir: vi.fn(),
  isAncestor: vi.fn(),
  isDirty: vi.fn(),
}));
vi.mock("../src/state.js", async (original) => ({
  ...await original<typeof import("../src/state.js")>(),
  logSidecarEvent: vi.fn(),
}));

import { currentBranch, fetch, git, gitCommonDir, gitDir, isAncestor, isDirty } from "../src/git.js";
import { rulesFingerprint } from "../src/rules.js";
import { logSidecarEvent } from "../src/state.js";
import { ensureRedactionFilter, parseWorktreeList, settleCheckouts, siblingCheckouts, syncProject, type SiblingCheckout } from "../src/sync.js";
import type { SidecarConfig } from "../src/config.js";

const config: SidecarConfig = {
  peer: "default", version: 1, remote: "unused", path: "sidecar", branch: "main",
  inbox: "sidecar-inbox/{user}/{random}", resolve: "fork", redaction: "secrets",
};

const tempRoots: string[] = [];

function mockRefTips(tips: Record<string, string>): void {
  const stdout = Object.entries(tips).map(([ref, oid]) => `${ref} ${oid}`).join("\n");
  vi.mocked(git).mockImplementation((_repo, args) => {
    if (args[0] === "for-each-ref") return { status: 0, stdout, stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(currentBranch).mockReturnValue("inbox");
  mockRefTips({ "refs/heads/main": "aaa111" });
});

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("best-effort sibling settling", () => {
  test("skips siblings and current checkout already at main without spawning status or merge", () => {
    mockRefTips({
      "refs/heads/main": "aaa111",
      "refs/heads/inbox": "aaa111",
      "refs/heads/sidecar-inbox/u/a": "aaa111",
      "refs/heads/sidecar-inbox/u/b": "bbb222",
      "refs/heads/sidecar-inbox/u/c": "aaa111",
    });
    vi.mocked(isDirty).mockReturnValue(false);
    const siblings: SiblingCheckout[] = [
      { path: "up-to-date-a", branch: "sidecar-inbox/u/a" },
      { path: "behind-b", branch: "sidecar-inbox/u/b" },
      { path: "up-to-date-c", branch: "sidecar-inbox/u/c" },
    ];

    expect(settleCheckouts("current", config, "inbox", siblings)).toBe("aaa111");

    expect(vi.mocked(isDirty).mock.calls).toEqual([["behind-b"]]);
    expect(vi.mocked(git).mock.calls.filter(([, args]) => args[0] !== "for-each-ref")).toEqual([
      ["behind-b", ["merge", "--ff-only", "main"], { check: false }],
    ]);
    expect(logSidecarEvent).toHaveBeenCalledWith("settle", { sidecarPath: "current", siblings: 1 });
  });

  test("logs nothing and touches no siblings when every checkout is already at main", () => {
    mockRefTips({
      "refs/heads/main": "aaa111",
      "refs/heads/inbox": "aaa111",
      "refs/heads/sidecar-inbox/u/a": "aaa111",
    });

    expect(settleCheckouts("current", config, "inbox", [{ path: "up-to-date", branch: "sidecar-inbox/u/a" }])).toBe("aaa111");

    expect(isDirty).not.toHaveBeenCalled();
    expect(vi.mocked(git).mock.calls.filter(([, args]) => args[0] !== "for-each-ref")).toEqual([]);
    expect(logSidecarEvent).not.toHaveBeenCalled();
  });

  test("skips a sibling whose dirty check fails and continues without changing its policy", () => {
    mockRefTips({
      "refs/heads/main": "aaa111",
      "refs/heads/sidecar-inbox/u/bad": "old",
      "refs/heads/sidecar-inbox/u/healthy": "old",
      "refs/heads/sidecar-inbox/u/mid": "old",
      "refs/heads/sidecar-inbox/u/also": "old",
    });
    vi.mocked(isDirty).mockImplementation((repo) => {
      if (repo === "bad-policy") throw new Error("sidecar redaction rules changed; run sidecar sync");
      return repo === "mid-edit";
    });
    const siblings: SiblingCheckout[] = [
      { path: "bad-policy", branch: "sidecar-inbox/u/bad" },
      { path: "healthy", branch: "sidecar-inbox/u/healthy" },
      { path: "mid-edit", branch: "sidecar-inbox/u/mid" },
      { path: "also-healthy", branch: "sidecar-inbox/u/also" },
    ];

    expect(() => settleCheckouts("current", config, "inbox", siblings)).not.toThrow();

    expect(vi.mocked(isDirty).mock.calls.map(([repo]) => repo)).toEqual(["bad-policy", "healthy", "mid-edit", "also-healthy"]);
    expect(vi.mocked(git).mock.calls.filter(([, args]) => args[0] !== "for-each-ref")).toEqual([
      ["healthy", ["merge", "--ff-only", "main"], { check: false }],
      ["also-healthy", ["merge", "--ff-only", "main"], { check: false }],
    ]);
    expect(logSidecarEvent).toHaveBeenCalledWith("settle-skip", {
      sidecarPath: "bad-policy", message: "sidecar redaction rules changed; run sidecar sync",
    });
    expect(logSidecarEvent).toHaveBeenCalledWith("settle", { sidecarPath: "current", siblings: 2 });
  });

  test("continues after a sibling merge throws", () => {
    vi.mocked(git).mockImplementation((repo, args) => {
      if (args[0] === "for-each-ref") return { status: 0, stdout: "refs/heads/main aaa111\n", stderr: "" };
      if (repo === "gone") throw new Error("working directory is gone");
      return { status: 0, stdout: "", stderr: "" };
    });
    expect(() => settleCheckouts("current", config, "inbox", [
      { path: "gone", branch: "sidecar-inbox/u/gone" },
      { path: "healthy", branch: "sidecar-inbox/u/healthy" },
    ])).not.toThrow();
    expect(git).toHaveBeenCalledWith("healthy", ["merge", "--ff-only", "main"], { check: false });
    expect(logSidecarEvent).toHaveBeenCalledWith("settle", { sidecarPath: "current", siblings: 1 });
  });

  test("leaves a current checkout holding uncaptured edits alone and still settles its siblings", () => {
    mockRefTips({
      "refs/heads/main": "aaa111",
      "refs/heads/inbox": "old000",
      "refs/heads/sidecar-inbox/u/healthy": "old000",
    });
    vi.mocked(isDirty).mockImplementation((repo) => repo === "current");

    expect(() => settleCheckouts("current", config, "inbox", [{ path: "healthy", branch: "sidecar-inbox/u/healthy" }])).not.toThrow();

    // Nothing ran in the current checkout: no switch, no fast-forward over the edit.
    expect(vi.mocked(git).mock.calls.filter(([, args]) => args[0] !== "for-each-ref")).toEqual([
      ["healthy", ["merge", "--ff-only", "main"], { check: false }],
    ]);
    expect(logSidecarEvent).toHaveBeenCalledWith("settle-deferred", { sidecarPath: "current" });
    expect(logSidecarEvent).toHaveBeenCalledWith("settle", { sidecarPath: "current", siblings: 1 });
  });

  test("defers when an edit lands between the dirty check and the fast-forward", () => {
    let edited = false;
    vi.mocked(isDirty).mockImplementation((repo) => repo === "current" && edited);
    vi.mocked(git).mockImplementation((repo, args) => {
      if (args[0] === "for-each-ref") return { status: 0, stdout: "refs/heads/main aaa111\nrefs/heads/inbox old000\n", stderr: "" };
      if (repo === "current" && args[0] === "merge") {
        edited = true;
        return { status: 1, stdout: "", stderr: "Your local changes would be overwritten by merge" };
      }
      return { status: 0, stdout: "", stderr: "" };
    });

    expect(() => settleCheckouts("current", config, "inbox", [])).not.toThrow();
    expect(logSidecarEvent).toHaveBeenCalledWith("settle-deferred", { sidecarPath: "current" });
  });

  test("still fails when a clean current checkout cannot fast-forward", () => {
    vi.mocked(isDirty).mockReturnValue(false);
    vi.mocked(git).mockImplementation((repo, args) => {
      if (args[0] === "for-each-ref") return { status: 0, stdout: "refs/heads/main aaa111\nrefs/heads/inbox old000\n", stderr: "" };
      return repo === "current" && args[0] === "merge"
        ? { status: 128, stdout: "", stderr: "fatal: Not possible to fast-forward, aborting." }
        : { status: 0, stdout: "", stderr: "" };
    });

    expect(() => settleCheckouts("current", config, "inbox", [{ path: "healthy", branch: "sidecar-inbox/u/healthy" }])).toThrow("Not possible to fast-forward");
  });
});

describe("worktree listing and pruning", () => {
  test("parses worktree porcelain stanzas including prunable and locked flags", () => {
    const output = [
      "worktree /repo/main/sidecar",
      "HEAD 1111111111111111111111111111111111111111",
      "branch refs/heads/sidecar-inbox/u/main",
      "",
      "worktree /tmp/gone/sidecar",
      "HEAD 2222222222222222222222222222222222222222",
      "branch refs/heads/sidecar-inbox/u/gone",
      "prunable gitdir file points to non-existent location",
      "",
      "worktree /mnt/removable/sidecar",
      "HEAD 3333333333333333333333333333333333333333",
      "branch refs/heads/sidecar-inbox/u/locked",
      "locked removable drive",
      "",
      "worktree /tmp/scratch",
      "HEAD 4444444444444444444444444444444444444444",
      "detached",
      "",
    ].join("\n");

    expect(parseWorktreeList(output)).toEqual([
      { path: "/repo/main/sidecar", branch: "sidecar-inbox/u/main", prunable: false, locked: false },
      { path: "/tmp/gone/sidecar", branch: "sidecar-inbox/u/gone", prunable: true, locked: false },
      { path: "/mnt/removable/sidecar", branch: "sidecar-inbox/u/locked", prunable: false, locked: true },
      { path: "/tmp/scratch", branch: undefined, prunable: false, locked: false },
    ]);
  });

  test("siblingCheckouts drops missing/prunable worktrees and runs git worktree prune", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-wt-"));
    tempRoots.push(dir);
    const self = path.join(dir, "self");
    const alive = path.join(dir, "alive");
    const gone = path.join(dir, "gone");
    fs.mkdirSync(self);
    fs.mkdirSync(alive);

    vi.mocked(git).mockImplementation((_repo, args) => {
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          status: 0,
          stdout: [
            `worktree ${self}`,
            "branch refs/heads/sidecar-inbox/u/self",
            "",
            `worktree ${alive}`,
            "branch refs/heads/sidecar-inbox/u/alive",
            "",
            `worktree ${gone}`,
            "branch refs/heads/sidecar-inbox/u/gone",
            "prunable gitdir file points to non-existent location",
            "",
          ].join("\n"),
          stderr: "",
        };
      }
      return { status: 0, stdout: "", stderr: "" };
    });

    const siblings = siblingCheckouts(self, config);

    expect(siblings).toEqual([{ path: alive, branch: "sidecar-inbox/u/alive" }]);
    // Uses an explicit 1-week grace window (never --expire now or plain prune,
    // which prunes immediately) so repairLinkedCheckout stays intact.
    expect(git).toHaveBeenCalledWith(self, ["worktree", "prune", "--expire", "1.week.ago"], { check: false });
    expect(logSidecarEvent).toHaveBeenCalledWith("worktree-prune", { sidecarPath: self, pruned: 1 });
  });

  test("siblingCheckouts never prunes worktrees in standalone repos", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-wt-standalone-"));
    tempRoots.push(dir);
    const self = path.join(dir, "self");
    const gone = path.join(dir, "gone");
    fs.mkdirSync(self);

    vi.mocked(git).mockReturnValue({
      status: 0,
      stdout: [
        `worktree ${self}`,
        "branch refs/heads/sidecar-inbox/u/self",
        "",
        `worktree ${gone}`,
        "branch refs/heads/feature",
        "prunable gitdir file points to non-existent location",
        "",
      ].join("\n"),
      stderr: "",
    });

    const siblings = siblingCheckouts(self, { ...config, path: "." });

    expect(siblings).toEqual([]);
    expect(git).not.toHaveBeenCalledWith(self, ["worktree", "prune", "--expire", "1.week.ago"], { check: false });
  });

  test("siblingCheckouts does not run git worktree prune when all worktrees exist", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-wt-"));
    tempRoots.push(dir);
    const self = path.join(dir, "self");
    const alive = path.join(dir, "alive");
    fs.mkdirSync(self);
    fs.mkdirSync(alive);

    vi.mocked(git).mockReturnValue({
      status: 0,
      stdout: [
        `worktree ${self}`,
        "branch refs/heads/sidecar-inbox/u/self",
        "",
        `worktree ${alive}`,
        "branch refs/heads/sidecar-inbox/u/alive",
        "",
      ].join("\n"),
      stderr: "",
    });

    const siblings = siblingCheckouts(self, config);

    expect(siblings).toEqual([{ path: alive, branch: "sidecar-inbox/u/alive" }]);
    expect(git).not.toHaveBeenCalledWith(self, ["worktree", "prune", "--expire", "1.week.ago"], { check: false });
  });
});

describe("no-op syncProject call budget", () => {
  test("fetches once, skips redundant push/add/isAncestor, and skips already-current siblings", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-noop-sync-"));
    tempRoots.push(dir);
    const sidecar = path.join(dir, "sidecar");
    const sibling = path.join(dir, "sibling");
    const gitDirectory = path.join(sidecar, ".git");
    fs.mkdirSync(path.join(gitDirectory, "info"), { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(gitDirectory, "sidecar-id"), "abc123def456\n", "utf8");

    const cfg: SidecarConfig = {
      peer: "default", version: 1, remote: "https://example.com/repo.git",
      path: "sidecar", branch: "main", inbox: "sidecar-inbox/test/{random}",
      resolve: "fork", redaction: "none",
    };
    const inbox = "sidecar-inbox/test/abc123def456";
    const sibInbox = "sidecar-inbox/test/fedcba654321";

    vi.mocked(gitDir).mockReturnValue(gitDirectory);
    vi.mocked(gitCommonDir).mockReturnValue(gitDirectory);
    vi.mocked(currentBranch).mockReturnValue(inbox);

    // Pre-wire redaction filter + revision so the sync is truly steady-state.
    const filterConfig = new Map<string, string>();
    vi.mocked(git).mockImplementation((_repo, args) => {
      if (args[0] === "config" && args[1] === "--get-regexp") {
        return { status: 0, stdout: [...filterConfig].map(([k, v]) => `${k} ${v}`).join("\n"), stderr: "" };
      }
      if (args[0] === "config" && args.length === 3) {
        filterConfig.set(args[1], args[2]);
      }
      return { status: 0, stdout: "", stderr: "" };
    });
    ensureRedactionFilter(sidecar, "none", cfg);
    fs.writeFileSync(path.join(gitDirectory, "sidecar-redaction-revision"), `3:none:${rulesFingerprint(cfg.rules)}`, "utf8");
    vi.mocked(git).mockClear();
    vi.mocked(fetch).mockClear();
    vi.mocked(isAncestor).mockClear();
    vi.mocked(isDirty).mockClear();

    const tip = "1111111111111111111111111111111111111111";
    const allRefs = [
      `refs/heads/main ${tip}`,
      `refs/remotes/origin/main ${tip}`,
      `refs/heads/${inbox} ${tip}`,
      `refs/remotes/origin/${inbox} ${tip}`,
      `refs/heads/${sibInbox} ${tip}`,
    ].join("\n");

    vi.mocked(git).mockImplementation((_repo, args) => {
      if (args[0] === "config" && args[1] === "--get-regexp") {
        return { status: 0, stdout: [...filterConfig].map(([k, v]) => `${k} ${v}`).join("\n"), stderr: "" };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          status: 0,
          stdout: `worktree ${sidecar}\nbranch refs/heads/${inbox}\n\nworktree ${sibling}\nbranch refs/heads/${sibInbox}\n`,
          stderr: "",
        };
      }
      if (args[0] === "for-each-ref") {
        if (args.includes("--no-merged")) return { status: 0, stdout: "", stderr: "" };
        return { status: 0, stdout: allRefs, stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    });

    syncProject(dir, cfg, { snapshot: true, remote: true });

    const gitCalls = vi.mocked(git).mock.calls;
    // Exactly one remote fetch (never two).
    expect(fetch).toHaveBeenCalledTimes(1);
    // No push when origin/<inbox> and origin/main already match local tips.
    expect(gitCalls.some(([, args]) => args[0] === "push")).toBe(false);
    // Clean checkout with unchanged policy never runs `git add -A`, and its
    // status check uses explicit untracked/submodule flags with optional locks
    // enabled so stale stat entries refresh once.
    expect(gitCalls.some(([, args]) => args[0] === "add")).toBe(false);
    expect(gitCalls.some(([, args]) =>
      args[0] === "status" && args.includes("--untracked-files=all") && args.includes("--ignore-submodules=dirty"),
    )).toBe(true);
    // Batched `--no-merged` avoids per-inbox `merge-base --is-ancestor` spawns.
    expect(isAncestor).not.toHaveBeenCalled();
    // Already-current sibling is never checked for dirtiness or fast-forwarded.
    expect(isDirty).not.toHaveBeenCalled();
    expect(gitCalls.some(([repo]) => repo === sibling)).toBe(false);
  });
});
