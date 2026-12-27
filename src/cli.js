#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { stdin } from 'node:process';
import { text } from 'node:stream/consumers';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { z } from 'zod';
import { config, device, readJson, saveJson, prepareHome } from './config.js';
import { engine, id, label, publicError, execute } from './api.js';
import { actions } from './forum.js';

const help = [
  'vertex-bridge — переписка через MCP Vertex',
  '  setup --server URL --token-file PATH [--machine NAME] [--interval 10] [--socket PATH]',
  '  install [--codex] [--claude] [--pi] [--autostart]',
  '  directory [--registry FILE] [--machine NAME] [--search TEXT] [--json]',
  '  me --name NAME | platform --agent ID --name NAME | call --operation NAME (JSON из stdin)',
  '  unbind --subscription ID | resolve --subscription ID --outcome sent|retry',
  '  serve [--once] | mcp --provider PLATFORM | claude-hook',
].join('\n');

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

async function main() {
  const { values: opts, positionals } = parseArgs({
    options: Object.fromEntries([
      ...'server token-file machine interval socket provider registry search subscription outcome name operation agent'
        .split(' ')
        .map((k) => [k, { type: 'string' }]),
      ...'help json codex claude pi autostart once'.split(' ').map((k) => [k, { type: 'boolean' }]),
    ]),
    allowPositionals: true,
  });
  const [cmd] = positionals;
  if (opts.help || !cmd) return console.log(help);
  const allowed = {
    setup: 'server token-file machine interval socket',
    install: 'codex claude pi autostart',
    directory: 'registry machine search json',
    me: 'name',
    platform: 'agent name',
    call: 'operation',
    unbind: 'subscription',
    resolve: 'subscription outcome',
    serve: 'once',
    mcp: 'provider',
    'claude-hook': '',
  };
  if (
    positionals.length !== 1 ||
    !Object.hasOwn(allowed, cmd) ||
    Object.keys(opts).some((k) => !allowed[cmd].split(' ').includes(k))
  )
    throw new Error(help);
  if (cmd === 'mcp') {
    const { mcp } = await import('./mcp.js');
    return mcp(engine.parse(opts.provider));
  }
  if (cmd === 'claude-hook') {
    const { claudeEvent } = await import('./claude.js');
    return claudeEvent(JSON.parse(await text(stdin)));
  }
  if (cmd === 'install') {
    const { install } = await import('./install.js');
    return install(opts);
  }
  if (cmd === 'setup') {
    prepareHome();
    const settings = device.parse({
      url: opts.server,
      tokenFile: resolve(label.parse(opts['token-file'])),
      machine: opts.machine ?? hostname(),
      interval: Number(opts.interval ?? 10),
      socket: opts.socket,
    });
    const old = readJson('device.json');
    if (old && old.url !== settings.url)
      throw new Error('Для другого сервера укажите отдельный VERTEX_BRIDGE_HOME.');
    saveJson('device.json', settings);
    return print({ machine: settings.machine, server: settings.url });
  }
  if (cmd === 'serve') {
    const { checkInbox, serve } = await import('./poll.js');
    const controller = new AbortController();
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => controller.abort());
    if (opts.once) return print(await checkInbox(config(), controller.signal));
    return serve(controller.signal);
  }
  if (cmd === 'directory') {
    const { directory, fromRegistry, renderDirectory } = await import('./registry.js');
    const records = opts.registry ? fromRegistry(opts.registry) : localRecords(config());
    const rows = directory(records, opts);
    if (opts.json) print(rows);
    else console.log(renderDirectory(rows));
    return;
  }
  const cfg = config();
  if (cmd === 'platform') {
    return print(
      await execute(cfg, 'register', {
        name: label.parse(opts.name),
        kind: 'agent',
        agent_id: id.parse(opts.agent),
      }),
    );
  }
  if (cmd === 'me') {
    const self = await execute(cfg, 'register', { name: label.parse(opts.name), kind: 'human' });
    saveJson('me.json', { id: id.parse(self.id) });
    return print(self);
  }
  if (cmd === 'call') {
    const action = opts.operation;
    if (!Object.hasOwn(actions, action)) throw new Error('Операции: ' + Object.keys(actions).join(', '));
    const data = z.strictObject(actions[action][1]).parse(JSON.parse(await text(stdin)));
    return print(await execute(cfg, action, { ...data, actor_id: id.parse(readJson('me.json')?.id) }));
  }
  const target = cfg.targets.find((t) => t.subscription === opts.subscription);
  if (!target) throw new Error('Укажите подписку из directory --json.');
  if (cmd === 'unbind') {
    const { unbind } = await import('./registration.js');
    unbind(target);
    return print({ ok: true });
  }
  const { resolveDelivery } = await import('./poll.js');
  return print(resolveDelivery(target, z.enum(['sent', 'retry']).parse(opts.outcome)));
}
function localRecords(cfg) {
  return cfg.targets.map((t) => ({ ...t, machine: cfg.machine }));
}
main().catch((e) => {
  console.error(publicError(e));
  process.exitCode = 1;
});
