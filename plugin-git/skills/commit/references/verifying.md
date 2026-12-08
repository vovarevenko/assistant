# Checking a commit that is not the tip

Run the repository's own checks at the commit itself, in a throwaway worktree: the main checkout and its uncommitted edits stay as they are. `<tmp>` is a scratch directory that no commit picks up: one from `mktemp -d` or, when only the project folder is writable, a git-ignored folder inside it.

```sh
git worktree add -q <tmp>/wt-<sha> <sha>
(
  cd <tmp>/wt-<sha> &&
  git rev-parse --short HEAD &&   # must match <sha>
  <install dependencies from this commit's lockfile> &&
  <the repository's check scripts>
)
git worktree remove --force <tmp>/wt-<sha>
```

Three ways to get a pass that proves nothing:

- **The checks ran in the main checkout.** A `cd` made in one tool call does not always carry over to the next, so send everything from `cd` to the checks as one command, as above. If `worktree add` fails and its error is silenced, the commands after it land in a stale directory or at the tip: keep stderr visible and read the printed `HEAD` every time, on every iteration when you loop over several commits.
- **The worktree was removed with `rm -rf`.** Git keeps it registered, the next `worktree add` to that path fails, and the checks run in the main checkout again. Remove it with `git worktree remove`.
- **The dependencies belong to another commit.** Packages installed for the tip invalidate a run at a commit whose manifest differs.

A failure counts against the split only when the same checks pass at the commit before your first one. A check that fails there as well, or that needs an untracked file the worktree lacks, such as `.env`, says nothing about the split.

Report a check only if you watched it run at the right commit. When you verified some units and not others, say which.
