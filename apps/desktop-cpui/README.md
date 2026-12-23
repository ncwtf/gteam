# GTeam v0.6 CPUI Native Client (Phase 1 PoC)

A standalone native desktop client PoC for GTeam built with [CPUI](https://cpui.io) 0.4.3,
rendered entirely on the CPU, and powered by the [Winc](https://github.com/DEEIX-AI/Winc)
preview/typesetting/syntax crates. Licensed under GPL-3.0-or-later (see `LICENSE`).

This crate is completely standalone: its `Cargo.toml` declares its own `[workspace]` and has
zero path dependencies on anything outside `apps/desktop-cpui`.

## Architecture

| Module | Responsibility |
| --- | --- |
| `src/protocol.rs` | Native Rust DTOs for the M1-0 server REST & WebSocket contracts (`LoginResponse`, `Project`, `ChatMessage`, `AgentSeat`, `RunnerTask`, `WsServerEvent`, `RunnerTaskAssignedPayload`, `RunnerCancelPayload`, …). |
| `src/runner_sandbox.rs` | Pure-Rust read-only sandbox (no Tauri): `runner_list_files`, `runner_read_file`, `runner_grep`, `runner_git_log_diff`. Enforces repo-root confinement, symlink escape rejection, sensitive path denylist, binary detection and git rev validation. |
| `src/runner_engine.rs` | Built-in read-only Agent Runner: secret redaction, `AgentRunnerEngine` handling `runner:task_assigned` / `runner:cancel`, hard 3-round cap, idempotency dedupe, `AtomicBool` cancellation, OpenAI-compatible tool-calling loop against `/api/ai/chat/completions`, same-origin Bearer image fetch with SSRF guard, and redacted chat reply posting with `asAgentSeatId` + `runnerTaskId`. |
| `src/preview.rs` | Winc-powered Preview + Editor engine: Markdown parse + heading outline, `winc_typeset` layout (`Cx` / `LaidBlock` / `Memo` / `Colors`) measured through an offscreen `cpui_render::Renderer` and painted onto `cpui::Painter` canvas items, `winc_syntax` code highlighting, and `winc_preview::image::decode_bytes` → `cpui::Bitmap::from_rgba`. |
| `src/client.rs` | Tokio background worker communicating with the UI via `std::sync::mpsc` (`ClientCommand` / `ClientEvent`): login, projects, chat messages, agent seats, task cancel, and the authenticated `/ws` WebSocket with `runner:hello`, event forwarding, and Runner dispatch. |
| `src/main.rs` | Native CPUI app: login form + Offline Preview Demo mode, authenticated workspace with sidebar (projects, Agent seat presence, local repo binding), 3-view tabs (群聊 / 待我拍板·产出 / 预览与编辑), chat feed + active Runner task strip + composer, and the Winc split/preview/edit Markdown editor with clickable outline, code and image preview. |

## Build & Run

Requires Rust 1.89+ (edition 2024). The toolchain used for verification is rustc 1.100.1.

```bash
cd apps/desktop-cpui
PATH="/home/box/.cargo/bin:$PATH" cargo build
PATH="/home/box/.cargo/bin:$PATH" cargo run
```

## Test

```bash
cd apps/desktop-cpui
PATH="/home/box/.cargo/bin:$PATH" cargo test
```

Tests cover:

- Protocol DTO de/serialization against server shapes.
- Sandbox confinement, symlink escape, sensitive file denylist, binary detection, grep, git rev validation and grant checks.
- Secret redaction patterns, SSRF attachment URL guard, read-only tool execution, round hard cap, idempotency dedupe and cancellation primitive.
- Markdown outline extraction, `winc_typeset` layout with headings/math/Mermaid/Rust code, `winc_syntax` Rust tokenization and minimal PNG decoding via `winc_preview::image::decode_bytes`.

## Offline Preview Demo

Click **离线预览演示（无需服务器）** on the login screen to immediately open the Winc
Preview + Editor tab. It ships with a built-in Markdown sample containing headings, inline and
block math, a Mermaid diagram and a Rust code block. Edit the source textarea to see live
typeset updates, click outline entries to jump, or load a local Markdown/code/image file by
absolute path.
