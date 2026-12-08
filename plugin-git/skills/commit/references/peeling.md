# Peeling one file into several commits

A file holds changes of more than one unit, and you stage only the part of the unit you are committing. Take the first row that fits:

| The units are separated by                  | Do                                  |
| ------------------------------------------- | ----------------------------------- |
| whole `@@` hunks                            | [Patch surgery](#patch-surgery)     |
| lines or tokens inside one hunk             | [Edit and revert](#edit-and-revert) |
| nothing: no valid intermediate state exists | one commit                          |

A new file that git does not track yet is a single hunk, and `git diff` does not show it at all: split it by edit and revert.

`<tmp>` is a scratch directory that no commit picks up: one from `mktemp -d` or, when only the project folder is writable, a git-ignored folder inside it.

## Patch surgery

```sh
git diff -- <file> > <tmp>/unit.patch   # everything in the file that is not staged yet
# edit unit.patch: delete the whole @@ blocks that belong to other units;
# keep the diff, index, --- and +++ lines of every file that still has a block
git apply --cached <tmp>/unit.patch     # stages only the hunks you kept
```

Done when `git diff --cached` shows this unit only and `git diff` shows the rest.

Take a fresh `git diff` for every unit: a patch trimmed for one unit no longer contains the hunks of the others. The last unit needs no patch, because `git add <file>` stages what is left.

## Edit and revert

When the split runs inside a hunk or a single line — a class added to an existing `class="…"`, two version bumps woven through one lockfile entry — let the working tree do the cutting:

1. Copy the file to `<tmp>`, then edit it so that the lines or tokens of the later unit read as they did before the change.
2. Stage the earlier unit and check that `git diff --cached | grep <text only the later unit adds>` prints nothing. Commit.
3. Copy the saved file back over it: the later unit returns exactly as it was.
4. Stage and commit the later unit.

Units that are already committed together return to the working tree first: SKILL.md, Fixing a commit already made.

## Example: two bumps in one manifest and lockfile

The tree bumps `pkg-a` and `pkg-b`. When each bump has hunks of its own:

```sh
git diff -- <manifest> <lockfile> > <tmp>/a.patch   # then delete the pkg-b hunks from it
git apply --cached <tmp>/a.patch
git commit -m 'chore(deps): update `pkg-a` to 1.69.0'
git add <manifest> <lockfile>                        # all that is left is pkg-b
git commit -m 'chore(deps): update `pkg-b` to 2.4.0'
```

When the lockfile couples them — the resolution key of `pkg-b` embeds the version of `pkg-a` — the split runs inside a line, so edit and revert. The first commit carries the lockfile the package manager would write with only `pkg-a` bumped: the new `pkg-a` version everywhere, including inside the still old `pkg-b` key. One commit for both bumps only when no such lockfile exists.
