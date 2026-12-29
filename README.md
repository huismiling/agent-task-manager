# Agent Task Manager (VS Code / Open VSX Extension + Remote Daemon)

A unified extension for discovering, monitoring, continuing, handing off, and switching models across **local and remote AI coding agents** — covering CLI agents, IDE agents, and custom declarative CLIs.

Compatible with **VS Code**, **Cursor**, **Windsurf**, **TRAE**, **VSCodium**, **code-server**, and **VS Code Remote-SSH**.

## Features

- **10+ CLI & IDE Adapters (Pluggable Architecture)**
  - **CLI Suite**: Claude Code (`~/.claude/projects`), OpenAI Codex CLI (`~/.codex/sessions`), TRAE CLI (`~/.trae/cli/sessions`), Antigravity (`~/.gemini/antigravity*/brain`), Gemini CLI (`~/.gemini/tmp/*/chats`)
  - **Open-Source CLIs**: OpenCode (`~/.local/share/opencode/storage`), Aider (`.aider.chat.history.md`)
  - **IDE Agents**: Cursor Agent, Cline / Roo Code / Kilo Code, GitHub Copilot Chat
  - **Custom CLI Agents**: Declaratively register internal/custom CLIs via `agentTaskManager.customAgents`
- **Sub-Agent Hierarchy & Clean Task Sidebar**
  - Nests sub-agent sessions under their parent conversation
  - Shows 5 recent tasks per machine by default with collapsed `More / History`, one-click hide history, and per-task hide/restore
  - Small-model automatic title generation for concise, clean task titles
- **Local + SSH + Remote Daemon — Disconnect-Proof**
  - Zero-install SSH integration reading `~/.ssh/config` (including `Include` globs and container `RemoteCommand` like `docker exec -it <container> bash`)
  - SSH ControlMaster multiplexing with automatic transient-error retry
  - Persistent background sessions on remote hosts (`tmux` / `screen` / Python PTY) that survive SSH/VPN disconnects and VS Code Reload Window, with live instruction injection directly from the panel
  - Optional standalone `@agent-hub/daemon` (HTTP + WebSocket gateway with Bearer auth)
- **Cross-Agent Takeover & Cascading Model Options**
  - Dynamic `Agent → Model Family → Reasoning Effort → Context / Mode / Sandbox` selectors synced with native CLI configs
  - Cross-agent / cross-host handoff between any CLI, IDE, or machine
  - Smart New Task wizard: choose machine, directory, usage-frequency-sorted agent, model, and prompt
- **Rich Worklog & Built-in Multi-Format Preview (Up to 250 MB Remote Streaming)**
  - Full GFM Markdown rendering in Conversation with automatic XML/metadata cleanup
  - Clickable file links & time-sortable Files drawer with **Reveal in File Manager**
  - Built-in preview for HTML, Markdown, CSV/TSV, DOCX/XLSX/PPTX, PDF, JSON/JSONL, XML, Diff, Images/SVG, and Video/Audio (`.mp4`, `.webm`, `.mp3`, `.wav`, etc.)
- **Heterogeneous Multi-Vendor Machine Status Monitor**
  - Real-time CPU, Memory, Disk, and GPU/NPU telemetry across 11 vendors: NVIDIA, Cambricon MLU (`cnmon`), Huawei Ascend (`npu-smi`), AMD ROCm, Apple Silicon, Intel XPU, Hygon DCU, Moore Threads, MetaX, Biren, Enflame (+ `lspci` fallback)

## Project Structure

```text
agent-task-manager/
├── packages/
│   ├── core/        # @agent-hub/core — adapters, handoff, remote sessions, GPU metrics, doc parsers (zero vscode dep)
│   ├── daemon/      # @agent-hub/daemon — standalone HTTP + WebSocket remote agent gateway
│   └── extension/   # agent-task-manager — VS Code / Open VSX extension, TreeViews, Webview UI
├── scripts/
│   └── publish.mjs  # One-command preflight, build, test, VSIX package & Open VSX / GitHub publish helper
├── .github/
│   └── workflows/release.yml  # Auto-publish to Open VSX & GitHub Releases on v* tags
└── tests/           # 29 unit & end-to-end tests
```

## Development & Build

```bash
npm install
npm run build
npm run typecheck
npm test
```

Package VSIX:

```bash
npm run package:vsix
```

Install locally:

```bash
code --install-extension packages/extension/agent-task-manager-0.1.0.vsix --force
```

## Publishing to Community (Open VSX & GitHub Releases)

See [PUBLISH.md](./PUBLISH.md) for the complete step-by-step release guide, or run:

```bash
OVSX_PAT="<your-open-vsx-token>" node scripts/publish.mjs \
  --publisher "<your-open-vsx-namespace>" \
  --repo "<your-github-user>/agent-task-manager" \
  --publish-ovsx
```

## License

MIT — see [LICENSE](./LICENSE).
