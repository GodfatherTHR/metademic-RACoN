export type Page =
  | "overview"
  | "chat"
  | "models"
  | "mesh"
  | "worker"
  | "taskmanager"
  | "voice"
  | "activity"
  | "updates"
  | "profile"
  | "settings";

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

export interface WorkerMeshState {
  enabled?: boolean;
  running?: boolean;
  available?: boolean;
  host?: string;
  port?: number;
  endpoint?: string;
  rpcServer?: string;
  error?: string;
}

export interface WorkerStatus {
  pid?: number;
  node_id?: string;
  public_key_hex?: string;
  coordinator_url?: string;
  trust_state?: string;
  engine?: string;
  models?: string[];
  mesh?: WorkerMeshState;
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

export interface MeshShareConfig {
  enabled: boolean;
  host: string;
  port: number;
  threads: number;
  cache: boolean;
  endpoint: string;
  configPath?: string;
  exists?: boolean;
  source?: string;
  error?: string;
}

export interface MeshHeadStatus {
  present?: boolean;
  running: boolean;
  pid?: number | null;
  processAlive?: boolean;
  port?: number;
  alias?: string;
  modelId?: string;
  sessionId?: string;
  clusterId?: string;
  startedAt?: string;
  error?: string;
}

export interface MeshNodeCapabilities {
  rpc_endpoint: string;
  gpu_name: string;
  gpu_vram_mb: number | null;
  ram_available_mb: number;
  ram_total_mb: number;
  cpu_cores: number | null;
  models: string[];
  features: string[];
}

export interface MeshNode {
  id: string;
  name: string;
  online: boolean;
  status: string;
  host: string;
  owner?: { user_id?: string; email?: string; display_name?: string } | null;
  isCurrent: boolean;
  capabilities: MeshNodeCapabilities;
}

export interface MeshLocalModel {
  id: string;
  filename: string;
  sizeBytes: number;
  totalLayers: number;
  contextLength: number;
  architecture: string;
  valid: boolean;
  layersKnown: boolean;
}

export interface MeshClusterModel {
  id: string;
  sha256?: string | null;
  size_bytes?: number | null;
  alias: string;
  total_layers?: number | null;
}

export interface MeshClusterMember {
  id?: number;
  cluster_id?: string;
  node_id: string;
  node_name?: string | null;
  role: "head" | "worker" | string;
  overlay_address?: string | null;
  rpc_endpoint?: string | null;
  max_layers?: number | null;
  compute_score?: number | null;
  link_latency_ms?: number | null;
  link_mbps?: number | null;
}

export interface MeshLayerAssignment {
  device: string;
  layer_start: number;
  layer_end: number;
  count: number;
  param_fraction?: number;
}

export interface MeshPlan {
  total_layers: number;
  policy?: string;
  head_node_id?: string;
  device_order: string[];
  worker_layers: number;
  head_layers: number;
  worker_ratios: number[];
  assignments: MeshLayerAssignment[];
  dropped: Array<{ node_id: string; reason: string }>;
  bytes_per_layer_mb?: number;
  model_total_layers?: number;
}

export interface MeshSessionRank {
  node_id: string;
  rank: number;
  role: string;
  overlay_address?: string | null;
  rpc_endpoint?: string | null;
  layer_start?: number | null;
  layer_end?: number | null;
  state: string;
  pid?: number | null;
  error_text?: string | null;
}

export interface MeshSession {
  id: string;
  cluster_id: string;
  owner_user_id: string;
  model_id: string;
  model_sha256?: string | null;
  state: string;
  plan: MeshPlan;
  topology: {
    head_node_id?: string;
    workers?: Array<{ node_id: string; rpc_endpoint?: string | null; overlay_address?: string | null }>;
    dropped?: Array<{ node_id: string; reason: string }>;
  };
  ranks: MeshSessionRank[];
  error_code?: string | null;
  error_message?: string | null;
  created_at?: string;
  started_at?: string | null;
  ready_at?: string | null;
  ended_at?: string | null;
}

export interface MeshCluster {
  id: string;
  owner_user_id: string;
  name: string;
  policy: string;
  state: string;
  model: MeshClusterModel;
  settings?: Record<string, unknown>;
  members?: MeshClusterMember[];
  sessions?: MeshSession[];
  created_at?: string;
  updated_at?: string;
}

export interface MeshStatusData {
  account: { user: AccountUser; base: string } | null;
  connection: { connected: boolean; error: string };
  connectionError: string;
  local: {
    share: MeshShareConfig;
    runtime: {
      available: boolean;
      supported: boolean;
      rpcServer: string;
      llamaServer: string;
      reason: string;
      tag: string;
      managed: boolean;
    };
    worker: {
      nodeId: string;
      running: boolean;
      present: boolean;
      trustState: string;
      mesh: WorkerMeshState | null;
      error: string;
    };
    head: MeshHeadStatus;
    service: { installed: boolean; running: boolean; platform: string };
  };
  nodes: MeshNode[];
  clusters: MeshCluster[];
  models: MeshLocalModel[];
  detectedHost: string;
}

export interface MeshShareResult {
  enabled: boolean;
  config: MeshShareConfig;
  runtime: MeshStatusData["local"]["runtime"];
  service: { installed?: boolean; running?: boolean; platform?: string };
  result: { ok: boolean; message: string };
  status: MeshStatusData;
}

export interface MeshSessionStartResult {
  session: MeshSession;
  head: MeshHeadStatus;
  model: { alias: string; modelId: string; contextSize: number; threads: number };
  rpc: { endpoints: string[]; workerLayers: number; workerRatios: number[] };
}

export interface TaskManagerGpu {
  name: string;
  utilizationPercent: number | null;
  memoryUsedMb: number | null;
  memoryTotalMb: number | null;
  temperatureC: number | null;
}

export interface TaskManagerDrive {
  name: string;
  label: string;
  totalGb: number;
  freeGb: number;
  usedGb: number;
  usedPercent: number;
}

export interface TaskManagerOsProcess {
  pid: number;
  name: string;
  memoryMb: number;
  cpuSeconds: number;
  threads: number;
  title: string;
  isRaconAi: boolean;
}

export interface TaskManagerSnapshot {
  timestamp: number;
  source?: string;
  system: {
    hostname: string;
    os: string;
    arch: string;
    uptimeSeconds: number;
    cpuModel: string;
    cpuSpeedMhz: number;
    cpuPercent: number;
    perCorePercent: number[];
    ramTotalMb: number;
    ramUsedMb: number;
    ramFreeMb: number;
    ramPercent: number;
    nodeVersion: string;
  };
  gpus: TaskManagerGpu[];
  drives: TaskManagerDrive[];
  osProcesses: TaskManagerOsProcess[];
  processes: Array<{
    id: string;
    name: string;
    category: "Service" | "Runtime" | "Network" | "Desktop";
    status: "running" | "stopped" | "inactive";
    pid: number | null;
    memoryMb?: number | null;
    detail: string;
    uptimeSeconds: number | null;
    actionable?: "worker" | "meshHead" | "meshShare" | null;
  }>;
  worker: WorkerStatus;
  service: ServiceStatus;
  mesh: {
    shareEnabled: boolean;
    endpoint: string;
    runtimeAvailable: boolean;
    head: MeshHeadStatus;
  };
  voice: {
    installed: boolean;
    modelsCount: number;
  };
  models: {
    serving: string[];
    gguf: LocalModel[];
    voice: VoiceModelInfo[];
    ollama: string[];
    totalSizeBytes: number;
  };
  recentLogs: string[];
}
