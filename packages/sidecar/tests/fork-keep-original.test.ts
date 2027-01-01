// Forking a conflict must leave a readable file at the original path. These
// use real throwaway Git repositories: how Git records a conflict (stages,
// files it moves aside) is the behavior under test, and a mocked index would
// only restate our assumptions about it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  type SidecarConfig,
  ensureInboxBranch,
  ensureMainBranch,
  expandInbox,
  fetch,
  git,
  gitRaw,
  mergeInboxBranch,
  readConflictCopies,
  syncBranchBeforePush,
  syncProject,
} from "../src/cli.js";

vi.setConfig({ testTimeout: 60_000 });

const roots: string[] = [];

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  await yieldToEventLoop();
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-fork-")));
  roots.push(dir);
  return dir;
}
function write(root: string, name: string, content: string | Buffer, mode = 0o644): void {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
}
function link(root: string, name: string, target: string): void {
  fs.symlinkSync(target, path.join(root, name));
}
function remove(root: string, name: string): void {
  fs.rmSync(path.join(root, name), { recursive: true });
}
function read(root: string, name: string): string {
  return fs.readFileSync(path.join(root, name), "utf8");
}
function files(root: string): string[] {
  return git(root, ["ls-files", "-z"]).stdout.split("\0").filter((name) => name && !name.startsWith(".sidecar-conflicts/")).sort();
}
function copies(root: string): string[] {
  return files(root).filter((name) => name.includes(".conflict."));
}
function commit(root: string, message: string): void {
  git(root, ["add", "-A"]);
  git(root, ["commit", "--allow-empty", "-m", message]);
}
type Manifest = { paths: Array<{ path: string; kept: string; versions: Array<{ stage: number; label: string; mode: string; path: string }> }> };
function manifests(root: string): Manifest[] {
  const dir = path.join(root, ".sidecar-conflicts");
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort().map((name) => JSON.parse(read(dir, name))) : [];
}

const baseConfig: SidecarConfig = {
  peer: "default", version: 1, remote: "unused", path: ".", branch: "main",
  inbox: "sidecar-inbox/{user}/{random}", resolve: "fork", redaction: "none",
};

describe("one merge of an inbox into main", () => {
  const inbox = "sidecar-inbox/test/one";

  /** Merges an inbox made by `incoming` into a main made by `main`, both from `base`. */
  function merge(sides: Record<"base" | "main" | "incoming", (root: string) => void>, config = baseConfig): string {
    const root = tempDir();
    gitRaw(["init", "--quiet", "-b", "main", root]);
    sides.base(root);
    commit(root, "base");
    git(root, ["switch", "-c", inbox]);
    sides.incoming(root);
    commit(root, "incoming");
    git(root, ["switch", "main"]);
    sides.main(root);
    commit(root, "main");
    const tip = git(root, ["rev-parse", "HEAD"]).stdout.trim();
    mergeInboxBranch(root, config, inbox, { forkFiles: true });
    // One merge commit, with nothing left over in the index or the tree.
    expect(git(root, ["rev-parse", "HEAD^1"]).stdout.trim()).toBe(tip);
    expect(git(root, ["status", "--porcelain"]).stdout).toBe("");
    // Git's own name for a file it moved aside never gets committed.
    expect(files(root).filter((name) => /~(HEAD|sidecar-inbox)/.test(name) && name !== "note~HEAD")).toEqual([]);
    return root;
  }

  test("edit against edit: main's version stays whole, the incoming one is a copy, and the manifest says so", () => {
    const root = merge({
      base: (at) => write(at, "plan.md", "base\n"),
      main: (at) => write(at, "plan.md", "main\n"),
      incoming: (at) => write(at, "plan.md", "incoming\n"),
    });
    expect(read(root, "plan.md")).toBe("main\n");
    const [copy] = copies(root);
    expect(copies(root)).toEqual([copy]);
    expect(copy).toMatch(/^plan\.conflict\.sidecar-inbox-test-one\.[0-9a-f]{7}\.md$/);
    expect(read(root, copy)).toBe("incoming\n");
    const [{ paths }] = manifests(root);
    expect(paths).toEqual([expect.objectContaining({ path: "plan.md", kept: "main" })]);
    expect(paths[0].versions.map(({ stage, label, path: where }) => [stage, label, where])).toEqual([
      [2, "main", "plan.md"], [3, inbox, copy],
    ]);
    expect(readConflictCopies(root)).toEqual([{ path: "plan.md", copies: [copy] }]);
  });

  test.each(["main", "incoming"] as const)("edit against delete: an edit on %s survives in place, with nothing to copy", (editor) => {
    const edit = (at: string): void => write(at, "plan.md", "edited\n");
    const drop = (at: string): void => remove(at, "plan.md");
    const root = merge({
      base: (at) => { write(at, "plan.md", "base\n"); write(at, "other.md", "other\n"); },
      main: editor === "main" ? edit : drop,
      incoming: editor === "main" ? drop : edit,
    });
    expect(read(root, "plan.md")).toBe("edited\n");
    expect(copies(root)).toEqual([]);
    const [{ paths: [entry] }] = manifests(root);
    expect(entry.kept).toBe(editor === "main" ? "main" : inbox);
    expect(entry.versions.map((version) => version.path)).toEqual(["plan.md"]);
    expect(readConflictCopies(root)).toEqual([]);
  });

  test("a rename on one side and an edit on the other keeps both names", () => {
    const root = merge({
      base: (at) => write(at, "old.md", "one\ntwo\nthree\n"),
      main: (at) => fs.renameSync(path.join(at, "old.md"), path.join(at, "new.md")),
      incoming: (at) => write(at, "old.md", "one\ntwo\nthree, edited\n"),
    });
    expect(read(root, "old.md")).toBe("one\ntwo\nthree, edited\n");
    expect(read(root, "new.md")).toBe("one\ntwo\nthree\n");
  });

  test("adds with no common version, binary content, symlinks, and modes survive byte for byte", () => {
    const binary = (fill: number): Buffer => Buffer.from([0, 255, fill, 13, 10, 0, fill]);
    const side = (name: string, fill: number, mode: number) => (at: string): void => {
      write(at, "added.md", `${name}\n`);
      write(at, "image.bin", binary(fill));
      write(at, "run.sh", `${name}\n`, mode);
      write(at, "same.sh", "same\n", mode);
      link(at, "link", `${name}-target`);
    };
    const root = merge({
      base: (at) => write(at, "run.sh", "base\n"),
      main: (at) => {
        side("main", 1, 0o755)(at);
        link(at, "link-or-file", "main-target");
        write(at, "file-or-link", "main\n");
      },
      incoming: (at) => {
        side("incoming", 2, 0o644)(at);
        write(at, "link-or-file", "incoming\n");
        link(at, "file-or-link", "incoming-target");
      },
    });
    const at = (name: string): string => path.join(root, name);
    const copyOf = (name: string): string => at(copies(root).find((copy) => copy.startsWith(`${name}.conflict.`))!);
    const executable = (file: string): boolean => Boolean(fs.statSync(file).mode & 0o100);
    expect(read(root, "added.md")).toBe("main\n");
    expect(fs.readFileSync(copyOf("added"), "utf8")).toBe("incoming\n");
    expect(fs.readFileSync(at("image.bin"))).toEqual(binary(1));
    expect(fs.readFileSync(copyOf("image"))).toEqual(binary(2));
    expect(read(root, "run.sh")).toBe("main\n");
    expect([at("run.sh"), at("same.sh"), copyOf("same")].map(executable)).toEqual([true, true, false]);
    expect(fs.readlinkSync(at("link"))).toBe("main-target");
    expect(fs.readlinkSync(copyOf("link"))).toBe("incoming-target");
    expect(fs.readlinkSync(at("link-or-file"))).toBe("main-target");
    expect(fs.readFileSync(copyOf("link-or-file"), "utf8")).toBe("incoming\n");
    expect(read(root, "file-or-link")).toBe("main\n");
    expect(fs.readlinkSync(copyOf("file-or-link"))).toBe("incoming-target");
  });

  test("a file on main stays when the incoming side made its path a directory", () => {
    const root = merge({
      base: (at) => write(at, "topic", "base\n"),
      main: (at) => write(at, "topic", "edited\n"),
      incoming: (at) => {
        remove(at, "topic");
        write(at, "topic/one.md", "one\n");
        write(at, "topic/deep/two.md", "two\n");
      },
    });
    expect(read(root, "topic")).toBe("edited\n");
    const copied = copies(root);
    expect(copied.map((name) => name.replace(/^topic\.conflict\.[^/]+\//, ""))).toEqual(["deep/two.md", "one.md"]);
    expect(copied.map((name) => read(root, name))).toEqual(["two\n", "one\n"]);
    expect(readConflictCopies(root)).toEqual([{ path: "topic", copies: copied }]);
  });

  test("a directory on main stays whole when the incoming side made its path a file", () => {
    const root = merge({
      base: (at) => { write(at, "topic/one.md", "one\n"); write(at, "topic/two.md", "two\n"); },
      main: (at) => write(at, "topic/one.md", "edited\n"),
      incoming: (at) => { remove(at, "topic"); write(at, "topic", "now a file\n"); },
    });
    expect(read(root, "topic/one.md")).toBe("edited\n");
    expect(read(root, "topic/two.md")).toBe("two\n");
    expect(copies(root).map((name) => read(root, name))).toEqual(["now a file\n"]);
    expect(readConflictCopies(root)).toEqual([{ path: "topic", copies: copies(root) }]);
  });

  test("a directory main replaced with a file is copied whole, with the incoming edits in it", () => {
    const root = merge({
      base: (at) => { write(at, "topic/one.md", "one\n"); write(at, "topic/two.md", "two\n"); },
      main: (at) => { remove(at, "topic"); write(at, "topic", "now a file\n"); },
      incoming: (at) => write(at, "topic/one.md", "edited\n"),
    });
    expect(read(root, "topic")).toBe("now a file\n");
    expect(copies(root).map((name) => read(root, name))).toEqual(["edited\n", "two\n"]);
  });

  test("a file really named like one Git moved aside keeps that name", () => {
    const root = merge({
      base: (at) => write(at, "note~HEAD", "base\n"),
      main: (at) => write(at, "note~HEAD", "main\n"),
      incoming: (at) => { remove(at, "note~HEAD"); write(at, "note", "unrelated\n"); },
    });
    expect(read(root, "note~HEAD")).toBe("main\n");
    expect(read(root, "note")).toBe("unrelated\n");
  });

  test("names Git treats as patterns, and tracked files matching .gitignore, are copied literally", () => {
    const names = ["notes/*.md", "notes/[a].md", "ignored.log"];
    const side = (content: string) => (at: string): void => {
      for (const name of names) write(at, name, content);
      git(at, ["add", "-f", "ignored.log"]);
    };
    const root = merge({
      base: (at) => { write(at, ".gitignore", "*.log\n"); write(at, "notes/keep.md", "keep\n"); side("base\n")(at); },
      main: side("main\n"),
      incoming: side("incoming\n"),
    });
    for (const name of names) expect(read(root, name)).toBe("main\n");
    expect(read(root, "notes/keep.md")).toBe("keep\n");
    expect(copies(root).map((name) => read(root, name))).toEqual(["incoming\n", "incoming\n", "incoming\n"]);
  });

  test("lww paths in the same merge keep their newest version and get no copy", () => {
    const side = (content: string) => (at: string): void => {
      write(at, "state.json", content);
      write(at, "plan.md", content);
    };
    const root = merge({
      base: side("base\n"), main: side("main\n"), incoming: side("incoming\n"),
    }, { ...baseConfig, rules: [{ glob: "*.json", resolve: "lww" }] });
    expect(read(root, "plan.md")).toBe("main\n");
    expect(["main\n", "incoming\n"]).toContain(read(root, "state.json"));
    expect(copies(root).filter((name) => name.startsWith("state"))).toEqual([]);
    expect(copies(root)).toHaveLength(1);
  });
});

describe("machines syncing through a remote", () => {
  type Machine = { root: string; config: SidecarConfig };
  let remote: string;

  /** Two standalone clones on their inbox branches, current with a main holding `plan.md`. */
  function pair(): [Machine, Machine] {
    remote = tempDir();
    gitRaw(["init", "--quiet", "--bare", "-b", "main", remote]);
    const seed = tempDir();
    gitRaw(["clone", "--quiet", remote, seed]);
    write(seed, "plan.md", "base\n");
    commit(seed, "seed");
    git(seed, ["push", "origin", "HEAD:main"]);
    return [0, 1].map(() => {
      const root = tempDir();
      gitRaw(["clone", "--quiet", remote, root]);
      const config = { ...baseConfig, remote };
      ensureInboxBranch(root, config, expandInbox(config, root));
      git(root, ["push", "origin", "HEAD"]);
      return { root, config };
    }) as [Machine, Machine];
  }
  function sync({ root, config }: Machine): void {
    syncProject(root, config, { snapshot: true, remote: true });
  }
  /** Leaves this machine's edit on its pushed inbox, unmerged. */
  function pushInbox({ root }: Machine): void {
    commit(root, "snapshot");
    git(root, ["push", "origin", "HEAD"]);
  }
  /** Every machine must reach one tree, and then stop producing commits. */
  function expectSettled(...machines: Machine[]): void {
    const tip = (): string => gitRaw(["--git-dir", remote, "rev-parse", "main"]).stdout.trim();
    for (const each of machines) sync(each);
    const settled = tip();
    for (const each of machines) sync(each);
    expect(tip()).toBe(settled);
    for (const { root } of machines) {
      expect(git(root, ["rev-parse", "HEAD"]).stdout.trim()).toBe(settled);
      expect(git(root, ["status", "--porcelain"]).stdout).toBe("");
    }
  }

  test("a second conflict arriving after the first fork loses neither the path nor a version, and folding the copies in resolves it", () => {
    const [first, second] = pair();
    write(first.root, "plan.md", "first\n");
    sync(first);
    write(second.root, "plan.md", "second\n");
    pushInbox(second);
    sync(first);
    expect(read(first.root, "plan.md")).toBe("first\n");
    expect(copies(first.root).map((name) => read(first.root, name))).toEqual(["second\n"]);

    // The second machine has not seen that merge, and edits the path again.
    write(second.root, "plan.md", "second, edited\n");
    sync(second);
    expectSettled(first, second);
    for (const { root } of [first, second]) {
      expect(read(root, "plan.md")).toBe("first\n");
      const copied = copies(root);
      expect(copied.map((name) => read(root, name)).sort()).toEqual(["second\n", "second, edited\n"]);
      expect(readConflictCopies(root)).toEqual([{ path: "plan.md", copies: copied }]);
    }

    write(second.root, "plan.md", "first and second\n");
    for (const copy of copies(second.root)) remove(second.root, copy);
    expectSettled(second, first);
    for (const { root } of [first, second]) {
      expect(read(root, "plan.md")).toBe("first and second\n");
      expect(copies(root)).toEqual([]);
      expect(readConflictCopies(root)).toEqual([]);
    }
  });

  test("a path removed by a machine still on 2.1.3 comes back with the next edit, and its copies are still listed", () => {
    const [current, old] = pair();
    write(current.root, "plan.md", "current\n");
    sync(current);
    write(old.root, "plan.md", "old\n");
    pushInbox(old);

    // What 2.1.3 commits: both versions as copies, the original gone.
    const inbox = git(old.root, ["branch", "--show-current"]).stdout.trim();
    fetch(old.root, true);
    git(old.root, ["switch", "main"]);
    git(old.root, ["merge", "--ff-only", "origin/main"]);
    git(old.root, ["merge", "--no-ff", "--no-commit", inbox], { check: false });
    remove(old.root, "plan.md");
    const versions = ["current", "old"].map((name) => {
      write(old.root, `plan.conflict.${name}.md`, `${name}\n`);
      return { path: `plan.conflict.${name}.md` };
    });
    write(old.root, ".sidecar-conflicts/20260101T000000Z-inbox-fork-files.json", JSON.stringify({ paths: [{ path: "plan.md", versions }] }));
    commit(old.root, "fork as 2.1.3 did");
    git(old.root, ["push", "origin", "main"]);
    git(old.root, ["switch", inbox]);

    write(current.root, "plan.md", "current, edited\n");
    sync(current);
    expectSettled(old, current);
    for (const { root } of [current, old]) {
      expect(read(root, "plan.md")).toBe("current, edited\n");
      expect(readConflictCopies(root)).toEqual([{ path: "plan.md", copies: ["plan.conflict.current.md", "plan.conflict.old.md"] }]);
    }
  });

  test("a review-gated local main keeps the remote's version in place and copies its own", () => {
    const [first, second] = pair();
    write(first.root, "plan.md", "published\n");
    commit(first.root, "published");
    git(first.root, ["push", "origin", "HEAD:main"]);
    git(second.root, ["switch", "main"]);
    write(second.root, "plan.md", "unpublished\n");
    commit(second.root, "local");
    fetch(second.root, true);

    ensureMainBranch(second.root, { ...second.config, review: "required" });

    expect(read(second.root, "plan.md")).toBe("published\n");
    const [copy] = copies(second.root);
    expect(copy).toMatch(/^plan\.conflict\.local\.[0-9a-f]{7}\.md$/);
    expect(read(second.root, copy)).toBe("unpublished\n");
    expect(manifests(second.root)[0].paths[0].kept).toBe("main");
  });

  test("a diverged inbox keeps the version already pushed", () => {
    const [{ root, config }] = pair();
    const inbox = git(root, ["branch", "--show-current"]).stdout.trim();
    write(root, "plan.md", "pushed\n");
    pushInbox({ root, config });
    git(root, ["reset", "--hard", "HEAD^"]);
    write(root, "plan.md", "local\n");
    commit(root, "local");

    syncBranchBeforePush(root, inbox, config);

    expect(read(root, "plan.md")).toBe("pushed\n");
    expect(copies(root).map((name) => read(root, name))).toEqual(["local\n"]);
  });
});

test("the copies listed for status ignore manifests that are malformed or point outside the checkout", () => {
  const root = tempDir();
  write(root, "copy.md", "");
  const manifest = (name: string, value: unknown): void => write(root, `.sidecar-conflicts/${name}-fork-files.json`, JSON.stringify(value));
  write(root, ".sidecar-conflicts/broken-fork-files.json", "{");
  manifest("null", null);
  manifest("shape", { paths: [null, { path: 1 }, { path: "a.md", versions: [null, { path: 7 }] }] });
  manifest("outside", { paths: [{ path: "a.md", versions: [{ path: "/etc/hosts" }, { path: "../x" }, { path: "nul\0" }, { path: "gone.md" }] }] });
  expect(readConflictCopies(root)).toEqual([]);
  manifest("good", { paths: [{ path: "a.md", versions: [{ path: "a.md" }, { path: "copy.md" }] }] });
  expect(readConflictCopies(root)).toEqual([{ path: "a.md", copies: ["copy.md"] }]);
});
