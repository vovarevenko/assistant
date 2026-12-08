# Changing a commit that is not the tip

`git commit --amend` reaches only `HEAD`, and `git rebase -i` needs an editor. To reword an earlier commit, change its content or merge it into another one, replay the commits with `cherry-pick`. Only unpushed commits qualify: the test is in SKILL.md, under Fixing a commit already made.

Start from a clean tree: `git reset --hard` destroys uncommitted work. If `git status --short` prints anything, set it aside with `git stash push -u` and bring it back with `git stash pop` once the replay is done or abandoned.

```sh
git branch _backup && git reset --hard <target>~1   # safety net first, then back to just before the commit to change
git cherry-pick <target>                # replays its content
git commit --amend -m '<new message>'   # reword; or edit files, stage them, then amend
git cherry-pick <later> …               # every later commit, in order, messages kept
git diff _backup HEAD --stat            # a pure reword prints nothing
git branch -D _backup                   # only after the diff is what you expect
```

- **Merging a commit into the one before it** — a split that failed verification. Replay the earlier commit, then take the later one with `git cherry-pick -n <sha>` and `git commit --amend --no-edit`, or `--amend -m '…'` when the merged commit takes the later one's subject; then replay the rest.
- **The message is set by `--amend -m`**, after the pick. `cherry-pick -e` and `--edit` open an editor.
- **A pick that stops on a conflict.** Resolve the files, `git add` them and run `git -c core.editor=true cherry-pick --continue`: the setting keeps git from opening an editor. To give up instead, `git cherry-pick --abort` and `git reset --hard _backup` put the branch back as it was.
- **The diff against `_backup` is the proof.** Empty means only messages changed. After a deliberate change of content it shows that change and nothing else; anything more is a later commit's work that went missing.
