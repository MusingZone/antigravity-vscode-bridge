# Antigravity Bridge — 后台 AI 任务实时进度与改动审阅

[![CI](https://github.com/MusingZone/antigravity-vscode-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MusingZone/antigravity-vscode-bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/MusingZone/antigravity-vscode-bridge?include_prereleases)](https://github.com/MusingZone/antigravity-vscode-bridge/releases)
[![VS Code](https://img.shields.io/badge/VS%20Code-%E2%89%A51.100.0-007ACC)](https://code.visualstudio.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.md) | **简体中文**

**实时跟踪后台 AI 编程任务进度，并在保留前逐文件审阅每一次改动。** Antigravity Bridge（扩展 ID `local.antigravity-bridge`）是一款**非官方** VS Code 配套扩展，监听外部 Antigravity CLI 运行脚本（或任何遵循[运行目录协议](docs/RUN-DIRECTORY-PROTOCOL.md)的自定义运行器）写入的本地运行目录，基于 **100% VS Code Stable API**（零运行时第三方依赖，内置英文默认与简体中文界面）提供按运行隔离的 **实时进度面板**、活动栏 **运行记录** 视图、编辑器行内 **基线差异条（QuickDiff）**、经 SHA-256 校验的 **保留/撤销审阅**，以及严格按工作区归属的**静默结束提示**。

- **绝不抢夺编辑焦点**：自动打开的实时进度面板在活动编辑器侧栏展示，不抢夺输入焦点、不切走当前标签页，并在原地复用已结束面板而绝不覆盖运行中任务。
- **运行中与结束后全链路差异审阅**：任务执行期间与完成后均可实时查看新增、修改、删除文件，支持编辑器行内差异条、多文件对比、无损保留与经 SHA-256 校验的安全撤销。
- **多窗口严格归属与默认静默**：仅发起该任务的 VS Code 窗口自动打开进度面板、显示状态栏活动或发送结束提示；常规完成仅在状态栏短暂闪现，异常与可操作警告自动去重并合并弹窗。

> **重要提示 — 需搭配外部运行器使用**：本扩展仅负责监控与改动审阅，**不包含 CLI 运行脚本**（未打包 `agy_run.py`）。若没有兼容运行器向监听目录写入运行记录，**运行记录**视图会保持为空。请按 [docs/RUN-DIRECTORY-PROTOCOL.md](docs/RUN-DIRECTORY-PROTOCOL.md)（英文）接入已有或自定义运行器。本项目为非官方社区工具，与 Google 及 Microsoft 官方无任何关联，也未获其背书。下方截图由真实实时进度面板配合虚构演示数据生成（[`scripts/screenshots.js`](scripts/screenshots.js)）。

| 实时进度面板（运行中） | 运行结束与模型降档警告横幅 |
| :---: | :---: |
| <picture><img src="docs/images/live-progress-running-zh.png" alt="实时进度面板展示运行中任务、工具时间线、可点击文件路径与心跳状态条" width="420"></picture> | <picture><img src="docs/images/live-progress-done-zh.png" alt="实时进度面板展示运行结束状态、模型降档警告横幅与收尾操作按钮" width="420"></picture> |

## 快速开始

1. **安装 VSIX**：从 [Releases](https://github.com/MusingZone/antigravity-vscode-bridge/releases) 下载 `antigravity-bridge-<version>.vsix`（或按下方步骤从源码打包）并执行：
   ```bash
   code --install-extension antigravity-bridge-<version>.vsix
   ```
   随后在 VS Code 中执行 **Developer: Reload Window** 使扩展生效。
2. **准备运行器**：将现有的 `agy_run.py` 指向 `%LOCALAPPDATA%\agy-run\runs`（或在设置中配置 `antigravityBridge.runsDir`），或按 [docs/RUN-DIRECTORY-PROTOCOL.md](docs/RUN-DIRECTORY-PROTOCOL.md) 编写最小兼容运行器。
3. **在活动栏打开 Antigravity**：点击左侧活动栏的 **Antigravity** 桥形图标查看 **运行记录**、打开 **实时进度** 面板，并在 **源代码管理 → Antigravity 变更** 中审阅改动。

## 界面总览

| 界面模块 | 位置 | 核心能力 |
| --- | --- | --- |
| **实时进度面板** | 编辑器侧栏分列 | 展示任务标题、状态徽章（`运行中`、`已完成`、`完成（有警告）`、`失败`、`已取消`）、模型与请求模型说明、实时耗时、步数 / 工具 / Token / 变更指标、可点击直达的文件路径、`×N` 连续重复折叠、分类筛选（`全部` / `工具` / `思考` / `错误/警告`）、`自动滚动：开` 开关及快捷按钮（`任务书`、`打开回复`、`审阅变更`、`运行目录`、`取消运行`）。 |
| **运行记录视图** | 左侧活动栏 → **Antigravity** → **运行记录** | 按启动时间倒序展示最近 40 次运行的可读状态文字、活跃/待审阅角标、行内操作（`显示实时进度`、`审阅本次变更`、`打开任务书`、经核验的 `取消运行`）、悬停提示中的完整警告码与可展开产物/警告节点。 |
| **Antigravity 变更** | 左侧活动栏 → **源代码管理** → **Antigravity 变更** | 按 `修改`、`新增`、`删除` 分组展示改动，提供编辑器行内基线差异条（QuickDiff）、单文件与多文件对比、**保留文件变更 / 保留全部变更**及 SHA-256 校验保护的 **撤销文件变更 / 撤销全部变更**。 |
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

环境要求：**Node.js 22 LTS+** 与 **VS Code ≥ 1.100.0**。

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
| **撤销文件变更 / 撤销全部变更** | 调用 `<python> <runnerScriptPath> revert <run_dir> [--file <path>] --yes --json` 将文件恢复至运行前基线（或删除运行新增文件）。**严格 SHA-256 校验**：若事后人工编辑过目标文件，撤销会明确拒绝覆盖并提供一键 **打开对比**。任务运行中禁用撤销。 |

## 配置项

| 设置键 | 类型 | 默认值 | 作用域 | 说明 |
| --- | --- | --- | --- | --- |
| `antigravityBridge.liveProgress.autoOpen` | `boolean` | `true` | `application` | 当前窗口工作区启动新任务时，自动在侧栏打开实时进度面板（不抢夺焦点、不切换活动标签页）。未显式配置时自动兼容读取已弃用的 `antigravity.liveProgress.autoOpen`。 |
| `antigravityBridge.runsDir` | `string` | `""` | `machine` | Antigravity 变更与运行监控视图监听的运行根目录。留空默认使用 `%LOCALAPPDATA%\agy-run\runs`（支持 `%ENV%` 与 `~` 展开）。 |
| `antigravityBridge.runnerScriptPath` | `string` | `""` | `machine` | 用于执行 SHA-256 校验撤销（Undo）的 `agy_run.py`（或遵循运行目录协议的兼容脚本）路径。执行撤销操作前需配置此路径。 |
| `antigravityBridge.notifications.onRunFinished` | `"problems" \| "always" \| "never"` | `"problems"` | `application` | 控制归属窗口内的运行结束通知策略（忽略启动前历史任务；兼容旧布尔值 `true`→`problems`、`false`→`never`）。 |

## 命令一览

打开命令面板（`Ctrl+Shift+P` / `⌘⇧P`）输入 `Antigravity`：

| 命令 | 说明 |
| --- | --- |
| **Antigravity: 显示实时进度** | 打开或聚焦指定运行专属的实时进度面板 |
| **Antigravity: 聚焦运行监控** | 刷新并聚焦左侧活动栏 **运行记录** 视图 |
| **Antigravity: 刷新运行列表** | 立即重新扫描运行目录并同步变更状态 |
| **Antigravity: 审阅全部变更** | 在原生多文件对比视图中打开当前运行的全部未确认变更 |
| **Antigravity: 审阅本次变更** | 在源代码管理中选中指定运行并打开多文件对比视图 |
| **Antigravity: 在源代码管理中查看变更** | 将指定运行的变更加载到 **Antigravity 变更** 视图 |
| **Antigravity: 打开基线对比** | 打开单个文件相对于运行前基线的对比视图 |
| **Antigravity: 打开文件** | 按编辑器关联打开变更后的工作区文件 |
| **Antigravity: 保留文件变更** / **保留全部变更** | 标记单文件或全部改动为已审阅并从待审阅列表中收起（不改磁盘文件） |
| **Antigravity: 撤销文件变更** / **撤销全部变更** | 经运行脚本校验 SHA-256 后恢复单文件或整次运行改动 |
| **Antigravity: 重新显示已保留的文件** | 在视图中重新显示当前运行已保留的文件 |
| **Antigravity: 打开任务书** / **打开运行回复** | 打开 `brief-full.md` / `brief.md` 或 `response.md`（遵循 Markdown 预览关联） |
| **Antigravity: 打开运行目录** | 在系统文件管理器中定位该次运行目录 |
| **Antigravity: 显示输出** | 打开 `Antigravity Progress` 输出通道 |
| **Antigravity: 取消运行** | 核实进程 PID 与启动时间归属一致后写入 `cancel.json` 并安全终止进程树 |

<details>
<summary><b>命令 ID（供自定义快捷键绑定）</b></summary>

`antigravity.showLiveProgress`、`antigravity.focusMonitor`、`antigravity.refreshRuns`、`antigravity.openAllChanges`、`antigravity.openRunChanges`、`antigravity.selectRunChanges`、`antigravity.openFileDiff`、`antigravity.openChangedFile`、`antigravity.keepFile`、`antigravity.keepAll`、`antigravity.undoFile`、`antigravity.undoAll`、`antigravity.restoreDismissedChanges`、`antigravity.openBrief`、`antigravity.openResponse`、`antigravity.openRunDir`、`antigravity.showOutput`、`antigravity.cancelRun`。

</details>

## 限制与已知边界

- **任务执行与撤销依赖外部运行脚本**：本扩展仅提供监控与审阅 UI；启动任务需由外部运行器写入 `runsDir`，执行撤销需本机存在 `agy_run.py`（或在 `antigravityBridge.runnerScriptPath` 中配置兼容脚本）。
- **`取消运行` 进程归属校验面向 Windows**：进程归属校验在 Windows 上通过 `Win32_Process` 核验命令行与创建时间窗口；在 macOS / Linux 上，监控、实时进度面板与差异审阅均可正常使用，取消按钮保持禁用。
- **默认运行目录路径约定**：`antigravityBridge.runsDir` 留空时默认解析 `%LOCALAPPDATA%\agy-run\runs`（或 `~/AppData/Local/agy-run/runs`）；在 macOS 或 Linux 上请显式配置 `antigravityBridge.runsDir`（如 `~/.local/state/agy-run/runs`）。
- **仅限受信任本地工作区**：基于安全边界声明，扩展不在不受信任工作区或虚拟工作区中激活。

## 相关文档

- [docs/RUN-DIRECTORY-PROTOCOL.md](docs/RUN-DIRECTORY-PROTOCOL.md) — 运行目录文件结构、JSON 字段定义、状态/告警码、`origin_cwd` 路由与 `revert` 命令行契约（英文）。
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 模块职责、数据流图、面板复用注册表、树视图差异刷新与五层通知防护设计（英文）。
- [CONTRIBUTING.md](CONTRIBUTING.md) — 本地开发环境、隔离单元测试（`npm test`）与代码规范（英文）。
- [SECURITY.md](SECURITY.md) — 工作区信任边界、Webview Nonce CSP、SHA-256 回退保护与进程核验说明（英文）。
- [RELEASING.md](RELEASING.md) 与 [CHANGELOG.md](CHANGELOG.md) — 发版检查清单与版本变更记录（英文）。

## 许可证

[MIT](LICENSE) © 2026 MusingZone。
