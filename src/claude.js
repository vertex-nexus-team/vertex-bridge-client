import { once } from 'node:events';
import { connect } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { rmSync } from 'node:fs';
import { home, prepareHome, readJson, saveJson, sessionId } from './config.js';

const record = (id) => 'claude-' + sessionId.parse(id) + '.json';

// An MCP process can outlive a session after /clear.
export function activeClaudeSession(id) {
  if (!id || !readJson(record(id)))
    throw new Error(
      'Нет действующего сеанса Claude Code. Проверьте подключение и перезапустите MCP после смены сеанса.',
    );
  return id;
}

// Addresses are collected locally by Claude Code hooks; no peer chooses a socket.
export function claudeEvent(event, env = process.env) {
  prepareHome();
  const file = record(event.session_id);
  const type = event.hook_event_name;
  const path = env.CLAUDE_CODE_MESSAGING_SOCKET?.replace(/^uds:/, '');
  const current = readJson(file);
  if (type === 'SessionEnd') {
    if (current && (!path || current.path === path)) rmSync(join(home, file), { force: true });
    return;
  }
  if (!path || !isAbsolute(path)) return;
  if (type === 'SessionStart') {
    saveJson(file, { path, token: env.CLAUDE_CODE_MESSAGING_TOKEN, busy: false });
  } else if (current?.path === path && ['UserPromptSubmit', 'Stop'].includes(type)) {
    saveJson(file, { ...current, busy: type === 'UserPromptSubmit' });
  }
}

export async function claudeWake(threadId, content, beforeSend) {
  const file = record(threadId);
  const session = readJson(file);
  if (!session) return 'offline';
  if (session.busy) return 'busy';
  const client = connect(session.path);
  client.setTimeout(5000, () => client.destroy(new Error('Claude Code не отвечает.')));
  try {
    await once(client, 'connect');
    const active = readJson(file);
    if (!active || active.path !== session.path || active.token !== session.token) return 'offline';
    if (active.busy) return 'busy';
    const auth = session.token ? JSON.stringify({ type: 'auth', token: session.token }) + '\n' : '';
    const line = JSON.stringify({ type: 'user', message: { role: 'user', content } });
    beforeSend();
    client.end(auth + line + '\n');
    await once(client, 'finish');
    // A socket write is not a read receipt.
    return 'written';
  } finally {
    client.destroy();
  }
}
