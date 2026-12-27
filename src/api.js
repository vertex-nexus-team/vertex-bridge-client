import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const id = z.uuid();
export const label = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\x00-\x1f\x7f]+$/u);
export const engine = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
export const card = z.strictObject({
  name: label.max(128),
  responsibilities: z.string().max(512).default(''),
  how_to_contact: z.string().max(512).default(''),
});
export const participant = card.extend({
  id,
  kind: z.enum(['agent', 'human']),
  origin: z.enum(['external', 'internal']),
});

export class ApiError extends Error {
  constructor(status) {
    super('Vertex MCP HTTP ' + status);
    this.status = status;
  }
}

// Stateless MCP request used by the Vertex gateway. Do not follow redirects with a PAT.
export async function execute(cfg, operation, body, signal) {
  const token = readFileSync(cfg.tokenFile, 'utf8').trim();
  if (!token || /\s/.test(token)) throw new Error('Проверьте файл PAT.');
  const requestId = randomUUID();
  const response = await fetch(cfg.url, {
    method: 'POST',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
    headers: {
      authorization: 'Bearer ' + token,
      accept: 'application/json',
      'content-type': 'application/json',
      'mcp-method': 'tools/call',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: requestId,
      method: 'tools/call',
      params: {
        name: 'execute',
        arguments: { operationId: 'forum_' + operation, inputs: { body } },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  if (!response.ok) throw new ApiError(response.status);
  const envelope = await response.json();
  const reply = envelope.result?.structuredContent;
  if (
    envelope.id !== requestId ||
    envelope.error ||
    envelope.result?.isError ||
    !Number.isInteger(reply?.status)
  )
    throw new Error('Неожиданный ответ MCP Vertex.');
  if (reply.status < 200 || reply.status >= 300) throw new ApiError(reply.status);
  if (reply.body == null) {
    if (operation === 'membership') return { ok: true };
    throw new Error('В ответе MCP Vertex отсутствуют данные.');
  }
  return reply.body;
}

export function publicError(e) {
  if (e instanceof ApiError) return e.message;
  if (e instanceof z.ZodError) return 'Проверьте параметры запроса или настройки подключения.';
  if (e?.code === 'ENOENT') return 'Проверьте путь к файлу и настройку Bridge.';
  if (typeof e?.message === 'string' && /^[А-ЯЁ]/u.test(e.message)) return e.message;
  return 'Ошибка Vertex Bridge. Проверьте подключение и разрешения.';
}
