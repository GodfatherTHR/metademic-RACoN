import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { APP_NAME, APP_VERSION } from './constants.mjs';
import { resolveRole, roleSummary } from './roles.mjs';
import {
  boundText,
  formatRoleInfo,
  formatRoleList,
  formatSession,
  formatSessionSummary,
  formatWorkflowList,
  formatWorkflowResult
} from './prompts.mjs';
import { runCollaborate, runSessionTurn, runWorkflow, WORKFLOWS } from './workflows.mjs';

function ok(text, structuredContent) {
  const result = { content: [{ type: 'text', text }] };
  if (structuredContent !== undefined) result.structuredContent = structuredContent;
  return result;
}

function fail(error) {
  const message = error?.message || String(error);
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }]
  };
}

function wrapped(handler, log) {
  return async (args, extra) => {
    try {
      return await handler(args, extra);
    } catch (error) {
      log?.(`tool error: ${error?.message || error}`);
      return fail(error);
    }
  };
}

function buildDirectMessage(message, context) {
  const content = String(message ?? '').trim();
  const extra = String(context ?? '').trim();
  if (!extra) return content;
  return `## Context\n${boundText(extra, 20_000)}\n\n## Message\n${content}`;
}

function formatMessageResult(result) {
  const lines = [
    `# ${result.role_name}`,
    '',
    `Session: \`${result.session_id}\``,
    '',
    result.reply,
    '',
    '---',
    `Model: \`${result.model}\``
  ];
  if (result.tools_used?.length) lines.push(`Tools used: ${result.tools_used.join(', ')}`);
  if (result.usage?.total_tokens !== undefined) {
    lines.push(
      `Tokens: ${result.usage.total_tokens} total` +
        (result.usage.prompt_tokens !== null ? ` (${result.usage.prompt_tokens} prompt, ${result.usage.completion_tokens ?? '?'} completion)` : '')
    );
  }
  if (result.warnings?.length) {
    lines.push('', 'Warnings:');
    for (const warning of result.warnings) lines.push(`- ${warning}`);
  }
  return lines.join('\n');
}

function workflowResourceText() {
  const lines = ['# RACoN workflows', ''];
  for (const [name, workflow] of Object.entries(WORKFLOWS)) {
    lines.push(`## ${name}: ${workflow.title}`);
    lines.push(workflow.description);
    lines.push('');
    workflow.steps.forEach((step, index) => {
      const members = step.role ? [step.role] : step.roles || [];
      lines.push(`${index + 1}. ${step.type}: ${members.join(', ')}`);
    });
    lines.push('');
  }
  return lines.join('\n').trim();
}

export function createMcpServer(app, options = {}) {
  const log = options.log || (() => {});
  const roleList = app.registry.list;
  const roleTools = roleList.map(role => `${role.toolName}`).join(', ');
  const instructions = [
    `RACoN role-agent server (${roleList.length} roles, application workspace ${app.config.workspace}).`,
    `Each role has a dedicated tool: ${roleTools}.`,
    'Use ask_<role> to start a new persistent session with that role system prompt, or pass session_id to continue one.',
    'Use message_agent for the generic form, list_sessions and get_session to inspect stored sessions.',
    'Use run_workflow for built-in multi-role flows (software_design, code_review, release_readiness, research_brief, feature_delivery), or collaborate for a custom pipeline, roundtable, or review.',
    'Read resources racon://roles, racon://project/brief, racon://workflows, and racon://skills for details. Sessions persist under the RACoN MCP home directory.',
    'Never put secrets or credentials in prompts. Role tool access follows the server policy; write and command tools are disabled unless explicitly enabled.'
  ].join(' ');

  const server = new McpServer(
    { name: APP_NAME, version: APP_VERSION },
    { instructions }
  );

  async function handleMessage({ roleValue, message, sessionId, newSession, context, model, title, signal }) {
    const role = resolveRole(app.registry, roleValue);
    const roleCtx = app.roleContexts.get(role.slug);
    const promptText = buildDirectMessage(message, context);
    let session;
    if (sessionId && !newSession) {
      session = await app.store.getSession(sessionId);
      if (session.role !== role.slug) {
        throw new Error(`Session ${sessionId} belongs to role ${session.role}, not ${role.slug}.`);
      }
    } else {
      session = await app.store.createSession({
        role: role.slug,
        model: model || role.model || app.config.model,
        title: title || ''
      });
    }
    return runSessionTurn(app, roleCtx, session, promptText, { model, signal });
  }

  const messageInput = {
    message: z.string().min(1).describe('Message for the role agent.'),
    session_id: z.string().optional().describe('Existing session id to continue. Omit to start a new session.'),
    new_session: z.boolean().optional().describe('Force a fresh session even if a session_id is supplied.'),
    context: z.string().optional().describe('Optional context, file excerpts, or diff to include with the message.'),
    model: z.string().optional().describe('Optional model override for this call.')
  };

  server.registerTool(
    'list_roles',
    {
      title: 'List RACoN roles',
      description:
        'List the RACoN specialist role agents, their tool names, focus, tools, skills, and handoffs. Use detailed=true for full metadata.',
      inputSchema: {
        detailed: z.boolean().optional().describe('Include tools, skills, ECC references, and handoffs per role.')
      },
      annotations: { readOnlyHint: true }
    },
    wrapped(async ({ detailed }) => {
      const roles = roleList.map(role => {
        const ctx = app.roleContexts.get(role.slug);
        return {
          ...roleSummary(role, ctx.bundle),
          missing_skills: ctx.bundle.missing,
          loaded_skills: ctx.bundle.skills.map(skill => ({ name: skill.name, origin: skill.origin, path: skill.path })),
          loaded_ecc_agents: ctx.bundle.agents.map(agent => ({ name: agent.name, path: agent.path })),
          enabled_tools: ctx.tools.enabled,
          denied_tools: ctx.tools.denied,
          system_prompt_chars: ctx.systemPrompt.length
        };
      });
      return ok(formatRoleList(app.registry, { detailed: Boolean(detailed) }), {
        roles,
        workflows: Object.keys(WORKFLOWS),
        workspace: app.config.workspace,
        ecc_available: app.skillLoader.hasEcc,
        ecc_roots: app.skillLoader.eccRoots,
        warnings: app.warnings
      });
    }, log)
  );

  server.registerTool(
    'message_agent',
    {
      title: 'Message a RACoN role agent',
      description:
        'Send a message to a RACoN role agent. Starts a new persistent session with that role system prompt when session_id is omitted, or continues the given session.',
      inputSchema: {
        role: z.string().describe('Role slug, name, or tool name (for example software_architect).'),
        ...messageInput
      },
      annotations: { openWorldHint: true }
    },
    wrapped(async (args, extra) => {
      const result = await handleMessage({
        roleValue: args.role,
        message: args.message,
        sessionId: args.session_id,
        newSession: args.new_session,
        context: args.context,
        model: args.model,
        signal: extra?.signal
      });
      return ok(formatMessageResult(result), result);
    }, log)
  );

  for (const role of roleList) {
    server.registerTool(
      role.toolName,
      {
        title: `Ask the RACoN ${role.name}`,
        description: `Message the RACoN ${role.name}. ${role.description} Starts a new persistent session with this role's system prompt unless session_id is supplied.`,
        inputSchema: messageInput,
        annotations: { openWorldHint: true }
      },
      wrapped(async (args, extra) => {
        const result = await handleMessage({
          roleValue: role.slug,
          message: args.message,
          sessionId: args.session_id,
          newSession: args.new_session,
          context: args.context,
          model: args.model,
          signal: extra?.signal
        });
        return ok(formatMessageResult(result), result);
      }, log)
    );
  }

  server.registerTool(
    'start_session',
    {
      title: 'Start a RACoN role session',
      description:
        'Create a new empty persistent session for a role without sending a message. Use message_agent or ask_<role> with the returned session_id to continue it.',
      inputSchema: {
        role: z.string().describe('Role slug, name, or tool name.'),
        title: z.string().optional().describe('Optional short session title.'),
        model: z.string().optional().describe('Optional model override for the session.')
      },
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    wrapped(async ({ role: roleValue, title, model }) => {
      const role = resolveRole(app.registry, roleValue);
      const ctx = app.roleContexts.get(role.slug);
      const session = await app.store.createSession({
        role: role.slug,
        model: model || role.model || app.config.model,
        title: title || ''
      });
      const text = [
        `Started session \`${session.id}\` for ${role.name}.`,
        '',
        `- Role: \`${role.slug}\``,
        `- Model: \`${session.model || app.config.model}\``,
        `- Enabled tools: ${ctx.tools.enabled.join(', ') || 'none'}`,
        `- Skills: ${ctx.bundle.skills.map(skill => skill.name).join(', ') || 'none'}`,
        '',
        `Continue with \`message_agent\` (role \`${role.slug}\`, session_id \`${session.id}\`) or \`${role.toolName}\` (session_id \`${session.id}\`).`
      ].join('\n');
      return ok(text, {
        session_id: session.id,
        role: role.slug,
        role_name: role.name,
        model: session.model || app.config.model,
        tools: ctx.tools.enabled,
        denied_tools: ctx.tools.denied,
        skills: ctx.bundle.skills.map(skill => skill.name),
        ecc_agents: ctx.bundle.agents.map(agent => agent.name),
        missing_skills: ctx.bundle.missing
      });
    }, log)
  );

  server.registerTool(
    'list_sessions',
    {
      title: 'List RACoN role sessions',
      description: 'List stored persistent role sessions, optionally filtered by role or team id.',
      inputSchema: {
        role: z.string().optional().describe('Optional role slug, name, or tool name.'),
        team_id: z.string().optional().describe('Optional team id from a workflow run.'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum sessions to return (default 20).')
      },
      annotations: { readOnlyHint: true }
    },
    wrapped(async ({ role: roleValue, team_id: teamId, limit }) => {
      const role = roleValue ? resolveRole(app.registry, roleValue) : null;
      const sessions = await app.store.listSessions({
        role: role?.slug || null,
        teamId: teamId || null,
        limit: limit || 20
      });
      const text = sessions.length
        ? sessions.map(formatSessionSummary).join('\n')
        : 'No sessions found.';
      const structured = sessions.map(session => ({
        session_id: session.id,
        role: session.role,
        title: session.title,
        team_id: session.teamId || null,
        model: session.model || null,
        messages: session.messages?.length ?? 0,
        created_at: session.createdAt,
        updated_at: session.updatedAt
      }));
      return ok(text, { sessions: structured });
    }, log)
  );

  server.registerTool(
    'get_session',
    {
      title: 'Read a RACoN role session',
      description: 'Read the metadata and transcript of a stored role session.',
      inputSchema: {
        session_id: z.string().describe('Session id from ask_<role>, message_agent, start_session, or a workflow.'),
        include_messages: z.boolean().optional().describe('Include the transcript (default true).')
      },
      annotations: { readOnlyHint: true }
    },
    wrapped(async ({ session_id: sessionId, include_messages: includeMessages }) => {
      const session = await app.store.getSession(sessionId);
      const include = includeMessages !== false;
      return ok(include ? formatSession(session) : formatSessionSummary(session), {
        session_id: session.id,
        role: session.role,
        title: session.title,
        team_id: session.teamId || null,
        model: session.model || null,
        created_at: session.createdAt,
        updated_at: session.updatedAt,
        messages: include ? session.messages : undefined,
        message_count: session.messages?.length ?? 0
      });
    }, log)
  );

  server.registerTool(
    'list_workflows',
    {
      title: 'List RACoN multi-role workflows',
      description: 'List the built-in multi-role workflows and their roles, or show the step sequence when detailed=true.',
      inputSchema: {
        detailed: z.boolean().optional().describe('Include the ordered step sequence per workflow.')
      },
      annotations: { readOnlyHint: true }
    },
    wrapped(async ({ detailed }) => {
      const text = detailed
        ? `${formatWorkflowList(WORKFLOWS)}\n\n${workflowResourceText()}`
        : formatWorkflowList(WORKFLOWS);
      return ok(text, {
        workflows: Object.entries(WORKFLOWS).map(([name, workflow]) => ({
          name,
          title: workflow.title,
          description: workflow.description,
          steps: workflow.steps.map(step => ({
            type: step.type,
            roles: step.role ? [step.role] : step.roles || []
          }))
        }))
      });
    }, log)
  );

  server.registerTool(
    'run_workflow',
    {
      title: 'Run a RACoN multi-role workflow',
      description:
        'Run a built-in multi-role workflow. software_design, code_review, release_readiness, research_brief, and feature_delivery are available. Returns a team id, role sessions, and the synthesized final answer.',
      inputSchema: {
        workflow: z
          .enum(Object.keys(WORKFLOWS))
          .describe('Workflow name: software_design, code_review, release_readiness, research_brief, or feature_delivery.'),
        task: z.string().min(1).describe('The task or change to review or design.'),
        context: z.string().optional().describe('Optional context, file excerpts, or background.'),
        team_id: z.string().optional().describe('Existing team id to reuse the same role sessions across runs.'),
        include_diff: z.boolean().optional().describe('Include the current git diff in the workflow context. Defaults to true for code_review.'),
        model: z.string().optional().describe('Optional model override for all roles in the run.')
      },
      annotations: { openWorldHint: true }
    },
    wrapped(async (args, extra) => {
      const result = await runWorkflow(app, {
        workflow: args.workflow,
        task: args.task,
        context: args.context,
        teamId: args.team_id,
        includeDiff: args.include_diff,
        model: args.model,
        signal: extra?.signal
      });
      return ok(formatWorkflowResult(result), result);
    }, log)
  );

  server.registerTool(
    'collaborate',
    {
      title: 'Run custom RACoN role collaboration',
      description:
        'Run a custom multi-role collaboration. pipeline feeds each role the prior outputs, roundtable asks roles in parallel, review has a maker draft and reviewers critique before revision. Returns a team id and role sessions.',
      inputSchema: {
        task: z.string().min(1).describe('The task or question for the team.'),
        roles: z.array(z.string()).min(1).max(12).describe('Role slugs, names, or tool names in order.'),
        mode: z.enum(['pipeline', 'roundtable', 'review']).optional().describe('Collaboration mode (default pipeline).'),
        synthesizer: z.string().optional().describe('Role that synthesizes roundtable output or revises in review mode.'),
        context: z.string().optional().describe('Optional context, file excerpts, or background.'),
        team_id: z.string().optional().describe('Existing team id to reuse the same role sessions across runs.'),
        include_diff: z.boolean().optional().describe('Include the current git diff in the context.'),
        model: z.string().optional().describe('Optional model override for all roles in the run.')
      },
      annotations: { openWorldHint: true }
    },
    wrapped(async (args, extra) => {
      const result = await runCollaborate(app, {
        task: args.task,
        roles: args.roles,
        mode: args.mode,
        synthesizer: args.synthesizer,
        context: args.context,
        teamId: args.team_id,
        includeDiff: args.include_diff,
        model: args.model,
        signal: extra?.signal
      });
      return ok(formatWorkflowResult(result), result);
    }, log)
  );

  // Resources

  server.registerResource(
    'racon-project-brief',
    'racon://project/brief',
    {
      title: 'RACoN project brief',
      description: 'Shared RACoN context injected into every role system prompt.',
      mimeType: 'text/markdown'
    },
    async uri => ({
      contents: [{ uri: uri.href, text: app.brief }]
    })
  );

  server.registerResource(
    'racon-roles',
    'racon://roles',
    {
      title: 'RACoN roles',
      description: 'All available RACoN role agents with their focus and tool names.',
      mimeType: 'text/markdown'
    },
    async uri => ({
      contents: [{ uri: uri.href, text: formatRoleList(app.registry, { detailed: true }) }]
    })
  );

  server.registerResource(
    'racon-role',
    new ResourceTemplate('racon://roles/{slug}', {
      list: async () => ({
        resources: roleList.map(role => ({
          uri: `racon://roles/${role.slug}`,
          name: role.name,
          description: role.description,
          mimeType: 'text/markdown'
        }))
      })
    }),
    {
      title: 'RACoN role definition',
      description: 'Role charter, loaded skills, and composed system prompt.',
      mimeType: 'text/markdown'
    },
    async (uri, variables) => {
      const role = resolveRole(app.registry, variables.slug);
      const ctx = app.roleContexts.get(role.slug);
      const text = `${formatRoleInfo(role, ctx.bundle)}\n\n## Composed system prompt\n\n${ctx.systemPrompt}`;
      return { contents: [{ uri: uri.href, text }] };
    }
  );

  server.registerResource(
    'racon-workflows',
    'racon://workflows',
    {
      title: 'RACoN workflows',
      description: 'Built-in multi-role workflows and their step sequences.',
      mimeType: 'text/markdown'
    },
    async uri => ({
      contents: [{ uri: uri.href, text: workflowResourceText() }]
    })
  );

  server.registerResource(
    'racon-skills',
    'racon://skills',
    {
      title: 'RACoN skills',
      description: 'Bundled skills and detected ECC roots.',
      mimeType: 'text/markdown'
    },
    async uri => {
      const skills = await app.skillLoader.listBundledSkills();
      const lines = ['# RACoN MCP skills', ''];
      lines.push('## Bundled skills');
      if (skills.length) {
        for (const skill of skills) lines.push(`- \`${skill.name}\`: ${skill.description}`);
      } else {
        lines.push('(none)');
      }
      lines.push('', '## ECC roots');
      if (app.skillLoader.eccRoots.length) {
        for (const root of app.skillLoader.eccRoots) lines.push(`- \`${root}\``);
      } else {
        lines.push('(none detected; set RACON_MCP_ECC_ROOT to an ECC checkout or skills directory)');
      }
      if (app.roleContexts) {
        const missing = [...app.roleContexts.values()].flatMap(ctx =>
          ctx.bundle.missing.map(name => `${ctx.role.slug}: ${name}`)
        );
        if (missing.length) {
          lines.push('', '## Missing referenced skills', ...missing.map(item => `- ${item}`));
        }
      }
      return { contents: [{ uri: uri.href, text: lines.join('\n') }] };
    }
  );

  server.registerResource(
    'racon-session',
    new ResourceTemplate('racon://sessions/{session_id}', {
      list: async () => {
        const sessions = await app.store.listSessions({ limit: 50 });
        return {
          resources: sessions.map(session => ({
            uri: `racon://sessions/${session.id}`,
            name: `${session.role} session`,
            description: session.title || 'RACoN role session',
            mimeType: 'text/markdown'
          }))
        };
      }
    }),
    {
      title: 'RACoN role session',
      description: 'Stored role session transcript.',
      mimeType: 'text/markdown'
    },
    async (uri, variables) => {
      const session = await app.store.getSession(variables.session_id);
      return { contents: [{ uri: uri.href, text: formatSession(session) }] };
    }
  );

  // Prompts

  server.registerPrompt(
    'racon_team_guide',
    {
      title: 'RACoN team guide',
      description: 'How to use the RACoN role agents and multi-role workflows.',
      argsSchema: {
        focus: z.string().optional().describe('Optional topic or role to focus the guide on.')
      }
    },
    async ({ focus }) => {
      const lines = [
        'RACoN role-agent MCP guide',
        '',
        'Start a dedicated role session with ask_<role> (for example ask_software_architect) or message_agent(role, message).',
        'Continue a session by passing its session_id. Sessions persist between calls and server restarts.',
        'Use list_sessions and get_session to inspect stored sessions.',
        'Use run_workflow for built-in multi-role work, or collaborate for a custom pipeline, roundtable, or review.',
        '',
        'Roles:',
        ...roleList.map(role => `- ${role.toolName} (${role.slug}): ${role.description}`),
        '',
        'Workflows:',
        formatWorkflowList(WORKFLOWS)
      ];
      if (focus) lines.push('', `Focus requested: ${focus}`);
      return {
        messages: [{ role: 'user', content: { type: 'text', text: lines.join('\n') } }]
      };
    }
  );

  server.registerPrompt(
    'racon_role_prompt',
    {
      title: 'RACoN role system prompt',
      description: 'Show the composed system prompt a new session for a role receives.',
      argsSchema: {
        role: z.string().describe('Role slug, name, or tool name.')
      }
    },
    async ({ role: roleValue }) => {
      const role = resolveRole(app.registry, roleValue);
      const ctx = app.roleContexts.get(role.slug);
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Composed system prompt for ${role.name} (\`${role.slug}\`):\n\n${ctx.systemPrompt}`
            }
          }
        ]
      };
    }
  );

  return server;
}
