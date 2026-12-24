# GTeam Desktop Client

The native desktop client for GTeam, rendered on the CPU with a self-contained Rust UI.
The application binary is `gteam`. Licensed under GPL-3.0-or-later (see `LICENSE`).

This crate is completely standalone: its `Cargo.toml` declares its own `[workspace]` and has
zero path dependencies on anything outside `apps/desktop-cpui`.

## Architecture

| Module | Responsibility |
| --- | --- |
| `src/protocol.rs` | Native Rust DTOs for the GTeam server REST & WebSocket contracts (`LoginResponse`, `Project`, `ChatMessage`, `AgentSeat`, `RunnerTask`, `TeamMember`, `ProjectFolder`, `ProjectDocument`, `WorkRole`, `AgentRulesResponse`, …). |
| `src/session_store.rs` | Platform-standard configuration persistence (`settings.json` with atomic writes), legacy UI-prefs migration, and OS keyring token helpers matching the 0.3.8 `com.gteam.desktop` service. Non-secret settings only; tokens live in the system keyring. |
| `src/onboarding.rs` | Four-step first-login tutorial state (`TutorialStep`) and zero-plaintext-token MCP configuration snippets for Claude Code, Cursor and Codex using `${GTEAM_TOKEN}` placeholders. |
| `src/runner_sandbox.rs` | Pure-Rust read-only sandbox: `runner_list_files`, `runner_read_file`, `runner_grep`, `runner_git_log_diff`. Enforces repo-root confinement, symlink escape rejection, sensitive path denylist, binary detection and git rev validation. |
| `src/runner_engine.rs` | Built-in read-only Agent Runner: secret redaction, `AgentRunnerEngine` handling `runner:task_assigned` / `runner:cancel`, hard 3-round cap, idempotency dedupe, `AtomicBool` cancellation, OpenAI-compatible tool-calling loop against `/api/ai/chat/completions`, same-origin Bearer image fetch with SSRF guard, and redacted chat reply posting with `asAgentSeatId` + `runnerTaskId`. |
| `src/cli_adapter.rs` | Generic external CLI adapter with argv-only execution, shell-wrapper rejection, sanitized environment whitelist, repo-root confinement, timeout/cancel and process-tree cleanup. |
| `src/preview.rs` | Native Preview + Editor engine: Markdown parse + heading outline, layout measurement and painting, syntax highlighting, and image decoding → native bitmap. |
| `src/native_io.rs` | Native file/folder pickers, clipboard screenshot paste and app-owned media temp cache helpers. |
| `src/client.rs` | Tokio background worker communicating with the UI via `std::sync::mpsc` (`ClientCommand` / `ClientEvent`): login/session restore/logout, projects, chat messages, agent seats, tasks, team members, documents, work roles, updates, and the authenticated `/ws` WebSocket with `runner:hello`, reconnect catch-up, event forwarding, and Runner dispatch. |
| `src/main.rs` | Native GTeam desktop app: persistent login + auto session restore, minimal sidebar, 群聊 / 待我拍板 tabs, chat feed + Runner task strip + composer, independent 「项目文档」 window (folder tree, search, Markdown/code preview + edit/save, image view, binary open, quote to chat), five-tab 「设置」 modal, four-step first-login tutorial, and GTeam branding/logo. |

## Build & Run

Requires Rust 1.89+ (edition 2024). The toolchain used for verification is rustc 1.100.1.

```bash
cd apps/desktop-cpui
PATH="/home/box/.cargo/bin:$PATH" cargo build
PATH="/home/box/.cargo/bin:$PATH" cargo run
```

On Windows the build embeds `../desktop/src-tauri/icons/icon.ico` and the `gteam.exe` version
metadata. `installer/gteam-setup.nsi` is the NSIS installer script and installs to
`%LOCALAPPDATA%\gteam` while preserving 0.3.8 WebView2 and keyring data on upgrade.

## Test

```bash
cd apps/desktop-cpui
PATH="/home/box/.cargo/bin:$PATH" cargo test
```

Tests cover:

- Protocol DTO de/serialization against server shapes.
- Settings persistence, legacy migration, canonical server URL normalization and keyring helpers.
- First-login tutorial auto-open rules and zero-plaintext-token MCP snippet generation.
- Sandbox confinement, symlink escape, sensitive file denylist, binary detection, grep, git rev validation and grant checks.
- Secret redaction patterns, SSRF attachment URL guard, read-only tool execution, round hard cap, idempotency dedupe and cancellation primitive.
- Markdown outline extraction, layout with headings/math/Mermaid/Rust code, syntax tokenization and minimal PNG decoding.
