# Agent Task Manager

**Unified control plane for local and remote AI coding agent tasks across CLIs and IDEs.**

Manage, inspect, continue, hand off, and switch models across **Claude Code**, **OpenAI Codex CLI**, **TRAE CLI**, **Antigravity (`agy`)**, **Gemini CLI**, **OpenCode**, **Aider**, **Cursor Agent**, **Cline / Roo Code**, **GitHub Copilot Chat**, and **Custom CLIs** — right inside VS Code, Cursor, Windsurf, TRAE, VSCodium, or VS Code Remote-SSH.

---

## Highlights / 核心特性

### 1. Multi-Agent Discovery & Sub-Agent Grouping
- Auto-discovers sessions across **10+ CLIs & IDEs** plus declarative `customAgents`.
- Automatically nests **Sub-Agent sessions** under their parent conversation.
- Clean sidebar with smart history folding (default **5 recent tasks per host**, older history collapsed into `More / History`, one-click hide history & per-task hide/restore).
- Optional **small-model auto title generation** so long/raw prompts get concise, readable titles.

### 2. Local + Remote SSH + Remote Daemon (Disconnect-Proof)
- **Zero-install SSH hosts**: Import hosts directly from `~/.ssh/config` (including `Include` globs and container `RemoteCommand` such as `docker exec -it <container> bash`).
- **SSH ControlMaster multiplexing** with automatic reconnect/retry for fast, reliable polling.
- **Persistent Background Sessions (`tmux` / `screen` / Python PTY)**:
  - Tasks started on remote SSH hosts run persistently in the remote background — **surviving VPN/SSH disconnects and VS Code Reload Window**.
  - Send **new messages / instructions** directly from the Task Detail Panel into a live running remote background session, or click **Attach Remote Terminal** anytime to jump into the live `tmux` view.
- **Remote-SSH Native Ready** (`extensionKind: ["workspace", "ui"]`): Install directly on remote Linux/Docker servers via VS Code Remote-SSH as well.
- **Standalone Remote Daemon (`@agent-hub/daemon`)**: Optional HTTP + WebSocket gateway with Bearer token authentication.

### 3. Cross-Agent Takeover, Cascading Model & Option Switching
- **Cascading Selectors**: Choose `Agent → Model Family → Reasoning Effort → Context / Mode / Sandbox` dynamically aligned with each CLI's native model catalog and config file (`~/.claude/settings.json`, `~/.codex/config.toml`, `~/.trae/traecli.toml`, `~/.gemini/antigravity-cli/settings.json`).
- **Cross-Agent Handoff**: Continue any task (e.g., a `traecli` or `cursor` session) directly with another CLI agent (e.g., `agy` or `claude`) using an auto-generated structured handoff bundle.
- **Smart New Task Wizard**: Choose target machine, working directory (local folder picker / recent remote dirs), frequency-sorted CLI agent, model, and initial prompt.

### 4. Rich Worklog & Built-in Multi-Format Document Preview
- Full **GitHub-Flavored Markdown** rendering in Conversation (headings, tables, code blocks, task lists, blockquotes) with automatic XML/metadata cleanup.
- **Clickable file links & Files drawer** (sortable by time/name, one-click **Reveal in File Manager**, right-click menu).
- **Remote large-file streaming (up to 250 MB)** over gzip-compressed SSH with local mtime cache.
- **Built-in Document Preview Panel** (no workspace-trust errors):
  - **HTML** (`.html`, `.htm`) interactive preview + Open in Browser
  - **Markdown** (`.md`, `.markdown`, `.mdx`)
  - **Data Tables** (`.csv`, `.tsv`) sortable & filterable
  - **Office** (`.docx`, `.xlsx`, `.pptx`) pure-Node preview + Open in Default App
  - **Media** (`.png`, `.jpg`, `.webp`, `.gif`, `.svg`, `.mp4`, `.webm`, `.mov`, `.mp3`, `.wav`, `.flac`)
  - **PDF**, **JSON / JSONL tree**, **XML**, **Diff / Patch**

### 5. Heterogeneous Multi-Vendor Machine Status Monitor
- Inspect **CPU, Memory, Disk, and GPU/NPU** across local and remote hosts in the sidebar and dedicated Monitor Panel.
- Supports **11 GPU/NPU vendors** (including heterogeneous multi-vendor nodes): **NVIDIA**, **Cambricon MLU (`cnmon`)**, **Huawei Ascend (`npu-smi`)**, **AMD ROCm**, **Apple Silicon**, **Intel XPU**, **Hygon DCU**, **Moore Threads**, **MetaX**, **Biren**, and **Enflame** (+ `lspci` fallback).

---

## Supported Agents

| Agent | Session Discovery | Resume / Continue | Model Switch | Native Config Sync |
| --- | :---: | :---: | :---: | :---: |
| Claude Code (`claude`) | ✅ | ✅ | ✅ | `~/.claude/settings.json` |
| OpenAI Codex CLI (`codex`) | ✅ | ✅ | ✅ | `~/.codex/config.toml` |
| TRAE CLI (`traecli`) | ✅ | ✅ | ✅ | `~/.trae/traecli.toml` |
| Antigravity (`agy`) | ✅ | ✅ | ✅ | `~/.gemini/antigravity-cli/settings.json` |
| Gemini CLI (`gemini`) | ✅ | ✅ | ✅ | `~/.gemini/settings.json` |
| OpenCode (`opencode`) | ✅ | ✅ | ✅ | — |
| Aider (`aider`) | ✅ | ✅ | ✅ | — |
| Cursor Agent | ✅ | Handoff | ✅ | — |
| Cline / Roo / Kilo Code | ✅ | Handoff | ✅ | — |
| GitHub Copilot Chat | ✅ | Handoff | ✅ | — |
| Custom CLI (`customAgents`) | ✅ | ✅ | ✅ | — |

---

## Quick Configuration

- **Add SSH Hosts**: Open the **Agent Tasks** Activity Bar → **Hosts & Connections** → click `+` (SSH) to multi-select hosts from `~/.ssh/config`.
- **Add Remote Daemon**: Click `+` (Cloud) in **Hosts & Connections** and enter URL + optional Bearer Token.
- **Customize Visible Tasks**: Set `agentTaskManager.defaultVisibleTasksPerGroup` (default `5`) or toggle **Hide Older History Tasks** in the view toolbar.
- **Custom CLI Agent**: Configure `agentTaskManager.customAgents` in `settings.json`.

## License

MIT
