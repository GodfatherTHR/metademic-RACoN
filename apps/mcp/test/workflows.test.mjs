import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.mjs';
import { runCollaborate, runWorkflow } from '../src/workflows.mjs';
import { makeConfig, openAiResponse, roleNameFromSystem, startFakeOpenAI } from './helpers.mjs';

function replyHandler(body) {
  const role = roleNameFromSystem(body.messages);
  return openAiResponse({ text: `REPLY:${role}` });
}

async function setup() {
  const fake = await startFakeOpenAI(replyHandler);
  const temp = await makeConfig({ providerUrl: fake.url });
  const app = await createApp(temp.config);
  return {
    app,
    fake,
    temp,
    cleanup: async () => {
      await fake.close();
      await temp.cleanup();
    }
  };
}

test('software_design workflow runs architect, parallel reviewers, then synthesis', async () => {
  const { app, fake, cleanup } = await setup();
  try {
    const result = await runWorkflow(app, {
      workflow: 'software_design',
      task: 'Add a new scheduler objective'
    });
    assert.equal(result.workflow, 'software_design');
    assert.equal(result.groups.length, 3);
    assert.equal(result.groups[0].results.length, 1);
    assert.equal(result.groups[1].results.length, 4);
    assert.equal(result.groups[2].results.length, 1);
    assert.equal(result.final, 'REPLY:Software Architect');
    assert.equal(fake.requests.length, 6);
    assert.equal(Object.keys(result.sessions).length, 5);
    assert.match(result.team_id, /^team_/);

    const architectSession = await app.store.getSession(result.sessions.software_architect);
    assert.equal(architectSession.messages.length, 4);
    const backendSession = await app.store.getSession(result.sessions.backend_engineer);
    assert.equal(backendSession.messages.length, 2);
    const team = await app.store.getTeam(result.team_id);
    assert.equal(team.runs.length, 1);
    assert.equal(team.sessions.software_architect, result.sessions.software_architect);

    const second = await runWorkflow(app, {
      workflow: 'software_design',
      task: 'Revisit the placement score',
      teamId: result.team_id
    });
    assert.deepEqual(second.sessions, result.sessions);
    const architectAfter = await app.store.getSession(result.sessions.software_architect);
    assert.equal(architectAfter.messages.length, 8);
    assert.equal((await app.store.getTeam(result.team_id)).runs.length, 2);
  } finally {
    await cleanup();
  }
});

test('collaborate pipeline passes prior outputs to later roles', async () => {
  const { app, fake, cleanup } = await setup();
  try {
    const result = await runCollaborate(app, {
      task: 'Design the cache change',
      roles: ['software_architect', 'backend_engineer'],
      mode: 'pipeline'
    });
    assert.equal(result.groups.length, 2);
    assert.equal(result.final, 'REPLY:Backend Engineer');
    assert.equal(fake.requests.length, 2);
    const prompt = fake.requests[1].body.messages.at(-1).content;
    assert.match(prompt, /Prior outputs from other roles/);
    assert.match(prompt, /REPLY:Software Architect/);
  } finally {
    await cleanup();
  }
});

test('collaborate roundtable returns combined output without a synthesizer', async () => {
  const { app, cleanup } = await setup();
  try {
    const result = await runCollaborate(app, {
      task: 'Compare two approaches',
      roles: ['backend_engineer', 'security_trust_engineer'],
      mode: 'roundtable'
    });
    assert.equal(result.groups.length, 1);
    assert.equal(result.groups[0].results.length, 2);
    assert.equal(result.final_role, 'roundtable');
    assert.match(result.final, /## Backend Engineer/);
    assert.match(result.final, /## Security and Trust Engineer/);
  } finally {
    await cleanup();
  }
});

test('collaborate review mode drafts, reviews, and revises', async () => {
  const { app, fake, cleanup } = await setup();
  try {
    const result = await runCollaborate(app, {
      task: 'Review a worker protocol change',
      roles: ['software_architect', 'code_reviewer'],
      mode: 'review'
    });
    assert.equal(result.groups.length, 3);
    assert.equal(result.groups[0].results[0].role, 'software_architect');
    assert.equal(result.groups[1].results[0].role, 'code_reviewer');
    assert.equal(result.groups[2].results[0].role, 'software_architect');
    assert.equal(result.final, 'REPLY:Software Architect');
    assert.equal(fake.requests.length, 3);
    assert.match(fake.requests[1].body.messages.at(-1).content, /REPLY:Software Architect/);
    assert.match(fake.requests[2].body.messages.at(-1).content, /REPLY:Code Reviewer/);
  } finally {
    await cleanup();
  }
});

test('code_review workflow includes the current git diff by default', async t => {
  const root = await mkdtemp(join(tmpdir(), 'racon-diff-test-'));
  const workspace = join(root, 'workspace');
  await mkdir(join(workspace, 'backend', 'racon'), { recursive: true });
  await mkdir(join(workspace, 'racon'), { recursive: true });
  await writeFile(join(workspace, 'AGENTS.md'), '# test\n');
  await writeFile(join(workspace, 'ARCHITECTURE.md'), '# test\n');
  await writeFile(join(workspace, 'change.txt'), 'before\n');
  try {
    try {
      const run = args => execFileSync('git', args, { cwd: workspace, stdio: 'pipe' });
      run(['init', '-q']);
      run(['config', 'user.email', 'test@example.com']);
      run(['config', 'user.name', 'Test']);
      run(['add', '.']);
      run(['commit', '-q', '-m', 'init']);
      await writeFile(join(workspace, 'change.txt'), 'after\n');
    } catch {
      t.skip('git is not available');
      return;
    }
    const fake = await startFakeOpenAI(replyHandler);
    try {
      const temp = await makeConfig({ providerUrl: fake.url, root, workspace });
      const app = await createApp(temp.config);
      const result = await runWorkflow(app, {
        workflow: 'code_review',
        task: 'Review the pending change'
      });
      assert.equal(result.diff_included, true);
      assert.equal(result.groups.length, 2);
      const prompt = fake.requests[0].body.messages.at(-1).content;
      assert.match(prompt, /```diff/);
      assert.match(prompt, /\+after/);
      assert.match(prompt, /-before/);
    } finally {
      await fake.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
