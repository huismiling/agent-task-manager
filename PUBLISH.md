# 社区发布指南（Open VSX + GitHub Releases）

本仓库已按 Open VSX 社区商店（Cursor / Windsurf / TRAE / VSCodium / code-server 通用）与 GitHub Releases 规范完成打包、图标、文档和自动化配置。

---

## 第一步：准备 Open VSX Namespace 和 Token

1. 打开 [https://open-vsx.org](https://open-vsx.org) 并使用 **GitHub 账号登录**。
2. 点击右上角头像 → **Settings**：
   - 完成 **Eclipse ECA (Publisher Agreement)** 协议签署（首次发布必须，在线勾选即可）。
   - 在 **Access Tokens** 中点击 **Generate New Token**，复制保存为 `OVSX_PAT`。
3. 确定你的 **Publisher Namespace**（通常直接使用你的 GitHub 用户名，例如 `zhangxiao`）：
   - 首次发布前创建命名空间（只需执行一次）：
     ```bash
     npx -y ovsx create-namespace <你的Namespace> -p "<你的OVSX_PAT>"
     ```

---

## 第二步：推送代码到 GitHub 仓库

在 GitHub 新建一个公开仓库（例如 `https://github.com/<你的GitHub用户名>/agent-task-manager`），然后在本机执行：

```bash
cd /Users/zhangxiao/agent-task-manager

# 更新 publisher 和仓库地址并校验打包
node scripts/publish.mjs \
  --publisher "<你的Namespace>" \
  --repo "<你的GitHub用户名>/agent-task-manager"

# 提交并推送到 GitHub
git add -A
git commit -m "chore: prepare v0.1.0 community release"
git branch -M main
git remote add origin https://github.com/<你的GitHub用户名>/agent-task-manager.git
git push -u origin main
```

---

## 第三步：发布（两种方式任选其一）

### 方式 A：本地一键发布到 Open VSX

```bash
cd /Users/zhangxiao/agent-task-manager
OVSX_PAT="<你的OVSX_PAT>" node scripts/publish.mjs --publish-ovsx
```

发布成功后，在以下页面即可搜到并安装：
`https://open-vsx.org/extension/<你的Namespace>/agent-task-manager`

### 方式 B：GitHub Actions 自动发布（推荐后续发版使用）

1. 在 GitHub 仓库页面进入 **Settings → Secrets and variables → Actions → New repository secret**。
2. 添加 Secret：
   - Name: `OVSX_PAT`
   - Value: 你的 Open VSX Access Token
3. 打标签并推送即可自动跑测试、构建 `.vsix`、发布 Open VSX 并创建 GitHub Release：
   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```

---

## 社区用户安装方式

- **Cursor / Windsurf / TRAE / VSCodium / code-server**：在扩展市场直接搜索 **`Agent Task Manager`** 安装。
- **VS Code 桌面版 / Remote-SSH**：从 GitHub Releases 下载 `.vsix`，在扩展视图选择 **Install from VSIX...**，或执行：
  ```bash
  code --install-extension agent-task-manager-0.1.0.vsix
  ```
