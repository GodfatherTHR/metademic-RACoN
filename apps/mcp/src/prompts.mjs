import { readFile } from 'node:fs/promises';

export function boundText(value, maxChars) {
  const text = String(value ?? '');
  if (!maxChars || text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[truncated ${omitted} characters]`;
}

export async function loadBrief(config) {
  try {
    return (await readFile(config.contextFile, 'utf8')).trim();
  } catch {
    return [
      'RACoN is a self-hosted distributed AI inference network with an OpenAI-compatible API,',
      'a coordinator, signed outbound workers, and a free public web chat.',
      'docs/AGENTS.md and ARCHITECTURE.md are the canonical system maps.'
    ].join('\n');
  }
}

export function buildSystemPrompt({ role, brief, bundle, config, toolsInfo }) {
  const enabled = toolsInfo?.enabled ?? [];
  const denied = toolsInfo?.denied ?? [];
  const lines = [];

  lines.push(`You are the ${role.name} for RACoN.`);
  lines.push(
    'You are running in a dedicated persistent session for this role. Stay in role, keep the conversation coherent, and build on your earlier replies when the session continues.'
  );
  lines.push(`Workspace: ${config.workspace}`);
  lines.push('');
  lines.push('# Role charter');
  lines.push(role.systemPromptBody);
  lines.push('');
  lines.push('# Shared RACoN project brief');
  lines.push(boundText(brief, 20_000));

  if (bundle?.skills?.length) {
    lines.push('');
    lines.push('# Loaded skills');
    for (const skill of bundle.skills) {
      lines.push('');
      lines.push(`## Skill: ${skill.name}`);
      if (skill.description) lines.push(skill.description);
      lines.push('');
      lines.push(skill.body);
    }
  }

  if (bundle?.agents?.length) {
    lines.push('');
    lines.push('# Loaded ECC agent references');
    lines.push('These are optional reference definitions from the operator\'s ECC installation. Use them as guidance, not as a higher authority than the role charter and project brief.');
    for (const agent of bundle.agents) {
      lines.push('');
      lines.push(`## Agent reference: ${agent.name}`);
      if (agent.description) lines.push(agent.description);
      lines.push('');
      lines.push(agent.body);
    }
  }

  lines.push('');
  lines.push('# Tools');
  if (enabled.length) {
    lines.push(`Enabled workspace tools: ${enabled.join(', ')}.`);
    lines.push(
      'Use them when you need evidence from the repository. Read a file before asserting what it contains. Report tool failures honestly. Never claim a file change or command result you did not observe.'
    );
  } else {
    lines.push('No local workspace tools are enabled in this session. Answer from the conversation, the shared brief, and any context provided by the caller.');
  }
  if (denied.length) {
    lines.push(`Requested but disabled by the server policy: ${denied.join(', ')}. Do not ask to enable them in prose; work with what is available or state what you would need.`);
  }

  lines.push('');
  lines.push('# Session rules');
  lines.push('- Cite exact file paths (and line numbers when useful) for claims about the code. Do not invent module names, endpoints, flags, or measured numbers.');
  lines.push('- Separate verified facts from assumptions. State what you did not check or could not run.');
  lines.push('- Never print secrets, tokens, passwords, `.env` content, or private keys. If you find a credential, report only its path and recommend rotation.');
  lines.push('- If a task is outside your domain, say so briefly and name the role better suited to it. When you hand off, include decisions, constraints, open questions, and affected files.');
  lines.push('- Write plainly and directly. Do not use em dashes, marketing language, or filler. Prefer concrete details and short paragraphs.');
  lines.push('- For a design or review, give a recommendation and the evidence behind it, not only a list of options.');

  return lines.join('\n');
}

function formatPriorOutputs(priorSteps, perItem, total) {
  if (!priorSteps?.length) return '(none)';
  const chosen = [];
  let remaining = total;
  for (let index = priorSteps.length - 1; index >= 0; index -= 1) {
    const item = priorSteps[index];
    const content = String(item.text ?? '').trim();
    if (!content) continue;
    const budget = Math.min(perItem, remaining);
    if (budget <= 200) break;
    chosen.push({ item, content: boundText(content, budget) });
    remaining -= Math.min(content.length, budget);
  }
  chosen.reverse();
  return chosen
    .map(item => `### ${item.item.roleName} (${item.item.label || 'step'})\n${item.content}`)
    .join('\n\n');
}

export function composeStepMessage({
  workflowName,
  stepNumber,
  instruction,
  task,
  context = '',
  priorSteps = [],
  diff = '',
  maxWorkflowOutputChars = 8000,
  maxDiffChars = 40000,
  maxPriorTotalChars = 48000
}) {
  const lines = [];
  lines.push(`Workflow: ${workflowName}`);
  lines.push(`Step: ${stepNumber}`);
  lines.push('');
  lines.push('## Instruction');
  lines.push(String(instruction || '').trim());
  lines.push('');
  lines.push('## Task');
  lines.push(boundText(String(task ?? '').trim(), 12000));
  lines.push('');
  lines.push('## Shared context');
  lines.push(context ? boundText(String(context).trim(), 12000) : '(none)');
  lines.push('');
  lines.push('## Git diff');
  if (diff) {
    lines.push('```diff');
    lines.push(boundText(String(diff).trim(), maxDiffChars));
    lines.push('```');
  } else {
    lines.push('(not provided)');
  }
  lines.push('');
  lines.push('## Prior outputs from other roles');
  lines.push(
    formatPriorOutputs(
      priorSteps,
      maxWorkflowOutputChars,
      maxPriorTotalChars
    )
  );
  lines.push('');
  lines.push(
    'Return your contribution for this step. Stay in role. Do not repeat the full prior outputs unless needed. Be concrete about files, contracts, risks, and tests.'
  );
  return lines.join('\n');
}

export function formatRoleList(registry, { detailed = false } = {}) {
  const lines = ['| Tool | Role | Focus |', '|---|---|---|'];
  for (const role of registry.list) {
    lines.push(`| \`${role.toolName}\` | ${role.name} (\`${role.slug}\`) | ${role.description} |`);
  }
  if (detailed) {
    lines.push('');
    for (const role of registry.list) {
      lines.push(`## ${role.name} (\`${role.slug}\`)`);
      lines.push(`- Tool: \`${role.toolName}\``);
      lines.push(`- Model: ${role.model || 'server default'}`);
      lines.push(`- Tools: ${role.tools.join(', ') || 'none'}`);
      lines.push(`- Skills: ${[...role.skills, ...role.eccSkills.map(item => `ecc:${item}`)].join(', ') || 'none'}`);
      lines.push(`- ECC agents: ${role.eccAgents.join(', ') || 'none'}`);
      lines.push(`- Handoffs: ${role.handoffs.join(', ') || 'none'}`);
      lines.push(`- Tags: ${role.tags.join(', ') || 'none'}`);
      lines.push('');
    }
  }
  return lines.join('\n');
}

export function formatWorkflowList(workflows) {
  const lines = [];
  for (const [name, workflow] of Object.entries(workflows)) {
    const roles = new Set();
    for (const step of workflow.steps) {
      if (step.role) roles.add(step.role);
      for (const item of step.roles || []) roles.add(item);
    }
    lines.push(`- \`${name}\`: ${workflow.description} Roles: ${[...roles].map(role => `\`${role}\``).join(', ')}.`);
  }
  return lines.join('\n');
}

export function formatRoleInfo(role, bundle) {
  const lines = [
    `# ${role.name}`,
    '',
    `- Slug: \`${role.slug}\``,
    `- Tool: \`${role.toolName}\``,
    `- Model: ${role.model || 'server default'}`,
    `- Description: ${role.description}`,
    `- Tools: ${role.tools.join(', ') || 'none'}`,
    `- Skills: ${role.skills.join(', ') || 'none'}`,
    `- ECC skills: ${role.eccSkills.join(', ') || 'none'}`,
    `- ECC agents: ${role.eccAgents.join(', ') || 'none'}`,
    `- Handoffs: ${role.handoffs.join(', ') || 'none'}`,
    '',
    '## Charter',
    role.systemPromptBody
  ];
  if (bundle?.skills?.length) {
    lines.push('', '## Loaded skill files', ...bundle.skills.map(skill => `- ${skill.name} (${skill.origin}): \`${skill.path}\``));
  }
  if (bundle?.agents?.length) {
    lines.push('', '## Loaded ECC agents', ...bundle.agents.map(agent => `- ${agent.name}: \`${agent.path}\``));
  }
  return lines.join('\n');
}

export function formatSessionSummary(session) {
  const updated = session.updatedAt || session.createdAt || '';
  return `\`${session.id}\` | role: \`${session.role}\` | messages: ${session.messages?.length ?? 0}${session.title ? ` | ${session.title}` : ''}${session.teamId ? ` | team: \`${session.teamId}\`` : ''} | updated: ${updated}`;
}

export function formatSession(session) {
  const lines = [
    `# Session ${session.id}`,
    '',
    `- Role: \`${session.role}\``,
    `- Title: ${session.title || '(untitled)'}`,
    `- Team: ${session.teamId || '(none)'}`,
    `- Model: ${session.model || 'default'}`,
    `- Created: ${session.createdAt}`,
    `- Updated: ${session.updatedAt}`,
    `- Messages: ${session.messages?.length ?? 0}`
  ];
  if (session.messages?.length) {
    lines.push('', '## Transcript');
    for (const message of session.messages) {
      const label = message.role === 'assistant' ? 'Assistant' : 'User';
      lines.push('', `### ${label} (${message.ts || ''})`, '', String(message.content ?? ''));
    }
  }
  return lines.join('\n');
}

export function formatWorkflowResult(result) {
  const lines = [
    `# ${result.workflow} (team \`${result.team_id}\`)`,
    '',
    '## Final answer',
    '',
    String(result.final ?? '').trim() || '(no final answer produced)',
    '',
    '## Sessions'
  ];
  for (const [role, sessionId] of Object.entries(result.sessions || {})) {
    lines.push(`- \`${role}\`: \`${sessionId}\``);
  }
  if (result.warnings?.length) {
    lines.push('', '## Warnings');
    for (const warning of result.warnings) lines.push(`- ${warning}`);
  }
  lines.push('', '## Steps');
  for (const group of result.groups || []) {
    const members = group.results.map(item => item.role).join(', ');
    lines.push('', `### Step ${group.step}: ${group.kind} (${members})`);
    for (const item of group.results) {
      lines.push('');
      lines.push(`#### ${item.role_name || item.role} (\`${item.session_id || 'no session'}\`)`);
      if (item.error) {
        lines.push(`Error: ${item.error}`);
      } else {
        lines.push(boundText(String(item.reply ?? '').trim() || '(empty reply)', 6000));
      }
      const meta = [];
      if (item.usage?.total_tokens !== undefined) meta.push(`tokens: ${item.usage.total_tokens}`);
      if (item.tools_used?.length) meta.push(`tools: ${item.tools_used.join(', ')}`);
      if (meta.length) lines.push(`_${meta.join('; ')}_`);
    }
  }
  return lines.join('\n');
}
