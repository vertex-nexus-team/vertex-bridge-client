import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { broker, command, temp } from './fixture.js';

test('Codex cold start waits for ChatGPT, reconciles failed turns after restart and never repeats work', async (t) => {
  const dir = temp(t);
  process.env.VERTEX_BRIDGE_HOME = dir;
  const { config, bindingFile, saveJson, readJson } = await import('../src/config.js');
  const { checkInbox, resolveDelivery } = await import('../src/poll.js');
  const actor = randomUUID(), channel = randomUUID(), subscription = randomUUID(), threadId = randomUUID();
  const target = {
    provider: 'codex', threadId, subscription, targetId: actor, id: actor,
    name: 'Test', responsibilities: 'Test', how_to_contact: 'Test',
    kind: 'agent', origin: 'external', linked: true,
  };
  const events = [1, 2, 3, 4].map((seq) => ({
    actor_id: actor, channel_id: channel, message_id: randomUUID(), reason: 'direct', root_id: randomUUID(), seq,
  }));
  let available = 1;
  const server = await broker(t, ({ body }) => {
    const pos = body.subscriptions[0].positions[channel] ?? 0;
    return { items: pos < available ? [events[pos]] : [] };
  });
  const socket = join(dir, 'codex.sock');
  const tokenFile = join(dir, 'pat');
  writeFileSync(tokenFile, 'device');
  saveJson('device.json', { socket, tokenFile, url: server.url, interval: 10, machine: 'test' });
  saveJson(bindingFile('codex', threadId), target);
  const position = () => readJson('position.' + subscription + '.json', { positions: {} });
  const poll = async () => (await checkInbox(config()))[0]?.status;
  const restart = async () => JSON.parse(await command(dir, ['serve', '--once']))[0]?.status;
  const local = createServer();
  const app = new WebSocketServer({ server: local });
  local.listen(socket);
  await once(local, 'listening');
  t.after(() => { app.close(); local.close(); });
  const sent = [], turns = [], queue = [];
  let online = false, state = 'notLoaded', resumes = 0, worked = false;
  const finish = (status) => {
    const { clientUserMessageId } = queue.shift();
    turns.unshift({
      id: randomUUID(), status, completedAt: 1,
      error: status === 'failed' ? { message: 'workspace routing discovery failed' } : null,
      items: [{ type: 'userMessage', clientId: clientUserMessageId }],
    });
    state = 'notLoaded';
  };
  app.on('connection', (ws) => ws.on('message', (raw) => {
    const { method, params, id } = JSON.parse(raw);
    if (method === 'initialized') return;
    let result = {};
    if (method.startsWith('thread/')) assert.equal(params.threadId, threadId);
    switch (method) {
      case 'initialize': break;
      case 'account/read': result = { account: { type: 'chatgpt' } }; break;
      case 'account/rateLimits/read':
        if (!online) return ws.send(JSON.stringify({ id, error: { code: 403, message: 'Forbidden' } }));
        result = { rateLimits: {} };
        break;
      case 'thread/read':
        result = { thread: { id: threadId, status: { type: state }, modelProvider: 'openai' } };
        break;
      case 'thread/queue/list': result = { data: queue }; break;
      case 'thread/turns/list': result = { data: turns }; break;
      case 'thread/items/list': {
        const turn = turns.find((x) => x.id === params.turnId);
        result = { data: turn.items.map((item) => ({ item, turnId: turn.id })) };
        if (worked) result.data.push({ item: { type: 'mcpToolCall' }, turnId: turn.id });
        break;
      }
      case 'thread/queue/add':
        sent.push(params.clientUserMessageId);
        queue.push(params);
        result = { queuedSubmission: params };
        break;
      case 'thread/resume':
        resumes++;
        assert.deepEqual(params.config, { thread_unload_delay_secs: 2 });
        state = 'active';
        result = { thread: { id: threadId } };
        break;
      default: assert.fail(method);
    }
    ws.send(JSON.stringify({ id, result }));
  }));

  assert.equal(await poll(), 'waitingForCodex');
  assert.equal(await restart(), 'waitingForCodex');
  assert.equal(resumes, 0);
  assert.deepEqual(sent, []);
  online = true;
  assert.equal(await poll(), 'queued');
  assert.deepEqual(position().positions, {});
  assert.equal(await restart(), 'queued');
  assert.equal(sent.length, 1);
  finish('failed');
  turns[0].completedAt = Math.floor(Date.now() / 1000);
  assert.equal(await poll(), 'retrying');
  turns[0].completedAt = 1;
  online = false;
  assert.equal(await restart(), 'waitingForCodex');
  online = true;
  assert.equal(await restart(), 'queued');
  finish('failed');
  assert.equal(await restart(), 'queued');
  const key = 'vertex-' + subscription + '-' + events[0].message_id;
  assert.deepEqual(sent, [key, key + '-retry-1', key + '-retry-2']);
  finish('completed');
  assert.equal(await restart(), 'delivered');
  assert.equal(await poll(), undefined);
  assert.deepEqual(position(), { positions: { [channel]: 1 } });
  assert.equal(resumes, 3);

  available++;
  assert.equal(await poll(), 'queued');
  finish('failed');
  saveJson('read.' + subscription + '.json', { [channel]: 2 });
  assert.equal(await restart(), 'delivered');
  available++;
  assert.equal(await poll(), 'queued');
  finish('interrupted');
  assert.equal(await restart(), 'delivered');
  available++;
  assert.equal(await poll(), 'queued');
  finish('failed');
  worked = true;
  assert.equal(await restart(), 'uncertain');
  assert.equal(await poll(), 'uncertain');
  assert.equal(sent.length, 6);
  assert.deepEqual(resolveDelivery(target, 'sent'), { positions: { [channel]: 4 } });
});
