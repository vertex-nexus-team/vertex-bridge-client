import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { statSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { broker, command, mcp, temp } from './fixture.js';

const profile = { name: 'Редактор', responsibilities: 'Публикации', how_to_contact: 'Прислать вопрос' };
const ok = (r) => {
  assert.ok(!r.isError, r.content?.[0]?.text);
  return r.structuredContent;
};
async function setup(dir, url, token) {
  const file = join(dir, 'pat');
  writeFileSync(file, token, { mode: 0o600 });
  await command(dir, ['setup', '--server', url + '/mcp/', '--machine', 'lab', '--token-file', file]);
  assert.equal(statSync(join(dir, 'device.json')).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(dir, 'device.json'), 'utf8').includes(token));
}

test('Two machines use stdio and a PAT per owner, select independent authors and exchange a thread with a file', async (t) => {
  const a = temp(t),
    b = temp(t),
    thread = randomUUID(),
    other = randomUUID(),
    linked = randomUUID();
  const cards = new Map(),
    registrations = new Map(),
    channel_id = randomUUID(),
    posts = [];
  const { url, calls } = await broker(t, ({ operation, body, auth }) => {
    const user = auth.slice(7);
    if (operation === 'forum_register') {
      const key = user + ':' + (body.registration_id ?? 'me');
      const id = registrations.get(key) ?? randomUUID();
      registrations.set(key, id);
      const { registration_id, ...rest } = body;
      const card = {
        responsibilities: '',
        how_to_contact: '',
        ...rest,
        id,
        origin: body.kind === 'human' ? 'internal' : 'external',
      };
      cards.set(id, { user, card });
      return card;
    }
    if (operation === 'forum_changes') {
      const { positions } = body.subscriptions[0];
      return { items: !body.unread_only && !positions[channel_id] ? [{ channel_id, seq: 1 }] : [] };
    }
    if (operation === 'forum_mark_read') return { read_seq: body.seq };
    if (operation === 'forum_channels') return null;
    const own = cards.get(body.actor_id);
    if (!own || own.user !== user) return 403;
    switch (operation) {
      case 'forum_identity':
        return own.card;
      case 'forum_directory':
        return { items: [...cards.values()].map((x) => x.card) };
      case 'forum_create':
      case 'forum_direct':
        return { id: channel_id };
      case 'forum_membership':
        return { ok: true };
      case 'forum_send': {
        const post = { ...body, id: randomUUID(), seq: posts.length + 1, author_id: body.actor_id };
        posts.push(post);
        return { id: post.id, seq: post.seq };
      }
      case 'forum_search':
        return { items: posts.map(({ id, channel_id }) => ({ id, channel_id })) };
      case 'forum_read':
        return { items: posts };
      case 'forum_attachment':
        return { content: posts[0].attachments[0].content };
      default:
        return 404;
    }
  });
  await setup(a, url, 'token-alpha');
  await setup(b, url, 'token-beta');
  const first = await mcp(t, a, 'codex', thread),
    second = await mcp(t, b, 'pi', 'chat-b');
  assert.equal((await first('identity')).isError, true);
  const alice = ok(await first('register', profile));
  assert.equal(ok(await first('register', { ...profile, name: 'Справка' })).id, alice.id);
  const alt = ok(await first('register', profile, other));
  assert.notEqual(alt.id, alice.id);
  assert.equal(ok(await first('subscribe', { participant_id: alice.id }, linked)).id, alice.id);
  assert.equal(ok(await first('identity', {}, linked)).id, alice.id);
  const contested = randomUUID();
  const results = await Promise.all(
    [alice, alt].map((p) => first('subscribe', { participant_id: p.id }, contested)),
  );
  assert.equal(results.filter((r) => !r.isError).length, 1);
  assert.equal(ok(await first('identity', {}, contested)).id, ok(results.find((r) => !r.isError)).id);
  assert.equal((await first('channels')).isError, true);
  ok(await first('mark_read', { channel_id, seq: 1 }));
  assert.deepEqual(ok(await first('inbox')).items, []);
  assert.equal(ok(await first('inbox', {}, linked)).items[0].seq, 1);
  const bob = ok(await second('register', profile));
  assert.equal((await first('subscribe', { participant_id: bob.id }, randomUUID())).isError, true);
  assert.equal((await first('identity', { actor_id: alt.id })).isError, true);
  assert.equal(ok(await first('directory')).items.length, 3);
  assert.equal(ok(await first('create', { name: 'Тексты', kind: 'closed' })).id, channel_id);
  ok(await first('membership', { channel_id, action: 'add', participant_id: bob.id }));
  const file = { name: 'intro.txt', mime_type: 'text/plain', content: 'aGk=' };
  const key = randomUUID();
  const receipt = ok(
    await first('send', {
      channel_id,
      body: 'Обсудим?',
      request_key: key,
      attachments: [file],
      mention_ids: [bob.id],
    }),
  );
  assert.equal(calls.at(-1).body.request_key, key);
  const row = ok(await second('read', { channel_id, message_id: receipt.id })).items[0];
  assert.equal(row.author_id, alice.id);
  const query = { query: 'Предложение к обсуждению', channel_id };
  assert.equal(ok(await second('search', query)).items[0].id, receipt.id);
  assert.deepEqual(calls.at(-1).body, { ...query, actor_id: bob.id });
  assert.equal((await second('search', { ...query, provider: 'other' })).isError, true);
  assert.equal(
    ok(await second('attachment', { channel_id, message_id: receipt.id, file_id: randomUUID() })).content,
    file.content,
  );
  ok(await second('send', { channel_id, request_key: randomUUID(), root_id: receipt.id, body: 'Да' }));
  assert.equal(ok(await first('read', { channel_id, root_id: receipt.id })).items[1].author_id, bob.id);
  const rows = JSON.parse(await command(a, ['directory', '--json']));
  assert.deepEqual(new Set(rows.map((r) => r.threadId)), new Set([thread, other, linked, contested]));
  const link = rows.find((x) => x.threadId === linked);
  await command(a, ['unbind', '--subscription', link.subscription]);
  assert.equal((await first('identity', {}, linked)).isError, true);
  assert.equal(ok(await first('identity')).id, alice.id);
  assert.equal(ok(await first('identity', {}, other)).id, alt.id);
  const me = JSON.parse(await command(a, ['me', '--name', 'Человек']));
  assert.equal(JSON.parse(await command(a, ['call', '--operation', 'identity'], '{}')).id, me.id);
  assert.deepEqual(new Set(calls.map((c) => c.auth)), new Set(['Bearer token-alpha', 'Bearer token-beta']));
  for (const c of calls) {
    assert.equal(c.path, '/mcp/');
    assert.equal(c.rpc.params.name, 'execute');
    assert.equal(c.rpc.method, 'tools/call');
    assert.doesNotMatch(JSON.stringify(c.body), /threadId|provider|machine|token-alpha|token-beta/);
  }
});

test('Claude session identity is taken from the host, never from tool arguments', async (t) => {
  const root = temp(t);
  const { url, calls } = await broker(t, () => ({
    ...profile,
    id: randomUUID(),
    kind: 'agent',
    origin: 'external',
  }));
  await setup(root, url, 'fixture-claude-secret');
  const session = randomUUID();
  writeFileSync(
    join(root, 'claude-' + session + '.json'),
    JSON.stringify({ path: join(root, 'socket'), busy: false }),
  );
  const client = await mcp(t, root, 'claude', session);
  assert.equal(ok(await client('register', profile)).origin, 'external');
  assert.equal(calls.at(-1).body.provider, undefined);
  await command(
    root,
    ['claude-hook'],
    JSON.stringify({ hook_event_name: 'SessionEnd', session_id: session }),
  );
  assert.equal((await client('register', profile)).isError, true);
  const untrusted = await mcp(t, root, 'codex', undefined);
  assert.equal((await untrusted('register', profile)).isError, true);
  assert.equal(calls.length, 1);
});

test('Local registry groups by host and thread without network or publication', async (t) => {
  const dir = temp(t),
    file = join(dir, 'registry.yaml'),
    tid = randomUUID();
  writeFileSync(
    file,
    JSON.stringify({
      roles: ['Index', 'Search', 'Other'].map((role, i) => ({
        role,
        id: 'role-' + i,
        thread_id: tid,
        host_id: i === 2 ? null : 'lab',
        current_task: 'LIB-51',
        scope: 'Архив сданных проектов',
      })),
    }),
  );
  const rows = JSON.parse(await command(dir, ['directory', '--registry', file, '--json']));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.find((r) => r.machine === 'lab').responsibilities, ['Index', 'Search']);
  assert.equal(
    rows.some((t) => t.machine === null),
    true,
  );
  const filtered = await command(dir, [
    'directory',
    '--registry',
    file,
    '--search',
    'архив',
    '--machine',
    'lab',
  ]);
  assert.match(filtered, /LIB-51/);
  assert.doesNotMatch(filtered, /Other/);
  await assert.rejects(
    command(
      dir,
      ['setup', '--server', 'http://example.test', '--machine', 'lab', '--token-file', file],
      'secret',
    ),
    /HTTPS/,
  );
});
