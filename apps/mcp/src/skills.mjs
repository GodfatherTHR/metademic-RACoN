import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFrontmatter } from './roles.mjs';

const SAFE_NAME = /^[a-z0-9][a-z0-9_-]{0,80}$/;

function rootHasEccMarker(root) {
  if (existsSync(join(root, 'agents'))) return true;
  for (const name of ['security-review', 'tdd-workflow', 'verification-loop', 'coding-standards', 'autonomous-loops']) {
    if (existsSync(join(root, 'skills', name, 'SKILL.md'))) return true;
  }
  return false;
}

function truncate(value, maxChars) {
  const text = String(value ?? '');
  if (!maxChars || text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[truncated ${omitted} characters]`;
}

async function firstExisting(paths) {
  for (const path of paths) {
    try {
      const info = await stat(path);
      if (info.isFile()) return path;
    } catch {
      // continue
    }
  }
  return null;
}

export function createSkillLoader(config) {
  const bundledRoot = config.skillsDir;
  const eccRoots = config.eccRoots || [];
  const skillMax = config.skillMaxChars || 3200;
  const eccMax = config.eccMaxChars ?? 5000;
  const hasEcc =
    (config.eccExplicit?.length || 0) > 0 || eccRoots.some(root => rootHasEccMarker(root));

  function candidateSkillPaths(name) {
    if (!SAFE_NAME.test(name)) return [];
    const paths = [join(bundledRoot, name, 'SKILL.md')];
    for (const root of eccRoots) {
      paths.push(join(root, 'skills', name, 'SKILL.md'));
      paths.push(join(root, name, 'SKILL.md'));
      if (root.endsWith('skills')) paths.push(join(root, name, 'SKILL.md'));
    }
    return [...new Set(paths)];
  }

  function candidateAgentPaths(name) {
    if (!SAFE_NAME.test(name)) return [];
    const paths = [];
    for (const root of eccRoots) {
      paths.push(join(root, 'agents', `${name}.md`));
      paths.push(join(root, `${name}.md`));
    }
    return [...new Set(paths)];
  }

  async function loadSkill(name) {
    const path = await firstExisting(candidateSkillPaths(name));
    if (!path) return null;
    const source = await readFile(path, 'utf8');
    const { data, body } = parseFrontmatter(source);
    const bundled = path.startsWith(bundledRoot);
    return {
      name: String(data.name || name),
      description: String(data.description || ''),
      body: truncate(body, skillMax),
      path,
      origin: bundled ? 'bundled' : 'ecc'
    };
  }

  async function loadAgent(name) {
    const path = await firstExisting(candidateAgentPaths(name));
    if (!path) return null;
    const source = await readFile(path, 'utf8');
    const { data, body } = parseFrontmatter(source);
    return {
      name: String(data.name || name),
      description: String(data.description || ''),
      body: truncate(body, skillMax),
      path,
      origin: 'ecc-agent'
    };
  }

  async function loadForRole(role) {
    const skills = [];
    const agents = [];
    const missing = [];
    const warnings = [];
    const seen = new Set();
    let externalChars = 0;

    for (const name of role.skills) {
      const skill = await loadSkill(name);
      if (!skill) {
        missing.push(name);
        warnings.push(`Bundled skill not found: ${name}`);
        continue;
      }
      if (!seen.has(`skill:${skill.name}`)) {
        seen.add(`skill:${skill.name}`);
        skills.push(skill);
      }
    }

    for (const name of role.eccSkills) {
      const skill = await loadSkill(name);
      if (!skill) {
        if (hasEcc) missing.push(`ecc:${name}`);
        continue;
      }
      if (skill.origin === 'bundled') {
        if (!seen.has(`skill:${skill.name}`)) {
          seen.add(`skill:${skill.name}`);
          skills.push(skill);
        }
        continue;
      }
      if (seen.has(`skill:${skill.name}`)) continue;
      if (eccMax <= 0) continue;
      const remaining = eccMax - externalChars;
      if (remaining <= 200) continue;
      const body = truncate(skill.body, Math.min(skillMax, remaining));
      externalChars += body.length;
      seen.add(`skill:${skill.name}`);
      skills.push({ ...skill, body });
    }

    for (const name of role.eccAgents) {
      const agent = await loadAgent(name);
      if (!agent) {
        if (hasEcc) missing.push(`ecc-agent:${name}`);
        continue;
      }
      if (seen.has(`agent:${agent.name}`)) continue;
      if (eccMax <= 0) continue;
      const remaining = eccMax - externalChars;
      if (remaining <= 200) continue;
      const body = truncate(agent.body, Math.min(skillMax, remaining));
      externalChars += body.length;
      seen.add(`agent:${agent.name}`);
      agents.push({ ...agent, body });
    }

    if (hasEcc && externalChars >= eccMax) {
      warnings.push(`ECC context cap reached (${eccMax} chars); remaining skills were skipped.`);
    }

    return { skills, agents, missing, warnings, eccAvailable: hasEcc };
  }

  async function listBundledSkills() {
    let entries;
    try {
      entries = await readdir(bundledRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const result = [];
    for (const entry of entries.filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(bundledRoot, entry.name, 'SKILL.md');
      if (!existsSync(file)) continue;
      try {
        const source = await readFile(file, 'utf8');
        const { data } = parseFrontmatter(source);
        result.push({
          name: String(data.name || entry.name),
          description: String(data.description || ''),
          path: file,
          origin: 'bundled'
        });
      } catch {
        // skip malformed optional skill
      }
    }
    return result;
  }

  return {
    bundledRoot,
    eccRoots,
    hasEcc,
    loadSkill,
    loadAgent,
    loadForRole,
    listBundledSkills
  };
}
