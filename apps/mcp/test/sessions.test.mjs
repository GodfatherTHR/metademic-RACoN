import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore, boundHistory } from '../src/sessions.mjs';

async function makeStore(config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'racon-session-test-'));
  const store = new SessionStore({
    sessionsDir: join(root, 'sessions'),
    teamsDir: join(root, 'teams'),
    sessionMaxMessages: 10,
    sessionMaxChars: 2000,
    ...config
  });
  return { store, root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('creates, persists, and lists sessions', async () => {
  const { store, cleanup } = await makeStore();
  try {
    const session = await store.createSession({ role: 'software_architect', model: 'racon-single', title: 'Design' });
    assert.match(session.id, /^sess_/);
    await store.appendExchange(session, {
      userContent: 'Design a feature',
      assistantContent: 'Here is a design',
      model: 'racon-single',
      usage: { total_tokens: 42 }
    });
    const loaded = await store.getSession(session.id);
    assert.equal(loaded.title, 'Design');
    assert.equal(loaded.messages.length, 2);
    assert.equal(loaded.messages[1].content, 'Here is a design');
    const listed = await store.listSessions({ role: 'software_architect' });
    assert.equal(listed.length, 1);
    assert.equal((await store.listSessions({ role: 'backend_engineer' })).length, 0);
  } finally {
    await cleanup();
  }
});

test('sets a title from the first message when none was provided', async () => {
  const { store, cleanup } = await makeStore();
  try {
    const session = await store.createSession({ role: 'qa_test_engineer' });
    await store.appendExchange(session, {
      userContent: 'Write a focused test plan for the worker lease ledger and its failure paths.',
      assistantContent: 'Plan.'
    });
    const loaded = await store.getSession(session.id);
    assert.ok(loaded.title.startsWith('Write a focused test plan'));
    assert.ok(loaded.title.length <= 80);
  } finally {
    await cleanup();
  }
});

test('rejects invalid ids and trims stored history', async () => {
  const { store, cleanup } = await makeStore({ sessionMaxMessages: 4, sessionMaxChars: 100 });
  try {
    await assert.rejects(() => store.getSession('../escape'), /Invalid sess id/);
    const session = await store.createSession({ role: 'code_reviewer' });
    for (let index = 0; index < 6; index += 1) {
      await store.appendExchange(session, {
        userContent: `question ${index}`,
        assistantContent: `answer ${index}`
      });
    }
    const loaded = await store.getSession(session.id);
    assert.equal(loaded.messages.length, 4);
    assert.equal(loaded.messages[0].content, 'question 4');
    assert.equal(loaded.messages[3].content, 'answer 5');
  } finally {
    await cleanup();
  }
});

test('teams bind one session per role and reuse it', async () => {
  const { store, cleanup } = await makeStore();
  try {
    const team = await store.createTeam({ name: 'Design team', workflow: 'software_design' });
    const role = { slug: 'software_architect', name: 'Software Architect' };
    const first = await store.ensureTeamRoleSession(team, role, { model: 'racon-single' });
    assert.equal(first.created, true);
    const second = await store.ensureTeamRoleSession({ ...team, sessions: { ...team.sessions, [role.slug]: first.session.id } }, role);
    assert.equal(second.created, false);
    assert.equal(second.session.id, first.session.id);
    const loaded = await store.getTeam(team.id);
    assert.equal(loaded.sessions.software_architect, first.session.id);
    await store.recordTeamRun(loaded, { workflow: 'software_design', task: 'x' });
    const updated = await store.getTeam(team.id);
    assert.equal(updated.runs.length, 1);
  } finally {
    await cleanup();
  }
});

test('withLock serializes work on the same key', async () => {
  const { store, cleanup } = await makeStore();
  try {
    const order = [];
    await Promise.all(
      [0, 1, 2].map(index =>
        store.withLock('same', async () => {
          order.push(`start-${index}`);
          await new Promise(resolve => setTimeout(resolve, index === 0 ? 20 : 5));
          order.push(`end-${index}`);
        })
      )
    );
    assert.deepEqual(order, ['start-0', 'end-0', 'start-1', 'end-1', 'start-2', 'end-2']);
  } finally {
    await cleanup();
  }
});

test('boundHistory keeps the newest messages within both limits', () => {
  const messages = [
    { role: 'user', content: 'a'.repeat(50) },
    { role: 'assistant', content: 'b'.repeat(50) },
    { role: 'user', content: 'c'.repeat(50) },
    { role: 'assistant', content: 'd'.repeat(50) }
  ];
  assert.deepEqual(boundHistory(messages, 2, 10000).map(m => m.content[0]), ['c', 'd']);
  assert.deepEqual(boundHistory(messages, 10, 60).map(m => m.content[0]), ['d']);
});
