import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Cpu,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Share2,
  Square,
  Trash2,
  Waypoints
} from "lucide-react";
import type {
  MeshCluster,
  MeshNode,
  MeshSession,
  MeshStatusData,
  Notify,
  Page
} from "../types";
import {
  addMeshMember,
  createMeshCluster,
  formatBytes,
  formatMb,
  loadMeshStatus,
  planMeshCluster,
  setMeshSharing,
  startMeshSession,
  stopMeshSession
} from "../api";
import { Badge, Button, CopyButton, DataRow, EmptyState, Panel, StatusDot } from "../ui";

interface MeshProps {
  refresh: (silent?: boolean) => Promise<void>;
  notify: Notify;
  navigate: (page: Page) => void;
  onGoogleSignIn?: () => void;
  onOpenMeshChat?: (modelAlias: string) => void;
}

const SEGMENT_COLORS = ["#4da6ff", "#31cdb6", "#e2a84f", "#c084fc", "#f07575", "#56c98c"];

function roleLabel(role: string): string {
  return role === "head" ? "Head" : "Worker";
}

function nodeNameFor(nodeId: string, status: MeshStatusData | null, headNodeId?: string | null): string {
  if (nodeId === "head") {
    const head = status?.nodes.find(node => node.id === headNodeId);
    return head ? `${head.name} (head)` : "Head (this PC)";
  }
  const node = status?.nodes.find(item => item.id === nodeId);
  if (node) return node.isCurrent ? `${node.name} (this PC)` : node.name;
  if (nodeId === status?.local.worker.nodeId) return "This PC";
  return nodeId.slice(0, 18);
}

function latestSession(cluster: MeshCluster): MeshSession | null {
  return Array.isArray(cluster.sessions) && cluster.sessions.length ? cluster.sessions[0] : null;
}

function MeshPlanBars({
  session,
  status,
  compact = false
}: {
  session: MeshSession;
  status: MeshStatusData | null;
  compact?: boolean;
}) {
  const plan = session.plan;
  const assignments = Array.isArray(plan?.assignments) ? plan.assignments : [];
  const total = Math.max(1, Number(plan?.total_layers || 1));
  const headNodeId = session.topology?.head_node_id || plan?.head_node_id;
  return (
    <div className={`mesh-layer-map${compact ? " mesh-layer-map--compact" : ""}`}>
      <div className="mesh-layer-bar" role="img" aria-label={`Layer split across ${assignments.length} devices`}>
        {assignments.map((assignment, index) => {
          const percent = Math.max(1, (Number(assignment.count || 0) / total) * 100);
          const name = nodeNameFor(assignment.device, status, headNodeId);
          return (
            <div
              className="mesh-layer-seg"
              key={`${assignment.device}-${assignment.layer_start}`}
              style={{
                width: `${percent}%`,
                background: SEGMENT_COLORS[index % SEGMENT_COLORS.length]
              }}
              title={`${name}: layers ${assignment.layer_start + 1}–${assignment.layer_end + 1} (${assignment.count})`}
            >
              <span>{assignment.count}</span>
            </div>
          );
        })}
      </div>
      <div className="mesh-layer-legend">
        {assignments.map((assignment, index) => (
          <span className="mesh-layer-legend__item" key={`${assignment.device}-legend`}>
            <i style={{ background: SEGMENT_COLORS[index % SEGMENT_COLORS.length] }} />
            <span>{nodeNameFor(assignment.device, status, headNodeId)}</span>
            <b className="mono">{assignment.count} layers</b>
          </span>
        ))}
      </div>
      {!compact ? (
        <div className="mesh-plan-meta">
          <span>
            <b className="mono">{plan.head_layers}</b> head layers
          </span>
          <span>
            <b className="mono">{plan.worker_layers}</b> RPC layers
          </span>
          <span>
            <b className="mono">{plan.total_layers}</b> total layers
          </span>
          {plan.worker_ratios?.length ? (
            <span className="mono">
              ratios {plan.worker_ratios.map(value => value.toFixed(2)).join(" : ")}
            </span>
          ) : null}
        </div>
      ) : null}
      {!compact && plan.dropped?.length ? (
        <div className="mesh-plan-dropped">
          <AlertTriangle size={13} aria-hidden="true" />
          {plan.dropped.map(item => (
            <span key={item.node_id}>
              {nodeNameFor(item.node_id, status, headNodeId)}: {item.reason}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function Mesh({
  refresh,
  notify,
  navigate,
  onGoogleSignIn,
  onOpenMeshChat
}: MeshProps) {
  const [status, setStatus] = useState<MeshStatusData | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [shareBusy, setShareBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [progressText, setProgressText] = useState("");
  const [selectedModelId, setSelectedModelId] = useState("");
  const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(() => new Set());
  const [headNodeId, setHeadNodeId] = useState("");
  const [splitPolicy, setSplitPolicy] = useState<"auto" | "always">("always");
  const [localHost, setLocalHost] = useState("");
  const [localPort, setLocalPort] = useState("50052");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [activeSession, setActiveSession] = useState<MeshSession | null>(null);

  const loadStatus = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const next = await loadMeshStatus();
        setStatus(next);
        setError("");
        setSelectedModelId(previous => {
          if (previous && next.models.some(model => model.id === previous)) return previous;
          return next.models[0]?.id || "";
        });
        setLocalHost(previous => previous || next.local.share.host || next.detectedHost || "");
        setLocalPort(previous => previous || String(next.local.share.port || 50052));
        const onlineNodes = next.nodes.filter(node => node.online);
        setSelectedNodeIds(previous => {
          const valid = new Set<string>();
          const known = new Set(onlineNodes.map(node => node.id));
          if (previous.size) {
            for (const id of previous) if (known.has(id)) valid.add(id);
          }
          if (!valid.size) {
            const current = onlineNodes.find(node => node.isCurrent);
            if (current) valid.add(current.id);
            if (!valid.size && onlineNodes[0]) valid.add(onlineNodes[0].id);
            for (const node of onlineNodes) {
              if (node.capabilities.rpc_endpoint && !node.isCurrent) valid.add(node.id);
            }
          }
          return valid;
        });
        setHeadNodeId(previous => {
          if (previous && onlineNodes.some(node => node.id === previous)) return previous;
          const current = onlineNodes.find(node => node.isCurrent);
          if (current) return current.id;
          return onlineNodes[0]?.id || "";
        });
      } catch (caught) {
        const text = caught instanceof Error ? caught.message : String(caught);
        setError(text);
        if (!silent) notify(text, "error");
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [notify]
  );

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (!status) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && !busy && !shareBusy) void loadStatus(true);
    }, 10000);
    return () => window.clearInterval(timer);
  }, [Boolean(status), busy, shareBusy, loadStatus]);

  const onlineNodes = useMemo(
    () => (status?.nodes || []).filter(node => node.online),
    [status]
  );
  const selectedNodes = useMemo(
    () => onlineNodes.filter(node => selectedNodeIds.has(node.id)),
    [onlineNodes, selectedNodeIds]
  );
  const headNode = selectedNodes.find(node => node.id === headNodeId) || selectedNodes[0] || null;
  const workerNodes = selectedNodes.filter(node => node.id !== headNode?.id);
  const selectedModel = status?.models.find(model => model.id === selectedModelId) || null;
  const share = status?.local.share;
  const head = status?.local.head;
  const signedIn = Boolean(status?.account?.user?.email);

  const showMessage = useCallback(
    (tone: "ok" | "error", text: string) => {
      setMessage({ tone, text });
    },
    []
  );

  async function toggleSharing(nextEnabled: boolean) {
    if (shareBusy || !status) return;
    if (!signedIn) {
      showMessage("error", "Sign in with Google first — your account owns this node and its mesh share.");
      notify("Sign in with Google first to share this computer.", "error");
      return;
    }
    setShareBusy(true);
    setMessage(null);
    setProgressText(nextEnabled ? "Preparing mesh sharing..." : "Stopping mesh sharing...");
    try {
      const host = localHost.trim() || "auto";
      const port = Number(localPort) || 50052;
      const result = await setMeshSharing(
        nextEnabled,
        { host, port },
        {
          onLine: line => {
            if (line.event === "status" && line.message) setProgressText(String(line.message));
            else if (line.event === "progress" && line.label) {
              setProgressText(`${line.label} ${Number(line.percent || 0).toFixed(0)}%`);
            }
          }
        }
      );
      setStatus(result.status);
      const text =
        result.result.message ||
        (nextEnabled
          ? `Mesh sharing enabled on ${result.config.endpoint}.`
          : "Mesh sharing disabled.");
      const tone = result.result.ok ? "ok" : "error";
      showMessage(tone, text);
      notify(text, tone === "ok" ? "success" : "error");
      await refresh(true);
    } catch (caught) {
      const text = caught instanceof Error ? caught.message : String(caught);
      showMessage("error", text);
      notify(text, "error");
    } finally {
      setShareBusy(false);
      setProgressText("");
    }
  }

  function toggleNode(node: MeshNode) {
    const eligible = node.isCurrent || Boolean(node.capabilities.rpc_endpoint);
    if (!eligible) {
      showMessage(
        "error",
        `${node.name} has no mesh RPC endpoint yet. Open RACoN Desktop there and turn on "Share this computer".`
      );
      return;
    }
    setSelectedNodeIds(previous => {
      const next = new Set(previous);
      if (next.has(node.id)) {
        next.delete(node.id);
        if (headNodeId === node.id) {
          const remaining = onlineNodes.find(item => item.id !== node.id && next.has(item.id));
          setHeadNodeId(remaining?.id || "");
        }
      } else {
        next.add(node.id);
        if (!headNodeId) setHeadNodeId(node.id);
      }
      return next;
    });
  }

  async function handleCreateAndPlan() {
    if (busy || !status) return;
    if (!signedIn) {
      showMessage("error", "Sign in with Google first to create a mesh cluster.");
      return;
    }
    if (!selectedModel) {
      showMessage("error", "Install and choose a local GGUF model first.");
      return;
    }
    if (!headNode) {
      showMessage("error", "Select at least one online device for this mesh.");
      return;
    }
    const missingEndpoint = workerNodes.find(node => !node.capabilities.rpc_endpoint);
    if (missingEndpoint) {
      showMessage(
        "error",
        `${missingEndpoint.name} has no RPC endpoint. Turn on "Share this computer" on it first.`
      );
      return;
    }
    setBusy("create");
    setMessage(null);
    try {
      setProgressText("Creating cluster...");
      const { cluster } = await createMeshCluster({
        modelId: selectedModel.id,
        name: `${selectedModel.id} mesh`,
        alias: "racon-mesh"
      });
      setProgressText("Adding head node...");
      await addMeshMember(cluster.id, headNode.id, "head");
      for (const worker of workerNodes) {
        setProgressText(`Adding worker ${worker.name}...`);
        await addMeshMember(cluster.id, worker.id, "worker");
      }
      setProgressText("Planning layer split...");
      const { session } = await planMeshCluster(cluster.id, {
        splitPolicy: workerNodes.length ? splitPolicy : "auto",
        modelTotalLayers: selectedModel.totalLayers || undefined
      });
      setActiveSession(session);
      const text = `Mesh planned: ${session.plan.total_layers} layers across ${selectedNodes.length} device${selectedNodes.length === 1 ? "" : "s"}.`;
      showMessage("ok", text);
      notify(text, "success");
      await loadStatus(true);
    } catch (caught) {
      const text = caught instanceof Error ? caught.message : String(caught);
      showMessage("error", text);
      notify(text, "error");
    } finally {
      setBusy("");
      setProgressText("");
    }
  }

  async function handlePlanExisting(cluster: MeshCluster) {
    if (busy) return;
    setBusy(`plan:${cluster.id}`);
    setMessage(null);
    try {
      const memberCount = cluster.members?.length || 0;
      const { session } = await planMeshCluster(cluster.id, {
        splitPolicy: memberCount > 1 ? splitPolicy : "auto"
      });
      setActiveSession(session);
      const text = `Planned ${session.id} for ${cluster.name}.`;
      showMessage("ok", text);
      notify(text, "success");
      await loadStatus(true);
    } catch (caught) {
      const text = caught instanceof Error ? caught.message : String(caught);
      showMessage("error", text);
      notify(text, "error");
    } finally {
      setBusy("");
    }
  }

  async function handleStart(session: MeshSession) {
    if (busy) return;
    setBusy(`start:${session.id}`);
    setMessage(null);
    setProgressText("Starting local mesh head...");
    try {
      const result = await startMeshSession(
        session.id,
        {},
        {
          onLine: line => {
            if (line.event === "status" && line.message) setProgressText(String(line.message));
            else if (line.event === "progress" && line.label) {
              setProgressText(`${line.label} ${Number(line.percent || 0).toFixed(0)}%`);
            }
          }
        }
      );
      setActiveSession(result.session);
      const text = `Mesh serving ready on ${result.model.alias} (${result.rpc.endpoints.length} RPC node${result.rpc.endpoints.length === 1 ? "" : "s"}); the head PC advertises it as one RACoN serving worker.`;
      showMessage("ok", text);
      notify(text, "success");
      await loadStatus(true);
    } catch (caught) {
      const text = caught instanceof Error ? caught.message : String(caught);
      showMessage("error", text);
      notify(text, "error");
      await loadStatus(true);
    } finally {
      setBusy("");
      setProgressText("");
    }
  }

  async function handleStop(sessionId?: string) {
    if (busy) return;
    setBusy("stop");
    setMessage(null);
    setProgressText("Stopping mesh head...");
    try {
      const result = await stopMeshSession(sessionId || head?.sessionId);
      setStatus(result.status);
      if (result.session) setActiveSession(result.session);
      const text = result.stopped || result.session ? "Mesh session stopped." : "No local mesh head was running.";
      showMessage("ok", text);
      notify(text, "success");
      await refresh(true);
    } catch (caught) {
      const text = caught instanceof Error ? caught.message : String(caught);
      showMessage("error", text);
      notify(text, "error");
    } finally {
      setBusy("");
      setProgressText("");
    }
  }

  function removeSelectedNode(nodeId: string) {
    setSelectedNodeIds(previous => {
      const next = new Set(previous);
      next.delete(nodeId);
      if (headNodeId === nodeId) {
        const replacement = onlineNodes.find(node => node.id !== nodeId && next.has(node.id));
        setHeadNodeId(replacement?.id || "");
      }
      return next;
    });
  }

  const activeHead = head?.running ? head : null;
  const canStartActive = Boolean(
    activeSession &&
    ["planned", "stopped"].includes(activeSession.state) &&
    status?.local.worker.nodeId &&
    (activeSession.topology?.head_node_id || activeSession.plan?.head_node_id) === status.local.worker.nodeId
  );

  return (
    <div className="mesh-page">
      {error ? (
        <div className="banner banner--warn" role="status">
          <div>
            <strong>Mesh status unavailable.</strong> {error}
          </div>
          <Button size="sm" icon={<RefreshCw size={14} />} onClick={() => void loadStatus()}>
            Retry
          </Button>
        </div>
      ) : null}

      {!signedIn ? (
        <div className="mesh-account-banner">
          <div>
            <strong>Sign in to use Mesh.</strong> Your Google account proves ownership of the nodes in
            your cluster and protects your devices.
          </div>
          <Button variant="primary" size="sm" onClick={() => onGoogleSignIn?.()}>
            Sign in with Google
          </Button>
        </div>
      ) : null}

      {activeHead ? (
        <Panel
          className="mesh-active-panel"
          title="Model-parallel serving is live"
          description="This computer hosts the mesh head and advertises the cluster as one serving model on the RACoN network. Chat locally here or call the public API with this model alias."
          actions={
            <Badge tone="ok">
              <StatusDot tone="ok" /> Ready
            </Badge>
          }
        >
          <div className="mesh-active-grid">
            <div className="data-list">
              <DataRow label="Model alias">
                <span className="inline-copy">
                  <code>{activeHead.alias || "racon-mesh"}</code>
                  {activeHead.alias ? <CopyButton text={activeHead.alias} label="Copy" /> : null}
                </span>
              </DataRow>
              <DataRow label="Local head" value={`127.0.0.1:${activeHead.port || ""}`} mono />
              <DataRow label="Session" value={activeHead.sessionId || "-"} mono />
              <DataRow label="Model" value={activeHead.modelId || "-"} mono />
            </div>
            <div className="mesh-active-actions">
              <Button
                variant="primary"
                icon={<ChevronRight size={15} />}
                onClick={() => onOpenMeshChat?.(activeHead.alias || "racon-mesh")}
              >
                Chat with this mesh
              </Button>
              <Button
                icon={<Square size={14} />}
                busy={busy === "stop"}
                onClick={() => void handleStop(activeHead.sessionId)}
              >
                Stop serving
              </Button>
            </div>
          </div>
        </Panel>
      ) : null}

      <div className="mesh-flow-steps" aria-label="Mesh setup steps">
        <div className={`mesh-flow-step${signedIn ? " is-done" : " is-active"}`}>
          <span className="mesh-flow-step__num">{signedIn ? <CheckCircle2 size={16} /> : "1"}</span>
          <div>
            <strong>Sign in</strong>
            <span>Link this computer to your Google account.</span>
          </div>
        </div>
        <ChevronRight size={16} className="mesh-flow-arrow" aria-hidden="true" />
        <div className={`mesh-flow-step${share?.enabled && status?.local.worker.mesh?.running ? " is-done" : " is-active"}`}>
          <span className="mesh-flow-step__num">
            {share?.enabled && status?.local.worker.mesh?.running ? <CheckCircle2 size={16} /> : "2"}
          </span>
          <div>
            <strong>Share this computer</strong>
            <span>Start its RPC worker endpoint on your private network.</span>
          </div>
        </div>
        <ChevronRight size={16} className="mesh-flow-arrow" aria-hidden="true" />
        <div className={`mesh-flow-step${activeHead || activeSession ? " is-active" : ""}`}>
          <span className="mesh-flow-step__num">3</span>
          <div>
            <strong>Pool your devices</strong>
            <span>Pick devices, plan layer split, start serving.</span>
          </div>
        </div>
      </div>

      <div className="two-column mesh-columns">
        <div className="page-stack">
          <Panel
            title="1 · Share this computer"
            description="Turn this PC into a RACoN mesh worker. It runs a private llama.cpp RPC endpoint that only your fixed/approved devices can use."
            actions={
              <Badge tone={share?.enabled ? "ok" : "neutral"}>
                <StatusDot tone={share?.enabled ? "ok" : "neutral"} />
                {share?.enabled ? "Shared" : "Not shared"}
              </Badge>
            }
          >
            {loading && !status ? (
              <div className="mesh-loading">
                <Loader2 size={16} className="spin" aria-hidden="true" /> Loading mesh status...
              </div>
            ) : (
              <>
                <div className="mesh-share-card">
                  <div className="mesh-share-card__icon">
                    <Share2 size={20} aria-hidden="true" />
                  </div>
                  <div className="mesh-share-card__copy">
                    <strong>
                      {share?.enabled && status?.local.worker.mesh?.running
                        ? "Accepting model-parallel work on this PC"
                        : share?.enabled
                          ? "Sharing enabled, RPC starting/stopped"
                          : "Keep this PC ready for your own model clusters"}
                    </strong>
                    <p>
                      {share?.enabled
                        ? `Private endpoint: ${status?.local.worker.mesh?.endpoint || share.endpoint}`
                        : "Enable it once; the background worker starts the RPC listener automatically whenever you sign in."}
                    </p>
                    {share?.enabled && status?.local.worker.error ? (
                      <span className="text-danger">{status.local.worker.error}</span>
                    ) : null}
                  </div>
                  <Button
                    variant={share?.enabled ? "default" : "primary"}
                    icon={share?.enabled ? <Square size={14} /> : <Share2 size={14} />}
                    busy={shareBusy}
                    disabled={!signedIn || loading}
                    onClick={() => void toggleSharing(!share?.enabled)}
                  >
                    {share?.enabled ? "Stop sharing" : "Share this computer"}
                  </Button>
                </div>

                <div className="data-list mesh-share-details">
                  <DataRow label="This PC node">
                    <span className="mono">
                      {status?.local.worker.nodeId || "worker not registered yet"}
                    </span>
                  </DataRow>
                  <DataRow label="RPC endpoint">
                    <span className="mono">
                      {status?.local.worker.mesh?.endpoint || share?.endpoint || "not shared"}
                    </span>
                  </DataRow>
                  <DataRow label="RPC server">
                    {status?.local.runtime.rpcServer ? (
                      <span className="mono">{status.local.runtime.rpcServer}</span>
                    ) : (
                      <span className="text-danger">{status?.local.runtime.reason || "not found"}</span>
                    )}
                  </DataRow>
                  <DataRow label="Worker service">
                    <Badge tone={status?.local.service.running ? "ok" : status?.local.service.installed ? "warn" : "neutral"}>
                      {status?.local.service.running
                        ? "Running"
                        : status?.local.service.installed
                          ? "Stopped"
                          : "Not installed"}
                    </Badge>
                  </DataRow>
                  <DataRow label="Network address">
                    <span className="mono">{status?.detectedHost || "no private LAN/Tailscale address detected"}</span>
                  </DataRow>
                </div>

                <button
                  type="button"
                  className="mesh-advanced-toggle"
                  onClick={() => setShowAdvanced(previous => !previous)}
                  aria-expanded={showAdvanced}
                >
                  {showAdvanced ? "Hide network settings" : "Advanced network settings"}
                </button>
                {showAdvanced ? (
                  <div className="mesh-advanced-grid">
                    <div className="form-field">
                      <label htmlFor="mesh-share-host">Listen host / overlay</label>
                      <input
                        id="mesh-share-host"
                        value={localHost}
                        onChange={event => setLocalHost(event.target.value)}
                        placeholder="auto (Tailscale/LAN) or 100.64.0.2"
                        disabled={shareBusy}
                      />
                      <p className="field-help">
                        Use an IP on your private LAN or Tailscale/WireGuard interface. Public binds are rejected.
                      </p>
                    </div>
                    <div className="form-field">
                      <label htmlFor="mesh-share-port">RPC port</label>
                      <input
                        id="mesh-share-port"
                        type="number"
                        min={1024}
                        max={65535}
                        value={localPort}
                        onChange={event => setLocalPort(event.target.value)}
                        disabled={shareBusy}
                      />
                      <p className="field-help">Default 50052. Keep it on a trusted network only.</p>
                    </div>
                  </div>
                ) : null}

                {shareBusy && progressText ? (
                  <div className="mesh-progress-line" role="status">
                    <Loader2 size={14} className="spin" aria-hidden="true" />
                    <span>{progressText}</span>
                  </div>
                ) : null}
              </>
            )}
          </Panel>

          <Panel
            title="2 · Build a model-parallel cluster"
            description="Pick a model installed on this PC and the devices that should share the layers."
          >
            {!status?.models.length ? (
              <EmptyState
                title="No local GGUF model yet"
                description="Install a model from the catalog first. The head computer needs the model file; workers only provide RPC capacity."
                action={
                  <Button variant="primary" onClick={() => navigate("models")}>
                    Open Models
                  </Button>
                }
              />
            ) : (
              <>
                <div className="mesh-model-picker">
                  <div className="form-field">
                    <label htmlFor="mesh-model">Model on this head computer</label>
                    <select
                      id="mesh-model"
                      value={selectedModelId}
                      onChange={event => setSelectedModelId(event.target.value)}
                      disabled={Boolean(busy)}
                    >
                      {status?.models.map(model => (
                        <option value={model.id} key={model.id}>
                          {model.id} · {formatBytes(model.sizeBytes)} · {model.totalLayers || "?"} layers
                        </option>
                      ))}
                    </select>
                  </div>
                  {selectedModel ? (
                    <div className="mesh-model-meta">
                      <span>
                        <Layers size={13} aria-hidden="true" /> {selectedModel.totalLayers || "?"} layers
                      </span>
                      <span>{formatBytes(selectedModel.sizeBytes)}</span>
                      <span>ctx {selectedModel.contextLength || "?"}</span>
                      {selectedModel.architecture ? <span className="mono">{selectedModel.architecture}</span> : null}
                    </div>
                  ) : null}
                </div>

                <div className="mesh-device-head">
                  <div>
                    <strong>Devices to include</strong>
                    <p>Choose the head computer plus one or more shared workers for model parallelism.</p>
                  </div>
                  <Button size="sm" icon={<RefreshCw size={14} />} busy={loading} onClick={() => void loadStatus()}>
                    Refresh nodes
                  </Button>
                </div>

                {!onlineNodes.length ? (
                  <div className="mesh-empty-note">
                    <AlertTriangle size={15} aria-hidden="true" />
                    <span>
                      No online owned nodes yet. Turn on <b>Share this computer</b>, then refresh.
                    </span>
                  </div>
                ) : (
                  <div className="mesh-device-list">
                    {status?.nodes.map(node => {
                      const eligible = node.isCurrent || Boolean(node.capabilities.rpc_endpoint);
                      const selected = selectedNodeIds.has(node.id);
                      const isHead = headNodeId === node.id && selected;
                      return (
                        <div
                          className={`mesh-device${selected ? " is-selected" : ""}${!eligible ? " is-disabled" : ""}`}
                          key={node.id}
                        >
                          <label className="mesh-device__check">
                            <input
                              type="checkbox"
                              checked={selected}
                              disabled={!eligible || Boolean(busy)}
                              onChange={() => toggleNode(node)}
                              aria-label={`Include ${node.name}`}
                            />
                          </label>
                          <div className="mesh-device__main">
                            <div className="mesh-device__title">
                              <strong>{node.name}</strong>
                              {node.isCurrent ? <Badge tone="accent">This PC</Badge> : null}
                              {isHead ? <Badge tone="ok">Head</Badge> : null}
                              <Badge tone={node.online ? "ok" : "neutral"}>
                                <StatusDot tone={node.online ? "ok" : "neutral"} />
                                {node.online ? "Online" : "Offline"}
                              </Badge>
                            </div>
                            <div className="mesh-device__meta mono">
                              <span>{node.id.slice(0, 16)}</span>
                              <span>
                                {node.capabilities.gpu_name
                                  ? `${node.capabilities.gpu_name}${node.capabilities.gpu_vram_mb ? ` · ${formatMb(node.capabilities.gpu_vram_mb)} VRAM` : ""}`
                                  : `${node.capabilities.cpu_cores || "?"} CPU cores`}
                              </span>
                              <span>{formatMb(node.capabilities.ram_available_mb)} free RAM</span>
                              <span>
                                {node.isCurrent
                                  ? "local head"
                                  : node.capabilities.rpc_endpoint
                                    ? `RPC ${node.capabilities.rpc_endpoint}`
                                    : "RPC not shared yet"}
                              </span>
                            </div>
                          </div>
                          {selected ? (
                            <div className="mesh-device__actions">
                              {isHead ? (
                                <span className="mesh-device__role">Head</span>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className="mesh-link-btn"
                                    onClick={() => setHeadNodeId(node.id)}
                                    disabled={Boolean(busy)}
                                  >
                                    Make head
                                  </button>
                                  <button
                                    type="button"
                                    className="mesh-link-btn mesh-link-btn--danger"
                                    onClick={() => removeSelectedNode(node.id)}
                                    disabled={Boolean(busy)}
                                    title="Remove from selection"
                                  >
                                    <Trash2 size={13} aria-hidden="true" />
                                  </button>
                                </>
                              )}
                            </div>
                          ) : !eligible ? (
                            <span className="mesh-device__hint">Share this PC first</span>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="mesh-plan-controls">
                  <div className="form-field">
                    <label htmlFor="mesh-split-policy">Layer split mode</label>
                    <select
                      id="mesh-split-policy"
                      value={splitPolicy}
                      onChange={event => setSplitPolicy(event.target.value as "auto" | "always")}
                      disabled={Boolean(busy)}
                    >
                      <option value="always">Split across all selected devices (model parallelism)</option>
                      <option value="auto">Only split if the head PC needs more memory</option>
                    </select>
                    <p className="field-help">
                      {workerNodes.length
                        ? `${workerNodes.length} worker PC${workerNodes.length === 1 ? "" : "s"} will receive RPC layers over your private network.`
                        : "Single-node mode: this PC holds the whole model. Add a shared PC to split layers."}
                    </p>
                  </div>
                  <Button
                    variant="primary"
                    icon={<Waypoints size={15} />}
                    busy={busy === "create"}
                    disabled={!signedIn || !selectedModel || !headNode || Boolean(busy)}
                    onClick={() => void handleCreateAndPlan()}
                  >
                    Create cluster &amp; plan layers
                  </Button>
                </div>

                {busy === "create" && progressText ? (
                  <div className="mesh-progress-line" role="status">
                    <Loader2 size={14} className="spin" aria-hidden="true" />
                    <span>{progressText}</span>
                  </div>
                ) : null}
              </>
            )}
          </Panel>
        </div>

        <div className="page-stack">
          <Panel
            title="3 · Review & start"
            description="The planner chooses exact layer ranges for every device."
            actions={
              activeSession ? (
                <Badge
                  tone={
                    activeSession.state === "running"
                      ? "ok"
                      : activeSession.state === "failed"
                        ? "danger"
                        : "accent"
                  }
                >
                  {activeSession.state}
                </Badge>
              ) : null
            }
          >
            {activeSession ? (
              <div className="mesh-session-review">
                <div className="mesh-session-title">
                  <div>
                    <strong>{activeSession.model_id}</strong>
                    <span className="mono">{activeSession.id}</span>
                  </div>
                  <Badge tone={workerNodes.length ? "accent" : "muted"}>
                    {activeSession.plan.worker_layers > 0 ? "Model parallelism" : "Single node"}
                  </Badge>
                </div>
                <MeshPlanBars session={activeSession} status={status} />
                <div className="mesh-session-actions">
                  {canStartActive && !activeHead ? (
                    <Button
                      variant="primary"
                      icon={<Play size={14} />}
                      busy={busy === `start:${activeSession.id}`}
                      disabled={Boolean(busy)}
                      onClick={() => void handleStart(activeSession)}
                    >
                      Start model-parallel serving
                    </Button>
                  ) : activeHead ? (
                    <Button
                      variant="primary"
                      icon={<ChevronRight size={14} />}
                      onClick={() => onOpenMeshChat?.(activeHead.alias || "racon-mesh")}
                    >
                      Chat with this mesh
                    </Button>
                  ) : (
                    <div className="mesh-empty-note">
                      <AlertTriangle size={14} aria-hidden="true" />
                      <span>
                        Open RACoN Desktop on the head computer (
                        {nodeNameFor(
                          activeSession.topology?.head_node_id || "head",
                          status,
                          activeSession.topology?.head_node_id
                        )}
                        ) to start this session there.
                      </span>
                    </div>
                  )}
                  {activeSession.state === "running" || activeHead ? (
                    <Button
                      icon={<Square size={14} />}
                      busy={busy === "stop"}
                      disabled={Boolean(busy)}
                      onClick={() => void handleStop(activeSession.id)}
                    >
                      Stop
                    </Button>
                  ) : null}
                </div>
                {busy.startsWith("start:") && progressText ? (
                  <div className="mesh-progress-line" role="status">
                    <Loader2 size={14} className="spin" aria-hidden="true" />
                    <span>{progressText}</span>
                  </div>
                ) : null}
                {activeSession.error_message ? (
                  <div className="inline-result inline-result--error" role="alert">
                    {activeSession.error_message}
                  </div>
                ) : null}
              </div>
            ) : (
              <EmptyState
                title="No mesh plan selected"
                description="Pick a model and devices on the left, then create a plan. You will see each device's layer range here before starting."
                action={
                  <Button
                    variant="primary"
                    icon={<Plus size={14} />}
                    disabled={!signedIn || !selectedModel || !headNode || Boolean(busy)}
                    onClick={() => void handleCreateAndPlan()}
                  >
                    Create my mesh plan
                  </Button>
                }
              />
            )}
          </Panel>

          <Panel
            title="Your mesh clusters"
            description="Clusters are owner-only. Only devices linked to your Google account can join."
            actions={
              <Button size="sm" variant="ghost" icon={<RefreshCw size={14} />} busy={loading} onClick={() => void loadStatus()}>
                Refresh
              </Button>
            }
          >
            {status?.clusters.length ? (
              <div className="mesh-cluster-list">
                {status.clusters.map(cluster => {
                  const session = latestSession(cluster);
                  const members = cluster.members || [];
                  return (
                    <article className="mesh-cluster-card" key={cluster.id}>
                      <div className="mesh-cluster-card__head">
                        <div>
                          <strong>{cluster.name}</strong>
                          <span className="mono">
                            {cluster.model?.id} · {cluster.model?.total_layers || "?"} layers
                          </span>
                        </div>
                        <Badge tone={cluster.state === "planned" ? "accent" : "muted"}>{cluster.state}</Badge>
                      </div>
                      <div className="mesh-cluster-card__members">
                        {members.length ? (
                          members.map(member => (
                            <span className="chip" key={`${cluster.id}-${member.node_id}`}>
                              {roleLabel(member.role)} ·{" "}
                              {status.nodes.find(node => node.id === member.node_id)?.name || member.node_id.slice(0, 12)}
                            </span>
                          ))
                        ) : (
                          <span className="muted">No members</span>
                        )}
                      </div>
                      {session ? (
                        <div className="mesh-cluster-card__session">
                          <MeshPlanBars session={session} status={status} compact />
                          <div className="mesh-cluster-card__session-meta">
                            <Badge tone={session.state === "running" ? "ok" : "neutral"}>{session.state}</Badge>
                            <span className="mono">{session.id}</span>
                          </div>
                        </div>
                      ) : null}
                      <div className="mesh-cluster-card__actions">
                        <Button
                          size="sm"
                          icon={<Layers size={14} />}
                          busy={busy === `plan:${cluster.id}`}
                          disabled={Boolean(busy) || !members.length}
                          onClick={() => void handlePlanExisting(cluster)}
                        >
                          Plan session
                        </Button>
                        {session && ["planned", "stopped"].includes(session.state) ? (
                          <Button
                            size="sm"
                            variant="primary"
                            icon={<Play size={14} />}
                            busy={busy === `start:${session.id}`}
                            disabled={Boolean(busy)}
                            onClick={() => void handleStart(session)}
                          >
                            Start
                          </Button>
                        ) : null}
                        {activeHead && activeHead.clusterId === cluster.id ? (
                          <Button
                            size="sm"
                            icon={<Square size={14} />}
                            busy={busy === "stop"}
                            disabled={Boolean(busy)}
                            onClick={() => void handleStop(activeHead.sessionId)}
                          >
                            Stop
                          </Button>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <p className="muted">
                No clusters yet. Your first planned cluster will appear here and stay reusable.
              </p>
            )}
          </Panel>

          <Panel title="How it works" className="mesh-help-panel">
            <ol className="mesh-help-list">
              <li>
                <b>Share this computer</b> starts a private <code>rpc-server</code> on your LAN or
                Tailscale address. Nothing is exposed publicly.
              </li>
              <li>
                <b>Model parallelism</b> runs a loopback <code>llama-server</code> on the head PC and
                sends layer windows to your shared devices with <code>--rpc -sm layer -ts</code>.
              </li>
              <li>
                <b>Chat</b> with the mesh appears as the model alias <code>racon-mesh</code> in Chat.
                Only the head PC needs the GGUF file; workers contribute memory and compute.
              </li>
            </ol>
            <div className="mesh-help-footer">
              <span>
                <Cpu size={13} aria-hidden="true" /> Works with Windows, Linux, and macOS desktop builds.
              </span>
              <Button size="sm" variant="ghost" onClick={() => navigate("worker")}>
                Worker settings
              </Button>
            </div>
          </Panel>
        </div>
      </div>

      {message ? (
        <div
          className={`inline-result ${message.tone === "ok" ? "inline-result--ok" : "inline-result--error"}`}
          role="status"
        >
          {message.tone === "ok" ? <CheckCircle2 size={14} aria-hidden="true" /> : <AlertTriangle size={14} aria-hidden="true" />}
          {message.text}
        </div>
      ) : null}
    </div>
  );
}
