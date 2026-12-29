# Changelog

## [0.1.0] - 2026-12-29

Initial community release of **Agent Task Manager**.

### Added
- **Multi-Agent Adapters**: Claude Code, OpenAI Codex CLI, TRAE CLI, Antigravity (`agy`), Gemini CLI, OpenCode, Aider, Cursor Agent, Cline/Roo/Kilo Code, GitHub Copilot Chat, and declarative Custom CLIs.
- **Sub-Agent Hierarchy & Smart History Folding**: Nest sub-agents under parent conversations; show 5 recent tasks per host by default with collapsed `More / History`, hide-history toggle, and per-task hide/restore.
- **Local, SSH & Remote Daemon Hosts**:
  - Multi-select SSH host import from `~/.ssh/config` (with `Include` and `docker exec` / `podman` / `kubectl` `RemoteCommand` support).
  - SSH ControlMaster connection multiplexing and automatic retry on transient timeouts.
  - Persistent remote background sessions (`tmux` / `screen` / Python PTY) that survive SSH disconnects and accept live follow-up instructions directly from the panel.
  - Reload-proof local persistent terminals (`tmux` / `screen`) and detached headless runs.
  - Remote-SSH host installation support (`extensionKind: ["workspace", "ui"]`).
- **Cascading Model & Option Controls + Cross-Agent Handoff**:
  - `Agent → Model Family → Effort → Context / Mode / Sandbox` selectors synced with native CLI configs.
  - Cross-agent / cross-host takeover and smart new task wizard (host, directory, usage-frequency-sorted agents, model, prompt).
  - Small-model automatic task title generation with clean ephemeral session handling.
- **Rich Worklog & Built-in Multi-Format Preview**:
  - Full GFM Markdown rendering in Conversation with internal XML/metadata tag cleanup.
  - Clickable file links, time-sortable Files drawer, Reveal in File Manager, and gzip-streamed remote file fetching up to 250 MB.
  - Built-in preview for HTML, Markdown, CSV/TSV, DOCX/XLSX/PPTX, PDF, JSON/JSONL, XML, Diff, Images/SVG, and Video/Audio.
- **Multi-Vendor Machine Status Monitor**:
  - CPU, Memory, Disk, and 11 GPU/NPU vendors (NVIDIA, Cambricon MLU, Huawei Ascend, AMD ROCm, Apple Silicon, Intel XPU, Hygon DCU, Moore Threads, MetaX, Biren, Enflame) with heterogeneous multi-vendor grouping.
