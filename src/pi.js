import { fileURLToPath } from 'node:url';
import { home } from './config.js';
import { openSession } from './session.js';

export default function vertexBridge(pi, node = process.execPath, root = home) {
  let close;
  let pending;
  pi.on('message_start', ({ message }, ctx) => {
    if (!pending || ctx.sessionManager.getSessionId() !== pending.threadId || message.role !== 'user') return;
    const content = message.content;
    const text = typeof content === 'string' ? content : content.length === 1 && content[0].text;
    if (text === pending.notice) pending.accept();
  });
  pi.on('session_start', async (_, ctx) => {
    const threadId = ctx.sessionManager.getSessionId();
    pi.registerMcpServer('vertex-bridge', {
      command: node,
      args: [fileURLToPath(new URL('./cli.js', import.meta.url)), 'mcp', '--provider', 'pi'],
      env: { VERTEX_BRIDGE_SESSION_ID: threadId, VERTEX_BRIDGE_HOME: root },
      exposure: 'direct',
    });
    close = await openSession(
      'pi',
      threadId,
      {
        busy: () =>
          !ctx.isIdle() || ctx.hasPendingMessages() || ctx.sessionManager.getSessionId() !== threadId,
        async notify(notice) {
          let timer;
          try {
            await new Promise((accept, reject) => {
              pending = { threadId, notice, accept, reject };
              timer = setTimeout(() => reject(new Error('Pi не подтвердил приём.')), 4500);
              pi.sendUserMessage(notice, { deliverAs: 'followUp' });
            });
          } finally {
            clearTimeout(timer);
            pending = undefined;
          }
        },
      },
      root,
    );
  });
  pi.on('session_shutdown', () => {
    pending?.reject(new Error('Сеанс Pi завершён.'));
    close?.();
    close = undefined;
    pi.unregisterMcpServer('vertex-bridge');
  });
}
