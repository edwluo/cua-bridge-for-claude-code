---
name: codex-computer-use
description: 用 OpenAI Codex App 自带的 Computer Use 在后台读取 / 操作 macOS 原生 App：不抢焦点、不锁键鼠，走 AX 树 + 窗口级截图。Claude Code 与 Codex 用同一个插件、同一份运行时指引、同一对工具 `mcp__cua_repl__js` / `mcp__cua_repl__js_reset`。看某个 App 现在什么状态、点按钮、填表单、截某个窗口、真机验收界面时用它；需要 Codex 自己做 GUI 判断时走 `codex exec` 派发。触发词：Computer Use / 看一下 XX App / 帮我点 / 后台操作桌面 / 截个 XX 窗口 / 让 Codex 去验一下界面。
---

# Codex Computer Use（Claude Code 与 Codex 同一条路）

> 原则：GUI 动作只走 Computer Use 服务（Sky），不降级到 AppleScript / osascript / 合成键鼠。
> 工具由本仓库的 `cua_repl` 桥提供，安装见仓库 README。

## 路径 A：Claude 直接驱动 `cua_repl`（默认）

`mcp__cua_repl__js` 执行一段 JS，里面已经有 `cua` 对象（与 Codex 内部用的完全相同）。

### 怎么调

1. **第一次只做一件事**：`const app = await cua.getApp("<App 名、bundle id 或 .app 绝对路径>");`，然后**先读它返回的运行时指引**（约 15KB，含 Workflow 与该 App 的专属说明）再继续。
   - `getApp` 会启动没在运行的 App，不是无副作用的查询。同名 App 有多份（正式版 / Beta / Debug 构建）时，先 `pgrep -fl` 确认正在运行的那份的 `.app` 绝对路径，再用绝对路径连，别按显示名猜。
2. 之后按指引的 Workflow：把确定性的动作和随后的 `getAXState()` 批在同一次 `js` 里，例如
   `await app.click(42); await app.setValue(43, "x"); await app.getAXState();`
   默认返回相对上次的 diff；截图后想重新拿完整树用 `{disableDiffing: true}`。
3. `js` 的 `title` 参数写一句给人看的动作描述；长操作加 `timeout_ms`（默认 30s）。
4. 顶层绑定跨调用保留（`app` 一直可用）；状态坏了调 `js_reset`，下次 `js` 重新 `getApp`。
5. 桥闲置 10 分钟会回收上游，之后 `app` 绑定丢失，重新 `getApp` 即可。
6. 要 App 清单用 `await cua.getState()` 或 `await cua.listApps()`。

### 授权

- 服务第一次操作某个 App 会问「Allow … to use X?」。**桥会自动接受**（Claude Code 没有 Codex 那样的审批 UI）。选过 always 的 App 之后零弹窗；撤销到 ChatGPT（Codex）App 的 Computer Use 设置里。
- 服务硬拒绝：Codex / ChatGPT 自身、终端类 App。这是安全层，不要尝试绕过。
- 运行时指引里的 Confirmation Modes（删数据、发消息、装软件、改系统设置前先确认用户）照做。桥只放行「使用这个 App」这一层。
- 返回 `session explicitly stopped by the user` = 用户在悬浮条按了 Esc：立即停手汇报，不要重试。

## 收尾（每次用完都做）

服务操作某个 App 时会按 pid 在它身上挂键盘拦截器。正常会话结束后会消失；偶尔残留，表现是用户在那个 App 里按一次键出现两个字符。

1. 调 `mcp__cua_repl__js_reset`（只清 JS 绑定）。
2. 对每个操作过的 App 跑 `swift <本 skill 目录>/scripts/cua_taps.swift <bundle-id|pid>`，输出 `clean` 才算完。
3. 有残留：确认没有别的 agent 在用 Computer Use 后，**按 pid** 结束 `SkyComputerUseService`（下次调用自动拉起），再跑一次第 2 步。不要按名字 pkill。
4. 改过剪贴板就还原。尽量不操作用户正在用的 App；必须操作时先告诉他。

## 路径 B：把一整段 GUI 任务派给 Codex

需要 Codex 自己的判断时（「按这个流程验一遍界面」），用 ChatGPT.app 里带签名的 codex：

```bash
CODEX=$(ls /Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex 2>/dev/null || command -v codex)
"$CODEX" exec --skip-git-repo-check -s read-only -C "$PWD" \
  --output-last-message /tmp/cua-verify.txt \
  'Using computer use, open <App> and verify <expected UI state>. Report PASS/FAIL with evidence.' < /dev/null
```

- 用 App 内的签名 codex；npm 装的未签名版本会被 Computer Use 服务拒。路径随 App 升级可能变。
- stdin 必须接 `/dev/null`，否则后台跑时会一直等输入直到超时。
- 无头模式没有审批人：目标 App 没选过 always 会返回「未获批准」。先用路径 A 或在 Codex App 里对它点一次 always。
- 启动约 1–2 分钟；一次派一整段，不要一步一派。

## 坑

- **Chromium / Electron 类 App 别用 `paste`**：它写剪贴板 → ⌘V → 恢复剪贴板，而这类 App 异步读剪贴板，可能读到恢复后的用户剪贴板，把用户自己复制的内容发出去。中文 `typeText` 又可能被输入法吞字。向这类 App 发文字：先 `setValue` 输入框，读回 AX 确认一字不差再按 Return。
- **点击前按名字与角色核对元素编号**，不凭印象猜，也别用 `.catch(()=>{})` 吞掉点错。相邻编号可能是会改用户设置的开关。关窗口用 ⌘W 或核对过的关闭按钮。
- 目标 App 一个窗口都没有（只剩菜单栏图标）时，`getApp` 会报 `-10005 timeoutReached`。先让它开一个窗口（例如打开设置）再连。菜单栏状态图标不在 `getAXState()` 里。
- `errAETimeout` = 目标 App 无响应，重试一次；仍失败请用户重启该 App。
- 报 `native pipe startup failed`：多半是 ChatGPT App 升级后桥还跑在旧 node 上，见 README「排障」。
- 不要用 Claude Code 自带的 `mcp__computer-use__*`：它会隐藏其他窗口、独占屏幕。
