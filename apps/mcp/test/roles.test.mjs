import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRoles, parseFrontmatter, resolveRole } from '../src/roles.mjs';
import { ALL_TOOLS } from '../src/constants.mjs';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const ROLES_DIR = join(APP_DIR, 'roles');

test('loads the full RACoN role set with unique slugs and tools', async () => {
  const registry = await loadRoles(ROLES_DIR);
  assert.equal(registry.list.length, 12);
  const slugs = new Set(registry.list.map(role => role.slug));
  assert.equal(slugs.size, 12);
  const tools = new Set(registry.list.map(role => role.toolName));
  assert.equal(tools.size, 12);
  assert.ok(tools.has('ask_software_architect'));
  assert.ok(slugs.has('backend_engineer'));
  for (const role of registry.list) {
    assert.ok(role.systemPromptBody.length > 400, `${role.slug} has a substantive prompt`);
    assert.ok(role.description.length > 20, `${role.slug} has a description`);
    assert.ok(role.temperature >= 0 && role.temperature <= 2);
    for (const tool of role.tools) assert.ok(ALL_TOOLS.includes(tool), `${role.slug} tool ${tool}`);
  }
});

test('role references resolve to existing skills, roles, and handoffs', async () => {
  const registry = await loadRoles(ROLES_DIR);
  for (const role of registry.list) {
    for (const skill of role.skills) {
      assert.ok(existsSync(join(APP_DIR, 'skills', skill, 'SKILL.md')), `${role.slug} skill ${skill}`);
    }
    for (const target of role.handoffs) {
      assert.ok(registry.bySlug.has(target), `${role.slug} handoff ${target}`);
    }
  }
});

test('resolveRole accepts slug, hyphenated slug, name, and ask tool', async () => {
  const registry = await loadRoles(ROLES_DIR);
  const expected = 'software_architect';
  for (const value of [
    'software_architect',
    'software-architect',
    'Software Architect',
    'ask_software_architect'
  ]) {
    assert.equal(resolveRole(registry, value).slug, expected);
  }
  assert.throws(() => resolveRole(registry, 'nope'), /Unknown role/);
});

test('parseFrontmatter handles quoted scalars and arrays', () => {
  const parsed = parseFrontmatter(`---
name: Test Role
slug: test_role
tools: [read_file, list_files]
temperature: 0.2
---
Body text here.
`);
  assert.equal(parsed.data.name, 'Test Role');
  assert.deepEqual(parsed.data.tools, ['read_file', 'list_files']);
  assert.equal(parsed.data.temperature, 0.2);
  assert.equal(parsed.body, 'Body text here.');
});
