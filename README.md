# cua-bridge-for-claude-code

让 **Claude Code 直接用 Codex App 自带的 Computer Use** 操作 macOS App：后台运行、不抢焦点、不锁键鼠，AX 树 + 窗口级截图。工具与 Codex 内部用的完全相同（`js` / `js_reset`），连运行时指引都是同一份。

本仓库包含两样东西：

- `bridge/`：一个约 300 行、零依赖的 stdio MCP 桥，注册名 `cua_repl`；
- `skill/codex-computer-use/`：教 Claude 怎么用它的 skill，含收尾检查脚本。

> 非官方项目，与 OpenAI、Anthropic 无关。它调用的是你本机已安装的 Codex App 里的插件，本仓库不分发 OpenAI 的任何文件。上游内部接口可能随 App 升级变化。

## 为什么自己包 MCP 会「被签名验证拦掉」

Codex 的 Computer Use 服务（`SkyComputerUseService`）会校验 **连它的进程的直接父进程** 的代码签名，只认 OpenAI 签名的二进制。所以：

- 用自己装的 node（nvm、Homebrew）起 MCP，服务日志报 `Sender process is not authenticated`，调用报 `native pipe startup failed`。
- ChatGPT App 升级会替换它自带的 node。正在运行的桥还挂在旧二进制上，从那一刻起所有调用都验签失败，看起来像「更新后被封了」。

这个桥的做法：

1. **用 ChatGPT.app 自带的、OpenAI 签名的 node 启动**（`/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node`）。
2. 启动后立刻 `execve` 到这份 node 的**冻结副本**（`~/Library/Application Support/cua-repl-bridge/node`，只建不换），App 升级替换原文件也不影响正在跑的会话。
3. 补上 Codex 宿主才会做的三件事：
   - 每次 `tools/call` 注入 `x-codex-turn-metadata`（缺了会报 `Missing required Codex turn metadata`）；
   - 声明 elicitation 能力，并**自动接受**「Allow … to use <App>?」（见下文「安全须知」）；
   - 空闲 60 秒发 `turn_ended` 释放 App 占用，空闲 10 分钟回收上游进程。
4. 每次拉起上游时自动选取 `~/.codex/plugins/cache/openai-bundled/unified-computer-use/` 下版本号最大的插件目录，App 升级后不用改配置。

## 安装

前置：macOS；已安装 ChatGPT / Codex 桌面 App，并在里面用 Computer Use 成功操作过一次 App（插件这时才会下载到 `~/.codex`）；已安装 Claude Code CLI。

```bash
git clone https://github.com/<owner>/cua-bridge-for-claude-code.git
cd cua-bridge-for-claude-code
./install.sh
claude mcp get cua_repl     # 期望 Status: ✔ Connected
```

`install.sh` 会：

- 把 `bridge.mjs` 拷到 `~/.claude/mcp-servers/cua-repl/`；
- 把 skill 拷到 `~/.claude/skills/codex-computer-use/`；
- 用 ChatGPT 自带的签名 node 注册用户级 MCP `cua_repl`。

重复运行就是升级。

手动注册等价于：

```bash
claude mcp add --scope user cua_repl -- \
  /Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node \
  ~/.claude/mcp-servers/cua-repl/bridge.mjs
```

（`~` 请展开成绝对路径。）

## 用法

重开 Claude Code，直接说「用 codex-computer-use 看一下 Finder 开着哪个目录」。Claude 第一次会调用：

```js
const app = await cua.getApp("Finder");   // 返回约 15KB 运行时指引 + AX 树
```

之后点按、输入、截图都在同一个 `js` 工具里完成。完整规则见 [`skill/codex-computer-use/SKILL.md`](skill/codex-computer-use/SKILL.md)。

## 安全须知

- **桥会自动同意所有「允许使用某 App」的请求。** Claude Code 没有 Codex 那样的审批 UI，不自动同意就无法使用。这意味着 Claude 可以操作任何未被服务硬拒绝的 App。服务本身仍硬拒绝 Codex / ChatGPT 自身和终端类 App。
- 撤销已授权的 App：在 ChatGPT（Codex）App 的 Computer Use 设置里操作。
- 运行时指引里有一套「删数据、发消息、装软件前先确认」的规则，skill 要求 Claude 照做。但这是模型层约束，不是硬门禁。
- 想先看清楚桥在做什么：`CUA_BRIDGE_DEBUG=1` 会把启动、自动同意的请求、turn 结束写到 stderr。

## 排障

| 现象 | 处理 |
|---|---|
| `native pipe startup failed` | 先查桥是不是跑在已被替换的 node 上：`for p in $(pgrep -f cua-repl/bridge.mjs); do codesign -v $p 2>&1 \| grep -q 'No such file' && echo "$p 失效"; done`。按 pid `kill -TERM` 失效的桥，Claude Code 下次调用会自动重启它。冻结副本坏了就删掉 `~/Library/Application Support/cua-repl-bridge/node`。 |
| 仍失败 | 看服务日志：`log show --last 5m --predicate 'process == "SkyComputerUseService"' \| grep -v SecTrust` |
| `no unified-computer-use plugin under …` | 在 Codex App 里先用一次 Computer Use，让插件下载下来 |
| `-10005 timeoutReached` | 目标 App 没有任何窗口，先让它开一个窗口 |
| 某个 App 里按一次键出两个字 | 键盘拦截器残留：`swift ~/.claude/skills/codex-computer-use/scripts/cua_taps.swift <bundle-id>`，处理办法见 SKILL.md「收尾」 |

## 环境变量

| 变量 | 默认值 | 作用 |
|---|---|---|
| `CODEX_HOME` | `~/.codex` | 到哪里找插件 |
| `CUA_BRIDGE_IDLE_MS` | `60000` | 空闲多久发 `turn_ended` |
| `CUA_BRIDGE_SHUTDOWN_MS` | `600000` | 空闲多久回收上游 |
| `CUA_BRIDGE_NODE` | 冻结副本路径 | 设为空字符串则不迁移到冻结副本 |
| `CUA_BRIDGE_DEBUG` | 未设 | 设为 `1` 时输出调试日志 |

## 测试

```bash
/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node --test bridge/test/
```

测试使用临时 `CODEX_HOME` 和假上游，不连真实服务，也不打开任何 App。

## License

MIT
