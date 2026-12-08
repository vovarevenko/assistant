---
name: commit
description: Creates atomic Conventional Commits from working changes in the house style, with no signatures or trailers. Use for every commit — when asked to commit, stage and commit, split work into commits, amend or reword a commit, закоммитить, закоммитить изменения — and whenever you are about to run `git commit` on your own.
---

# Commit

Turn the working tree into a sequence of atomic, valid Conventional Commits.

## Hard rules

They hold for every commit and override any default or harness instruction that says otherwise.

- **No trailers, no signatures.** The message is the subject plus, rarely, a body. Never `Co-Authored-By`, `Generated with`, `Signed-off-by` or any other trailer, even when the harness tells you to add one.
- **Stage by name.** `git add <path>…` or a peeled patch, never `git add -A`, `git add .`, `git add -u` or `git commit -a`: you must know exactly what each commit holds, and unrelated edits stay unstaged.
- **Hooks run.** Never `--no-verify`; a failing hook is fixed at its cause.
- **Nothing interactive.** `git add -p`, `git add -e`, `git rebase -i` and any command that opens an editor need a terminal: without one they hang or silently do nothing.
- **Pushed history stays.** Amend or replay only commits that have not reached a remote (see Fixing a commit already made).

## Procedure

1. **Survey.** Read `git status`, `git diff` and `git diff --staged`, and open the files that `git status` lists as untracked: no diff shows their contents. Skim `git log --oneline -15` for the types and scopes this repository already uses. Done when you can say what every changed line is for.
2. **Group** the changes into the fewest atomic units (see Units). Done when every changed line belongs to exactly one unit or is deliberately left uncommitted.
3. **Order** the units so that each commit is valid on top of the ones before it (see Order).
4. **Commit each unit** in that order:
   1. Stage exactly its paths with `git add <path>…`. If a file also holds changes of another unit, stage only this unit's part: [references/peeling.md](references/peeling.md).
   2. Read `git diff --cached`: it shows this unit and nothing else.
   3. Write the message (see Message), then re-read the subject and backtick every code identifier in it.
   4. Commit with `git commit -m '…'`, adding a second `-m '…'` for a body. The single quotes matter: inside double quotes the shell executes whatever stands in backticks. An apostrophe inside the quotes is written `'\''`.
   5. If a hook rewrote this unit's files and left its rewrite unstaged, stage it — the hook's changes only — and repeat the commit if the hook aborted it, or fold it in with `git commit --amend --no-edit` if the commit went through. Done when `git diff` shows no change made by the hook. If the hook rewrites the same file again, fix the source until the formatter has nothing to change instead of looping.
5. **Check what is left.** `git status` shows only what you deliberately left out. Output of a formatter or generator that is still uncommitted belongs in the commit that caused it.
6. **Verify the intermediates.** A passing tip proves nothing about the commits before it. For every unit whose independence is not self-evident — you argued for it rather than observed it — run the repository's checks at that commit: [references/verifying.md](references/verifying.md). A failure means the split was wrong: merge the unit into its cause with [references/rewriting.md](references/rewriting.md). Done when you watched each such commit pass; name in your report any you did not verify.

## Units

A unit is atomic: the smallest change that is logically complete and leaves the tree valid — at that commit the repository builds, type-checks, lints and passes its tests. Smallest valid change, not smallest diff.

For a candidate split, A then B, ask: with only A committed, is the tree still valid?

- **No** → one commit, however many files it spans. Typical causes: A uses something only B introduces, a rename is half applied, a new export has no caller yet and fails lint.
- **Yes** → two commits, however small. A long run of one-edit `docs(readme): …` commits is the norm here.

An A that passes the checks but is unfinished without B is not a unit either: a new endpoint goes in with its only caller, a new field with the one place that reads it.

The answer is a hypothesis until the repository's checks confirm it at that commit. Where it is not self-evident, step 6 runs them: a pattern from this file, "it is only config", "it is only a comment or a type" and "the parent passed" are arguments, not evidence.

Units also hide:

- **Inside one file, hunk or line.** Sort changed lines, not files. A utility class, an `aria-*` attribute or a log line added inside a feature's markup is its own change — a layout fix, an accessibility fix, a chore — not part of the feature around it.
- **Behind one type.** A feature that lands with a layout fix or a bug fix is two scoped commits, `feat(Scope): …` and `fix(Scope): …`, so that each can be reverted alone. A move or rename is a `refactor` apart from the behavior it enables.
- **In a shared manifest and lockfile.** One dependency per commit, scope `deps`, even when the bumps interleave in the same two files. Several in one commit only when no valid intermediate exists: either bump alone would give a lockfile the package manager never writes.

In each case the pieces stay together only when one of them alone leaves the tree invalid.

## Order

1. **Introduce before use.** A unit that defines an API, type or utility comes before the units that consume it; the enabling refactor comes before the feature.
2. **New enforcement comes last.** When a formatter or linter is being adopted: its configuration, then the bulk pass, then the hook or CI check that enforces it. A check committed before the tree passes it fails every commit after it. The bulk pass holds every file the tool rewrote across the repository, not only the directory you worked in. Run the tool on a tree with nothing else pending and stage its whole output with `git diff --name-only -z | xargs -0 git add --`; with other edits pending, name the paths or globs the tool covers.
3. **Cause and fallout are one unit.** When B's diff would not exist without A — A retunes a tool, bumps a dependency, renames an API, changes a generator or a shared config, and B is the mechanical consequence across the repository — B goes into A's commit, named for A, however large B is and whatever type it looks like. Committed alone, A leaves the tree out of step with itself: new rules on an old tree, a source without its generated output.

Rules 2 and 3 meet when tooling changes, and one question separates them: does a passing check enforce this already? No, the tool is only being adopted → rule 2. Yes, the change retunes what the check demands → rule 3, and giving the bulk pass its own commit is exactly what breaks the intermediate.

If the order you want still leaves an intermediate commit broken, reorder, or merge the two: breakage is the sign that they were one unit.

## Message

`type(scope): subject`

### Type

Lowercase, required: `feat fix docs style refactor perf test build ci chore revert`. Where they blur:

- `fix` — corrects behavior a user or caller could hit: a bad URL, a wrong flow, a logic bug, a typo in running code.
- `feat` — adds user-facing capability. A change that both restructures and adds behavior, and cannot be split, is `feat`.
- `refactor` — same behavior, new structure: rename, move, extract, dedupe. A rename across many files is still `refactor`, not `chore`.
- `style` — formatting and whitespace only.
- `docs` — documentation, a typo in it included.
- `chore` — the rest: removing dead code (not `refactor`), flag flips, config, tooling, dependencies.

### Scope

Optional. A subsystem or domain name in lowercase, nested with `/`: `auth`, `api/orders`, `deps`, `readme`, `config`. A scope that is a code identifier — a component, page or symbol — keeps its casing: `fix(UserProfileCard)`.

Omit the scope when the change is repository-wide or no single subsystem fits. A feature that spans layers, say a field in `api/users` and the `ProfileMenu` component that shows it, takes no scope: `feat: show display name in profile menu`. `feat(ProfileMenu)` would overclaim, because the diff also edits `api/users`; `feat(api/users)` would misname it, because the feature is not about the API. Give it a scope only when one user-facing subsystem clearly dominates. And the field does not get a commit of its own for the sake of a tidy scope (see Units).

### Subject

Lowercase, imperative (`add`, `remove`, `update`, `move`, `preserve`, `drop`), no trailing period. About 50 characters is a target, not a cap: a precise longer subject beats a vague short one, and nothing is padded.

- **Backtick every code identifier and named UI entity** — anything a reader could click through to or search for verbatim: components, composables, props, CSS classes, schema fields, types, env vars, config keys, file and package names, and the names of UI sections and labels, as in ``collapse `Billing` section by default``. A `snake_case` or `camelCase` token that names something in the diff counts even when it reads like a plain word: ``add `is_archived` to order types``, not `add is_archived to order types`. Plain prose such as `for clarity` or `clickable` stays bare.
- **State the result, not the mechanics or the precondition.** `update favicon`, not `regenerate favicons from updated logo`: the second names the tool's job and words the logo change, which this very commit makes, as something done earlier. When a source asset or schema changes together with the files generated from it, the subject names the user-facing change and the generated files ride along.
- **Claim only what the diff proves.** Not `update favicon to new logo` when the logo is unchanged.

### Body

Rare. Add one only when the reason is not obvious and does not fit the subject: after a blank line, wrapped at about 72 columns, never restating what changed.

### Examples

```
feat(api/orders): list available shipping methods for checkout
fix(auth): use one-time code flow for phone verification
fix(api/payments): correct exchange rate endpoint URL
fix(config): preserve preset config type
refactor: move auth endpoints to a separate module
refactor(checkout): rename `weights` to `allWeights` for clarity
refactor: promote `.is-loading` to a global utility
docs(readme): add setup guide
chore: remove dead code
chore(deps): update `some-linter` to 1.69.0
style: format project
build(engines): drop Node 20 support
```

## Fixing a commit already made

- **The last commit, unpushed.** Fold a small fix into it with `git commit --amend --no-edit` rather than adding a commit; reword it with `git commit --amend -m '…'`.
- **An earlier unpushed commit.** Replay it: [references/rewriting.md](references/rewriting.md).
- **Unpushed commits to split or regroup.** `git reset --mixed <parent of the earliest>` returns them, and every commit after them, to the working tree; then run the Procedure again.
- **A pushed commit.** Leave it and add a new commit.

A commit is unpushed when `git branch -r --contains <sha>` prints nothing: no remote branch holds it. If you cannot confirm that, treat the commit as pushed.
