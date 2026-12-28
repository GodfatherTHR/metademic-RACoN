import { loadRoles } from './roles.mjs';
import { createSkillLoader } from './skills.mjs';
import { SessionStore } from './sessions.mjs';
import { loadBrief, buildSystemPrompt } from './prompts.mjs';
import { createWorkspaceTools } from './workspace_tools.mjs';

export async function createApp(config) {
  const registry = await loadRoles(config.rolesDir);
  const skillLoader = createSkillLoader(config);
  const store = new SessionStore(config);
  const brief = await loadBrief(config);
  const roleContexts = new Map();
  const warnings = [];

  if (config.eccExplicit?.length && config.eccRoots.length === 0) {
    warnings.push('RACON_MCP_ECC_ROOT is set but no readable ECC root was found.');
  }
  for (const missing of config.eccMissing || []) {
    warnings.push(`ECC root not found: ${missing}`);
  }

  for (const role of registry.list) {
    const bundle = await skillLoader.loadForRole(role);
    if (bundle.warnings?.length) {
      for (const warning of bundle.warnings) warnings.push(`${role.slug}: ${warning}`);
    }
    const tools = await createWorkspaceTools({
      workspace: config.workspace,
      role,
      config
    });
    const systemPrompt = buildSystemPrompt({
      role,
      brief,
      bundle,
      config,
      toolsInfo: { enabled: tools.enabled, denied: tools.denied }
    });
    roleContexts.set(role.slug, { role, bundle, tools, systemPrompt });
  }

  return { config, registry, skillLoader, store, brief, roleContexts, warnings };
}
