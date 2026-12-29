import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { temp } from './fixture.js';

const run = promisify(execFile);
const linux = { skip: process.platform !== 'linux' };
const cli = join(import.meta.dirname, '../src/cli.js');

function fixture(t) {
  const home = temp(t);
  const bin = join(home, '.local/bin');
  mkdirSync(bin, { recursive: true });
  const env = { HOME: home, PATH: bin + ':/usr/bin:/bin' };
  const stub = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  stub('systemctl', 'echo "$*" >> "$HOME/units"');
  stub('codex', 'case "$*" in "mcp list --json") echo "[]";; "mcp add "*) exit 0;; *) exit 1;; esac');
  const service = join(home, '.config/systemd/user/vertex-bridge-codex.service');
  const bridge = (...args) => run(process.execPath, [cli, ...args], { env });
  const setup = (...args) => bridge('setup', '--server', 'https://example.org/', '--token-file', join(home, 'pat'), ...args);
  const units = () => readFileSync(join(home, 'units'), 'utf8').trim().split('\n');
  return { home, env, stub, service, bridge, setup, units };
}

async function appServer(t, root) {
  const socket = join(root, 'app-server-control/app-server-control.sock');
  mkdirSync(dirname(socket), { recursive: true });
  const server = createServer();
  const app = new WebSocketServer({ server });
  const requests = [];
  app.on('connection', (ws) => ws.on('message', (raw) => {
    const { method, id } = JSON.parse(raw);
    if (method === 'initialized') return;
    requests.push(method);
    ws.send(JSON.stringify({ id, result: {} }));
  }));
  server.listen(socket);
  await once(server, 'listening');
  t.after(() => {
    app.close();
    server.close();
  });
  return requests;
}

test('connect.sh enables Codex before Bridge and checks the App Server on every install', linux, async (t) => {
  const { home, env, stub, service, units } = fixture(t);
  stub('npm', 'echo bridge.tgz');
  stub('vertex-bridge', 'exec "$NODE" "$CLI" "$@"');
  const requests = await appServer(t, join(home, '.codex'));
  const connect = () => run('/bin/bash', [join(import.meta.dirname, '../connect.sh'), 'codex'], {
    env: { ...env, CLI: cli, NODE: process.execPath },
  });
  const first = connect();
  first.child.stdin.end('https://example.org/\nfixture-pat\n');
  await first;
  const profile = join(home, '.vertex-bridge/device.json');
  const original = readFileSync(profile, 'utf8');
  const unit = readFileSync(service, 'utf8');
  assert.match(unit, /^Before=vertex-bridge\.service$/m);
  assert.match(unit, /^WantedBy=vertex-bridge\.service$/m);
  assert.match(unit, /^ExecStart=%h\/\.local\/bin\/codex app-server daemon start$/m);
  assert.match(unit, /^ExecStartPost=.*app-server-control\.sock$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.deepEqual(units(), [
    '--user daemon-reload',
    '--user enable --now vertex-bridge-codex.service',
    '--user enable --now vertex-bridge.service',
  ]);
  await connect();
  assert.equal(readFileSync(profile, 'utf8'), original);
  assert.equal(readFileSync(service, 'utf8'), unit);
  assert.deepEqual(requests, ['initialize', 'initialize']);
});

test('Codex respects a custom home and reports a missing App Server', linux, async (t) => {
  const { home, env, bridge, service, setup } = fixture(t);
  env.CODEX_HOME = join(home, 'custom %s');
  await setup();
  const install = () => bridge('install', '--codex', '--autostart');
  await assert.rejects(install(), /Нет связи с Codex/);
  assert.ok(readFileSync(service, 'utf8').includes('custom %%s/app-server-control/'));
  const requests = await appServer(t, env.CODEX_HOME);
  await install();
  assert.deepEqual(requests, ['initialize']);
  writeFileSync(service, '# custom');
  await assert.rejects(install(), /оставлен без изменений/);
  assert.equal(readFileSync(service, 'utf8'), '# custom');
});

test('standalone autostart, Pi and an external socket do not install a Codex daemon', linux, async (t) => {
  const { home, bridge, setup, units, service } = fixture(t);
  await setup();
  await bridge('install', '--autostart');
  await bridge('install', '--pi', '--autostart');
  await setup('--socket', join(home, 'external.sock'));
  await bridge('install', '--codex', '--autostart');
  assert.equal(existsSync(service), false);
  assert.equal(units().some((line) => line.includes('codex')), false);
});
