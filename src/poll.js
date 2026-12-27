import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { config, readJson, saveJson } from './config.js';
import { id, execute, ApiError, publicError } from './api.js';
import { codexWake } from './codex.js';
import { claudeWake } from './claude.js';
import { NOTICE, sessionWake } from './session.js';

const sequence = z.number().int().nonnegative();
const cursor = z.record(id, sequence);
const state = z.strictObject({ positions: cursor, uncertain: cursor.optional() });
const changes = z.object({
  more: z.boolean().optional(),
  items: z.array(
    z.strictObject({
      actor_id: id,
      channel_id: id,
      seq: sequence,
      message_id: id,
      root_id: id,
      reason: z.enum(['channel', 'direct', 'mention']),
    }),
  ),
});
const file = (t) => 'position.' + t.subscription + '.json';
function current(t) {
  return state.parse(readJson(file(t), { positions: {} }));
}

export function resolveDelivery(target, outcome) {
  const { positions, uncertain } = current(target);
  if (!uncertain) throw new Error('Нет уведомления с неизвестным результатом.');
  const result = { positions: outcome === 'sent' ? uncertain : positions };
  saveJson(file(target), result);
  return result;
}

// Two threads may share a card but be at different places in its history.
function batches(targets) {
  const groups = [];
  for (const target of targets) {
    const positions = current(target).positions;
    let group = groups.find(
      (g) =>
        !g.watch.has(target.targetId) ||
        JSON.stringify(g.watch.get(target.targetId)) === JSON.stringify(positions),
    );
    if (!group) {
      group = { watch: new Map(), targets: [] };
      groups.push(group);
    }
    group.watch.set(target.targetId, positions);
    group.targets.push(target);
  }
  return groups;
}

async function deliver(cfg, target, items, signal) {
  const fresh = items.filter((item) => item.actor_id === target.targetId).sort((a, b) => a.seq - b.seq);
  let result;
  for (const item of fresh) {
    const previous = current(target);
    if (item.seq <= (previous.positions[item.channel_id] ?? 0)) continue;
    if (previous.uncertain) return { subscription: target.subscription, status: 'uncertain' };
    result = await deliverOne(cfg, target, item, previous, signal);
    if (result.status !== 'queued' && result.status !== 'written') break;
  }
  return result;
}

async function deliverOne(cfg, target, item, previous, signal) {
  const { provider, threadId, subscription } = target;
  const next = { ...previous.positions, [item.channel_id]: item.seq };
  let started = false;
  function verify() {
    signal?.throwIfAborted();
    const latest = config();
    if (
      latest.url !== cfg.url ||
      !latest.targets.some((t) => t.subscription === subscription && t.targetId === target.targetId) ||
      JSON.stringify(current(target)) !== JSON.stringify(previous)
    )
      throw new Error('Привязка или позиция доставки изменилась.');
  }
  function beforeSend() {
    verify();
    saveJson(file(target), { ...previous, uncertain: next });
    started = true;
  }
  try {
    const key = 'vertex-' + subscription + '-' + item.message_id;
    const status =
      provider === 'codex'
        ? await codexWake(cfg.socket, threadId, NOTICE, key, beforeSend)
        : provider === 'claude'
          ? await claudeWake(threadId, NOTICE, beforeSend)
          : await sessionWake(provider, threadId, beforeSend);
    if (status === 'queued' || status === 'written') saveJson(file(target), { positions: next });
    else if (started) saveJson(file(target), previous);
    return { subscription, status };
  } catch (e) {
    if (started && e.rejected) saveJson(file(target), previous);
    return { subscription, status: current(target).uncertain ? 'uncertain' : 'error', error: publicError(e) };
  }
}

export async function checkInbox(cfg, signal) {
  if (!cfg.targets.length) return [];
  const results = [];
  for (const group of batches(cfg.targets)) {
    const watchers = Array.from(group.watch, ([actor_id, positions]) => ({ actor_id, positions }));
    const items = [];
    let after;
    do {
      const parsed = changes.safeParse(
        await execute(cfg, 'changes', { subscriptions: watchers, after }, signal),
      );
      if (!parsed.success) throw new Error('Сигнал не соответствует контракту форума.');
      const page = parsed.data;
      if (page.items.some((item) => !group.watch.has(item.actor_id)))
        throw new Error('Уведомление чужого адресата.');
      items.push(...page.items);
      if (!page.more) break;
      const last = page.items.at(-1);
      if (!last || (after && [last.actor_id, last.channel_id].join() <= after.join()))
        throw new Error('Сервер не продвинул позицию опроса.');
      after = [last.actor_id, last.channel_id];
    } while (true);
    results.push(...(await Promise.all(group.targets.map((t) => deliver(cfg, t, items, signal)))));
  }
  return results.filter(Boolean);
}

export async function serve(signal) {
  let last;
  while (!signal.aborted) {
    const cfg = config();
    let status;
    try {
      status = JSON.stringify(await checkInbox(cfg, signal));
    } catch (e) {
      if (signal.aborted) break;
      if (e instanceof ApiError && [401, 403].includes(e.status)) throw e;
      status = publicError(e);
    }
    if (status !== last && status !== '[]') console.error(status);
    last = status;
    await sleep(cfg.interval * 1000, null, { signal }).catch((e) => {
      if (!signal.aborted) throw e;
    });
  }
}
