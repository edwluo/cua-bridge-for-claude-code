// 职责：隔离测试用 MCP 上游，不加载 cua 或连接 Sky。
// 消费：JSON-lines 请求及测试专用环境变量。
// 产出：协议回包、按 pid 区分的消息记录。
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = (event) => appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, ...event }) + '\n');
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
log({ event: 'start' });
process.on('SIGTERM', () => {
  log({ event: 'term' });
  if (!process.env.FAKE_IGNORE_TERM) process.exit(0);
});
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  log({ event: 'message', msg });
  if (!msg.method || !Object.hasOwn(msg, 'id')) return;
  if (msg.params?.arguments?.code === 'exit') process.exit(7);
  if (msg.params?.arguments?.code === 'hold') return;
  if (msg.params?.arguments?.code === 'elicit') send({ id: 'approval', method: 'elicitation/create', params: { message: 'test' } });
  if (msg.params?.name === 'turn_ended' && process.env.FAKE_IGNORE_TURN) return;
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
  } else if (msg.method === 'tools/list') {
    send({ id: msg.id, result: { tools: ['js', 'js_reset', 'turn_ended'].map((name) => ({ name, inputSchema: { type: 'object' } })) } });
  } else send({ id: msg.id, result: { echo: msg.params } });
});
