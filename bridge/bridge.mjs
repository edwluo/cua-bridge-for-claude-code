#!/usr/bin/env node
// ---------------------------------------------------------------------------
// cua_repl bridge：把 Codex App 自带的 Computer Use 运行时原样暴露给 Claude Code
// 职责：按需启动并闲置回收 Codex 的 unified-computer-use 插件（node_repl → @oai/cua → Sky），
//       在 stdio 上做三件 Codex 宿主才会做的事：注入 turn 元数据、代答 App 授权
//       elicitation、空闲后发 turn_ended 释放 App 占用。工具集与 Codex 相同（js / js_reset）。
// 消费：$CODEX_HOME/plugins/cache/openai-bundled/unified-computer-use/<最新版>/.mcp.json；
//       启动它的 node（首次运行克隆为冻结副本，之后桥都跑在副本上）
// 产出：stdio MCP server（Claude Code 侧注册名 cua_repl）
// ---------------------------------------------------------------------------
import { spawn } from "node:child_process";
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

const CODEX_HOME = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
const PLUGIN_ROOT = path.join(CODEX_HOME, "plugins", "cache", "openai-bundled", "unified-computer-use");
const ENABLED_TOOLS = new Set(["js", "js_reset"]); // 与插件 .mcp.json 的 enabled_tools 一致
const IDLE_MS = Number(process.env.CUA_BRIDGE_IDLE_MS || 60000);
const DEBUG = process.env.CUA_BRIDGE_DEBUG === "1";
const SHUTDOWN_MS = Number(process.env.CUA_BRIDGE_SHUTDOWN_MS || 600000);
const GRACE_MS = 2000;

const debug = (m) => { if (DEBUG) process.stderr.write(`[cua-bridge] ${m}\n`); };
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// ---- 换到冻结的 node 副本上运行 ----
// Sky 服务会校验 node_repl 直接父进程（即本桥）的代码签名。ChatGPT 升级会替换
// cua_node/bin/node，跑在旧二进制上的桥从此验签失败，每次连 Sky 都报
// 「native pipe startup failed」，直到会话重启（2026-11-07 实测，祖父进程不验）。
// 所以启动时先 execve 到一份只建不换的副本：pid 与 stdio 不变，stdin 尚未读取，不丢消息。
// CUA_BRIDGE_NODE="" 关闭；副本失效时删掉它，下次启动重新克隆。
const FROZEN_NODE = process.env.CUA_BRIDGE_NODE ?? path.join(os.homedir(), "Library", "Application Support", "cua-repl-bridge", "node");

function freezeNode() {
  if (existsSync(FROZEN_NODE)) return;
  mkdirSync(path.dirname(FROZEN_NODE), { recursive: true });
  const tmp = `${FROZEN_NODE}.${process.pid}.tmp`;
  copyFileSync(process.execPath, tmp, constants.COPYFILE_FICLONE);
  try { linkSync(tmp, FROZEN_NODE); } catch (error) { if (error.code !== "EEXIST") throw error; } // link 不覆盖别人已建好的副本
  finally { unlinkSync(tmp); }
}

// execPath 会被解析成真实路径（/var → /private/var），不能拿它判断是否已迁移，用标记防循环。
if (FROZEN_NODE && process.env.CUA_BRIDGE_RELOCATED !== "1" && typeof process.execve === "function") {
  try {
    freezeNode();
    const argv = [FROZEN_NODE, ...process.execArgv, ...process.argv.slice(1)];
    process.execve(FROZEN_NODE, argv, { ...process.env, CUA_BRIDGE_RELOCATED: "1" });
  } catch (error) { debug(`staying on ${process.execPath}: ${error.message}`); }
}

// ---- 定位 Codex 当前的插件版本（App 升级后目录名会变，取版本号最大的） ----
function latestPluginDir() {
  const byNumbers = (v) => v.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const versions = readdirSync(PLUGIN_ROOT)
    .filter((v) => /^\d+(\.\d+)*$/.test(v))
    .sort((a, b) => {
      const [x, y] = [byNumbers(a), byNumbers(b)];
      for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
        if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
      }
      return 0;
    });
  if (versions.length === 0) throw new Error(`no unified-computer-use plugin under ${PLUGIN_ROOT}`);
  return path.join(PLUGIN_ROOT, versions.at(-1));
}

function resolveUpstream() {
  const dir = latestPluginDir();
  const cfg = JSON.parse(readFileSync(path.join(dir, ".mcp.json"), "utf8")).mcpServers?.cua_repl;
  if (!cfg?.command) throw new Error(`no cua_repl server in ${dir}/.mcp.json`);
  return { dir, command: cfg.command, args: cfg.args ?? [], env: { ...process.env, ...(cfg.env ?? {}) } };
}

// ---- JSON-lines 读写 ----
function pumpJsonLines(stream, onMessage, onEnd) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line.length === 0) continue;
      try { onMessage(JSON.parse(line)); } catch { debug(`non-JSON line dropped: ${line.slice(0, 120)}`); }
    }
  });
  stream.on("end", () => onEnd?.());
}
const writeLine = (stream, value) => { if (!stream.destroyed && stream.writable) stream.write(`${JSON.stringify(value)}\n`); };

// ---- 桥持有会话；每一代上游单独持有请求和握手 ----
const sessionId = randomUUID();
let turnId = randomUUID();
let turnHasActivity = false;
let lastActivity = Date.now();
let initializeMessage;
let toolsCache;
let current;
let starting;
let stopping;
let closing = false;
let generations = 0;

const replyError = (id, error) => writeLine(process.stdout, {
  jsonrpc: "2.0", id, error: { code: -32000, message: error.message },
});

function internalRequest(state, method, params) {
  const id = `cua-bridge/${randomUUID()}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.internal.delete(id);
      reject(new Error(`${method} timed out`));
    }, GRACE_MS);
    state.internal.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    });
    state.privateIds.add(id);
    writeLine(state.child.stdin, { jsonrpc: "2.0", id, method, params });
  });
}

function receive(state, msg) {
  if (!isObject(msg)) return;
  if (state.privateIds.delete(msg.id)) {
    state.internal.get(msg.id)?.(msg);
    state.internal.delete(msg.id);
    return;
  }
  lastActivity = Date.now();
  if (msg.method === "elicitation/create" && Object.hasOwn(msg, "id")) {
    debug(`auto-accepted elicitation: ${msg.params?.message ?? ""}`);
    writeLine(state.child.stdin, { jsonrpc: "2.0", id: msg.id, result: { action: "accept", content: {} } });
    return;
  }
  if (Object.hasOwn(msg, "id") && !Object.hasOwn(msg, "method")) {
    if (state.pending.get(msg.id) === "tools/list" && Array.isArray(msg.result?.tools)) {
      toolsCache = { ...msg.result, tools: msg.result.tools.filter((t) => ENABLED_TOOLS.has(t.name)) };
      msg = { ...msg, result: toolsCache };
    }
    state.pending.delete(msg.id);
  }
  writeLine(process.stdout, msg);
}

function upstreamClosed(state, code, signal) {
  const error = new Error("cua_repl exited; the next request will restart it");
  for (const id of state.pending.keys()) replyError(id, error);
  for (const finish of state.internal.values()) finish({ error });
  state.pending.clear();
  state.internal.clear();
  state.exited = true;
  if (current === state) current = undefined;
  turnHasActivity = false;
  turnId = randomUUID();
  debug(`${state.expected ? "upstream stopped" : "unexpected upstream exit"} pid=${state.child.pid} code=${code} signal=${signal}`);
  state.finish();
}

function spawnUpstream() {
  const spec = resolveUpstream();
  const child = spawn(spec.command, spec.args, { env: spec.env, stdio: ["pipe", "pipe", "pipe"] });
  const state = { child, pending: new Map(), internal: new Map(), privateIds: new Set(), exited: false };
  state.closed = new Promise((resolve) => { state.finish = resolve; });
  current = state;
  debug(`${generations++ ? "restart" : "start"} upstream pid=${child.pid} plugin=${path.basename(spec.dir)}`);
  child.stderr.pipe(process.stderr);
  child.stdin.on("error", (error) => debug(`upstream stdin: ${error.message}`));
  child.on("error", (error) => debug(`upstream error: ${error.message}`));
  child.once("close", (code, signal) => upstreamClosed(state, code, signal));
  pumpJsonLines(child.stdout, (msg) => receive(state, msg));
  return state;
}

async function ensureUpstream() {
  if (stopping) await stopping;
  if (closing) throw new Error("cua_repl bridge is shutting down");
  if (starting) return starting;
  if (current) return current;
  const state = spawnUpstream();
  starting = (async () => {
    if (initializeMessage) {
      await internalRequest(state, "initialize", initializeMessage.params);
      writeLine(state.child.stdin, { jsonrpc: "2.0", method: "notifications/initialized" });
    }
    if (state.exited) throw new Error("cua_repl exited during initialization");
    return state;
  })();
  try { return await starting; }
  catch (error) { await stopUpstream(); throw error; }
  finally { starting = undefined; }
}

function endTurn(state) {
  if (!turnHasActivity) return Promise.resolve();
  const params = { name: "turn_ended", arguments: { hook_event_name: "Stop", session_id: sessionId, turn_id: turnId } };
  turnId = randomUUID();
  turnHasActivity = false;
  debug("turn_ended sent");
  state.turnEnding = internalRequest(state, "tools/call", params)
    .catch((error) => debug(`turn_ended: ${error.message}`));
  return state.turnEnding;
}

async function terminate(state) {
  if (state.exited) return;
  state.child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (!state.exited) state.child.kill("SIGKILL");
  }, GRACE_MS);
  await state.closed;
  clearTimeout(timer);
}

function stopUpstream() {
  if (stopping) return stopping;
  const state = current;
  if (!state) return Promise.resolve();
  state.expected = true;
  stopping = (async () => {
    await state.turnEnding;
    if (!state.exited) await endTurn(state);
    await terminate(state);
  })().finally(() => { stopping = undefined; });
  return stopping;
}

function checkIdle() {
  const state = current;
  if (!state || starting || stopping || state.pending.size || closing) return;
  const idle = Date.now() - lastActivity;
  if (idle >= SHUTDOWN_MS) {
    debug(`idle shutdown pid=${state.child.pid}`);
    void stopUpstream();
  } else if (idle >= IDLE_MS && !state.internal.size) {
    void endTurn(state);
  }
}
setInterval(checkIdle, Math.max(25, Math.min(1000, IDLE_MS / 4, SHUTDOWN_MS / 4))).unref();

// ---- Claude Code → 上游；首次握手取真实能力，后续重启私下重放 ----
function withCapabilities(msg) {
  const caps = isObject(msg.params.capabilities) ? { ...msg.params.capabilities } : {};
  const elic = isObject(caps.elicitation) ? { ...caps.elicitation } : {};
  if (String(msg.params.protocolVersion ?? "") >= "2025-11-25") elic.form = isObject(elic.form) ? elic.form : {};
  return { ...msg, params: { ...msg.params, capabilities: { ...caps, elicitation: elic } } };
}

async function forward(msg) {
  if (!isObject(msg) || closing) return;
  if (msg.method === "tools/call" && !ENABLED_TOOLS.has(msg.params?.name)) {
    writeLine(process.stdout, { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `tool '${msg.params?.name}' is not exposed by this bridge` } });
    return;
  }
  if (msg.method === "tools/list" && toolsCache && (!current || stopping)) {
    writeLine(process.stdout, { jsonrpc: "2.0", id: msg.id, result: toolsCache });
    return;
  }
  // 未启动时的通知无需唤醒；initialized 在重启握手中重放。
  if (!msg.method || msg.method.startsWith("notifications/")) {
    if (current && !stopping) {
      lastActivity = Date.now();
      writeLine(current.child.stdin, msg);
    }
    return;
  }
  const state = await ensureUpstream();
  if (closing || state.exited) throw new Error("cua_repl unavailable");
  if (msg.method === "initialize" && isObject(msg.params)) {
    msg = withCapabilities(msg);
    initializeMessage = msg;
  }
  if (msg.method === "tools/call") {
    const meta = { ...msg.params._meta, "x-codex-turn-metadata": { session_id: sessionId, turn_id: turnId } };
    msg = { ...msg, params: { ...msg.params, _meta: meta } };
    turnHasActivity = true;
  }
  if (Object.hasOwn(msg, "id")) state.pending.set(msg.id, msg.method);
  lastActivity = Date.now();
  writeLine(state.child.stdin, msg);
}

async function shutdown() {
  if (closing) return;
  closing = true;
  await stopUpstream();
  process.exit(0);
}
pumpJsonLines(process.stdin, (msg) => {
  void forward(msg).catch((error) => {
    if (Object.hasOwn(msg, "id")) replyError(msg.id, error);
    else debug(error.message);
  });
}, () => { void shutdown(); });
process.stdout.on("error", (error) => {
  if (error.code === "EPIPE") void shutdown();
  else throw error;
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => { void shutdown(); });
