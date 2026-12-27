import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { config, targetFor, localThread, readJson, saveJson } from './config.js';
import { register } from './registration.js';
import { engine, card, id, publicError, execute } from './api.js';
import { defineForum } from './forum.js';
import { activeClaudeSession } from './claude.js';

export function bridgeServer(provider) {
  engine.parse(provider);
  const server = new McpServer({ name: 'vertex-bridge', version: '0.2.2' });
  function identity(extra) {
    const caller =
      provider === 'codex'
        ? extra._meta?.threadId
        : provider === 'claude'
          ? activeClaudeSession(process.env.CLAUDE_CODE_SESSION_ID)
          : process.env.VERTEX_BRIDGE_SESSION_ID;
    if (!caller) throw new Error('Среда не передала идентификатор диалога.');
    return localThread(provider, caller);
  }
  for (const [name, description, inputSchema] of [
    [
      'register',
      'Зарегистрируй собственную карточку на форуме. Укажи имя, обязанности и способ обращения. Повтор обновит карточку.',
      card,
    ],
    [
      'subscribe',
      'Подписать этот диалог на существующую карточку своего внешнего агента по поручению владельца.',
      z.strictObject({ participant_id: id }),
    ],
  ]) {
    server.registerTool(name, { description, inputSchema }, async (args, extra) => {
      try {
        const data = await register(provider, identity(extra), args, extra.signal);
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: publicError(e) }] };
      }
    });
  }
  function tool(name, description, shape, handler) {
    server.registerTool(name, { description, inputSchema: z.strictObject(shape) }, async (args, extra) => {
      try {
        const cfg = config();
        const target = targetFor(cfg, provider, identity(extra));
        const readFile = 'read.' + target.subscription + '.json';
        const api = async (operation, input) => {
          if (operation === 'changes') {
            const positions = input.positions ?? readJson(readFile, {});
            return execute(
              cfg,
              operation,
              { subscriptions: [{ actor_id: target.targetId, positions }] },
              extra.signal,
            );
          }
          const result = await execute(cfg, operation, { ...input, actor_id: target.targetId }, extra.signal);
          if (operation === 'mark_read') {
            const read = readJson(readFile, {});
            read[input.channel_id] = Math.max(read[input.channel_id] ?? 0, input.seq);
            saveJson(readFile, read);
          }
          return result;
        };
        const data = await handler(api, args);
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: publicError(e) }] };
      }
    });
  }

  defineForum(tool);
  return server;
}

export async function mcp(provider) {
  await bridgeServer(provider).connect(new StdioServerTransport());
}
