import { once } from 'node:events';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import WebSocket from 'ws';

function socketPath() {
  const root = process.env.CODEX_HOME || join(homedir(), '.codex');
  return join(root, 'app-server-control', 'app-server-control.sock');
}

// The running app server owns the conversation. Never start a second writer.
export async function withCodex(socket, operation) {
  const ws = new WebSocket('ws://localhost/', {
    createConnection: () => connect(socket || socketPath()),
    handshakeTimeout: 5000,
    perMessageDeflate: false,
  });
  let seq = 0;
  let pending;
  function failed() {
    pending?.reject(new Error('Codex App Server: соединение прервано.'));
  }
  ws.on('error', failed);
  ws.on('close', failed);
  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      failed();
      return;
    }
    if (msg.method || !pending || msg.id !== pending.id) return;
    if (msg.error) {
      const error = new Error('Ошибка Codex ' + pending.method + ' (' + msg.error.code + ').');
      error.rejected = true;
      error.activeWriter = msg.error.message?.includes('already has an active writer');
      pending.reject(error);
    } else pending.resolve(msg.result);
  });
  async function rpc(method, params) {
    if (ws.readyState !== WebSocket.OPEN) throw new Error('Нет соединения с Codex.');
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending = { id: ++seq, method, resolve, reject };
        timer = setTimeout(() => reject(new Error('Codex: нет подтверждения ' + method)), 15000);
        ws.send(JSON.stringify({ id: seq, method, params }));
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }
  try {
    await once(ws, 'open');
    await rpc('initialize', {
      clientInfo: { name: 'vertex_bridge', title: 'Vertex Bridge', version: '0.2.2' },
      capabilities: { experimentalApi: true },
    });
    ws.send(JSON.stringify({ method: 'initialized' }));
    return await operation(rpc);
  } finally {
    ws.terminate();
  }
}

export function codexWake(socket, threadId, content, key, beforeSend) {
  return withCodex(socket, async (rpc) => {
    // Checking the native queue also rejects archived threads.
    let cursor = null;
    let queued = false;
    do {
      const page = await rpc('thread/queue/list', { threadId, cursor });
      if (page.data.some((v) => v.clientUserMessageId === key)) {
        queued = true;
        break;
      }
      if (page.data.length) return 'busy';
      cursor = page.nextCursor;
    } while (cursor);
    const { thread } = await rpc('thread/read', { threadId, includeTurns: false });
    if (thread.id !== threadId) throw new Error('Codex вернул другой диалог.');
    if (queued && thread.status.type !== 'notLoaded') return 'queued';
    if (thread.status.type === 'active') return 'busy';
    if (!['idle', 'notLoaded'].includes(thread.status.type)) throw new Error('Диалог Codex недоступен.');
    // Desktop and the daemon share the durable queue, but only one can own a thread.
    beforeSend();
    if (!queued) {
      const { queuedSubmission } = await rpc('thread/queue/add', {
        threadId,
        clientUserMessageId: key,
        input: [{ type: 'text', text: content, text_elements: [] }],
      });
      if (queuedSubmission?.clientUserMessageId !== key) throw new Error('Сигнал не подтверждён Codex.');
    }
    if (thread.status.type === 'notLoaded') {
      try {
        const resumed = await rpc('thread/resume', { threadId, excludeTurns: true });
        if (resumed.thread.id !== threadId) throw new Error('Диалог Codex изменился.');
      } catch (e) {
        // An existing writer watches the shared queue. A different failure after enqueue is not a rejection of the message.
        if (!e.activeWriter)
          throw new Error('Сигнал в очереди Codex, возобновление диалога не подтверждено.', { cause: e });
      }
    }
    return 'queued';
  });
}
