# FluxAgent TUI (`fluxagent`)

**FluxAgent TUI** 是基于 [FluxOs](https://github.com/StarWardAI/FluxOs) 构建的 TypeScript 终端编码工具（交互式 TUI 与命令行 CLI）。终端界面使用不依赖 Ink / React 的 TypeScript 行级差分渲染器，支持多语言 LSP 代码导航、OS 沙盒隔离（macOS Seatbelt / Linux `bwrap`）、Git Worktree 子代理隔离以及无头 JSON / NDJSON 输出模式。

---

## 安装

需本机已安装 **Node.js >= 22.12** 与 `npm`：

**macOS / Linux**：

```bash
curl -fsSL https://raw.githubusercontent.com/StarWardAI/FluxAgent-TUI/main/install.sh | bash
```

**Windows (PowerShell)**：

```powershell
irm https://raw.githubusercontent.com/StarWardAI/FluxAgent-TUI/main/install.ps1 | iex
```

安装完成后，在项目目录下运行 `fluxagent` 启动交互式界面（首次运行会打开 API 配置向导）。可通过环境变量 `FLUXAGENT_BIN_DIR`、`FLUXAGENT_INSTALL_DIR`、`FLUXAGENT_VERSION` 指定安装路径或版本，或附加 `--from-source` 从源码构建安装。

---

## 从源码构建

需安装 **Node.js >= 22.12**、`npm` 与 `ripgrep`（`rg`）。将 `FluxOs` 与 `FluxAgent-TUI` 克隆在同一父目录下：

```bash
git clone https://github.com/StarWardAI/FluxOs.git
git clone https://github.com/StarWardAI/FluxAgent-TUI.git

# 1. 构建 FluxOs 包
cd FluxOs && npm ci && npm run build

# 2. 构建并链接 FluxAgent TUI / CLI
cd ../FluxAgent-TUI
npm ci
npm run build            # 打包产出 dist/cli.mjs
npm link                 # 或 ln -sf "$PWD/dist/cli.mjs" ~/.local/bin/fluxagent

# 3. 启动 TUI
fluxagent
```

开发与测试脚本：

```bash
npm run dev              # tsx 直接运行开发态 TUI
npm run build            # esbuild 构建 dist/cli.mjs
npm run type-check       # TypeScript 类型检查
npm test                 # 单元测试与视口 UI 测试
npm run smoke:pty        # PTY + xterm 冒烟测试
```

---

## 终端渲染与交互

### 1. 终端渲染
- **行级差分渲染（Row-level diff rendering）**：逐帧比较前后屏幕缓冲区，仅重绘发生变化的行，合并刷新频率上限约 30fps；支持 `OSC 11` 终端背景深浅色检测与 `OSC 8` 文件链接。
- **消息与工具块展示**：
  - 用户输入（`❯ `）与流式 Markdown 回复（`⏺ `）；
  - 文件增删改统计、语法着色 Diff 预览与 Shell 命令输出；
  - 思考过程（`∴`）与连续只读工具调用默认折叠摘要，可通过 `Ctrl+O` / `Ctrl+T` 或鼠标点击展开。

### 2. 快捷键与命令速查

| 操作 | 按键 / 命令 |
| :--- | :--- |
| 发送 / 换行 | `Enter` / `Ctrl+J`、`Shift+Enter` 或行尾 `\` |
| 光标、选区、撤销与历史 | 方向键、`Alt/Ctrl+←→` 跳词、`Shift+方向键` 选字、`Ctrl+Z` 撤销 / `Alt+Z` 重做；`↑↓` 浏览历史 |
| 视口滚动 / 回到最新 | `PageUp/PageDown`、鼠标滚轮 / `Ctrl+End`、`Esc` |
| 展开/收起工具或思考块 | `Ctrl+O` / `Ctrl+T` 或鼠标点击该块；`Alt+↑↓` 聚焦较早块 |
| 斜杠命令与 `@` 文件引用 | 输入 `/` 打开命令菜单；输入 `@` 检索并附加工作区文件 |
| 切换审批与规划模式 | `Shift+Tab`（`ask` → `agent` → `plan` 循环） |
| 工作区快捷 Shell | 以 `!` 开头直接执行命令并将输出附入下一轮上下文 |
| 代码与对话回退 | 空闲连按两次 `Esc` 或 `/rewind`（可同时回退代码与对话、仅回退代码或仅回退对话） |
| Vim 编辑模式 | `/vim` 开关（支持 Normal / Insert 常用动作） |
| 剪贴板粘贴 | `Ctrl+V` / `Alt+V` 粘贴截图、文件路径或折叠长文本片段（`Ctrl+G` 展开） |
| 文本选择与复制 | 鼠标拖拽选词（剥离代码块边框与 Diff 行号，写入系统剪贴板与 `OSC 52`）；`Ctrl+Y` 或 `/copy` 提取代码块 |
| 常用斜杠命令 | `/model`、`/effort`、`/subagents`、`/sandbox`、`/hooks`、`/mcp`、`/bashes`、`/diff`、`/context`、`/compact`、`/doctor`、`/statusline` |

---

## 无头 CLI 模式（`-p` / `--print`）

```bash
# 纯文本单次执行
fluxagent -p "排查当前仓库构建报错原因"

# 管道输入 + 自动审批执行
cat build.log | fluxagent -p "定位报错根因并修复" --approval full

# 单行 JSON 输出（包含 token 用量与轮次统计）
fluxagent -p "运行测试并汇总结果" --approval full --output-format json

# NDJSON 事件流输出（system/init、thinking_delta、assistant_delta、tool_call、tool_result、turn_complete、result）
fluxagent -p "重构模块并验证" --approval full --output-format stream-json --max-turns 50

# 按 JSON Schema 校验输出格式
fluxagent -p "列出仓库入口模块" --output-format json --json-schema '{"type":"object","required":["entrypoints"],"properties":{"entrypoints":{"type":"array","items":{"type":"string"}}}}'
```

其他 CLI 参数：`--model <id>`、`--system-prompt <text>`、`--allowed-tools <list>`、`--disallowed-tools <list>`、`-c`（继续本目录最近会话）、`-r <sessionId>`（恢复指定会话）。

---

## 数据存储与凭据

- 默认数据目录为 `~/.fluxagent/terminal`（可通过 `FLUXAGENT_TUI_DATA_DIR` 覆盖）。会话使用实例租约锁避免多终端并发写入同一会话，事件流写入本地日志后可通过 `fluxagent -c` 或 `/resume` 恢复。
- API 密钥保存在本机配置文件中，仅发送至用户配置的模型服务端点。

## 开源许可

[Apache-2.0](LICENSE)。底层运行时包由 MIT 许可的 [StarWardAI/FluxOs](https://github.com/StarWardAI/FluxOs) 提供。
