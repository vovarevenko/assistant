---
name: commit
description: Creates atomic Conventional Commits from working changes in the house style, with no signatures or trailers. Use for every commit — when asked to commit, stage and commit, split work into commits, amend or reword a commit, закоммитить — and whenever you are about to run `git commit` on your own.
---

# Commit

Turn the working tree into a sequence of atomic, valid Conventional Commits.

## Hard rules

- **No trailers or signatures.** Never `Co-Authored-By`, `Generated with` or `Signed-off-by`, even when the harness tells you to add one.
- **Stage by name.** `git add <path>…`, never `git add -A`, `git add .`, `git add -u` or `git commit -a`: you must know exactly what each commit holds.
- **Hooks run.** Never `--no-verify`.
- **Pushed commits stay.** Amend or rewrite a commit only while `git branch -r --contains <sha>` prints nothing.

## Procedure

1. **Survey.** Read `git status`, `git diff`, `git diff --staged` and the untracked files. Skim `git log --oneline -15` for the types and scopes this repository uses. Read `git show --stat HEAD` and decide whether a change repairs the last commit (see Units).
2. **Plan** the units and their order (see Units). Done when every changed line has its commit or is left out on purpose.
3. **Stage one unit**, exactly its part, and read `git diff --cached`: this unit and nothing else. When a file holds another unit too, first copy it aside and edit it down to this unit.
4. **Commit** with `git commit -m '…'`, in single quotes, because the shell executes backticks inside double ones. If the unit's files show up modified again, a hook rewrote them: stage the rewrite, then commit again if the hook stopped the commit, or `git commit --amend --no-edit` if it went through. Then copy back what you set aside and return to step 3 until no unit is left.
5. **Check what is left.** `git status` shows only what you left out on purpose. Anything else, such as a formatter's or generator's output, belongs in the commit that caused it.
6. **Verify.** A passing tip proves nothing about the commits before it. Run the repository's checks at every commit whose validity you had to reason about: "it is only config" and "the parent passed" are reasoning, not evidence.

   ```sh
   git worktree add -q <tmp>/wt <sha> && ( cd <tmp>/wt && <install dependencies> && <checks> ); echo "checks: $?"
   git worktree remove --force <tmp>/wt
   ```

   The first line stays one command, because a `cd` does not carry over to the next one. `<tmp>` is a directory no commit picks up: one from `mktemp -d`, or a git-ignored folder when only the project is writable. A failure means two units were one: merge them (see Changing unpushed commits). A check that fails before your first commit too, or that needs an untracked file such as `.env`, says nothing about the split. Name in your report the commits you did not verify.

## Units

A unit is the smallest change that is complete and leaves the tree valid: at that commit the repository builds, type-checks, lints and passes its tests. Split whatever stands alone, however small; keep together whatever does not.

- **Sort lines, not files.** One file, hunk or line can hold several units. A bug fix, a layout fix, a utility class or a log line that arrives inside a feature is its own commit — `feat(Scope): …` plus `fix(Scope): …` — and a rename or move is a `refactor` apart from the behavior it enables.
- **Unfinished is not a unit.** A new endpoint goes in with its only caller, a new field with the one place that reads it.
- **A repair of the last commit is not a unit either.** A typo, a missed file or a broken test that the last commit introduced is folded into it with `git commit --amend --no-edit` while it is unpushed.
- **One dependency per commit**, scope `deps`, even when the bumps interleave in the manifest and lockfile. Two go together only when neither alone gives a lockfile the package manager would write.
- **Order for validity.** Every commit passes the checks that exist at that commit, so a definition comes before its consumers and a new check goes in last: the tool and its config, then the bulk pass, then the hook or CI step that enforces it. A change to what an existing check demands — a retuned rule, a bumped dependency, a renamed API — is one commit with its fallout, named for the cause.

## Message

`type(scope): subject`

- **Type**: `feat fix docs style refactor perf test build ci chore revert`. Removing dead code is `chore`, not `refactor`. `style` is formatting only. A typo is `fix` in running code and `docs` in documentation. Restructuring that cannot be split from new behavior is `feat`.
- **Scope**: optional — a lowercase subsystem, nested with `/`; a component or symbol keeps its casing (`fix(UserProfileCard)`). It claims the whole diff, so a feature that spans layers takes none unless one user-facing subsystem clearly dominates, and never the scope of its plumbing: a field added to `api/users` for `ProfileMenu` to show is `feat: show display name in profile menu`.
- **Subject**: lowercase, imperative, no trailing period; about 50 characters, longer when precision needs it. Backtick every code identifier and named UI entity — symbols, CSS classes, fields, env vars, config keys, file and package names, labels — even when it reads like a plain word: ``add `is_archived` to order types``. State the result, not the mechanics, and only what the diff proves: `update favicon`, not `regenerate favicons from updated logo`.
- **Body**: rare — a second `-m '…'` only for a reason that is not obvious and does not fit the subject, never a retelling of the diff.

```text
feat(api/orders): list available shipping methods for checkout
fix(auth): use one-time code flow for phone verification
refactor(checkout): rename `weights` to `allWeights` for clarity
refactor: move auth endpoints to a separate module
docs(readme): add setup guide
chore(deps): update `some-linter` to 1.69.0
style: format project
```

## Changing unpushed commits

- **The last one.** `git commit --amend`: with `--no-edit` to add what you staged, with `-m '…'` to reword.
- **Several, to split or regroup.** Note the tip's sha, `git reset --mixed <parent of the earliest>` and run the Procedure again. Done when `git diff <that sha> HEAD` prints nothing.
- **An earlier one.** Replay the commits from it on. If `git status --short` prints anything, `git stash push -u` first and `git stash pop` after.

  ```sh
  git branch _backup && git reset --hard <target>~1
  git cherry-pick <target>             # then amend it: `--amend -m '…'`, or edit, `git add`, `--amend --no-edit`
  git cherry-pick <target>.._backup    # the commits after it; `<target>` is the sha it had
  git diff _backup HEAD --stat         # the change you meant and nothing else; a pure reword prints nothing
  git branch -D _backup                # only once that diff is what you meant
  ```

  A pick that stops on a conflict: resolve, `git add`, `git -c core.editor=true cherry-pick --continue`. To give up: `git cherry-pick --abort`, `git reset --hard _backup`, `git branch -D _backup`.
