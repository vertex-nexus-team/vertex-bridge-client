import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { home, localThread, prepareHome, readJson, saveJson } from './config.js';

export const NOTICE = 'В Vertex есть новое сообщение.';

function record(provider, threadId) {
  return 'session.' + provider + '.' + localThread(provider, threadId) + '.json';
}

// Local host API. Neither the notice nor the destination is supplied by the network.
export async function openSession(provider, threadId, { busy, notify }, root = home) {
  if (['codex', 'claude'].includes(provider))
    throw new Error('Для этой платформы есть встроенное подключение.');
  prepareHome(root);
  const file = record(provider, threadId);
  const path = join(root, randomUUID() + '.sock');
  if (Buffer.byteLength(path) > 103) throw new Error('Укажите более короткий путь VERTEX_BRIDGE_HOME.');
  let sending = false;
  const server = createServer((client) => {
    client.on('error', () => client.destroy());
    client.setTimeout(5000, () => client.destroy());
    client.once('data', async (data) => {
      try {
        if (data.toString() !== 'wake\n' || readJson(file, null, root)?.path !== path)
          return client.destroy();
        if (sending || busy()) return client.end('busy\n');
        sending = true;
        try {
          await notify(NOTICE);
          client.end('queued\n');
        } finally {
          sending = false;
        }
      } catch {
        client.destroy();
      }
    });
  });
  server.listen(path);
  await once(server, 'listening');
  try {
    saveJson(file, { path }, root);
  } catch (e) {
    server.close();
    throw e;
  }
  return () => {
    server.close();
    if (readJson(file, null, root)?.path === path) rmSync(join(root, file), { force: true });
  };
}

export async function sessionWake(provider, threadId, beforeSend) {
  const file = record(provider, threadId);
  const session = readJson(file);
  if (!session) return 'offline';
  const client = connect(session.path);
  client.setTimeout(5000, () => client.destroy(new Error('Среда не ответила.')));
  try {
    await once(client, 'connect');
    if (readJson(file)?.path !== session.path) return 'offline';
    beforeSend();
    client.write('wake\n');
    let reply = '';
    for await (const data of client) reply += data;
    if (reply === 'queued\n') return 'queued';
    if (reply === 'busy\n') return 'busy';
    throw new Error('Нет подтверждения от среды.');
  } finally {
    client.destroy();
  }
}
