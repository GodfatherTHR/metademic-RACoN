import { useState } from "react";
import { AlertTriangle, ArrowRight, Play, Power, RotateCcw, Square, Trash2, Waypoints } from "lucide-react";
import type { BootstrapData, Notify, Page } from "../types";
import { serviceAction } from "../api";
import { formatTimestamp } from "../api";
import { Badge, Button, DataRow, EmptyState, Panel, StatusDot } from "../ui";

interface WorkerProps {
  data: BootstrapData;
  refresh: (silent?: boolean) => Promise<void>;
  notify: Notify;
  navigate: (page: Page) => void;
}

export function Worker({ data, refresh, notify, navigate }: WorkerProps) {
  const [busy, setBusy] = useState("");
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const worker = data.worker.status;
  const service = data.service;
  const servicePathKeys =
    service.platform === "win32"
      ? ["dataDir", "script", "node", "log", "vbs", "startup"]
      : service.platform === "darwin"
        ? ["dataDir", "script", "node", "log", "launchd"]
        : ["dataDir", "script", "node", "log", "systemd", "termuxLauncher", "termuxPid"];

  async function runAction(action: string) {
    if (busy) return;
    if (action === "uninstall" && !confirmUninstall) {
      setConfirmUninstall(true);
      setResult(null);
      return;
    }
    setBusy(action);
    setResult(null);
    try {
      const response = await serviceAction(action);
      const message =
        response.result.message ||
        (action === "status" ? "Service status refreshed." : `Service action '${action}' finished.`);
      setResult({ ok: response.result.ok, message });
      notify(message, response.result.ok ? "success" : "error");
      if (action === "uninstall") setConfirmUninstall(false);
      await refresh(true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setResult({ ok: false, message });
      notify(message, "error");
    } finally {
      setBusy("");
    }
  }

  function resetConfirm() {
    setConfirmUninstall(false);
  }

  return (
    <div className="two-column">
      <div className="page-stack">
        <Panel
          title="Worker status"
          description="Identity and live heartbeat reported by the local worker."
          actions={<StatusDot tone={worker.running ? "ok" : worker.present ? "warn" : "neutral"} />}
        >
          {worker.running || worker.present ? (
            <div className="data-list">
              <DataRow label="State">
                <Badge tone={worker.running ? "ok" : "warn"}>{worker.running ? "Running" : "Stopped"}</Badge>
              </DataRow>
              <DataRow label="Node ID" value={worker.node_id || "unknown"} mono />
              <DataRow label="Trust state">
                <Badge tone={worker.trust_state === "approved" ? "ok" : "warn"}>
                  {worker.trust_state || "unknown"}
                </Badge>
              </DataRow>
              <DataRow label="Coordinator" value={worker.coordinator_url || "not reported"} mono />
              <DataRow label="Engine" value={worker.engine || "not reported"} mono />
              <DataRow label="Advertised models">
                {worker.models && worker.models.length ? (
                  <div className="chip-list">
                    {worker.models.map(model => (
                      <span className="chip mono" key={model}>{model}</span>
                    ))}
                  </div>
                ) : (
                  <span className="muted">none</span>
                )}
              </DataRow>
              <DataRow
                label="Tasks"
                value={`${worker.completed_tasks ?? 0} completed · ${worker.failed_tasks ?? 0} failed`}
                mono
              />
              <DataRow label="Last heartbeat" value={formatTimestamp(worker.last_heartbeat)} />
              <DataRow label="Current task" value={worker.current_task || "idle"} mono />
              {worker.last_error ? (
                <DataRow label="Last error">
                  <span className="text-danger">{worker.last_error}</span>
                </DataRow>
              ) : null}
              <DataRow label="PID" value={worker.pid ? String(worker.pid) : "-"} mono />
            </div>
          ) : (
            <EmptyState
              title="No worker status yet"
              description="Install the startup service or start the worker to enroll this computer on the RACoN network."
              action={
                <Button variant="primary" icon={<Power size={14} />} busy={busy === "install"} onClick={() => runAction("install")}>
                  Install service
                </Button>
              }
            />
          )}
        </Panel>

        <Panel title="Worker configuration" description="Local paths and serving selection.">
          <div className="data-list">
            <DataRow label="Data directory" value={data.paths.dataDir} mono />
            <DataRow label="Model directory" value={data.paths.modelDir} mono />
            <DataRow label="Config file" value={data.paths.workerConfig} mono />
            <DataRow label="Serving selection">
              {data.worker.serving.length ? (
                <div className="chip-list">
                  {data.worker.serving.map(model => (
                    <span className="chip mono" key={model}>{model}</span>
                  ))}
                </div>
              ) : (
                <span className="muted">Auto (all local models)</span>
              )}
            </DataRow>
            <DataRow label="Local GGUF models" value={String(data.worker.models.length)} mono />
            <DataRow label="Local voice models" value={String(data.worker.voiceModels.length)} mono />
            <DataRow label="Ollama models" value={String(data.worker.ollamaModels.length)} mono />
          </div>
          <div className="panel__footer">
            <Button size="sm" variant="primary" icon={<Waypoints size={14} />} onClick={() => navigate("mesh")}>
              Share this PC / Mesh
            </Button>
            <Button size="sm" variant="ghost" icon={<ArrowRight size={14} />} onClick={() => navigate("models")}>
              Change serving selection
            </Button>
            <Button size="sm" variant="ghost" icon={<ArrowRight size={14} />} onClick={() => navigate("voice")}>
              Voice setup
            </Button>
          </div>
        </Panel>
      </div>

      <div className="page-stack">
        <Panel
          title="Startup service"
          description="Runs the worker automatically at sign-in."
          actions={
            <Badge tone={service.running ? "ok" : service.installed ? "warn" : "neutral"}>
              {service.running ? "Running" : service.installed ? "Stopped" : "Not installed"}
            </Badge>
          }
        >
          <div className="data-list">
            <DataRow label="Installed">
              <Badge tone={service.installed ? "ok" : "neutral"}>{service.installed ? "Yes" : "No"}</Badge>
            </DataRow>
            <DataRow label="Running">
              <Badge tone={service.running ? "ok" : "neutral"}>{service.running ? "Yes" : "No"}</Badge>
            </DataRow>
            <DataRow label="Detail" value={service.detail || service.error || "-"} />
            <DataRow label="Platform" value={service.platform || "-"} mono />
            <DataRow label="Script" value={service.script || data.paths.service.script || "-"} mono />
            <DataRow label="Log" value={service.log || data.paths.workerLog} mono />
          </div>
          <div className="button-row">
            <Button
              variant="primary"
              icon={<Power size={14} />}
              busy={busy === "install"}
              disabled={Boolean(busy)}
              onClick={() => runAction("install")}
            >
              Install
            </Button>
            <Button
              icon={<Play size={14} />}
              busy={busy === "start"}
              disabled={Boolean(busy) || !service.installed}
              onClick={() => runAction("start")}
            >
              Start
            </Button>
            <Button
              icon={<Square size={14} />}
              busy={busy === "stop"}
              disabled={Boolean(busy) || !service.installed}
              onClick={() => runAction("stop")}
            >
              Stop
            </Button>
            <Button
              icon={<RotateCcw size={14} />}
              busy={busy === "restart"}
              disabled={Boolean(busy) || !service.installed}
              onClick={() => runAction("restart")}
            >
              Restart
            </Button>
            <Button
              variant="danger"
              icon={<Trash2 size={14} />}
              busy={busy === "uninstall"}
              disabled={Boolean(busy) || !service.installed}
              onClick={() => runAction("uninstall")}
            >
              Uninstall
            </Button>
          </div>

          {confirmUninstall ? (
            <div className="confirm-bar" role="alert">
              <div className="confirm-bar__text">
                <AlertTriangle size={16} aria-hidden="true" />
                <span>Uninstall the startup service? The worker will stop and will not restart at sign-in.</span>
              </div>
              <div className="button-row">
                <Button variant="danger" size="sm" busy={busy === "uninstall"} onClick={() => runAction("uninstall")}>
                  Confirm uninstall
                </Button>
                <Button size="sm" variant="ghost" onClick={resetConfirm}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : null}

          {result ? (
            <div className={`inline-result ${result.ok ? "inline-result--ok" : "inline-result--error"}`} role="status">
              {result.message}
            </div>
          ) : null}
        </Panel>

        <Panel title="Service paths" description="Where the startup launcher and logs live.">
          <div className="path-list">
            {Object.entries(data.paths.service || {})
              .filter(([key, value]) => Boolean(value) && servicePathKeys.includes(key))
              .map(([key, value]) => (
                <div className="path-row" key={key}>
                  <span className="path-row__key">{key}</span>
                  <code>{String(value)}</code>
                </div>
              ))}
          </div>
        </Panel>
      </div>
    </div>
  );
}
