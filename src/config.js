import { randomUUID } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { engine, id, label, participant } from './api.js';

export const home = resolve(process.env.VERTEX_BRIDGE_HOME || join(homedir(), '.vertex-bridge'));
export const sessionId = z.uuid();
const nativeId = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const binding = participant.extend({
  provider: engine,
  targetId: id,
  threadId: nativeId,
  subscription: id,
  linked: z.boolean(),
});
export function localThread(provider, value) {
  engine.parse(provider);
  return (['codex', 'claude'].includes(provider) ? sessionId : nativeId).parse(value);
}
export function bindingFile(provider, threadId) {
  return 'target.' + engine.parse(provider) + '.' + localThread(provider, threadId) + '.json';
}
export const device = z.strictObject({
  url: z.string().transform(serverUrl),
  machine: label,
  tokenFile: z.string().refine(isAbsolute),
  interval: z.number().int().positive(),
  socket: z.string().refine(isAbsolute).optional(),
});

export function serverUrl(input) {
  const url = new URL(input);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    !(url.protocol === 'https:' || (local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Укажите HTTPS-адрес API без ключей и параметров.');
  }
  return url.href;
}

export function prepareHome(root = home) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = statSync(root);
  if (stat.mode & 0o077 || stat.uid !== process.getuid()) {
    throw new Error('Каталог Vertex Bridge должен принадлежать пользователю и иметь права 0700.');
  }
}

export function readJson(name, missing, root = home) {
  try {
    return JSON.parse(readFileSync(join(root, name), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return missing;
    throw e;
  }
}

export function saveJson(name, data, root = home, create = false) {
  const tmp = join(root, '.' + randomUUID());
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    if (create) linkSync(tmp, join(root, name));
    else renameSync(tmp, join(root, name));
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function config() {
  prepareHome();
  const data = readJson('device.json');
  if (!data) throw new Error('Устройство не подключено. Выполните vertex-bridge setup.');
  const targets = readdirSync(home)
    .filter((name) => name.startsWith('target.') && name.endsWith('.json'))
    .map((name) => {
      const t = binding.parse(readJson(name));
      if (name !== bindingFile(t.provider, t.threadId)) throw new Error('Повреждена привязка диалога.');
      return t;
    });
  if (new Set(targets.map((t) => t.subscription)).size !== targets.length)
    throw new Error('Повторная привязка адресата.');
  return { ...device.parse(data), targets };
}

export function targetFor(cfg, provider, threadId) {
  const target = cfg.targets.find((t) => t.provider === provider && t.threadId === threadId);
  if (!target) throw new Error('Для этого диалога нет привязки.');
  return target;
}
