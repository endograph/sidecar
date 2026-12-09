import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  currentBranch,
  ensureCommitIdentity,
  familyPrimaryRoot,
  git,
  gitCommonDir,
  gitDir,
  isDirty,
  isPrimaryGitCheckout,
  sidecarCommonGitDir,
} from "../src/git.js";

const tempRoots: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("pure-FS git metadata helpers", () => {
  test("resolve primary clones and linked worktrees accurately", () => {
    const base = tempDir("sidecar-git-meta-");
    const primary = path.join(base, "primary");
    const worktree = path.join(base, "worktree");
    fs.mkdirSync(primary);
    git(primary, ["init", "-b", "main"]);
    git(primary, ["config", "user.name", "Test"]);
    git(primary, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(primary, "a.txt"), "hello\n", "utf8");
    git(primary, ["add", "a.txt"]);
    git(primary, ["commit", "-m", "init"]);
    git(primary, ["worktree", "add", "-b", "sidecar-inbox/test/wt1", worktree]);

    expect(fs.realpathSync(gitDir(primary))).toBe(fs.realpathSync(path.join(primary, ".git")));
    expect(fs.realpathSync(gitCommonDir(primary))).toBe(fs.realpathSync(path.join(primary, ".git")));
    expect(isPrimaryGitCheckout(primary)).toBe(true);
    expect(currentBranch(primary)).toBe("main");
    expect(familyPrimaryRoot(primary)).toBeUndefined();

    expect(fs.realpathSync(gitDir(worktree))).toBe(fs.realpathSync(path.join(primary, ".git", "worktrees", "worktree")));
    expect(fs.realpathSync(gitCommonDir(worktree))).toBe(fs.realpathSync(path.join(primary, ".git")));
    expect(sidecarCommonGitDir(worktree)).toBe(sidecarCommonGitDir(primary));
    expect(isPrimaryGitCheckout(worktree)).toBe(false);
    expect(currentBranch(worktree)).toBe("sidecar-inbox/test/wt1");
    expect(fs.realpathSync(familyPrimaryRoot(worktree)!)).toBe(fs.realpathSync(primary));
  });

  test("falls back cleanly when HEAD is corrupt", () => {
    const dir = tempDir("sidecar-corrupt-");
    fs.mkdirSync(path.join(dir, ".git", "objects"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".git", "HEAD"), "garbage\n", "utf8");

    expect(sidecarCommonGitDir(dir)).toBeUndefined();
    expect(isPrimaryGitCheckout(dir)).toBe(false);
  });

  test("ensureCommitIdentity sets missing identity values in one check", () => {
    const dir = tempDir("sidecar-id-");
    git(dir, ["init"]);
    ensureCommitIdentity(dir);
    expect(git(dir, ["config", "user.name"]).stdout.trim()).toBeTruthy();
    expect(git(dir, ["config", "user.email"]).stdout.trim()).toBeTruthy();
  });

  test("isDirty detects new untracked files even when status.showUntrackedFiles is no", () => {
    const dir = tempDir("sidecar-untracked-");
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.name", "Test"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "status.showUntrackedFiles", "no"]);
    fs.writeFileSync(path.join(dir, "tracked.txt"), "ok\n", "utf8");
    git(dir, ["add", "tracked.txt"]);
    git(dir, ["commit", "-m", "init"]);

    expect(isDirty(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, "new-note.md"), "untracked\n", "utf8");
    expect(isDirty(dir)).toBe(true);
  });

  test("familyPrimaryRoot does not mistake a bare .git container for a main worktree", () => {
    const base = tempDir("sidecar-bare-wt-");
    const container = path.join(base, "proj");
    const bareGit = path.join(container, ".git");
    const wt = path.join(container, "main");
    fs.mkdirSync(container);
    git(container, ["init", "--bare", bareGit]);
    git(base, ["--git-dir", bareGit, "worktree", "add", "--orphan", "-b", "main", wt]);

    // Bare container is not a working tree, so familyPrimaryRoot falls back to
    // git worktree list (which names the bare git dir, not the parent container).
    expect(familyPrimaryRoot(wt)).not.toBe(container);
  });
});
