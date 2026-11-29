# Antigravity Bridge — 后台 Antigravity CLI 实时进度、差异审阅与 `/gemini` 技能

[![CI](https://github.com/MusingZone/antigravity-vscode-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MusingZone/antigravity-vscode-bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/MusingZone/antigravity-vscode-bridge?include_prereleases)](https://github.com/MusingZone/antigravity-vscode-bridge/releases)
[![VS Code](https://img.shields.io/badge/VS%20Code-%E2%89%A51.100.0-007ACC)](https://code.visualstudio.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.md) | **简体中文**

**一键启动或实时跟踪后台 Antigravity CLI 编程任务，并在保留前逐文件审阅每一次改动。** Antigravity Bridge（扩展 ID `local.antigravity-bridge`）是一款基于 **100% VS Code Stable API**、零运行时第三方依赖、内置英文默认与简体中文界面的**非官方** VS Code 配套扩展。现已内置 **`/gemini` Agent Skill**、**便携式零依赖 Node.js 运行器**、**内置纯 Node.js SHA-256 校验撤销（无需 Python）**、按运行隔离的 **实时进度面板**、活动栏 **运行记录** 监控、编辑器行内 **基线差异条（QuickDiff）** 与严格按工作区归属的**静默结束提示**。

- **标准 `/gemini` 聊天调用（告别 `@Gem` 误触文件联想）**：通过官方稳定的 `contributes.chatSkills` 贡献 `/gemini` 技能；在 VS Code 编辑器聊天框（≥ 1.109）输入 `/gem` 即可准确补全为 `/gemini`，不再落入 Copilot Agent Host 的 `@` 文件模糊匹配。
- **开箱即用、不依赖私有本地脚本**：内置零依赖便携运行器（`skills/gemini/scripts/agy-bridge-runner.mjs`）与纯 Node.js SHA-256 校验撤销。仅需本机已安装并登录外部 Google Antigravity CLI（`agy`）即可运行任务，无需私有技能目录、Python 脚本或企业账号；同时也继续完全兼容任何遵循[运行目录协议](docs/RUN-DIRECTORY-PROTOCOL.md)的外部运行器。
- **绝不抢夺焦点 & 多窗口静默归属**：自动打开的实时进度面板在活动编辑器侧栏展示、不抢夺输入焦点；仅发起任务的窗口显示状态栏活动与结束提示，常规完成仅在状态栏短暂闪现。

> **前置条件 — 执行任务需外部 Antigravity CLI（`agy`）**：本扩展不打包 Google 的 `agy` CLI 二进制，也**绝不静默改用其他模型**。监控、实时进度、差异审阅与内置 SHA-256 撤销对任何符合协议的运行目录开箱即用；通过 `/gemini` 或 **Antigravity: 使用 Antigravity CLI 运行任务** 启动新任务需本机已安装并登录 `agy` CLI（可执行 **Antigravity: 检查环境（Doctor）** 一键检测）。本项目为非官方社区工具，与 Google 及 Microsoft 官方无任何关联，也未获其背书。下方截图由真实实时进度面板配合虚构演示数据生成（[`scripts/screenshots.js`](scripts/screenshots.js)）。

| 实时进度面板（运行中） | 运行结束与模型降档警告横幅 |
| :---: | :---: |
| <picture><img src="docs/images/live-progress-running-zh.png" alt="实时进度面板展示运行中任务、工具时间线、可点击文件路径与心跳状态条" width="420"></picture> | <picture><img src="docs/images/live-progress-done-zh.png" alt="实时进度面板展示运行结束状态、模型降档警告横幅与收尾操作按钮" width="420"></picture> |

## 快速开始

1. **安装 VSIX**：从 [Releases](https://github.com/MusingZone/antigravity-vscode-bridge/releases) 下载 `antigravity-bridge-<version>.vsix`（或按下方步骤从源码打包）并执行：
   ```bash
   code --install-extension antigravity-bridge-<version>.vsix
   ```
   随后在 VS Code 中执行 **Developer: Reload Window** 使扩展生效。
2. **检查本机环境**：按 `Ctrl+Shift+P` / `⌘⇧P` 运行 **Antigravity: 检查环境（Doctor）**。若 `agy` 不在 `PATH` 或标准安装目录中，可在 VS Code 设置 `antigravityBridge.cliPath` 供扩展命令使用，并设置环境变量 `AGY_EXE`（或将 `agy` 加入 `PATH`）使 `/gemini` 终端运行同样可找到。
3. **三种受支持的启动方式**：
   - **VS Code 编辑器聊天视图（≥ 1.109）**：直接输入 `/gemini <你的任务>`（输入 `/gem` 即可准确补全，不会触发 `@` 文件联想）。
   - **VS Code Agents 窗口或终端 GitHub Copilot CLI**：先运行一次 **Antigravity: 导出 /gemini 技能到 Agents 窗口与 CLI…**，将独立的 `SKILL.md` 与便携运行器导出到 `~/.copilot/skills/gemini/` 或 `.github/skills/gemini/`，之后直接输入 `/gemini <你的任务>`。
   - **无需 Copilot Chat（任何 VS Code ≥ 1.100）**：直接通过命令面板或 **Antigravity → 运行记录** 视图运行 **Antigravity: 使用 Antigravity CLI 运行任务…**。
4. **监控与审阅改动**：在编辑器侧栏查看 **实时进度**，随后在 **源代码管理 → Antigravity 变更** 中逐文件对比并执行 **保留** 或 **撤销**。

## 支持的聊天与执行入口

为什么使用 `/gemini` 而不是 `@Gemini`？在当前 VS Code Chat 使用的 **Copilot harness / Agent Host（`copilotcli`）** 中，旧版 `contributes.chatParticipants`（`@participant`）已被弃用且不受支持（VS Code 已将扩展聊天参与者标记为需迁移至受支持的自定义机制），Agent Host 也不加载 `*.prompt.md` 提示文件。因此输入 `@Gem` 会触发 `@` 文件/上下文模糊匹配并高亮无关文件。使用官方稳定的 **Agent Skills（`contributes.chatSkills`）** 可直接接入 `/` 斜杠菜单，彻底避开 `@` 文件联想冲突。

| 入口场景 | 调用方式 | 支持状态 | 说明与前提 |
| --- | --- | :---: | --- |
| **VS Code 编辑器聊天（Copilot harness / Agent Host，≥ 1.109）** | `/gemini <任务>` | 原生支持 | 通过 `contributes.chatSkills` 内置贡献（`disable-model-invocation: true`，仅显式 `/gemini` 生效）。输入 `/gem` 准确补全；此宿主公共 API 不支持 `@Gem` 补全。 |
| **VS Code 编辑器聊天（旧版 Local harness，≥ 1.109）** | `/gemini <任务>` | 原生支持 | 通过 `contributes.chatSkills` 支持。扩展不再贡献已弃用的 `@participant`。 |
| **VS Code Agents / Sessions 独立窗口** | `/gemini <任务>` | 导出后支持 | VS Code 内置白名单限制第三方扩展在 Agents 窗口中加载。运行一次 **Antigravity: 导出 /gemini 技能…** 到 `~/.copilot/skills/gemini/` 或 `.github/skills/gemini/` 即可使用。 |
| **终端 GitHub Copilot CLI（`copilot`）** | `/gemini <任务>` | 导出后支持 | 导出技能后由 Copilot CLI 直接加载（Copilot CLI 中 `@` 专用于文件引用）。 |
| **命令面板 / 运行记录视图（无需 Copilot）** | **Antigravity: 使用 Antigravity CLI 运行任务…** | 原生支持（≥ 1.100） | 交互式选择工作区、任务描述与权限模式（`plan`、`accept-edits` 或 `agy` 默认），直接调用内置运行器。 |
| **外部 / 自定义运行器** | 运行目录协议 | 原生支持（≥ 1.100） | 任何按 [docs/RUN-DIRECTORY-PROTOCOL.md](docs/RUN-DIRECTORY-PROTOCOL.md) 写入运行目录的脚本均可直接使用实时进度、差异审阅与内置 SHA-256 撤销。 |

> **绝不静默降级或绕过权限**：`/gemini` 与 **使用 Antigravity CLI 运行任务** 均会先检查 `agy` 可用性，缺失或失败时直接报告精确错误（`AGY_CLI_NOT_FOUND` / `auth_required` / `blocked`），绝不静默改用 Copilot 模型代劳，也绝不默认传递 `--dangerously-skip-permissions`。

## 界面总览

| 界面模块 | 位置 | 核心能力 |
| --- | --- | --- |
| **实时进度面板** | 编辑器侧栏分列 | 展示任务标题、状态徽章（`运行中`、`已完成`、`完成（有警告）`、`失败`、`已取消`）、模型与请求模型说明、实时耗时、步数 / 工具 / Token / 变更指标、可点击直达的文件路径、`×N` 连续重复折叠、分类筛选（`全部` / `工具` / `思考` / `错误/警告`）、`自动滚动：开` 开关及快捷按钮（`任务书`、`打开回复`、`审阅变更`、`运行目录`、`取消运行`）。 |
| **运行记录视图** | 左侧活动栏 → **Antigravity** → **运行记录** | 按启动时间倒序展示最近 40 次运行的可读状态文字、活跃/待审阅角标、顶部启动任务与环境检查/导出菜单、行内操作（`显示实时进度`、`审阅本次变更`、`打开任务书`、经核验的 `取消运行`）、悬停提示中的完整警告码与可展开产物/警告节点。 |
| **Antigravity 变更** | 左侧活动栏 → **源代码管理** → **Antigravity 变更** | 按 `修改`、`新增`、`删除` 分组展示改动，提供编辑器行内基线差异条（QuickDiff）、单文件与多文件对比、**保留文件变更 / 保留全部变更**及内置 SHA-256 校验保护的 **撤销文件变更 / 撤销全部变更**。 |
| **状态栏（`AGY`）** | 窗口左下角状态栏 | 仅在归属窗口展示：运行中实时动画 + 耗时 + 当前活动、空闲时 `AGY：N 处变更`、常规完成 8 秒静默提示，以及检测到已安装新版 VSIX 时的非模态点击重载提示；悬停提示展示完整 **Antigravity Bridge** 详情。 |

## 运行结束通知

默认模式（`antigravityBridge.notifications.onRunFinished = "problems"`）仅在归属窗口生效：常规完成与用户取消只在状态栏短暂提示 8 秒，出错或出现可操作警告（如模型降档、权限模式不符）时弹出经跨窗口/跨重载去重且自动合并的通知。五层防护机制与完整警告码清单见 [docs/ARCHITECTURE.md#finish-notification-policy](docs/ARCHITECTURE.md#finish-notification-policy)（英文）。

## 安装方式（VSIX）

为保证已安装扩展 ID（`local.antigravity-bridge`）与本地状态平滑升级，`package.json` 保持 `"publisher": "local"`，可通过 GitHub Releases `.vsix` 或本地源码打包安装：

### 方式一：从 GitHub Releases 下载安装

从 [Releases](https://github.com/MusingZone/antigravity-vscode-bridge/releases) 下载 `antigravity-bridge-<version>.vsix` 后执行：

```bash
code --install-extension antigravity-bridge-<version>.vsix
```

### 方式二：从源码编译打包

环境要求：**Node.js 22 LTS+** 与 **VS Code ≥ 1.100.0**（使用扩展内置 `/gemini` 技能需 **VS Code ≥ 1.109.0**）。

```bash
git clone https://github.com/MusingZone/antigravity-vscode-bridge.git
cd antigravity-vscode-bridge
npm ci
npm test
npm run package
code --install-extension dist/antigravity-bridge-<version>.vsix
```

升级覆盖安装后，在已打开的 VS Code 窗口执行 **Developer: Reload Window**（或点击左下角状态栏出现的 `$(sync) AGY <旧版>→<新版>` 提示）即可启用新版本。

## 保留与撤销的安全边界

| 操作 | 行为与安全保护 |
| --- | --- |
| **保留文件变更 / 保留全部变更** | 将单文件（或本次运行全部文件）标记为已审阅并保存在 VS Code `globalState`（最多保留最近 100 次运行），从 **Antigravity 变更** 与编辑器差异条中收起。**绝不修改磁盘文件**，随时可通过 **Antigravity: 重新显示已保留的文件** 恢复查看。 |
| **撤销文件变更 / 撤销全部变更** | 默认执行**扩展内置的纯 Node.js 全量预检 SHA-256 校验撤销**（无需 Python 或外部脚本）；若在 `antigravityBridge.runnerScriptPath` 中显式配置了外部脚本则调用该脚本。若任意目标文件在运行后被人工修改或重建，或存在符号链接/路径穿越，撤销会整体拒绝修改任何文件并提供一键 **打开对比**。任务运行中禁用撤销。 |

## 配置项

| 设置键 | 类型 | 默认值 | 作用域 | 说明 |
| --- | --- | --- | --- | --- |
| `antigravityBridge.cliPath` | `string` | `""` | `machine` | 外部 Google Antigravity CLI（`agy` / `agy.exe`）的可选路径，供 VS Code 命令（`运行任务`/`检查环境`）使用。留空时自动按 `AGY_EXE`、`PATH` 与标准用户安装位置查找；`/gemini` 终端运行按 `AGY_EXE`、`PATH`、标准位置或 `--cli-path` 查找。 |
| `antigravityBridge.defaultModel` | `string` | `""` | `application` | 通过 **Antigravity: 使用 Antigravity CLI 运行任务** 启动时传递给 `agy --model` 的可选模型名。留空使用本地 `agy` CLI 默认模型。 |
| `antigravityBridge.liveProgress.autoOpen` | `boolean` | `true` | `application` | 当前窗口工作区启动新任务时，自动在侧栏打开实时进度面板（不抢夺焦点、不切换活动标签页）。未显式配置时自动兼容读取已弃用的 `antigravity.liveProgress.autoOpen`。 |
| `antigravityBridge.runsDir` | `string` | `""` | `machine` | Antigravity 变更与运行监控视图监听的运行根目录。留空时优先读取 `AGY_RUN_RUNS_DIR`，否则使用平台默认路径（Windows：`%LOCALAPPDATA%\agy-run\runs`、macOS：`~/Library/Application Support/agy-run/runs`、Linux：`${XDG_STATE_HOME:-~/.local/state}/agy-run/runs`），支持 `%ENV%` 与 `~` 展开。 |
| `antigravityBridge.runnerScriptPath` | `string` | `""` | `machine` | 可选的自定义 `revert` 脚本覆盖路径（`revert <run_dir> [--file ...] --yes --json`）。留空时默认使用内置纯 Node.js SHA-256 校验撤销。 |
| `antigravityBridge.notifications.onRunFinished` | `"problems" \| "always" \| "never"` | `"problems"` | `application` | 控制归属窗口内的运行结束通知策略（忽略启动前历史任务；兼容旧布尔值 `true`→`problems`、`false`→`never`）。 |

## 命令一览

打开命令面板（`Ctrl+Shift+P` / `⌘⇧P`）输入 `Antigravity`：

| 命令 | 说明 |
| --- | --- |
| **Antigravity: 使用 Antigravity CLI 运行任务…** | 选择工作区、任务描述与权限模式，通过内置便携运行器启动本地 `agy` |
| **Antigravity: 检查环境（Doctor）** | 检查 `agy` CLI 路径与版本、运行目录、撤销模式与 `/gemini` 技能状态 |
| **Antigravity: 导出 /gemini 技能到 Agents 窗口与 CLI…** | 将独立 `SKILL.md` 与运行器导出至 `~/.copilot/skills/gemini/` 或 `.github/skills/gemini/`（覆盖前需确认） |
| **Antigravity: 显示实时进度** | 打开或聚焦指定运行专属的实时进度面板 |
| **Antigravity: 聚焦运行监控** | 刷新并聚焦左侧活动栏 **运行记录** 视图 |
| **Antigravity: 刷新运行列表** | 立即重新扫描运行目录并同步变更状态 |
| **Antigravity: 审阅全部变更** | 在原生多文件对比视图中打开当前运行的全部未确认变更 |
| **Antigravity: 审阅本次变更** | 在源代码管理中选中指定运行并打开多文件对比视图 |
| **Antigravity: 在源代码管理中查看变更** | 将指定运行的变更加载到 **Antigravity 变更** 视图 |
| **Antigravity: 打开基线对比** | 打开单个文件相对于运行前基线的对比视图 |
| **Antigravity: 打开文件** | 按编辑器关联打开变更后的工作区文件 |
| **Antigravity: 保留文件变更** / **保留全部变更** | 标记单文件或全部改动为已审阅并从待审阅列表中收起（不改磁盘文件） |
| **Antigravity: 撤销文件变更** / **撤销全部变更** | 经全量 SHA-256 校验后恢复单文件或整次运行改动 |
| **Antigravity: 重新显示已保留的文件** | 在视图中重新显示当前运行已保留的文件 |
| **Antigravity: 打开任务书** / **打开运行回复** | 打开 `brief-full.md` / `brief.md` 或 `response.md`（遵循 Markdown 预览关联） |
| **Antigravity: 打开运行目录** | 在系统文件管理器中定位该次运行目录 |
| **Antigravity: 显示输出** | 打开 `Antigravity Progress` 输出通道 |
| **Antigravity: 取消运行** | 核实进程 PID 与启动时间归属一致后写入 `cancel.json` 并安全终止进程树 |

<details>
<summary><b>命令 ID（供自定义快捷键绑定）</b></summary>

`antigravity.runTask`、`antigravity.checkSetup`、`antigravity.exportSkill`、`antigravity.showLiveProgress`、`antigravity.focusMonitor`、`antigravity.refreshRuns`、`antigravity.openAllChanges`、`antigravity.openRunChanges`、`antigravity.selectRunChanges`、`antigravity.openFileDiff`、`antigravity.openChangedFile`、`antigravity.keepFile`、`antigravity.keepAll`、`antigravity.undoFile`、`antigravity.undoAll`、`antigravity.restoreDismissedChanges`、`antigravity.openBrief`、`antigravity.openResponse`、`antigravity.openRunDir`、`antigravity.showOutput`、`antigravity.cancelRun`。

</details>

## 限制与已知边界

- **启动任务需另行安装并登录外部 `agy` CLI**：监控、实时进度、差异审阅与内置 SHA-256 撤销无需外部 CLI 或 Python；使用 `/gemini` 或 **使用 Antigravity CLI 运行任务** 需本机已安装并认证 Google Antigravity CLI（`agy`）。
- **Copilot harness / Agent Host 不支持 `@Gemini` 补全**：VS Code 公共稳定扩展 API 不支持在该宿主注册 `@` 聊天参与者或拦截 `@` 补全框，请使用 `/gemini`。
- **Agents 窗口与终端 Copilot CLI 需先导出一次技能**：因 VS Code Agents 窗口仅加载内置白名单扩展（终端 Copilot CLI 不加载 VS Code 扩展），在这些入口使用 `/gemini` 前请执行一次 **Antigravity: 导出 /gemini 技能到 Agents 窗口与 CLI…**。
- **`取消运行` 进程归属校验面向 Windows**：进程归属校验在 Windows 上通过 `Win32_Process` 核验命令行与创建时间窗口；在 macOS / Linux 上，监控、实时进度、差异审阅、内置撤销与任务启动均可正常使用，UI 取消按钮保持禁用（向运行目录写入 `cancel.json` 仍可协作取消内置运行器）。
- **仅限受信任本地工作区**：基于安全边界声明，扩展不在不受信任工作区或虚拟工作区中激活。

## 相关文档

- [docs/RUN-DIRECTORY-PROTOCOL.md](docs/RUN-DIRECTORY-PROTOCOL.md) — 运行目录文件结构、JSON 字段定义、状态/告警码、`origin_cwd` 路由、内置运行器与 `revert` 契约（英文）。
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 模块职责、数据流图、面板复用注册表、树视图差异刷新与五层通知防护设计（英文）。
- [CONTRIBUTING.md](CONTRIBUTING.md) — 本地开发环境、隔离单元测试（`npm test`）与代码规范（英文）。
- [SECURITY.md](SECURITY.md) — 工作区信任边界、安全默认参数、Webview Nonce CSP、SHA-256 回退保护与进程核验说明（英文）。
- [RELEASING.md](RELEASING.md) 与 [CHANGELOG.md](CHANGELOG.md) — 发版检查清单与版本变更记录（英文）。

## 许可证

[MIT](LICENSE) © 2026 MusingZone。
