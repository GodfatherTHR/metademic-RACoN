import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { isTauriRuntime, mockAppInfo, mockBridgeCall } from "./browserMock";
import type {
  AppInfo,
  BootstrapData,
  BridgeLine,
  CatalogData,
  ChatMessage,
  ChatResult,
  DownloadedUpdate,
  GoogleAuthPollResult,
  GoogleAuthStart,
  InstallUpdateResult,
  MeshCluster,
  MeshClusterMember,
  MeshLocalModel,
  MeshSession,
  MeshSessionStartResult,
  MeshShareResult,
  MeshStatusData,
  ModelsData,
  PullData,
  ServiceActionData,
  TaskManagerSnapshot,
  UpdateAsset,
  UpdateCheckResult,
  VoiceSetupData,
  VoiceStatusData,
} from "./types";

interface BridgeEventPayload {
  call_id: string;
  line: BridgeLine;
}

export interface BridgeCallOptions {
  onLine?: (line: BridgeLine) => void;
  signal?: AbortSignal;
}

let callSequence = 0;

function nextCallId(): string {
  callSequence += 1;
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `call-${callSequence}-${random}`;
}

export async function bridgeCall<T>(
  action: string,
  payload: Record<string, unknown> = {},
  options: BridgeCallOptions = {}
): Promise<T> {
  if (!isTauriRuntime()) {
    if (import.meta.env.DEV) {
      try {
        const res = await fetch(`/__dev_bridge/${encodeURIComponent(action)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: options.signal,
        });
        const parsed = (await res.json().catch(() => null)) as {
          type?: string;
          ok?: boolean;
          data?: T;
          error?: string;
          events?: BridgeLine[];
        } | null;
        if (parsed && typeof parsed.ok === "boolean") {
          for (const line of parsed.events || []) {
            options.onLine?.(line);
          }
          if (!parsed.ok) {
            throw new Error(parsed.error || "RACoN operation failed.");
          }
          return parsed.data as T;
        }
      } catch (error) {
        if (error instanceof Error && error.message !== "Failed to fetch" && !error.message.includes("Runtime not staged")) {
          throw error;
        }
      }
    }
    return mockBridgeCall<T>(action, payload, options);
  }
  const callId = nextCallId();
  let unlisten: (() => void) | null = null;

  if (options.onLine) {
    unlisten = await listen<BridgeEventPayload>("bridge-event", event => {
      if (event.payload?.call_id === callId) {
        options.onLine?.(event.payload.line);
      }
    });
  }

  const onAbort = () => {
    invoke("bridge_cancel", { callId }).catch(() => {
      /* the process may have already completed */
    });
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await invoke<{
      type?: string;
      ok?: boolean;
      data?: T;
      error?: string;
    }>("bridge_run", { callId, action, payload });

    if (!response || response.type !== "result" || !response.ok) {
      throw new Error(response?.error || "RACoN operation failed.");
    }
    return response.data as T;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    unlisten?.();
  }
}

export function bootstrapData(): Promise<BootstrapData> {
  return bridgeCall<BootstrapData>("bootstrap", {});
}

export function loadCatalogData(): Promise<CatalogData> {
  return bridgeCall<CatalogData>("catalog", {});
}

export function loadChatModels(): Promise<ModelsData> {
  return bridgeCall<ModelsData>("models", {});
}

export function pullModel(
  id: string,
  hfToken: string | undefined,
  options: BridgeCallOptions
): Promise<PullData> {
  return bridgeCall<PullData>(
    "pull",
    { id, ...(hfToken ? { hfToken } : {}) },
    options
  );
}

export function setServingModels(models: string[]): Promise<{ serving: string[] }> {
  return bridgeCall<{ serving: string[] }>("serve", { models });
}

export function removeModel(id: string): Promise<{ removed: string; serving: string[] }> {
  return bridgeCall<{ removed: string; serving: string[] }>("remove", { id });
}

export function importModel(path: string): Promise<{
  id: string;
  serving: string[];
  llamaRuntime?: { ok: boolean; installed: boolean; path: string; managed?: boolean; tag?: string } | null;
  llamaRuntimeError?: string;
}> {
  return bridgeCall("importModel", { path });
}

export function loadVoiceStatus(): Promise<VoiceStatusData> {
  return bridgeCall<VoiceStatusData>("voiceStatus", {});
}

export function runVoiceSetup(
  hfToken: string | undefined,
  options: BridgeCallOptions
): Promise<VoiceSetupData> {
  return bridgeCall<VoiceSetupData>(
    "voiceSetup",
    { ...(hfToken ? { hfToken } : {}) },
    options
  );
}

export function serviceAction(action: string): Promise<ServiceActionData> {
  return bridgeCall<ServiceActionData>("service", { action });
}

export function saveApiKey(
  url: string,
  apiKey: string
): Promise<{ base: string; device: string; restart?: { ok?: boolean } | null }> {
  return bridgeCall<{ base: string; device: string; restart?: { ok?: boolean } | null }>(
    "saveApiKey",
    { url, apiKey }
  );
}

export function logoutApiKey(): Promise<{
  removed: boolean;
  revoked?: boolean;
  restart?: { ok?: boolean } | null;
}> {
  return bridgeCall<{ removed: boolean; revoked?: boolean; restart?: { ok?: boolean } | null }>(
    "logout",
    {}
  );
}

export function startGoogleAuth(url?: string): Promise<GoogleAuthStart> {
  return bridgeCall<GoogleAuthStart>("startGoogleAuth", url ? { url } : {});
}

export function pollGoogleAuth(deviceCode: string, base: string): Promise<GoogleAuthPollResult> {
  return bridgeCall<GoogleAuthPollResult>("pollGoogleAuth", { deviceCode, url: base });
}

export function openAuthUrl(url: string): Promise<{ opened: boolean }> {
  return bridgeCall<{ opened: boolean }>("openUrl", { url });
}

export function loadLogs(lines = 250): Promise<{ lines: string[]; path: string }> {
  return bridgeCall<{ lines: string[]; path: string }>("logs", { lines });
}

export function loadTaskManager(): Promise<TaskManagerSnapshot> {
  return bridgeCall<TaskManagerSnapshot>("taskManager", {});
}

export function endTaskProcess(pid: number): Promise<{ ended: boolean; pid: number }> {
  return bridgeCall<{ ended: boolean; pid: number }>("endProcess", { pid });
}

export function sendChat(
  messages: Array<Pick<ChatMessage, "role" | "content">>,
  model: string,
  maxTokens: number,
  options: BridgeCallOptions
): Promise<ChatResult> {
  return bridgeCall<ChatResult>(
    "chat",
    {
      model,
      maxTokens,
      messages: messages.map(message => ({
        role: message.role,
        content: message.content,
      })),
    },
    options
  );
}

export function loadMeshStatus(): Promise<MeshStatusData> {
  return bridgeCall<MeshStatusData>("meshStatus", {});
}

export function setMeshSharing(
  enabled: boolean,
  options: { host?: string; port?: number; threads?: number; cache?: boolean } = {},
  callOptions: BridgeCallOptions = {}
): Promise<MeshShareResult> {
  return bridgeCall<MeshShareResult>(
    "meshShare",
    { enabled, ...options },
    callOptions
  );
}

export function createMeshCluster(payload: {
  modelId: string;
  name?: string;
  alias?: string;
  modelSha256?: string;
}): Promise<{ cluster: MeshCluster; model: MeshLocalModel }> {
  return bridgeCall<{ cluster: MeshCluster; model: MeshLocalModel }>("meshClusterCreate", payload);
}

export function addMeshMember(
  clusterId: string,
  nodeId: string,
  role: "head" | "worker" = "worker"
): Promise<{ member: MeshClusterMember }> {
  return bridgeCall<{ member: MeshClusterMember }>("meshClusterAddMember", {
    clusterId,
    nodeId,
    role,
  });
}

export function removeMeshMember(clusterId: string, nodeId: string): Promise<{ removed: boolean }> {
  return bridgeCall<{ removed: boolean }>("meshClusterRemoveMember", { clusterId, nodeId });
}

export function planMeshCluster(
  clusterId: string,
  options: {
    splitPolicy?: string;
    modelTotalLayers?: number;
    bytesPerLayerMb?: number;
    maxLinkLatencyMs?: number;
    minWorkerLayers?: number;
  } = {}
): Promise<{ session: MeshSession }> {
  return bridgeCall<{ session: MeshSession }>("meshClusterPlan", {
    clusterId,
    ...options,
  });
}

export function listMeshSessions(clusterId: string): Promise<{ sessions: MeshSession[] }> {
  return bridgeCall<{ sessions: MeshSession[] }>("meshClusterSessions", { clusterId });
}

export function startMeshSession(
  sessionId: string,
  options: { contextSize?: number; threads?: number; headGpuLayers?: number; timeoutMs?: number } = {},
  callOptions: BridgeCallOptions = {}
): Promise<MeshSessionStartResult> {
  return bridgeCall<MeshSessionStartResult>(
    "meshSessionStart",
    { sessionId, ...options },
    callOptions
  );
}

export function stopMeshSession(sessionId?: string): Promise<{
  stopped: boolean;
  status: MeshStatusData;
  session?: MeshSession | null;
}> {
  return bridgeCall("meshSessionStop", { ...(sessionId ? { sessionId } : {}) });
}

export function getAppInfo(): Promise<AppInfo> {
  if (!isTauriRuntime()) return Promise.resolve(mockAppInfo());
  return invoke<AppInfo>("app_info");
}

export function quitApp(): Promise<void> {
  if (!isTauriRuntime()) return Promise.resolve();
  return invoke("quit_app");
}

export function checkForUpdate(currentVersion: string): Promise<UpdateCheckResult> {
  return bridgeCall<UpdateCheckResult>("checkUpdate", { currentVersion });
}

export function downloadUpdate(
  asset: UpdateAsset,
  options: BridgeCallOptions = {}
): Promise<DownloadedUpdate> {
  return bridgeCall<DownloadedUpdate>("downloadUpdate", { ...asset }, options);
}

export function installUpdate(path: string, kind: string): Promise<InstallUpdateResult> {
  return bridgeCall<InstallUpdateResult>("installUpdate", { path, kind });
}

export async function chooseGgufFile(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await open({
    multiple: false,
    directory: false,
    title: "Import a GGUF model",
    filters: [{ name: "GGUF model", extensions: ["gguf"] }],
  });
  if (Array.isArray(selected)) return selected[0] || null;
  return selected || null;
}

export function formatBytes(bytes: number | undefined | null): string {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return "-";
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

export function formatMb(mb: number | undefined | null): string {
  const value = Number(mb || 0);
  if (!Number.isFinite(value) || value <= 0) return "-";
  if (value >= 1024) return `${(value / 1024).toFixed(1)} GB`;
  return `${Math.round(value)} MB`;
}

export function formatTimestamp(seconds: number | undefined | null): string {
  const value = Number(seconds || 0);
  if (!Number.isFinite(value) || value <= 0) return "never";
  const date = new Date(value < 1e12 ? value * 1000 : value);
  if (Number.isNaN(date.getTime())) return "unknown";
  const diff = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (diff < 10) return "just now";
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return date.toLocaleDateString();
}
