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
});
