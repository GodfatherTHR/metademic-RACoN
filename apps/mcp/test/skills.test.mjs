import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSkillLoader } from '../src/skills.mjs';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const SKILLS_DIR = join(APP_DIR, 'skills');

async function makeEccRoot() {
  const root = await mkdtemp(join(tmpdir(), 'racon-ecc-test-'));
  await mkdir(join(root, 'skills', 'ecc-test'), { recursive: true });
  await mkdir(join(root, 'agents'), { recursive: true });
  await writeFile(
    join(root, 'skills', 'ecc-test', 'SKILL.md'),
    `---
name: ecc-test
description: "ECC test skill: quoted description"
---
# ECC test skill

ECC_SKILL_BODY
`
  );
  await writeFile(
    join(root, 'agents', 'ecc-agent.md'),
    `---
name: ecc-agent
description: ECC test agent
---
ECC_AGENT_BODY
`
  );
  return root;
}

test('loads bundled skills with frontmatter and body', async () => {
  const loader = createSkillLoader({
    skillsDir: SKILLS_DIR,
    eccRoots: [],
    eccExplicit: [],
    skillMaxChars: 6000,
    eccMaxChars: 5000
  });
  const skill = await loader.loadSkill('racon-architecture');
  assert.ok(skill);
  assert.equal(skill.origin, 'bundled');
  assert.match(skill.body, /Module ownership/);
  const listed = await loader.listBundledSkills();
  assert.ok(listed.some(item => item.name === 'racon-architecture'));
  assert.ok(listed.some(item => item.name === 'racon-team-session'));
});

test('loads ECC-format skills and agents from an explicit root', async () => {
  const root = await makeEccRoot();
  try {
    const loader = createSkillLoader({
      skillsDir: SKILLS_DIR,
      eccRoots: [root],
      eccExplicit: [root],
      skillMaxChars: 6000,
      eccMaxChars: 5000
    });
    assert.equal(loader.hasEcc, true);
    const skill = await loader.loadSkill('ecc-test');
    assert.equal(skill.origin, 'ecc');
    assert.match(skill.body, /ECC_SKILL_BODY/);
    const agent = await loader.loadAgent('ecc-agent');
    assert.equal(agent.origin, 'ecc-agent');
    assert.match(agent.body, /ECC_AGENT_BODY/);

    const role = {
      skills: ['racon-architecture'],
      eccSkills: ['ecc-test', 'missing-ecc-skill'],
      eccAgents: ['ecc-agent']
    };
    const bundle = await loader.loadForRole(role);
    assert.deepEqual(bundle.skills.map(item => item.name).sort(), ['ecc-test', 'racon-architecture']);
    assert.deepEqual(bundle.agents.map(item => item.name), ['ecc-agent']);
    assert.ok(bundle.missing.includes('ecc:missing-ecc-skill'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('truncates large bundles and respects the ECC context budget', async () => {
  const root = await makeEccRoot();
  try {
    await writeFile(
      join(root, 'skills', 'ecc-test', 'SKILL.md'),
      `---
name: ecc-test
description: large
---
${'x'.repeat(3000)}
`
    );
    const loader = createSkillLoader({
      skillsDir: SKILLS_DIR,
      eccRoots: [root],
      eccExplicit: [root],
      skillMaxChars: 500,
      eccMaxChars: 300
    });
    const bundle = await loader.loadForRole({
      skills: [],
      eccSkills: ['ecc-test'],
      eccAgents: ['ecc-agent']
    });
    assert.equal(bundle.skills.length, 1);
    assert.ok(bundle.skills[0].body.length <= 500);
    assert.match(bundle.skills[0].body, /truncated/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
