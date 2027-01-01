# How syncing works

The global install owns automation. It registers a per-user daemon
(launchd on macOS, a systemd user unit on Linux, a Startup-folder entry on
Windows) that:

- watches up to 100 of the most recently synced registered sidecars with
  chokidar. A change syncs within seconds — but most of those syncs stay
  local: they settle this machine's working copies (below) and only make the
  remote round trip once the 60-second debounce since the last one has
  passed, so a burst of edits reaches sibling checkouts almost immediately
  while the remote sees one sync a minute. A save that lands while a sync is
  already running is not lost either: when the sync finishes — or fails —
  the daemon checks the checkout and syncs again if that save left
  uncommitted work. The sync itself doesn't stop for it: what it snapshotted
  it merges and pushes, and the newer save waits for the next sync rather
  than failing this one. Only the checkout's own fast-forward to `main`
  waits, so it never writes over an edit nobody has captured
- syncs every registered repo on a 10-minute interval as a backstop — this is
  also the fallback on platforms where file watching is unreliable
- runs each repo's project-local sidecar for the sync when it is newer than
  the daemon, and its own copy otherwise
- checks npm daily and updates itself (`sidecar daemon autoupdate off` to opt
  out, `sidecar update` to trigger it manually)
- self-heals: it re-clones missing checkouts, restores its service definition,
  prunes registrations whose `.sidecar` config is gone, backs off repos that
  keep failing, and steps aside for a newer global install — whether updated
  in place or reinstalled somewhere else on PATH. A sync stopped only by the
  checkout changing under it (exit status 75) is not a failure for backoff:
  it is retried at the settle cadence. Every failure the log records carries
  a `reason` and, from the sync itself, the `stage` it stopped at — both safe
  to log for a review-gated peer, whose messages are not

### Cadence

The daemon's `--debounce` (60 s) and `--interval` (10 min) are defaults. A
repo that wants a different rhythm says so in its committed `.sidecar`, so
every machine syncing it agrees:

```toml
debounce = "10m"   # least time between remote round trips once edits land
interval = "1h"    # most time between round trips while the repo is quiet
```

Seconds, or a number with an `s`, `m`, or `h` suffix; `sidecar init
--debounce 10m --interval 1h` writes them. Local settling between sibling
checkouts is unaffected: it stays at the seconds-scale window. The daemon's
own cycle is the floor on `interval`, since a repo is only looked at when the
daemon polls, and the round trip lands at the first poll inside the last
cycle of the interval, so an hour means an hour at most — never an hour plus
a cycle. A directory written continuously by another program — a build
cache, an agent's state — is the usual reason: one round trip an hour says
everything a commit every minute would, at a hundredth of the history.

## Inbox branches and conflict-free merging

(A peer with [review](review.md) required differs in one way: it never
pushes its inbox history, only one commit per approved review, and the
canonical merge combines only what the remote already has. See
[What gets published](review.md#what-gets-published).)

Each sync snapshots local changes onto a per-machine inbox branch and pushes
it, then merges all inbox branches into the canonical branch and pushes that.
Because every machine writes only to its own inbox, a sync never stops you to
resolve a conflict: when two machines edited the same file, `sync` leaves one
version in place and saves the other as a copy instead of blocking. (A manual `sidecar
merge` stops on conflict unless you pass `--fork-files`.)

The checkout stays on its inbox branch the whole time: merging happens in a
throwaway linked worktree, so switching to the canonical branch never rewrites
the files you are working in. A checkout found parked somewhere else is moved
back to its inbox branch before the merge, and `sidecar status` flags it.

### Conflicts

`resolve` in `.sidecar` (or `sidecar init --resolve <mode>`) says what a
merge does with a file both machines edited:

| mode | effect |
|---|---|
| `fork` | the default: Git combines clean edits normally. On a conflict, the version already on `main` stays at the original path, whole and without conflict markers, and the incoming one is saved beside it, such as `notes/plan.conflict.sidecar-inbox-ana-79ffcdaf92aa.abc1234.md`. A manifest under `.sidecar-conflicts/` says which was kept. Someone folds the copies back by hand. |
| `lww` | whole-file last writer wins: keep one complete version, even when Git could combine edits cleanly. A winning deletion removes the path. A manifest under `.sidecar-conflicts/` identifies discarded versions; their blobs remain reachable through the merge's parents. |

For example, two machines editing different lines of `state.json` produce
a combined file under `fork` if Git can merge them cleanly. Under `lww`, one
machine's complete `state.json` wins; the other edit is not folded into it.
Rules can select the mode per path, so one sync can use both behaviors.

#### What a fork leaves behind

The original path always still exists afterwards, so scripts and links that
read it keep working. Which version is there depends on what was published
first, never on a clock; use `lww` if the newest should win.

- **Both edited, or both added.** Main's version stays; the incoming one
  becomes a copy. Binary files, symlinks, and executable bits are kept as
  they were.
- **One edited, one deleted.** The edit stays, or comes back, in either
  direction. There is no second version, so no copy; the manifest lists the
  one version and whose it was. Delete the file again if you still want it gone.
- **One renamed, one edited.** A rename is a deletion plus an addition, so both
  names exist: the old one with the edit, the new one as it was renamed.
- **A file on one side, a directory on the other.** Main's stays complete. The
  other is saved whole under the copy name, as a directory if it was one.

On the machine whose edit lost, the original now shows main's version and the
edit is in the copy. `sidecar status` lists every copy still waiting. To
resolve one, edit the original to what it should say and delete the copy; the
next sync carries that everywhere. Leave the manifest: it records which Git
objects held each version.

The machine that performs the merge decides the outcome. Releases up to 2.1.3
moved every version to a copy and removed the original, so until every machine
is updated a conflict merged by an older one still does that. No version is
lost, and the path returns with the next edit or when you restore it.

#### How last writer wins chooses

"More recently" means the file's own change time, not the commit's: every
snapshot records when each file it commits last changed, so a write that sat
in a debounce window for ten minutes before its snapshot still counts from
the moment it happened. A deletion has no file to ask and counts from its
commit, as does a snapshot of more than a few hundred paths or a commit made
by hand. The times are compared across machines, so their clocks need to
roughly agree.

Only concurrent writes need a timestamp contest. A change on one side of
the shared history is kept, even if its machine's clock went backward. An
explicit revert is also a write. Sidecar carries the selected write time
through its merges so a merge commit does not make an old value look new.
Equal timestamps use a deterministic tie-break: a deletion wins over a file;
otherwise the greater Git mode/object-ID key wins. This picks consistently,
not by semantic importance or which branch happened to merge last.

`lww` suits replaceable state with one logical writer, such as a daemon's
state file or machine settings edited from one laptop at a time. It does
not accumulate independent contributions. `fork` suits shared notes where
both people's edits may be wanted. Renames are path changes, not a request
to merge the old and new files' contents.

If two machines merge at once, the loser's push of the canonical branch is
rejected; it refetches, resets local `main` to the remote, and re-merges what
is still pending. That reset is the only destructive step in a sync, so the
discarded tip is parked at `refs/sidecar-discarded/<branch>/<timestamp>-<tip>` first
(local only — it is never pushed or fetched).

Remote syncs also publish a one-file heartbeat to `sidecar-health/<user>/<id>`,
a namespace the merge deliberately passes over, so a failure on one machine is
visible from all the others without anything reaching the canonical branch. See
[Fleet health](commands.md#fleet-health).

## One machine, many working copies

Working copies of one repo — git worktrees, jj workspaces — share a single
sidecar clone. The working copy that owns the repo's VCS store keeps the
clone; every other one gets a linked worktree of it, each still on its own
inbox branch. Sharing an object store is what makes local sync near-instant:
a sync merges inbox branches and settles this machine's checkouts first,
before anything touches the network, so two agents in sibling worktrees see
each other's notes in seconds even when the remote is unreachable. The
remote round trip runs behind it; `sidecar sync --local` stops before it.
Local-only sync requires an existing, initialized checkout and leaves the
remote health heartbeat and last remote sync time unchanged.

Settling is deliberately timid: only a clean sibling checkout parked on its
inbox branch is fast-forwarded, and one that cannot be settled is left for
its own next sync. When the family cannot be resolved at all — an unreadable
primary, mismatched remotes — a checkout simply gets its own clone, which is
what it would have had anyway.

An independent clone is slower, not broken: it still syncs, it just trades with
its siblings through the remote rather than the store they already share, so
local settling needs the network. Checkouts made before family linking worked
are in exactly that state, as are jj workspaces from before sidecar could
resolve a relative `.jj/repo` pointer. `sidecar status` names them, and
[`sidecar refresh`](commands.md#sidecar-refresh---force---yes---peer-name) rebuilds one as a
linked worktree when you ask. Nothing converts a checkout on its own — rewriting
a directory of your notes is not something an install hook should decide to do.

A per-family lock (per-repo, when nothing shares the clone; per peer, since
peers share nothing) serializes syncs, and the two kinds of sync react differently
to finding it held. A manual `sidecar sync` (or `sidecar snapshot`) is a
demand: it fails immediately with "another sidecar sync is already running" —
rerun it once the other sync finishes. A daemon-triggered sync is a soft
request (`sidecar sync --soft`): it silently no-ops, because the watcher or
the next interval will simply request again. A lock left behind by a crashed
sync is detected by pid (or, failing that, by a ten-minute age limit) and
stolen automatically. `last sync` in `sidecar status` is only stamped by a
sync that actually ran.

## Peers: several sidecars in one repo

`.sidecar` is the default peer. Every `.sidecar.<name>` beside it is another
sidecar, with its own remote, checkout, and settings:

```text
your-repo/
  |-- .sidecar            # committed: the team's scratchpad
  |-- .sidecar.private    # gitignored: yours alone
  |-- sidecar/            # the default peer's checkout
  |-- private/            # the private peer's checkout, named after it
```

```sh
sidecar init git@github.com:you/your-repo-private.git --peer private --ignored
```

Peers never interact. Each is registered, watched, locked, and synced on its
own, so one can be committed for the whole team while another is ignored and
known only to this clone, and one can run `resolve = "lww"` at an hourly
cadence for a directory an agent writes continuously while the other forks
conflicts and syncs by the minute. That independence is the reason peers are
separate files rather than sections of one: a single committed file cannot be
half ignored.

Naming: a peer's name is lowercase letters, digits, and hyphens, and its
checkout defaults to a directory of the same name. `--peer default` names
`.sidecar` itself. A dot after `sidecar` always means a peer; a hyphen, as in
`.sidecar-conflicts/` or `.sidecar-rules`, names a companion file or directory. The suffixes an
editor or a backup would leave — `.sidecar.swp`, `.sidecar.bak`, and the
like — are never read as peers.

Every command acts on all of a repo's peers unless `--peer` names one;
`sidecar status` prints a section per peer, `sidecar sync` syncs each in turn
and reports every failure before exiting. `sidecar deinit` and
`sidecar refresh` are the exceptions: each deletes a checkout, so with more
than one peer declared they do nothing until `--peer` says which. A bare `sidecar init` in a fresh clone joins every peer the repo
declares, which is what a clone needs; a remote or a `--peer` names one.

Each peer can also have a [rules file](rules.md) beside its config:
`.sidecar-rules` for the default peer, `.sidecar-rules.<name>` for a named
peer. Rules select merge and redaction policy by checkout-relative glob;
there is no inheritance between peers.

`--ignored` keeps a peer out of the tree: its config, rules file, and checkout
go in `.git/info/exclude`, git's ignore file that never leaves the machine,
rather than the committed `.gitignore`. Every clone that wants the peer runs
the same init, since nothing in the repo records it. That also means an
ignored peer is declared per working copy: a git worktree or jj workspace of
the repo does not contain the untracked config, so the peer does not exist
there until it is declared there too. The exclude file itself is shared by
every working copy of the repo, so `deinit` leaves its lines in place — a
stale line for a file that is gone costs nothing, and removing it would
expose the peer in a working copy that still declares it. Peers the repo
commits link across working copies like any sidecar — each peer to the
matching peer's clone at the primary.

Each peer needs its own remote and its own checkout; two peers pointed at one
remote would merge each other's inboxes, so init refuses the second. Only
`.sidecar` can be [standalone](standalone.md): the repo can be one thing, and
a peer pointed at `.` is refused.
