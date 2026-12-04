# Publishing Codex Plugin Any

English | [简体中文](publishing.zh-CN.md)

Publish `codex-plugin-any` from this source repository, then register its verified
stable Release in the shared `ai-code` marketplace. The source workflow is
[Build & publish plugins](../.github/workflows/release.yml); central registration
is a separate run. Neither result establishes native host acceptance.

## Choose the product version

`plugins/codex/product.json` is the sole source for product identity, version,
hosts and resource allowlists. Versions are independent per `product_id`; this
repository, other marketplace products and the packaging repository do not
advance together. Claude Code, ZCode and Antigravity packages of this product
share one version.

Before preparing a version, compare this product's release content with its
latest public stable Release. Use the updated ai-code checkout for the read-only
version helper, even when artifact builds pin an older toolchain:

```sh
python3 /absolute/path/to/ai-code/tooling/plugin_tool.py release version-status --root /absolute/path/to/codex-plugin-any --plugin codex-plugin-any
```

The result includes `suggested_version`. Its baseline can come from a canonical
tag or market record. Check the baseline version/revision against the actual
source Release; a reserved tag does not establish public publication. Missing
local tags or unavailable remote state do not establish a first release.

| Content/publication state | Action |
|---|---|
| No previous public stable Release | Keep the initial stable candidate at `1.0.0` |
| Unchanged; tag exists but Release is missing/draft | Reuse the reserved version to finish publication |
| Unchanged, public; market missing | Keep that Release and recover registration |
| Unchanged, public; market matches | Skip new publication; report verification |
| Release content changed | Default to one patch above this product's latest public stable version |
| Candidate not yet public | Reuse the same candidate through reviews, fixes and repeated checks |

Release content includes allowlisted resources, host adapters/generated contents,
public product metadata and release readmes. Tests, CI, maintenance documents
outside release inputs, other plugins, version-only edits, release notes written
only to announce a bump and acceptance bookkeeping do not independently justify
a new version. A source commit/hash change alone is insufficient. Preserve old
`0.x` history and the version sequence across identity renames. Major/minor
increments, skipped versions and preview releases need the user's explicit
choice. Do not move an existing tag or overwrite same-version public assets.

Only when preparation is needed, use the updated ai-code tool's
`release prepare-version --root /absolute/path/to/source --plugin codex-plugin-any
--version VERSION --notes-file /private/tmp/notes.md`: preview first, then apply
with `--apply` within the authorized scope. Notes contain `### English` and
`### 中文`, with no version heading. This local helper does not authorize Git,
publication or installation.

`--version` is optional: without it, the helper uses `suggested_version`, retaining
an existing unreleased candidate when content changes. Preview still requires
an explicit choice.

## Verify and deliver source

Read applicable `AGENTS.md` and the ai-code project release skill. Inspect both
worktrees and preserve unrelated local edits. The [usage guide](../README.md)
covers project workflow overrides. Use Python 3.11+ and the Codex CLI version
specified by the current release workflow (currently `0.173.0`). Run from this
source root:

```sh
npm ci --no-audit --no-fund
npm test
npm run build
npm run test:native
python3 scripts/check-packages.py --tools /absolute/path/to/pinned-ai-code
```

`npm run build` calls Codex to generate protocol types. Native tests need a
machine where Codex can create its OS sandbox; they use an empty account
directory and a loopback model fixture to check threads, tool execution and
scoped copy-back. Report unavailable checks explicitly.

For packaging, use a separate clean checkout at the exact revision in
`plugins/codex/release/toolchain.lock.json`. Do not reset the maintainer's dirty
ai-code checkout or change this lock just to use the new version helper. The
central `distribution.json` must allow that pinned revision. Host evidence stays
null without real acceptance. Review the final diff, commit/push only the
explicitly authorized files, and confirm the intended source and central
configuration are on their respective main branches before remote runs. For
initial integration, deliver the ai-code tooling/version gate and source
registration to central main before source build/publication.

## Check GitHub prerequisites

Read the live repository settings through authorized access; workflow YAML alone
does not confirm them. Check:

- Actions is enabled in both repositories and the workflows exist on main.
- Source `plugin-release` and central `plugin-marketplace` have the intended
  branch restrictions and required reviewers. Check the acting account's dispatch
  permission and who can approve pending deployments.
- Install a GitHub App on central `Zack-Zz/ai-code` with repository Actions
  read and write access. In source `Zack-Zz/codex-plugin-any`, set the repository
  Actions variable `MARKETPLACE_APP_ID` to the **Client ID** shown in the App's
  General settings. Add the matching PEM as the Actions secret
  `MARKETPLACE_APP_PRIVATE_KEY` in the source `plugin-release` environment.
  The workflow mints a short-lived token scoped to `ai-code`. The source
  `GITHUB_TOKEN` is scoped to its own repository.
- When the Client ID or private key is missing, the source workflow publishes
  the GitHub Release and skips automatic marketplace registration. The run
  summary lists the verified inputs for manual registration. If both settings
  are present and token creation or dispatch fails, the notification job reports
  that failure.
- Central `distribution.json` registers `codex-plugin-any`, source repository,
  `plugins/codex`, the three hosts and the exact toolchain revision.

The agent prepares and dispatches within the user's authorization. A configured
GitHub environment reviewer approves the pending job through GitHub; do not
bypass that protection. If login or permission is missing, report the blocked
step and use the normal sign-in/settings flow. Never request or expose tokens
or private keys in chat, logs or source files.

## Build, publish and recover registration

On source main, select **Build & publish plugins**, `plugin=codex-plugin-any`.

`runner_mode=hosted` is the default. Choose `local` explicitly when GitHub runner
capacity is unavailable. Source preparation, publication, notification and the
central registration run retain that choice; central plan/deploy also support
`runner_mode` when dispatched separately. The workflow performs real tests and
packaging on a dedicated macOS self-hosted runner, while GitHub Release writes,
central marketplace writes and configured environment approvals remain in
Actions. This is the shared `ai-code` plugin marketplace; GitHub Actions
Marketplace is a separate service.

1. `operation=build` runs checks and independent package verification and saves
   downloadable artifacts without remote tag, Release or market writes.
2. `operation=publish` runs the same checks, uses protected `plugin-release`,
   creates/reuses the immutable `codex-plugin-any/vVERSION` tag and Release, then
   reads back all public attachment bytes.
3. A stable Release starts `notify-marketplace` in `plugin-release`. When the
   App is configured, the job dispatches **Register external plugin release** on
   central main. Otherwise the run summary provides the manual registration
   inputs. Preview publication ends at the Release and never updates the stable
   marketplace.
4. Follow the central run through read-only planning and protected
   `plugin-marketplace` deployment. The notification job observes for 120 seconds;
   a successful source run can still report market registration pending. Read
   the central terminal result and final marketplace records before reporting
   registration complete.

## Recover unavailable runners

Use the central [runner setup and recovery guide](https://github.com/Zack-Zz/ai-code/blob/main/docs/release-runners.md)
before dispatching `runner_mode=local`. A repository runner registered only to
this source cannot execute central jobs: personal-account repositories need two
separate runner registrations, installation directories and work directories.
Use a dedicated account or VM; keep both runners stopped outside authorized
release work. Registration and machine configuration need their own explicit
authorization and are not performed by the fallback helper.

Inspect job logs and annotations first. A failed test/build is a real failure to
fix; a notification lookup timeout is an unknown central result to investigate;
an environment awaiting approval needs its reviewer. None establishes a runner
capacity incident. When capacity is confirmed unavailable and the old run for
this product is still active, cancel it and wait for its terminal status before
switching; do not cancel an already terminal run. Do not run hosted
and local publications concurrently. If the source Release is already public,
recover only the central registration with the original verified facts below.
Runner recovery does not increment a plugin version or replace same-version
assets. After an interrupted upload/deploy, inspect tags, assets, receipts and
central records before selecting the next step.

Use the shared helper from the updated ai-code checkout. The default is a
read-only JSON plan; `--dispatch` requires build authorization and only starts a
local build at the same reviewed main SHA, never a publication:

```sh
python3 /absolute/path/to/ai-code/.github/scripts/release_fallback.py --repo Zack-Zz/codex-plugin-any --run-id OLD_RUN --plugin codex-plugin-any
python3 /absolute/path/to/ai-code/.github/scripts/release_fallback.py --repo Zack-Zz/codex-plugin-any --run-id OLD_RUN --plugin codex-plugin-any --dispatch
```

It does not cancel old jobs. Automatic switching requires a terminal run with
an explicit hosted runner-allocation annotation, no business test failure and
unchanged main SHA. If main advanced, review current source and explicitly build
that full SHA. After a successful local build, publish with its exact `head_sha`
as `expected_sha`, within the user's publication authorization:

```sh
gh workflow run release.yml --repo Zack-Zz/codex-plugin-any --ref main -f plugin=codex-plugin-any -f operation=build -f runner_mode=local -f expected_sha=REVIEWED_MAIN_SHA
gh workflow run release.yml --repo Zack-Zz/codex-plugin-any --ref main -f plugin=codex-plugin-any -f operation=publish -f runner_mode=local -f expected_sha=LOCAL_BUILD_HEAD_SHA
```

These are sequential operations: wait for build success before the second
command. If main changed, stop and review it again; do not use an old failure
to publish new commits automatically. Retain run URLs and follow terminal states.

A legacy run titled only `Build & publish plugins / 构建与发布插件` does not bind
the product and returns `manual_review`. Even with a confirmed capacity warning,
verify its original product and source through inputs/logs, then explicitly
build the reviewed main SHA with `expected_sha`; the helper's `--plugin` value
is not proof of the old run's product.

If content is already public, skip a new source publication. Inspect the original
publication receipt and existing central runs, then recover notification or run
the central registration workflow with the original verified `plugin`, `version`,
`release_id`, `source_sha` and `bundle_sha256`. Verify facts against the unchanged
Release and complete bundle; do not replace them with current HEAD or invented
values. `already_deployed` means identical facts were verified; `superseded`
means an older release did not replace the latest pointer. Changed same-version
bytes require a new content change/version, not tag movement or asset replacement.

When only central capacity is unavailable, wait for the old registration's
terminal state, then dispatch central main with the original verified receipt
fields and `runner_mode=local`:

```sh
gh workflow run register-external-release.yml --repo Zack-Zz/ai-code --ref main -f plugin=codex-plugin-any -f version=VERSION -f release_id=RELEASE_ID -f source_sha=SOURCE_SHA -f bundle_sha256=BUNDLE_SHA256 -f runner_mode=local
```

This does not republish the source Release. Keep the central environment review
and verify the final records after the replacement run.

For final read-only checking from central, fetch the required source/tag objects
and use:

```sh
python3 tooling/plugin_tool.py marketplace check --root /absolute/path/to/ai-code --source-root https://github.com/Zack-Zz/codex-plugin-any=/absolute/path/to/codex-plugin-any
```

Report source/central commit SHAs, version/tag, build and publication run URLs,
Release URL, registration result and marketplace verification separately. Keep
other products' versions and public entries unchanged. Installation requires
separate authorization. First real host acceptance should cover foreground
review/continuation, two chats in one worktree, authorized writes, failure or
cancellation, and silent-chat background delivery; record host versions and
package hashes independently.
