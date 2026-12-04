# FluxAgent TUI (`fluxagent`)

**FluxAgent TUI** 是基于自研 [FluxOs](https://github.com/StarWardAI/FluxOs) 开源内核构建的高性能原生终端编码智能体（Terminal Coding Agent）。终端界面采用零 Ink / 零 React 依赖的纯自研 TypeScript 帧差分渲染引擎，冷启动 `< 50ms`，原生支持多语言 LSP 语义导航、OS 级内核沙盒（macOS Seatbelt / Linux `bwrap`）、Git Worktree 并发子智能体编排以及完整 CI/SDK 无头流式协议。

---

## 一键安装（推荐）

需本机已安装 **Node.js >= 22.12** 与 `npm`：

**macOS / Linux**：

```bash
curl -fsSL https://raw.githubusercontent.com/StarWardAI/FluxAgent-TUI/main/install.sh | bash
```

**Windows (PowerShell)**：

```powershell
irm https://raw.githubusercontent.com/StarWardAI/FluxAgent-TUI/main/install.ps1 | iex
```

安装完成后，在任意项目目录下直接运行 `fluxagent` 即可启动交互式终端界面（首次运行自动进入 API 配置向导）。可通过环境变量 `FLUXAGENT_BIN_DIR`、`FLUXAGENT_INSTALL_DIR`、`FLUXAGENT_VERSION` 自定义安装路径或指定版本，也可附加 `--from-source` 参数强制从最新源码编译安装。

---

## 从源码构建（本地开发）

需安装 **Node.js >= 22.12**、`npm` 与 `ripgrep`（`rg`）。将 `FluxOs` 与 `FluxAgent-TUI` 克隆在同一父目录下：

```bash
git clone https://github.com/StarWardAI/FluxOs.git
git clone https://github.com/StarWardAI/FluxAgent-TUI.git

# 1. 构建底层 FluxOs 内核
cd FluxOs && npm ci && npm run build

# 2. 构建并链接 FluxAgent TUI / CLI
cd ../FluxAgent-TUI
npm ci
npm run build            # 产出分块按需加载的 dist/cli.mjs
npm link                 # 或 ln -sf "$PWD/dist/cli.mjs" ~/.local/bin/fluxagent

# 3. 启动交互式 TUI 或无头 CLI
fluxagent
```

开发与验收脚本：

```bash
npm run dev              # tsx 直接运行开发态 TUI
npm run build            # esbuild 代码分块构建 dist/cli.mjs
npm run type-check       # TypeScript 严格类型检查
npm test                 # 单元、无头协议、内核集成与固定视口 UI 测试
npm run smoke:pty        # 构建产物 → 真实 PTY → xterm 屏幕呈现与断线恢复冒烟
```

---

## 核心特性与交互体验

### 1. 固定视口差分渲染与三级视觉层级
- **行内字素差分刷新**：渲染器逐帧比对前后屏幕缓冲，仅重绘变化行与变化字素跨度（30fps 合并帧预算），启动阶段支持非阻塞 `OSC 11` 深浅色背景自动适配与 `OSC 8` 可点击文件超链接。
- **清晰三级信息层级**：
  1. **前景对话层**：用户提问条（`❯ `）与智能体 Markdown 流式回答（`⏺ `）；
  2. **核心变更与执行层**：文件编辑（结构化增删统计 + 语法高亮无缺口 Diff）与真实 Shell 命令执行；
  3. **低噪背景遥测层**：原生思考链（`∴`）与连续只读探索（自动聚拢为紧凑自然句摘要，`Ctrl+O` / `Ctrl+T` 或鼠标点击随时原位展开）。

### 2. 快捷键与交互速查

| 操作 | 按键 / 命令 |
| :--- | :--- |
| 发送 / 换行 | `Enter` / `Ctrl+J`、`Shift+Enter` 或行尾 `\` |
| 光标、选区、撤销与历史 | 方向键、`Alt/Ctrl+←→` 跳词、`Shift+方向键` 选字、`Ctrl+Z` 撤销 / `Alt+Z` 重做；`↑↓` 浏览历史 |
| 视口滚动 / 回到最新 | `PageUp/PageDown`、鼠标滚轮 / `Ctrl+End`、`Esc` |
| 展开/收起工具或思考块 | `Ctrl+O` / `Ctrl+T` 或鼠标直接点击该块；`Alt+↑↓` 聚焦较早块 |
| 斜杠命令与 `@` 文件引用 | 输入 `/` 打开命令菜单；输入 `@` 模糊检索并附加工作区文件 |
| 切换审批与规划模式 | `Shift+Tab`（逐项确认 `ask` → 智能确认 `agent` → 规划 `plan` 循环） |
| 工作区快捷 Shell | 以 `!` 开头直接执行命令并将输出附入下一轮上下文 |
| 代码 + 对话时间线回退 | 空闲连按两次 `Esc` 或 `/rewind`（支持同时回退代码与对话、仅回退代码或仅回退对话） |
| Vim 编辑模式 | `/vim` 开关（支持 Normal / Insert 常用动作算子） |
| 剪贴板图片/文件与大文本胶囊 | `Ctrl+V` / `Alt+V` 支持直接粘贴截图、复制的文件与大段文本折叠胶囊（`Ctrl+G` 展开） |
| 跨屏鼠标框选无损复制 | 鼠标拖拽选词（自动剥离代码块导轨与 Diff 行号，写入系统剪贴板 + `OSC 52`）；`Ctrl+Y` 或 `/copy` 提取代码块 |
| 系统管理与自检命令 | `/model`、`/effort`、`/subagents`、`/sandbox`、`/hooks`、`/mcp`、`/bashes`、`/diff`、`/context`、`/compact`、`/doctor`、`/statusline` |

---

## 无头自动化与 CI / SDK 模式（`-p` / `--print`）

```bash
# 纯文本单次执行
fluxagent -p "排查当前仓库构建报错原因"

# 管道输入 + 单次全自动审批执行
cat build.log | fluxagent -p "定位报错根因并修复" --approval full

# 单行结构化 JSON 输出（含 input / cached / output / reasoning / cacheHitRate / turns 完整遥测）
fluxagent -p "运行测试并汇总结果" --approval full --output-format json

# 实时 NDJSON 事件流（system/init、thinking_delta、assistant_delta、tool_call、tool_result、turn_complete、result）
fluxagent -p "重构模块并验证" --approval full --output-format stream-json --max-turns 50

# JSON Schema 强约束结构化输出（含自动校验与单轮自修复）
fluxagent -p "列出仓库核心入口模块" --output-format json --json-schema '{"type":"object","required":["entrypoints"],"properties":{"entrypoints":{"type":"array","items":{"type":"string"}}}}'
```

其他常用无头参数：`--model <id>`、`--system-prompt <text>`、`--allowed-tools <list>`、`--disallowed-tools <list>`、`-c`（继续本目录最近会话）、`-r <sessionId>`（恢复指定会话）。

---

## 数据与安全边界

- 终端版默认数据目录为 `~/.fluxagent/terminal`（可通过 `FLUXAGENT_TUI_DATA_DIR` 覆盖），会话采用独占租约锁防止多终端并发写坏同一会话，流式输出实时落盘并支持崩溃后通过 `fluxagent -c` / `/resume` 无损续接。
- API 密钥仅保存在本机配置中，仅发往用户显式配置的服务端点。

## 开源许可

[Apache-2.0](LICENSE)。底层执行内核由 MIT 许可的 [StarWardAI/FluxOs](https://github.com/StarWardAI/FluxOs) 提供。
