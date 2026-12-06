#!/usr/bin/env bash
# ============================================================
# install.sh — 把 Codex 的 Computer Use 接进 Claude Code
# 消费：/Applications/ChatGPT.app（自带签名 node 与 unified-computer-use 插件）
# 产出：~/.claude/mcp-servers/cua-repl/（桥）、~/.claude/skills/codex-computer-use/（skill）、
#       用户级 MCP 注册 cua_repl
# ============================================================
set -euo pipefail

REPO="$(cd "$(dirname "$0")" && pwd)"
APP="${CHATGPT_APP:-/Applications/ChatGPT.app}"
NODE="$APP/Contents/Resources/cua_node/bin/node"
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
PLUGIN_ROOT="$CODEX_HOME/plugins/cache/openai-bundled/unified-computer-use"
BRIDGE_DIR="$HOME/.claude/mcp-servers/cua-repl"
SKILL_DIR="$HOME/.claude/skills/codex-computer-use"

fail() { echo "✗ $*" >&2; exit 1; }
ok()   { echo "✓ $*"; }

# ---- 前置检查：缺什么就直说，不猜替代路径 ----
[[ "$(uname)" == "Darwin" ]] || fail "只支持 macOS"
[[ -x "$NODE" ]] || fail "找不到 $NODE。请先安装 ChatGPT / Codex 桌面 App（含 Computer Use）"
[[ -d "$PLUGIN_ROOT" ]] || fail "找不到 $PLUGIN_ROOT。请在 Codex App 里启用 Computer Use 并用它操作一次任意 App"
[[ -d "$CODEX_HOME/computer-use/Codex Computer Use.app" ]] \
  || echo "! 没看到 Codex Computer Use.app，若调用失败请在 Codex App 里先跑通一次 Computer Use"
command -v claude >/dev/null || fail "找不到 claude 命令（Claude Code CLI）"
ok "前置条件齐全"

# ---- 拷贝桥与 skill（重复运行即覆盖升级） ----
mkdir -p "$BRIDGE_DIR" "$(dirname "$SKILL_DIR")"
cp "$REPO/bridge/bridge.mjs" "$BRIDGE_DIR/bridge.mjs"
rm -rf "$SKILL_DIR"
cp -R "$REPO/skill/codex-computer-use" "$SKILL_DIR"
ok "桥 → $BRIDGE_DIR"
ok "skill → $SKILL_DIR"

# ---- 注册 MCP（已存在就跳过） ----
if claude mcp get cua_repl >/dev/null 2>&1; then
  ok "cua_repl 已注册，跳过（要重装先 claude mcp remove --scope user cua_repl）"
else
  claude mcp add --scope user cua_repl -- "$NODE" "$BRIDGE_DIR/bridge.mjs"
  ok "已注册 MCP：cua_repl"
fi

cat <<'EOF'

完成。重开 Claude Code，然后试一句：
  「用 codex-computer-use 看一下 Finder 现在开着哪个目录」
第一次操作某个 App 时，Computer Use 会在屏幕上请求系统权限（辅助功能 / 屏幕录制），按提示授权即可。
EOF
