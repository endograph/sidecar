# sidecarsync (packages/sidecar)

Git-backed sidecar: every machine snapshots to its own inbox branch on a shared
remote, and a merge sweep folds inboxes into main. `src/cli.ts` is a barrel —
`bin.ts`, `daemon.ts`, and the tests import everything from it, so a symbol's
home module never matters to consumers and new module exports are forwarded
automatically by `export *`.

## Module map (import downward only; no cycles)

- `util.ts` — SidecarError, option parsing, OS/user identity, path/string helpers. Imports nothing internal.
- `git.ts` — every spawn of the git binary; ref/worktree predicates; repo-family election (which working copy owns a shared VCS store).
- `install.ts` — package identity/version, global-vs-project-local detection, finding the global executable.
- `config.ts` — the committed `.sidecar` TOML: read/write/validate, project discovery, standalone detection, inbox branch naming.
- `rules.ts` — per-peer `.sidecar-rules` TOML: strict validation, checkout-relative glob matching, ordered policy overrides, fingerprints.
- `state.ts` — machine-local state dir: settings.json, instances.json registry, event log, per-family sync lock.
- `service.ts` — OS service wrapper for the daemon (launchd/systemd/Startup), pid liveness. The loop itself is `daemon.ts`.
- `ui.ts` — label/value output rows, human timestamps, blocking TTY prompts.
- `review.ts` — the review gate's records and packets (machine-local, in the state dir), the detached reviewer runner, and review state. The publishing it gates lives in `sync.ts`.
- `sync.ts` — the engine: snapshot, inbox merge + conflict forking, clone/settle, redaction filter wiring, health heartbeat.
- `cmd-init.ts` / `cmd-status.ts` / `cmd-daemon.ts` / `cmd-sync.ts` — command handlers, thin over the modules above.
- `cmd-review.ts` — `sidecar review`: list, show, decide, retry, set the machine's reviewer, and the `review run` runner entry.
- `cmd-refresh.ts` — the exception to "thin": `sidecar refresh` owns its own engine code, because it is the only path that deletes a checkout and the guards keeping that safe belong next to it rather than beside the clone/settle functions they resemble.
- `commands.ts` — the COMMANDS table + dispatch. **Adding a command = one table entry here plus a handler in a cmd-\*.ts**; usage text and typo suggestions derive from the table.
- `bin.ts` — entry point; resolves which install runs the command (newest wins between global and project-local) before `main()` does any work.

## Invariants that are easy to break

- **State split.** Anything shared between machines travels through the git
  remote (branches: main, `sidecar-inbox/<user>/<random>`, `sidecar/health/*`).
  Anything machine-local lives in the state dir. Never mix the two.
- **Old-CLI compatibility.** The daemon drives pinned project-local CLIs that
  may be older than it. New sync behaviors are requested via env vars
  (`SIDECAR_SYNC_SOFT`, `SIDECAR_SYNC_LOCAL`), never new flags — an old CLI
  must ignore the request, not reject an unknown option. Answers travel back
  as exit statuses an older daemon reads as a plain failure: 75 is
  `dirty-checkout`, a sync to retry rather than back off from.
- **Uncaptured edits.** After its snapshot a sync runs to the end whatever the
  user types: merges happen in scratch worktrees, and the one in-place write
  (the checkout's fast-forward to main) is deferred while the checkout is
  dirty. A step that must rewrite the checkout in place checks `ensureClean`,
  which throws the `dirty-checkout` reason.
- **A fork never removes the original.** `forkConflicts` leaves the published
  side's version at the path and copies the other: `ours` when an inbox merges
  into main, `keep: "theirs"` when a branch private to this machine takes in
  the remote's. Git stores a file/directory or file/symlink conflict under
  made-up `<path>~<branch>` names; go through `conflictsByPath`, never raw
  index paths, so rules and copies use the committed name.
- **Redaction fails closed.** The clean filter is wired with `required=true`,
  so a stale filter command breaks every `git add` in the checkout. That is why
  `ensureRedactionFilter` re-checks on every path and deinit must always unwire
  it. The working tree keeps unredacted originals; only committed blobs are
  redacted — never switch a standalone repo's branch under redaction (it would
  overwrite local files with redacted content).
- **Policy authority.** Rules sit beside the host peer config, outside a nested
  sidecar's synced checkout. Standalone shares policy with its writers. Never
  discover a nested peer's rules from synced content. Git filter commands are
  shared by worktrees, but their policy bindings live beside each checkout's
  index; never embed one checkout's mode or host rules path in the shared command.
  Reprocess tracked files when effective policy changes, and only mark that
  policy applied after a successful snapshot. Missing bindings fail closed.
- **Standalone vs nested.** `path = "."` means the user's repo IS the sidecar.
  Standalone changes nearly every code path: no gitignore wiring, origin is the
  remote, and sidecar must never rewrite the user's working tree.
- **Sync lock.** Per repo family and peer, in the state dir.
  `withSyncLock(root, peer, "throw", ...)` for user-demanded commands,
  `"skip"` for daemon soft requests that will fire again anyway. Never stamp
  lastSyncAt without holding it.
- **Peers never interact.** `.sidecar` and each `.sidecar.<name>` are
  separate sidecars: the registry, the lock, the daemon's bookkeeping, and
  family linking are all keyed by config path (`instance.configPath`), never
  by root alone. `config.peer` is derived from the file name in `readConfig`
  and is how a `(root, config)` pair knows which file it came from. A command
  fans out over `loadPeers(selectedPeer(parsed))`; the daemon names the peer
  through `SIDECAR_PEER`, an env var like every other request it makes.
- **Review gating.** A peer with `review = "required"` never pushes local
  history: only one commit per approved review, whose tree is the reviewed
  tree, and canonical merges built from public refs alone
  (`mergePublishedInboxes`). Never route a gated peer through
  `syncBranchBeforePush`/`pushBranch` or push local main. Reviews are per repo
  family and cover local main, which a gated peer never resets (each publish
  is joined to it by a link merge — dropping links brings back spurious
  forks; a remote main that was started over is joined by a link commit too).
  Every sharer of a store must be gated: `bindReviewPolicy` marks the store
  before anything is snapshotted or merged and refuses an ungated peer, and
  families never link across review modes. Every review has a public base,
  and every parent of a publish commit must be public when it is pushed,
  resumed publishes included; a prepared commit stays reachable under
  `refs/sidecar-publishing/<id>`. The reviewer command is machine-local
  (`settings.json`), never read from committed config. Review reasons stay
  out of logs and heartbeats, and so do a gated peer's git failure messages
  (they quote unreviewed paths): once a process has touched a gated (or
  unreadable) config or a review packet (`privateFailures`), cli.ts logs its
  failures without a message, the heartbeat carries the stage only, and the
  daemon logs a gated peer's exit status, never its output. The terminal
  still shows the details. Verdicts change only under the peer's sync lock. A review launches
  its reviewer once; retry opens a new review, so a stale reviewer can only
  decide a closed one. Anything a publish commit carries beyond the reviewed
  tree is sidecar-generated, never copied from local commit messages.
  Automatic syncs (the daemon's, an approval's) hold a new review to the
  review floor; every hold writes a review-due record (state dir) the daemon
  wakes on, and every other gate outcome clears it.
- **Public git.** Every git operation that builds or sends what a gated peer
  publishes — and every health heartbeat, including reading the previous one —
  runs under `withPublicGit`, which replaces all injected config and fixes
  identity, encoding, hooks, rerere, signing, push options, replacement
  objects, and attributes (`GIT_ATTR_SOURCE` = empty tree). Reviewers launch
  outside it. "Already public" means `refs/sidecar-public/*`, written only by
  `fetchPublic` inside the wrapper, never `origin/*`; a push does not move
  them, so refetch after any push a later step measures from. Every push passes
  `--no-follow-tags`. Gated bootstrap uses plumbing (empty tree), never the
  index. Packet enumeration uses `diff-tree` with explicit options, never
  porcelain `git diff`, whose config can hide paths.
- **Strict config.** `readConfig` refuses unknown keys and other versions, so
  a policy key an older CLI doesn't know fails closed. A new `.sidecar` key
  goes in `CONFIG_KEYS`.

## Build & test

- `bun run build` bundles `src/bin.ts` into the single committed `dist/cli.js`;
  `import.meta.url` tricks (`sidecarCliPath`, `packageVersion`) resolve against
  that bundle at runtime, so keep the one-file output.
- `bun run check` typechecks. `bun run test` is the fast suite and does not
  build or spawn the real CLI. `bun run test:integration` rebuilds `dist` and
  runs the full suite, including real Git repositories, CLI processes, and
  daemon behavior.
