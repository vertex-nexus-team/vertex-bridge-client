import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { bindingFile, config, home, saveJson, sessionId } from './config.js';
import { card, participant, execute, id } from './api.js';

function registrationId(file) {
  const name = join(home, file + '.id');
  try {
    writeFileSync(name, randomUUID(), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  return sessionId.parse(readFileSync(name, 'utf8'));
}

export async function register(provider, threadId, input, signal) {
  const file = bindingFile(provider, threadId);
  const cfg = config();
  const current = cfg.targets.find((t) => t.threadId === threadId && t.provider === provider);
  const key = registrationId(file);
  const known = input.participant_id;
  if (current && known && current.targetId !== known) throw new Error('Сначала отвяжите прежнего автора.');
  if (current?.linked && !known) throw new Error('Обновить карточку можно из создавшего её диалога.');
  const result = known
    ? await execute(cfg, 'identity', { actor_id: id.parse(known) }, signal)
    : await execute(cfg, 'register', { ...card.parse(input), kind: 'agent', registration_id: key }, signal);
  const p = participant.parse(result);
  if (
    p.kind !== 'agent' ||
    p.origin !== 'external' ||
    (known && known !== p.id) ||
    (current && current.targetId !== p.id) ||
    readFileSync(join(home, file + '.id'), 'utf8') !== key ||
    config().url !== cfg.url
  )
    throw new Error('Неверная привязка автора.');
  const record = {
    ...p,
    provider,
    threadId,
    targetId: p.id,
    subscription: key,
    linked: current?.linked ?? Boolean(known),
  };
  try {
    saveJson(file, record, home, !current);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    throw new Error('Диалог уже привязан. Проверьте зарегистрированного автора.');
  }
  return p;
}

export function unbind(target) {
  const file = bindingFile(target.provider, target.threadId);
  for (const name of [
    file,
    file + '.id',
    'position.' + target.subscription + '.json',
    'read.' + target.subscription + '.json',
  ])
    rmSync(join(home, name), { force: true });
}
