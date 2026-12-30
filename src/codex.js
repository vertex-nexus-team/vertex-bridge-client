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

// A local WebSocket can work before ChatGPT is reachable. Ask Codex itself,
// using its own provider and credentials. Never forward a Vertex token.
async function ready(rpc, thread) {
  if (thread.modelProvider !== 'openai') return true;
  try {
    const { account } = await rpc('account/read', { refreshToken: false });
    if (!account) return false;
    if (account.type !== 'chatgpt') return true;
    const result = await rpc('account/rateLimits/read', { excludeResetCreditDetails: true });
    return Boolean(result?.rateLimits);
  } catch {
    return false;
  }
}

async function findTurn(rpc, threadId, key) {
  const page = await rpc('thread/turns/list', {
    threadId, limit: 16, sortDirection: 'desc', itemsView: 'summary', deferImages: true,
  });
  return page.data.find((turn) =>
    turn.items.some((item) => item.type === 'userMessage' && item.clientId === key),
  );
}

async function failedBeforeWork(rpc, threadId, turn, key) {
  if (turn.status !== 'failed' || !/workspace routing discovery failed/i.test(turn.error?.message ?? ''))
    return false;
  // Summaries may omit tools. Verify the complete turn consists of our input alone.
  const page = await rpc('thread/items/list', { threadId, turnId: turn.id, limit: 2, deferImages: true });
  const [entry] = page.data;
  return !page.nextCursor && page.data.length === 1 && entry.turnId === turn.id &&
    entry.item.type === 'userMessage' && entry.item.clientId === key;
}

export function codexWake(socket, threadId, content, baseKey, { pending, beforeSend, isRead }) {
  return withCodex(socket, async (rpc) => {
    let attempt = pending?.attempt ?? 0;
    const keyFor = (n) => n ? baseKey + '-retry-' + n : baseKey;
    // Checking the native queue also rejects archived threads.
    let cursor = null;
    let queued = false;
    do {
      const page = await rpc('thread/queue/list', { threadId, cursor });
      if (page.data.some((v) => v.clientUserMessageId === keyFor(attempt))) {
        queued = true;
        break;
      }
      if (page.data.length) return 'busy';
      cursor = page.nextCursor;
    } while (cursor);
    const { thread } = await rpc('thread/read', { threadId, includeTurns: false });
    if (thread.id !== threadId) throw new Error('Codex вернул другой диалог.');
    if (pending && !queued) {
      // Only a matching terminal turn proves that an accepted queue entry ran.
      const turn = await findTurn(rpc, threadId, keyFor(attempt));
      if (!turn) return thread.status.type === 'active' ? 'busy' : 'uncertain';
      if (turn.status === 'inProgress') return 'busy';
      if (turn.status === 'completed' || turn.status === 'interrupted') return 'delivered';
      // Do not replay a turn that may already have performed work.
      if (!(await failedBeforeWork(rpc, threadId, turn, keyFor(attempt)))) return 'uncertain';
      if (isRead()) return 'delivered';
      const delay = Math.min(300, 10 * 2 ** attempt);
      if (Date.now() < (turn.completedAt ?? 0) * 1000 + delay * 1000) return 'retrying';
      attempt++;
    }
    if (queued && thread.status.type !== 'notLoaded') return 'queued';
    if (thread.status.type === 'active') return 'busy';
    if (!['idle', 'notLoaded'].includes(thread.status.type)) throw new Error('Диалог Codex недоступен.');
    if (!(await ready(rpc, thread))) return 'waitingForCodex';
    if (pending && isRead()) return 'delivered';
    const key = keyFor(attempt);
    beforeSend(attempt);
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
        // Release only our idle background session. Active turns and Desktop
        // subscribers keep their writer. Never interrupt a running user turn.
        const resumed = await rpc('thread/resume', {
          threadId, excludeTurns: true, config: { thread_unload_delay_secs: 2 },
        });
        if (resumed.thread.id !== threadId) throw new Error('Диалог Codex изменился.');
      } catch (e) {
        if (!e.activeWriter)
          throw new Error('Сигнал в очереди Codex, возобновление диалога не подтверждено.', { cause: e });
      }
    }
    return 'queued';
  });
}
