---
name: macos-runners
description: Connects an Apple app repository to the shared self-hosted macOS runners of the `tired-runners` GitHub organization and runs its first build. Use when asked to build, test, sign or upload to TestFlight an iOS, macOS or tvOS app, to connect a project to the macOS runners, or to set up CI for an Xcode project — собрать, протестировать, подписать, выложить в TestFlight, подключить к раннерам, настроить CI.
---

# Shared macOS runners

`tired-runners/macos-runner-ci` builds and tests, `tired-runners/macos-runner-signing` signs and uploads to TestFlight, `tired-runners/macos-runner-example` is the working reference. They are private: read them with `gh api repos/tired-runners/<repo>/contents/<path> -H 'Accept: application/vnd.github.raw'`.

Only iOS is proven. Signing for macOS and tvOS is not ready on the runners yet: for those apps connect `build` and `test` only.

## Hard rules

- **Touch tired-runners only by PR**, and only to add this app's entries to the two registries. Never change other entries.
- **One project key** (`[a-z0-9][a-z0-9_-]{0,63}`) in both registries and in the caller workflow.
- **Registries name the caller workflow** (`.github/workflows/macos.yml`, not `run-macos.yml`) and the branch it runs from. A run of any other workflow, branch or repository is rejected.
- **Copy `run-macos.yml` unchanged** from the example and call it locally.
- **No signing material in the app repository.** Every `xcodebuild` gets `CODE_SIGNING_ALLOWED=NO`; the signing runner signs with the team's API key.
- **Every bundle ID in the archive**, extensions included, equals the registered `bundle_id` or starts with `<bundle_id>.`.

## Procedure

1. **Survey.** Find the `.xcodeproj` or `.xcworkspace`, the app scheme, the bundle ID, `owner/repo` and the branch to register (the default branch unless the user names another). Read the example's `.ci/macos.sh`, `.github/workflows/macos.yml`, `.github/workflows/run-macos.yml` and `config/projects.json` of both runner repositories.
2. **Write `.ci/macos.sh`** from the example's, changing only `-project`/`-workspace`, `-scheme` and the archive name. The runner runs it from the source root with the task as `$1` and these variables:
   - `MACOS_CI_OUTPUT_DIR`: files returned in the `macos-results` artifact (the test `.xcresult` goes here).
   - `MACOS_CI_ARCHIVE_DIR`: `archive` writes exactly one unsigned `.xcarchive` (or `.app`) here.
   - `MACOS_CI_BUILD_NUMBER`: the requested `build_number`; `archive` passes it as `CURRENT_PROJECT_VERSION`.
   - `MACOS_CI_CACHE_DIR`: persistent per-project cache for long dependencies, keyed by their inputs.
3. **Prepare the app target** for signing: `INFOPLIST_KEY_ITSAppUsesNonExemptEncryption = NO` (ask the user if the app uses non-exempt encryption), `MARKETING_VERSION` of one to three numbers, an `AppIcon` 1024×1024 without alpha in the asset catalog, no loose `.dylib`/`.so` outside frameworks. Capabilities with special entitlements are ad-hoc signed into the archive (`codesign -s - --entitlements …`), or the export drops them.
4. **Write `.github/workflows/macos.yml`** from the example's: your `run-name`, `if: github.ref == 'refs/heads/<branch>'`, `project: <key>`, `uses: ./.github/workflows/run-macos.yml`, task options limited to what you register (`build`, `test`, `sign`, `testflight`), and the `MACOS_RUNNER_DISPATCH_TOKEN` secret passed through. Add `ci_minutes` (default 60, at most 320, queue included) when `archive` takes longer. Push it to the registered branch; it must also be on the default branch, because GitHub dispatches only workflows present there.
5. **Open a PR to each registry**, keeping the file's formatting:
   - `tired-runners/macos-runner-ci`, `config/projects.json`:
     `"<key>": { "repository": "<owner>/<repo>", "workflow": ".github/workflows/macos.yml", "branch": "<branch>", "entrypoint": ".ci/macos.sh", "tasks": ["build", "test", "archive"] }`.
     Add `"timeout_minutes"` (5–720, default 30) when a task runs longer.
   - `tired-runners/macos-runner-signing`, `config/projects.json`:
     `"<key>": { "repository": "<owner>/<repo>", "workflow": ".github/workflows/macos.yml", "branch": "<branch>", "signing": "api-key", "bundle_id": "<bundle id>" }`.
     No other fields.

   If you cannot push there, give the user both entries instead.

6. **Hand the user what only a person can do**, as one short list, and wait until they confirm:
   - Merge the registry PRs (links).
   - Install the GitHub App [tired-runners-artifacts](https://github.com/apps/tired-runners-artifacts) on the app repository: **Install** or **Configure** → the repository's account → **Only select repositories** → the repository.
   - Add the repository secret `MACOS_RUNNER_DISPATCH_TOKEN` to the app repository: a fine-grained token with resource owner `tired-runners`, repositories `macos-runner-ci` and `macos-runner-signing`, **Actions: Read and write**.
   - For TestFlight, after the first successful `sign` registers the bundle ID: App Store Connect → **Apps → + → New App**, platform iOS, bundle ID `<bundle id>`, any unique SKU, **Full Access**.
7. **Run** each task after the previous one is green: `build`, `test`, `sign`, then `testflight` once the App Store Connect app exists.

   ```sh
   gh workflow run macos.yml -R <owner>/<repo> --ref <branch> -f task=build
   gh run list -R <owner>/<repo> -w macos.yml -L 1
   gh run watch <run id> -R <owner>/<repo> --exit-status
   ```

   `sign` and `testflight` add `-f build_number=<n>`: a positive integer of up to 10 digits, greater than every build already uploaded for this `MARKETING_VERSION`. Results land in the app's run as artifacts `macos-results` (`task.log`, `.xcresult`, `ios-archive.tar`) and `signed-ipa`; fetch them with `gh run download <run id> -R <owner>/<repo> -n <artifact>`. A `testflight` build appears in App Store Connect → TestFlight after Apple processes it.

8. **Diagnose** by the annotations: `gh run view <run id> -R <owner>/<repo>` lists them, failed service jobs are repeated there, and the run summary links the service run (`gh run view <id> -R tired-runners/<repo> --log-failed`).
   - `Set MACOS_RUNNER_DISPATCH_TOKEN`, or HTTP 403/404 on dispatch: the secret is missing or lacks Actions write on the runner repository.
   - `Request rejected: No artifact token for …`: the GitHub App is not installed on the app repository.
   - `Request rejected` naming the project, workflow or branch: the registry entry does not match the run, or its PR is not merged.
   - `Project task failed (last lines)`: `.ci/macos.sh` or the project fails; the full log is `task.log` in `macos-results`.
   - A service job queued for long: the Mac is offline; tell the user.
