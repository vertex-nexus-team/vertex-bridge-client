import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { config, readJson, saveJson } from './config.js';
import { id, execute, ApiError, publicError } from './api.js';
import { codexWake } from './codex.js';
import { claudeWake } from './claude.js';
import { NOTICE, sessionWake } from './session.js';

const sequence = z.number().int().nonnegative();
const cursor = z.record(id, sequence);
const pendingWake = z.strictObject({ channel: id, seq: sequence, message: id, attempt: sequence });
const state = z.strictObject({
  positions: cursor,
  uncertain: cursor.optional(),
  pending: pendingWake.optional(),
});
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
function wasRead(target, channel, seq) {
  return (readJson('read.' + target.subscription + '.json', {})[channel] ?? 0) >= seq;
}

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
  const snapshot = current(target);
  const { pending } = snapshot;
  if (pending) {
    // Reconcile the original event before allowing a newer one to replace it.
    const index = fresh.findIndex((i) =>
      i.channel_id === pending.channel && i.seq === pending.seq && i.message_id === pending.message,
    );
    if (index < 0) {
      // The server may have removed membership. Do not retry an invisible event.
      const next = { ...snapshot.positions, [pending.channel]: pending.seq };
      if (wasRead(target, pending.channel, pending.seq)) saveJson(file(target), { positions: next });
      else {
        if (!snapshot.uncertain) saveJson(file(target), { ...snapshot, uncertain: next });
        return { subscription: target.subscription, status: 'uncertain' };
      }
    } else if (index > 0) fresh.unshift(...fresh.splice(index, 1));
  }
  let result;
  for (const item of fresh) {
    const previous = current(target);
    if (item.seq <= (previous.positions[item.channel_id] ?? 0)) continue;
    if (previous.uncertain && !previous.pending) return { subscription: target.subscription, status: 'uncertain' };
    result = await deliverOne(cfg, target, item, previous, signal);
    if (target.provider === 'codex') {
      if (result.status !== 'delivered') break;
    } else if (!['queued', 'written'].includes(result.status)) break;
  }
  return result;
}

async function deliverOne(cfg, target, item, previous, signal) {
  const { provider, threadId, subscription } = target;
  const next = { ...previous.positions, [item.channel_id]: item.seq };
  let pending = previous.pending;
  const isRead = () => wasRead(target, item.channel_id, item.seq);
  const wake = (attempt) => ({ channel: item.channel_id, seq: item.seq, message: item.message_id, attempt });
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
  function beforeSend(attempt) {
    verify();
    if (provider === 'codex') pending = wake(attempt);
    saveJson(file(target), { ...previous, pending, uncertain: next });
    started = true;
  }
  try {
    const key = 'vertex-' + subscription + '-' + item.message_id;
    if (provider === 'codex') {
      const status = pending && isRead()
        ? 'delivered'
        : await codexWake(cfg.socket, threadId, NOTICE, key, { pending, beforeSend, isRead });
      if (!started) verify();
      if (status === 'delivered') saveJson(file(target), { positions: next });
      else if (status === 'queued') {
        if (started || !previous.pending || previous.uncertain)
          saveJson(file(target), { positions: previous.positions, pending: pending ?? wake(0) });
      } else if (status === 'uncertain' && !previous.uncertain) saveJson(file(target), { ...previous, uncertain: next });
      return { subscription, status };
    }
    const status = provider === 'claude'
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
