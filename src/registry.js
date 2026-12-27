import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import { sessionId } from './config.js';
import { label } from './api.js';

const registry = z.object({
  roles: z.array(
    z.object({
      id: label,
      role: label,
      thread_id: sessionId,
      host_id: label.nullish(),
      thread_title: label.nullish(),
      current_task: z.string().nullish(),
      scope: z.string().nullish(),
    }),
  ),
});

// Read-only projection. A registry entry is not authority to address a session.
export function fromRegistry(path) {
  const { roles } = registry.parse(parse(readFileSync(path, 'utf8')));
  const result = new Map();
  for (const entry of roles) {
    const machine = entry.host_id ?? null;
    const key = JSON.stringify([machine, entry.thread_id]);
    const row = result.get(key) ?? {
      machine,
      provider: 'codex',
      threadId: entry.thread_id,
      name: entry.thread_title ?? entry.id,
      roles: [],
      responsibilities: [],
      scopes: [],
      issues: [],
    };
    row.roles.push(entry.id);
    row.responsibilities.push(entry.role);
    if (entry.scope) row.scopes.push(entry.scope);
    for (const ref of (entry.current_task ?? '').match(/\b[A-Z][A-Z0-9_]*-\d+\b/g) ?? []) {
      if (!row.issues.includes(ref)) row.issues.push(ref);
    }
    result.set(key, row);
  }
  return [...result.values()];
}

export function directory(records, { machine, search } = {}) {
  const q = search?.toLowerCase();
  return records
    .filter(
      (t) =>
        (!machine || t.machine === machine) &&
        (!q || JSON.stringify(Object.values(t)).toLowerCase().includes(q)),
    )
    .sort((a, b) => (a.machine ?? '~').localeCompare(b.machine ?? '~') || a.name.localeCompare(b.name, 'ru'));
}

export function renderDirectory(rows) {
  const result = [];
  let previous;
  for (const row of rows) {
    if (previous !== row.machine) {
      previous = row.machine;
      result.push('', '[' + (row.machine ?? 'машина не указана') + ']');
    }
    const parts = [row.name, row.kind, row.provider, row.targetId, row.availability, row.threadId].filter(
      Boolean,
    );
    result.push(parts.join(' · '));
    if (row.description) result.push('  ' + row.description);
    if (row.responsibilities?.length)
      result.push(
        '  ' +
          (Array.isArray(row.responsibilities) ? row.responsibilities.join(' • ') : row.responsibilities),
      );
    if (row.how_to_contact) result.push('  Как обращаться — ' + row.how_to_contact);
    if (row.issues?.length) result.push('  ' + row.issues.join(', '));
  }
  return result.length ? result.join('\n').trim() : 'Нет подходящих диалогов.';
}
