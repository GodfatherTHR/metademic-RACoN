import type {
  AppInfo,
  BootstrapData,
  CatalogData,
  ChatResult,
  MeshStatusData,
  ModelsData,
  ServiceActionData,
  TaskManagerSnapshot,
  VoiceStatusData,
} from "./types";
import type { BridgeCallOptions } from "./api";

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

const nowSec = () => Math.floor(Date.now() / 1000);

const MOCK_BOOTSTRAP: BootstrapData = {
  version: "2.2.2",
  hardware: {
    cpu: "Preview CPU (Browser Mock)",
    cores: 8,
    ramTotalMb: 16384,
    ramFreeMb: 9216,
    os: "win32",
    arch: "x64",
    node: "v22.0.0",
  },
  paths: {
    dataDir: "C:\\Users\\demo\\AppData\\Roaming\\RACoN",
    modelDir: "C:\\Users\\demo\\AppData\\Roaming\\RACoN\\models",
    workerConfig: "C:\\Users\\demo\\AppData\\Roaming\\RACoN\\worker-config.json",
    workerLog: "C:\\Users\\demo\\AppData\\Roaming\\RACoN\\worker.log",
    service: {
      dataDir: "C:\\Users\\demo\\AppData\\Roaming\\RACoN",
      log: "C:\\Users\\demo\\AppData\\Roaming\\RACoN\\worker.log",
    },
  },
  connection: {
    connected: true,
    base: "https://racon.metademic.org",
    local: false,
    error: "",
  },
  credentials: [
    {
      name: "cli-auth.json",
      present: true,
      base: "https://racon.metademic.org",
      tokenKey: "api_key",
      tokenPresent: true,
    },
  ],
  account: {
    provider: "google",
    user: {
      id: "preview-user",
      email: "demo@metademic.org",
      display_name: "Preview User",
      avatar_url: "",
    },
    base: "https://racon.metademic.org",
    device: {
      id: "dev-win64",
      name: "WIN64-PREVIEW",
      platform: "win32",
      app_version: "2.2.2",
    },
    signed_at: new Date().toISOString(),
  },
  worker: {
    status: {
      pid: 1234,
      node_id: "win64-preview-node",
      coordinator_url: "https://racon.metademic.org",
      trust_state: "trusted",
      engine: "llama.cpp",
      models: ["qwen2.5-3b-instruct"],
      started_at: nowSec() - 3600,
      last_heartbeat: nowSec() - 5,
      completed_tasks: 42,
      failed_tasks: 0,
      running: true,
      present: true,
    },
    config: { serving_models: ["qwen2.5-3b-instruct"] },
    serving: ["qwen2.5-3b-instruct"],
    models: [
      {
        id: "qwen2.5-3b-instruct",
        filename: "qwen2.5-3b-instruct-q4_k_m.gguf",
        sizeBytes: 2.0 * 1024 ** 3,
      },
    ],
    voiceModels: [],
    ollamaModels: [],
  },
  voice: {
    runtime: {
      venv: "C:\\Users\\demo\\AppData\\Roaming\\RACoN\\voice-venv",
      python: "python.exe",
      managed: true,
      installed: false,
      models: [],
    },
    models: [],
    specs: [
      { id: "whisper-small", label: "Whisper Small", voiceKind: "stt" },
      { id: "kokoro-82m", label: "Kokoro 82M", voiceKind: "tts" },
    ],
    serving: [],
    envTokenConfigured: false,
  },
  service: {
    platform: "win32",
    name: "RACoN Worker",
    installed: true,
    running: true,
    detail: "Browser preview mock — running",
    status: "running",
  },
  logs: [
    "[preview] Browser mock mode active (no Tauri runtime detected).",
    "[worker] Connected to https://racon.metademic.org",
    "[worker] Serving model: qwen2.5-3b-instruct",
    "[heartbeat] ok (42 tasks completed)",
  ],
};

const MOCK_CATALOG: CatalogData = {
  source: "browser-preview",
  connection: MOCK_BOOTSTRAP.connection,
  models: [
    {
      id: "qwen2.5-3b-instruct",
      name: "Qwen 2.5 3B Instruct",
      description: "Fast lightweight instruction model for local inference.",
      runtime: "llama.cpp",
      family: "qwen",
      params: "3B",
      quantization: "Q4_K_M",
      sizeBytes: 2.0 * 1024 ** 3,
      hardwareTier: "low",
      license: "Apache-2.0",
      source: "huggingface",
      requiresAuth: false,
      multimodal: false,
      preferred: true,
      activeParams: 3,
      thinkingDefault: false,
      filename: "qwen2.5-3b-instruct-q4_k_m.gguf",
      url: "",
      voice: false,
      installed: true,
      serving: true,
    },
    {
      id: "llama-3.2-8b-instruct",
      name: "Llama 3.2 8B Instruct",
      description: "Balanced reasoning and chat model.",
      runtime: "llama.cpp",
      family: "llama",
      params: "8B",
      quantization: "Q4_K_M",
      sizeBytes: 4.9 * 1024 ** 3,
      hardwareTier: "medium",
      license: "Llama-3.2",
      source: "huggingface",
      requiresAuth: false,
      multimodal: false,
      preferred: false,
      activeParams: 8,
      thinkingDefault: false,
      filename: "llama-3.2-8b-instruct-q4_k_m.gguf",
      url: "",
      voice: false,
      installed: false,
      serving: false,
    },
  ],
  installedNetworkIds: ["qwen2.5-3b-instruct"],
  localModels: MOCK_BOOTSTRAP.worker.models,
  voiceModels: [],
  serving: ["qwen2.5-3b-instruct"],
};

const MOCK_MODELS: ModelsData = {
  models: ["racon", "qwen2.5-3b-instruct"],
  connection: {
    connected: true,
    base: "https://racon.metademic.org",
    local: false,
  },
};

const MOCK_MESH: MeshStatusData = {
  account: {
    user: MOCK_BOOTSTRAP.account!.user,
    base: "https://racon.metademic.org",
  },
  connection: { connected: true, error: "" },
  connectionError: "",
  local: {
    share: {
      enabled: false,
      host: "127.0.0.1",
      port: 50052,
      threads: 4,
      cache: false,
      endpoint: "127.0.0.1:50052",
    },
    runtime: {
      available: true,
      supported: true,
      rpcServer: "rpc-server.exe",
      llamaServer: "llama-server.exe",
      reason: "",
      tag: "preview",
      managed: true,
    },
    worker: {
      nodeId: "win64-preview-node",
      running: true,
      present: true,
      trustState: "trusted",
      mesh: null,
      error: "",
    },
    head: { running: false },
    service: { installed: true, running: true, platform: "win32" },
  },
  nodes: [],
  clusters: [],
  models: [
    {
      id: "qwen2.5-3b-instruct",
      filename: "qwen2.5-3b-instruct-q4_k_m.gguf",
      sizeBytes: 2.0 * 1024 ** 3,
      totalLayers: 36,
      contextLength: 32768,
      architecture: "qwen2",
      valid: true,
      layersKnown: true,
    },
  ],
  detectedHost: "127.0.0.1",
};

export function mockAppInfo(): AppInfo {
  return {
    name: "RACoN Desktop (Browser Preview)",
    version: "2.2.2",
    platform: "win32",
    arch: "x64",
  };
}

let initialBootstrapDone = false;

export async function mockBridgeCall<T>(
  action: string,
  payload: Record<string, unknown> = {},
  options: BridgeCallOptions = {}
): Promise<T> {
  switch (action) {
    case "bootstrap":
      if (initialBootstrapDone) {
        await new Promise(resolve => window.setTimeout(resolve, 650));
      } else {
        initialBootstrapDone = true;
      }
      return {
        ...MOCK_BOOTSTRAP,
        service: { ...MOCK_BOOTSTRAP.service },
        worker: {
          ...MOCK_BOOTSTRAP.worker,
          status: { ...MOCK_BOOTSTRAP.worker.status },
        },
      } as T;
    case "catalog":
      return MOCK_CATALOG as T;
    case "models":
      return MOCK_MODELS as T;
    case "voiceStatus":
      return MOCK_BOOTSTRAP.voice as VoiceStatusData as T;
    case "logs":
      return {
        lines: MOCK_BOOTSTRAP.logs,
        path: MOCK_BOOTSTRAP.paths.workerLog,
      } as T;
    case "taskManager": {
      const t = Date.now() / 1000;
      const baseCpu = MOCK_BOOTSTRAP.service.running ? 24 : 7;
      const cpuPercent = Math.round(Math.max(2, Math.min(95, baseCpu + Math.sin(t * 0.9) * 9 + Math.cos(t * 1.7) * 5)));
      const perCorePercent = Array.from({ length: 8 }, (_, idx) =>
        Math.round(Math.max(1, Math.min(98, cpuPercent + Math.sin(t * 1.3 + idx * 0.9) * 14)))
      );
      const ramTotalMb = MOCK_BOOTSTRAP.hardware.ramTotalMb;
      const ramUsedMb = Math.round(
        (MOCK_BOOTSTRAP.service.running ? 7680 : 5420) + Math.sin(t * 0.4) * 160
      );
      const ramFreeMb = Math.max(0, ramTotalMb - ramUsedMb);
      const ramPercent = Math.round((ramUsedMb / ramTotalMb) * 100);
      const svcRunning = Boolean(MOCK_BOOTSTRAP.service.running);
      const svcInstalled = Boolean(MOCK_BOOTSTRAP.service.installed);
      const totalSizeBytes = MOCK_BOOTSTRAP.worker.models.reduce(
        (sum, item) => sum + Number(item.sizeBytes || 0),
        0
      );
      const snapshot: TaskManagerSnapshot = {
        timestamp: Date.now(),
        source: "mock",
        system: {
          hostname: "WIN64-PREVIEW",
          os: "Windows 11 (win32)",
          arch: "x64",
          uptimeSeconds: 18420 + Math.floor(t % 10000),
          cpuModel: MOCK_BOOTSTRAP.hardware.cpu,
          cpuSpeedMhz: 3600,
          cpuPercent,
          perCorePercent,
          ramTotalMb,
          ramUsedMb,
          ramFreeMb,
          ramPercent,
          nodeVersion: MOCK_BOOTSTRAP.hardware.node,
        },
        gpus: [],
        drives: [],
        osProcesses: [],
        processes: [
          {
            id: "desktop-shell",
            name: "RACoN Desktop UI",
            category: "Desktop",
            status: "running",
            pid: 8412,
            detail: "Tauri 2 WebView2 interface & bridge",
            uptimeSeconds: 1420,
            actionable: null,
          },
          {
            id: "worker-service",
            name: "RACoN Worker Service",
            category: "Service",
            status: svcRunning ? "running" : svcInstalled ? "stopped" : "inactive",
            pid: svcRunning ? MOCK_BOOTSTRAP.worker.status.pid || 1234 : null,
            detail: svcRunning
              ? `Serving ${(MOCK_BOOTSTRAP.worker.serving || []).join(", ") || "auto"}`
              : svcInstalled
                ? "Startup service paused"
                : "Startup service not installed",
            uptimeSeconds: svcRunning ? 3600 : null,
            actionable: "worker",
          },
          {
            id: "mesh-head",
            name: "Mesh Head (llama-server)",
            category: "Network",
            status: MOCK_MESH.local.head.running ? "running" : "inactive",
            pid: MOCK_MESH.local.head.pid || null,
            detail: MOCK_MESH.local.head.running
              ? `Port ${MOCK_MESH.local.head.port || 8080}`
              : "No active distributed inference head",
            uptimeSeconds: null,
            actionable: "meshHead",
          },
          {
            id: "mesh-rpc",
            name: "Mesh Compute Share (rpc-server)",
            category: "Network",
            status: MOCK_MESH.local.share.enabled ? "running" : "inactive",
            pid: null,
            detail: MOCK_MESH.local.share.enabled
              ? MOCK_MESH.local.share.endpoint
              : "Sharing disabled",
            uptimeSeconds: null,
            actionable: "meshShare",
          },
          {
            id: "voice-runtime",
            name: "Voice Runtime (Python STT/TTS)",
            category: "Runtime",
            status: MOCK_BOOTSTRAP.voice.runtime.installed ? "running" : "inactive",
            pid: null,
            detail: MOCK_BOOTSTRAP.voice.runtime.installed
              ? `${MOCK_BOOTSTRAP.voice.models.length} voice models ready`
              : "Not installed",
            uptimeSeconds: null,
            actionable: null,
          },
        ],
        worker: { ...MOCK_BOOTSTRAP.worker.status },
        service: { ...MOCK_BOOTSTRAP.service },
        mesh: {
          shareEnabled: MOCK_MESH.local.share.enabled,
          endpoint: MOCK_MESH.local.share.endpoint,
          runtimeAvailable: MOCK_MESH.local.runtime.available,
          head: { ...MOCK_MESH.local.head },
        },
        voice: {
          installed: MOCK_BOOTSTRAP.voice.runtime.installed,
          modelsCount: MOCK_BOOTSTRAP.voice.models.length,
        },
        models: {
          serving: [...MOCK_BOOTSTRAP.worker.serving],
          gguf: [...MOCK_BOOTSTRAP.worker.models],
          voice: [...MOCK_BOOTSTRAP.voice.models],
          ollama: [...MOCK_BOOTSTRAP.worker.ollamaModels],
          totalSizeBytes,
        },
        recentLogs: [...MOCK_BOOTSTRAP.logs],
      };
      return snapshot as T;
    }
    case "meshStatus":
      return MOCK_MESH as T;
    case "service": {
      const svcAction = String(payload.action || "status");
      if (svcAction === "install") {
        MOCK_BOOTSTRAP.service.installed = true;
        MOCK_BOOTSTRAP.service.running = true;
        MOCK_BOOTSTRAP.service.status = "running";
        MOCK_BOOTSTRAP.service.detail = "Browser preview mock — installed and running";
        MOCK_BOOTSTRAP.worker.status.running = true;
      } else if (svcAction === "start" || svcAction === "restart") {
        MOCK_BOOTSTRAP.service.installed = true;
        MOCK_BOOTSTRAP.service.running = true;
        MOCK_BOOTSTRAP.service.status = "running";
        MOCK_BOOTSTRAP.service.detail = `Browser preview mock — ${svcAction === "restart" ? "restarted" : "running"}`;
        MOCK_BOOTSTRAP.worker.status.running = true;
      } else if (svcAction === "stop") {
        MOCK_BOOTSTRAP.service.running = false;
        MOCK_BOOTSTRAP.service.status = "stopped";
        MOCK_BOOTSTRAP.service.detail = "Browser preview mock — paused";
        MOCK_BOOTSTRAP.worker.status.running = false;
      } else if (svcAction === "uninstall") {
        MOCK_BOOTSTRAP.service.installed = false;
        MOCK_BOOTSTRAP.service.running = false;
        MOCK_BOOTSTRAP.service.status = "not_installed";
        MOCK_BOOTSTRAP.service.detail = "Browser preview mock — not installed";
        MOCK_BOOTSTRAP.worker.status.running = false;
      }
      const messages: Record<string, string> = {
        install: "Startup service installed and started (preview).",
        start: "Worker started (preview).",
        stop: "Worker stopped (preview).",
        restart: "Worker restarted (preview).",
        uninstall: "Startup service uninstalled (preview).",
      };
      return {
        action: svcAction,
        result: {
          ok: true,
          message: messages[svcAction] || `[preview] service ${svcAction} simulated`,
          status: MOCK_BOOTSTRAP.service.status,
        },
        status: { ...MOCK_BOOTSTRAP.service },
        paths: MOCK_BOOTSTRAP.paths.service,
      } as ServiceActionData as T;
    }
    case "chat": {
      const text =
        "This is a browser UI preview mock response. Run the Tauri Win64 build for real inference.";
      options.onLine?.({ type: "event", event: "delta", delta: text });
      return {
        text,
        usage: {},
        finishReason: "stop",
        model: String(payload.model || "racon"),
      } as ChatResult as T;
    }
    case "serve":
      return { serving: (payload.models as string[]) || [] } as T;
    case "logout":
      MOCK_BOOTSTRAP.account = null;
      return { removed: true, revoked: true, restart: { ok: true } } as T;
    case "checkUpdate":
      return {
        currentVersion: "2.2.2",
        latestVersion: "2.2.2",
        updateAvailable: false,
        platform: "win32",
        arch: "x64",
        asset: null,
      } as T;
    default:
      return {} as T;
  }
}
