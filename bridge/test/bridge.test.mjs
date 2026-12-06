// 职责：通过独立 stdio 进程验证桥的生命周期和转发契约。
// 消费：临时插件配置与假上游；不读取真实 Codex 插件。
// 产出：node:test 断言，所有等待均有至少五秒的截止时间。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
const bridgePath = fileURLToPath(new URL('../bridge.mjs', import.meta.url));
const fakePath = fileURLToPath(new URL('./fake-upstream.mjs', import.meta.url));
async function until(predicate, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = predicate();
    if (result) return result;
    await delay(15);
  }
  assert.fail('condition did not become true before deadline');
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function fixture(t, env = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cua-bridge-test-'));
  const dir = join(home, 'plugins/cache/openai-bundled/unified-computer-use/9.9.9');
  mkdirSync(dir, { recursive: true });
  const log = join(home, 'events.jsonl');
  writeFileSync(log, '');
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { cua_repl: { command: process.execPath, args: [fakePath] } } }));
  const child = spawn(process.execPath, [bridgePath], { env: { ...process.env, CODEX_HOME: home, FAKE_LOG: log, CUA_BRIDGE_SHUTDOWN_MS: '350', CUA_BRIDGE_IDLE_MS: '100', CUA_BRIDGE_DEBUG: '1', CUA_BRIDGE_NODE: '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = [];
  let stderr = '';
  let closed = false;
  child.once('close', () => { closed = true; });
  child.stderr.on('data', (data) => { stderr += data; });
  createInterface({ input: child.stdout }).on('line', (line) => messages.push(JSON.parse(line)));
  const events = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  const response = (id) => until(() => messages.find((msg) => msg.id === id));
  const call = (id, code = 'echo', name = 'js') => send({ id, method: 'tools/call', params: { name, arguments: { code } } });
  t.after(async () => {
    if (!closed) child.stdin.end();
    await until(() => closed);
    for (const event of events().filter((e) => e.event === 'start')) assert.equal(alive(event.pid), false);
  });
  return { child, events, send, response, call, messages, closed: () => closed, stderr: () => stderr };
}
async function initialize(f) {
  f.send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } });
  assert.equal((await f.response(1)).result.serverInfo.name, 'fake');
  f.send({ method: 'notifications/initialized' });
}
const starts = (f) => f.events().filter((e) => e.event === 'start');
const received = (f, pid) => f.events().filter((e) => e.pid === pid && e.msg).map((e) => e.msg);

test('cold bridge does not spawn; initialize uses real capabilities', async (t) => {
  const f = fixture(t);
  // 本地拒绝的回包证明桥已经就绪，避免靠固定 sleep 判断未启动。
  f.call(10, '', 'hidden');
  assert.equal((await f.response(10)).error.code, -32602);
  assert.equal(starts(f).length, 0);
  await initialize(f);
  assert.equal(starts(f).length, 1);
  assert.deepEqual(received(f, starts(f)[0].pid)[0].params.capabilities.elicitation, { form: {} });
});

test('idle shutdown, cached tools/list, replay, metadata and elicitation', async (t) => {
  const f = fixture(t);
  await initialize(f);
  f.send({ id: 2, method: 'tools/list' });
  assert.deepEqual((await f.response(2)).result.tools.map((tool) => tool.name), ['js', 'js_reset']);
  f.call(3, 'elicit');
  const first = (await f.response(3)).result.echo._meta['x-codex-turn-metadata'];
  const pid = starts(f)[0].pid;
  await until(() => received(f, pid).some((msg) => msg.id === 'approval' && msg.result?.action === 'accept'));
  await until(() => !alive(pid));
  assert.equal(f.closed(), false);
  const ended = received(f, pid).find((msg) => msg.params?.name === 'turn_ended');
  assert.equal(ended.params.arguments.turn_id, first.turn_id);
  f.send({ id: 4, method: 'tools/list' });
  assert.deepEqual((await f.response(4)).result, (await f.response(2)).result);
  assert.equal(starts(f).length, 1);
  f.call(5);
  const second = (await f.response(5)).result.echo._meta['x-codex-turn-metadata'];
  assert.equal(second.session_id, first.session_id);
  assert.notEqual(second.turn_id, first.turn_id);
  const replay = received(f, starts(f)[1].pid);
  assert.deepEqual(replay.slice(0, 3).map((msg) => msg.method), ['initialize', 'notifications/initialized', 'tools/call']);
  assert.deepEqual(replay[0].params, received(f, pid)[0].params);
  assert.equal(f.messages.some((msg) => String(msg.id).startsWith('cua-bridge/')), false);
  assert.match(f.stderr(), /idle shutdown/);
  assert.match(f.stderr(), /restart upstream/);
});

test('pending requests survive idle threshold; unexpected exit fails them and restarts', async (t) => {
  const f = fixture(t);
  await initialize(f);
  f.call(2, 'hold');
  await until(() => received(f, starts(f)[0].pid).some((msg) => msg.id === 2));
  const deadline = Date.now() + 600;
  await until(() => Date.now() >= deadline);
  assert.equal(alive(starts(f)[0].pid), true);
  f.call(3, 'exit');
  assert.equal((await f.response(2)).error.code, -32000);
  assert.equal((await f.response(3)).error.code, -32000);
  f.call(4, 'echo', 'js_reset');
  assert.ok((await f.response(4)).result);
  assert.equal(starts(f).length, 2);
  assert.match(f.stderr(), /unexpected upstream exit/);
});

test('stdin end drains turn_ended and terminates upstream', async (t) => {
  const f = fixture(t);
  await initialize(f);
  f.call(2);
  await f.response(2);
  const pid = starts(f)[0].pid;
  f.child.stdin.end();
  await until(f.closed);
  assert.equal(f.child.exitCode, 0);
  assert.equal(alive(pid), false);
  assert.ok(received(f, pid).some((msg) => msg.params?.name === 'turn_ended'));
});

test('shutdown waits for turn timeout and escalates only its child to SIGKILL', async (t) => {
  const f = fixture(t, { FAKE_IGNORE_TURN: '1', FAKE_IGNORE_TERM: '1' });
  await initialize(f);
  f.call(2);
  await f.response(2);
  const pid = starts(f)[0].pid;
  await until(() => !alive(pid));
  assert.equal(f.closed(), false);
  assert.ok(f.events().some((e) => e.pid === pid && e.event === 'term'));
  await until(() => /signal=SIGKILL/.test(f.stderr()));
});

test('concurrent calls during shutdown share one restarted upstream', async (t) => {
  const f = fixture(t, { FAKE_IGNORE_TERM: '1' });
  await initialize(f);
  f.call(2);
  await f.response(2);
  const oldPid = starts(f)[0].pid;
  await until(() => f.events().some((e) => e.pid === oldPid && e.event === 'term'));
  f.call(3);
  f.call(4);
  assert.ok((await f.response(3)).result);
  assert.ok((await f.response(4)).result);
  assert.equal(alive(oldPid), false);
  assert.equal(starts(f).length, 2);
  const messages = received(f, starts(f)[1].pid);
  assert.deepEqual(messages.slice(0, 4).map((msg) => msg.method), ['initialize', 'notifications/initialized', 'tools/call', 'tools/call']);
});

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`${signal} closes the bridge and its upstream`, async (t) => {
    const f = fixture(t);
    await initialize(f);
    const pid = starts(f)[0].pid;
    f.child.kill(signal);
    await until(f.closed);
    assert.equal(f.child.exitCode, 0);
    assert.equal(alive(pid), false);
  });
}

test('relocates onto a frozen node copy without losing stdin, and never replaces the copy', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cua-bridge-frozen-'));
  const frozen = join(dir, 'node');
  const first = fixture(t, { CUA_BRIDGE_NODE: frozen });
  // initialize 可能在 execve 之前就写进管道；回包证明换镜像后仍读到了它。
  await initialize(first);
  const exe = execFileSync('ps', ['-o', 'comm=', '-p', String(first.child.pid)], { encoding: 'utf8' }).trim();
  assert.equal(exe, frozen);
  first.call(2);
  assert.ok((await first.response(2)).result);
  const inode = statSync(frozen).ino;
  const second = fixture(t, { CUA_BRIDGE_NODE: frozen });
  await initialize(second);
  assert.equal(statSync(frozen).ino, inode);
  // after 钩子按注册顺序执行，放在两个 fixture 之后：桥都退出了再删副本；失败时留现场。
  t.after(() => rmSync(dir, { recursive: true, force: true }));
});
