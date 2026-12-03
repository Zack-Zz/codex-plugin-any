# Publishing Codex Plugin Any

English | [简体中文](publishing.zh-CN.md)

Edit the shared workflow and project overrides as described in the [usage guide](../README.md). Product identity, version, host list and resource allowlists are in `plugins/codex/product.json`. Use Python 3.11+ for packaging and Codex CLI 0.173.0 for the native protocol tests. Use the exact ai-code packaging revision in `plugins/codex/release/toolchain.lock.json`.

Run `npm ci`, `npm test` and `npm run build`. Run `npm run test:native` on a machine where Codex can create its OS sandbox. It uses an empty account directory and a loopback model fixture to exercise native threads, tool execution and scoped copy-back. With a clean checkout of the pinned packaging repository, run `python3 scripts/check-packages.py --tools /absolute/path/to/ai-code` from the source root. Keep unverified host acceptance entries null. Prepare a version and bilingual notes with the pinned tool's `release prepare-version` command. The hosted upstream command reference is in the repository README.

In GitHub enable Actions and configure the `plugin-release` environment. The installation of a GitHub App for central dispatch needs Actions write permission on `Zack-Zz/ai-code`. Configure `MARKETPLACE_APP_ID` as an Actions variable and `MARKETPLACE_APP_PRIVATE_KEY` as an environment secret. The central marketplace must register this product and enable its registration workflow and `plugin-marketplace` environment first.

From main, run **Build & publish plugins** with `build` to download verified artifacts or `publish` to create/reuse the immutable tag and Release. Stable publication dispatches the central registration job after asset readback. Previews end after publication. Follow the central run URL for the market outcome. If notification fails, review the source receipt, inspect existing central runs and rerun the notification job or use the same fields in the central registration workflow. A failed market update is recoverable with the same unchanged Release. Never move the tag or replace its bytes.

The first real host acceptance should cover a foreground review and continuation, two chats in the same worktree, authorized scoped writes, failure/cancellation, and actual silent-chat background delivery. Record host versions and package hashes separately from build and publication status.
