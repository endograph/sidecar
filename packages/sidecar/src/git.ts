// Git plumbing: every spawn of the git binary goes through here, plus the
// ref/worktree predicates built on it and the "repo family" election (which
// working copy of a repo owns the shared VCS store).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { SidecarError, currentHost, currentUser, realpathOr, slug } from "./util.js";

type GitResult = {
  status: number;
  stdout: string;
  stderr: string;
};

type GitBytesResult = {
  status: number;
  stdout: Buffer;
  stderr: Buffer;
};

export function git(
  repo: string,
  args: string[],
  options: { check?: boolean; input?: string } = {},
): GitResult {
  return gitRaw(["-C", repo, ...args], options);
}

export function gitBytes(
  repo: string,
  args: string[],
  options: { check?: boolean } = {},
): GitBytesResult {
  const check = options.check ?? true;
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "buffer",
    maxBuffer: 100 * 1024 * 1024,
  });
  const status = result.status ?? 1;
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
  const stderr = Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr ?? "");
  if (check && status !== 0) {
    throw new SidecarError(stderr.toString("utf8").trim() || stdout.toString("utf8").trim());
  }
  return { status, stdout, stderr };
}

export function gitRaw(args: string[], options: { check?: boolean; input?: string } = {}): GitResult {
  const check = options.check ?? true;
  const result = spawnSync("git", args, {
    encoding: "utf8",
    input: options.input,
    maxBuffer: 100 * 1024 * 1024,
  });
  const status = result.status ?? 1;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (check && status !== 0) {
    throw new SidecarError(stderr.trim() || stdout.trim());
  }
  return { status, stdout, stderr };
}

export function fetch(repo: string, quiet: boolean, check = true): void {
  const args = ["fetch", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*"];
  if (quiet) args.splice(1, 0, "--quiet");
  git(repo, args, { check });
}

export function hasAnyCommit(repo: string): boolean {
  return git(repo, ["rev-parse", "--verify", "HEAD"], { check: false }).status === 0;
}

export function branchExists(repo: string, branch: string): boolean {
  return git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { check: false }).status === 0;
}

export function remoteRefExists(repo: string, branch: string): boolean {
  return git(repo, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`], {
    check: false,
  }).status === 0;
}

export function isAncestor(repo: string, maybeAncestor: string, descendant: string): boolean {
  return git(repo, ["merge-base", "--is-ancestor", maybeAncestor, descendant], { check: false }).status === 0;
}

export function treeOf(repo: string, ref: string): string {
  return git(repo, ["rev-parse", `${ref}^{tree}`]).stdout.trim();
}

/** The standard SHA-1 empty tree object id. */
const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** The empty tree, written to the object store so plumbing can name it. */
export function emptyTree(repo: string): string {
  const metadata = resolveGitMetadata(repo);
  if (metadata && fs.existsSync(path.join(metadata.commonDir, "objects", EMPTY_TREE_SHA1.slice(0, 2), EMPTY_TREE_SHA1.slice(2)))) {
    return EMPTY_TREE_SHA1;
  }
  return git(repo, ["mktree"], { input: "" }).stdout.trim();
}

export function gitToplevel(cwd: string): string {
  const root = gitToplevelOptional(cwd);
  if (!root) throw new SidecarError("not inside a Git repository");
  return root;
}

export function gitToplevelOptional(cwd: string): string | undefined {
  const result = gitRaw(["-C", cwd, "rev-parse", "--show-toplevel"], { check: false });
  if (result.status !== 0) return undefined;
  return result.stdout.trim();
}

export function gitCommonDir(root: string): string {
  const commonDir = gitCommonDirOptional(root);
  if (!commonDir) throw new SidecarError("not inside a Git repository");
  return commonDir;
}

/**
 * The repo's private ignore file, `.git/info/exclude`: entries there never
 * reach the committed tree. Undefined where there is no git dir to hold one.
 */
export function gitExcludePath(root: string): string | undefined {
  const commonDir = gitCommonDirOptional(root);
  return commonDir ? path.join(commonDir, "info", "exclude") : undefined;
}

/** Whether git ignores `relativePath` under `root`, by any rule anywhere. */
export function isGitIgnored(root: string, relativePath: string): boolean {
  return git(root, ["check-ignore", "-q", "--", relativePath], { check: false }).status === 0;
}

/** Whether `relativePath` is in the index — committed or staged — under `root`. */
export function isGitTracked(root: string, relativePath: string): boolean {
  return git(root, ["ls-files", "--error-unmatch", "--", relativePath], { check: false }).status === 0;
}

/**
 * Resolves a repo root's `.git` dir and shared common dir from disk without
 * spawning git. Returns undefined whenever env overrides are active, `repo` is
 * a subdirectory rather than a checkout root, or the metadata looks corrupt —
 * letting callers fall back to git itself.
 */
function resolveGitMetadata(repo: string): { gitDir: string; commonDir: string; isLinkedWorktree: boolean } | undefined {
  if (process.env.GIT_DIR || process.env.GIT_COMMON_DIR || process.env.GIT_WORK_TREE) return undefined;
  const dotGit = path.join(repo, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch {
    return undefined;
  }

  let resolvedGitDir: string;
  let isLinkedWorktree = false;
  if (stat.isDirectory()) {
    resolvedGitDir = path.resolve(dotGit);
  } else if (stat.isFile()) {
    let text: string;
    try {
      text = fs.readFileSync(dotGit, "utf8");
    } catch {
      return undefined;
    }
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
    if (!match) return undefined;
    resolvedGitDir = path.resolve(repo, match[1]);
    isLinkedWorktree = true;
  } else {
    return undefined;
  }

  // Confirm HEAD is readable and well-formed; a corrupt or moved checkout must
  // fall through to git so repair/error paths see the real failure.
  if (!hasValidHeadFile(resolvedGitDir)) return undefined;

  let commonDir = resolvedGitDir;
  const commondirFile = path.join(resolvedGitDir, "commondir");
  try {
    const raw = fs.readFileSync(commondirFile, "utf8").trim();
    if (raw) commonDir = path.resolve(resolvedGitDir, raw);
  } catch {
    // Primary clone: no commondir pointer file.
  }
  if (!fs.existsSync(path.join(commonDir, "objects"))) return undefined;
  return { gitDir: resolvedGitDir, commonDir, isLinkedWorktree };
}

function hasValidHeadFile(dir: string): boolean {
  try {
    const head = fs.readFileSync(path.join(dir, "HEAD"), "utf8").trim();
    return /^ref:\s+\S+$/.test(head) || /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(head);
  } catch {
    return false;
  }
}

/**
 * The shared Git common directory for a sidecar checkout, canonicalized, or
 * undefined when the checkout is missing or unreadable. Used to group linked
 * worktrees that share one object store without spawning git.
 */
export function sidecarCommonGitDir(sidecarPath: string): string | undefined {
  const metadata = resolveGitMetadata(sidecarPath);
  return metadata ? realpathOr(metadata.commonDir) : undefined;
}

/** Whether `sidecarPath` is the primary clone owning its Git store (`.git` is a directory). */
export function isPrimaryGitCheckout(sidecarPath: string): boolean {
  const metadata = resolveGitMetadata(sidecarPath);
  return Boolean(metadata && !metadata.isLinkedWorktree);
}

/** The currently checked-out branch name, or "" when detached. */
export function currentBranch(repo: string): string {
  const metadata = resolveGitMetadata(repo);
  if (metadata) {
    try {
      const head = fs.readFileSync(path.join(metadata.gitDir, "HEAD"), "utf8").trim();
      if (head.startsWith("ref: refs/heads/")) {
        const branch = head.slice("ref: refs/heads/".length);
        if (branch && branch !== ".invalid") return branch;
      } else if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(head)) {
        return "";
      }
    } catch {
      // Fall through to git.
    }
  }
  return git(repo, ["branch", "--show-current"]).stdout.trim();
}

/** The shared git dir, or undefined where there is no git — a jj workspace. */
function gitCommonDirOptional(root: string): string | undefined {
  const metadata = resolveGitMetadata(root);
  if (metadata) return metadata.commonDir;
  const result = gitRaw(["-C", root, "rev-parse", "--git-common-dir"], { check: false });
  if (result.status !== 0) return undefined;
  // Reported relative to the cwd git ran in, which is `root`.
  return path.resolve(root, result.stdout.trim());
}

export function gitDir(repo: string): string {
  const metadata = resolveGitMetadata(repo);
  if (metadata) return metadata.gitDir;
  const result = git(repo, ["rev-parse", "--git-dir"]).stdout.trim();
  return path.isAbsolute(result) ? result : path.resolve(repo, result);
}

export function hasGitMetadata(repo: string): boolean {
  return fs.existsSync(path.join(repo, ".git"));
}

/**
 * Flags that make `git status --porcelain` match `git add -A` regardless of
 * user/repo `status.showUntrackedFiles` or `diff.ignoreSubmodules` settings.
 * `dirty` matches `git add -A` (reports new submodule commits, ignores dirty
 * submodule working trees that `git add -A` cannot stage).
 */
export const DIRTY_STATUS_ARGS = ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=dirty"] as const;

export function isDirty(repo: string): boolean {
  // --no-optional-locks keeps read-only status checks from refreshing the index
  // via index.lock, which otherwise emits filesystem events on every poll.
  return Boolean(git(repo, ["--no-optional-locks", ...DIRTY_STATUS_ARGS]).stdout.trim());
}

export function ensureClean(repo: string): void {
  if (isDirty(repo)) throw new SidecarError("sidecar checkout has uncommitted changes", { reason: "dirty-checkout" });
}

/** The identity sidecar commits as when nothing else is configured. */
export function sidecarIdentity(): { name: string; email: string } {
  return { name: currentUser(), email: `${slug(currentUser())}@${slug(currentHost())}.local` };
}

export function ensureCommitIdentity(repo: string): void {
  const { name, email } = sidecarIdentity();
  const configured = git(repo, ["config", "--get-regexp", "^user\\.(name|email)$"], { check: false });
  const lines = configured.status === 0 ? configured.stdout.split(/\r?\n/) : [];
  const hasName = lines.some((line) => line === "user.name" || line.startsWith("user.name "));
  const hasEmail = lines.some((line) => line === "user.email" || line.startsWith("user.email "));
  if (!hasName) {
    git(repo, ["config", "user.name", name]);
  }
  if (!hasEmail) {
    git(repo, ["config", "user.email", email]);
  }
}

// ---------------------------------------------------------------------------
// Repo families
//
// Several working copies of one repo — git worktrees, jj workspaces — used to
// get a full clone of the sidecar each, so two of them on one machine traded
// notes by pushing to the remote and fetching back. They share a VCS store
// already; the sidecar checkout can share one too, as a linked worktree of the
// clone held by whichever working copy owns that store.
//
// That owner is elected rather than recorded because it needs no repair: git
// and jj both die in every other working copy the moment it is deleted or
// moved, so hanging the shared checkout off it adds no failure mode they do
// not already have. Everything here degrades to undefined instead of throwing —
// an unresolvable family just means the checkout gets its own clone, which is
// what it would have had anyway.
// ---------------------------------------------------------------------------

/**
 * The root of the working copy owning this repo family's VCS store, or
 * undefined when `root` is that owner, stands alone, or cannot be resolved.
 */
export function familyPrimaryRoot(root: string): string | undefined {
  const primary = jjDefaultWorkspace(root) ?? gitMainWorktree(root);
  if (!primary) return undefined;
  return realpathOr(primary) === realpathOr(root) ? undefined : primary;
}

/**
 * jj publishes no command for this: `jj workspace list` omits paths and
 * `jj workspace root` answers for the current workspace. The layout is the only
 * route — a secondary workspace's `.jj/repo` is a file holding the path of the
 * default workspace's `.jj/repo` directory, which the default workspace has in
 * its place. Reading it is a reach into another tool's internals, so treat
 * every surprise as "no family".
 */
function jjDefaultWorkspace(root: string): string | undefined {
  const pointer = path.join(root, ".jj", "repo");
  try {
    if (!fs.statSync(pointer).isFile()) return undefined;
    const repo = path.resolve(path.dirname(pointer), fs.readFileSync(pointer, "utf8").trim());
    const workspace = path.dirname(path.dirname(repo));
    return fs.existsSync(path.join(workspace, ".jj")) ? workspace : undefined;
  } catch {
    return undefined;
  }
}

function isBareGitDir(commonDir: string): boolean {
  try {
    const config = fs.readFileSync(path.join(commonDir, "config"), "utf8");
    return /^\s*bare\s*=\s*true\b/mi.test(config);
  } catch {
    return true;
  }
}

/** `git worktree list` names the main worktree first; resolve from `.git` metadata when possible. */
function gitMainWorktree(root: string): string | undefined {
  const metadata = resolveGitMetadata(root);
  if (metadata) {
    if (!metadata.isLinkedWorktree) return root;
    // Only treat the parent of a `.git` commonDir as the main worktree when it
    // is not a bare repository (e.g. bare-in-`.git` worktree layouts or
    // `--separate-git-dir` stores fall through to git).
    if (path.basename(metadata.commonDir) === ".git" && !isBareGitDir(metadata.commonDir)) {
      const mainRoot = path.dirname(metadata.commonDir);
      if (fs.existsSync(path.join(metadata.commonDir, "index"))) return mainRoot;
    }
  }
  const result = git(root, ["worktree", "list", "--porcelain"], { check: false });
  if (result.status !== 0) return undefined;
  const firstStanza = result.stdout.trim().split(/\r?\n\r?\n/, 1)[0] ?? "";
  const lines = firstStanza.split(/\r?\n/);
  if (lines.some((line) => line.trim() === "bare")) return undefined;
  const entry = lines.find((line) => line.startsWith("worktree "));
  return entry?.slice("worktree ".length).trim() || undefined;
}
