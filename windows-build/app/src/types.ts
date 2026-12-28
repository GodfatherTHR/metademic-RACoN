export type Page = "overview" | "chat" | "models" | "worker" | "voice" | "activity" | "settings";

export interface HardwareInfo {
  cpu: string;
  cores: number;
  ramTotalMb: number;
  ramFreeMb: number;
  os: string;
  arch: string;
  node: string;
}

export interface ConnectionInfo {
  connected: boolean;
  base: string;
  local: boolean;
  error: string;
}

export interface CredentialFile {
  name: string;
  present: boolean;
  base: string;
  tokenKey: string;
  tokenPresent?: boolean;
}

export interface LocalModel {
  id: string;
  filename?: string;
  path?: string;
  sizeBytes?: number;
}

export interface VoiceModelInfo {
  id: string;
  kind?: string;
  voiceKind?: string;
  runtime?: string;
  label?: string;
  directory?: string;
  sizeBytes?: number;
}

export interface VoiceRuntimeInfo {
  venv: string;
  python: string;
  managed: boolean;
  installed: boolean;
  models: string[];
}

export interface VoiceSpec {
  id: string;
  label: string;
  voiceKind: string;
}

export interface VoiceStatusData {
  runtime: VoiceRuntimeInfo;
  models: VoiceModelInfo[];
  specs: VoiceSpec[];
  serving?: string[];
  envTokenConfigured?: boolean;
}

export interface WorkerStatus {
  pid?: number;
  node_id?: string;
  public_key_hex?: string;
  coordinator_url?: string;
  trust_state?: string;
  engine?: string;
  models?: string[];
  started_at?: number;
  last_heartbeat?: number;
  completed_tasks?: number;
  failed_tasks?: number;
  current_task?: string;
  last_error?: string;
  running?: boolean;
  updated_at?: number;
  path?: string;
  present?: boolean;
}

export interface ServiceStatus {
  platform?: string;
  name?: string;
  installed?: boolean;
  running?: boolean;
  detail?: string;
  log?: string;
  script?: string;
  error?: string;
  worker?: WorkerStatus;
  status?: string;
}

export interface ServicePaths {
  dataDir?: string;
  script?: string;
  node?: string;
  log?: string;
  vbs?: string;
  startup?: string;
  systemd?: string;
  launchd?: string;
  termuxLauncher?: string;
  termuxPid?: string;
}

export interface PathsInfo {
  dataDir: string;
  modelDir: string;
  workerConfig: string;
  workerLog: string;
  service: ServicePaths;
}

export interface WorkerData {
  status: WorkerStatus;
  config: { serving_models?: string[] };
  serving: string[];
  models: LocalModel[];
  voiceModels: VoiceModelInfo[];
  ollamaModels: string[];
}

export interface AccountUser {
  id: string;
  email: string;
  display_name: string;
  avatar_url: string;
}

export interface DesktopAccountDevice {
  id: string;
  name: string;
  platform: string;
  app_version: string;
}

export interface DesktopAccount {
  provider: "google" | string;
  user: AccountUser;
  base: string;
  device?: DesktopAccountDevice | null;
  signed_at?: string;
}

export interface GoogleAuthStart {
  device_code: string;
  user_code: string;
  verification_url: string;
  expires_in: number;
  google_auth_enabled: boolean;
  base: string;
  opened: boolean;
}

export interface GoogleAuthPollResult {
  status: "pending" | "expired" | "consumed" | "approved";
  base: string;
  user?: AccountUser;
  device?: DesktopAccountDevice;
  replaced_active?: number;
  restart?: { attempted?: boolean; ok?: boolean; message?: string } | null;
}

export interface BootstrapData {
  version: string;
  hardware: HardwareInfo;
  paths: PathsInfo;
  connection: ConnectionInfo;
  credentials: CredentialFile[];
  account?: DesktopAccount | null;
  worker: WorkerData;
  voice: VoiceStatusData;
  service: ServiceStatus;
  logs: string[];
}

export interface CatalogModel {
  id: string;
  name: string;
  description: string;
  runtime: string;
  family: string;
  params: string;
  quantization: string;
  sizeBytes: number;
  hardwareTier: string;
  license: string;
  source: string;
  requiresAuth: boolean;
  multimodal: boolean;
  preferred: boolean;
  activeParams: number | null;
  thinkingDefault: boolean | null;
  filename: string;
  url: string;
  voice: boolean;
  installed: boolean;
  serving: boolean;
}

export interface CatalogData {
  source: string;
  connection: ConnectionInfo;
  models: CatalogModel[];
  installedNetworkIds: string[];
  localModels: LocalModel[];
  voiceModels: VoiceModelInfo[];
  serving: string[];
}

export interface ModelsData {
  models: string[];
  connection?: { connected: boolean; base: string; local: boolean };
  error?: string;
}

export interface LlamaRuntimeInfo {
  ok: boolean;
  installed: boolean;
  path: string;
  managed?: boolean;
  tag?: string;
}

export interface PullData {
  modelId: string;
  serving: string[];
  directory: string;
  modelDir: string;
  llamaRuntime?: LlamaRuntimeInfo | null;
  llamaRuntimeError?: string;
  restart?: { attempted: boolean; ok: boolean; message: string };
}

export interface ServiceActionData {
  action: string;
  result: { ok: boolean; message: string; status?: string };
  status: ServiceStatus;
  paths: ServicePaths;
}

export interface VoiceSetupData {
  runtime: VoiceRuntimeInfo;
  installed: string[];
  missing: string[];
  serving: string[];
  restart?: { attempted: boolean; ok: boolean; message: string };
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  error?: string;
  model?: string;
  streaming?: boolean;
}

export interface ChatResult {
  text: string;
  usage: Record<string, unknown>;
  finishReason: string | null;
  model: string;
}

export interface BridgeLine {
  type?: string;
  event?: string;
  message?: string;
  delta?: string;
  percent?: number;
  downloaded?: number;
  total?: number;
  label?: string;
  status?: string;
  tasks?: Array<{ task_id?: string; title?: string; status?: string }>;
  task_id?: string;
  title?: string;
  kind?: string;
  [key: string]: unknown;
}

export interface AppInfo {
  name?: string;
  version: string;
  platform: string;
  arch: string;
}

export interface UpdateAsset {
  file: string;
  kind: string;
  version: string;
  sizeBytes: number;
  sha256: string;
  url: string;
  notes?: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  platform: string;
  arch: string;
  asset: UpdateAsset | null;
  checkedAt?: string;
  note?: string;
  notes?: string;
}

export interface DownloadedUpdate {
  path: string;
  file: string;
  sizeBytes: number;
  sha256: string;
  version: string;
  downloaded: boolean;
  cached: boolean;
}

export interface InstallUpdateResult {
  started: boolean;
  quitRequired: boolean;
  message: string;
}

export type UpdateState =
  | "idle"
  | "checking"
  | "downloading"
  | "installing"
  | "installed"
  | "error";

export interface ToastMessage {
  id: number;
  tone: "info" | "success" | "error";
  message: string;
}

export type Notify = (message: string, tone?: ToastMessage["tone"]) => void;
