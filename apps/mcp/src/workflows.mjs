import { resolveRole } from './roles.mjs';
import { runRoleTurn } from './provider.mjs';
import { boundText, composeStepMessage } from './prompts.mjs';
import { readGitDiff } from './workspace_tools.mjs';

export const WORKFLOWS = {
  software_design: {
    title: 'Software design review',
    description:
      'Architect drafts a design, backend, distributed-systems, security, and QA review it, then the architect synthesizes the decision.',
    steps: [
      {
        type: 'role',
        role: 'software_architect',
        instruction:
          'Produce a concrete design proposal for the task. Cover context, constraints, at least two viable options, the recommended design, component and file boundaries, interfaces, data flow, failure modes, rollout, and tests.'
      },
      {
        type: 'parallel',
        roles: ['backend_engineer', 'distributed_systems_engineer', 'security_trust_engineer', 'qa_test_engineer'],
        instruction:
          'Review the design proposal from your domain. Find concrete risks, missing requirements, integration constraints, and tests. If the task is outside your domain, say so in two lines and name the role that should own it.'
      },
      {
        type: 'synthesis',
        role: 'software_architect',
        instruction:
          'Revise the design using the reviews. Return the final design decision with unresolved questions, exact files to change, and a test plan.'
      }
    ]
  },
  code_review: {
    title: 'Code review',
    description:
      'Code reviewer, security engineer, and QA review the provided diff or change description in parallel, then the reviewer synthesizes a verdict.',
    steps: [
      {
        type: 'parallel',
        roles: ['code_reviewer', 'security_trust_engineer', 'qa_test_engineer'],
        instruction:
          'Review the provided diff or task description from your domain. Report concrete findings by severity with file:line, impact, minimal fix, and a test to add. If no diff is provided, say what context you need.'
      },
      {
        type: 'synthesis',
        role: 'code_reviewer',
        instruction:
          'Merge the reviews into one final review: verdict, blockers, non-blocking findings, missing tests, and what was checked.'
      }
    ]
  },
  release_readiness: {
    title: 'Release readiness',
    description:
      'DevOps, QA, security, and docs check release readiness in parallel, then DevOps produces the release decision and rollback plan.',
    steps: [
      {
        type: 'parallel',
        roles: ['devops_sre_engineer', 'qa_test_engineer', 'security_trust_engineer', 'technical_writer'],
        instruction:
          'Check release readiness from your domain for the described change. List blockers, verification still needed, and a clear pass or fail recommendation with evidence. If your domain does not apply, say so briefly.'
      },
      {
        type: 'synthesis',
        role: 'devops_sre_engineer',
        instruction:
          'Produce the release decision: ready or blocked, required steps, rollback plan, and unverified items.'
      }
    ]
  },
  research_brief: {
    title: 'Research brief',
    description:
      'Research lead frames the question and evidence, architect and writer review it, then the research lead synthesizes the brief.',
    steps: [
      {
        type: 'role',
        role: 'product_research_lead',
        instruction:
          'Frame the research question, claims, related work, evidence needed, and the smallest useful experiment. Separate what is known from what is assumed.'
      },
      {
        type: 'parallel',
        roles: ['software_architect', 'technical_writer'],
        instruction:
          'Review the brief for technical accuracy, scope, clarity, and evidence. Point out overclaims, missing constraints, or unclear sections.'
      },
      {
        type: 'synthesis',
        role: 'product_research_lead',
        instruction:
          'Revise the brief into a final version: question, claims, evidence, experiment, risks, and open questions.'
      }
    ]
  },
  feature_delivery: {
    title: 'Feature delivery plan',
    description:
      'Full planning pass: architect design, engineering impact review across backend, frontend, CLI, runtime, and scheduling, QA test plan, security review, code review, final architect synthesis.',
    steps: [
      {
        type: 'role',
        role: 'software_architect',
        instruction:
          'Produce a concrete implementation design and task breakdown for the feature. Include affected components, interfaces, data and state changes, compatibility, and tests.'
      },
      {
        type: 'parallel',
        roles: ['backend_engineer', 'frontend_engineer', 'cli_agent_engineer', 'runtime_ml_engineer', 'distributed_systems_engineer'],
        instruction:
          'Review the design for your domain and describe the implementation impact: files, functions, data, APIs, migrations, runtime behavior, or client changes. If your domain is not affected, say so in two lines and name the owning role.'
      },
      {
        type: 'role',
        role: 'qa_test_engineer',
        instruction:
          'Write the verification plan: unit, integration, and acceptance tests, failure cases, and the commands to run. Map tests to the design invariants.'
      },
      {
        type: 'role',
        role: 'security_trust_engineer',
        instruction:
          'Review the plan for trust-boundary, privacy, and auth risks. List required controls and tests.'
      },
      {
        type: 'role',
        role: 'code_reviewer',
        instruction:
          'Review the combined plan for gaps, sequencing problems, compatibility risks, and missing tests. List must-fix items before implementation starts.'
      },
      {
        type: 'synthesis',
        role: 'software_architect',
        instruction:
          'Produce the final implementation plan: ordered steps, file list, owners, tests, risks, and open questions.'
      }
    ]
  }
};

function resolveRoles(registry, values) {
  const seen = new Set();
  const roles = [];
  for (const value of values || []) {
    const role = resolveRole(registry, value);
    if (seen.has(role.slug)) continue;
    seen.add(role.slug);
    roles.push(role);
  }
  return roles;
}

export async function runSessionTurn(app, roleCtx, session, promptText, options = {}) {
  const role = roleCtx.role;
  return app.store.withLock(session.id, async () => {
    const fresh = await app.store.getSession(session.id);
    if (fresh.role !== role.slug) {
      throw new Error(`Session ${session.id} belongs to role ${fresh.role}, not ${role.slug}.`);
    }
    const result = await runRoleTurn({
      config: app.config,
      connection: app.config.connection,
      role,
      session: fresh,
      systemPrompt: roleCtx.systemPrompt,
      promptText,
      tools: roleCtx.tools,
      signal: options.signal,
      model: options.model,
      onToolEvent: options.onToolEvent
    });
    const saved = await app.store.appendExchange(fresh, {
      userContent: promptText,
      assistantContent: result.text,
      model: result.model,
      usage: result.usage
    });
    return {
      session_id: saved.id,
      role: role.slug,
      role_name: role.name,
      model: result.model,
      reply: result.text,
      usage: result.usage,
      tools_used: result.toolsUsed,
      tool_trace: result.toolTrace,
      warnings: result.warnings,
      stopped: result.stopped
    };
  });
}

async function ensureStepSessions(app, team, roles, model) {
  return app.store.withLock(`team:${team.id}`, async () => {
    const freshTeam = await app.store.getTeam(team.id);
    const sessions = {};
    for (const role of roles) {
      const { session } = await app.store.ensureTeamRoleSession(freshTeam, role, {
        model: model || role.model || app.config.model
      });
      sessions[role.slug] = session;
    }
    return { team: freshTeam, sessions };
  });
}

async function executeSteps(app, {
  workflowName,
  steps,
  task,
  context = '',
  teamId = null,
  includeDiff = false,
  model = null,
  signal = null,
  finalMode = 'last',
  teamName = ''
}) {
  let team;
  if (teamId) {
    team = await app.store.getTeam(teamId);
  } else {
    team = await app.store.createTeam({
      name: teamName || `${workflowName}: ${boundText(task, 60)}`,
      workflow: workflowName
    });
  }

  let effectiveContext = String(context || '').trim();
  let diff = '';
  if (includeDiff) {
    diff = await readGitDiff(app.config.workspace, { maxChars: app.config.maxDiffChars });
    if (!diff) {
      effectiveContext = `${effectiveContext}\n\n(No uncommitted git diff was found in the workspace; review the task description and any provided context.)`.trim();
    }
  }

  const priorSteps = [];
  const groups = [];
  const allSessions = {};
  const warnings = [];

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    const stepSlugs = step.type === 'parallel' ? step.roles : [step.role];
    const roles = resolveRoles(app.registry, stepSlugs);
    const ensured = await ensureStepSessions(app, team, roles, model);
    team = ensured.team;
    const stepSessions = ensured.sessions;
    for (const [slug, session] of Object.entries(stepSessions)) {
      allSessions[slug] = session.id;
    }

    const promptText = composeStepMessage({
      workflowName,
      stepNumber: index + 1,
      instruction: step.instruction,
      task,
      context: effectiveContext,
      priorSteps: [...priorSteps],
      diff,
      maxWorkflowOutputChars: app.config.maxWorkflowOutputChars,
      maxDiffChars: app.config.maxDiffChars
    });

    const runOne = async role => {
      const roleCtx = app.roleContexts.get(role.slug);
      try {
        const result = await runSessionTurn(app, roleCtx, stepSessions[role.slug], promptText, { model, signal });
        return { ...result, step: index + 1 };
      } catch (error) {
        const message = error?.message || String(error);
        warnings.push(`${role.name} failed at step ${index + 1}: ${message}`);
        return {
          step: index + 1,
          session_id: stepSessions[role.slug].id,
          role: role.slug,
          role_name: role.name,
          reply: '',
          error: message,
          warnings: [],
          tools_used: [],
          usage: null
        };
      }
    };

    const results =
      step.type === 'parallel'
        ? await Promise.all(roles.map(runOne))
        : [await runOne(roles[0])];

    groups.push({ step: index + 1, kind: step.type, instruction: step.instruction, results });

    for (const result of results) {
      if (result.error) {
        priorSteps.push({
          roleSlug: result.role,
          roleName: result.role_name,
          label: `step ${index + 1} failed`,
          text: `[${result.role_name} failed: ${result.error}]`
        });
      } else if (result.reply?.trim()) {
        priorSteps.push({
          roleSlug: result.role,
          roleName: result.role_name,
          label: `step ${index + 1}`,
          text: result.reply
        });
      }
    }
  }

  let final = '';
  let finalRole = null;
  if (finalMode === 'combine') {
    const all = groups
      .flatMap(group => group.results)
      .filter(result => !result.error && result.reply?.trim());
    final = all.map(result => `## ${result.role_name}\n\n${result.reply.trim()}`).join('\n\n');
    finalRole = 'roundtable';
  } else {
    const lastGroup = groups[groups.length - 1];
    const chosen =
      lastGroup?.results?.find(result => !result.error && result.reply?.trim()) ||
      lastGroup?.results?.[0];
    final = chosen?.reply?.trim() || '';
    finalRole = chosen?.role || null;
  }
  if (!final) warnings.push('No final answer was produced.');

  await app.store.withLock(`team:${team.id}`, async () => {
    const fresh = await app.store.getTeam(team.id);
    await app.store.recordTeamRun(fresh, {
      workflow: workflowName,
      task: boundText(task, 240),
      final_preview: boundText(final, 400),
      sessions: allSessions,
      at: new Date().toISOString()
    });
  });

  return {
    team_id: team.id,
    team_name: team.name,
    workflow: workflowName,
    task,
    context_chars: effectiveContext.length,
    diff_included: Boolean(diff),
    groups,
    final,
    final_role: finalRole,
    sessions: allSessions,
    warnings,
    model: model || app.config.model
  };
}

export async function runWorkflow(app, {
  workflow,
  task,
  context = '',
  teamId = null,
  includeDiff = undefined,
  model = null,
  signal = null
}) {
  const name = String(workflow || '').trim();
  const definition = WORKFLOWS[name];
  if (!definition) {
    throw new Error(`Unknown workflow "${name}". Available: ${Object.keys(WORKFLOWS).join(', ')}`);
  }
  if (!String(task || '').trim()) throw new Error('A task is required.');
  const useDiff = includeDiff ?? name === 'code_review';
  return executeSteps(app, {
    workflowName: name,
    steps: definition.steps,
    task,
    context,
    teamId,
    includeDiff: useDiff,
    model,
    signal
  });
}

export async function runCollaborate(app, {
  task,
  roles: roleInputs,
  mode = 'pipeline',
  synthesizer = null,
  context = '',
  teamId = null,
  includeDiff = false,
  model = null,
  signal = null
}) {
  if (!String(task || '').trim()) throw new Error('A task is required.');
  const roles = resolveRoles(app.registry, roleInputs);
  if (!roles.length) throw new Error('Provide at least one role.');
  const normalizedMode = String(mode || 'pipeline').toLowerCase();
  let steps;
  let finalMode = 'last';
  if (normalizedMode === 'pipeline') {
    steps = roles.map((role, index) => ({
      type: 'role',
      role: role.slug,
      instruction:
        index === 0
          ? 'Start the collaboration. Give your domain view, decisions, and concrete recommendations for the task.'
          : 'Build on the prior outputs. Add your domain view, flag conflicts or missing constraints, and make concrete recommendations.'
    }));
  } else if (normalizedMode === 'roundtable') {
    steps = [
      {
        type: 'parallel',
        roles: roles.map(role => role.slug),
        instruction:
          'Answer the task independently from your domain. Be concrete, state assumptions, and flag risks or missing context. Do not try to speak for the other roles.'
      }
    ];
    if (synthesizer) {
      const synth = resolveRole(app.registry, synthesizer);
      steps.push({
        type: 'synthesis',
        role: synth.slug,
        instruction:
          'Synthesize the roundtable into a coherent answer: agreements, conflicts, decisions, risks, and next steps.'
      });
    } else {
      finalMode = 'combine';
    }
  } else if (normalizedMode === 'review') {
    if (roles.length < 2) throw new Error('Review mode needs a maker role and at least one reviewer role.');
    const maker = synthesizer ? resolveRole(app.registry, synthesizer) : roles[0];
    const reviewerRoles = roles.slice(1);
    if (!reviewerRoles.length) throw new Error('Review mode needs at least one reviewer role.');
    steps = [
      {
        type: 'role',
        role: roles[0].slug,
        instruction: 'Produce a draft solution or deliverable for the task. Make it concrete enough to review.'
      },
      {
        type: 'parallel',
        roles: reviewerRoles.map(role => role.slug),
        instruction:
          'Critique the draft from your domain. List concrete issues, missing requirements, edge cases, and tests. Separate must-fix items from suggestions.'
      },
      {
        type: 'synthesis',
        role: maker.slug,
        instruction:
          'Revise the draft using the reviews. Return the final version with unresolved questions and the checks or tests still needed.'
      }
    ];
  } else {
    throw new Error(`Unknown collaborate mode "${mode}". Use pipeline, roundtable, or review.`);
  }

  const includeDiffResolved = Boolean(includeDiff);
  return executeSteps(app, {
    workflowName: `collaborate:${normalizedMode}`,
    steps,
    task,
    context,
    teamId,
    includeDiff: includeDiffResolved,
    model,
    signal,
    finalMode,
    teamName: `collaborate: ${boundText(task, 60)}`
  });
}
