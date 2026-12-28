export const APP_NAME = 'racon-mcp';
export const APP_VERSION = '0.1.0';

export const READ_TOOLS = ['list_files', 'read_file', 'search_files', 'git_status', 'git_diff'];
export const WRITE_TOOLS = ['write_file', 'edit_file'];
export const COMMAND_TOOLS = ['run_command'];
export const ALL_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS, ...COMMAND_TOOLS];
export const DEFAULT_ROLE_TOOLS = ['list_files', 'read_file', 'search_files'];

export const ROLE_TOOL_PREFIX = 'ask_';
export const DEFAULT_MODEL = 'racon-single';
export const DEFAULT_BASE_URL = 'https://racon.metademic.org';

export const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  '.venv-linux',
  'venv',
  'dist',
  'build',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'coverage',
  'target'
]);
