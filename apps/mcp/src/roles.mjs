import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  ALL_TOOLS,
  DEFAULT_ROLE_TOOLS,
  ROLE_TOOL_PREFIX
} from './constants.mjs';

export function parseFrontmatter(source) {
  const raw = String(source ?? '').replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { data: {}, body: raw.trim() };
  let data;
  try {
    data = parseYaml(match[1]) || {};
  } catch (error) {
    throw new Error(`Invalid YAML frontmatter: ${error.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Frontmatter must be a mapping.');
  }
  return { data, body: match[2].trim() };
}

function toList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean);
  if (typeof value === 'string') {
    return value
      .split(/[,\n]/)
      .map(item => item.trim())
      .filter(Boolean);
  }
  return [String(value)];
}

function toNumber(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function roleToolName(slug) {
  return `${ROLE_TOOL_PREFIX}${slug}`;
}

export function normalizeRole({ data, body, filePath }) {
  const rawSlug = String(data.slug || basename(filePath).replace(/\.md$/i, '')).trim().toLowerCase().replace(/-/g, '_');
  if (!/^[a-z][a-z0-9_]{1,48}$/.test(rawSlug)) {
    throw new Error(`Invalid role slug "${rawSlug}" in ${filePath}. Use lowercase letters, digits, and underscores.`);
  }
  const name = String(data.name || data.title || rawSlug.replace(/_/g, ' ')).trim();
  const description = String(data.description || '').trim();
  if (!description) throw new Error(`Role ${rawSlug} is missing a description.`);
  if (!body || !body.trim()) throw new Error(`Role ${rawSlug} has an empty prompt body.`);

  const tools = [...new Set(toList(data.tools).length ? toList(data.tools) : DEFAULT_ROLE_TOOLS)];
  const unknown = tools.filter(tool => !ALL_TOOLS.includes(tool));
  if (unknown.length) {
    throw new Error(`Role ${rawSlug} references unknown tools: ${unknown.join(', ')}`);
  }
  const model = String(data.model || '').trim();
  return {
    slug: rawSlug,
    name,
    title: String(data.title || name).trim(),
    description,
    systemPromptBody: body.trim(),
    model: model && model.toLowerCase() !== 'default' ? model : null,
    temperature: toNumber(data.temperature, 0.3, 0, 2),
    tools,
    skills: [...new Set(toList(data.skills))],
    eccSkills: [...new Set(toList(data.eccSkills))],
    eccAgents: [...new Set(toList(data.eccAgents))],
    handoffs: [...new Set(toList(data.handoffs))],
    tags: [...new Set(toList(data.tags))],
    maxToolRounds: data.max_tool_rounds === undefined ? null : toNumber(data.max_tool_rounds, 6, 0, 20),
    toolName: roleToolName(rawSlug),
    filePath
  };
}

export async function loadRoles(rolesDir) {
  let entries;
  try {
    entries = await readdir(rolesDir, { withFileTypes: true });
  } catch (error) {
    throw new Error(`Could not read roles directory ${rolesDir}: ${error.message}`);
  }
  const files = entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => entry.name)
    .sort();
  const list = [];
  const bySlug = new Map();
  const byTool = new Map();
  const aliases = new Map();
  for (const file of files) {
    const filePath = join(rolesDir, file);
    const source = await readFile(filePath, 'utf8');
    const { data, body } = parseFrontmatter(source);
    const role = normalizeRole({ data, body, filePath });
    if (bySlug.has(role.slug)) {
      throw new Error(`Duplicate role slug "${role.slug}" in ${filePath} and ${bySlug.get(role.slug).filePath}`);
    }
    list.push(role);
    bySlug.set(role.slug, role);
    byTool.set(role.toolName, role);
    aliases.set(role.slug, role);
    aliases.set(role.slug.replace(/_/g, '-'), role);
    aliases.set(role.name.toLowerCase(), role);
    aliases.set(role.title.toLowerCase(), role);
  }
  if (!list.length) throw new Error(`No role definitions found in ${rolesDir}.`);
  return { list, bySlug, byTool, aliases, rolesDir };
}

export function resolveRole(registry, value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error(`A role is required. Available roles: ${registry.list.map(role => role.slug).join(', ')}`);
  const lowered = raw.toLowerCase();
  const role =
    registry.bySlug.get(lowered) ||
    registry.byTool.get(lowered) ||
    registry.aliases.get(lowered) ||
    registry.aliases.get(lowered.replace(/-/g, '_')) ||
    registry.aliases.get(lowered.replace(/_/g, '-'));
  if (!role) {
    throw new Error(`Unknown role "${raw}". Available roles: ${registry.list.map(item => item.slug).join(', ')}`);
  }
  return role;
}

export function roleSummary(role, bundle) {
  const loadedSkills = bundle?.skills?.map(skill => skill.name) ?? role.skills;
  const loadedAgents = bundle?.agents?.map(agent => agent.name) ?? [];
  return {
    slug: role.slug,
    name: role.name,
    title: role.title,
    description: role.description,
    tool: role.toolName,
    model: role.model || 'default',
    tools: role.tools,
    skills: loadedSkills,
    eccSkills: role.eccSkills,
    eccAgents: role.eccAgents,
    loadedEccAgents: loadedAgents,
    handoffs: role.handoffs,
    tags: role.tags
  };
}
