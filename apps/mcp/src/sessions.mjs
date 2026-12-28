import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const ID_PATTERN = /^[a-z]+_[a-z0-9]+_[a-f0-9]{8}$/;

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

function assertId(id, prefix) {
  const value = String(id || '').trim();
  if (!ID_PATTERN.test(value) || !value.startsWith(`${prefix}_`)) {
    throw new Error(`Invalid ${prefix} id: ${id}`);
  }
  return value;
}

export function boundHistory(messages, maxMessages, maxChars) {
  const kept = [];
  let chars = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (kept.length >= maxMessages) break;
    const size = String(message.content ?? '').length;
    if (kept.length > 0 && chars + size > maxChars) break;
    kept.push(message);
    chars += size;
  }
  return kept.reverse();
}

function cleanTitle(value) {
  const line = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!line) return '';
  return line.length <= 80 ? line : `${line.slice(0, 77)}...`;
}

export class SessionStore {
  constructor(config) {
    this.sessionsDir = config.sessionsDir;
    this.teamsDir = config.teamsDir;
    this.maxMessages = config.sessionMaxMessages || 80;
    this.maxChars = config.sessionMaxChars || 200_000;
    this.locks = new Map();
  }

  sessionFile(id) {
    return join(this.sessionsDir, `${assertId(id, 'sess')}.json`);
  }

  teamFile(id) {
    return join(this.teamsDir, `${assertId(id, 'team')}.json`);
  }

  async writeAtomic(file, value) {
    const dir = join(file, '..');
    await mkdir(dir, { recursive: true });
    const temp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
      await rename(temp, file);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  async readJson(file) {
    const raw = await readFile(file, 'utf8');
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Corrupt data file: ${file}`);
    }
    return value;
  }

  trimSessionMessages(messages) {
    return boundHistory(
      messages.filter(message => message && (message.role === 'user' || message.role === 'assistant')),
      this.maxMessages,
      this.maxChars
    );
  }

  async createSession({ role, model = null, title = '', teamId = null, metadata = {} }) {
    const now = new Date().toISOString();
    const session = {
      id: newId('sess'),
      role,
      title: cleanTitle(title),
      teamId,
      model: model || null,
      createdAt: now,
      updatedAt: now,
      messages: [],
      metadata
    };
    await this.writeAtomic(this.sessionFile(session.id), session);
    return session;
  }

  async getSession(id) {
    return this.readJson(this.sessionFile(id));
  }

  async saveSession(session) {
    session.updatedAt = new Date().toISOString();
    session.messages = this.trimSessionMessages(session.messages || []);
    await this.writeAtomic(this.sessionFile(session.id), session);
    return session;
  }

  async appendExchange(session, { userContent, assistantContent, model = null, usage = null }) {
    const now = new Date().toISOString();
    const user = { role: 'user', content: String(userContent ?? ''), ts: now };
    const assistant = {
      role: 'assistant',
      content: String(assistantContent ?? ''),
      ts: now,
      ...(model ? { model } : {})
    };
    session.messages = [...(session.messages || []), user, assistant];
    if (!session.title) session.title = cleanTitle(userContent);
    if (model && !session.model) session.model = model;
    if (usage) {
      session.metadata = {
        ...(session.metadata || {}),
        lastUsage: usage
      };
    }
    return this.saveSession(session);
  }

  async listSessions({ role = null, teamId = null, limit = 20 } = {}) {
    let entries;
    try {
      entries = await readdir(this.sessionsDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const sessions = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const session = await this.readJson(join(this.sessionsDir, entry.name));
        if (role && session.role !== role) continue;
        if (teamId && session.teamId !== teamId) continue;
        sessions.push(session);
      } catch {
        // ignore unreadable session files
      }
    }
    sessions.sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
    return sessions.slice(0, Math.max(1, Math.min(100, limit)));
  }

  async withLock(key, fn) {
    const previous = this.locks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise(resolve => {
      release = resolve;
    });
    const tail = previous.catch(() => {}).then(() => gate);
    this.locks.set(key, tail);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  async createTeam({ name = '', workflow = '' } = {}) {
    const now = new Date().toISOString();
    const team = {
      id: newId('team'),
      name: cleanTitle(name) || 'RACoN team',
      workflow,
      createdAt: now,
      updatedAt: now,
      sessions: {},
      runs: []
    };
    await this.writeAtomic(this.teamFile(team.id), team);
    return team;
  }

  async getTeam(id) {
    return this.readJson(this.teamFile(id));
  }

  async saveTeam(team) {
    team.updatedAt = new Date().toISOString();
    if (Array.isArray(team.runs)) team.runs = team.runs.slice(-20);
    await this.writeAtomic(this.teamFile(team.id), team);
    return team;
  }

  async ensureTeamRoleSession(team, role, { model = null, title = '' } = {}) {
    const existingId = team.sessions?.[role.slug];
    if (existingId) {
      try {
        const existing = await this.getSession(existingId);
        if (existing.role === role.slug) return { session: existing, created: false };
      } catch {
        // recreate a missing bound session below
      }
    }
    const session = await this.createSession({
      role: role.slug,
      model,
      title: title || `${team.name} / ${role.name}`,
      teamId: team.id
    });
    team.sessions = { ...(team.sessions || {}), [role.slug]: session.id };
    await this.saveTeam(team);
    return { session, created: true };
  }

  async recordTeamRun(team, run) {
    team.runs = [...(team.runs || []), run].slice(-20);
    await this.saveTeam(team);
    return team;
  }
}
