# Antigravity for VS Code & Copilot — /gemini, Live Progress & Diff Review

[![Visual Studio Marketplace](https://img.shields.io/visual-studio-marketplace/v/MusingZone.antigravity-vscode-bridge?label=Marketplace)](https://marketplace.visualstudio.com/items?itemName=MusingZone.antigravity-vscode-bridge)
[![Installs](https://img.shields.io/visual-studio-marketplace/i/MusingZone.antigravity-vscode-bridge)](https://marketplace.visualstudio.com/items?itemName=MusingZone.antigravity-vscode-bridge)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) · **简体中文**

**把 Google Antigravity CLI 的 Gemini 智能体接入 VS Code 工作流。** 在 Copilot Chat、Copilot CLI 或命令面板里委派任务，实时查看进度并审阅改动。这是任务委派集成，不是 Copilot 的 Gemini 模型提供程序。

<p align="center">
  <img src="docs/images/live-progress-running-zh.png" alt="实时进度面板：运行中的任务，包含计划、读写文件、测试命令和已用时间" width="680">
</p>

## 工作流程

1. **发起**：在聊天中输入 `/gemini <任务>`，或点击 Antigravity 侧边栏的 **▷ 运行任务**。
2. **观看**：编辑器旁打开实时进度面板，**运行记录** 视图跟踪每次运行。
3. **审阅**：改动集中显示在 **源代码管理 → Antigravity 变更**。满意的 **保留**，不要的 **撤销**。

## 快速上手

1. 在扩展视图搜索 **Antigravity for VS Code & Copilot** 安装，或执行 `code --install-extension MusingZone.antigravity-vscode-bridge`。
2. 安装 [Google Antigravity CLI](https://antigravity.google)（`agy`）并登录，然后运行 **Antigravity: 检查环境（Doctor）**。
3. 在聊天中输入 `/gemini <任务>`，或运行 **Antigravity: 使用 Antigravity CLI 运行任务…**。

> 监控、审阅和撤销不依赖 `agy`：任何遵循[运行目录协议](docs/RUN-DIRECTORY-PROTOCOL.md)的运行器生成的运行目录都能直接使用。

## 界面导览

### 1 · Antigravity 侧边栏

点击活动栏中的 **Antigravity** 图标。**运行记录** 视图按时间倒序列出最近的运行；角标显示运行中的任务数，没有任务运行时显示未审阅的文件变更数。

<p align="center">
  <img src="docs/images/sidebar-runs-zh.png" alt="Antigravity 侧边栏：带角标的活动栏图标、运行记录视图工具栏，运行中、已完成、模型降档警告和失败的任务，其中一项展开显示详情" width="800">
</p>

- **工具栏**：运行任务 · 显示实时进度 · 审阅全部变更 · 显示输出 · 刷新运行列表 · 打开设置。**…** 菜单里有 检查环境（Doctor）和 导出 /gemini 技能。
- **每一行** 显示 状态 · 模型 · 耗时 · 文件变更（`+新增 ~修改 -删除`）· 工作区。红色图标表示需要留意，例如模型被降档。
- **单击运行中的任务** 打开实时进度。**悬停** 出现快捷按钮，**展开** 查看详情，**右键** 可在源代码管理中查看变更、打开运行目录等。

### 2 · 实时进度

每个任务一个面板：计划、工具调用、命令、token 和用时一目了然，文件可点击，事件可筛选，不抢焦点。任务结束后汇总警告，并提供回复和变更的入口。

<p align="center">
  <img src="docs/images/live-progress-done-zh.png" alt="已结束的任务：模型降档警告、测试先失败后通过，以及打开回复和审阅变更的按钮" width="680">
</p>

### 3 · 审阅、保留与撤销

任务的改动显示在 **源代码管理 → Antigravity 变更**，按修改、新增、删除分组。单击文件即可查看与运行前基线的对比。

<p align="center">
  <img src="docs/images/scm-changes-zh.png" alt="源代码管理视图：Antigravity 变更，带审阅全部、保留全部和撤销全部按钮，修改、新增、删除分组，以及悬停文件上的保留和撤销按钮" width="800">
</p>

| 操作 | 效果 |
| --- | --- |
| **保留**（单个或全部） | 标记为已审阅并从列表隐藏，磁盘上的文件不受影响。可用 **重新显示已保留的文件** 找回。 |
| **撤销**（单个或全部） | 恢复到运行前的内容。每个文件的 SHA-256 必须仍与任务写入时一致；只要有一个文件之后被改过，就一个都不动，并提供 **打开对比**。任务运行中不可用。 |

只在发起任务的窗口显示。正常结束只在状态栏闪一下，出错或需要处理的警告才弹一次通知。

### 4 · VS Code Agents 窗口（按对话跟随的任务视图）

Antigravity Bridge 现已支持在 **VS Code Agents 窗口** 中运行（`capabilities.agentsWindow.supported: true`），完全基于稳定版 VS Code API：

- **快捷入口**：点击对话输入栏工具条、**Sessions / Changes / Terminal / Output** 视图标题栏中的 **打开当前对话任务视图** 图标，或在命令面板运行 **Antigravity: 打开当前对话任务视图** / **打开当前对话任务终端**。
- **随对话自动切换**：在 Agents 窗口中切换对话时，实时进度面板与可选的 **Antigravity 任务** 终端会自动跟随显示对应对话的 Gemini 运行（支持运行中与已完成状态）；未关联任务的对话会清晰显示空状态；同一对话有多次运行时提供确定的运行切换器。
- **严格的对话隔离**：仅根据显式来源对话元数据、Copilot 启动工具调用的因果证据（`--run-id`、任务书匹配、启动输出）或对话专属 scratch 目录关联运行，绝不仅凭工作区路径猜测，也不会把其他对话的任务误显示或误取消到当前对话。随时可用 **Antigravity: 切换跟踪的对话…** 固定指定对话或恢复自动跟随。
- **已知 VS Code 限制说明**：当前 VS Code Agents 窗口没有活动栏、状态栏，也不启用自定义扩展侧边栏视图，且尚无稳定的活动对话查询 API。扩展仅以只读模式读取当前窗口的工作区状态实现自动跟随：在已有对话之间切换约 100–400 ms 自动更新；若从已有对话切换到*同一工作区*下尚未发送消息的**新对话**，会在点击新对话输入栏按钮、VS Code 保存网格状态或发送首条消息时更新。

## 从哪里发起任务

| 入口 | 用法 |
| --- | --- |
| VS Code 聊天（1.109+） | `/gemini <任务>` |
| Agents 窗口 | `/gemini <任务>`（或运行 **Antigravity: 使用 Antigravity CLI 运行任务…**；如需同时在终端 Copilot CLI 使用，导出一次技能即可） |
| Copilot CLI | 先运行一次 **Antigravity: 导出 /gemini 技能…**，再输入 `/gemini <任务>` |
| 命令面板、**运行记录** 视图 | **Antigravity: 使用 Antigravity CLI 运行任务…**：选工作区、写任务、选权限模式 |
| 自己的运行器 | 按[运行目录协议](docs/RUN-DIRECTORY-PROTOCOL.md)写出运行目录即可 |

`agy` 未安装、未登录或被拦截时，任务会直接报错停下，不会偷偷换用其他模型，也不会替你加上 `--dangerously-skip-permissions`。

### 额度重置后的适配工作流

内置工作流提供可重复的 Antigravity CLI 更新与兼容性验收入口：

```powershell
node skills\gemini\scripts\agy-quota-cycle.mjs dry-run --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs simulate-update --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs install-task --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs status
```

它会按额度周期指纹去重，只选择明确批准的低成本模型，先执行只读 Bridge
烟测，再验证固定为 **MAI Code 2 / max** 的编码会话，并把审计状态写在
OneDrive 仓库之外。Windows 计划任务静默运行、使用当前用户、失败重试、重启后
可恢复且保证单实例；默认采用 Intel 周五 00:15 重置窗口，并把真实工作流退出码
返回给计划任务。可恢复的更新、烟测、MAI 或验证失败可以触发一次受限 AI rescue，
随后从同一 run ID 恢复并重新独立验收。`simulate-update` 会在一次性仓库中完整模拟
版本更新、故障注入、救援、续跑和额度指纹去重。取消、额度接口降级、脏工作区保护
和发版闸门见
[额度重置适配工作流](docs/QUOTA-RESET-WORKFLOW.md)。

<details>
<summary>为什么是 <code>/gemini</code> 而不是 <code>@gemini</code>？</summary>

当前 VS Code 聊天已不再支持扩展注册的聊天参与者（`@名称`），输入 `@Gem` 只会弹出文件联想。Agent Skill 走 `/` 菜单，在聊天、Agents 窗口和 Copilot CLI 中都能用，而且只有你明确输入时才会触发。

终端 Copilot CLI 不加载 VS Code 扩展，所以需要先导出一次到 `~/.copilot/skills/gemini/` 或 `.github/skills/gemini/`。在终端里技能用 `node` 运行内置运行器；**运行任务** 命令则不需要另装 Node.js。
</details>

## 设置

大多数情况无需调整。点击运行记录视图中的 **⚙ 打开设置** 即可查看全部设置。

<details>
<summary>全部设置</summary>

| 设置项 | 默认 | 说明 |
| --- | --- | --- |
| `antigravityBridge.cliPath` | 自动查找 | **运行任务** 和 **检查环境** 使用的 `agy` 路径。聊天和 CLI 中的运行通过 `AGY_EXE` 或 `PATH` 查找 `agy`。 |
| `antigravityBridge.defaultModel` | `agy` 默认 | **运行任务** 传给 `agy --model` 的模型。 |
| `antigravityBridge.liveProgress.autoOpen` | `true` | 本工作区有新任务时，自动在编辑器旁打开实时进度。 |
| `antigravityBridge.notifications.onRunFinished` | `problems` | `problems`：仅出错或有需处理的警告时通知；`always`：每次都通知；`never`：不通知。 |
| `antigravityBridge.runsDir` | 平台默认 | 监听的运行目录，支持 `~` 和 `%ENV%`。 |
| `antigravityBridge.runnerScriptPath` | 内置撤销 | 可选，**撤销** 时改用的自定义 `revert` 脚本。 |

默认运行目录：优先使用 `AGY_RUN_RUNS_DIR`，否则：

- Windows：`%LOCALAPPDATA%\agy-run\runs`
- macOS：`~/Library/Application Support/agy-run/runs`
- Linux：`${XDG_STATE_HOME:-~/.local/state}/agy-run/runs`
</details>

## 命令

在命令面板输入 **Antigravity** 即可找到全部命令。最常用的几个：

- **使用 Antigravity CLI 运行任务…**：不经过聊天直接启动任务。
- **检查环境（Doctor）**：检查 `agy`、运行目录、撤销方式和 `/gemini` 技能。
- **显示实时进度** · **审阅全部变更** · **取消运行**

<details>
<summary>全部命令及 ID（用于自定义快捷键）</summary>

| 命令 | ID |
| --- | --- |
| 使用 Antigravity CLI 运行任务… | `antigravity.runTask` |
| 检查环境（Doctor） | `antigravity.checkSetup` |
| 导出 /gemini 技能到 Agents 窗口与 CLI… | `antigravity.exportSkill` |
| 显示实时进度 | `antigravity.showLiveProgress` |
| 打开当前对话任务视图（Agents 窗口） | `antigravity.openAgentsTaskView` |
| 打开当前对话任务终端（Agents 窗口） | `antigravity.openAgentsTerminal` |
| 切换跟踪的对话…（Agents 窗口） | `antigravity.selectAgentsChat` |
| 聚焦运行监控 | `antigravity.focusMonitor` |
| 刷新运行列表 | `antigravity.refreshRuns` |
| 审阅全部变更 | `antigravity.openAllChanges` |
| 审阅本次变更 | `antigravity.openRunChanges` |
| 在源代码管理中查看变更 | `antigravity.selectRunChanges` |
| 打开基线对比 | `antigravity.openFileDiff` |
| 打开文件 | `antigravity.openChangedFile` |
| 保留文件变更 / 保留全部变更 | `antigravity.keepFile` / `antigravity.keepAll` |
| 撤销文件变更 / 撤销全部变更 | `antigravity.undoFile` / `antigravity.undoAll` |
| 重新显示已保留的文件 | `antigravity.restoreDismissedChanges` |
| 打开任务书 / 打开运行回复 | `antigravity.openBrief` / `antigravity.openResponse` |
| 打开运行目录 | `antigravity.openRunDir` |
| 显示输出 | `antigravity.showOutput` |
| 打开设置 | `antigravity.openSettings` |
| 取消运行 | `antigravity.cancelRun` |
</details>

## 须知

- **桌面平台**：发布的通用 VSIX 适用于 Windows、macOS 和 Linux；CI 在三者上编译、测试和打包。执行任务还需要安装兼容且已登录的 `agy`。纯浏览器版 VS Code 不支持此扩展。
- **仅限受信任的本地文件夹**：受限模式和虚拟工作区中不启用。
- **注重隐私**：扩展本身不发网络请求、不收集遥测；只有你启动任务时，`agy` 才会与 Google 通信。详见 [SECURITY.md](SECURITY.md)。
- **界面中的取消运行目前仅支持 Windows**：进程归属验证目前只在 Windows 上实现。
- **界面语言**：英文和简体中文，跟随 VS Code 显示语言。

## 其他安装方式

- **VSIX**：从 [GitHub Releases](https://github.com/MusingZone/antigravity-vscode-bridge/releases) 下载后执行 `code --install-extension antigravity-vscode-bridge-<version>.vsix`。
- **从源码构建**（Node.js 22+）：`npm ci`、`npm test`、`npm run package`，再安装 `dist/` 下的 VSIX。

## 延伸阅读

- [运行目录协议](docs/RUN-DIRECTORY-PROTOCOL.md)：运行目录格式、状态与警告码、内置运行器参数
- [额度重置适配工作流](docs/QUOTA-RESET-WORKFLOW.md)：更新、烟测、MAI 适配、验收与计划运行
- [架构说明](docs/ARCHITECTURE.md)：模块、数据流与通知策略
- [安全说明](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [更新日志](CHANGELOG.md)

---

Antigravity Bridge 是非官方社区项目，与 Google、Microsoft 无关联，也未获其认可。[MIT 许可证](LICENSE) © 2026 MusingZone。