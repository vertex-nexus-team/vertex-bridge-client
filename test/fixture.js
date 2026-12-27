import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { text } from 'node:stream/consumers';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
export function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function command(dir, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [cli, ...args],
      { env: { HOME: dir, VERTEX_BRIDGE_HOME: dir } },
      (err, stdout, stderr) => {
        if (err) reject(new Error(stderr));
        else resolve(stdout);
      },
    );
    child.stdin.end(input);
  });
}

export async function broker(t, handle) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const raw = await text(req);
    const rpc = JSON.parse(raw);
    const call = {
      operation: rpc.params.arguments.operationId,
      rpc,
      path: req.url,
      method: req.method,
      auth: req.headers.authorization,
      key: req.headers['idempotency-key'],
      body: rpc.params.arguments.inputs.body,
    };
    calls.push(call);
    const data = await handle(call);
    if (typeof data === 'number') res.writeHead(data);
    else res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      typeof data === 'number'
        ? ''
        : JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { structuredContent: { status: 200, body: data } },
          }),
    );
  }).listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  return { calls, url: 'http://127.0.0.1:' + server.address().port };
}

export async function mcp(t, dir, platform, session) {
  const c = new Client({ name: 'fixture', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp', '--provider', platform],
    env: {
      HOME: dir,
      VERTEX_BRIDGE_HOME: dir,
      ...(platform === 'codex'
        ? {}
        : { [platform === 'claude' ? 'CLAUDE_CODE_SESSION_ID' : 'VERTEX_BRIDGE_SESSION_ID']: session }),
    },
  });
  await c.connect(transport);
  t.after(() => c.close());
  return (name, args = {}, threadId = session) =>
    c.callTool({ name, arguments: args, ...(platform === 'codex' ? { _meta: { threadId } } : {}) });
}
