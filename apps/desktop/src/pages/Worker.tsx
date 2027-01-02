import { useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  PauseCircle,
  Play,
  Power,
  PowerOff,
  RotateCcw,
  ShieldCheck,
  Square,
  Trash2,
  Waypoints,
} from "lucide-react";
import type { BootstrapData, Notify, Page } from "../types";
import { formatTimestamp, serviceAction } from "../api";
import { Badge, Button, CopyButton, DataRow, EmptyState, HeartbeatWave, Panel, StatusDot } from "../ui";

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
  const platformLabel =
    service.platform === "win32"
      ? "Windows"
      : service.platform === "darwin"
        ? "macOS"
        : service.platform === "linux"
          ? "Linux"
          : service.platform || "This PC";
  const serviceState: "running" | "stopped" | "missing" = service.running
    ? "running"
    : service.installed
      ? "stopped"
      : "missing";
  const serviceMeta =
    serviceState === "running"
      ? {
          title: "Service is running",
          subtitle: `Your worker is active right now and starts automatically when you sign in to ${platformLabel}.`,
          pill: "Running",
          tone: "ok" as const,
          Icon: CheckCircle2,
        }
      : serviceState === "stopped"
        ? {
            title: "Service is stopped",
            subtitle: `Auto-start is set up for ${platformLabel} sign-in, but the worker is paused right now.`,
            pill: "Stopped",
            tone: "warn" as const,
            Icon: PauseCircle,
          }
        : {
            title: "Auto-start is turned off",
            subtitle: `Install the startup service so this ${platformLabel} PC runs your worker automatically at sign-in.`,
            pill: "Not installed",
            tone: "neutral" as const,
            Icon: PowerOff,
          };
  const ServiceIcon = serviceMeta.Icon;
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
          title="Startup service"
          description={`Runs the worker automatically at ${platformLabel} sign-in.`}
          actions={
            <span className={`svc-pill svc-pill--${serviceMeta.tone}`}>
              <HeartbeatWave active={Boolean(service.running)} tone={serviceMeta.tone} />
              <span>{serviceMeta.pill}</span>
            </span>
          }
        >
          <div className={`svc-hero svc-hero--${serviceMeta.tone}`} role="status" aria-live="polite">
            <div className="svc-hero__top">
              <div className="svc-hero__identity">
                <div className={`svc-hero__icon svc-hero__icon--${serviceMeta.tone}`} aria-hidden="true">
                  <ServiceIcon size={22} />
                </div>
                <div className="svc-hero__content">
                  <div className="svc-hero__title">{serviceMeta.title}</div>
                  <p className="svc-hero__subtitle">{serviceMeta.subtitle}</p>
                </div>
              </div>

              <div className="svc-hero__controls">
                {serviceState === "missing" ? (
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<Power size={14} />}
                    busy={busy === "install"}
                    disabled={Boolean(busy)}
                    onClick={() => runAction("install")}
                  >
                    Install &amp; enable
                  </Button>
                ) : serviceState === "stopped" ? (
                  <>
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<Play size={14} />}
                      busy={busy === "start"}
                      disabled={Boolean(busy)}
                      onClick={() => runAction("start")}
                    >
                      Start
                    </Button>
                    <Button
                      size="sm"
                      icon={<RotateCcw size={14} />}
                      busy={busy === "restart"}
                      disabled={Boolean(busy)}
                      onClick={() => runAction("restart")}
                    >
                      Restart
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      icon={<Trash2 size={14} />}
                      busy={busy === "uninstall"}
                      disabled={Boolean(busy)}
                      onClick={() => runAction("uninstall")}
                    >
                      Uninstall
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="sm"
                      icon={<Square size={13} />}
                      busy={busy === "stop"}
                      disabled={Boolean(busy)}
                      onClick={() => runAction("stop")}
                    >
                      Stop
                    </Button>
                    <Button
                      size="sm"
                      icon={<RotateCcw size={13} />}
                      busy={busy === "restart"}
                      disabled={Boolean(busy)}
                      onClick={() => runAction("restart")}
                    >
                      Restart
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      icon={<Trash2 size={13} />}
                      busy={busy === "uninstall"}
                      disabled={Boolean(busy)}
                      onClick={() => runAction("uninstall")}
                    >
                      Uninstall
                    </Button>
                  </>
                )}
              </div>
            </div>

            <div className="svc-tiles">
              <div className={`svc-tile svc-tile--${service.installed ? "ok" : "neutral"}`}>
                <span className="svc-tile__label">
                  <ShieldCheck size={13} aria-hidden="true" />
                  Sign-in auto-start
                </span>
                <strong className="svc-tile__value">
                  {service.installed ? "Enabled" : "Disabled"}
                </strong>
              </div>
              <div className={`svc-tile svc-tile--${service.running ? "ok" : service.installed ? "warn" : "neutral"}`}>
                <span className="svc-tile__label">
                  <HeartbeatWave active={Boolean(service.running)} tone={service.running ? "ok" : service.installed ? "warn" : "neutral"} />
                  Background process
                </span>
                <strong className="svc-tile__value">
                  {service.running ? "Active now" : service.installed ? "Paused" : "Inactive"}
                </strong>
              </div>
            </div>
          </div>

          {service.error ? (
            <div className="inline-result inline-result--error" role="alert" style={{ marginBottom: 12 }}>
              {service.error}
            </div>
          ) : null}

          {confirmUninstall ? (
            <div className="confirm-bar" role="alert" style={{ marginBottom: 12 }}>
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
            <div className={`inline-result ${result.ok ? "inline-result--ok" : "inline-result--error"}`} role="status" style={{ marginBottom: 12 }}>
              {result.message}
            </div>
          ) : null}

          <div className="svc-meta-box">
            <div className="data-list">
              <DataRow label="Detail" value={service.detail || service.error || "-"} />
              <DataRow
                label="Platform"
                value={service.platform ? `${platformLabel} (${service.platform})` : "-"}
                mono
              />
              <DataRow label="Script">
                {service.script || data.paths.service.script ? (
                  <div className="inline-copy">
                    <code>{service.script || data.paths.service.script}</code>
                    <CopyButton
                      text={String(service.script || data.paths.service.script)}
                      label=""
                      className="copy-btn--icon"
                    />
                  </div>
                ) : (
                  <span className="muted">-</span>
                )}
              </DataRow>
              <DataRow label="Log">
                {service.log || data.paths.workerLog ? (
                  <div className="inline-copy">
                    <code>{service.log || data.paths.workerLog}</code>
                    <CopyButton
                      text={String(service.log || data.paths.workerLog)}
                      label=""
                      className="copy-btn--icon"
                    />
                  </div>
                ) : (
                  <span className="muted">-</span>
                )}
              </DataRow>
            </div>
          </div>
        </Panel>

        <Panel title="Service paths" description="Where the startup launcher and logs live.">
          <div className="path-list">
            {Object.entries(data.paths.service || {})
              .filter(([key, value]) => Boolean(value) && servicePathKeys.includes(key))
              .map(([key, value]) => (
                <div className="path-row" key={key}>
                  <span className="path-row__key">{key}</span>
                  <code>{String(value)}</code>
                  <CopyButton text={String(value)} label="" className="copy-btn--icon" />
                </div>
              ))}
          </div>
        </Panel>
      </div>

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
    </div>
  );
}
