import { useState } from "react";
import { ArrowRight, RefreshCw, RotateCcw, Settings2 } from "lucide-react";
import type { BootstrapData, Notify, Page } from "../types";
import { serviceAction } from "../api";
import { formatMb, formatTimestamp } from "../api";
import { Badge, Button, CopyButton, DataRow, Panel, StatusDot } from "../ui";

interface OverviewProps {
  data: BootstrapData;
  refresh: (silent?: boolean) => Promise<void>;
  notify: Notify;
  navigate: (page: Page) => void;
}

function hostOf(base: string): string {
  try {
    return new URL(base).host;
  } catch {
    return base || "not configured";
  }
}

export function Overview({ data, refresh, notify, navigate }: OverviewProps) {
  const [busy, setBusy] = useState("");
  const worker = data.worker.status;
  const service = data.service;
  const serving = data.worker.serving;
  const localCount = data.worker.models.length + data.worker.voiceModels.length;
  const logTail = data.logs.slice(-10);

  async function restartWorker() {
    if (busy) return;
    setBusy("restart");
    try {
      const result = await serviceAction("restart");
      notify(result.result.message || "Worker service restarted", result.result.ok ? "success" : "error");
      await refresh(true);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="page-stack">
      {!data.connection.connected ? (
        <div className="banner banner--warn" role="status">
          <div>
            <strong>Not connected to RACoN.</strong>{" "}
            {data.connection.error || "Configure an endpoint and API key to chat and browse the live catalog."}
          </div>
          <Button
            variant="primary"
            size="sm"
            icon={<Settings2 size={14} />}
            onClick={() => navigate("settings")}
          >
            Connection settings
          </Button>
        </div>
      ) : null}

      <div className="stat-strip" aria-label="RACoN status summary">
        <button type="button" className="stat" onClick={() => navigate("settings")}>
          <span className="stat__label">Connection</span>
          <span className="stat__value">
            <StatusDot tone={data.connection.connected ? "ok" : "danger"} />
            {data.connection.connected ? "Online" : "Offline"}
          </span>
          <span className="stat__meta mono">{hostOf(data.connection.base)}</span>
        </button>
        <button type="button" className="stat" onClick={() => navigate("worker")}>
          <span className="stat__label">Worker</span>
          <span className="stat__value">
            <StatusDot tone={worker.running ? "ok" : "warn"} />
            {worker.running ? worker.trust_state || "online" : "not running"}
          </span>
          <span className="stat__meta mono">{worker.node_id ? worker.node_id.slice(0, 18) : "no node identity"}</span>
        </button>
        <button type="button" className="stat" onClick={() => navigate("worker")}>
          <span className="stat__label">Startup service</span>
          <span className="stat__value">
            <StatusDot tone={service.running ? "ok" : service.installed ? "warn" : "neutral"} />
            {service.running ? "Running" : service.installed ? "Stopped" : "Not installed"}
          </span>
          <span className="stat__meta">
            {service.installed ? "Sign-in auto-start enabled" : "Auto-start off"}
          </span>
        </button>
        <button type="button" className="stat" onClick={() => navigate("models")}>
          <span className="stat__label">Models advertised</span>
          <span className="stat__value">
            <StatusDot tone={serving.length ? "ok" : "neutral"} />
            {serving.length ? `${serving.length} selected` : "Auto"}
          </span>
          <span className="stat__meta">{localCount} local · {data.voice.models.length} voice</span>
        </button>
      </div>

      <div className="overview-grid">
        <div className="page-stack">
          <Panel
            title="Worker runtime"
            description="The RACoN worker running on this computer."
            actions={
              <>
                <Button
                  size="sm"
                  icon={<RotateCcw size={14} />}
                  busy={busy === "restart"}
                  onClick={restartWorker}
                  disabled={!service.installed}
                >
                  Restart
                </Button>
                <Button size="sm" variant="ghost" icon={<ArrowRight size={14} />} onClick={() => navigate("worker")}>
                  Manage
                </Button>
              </>
            }
          >
            {worker.present ? (
              <div className="data-list">
                <DataRow label="Node identity">
                  <div className="inline-copy">
                    <code>{worker.node_id || "unknown"}</code>
                    {worker.node_id ? <CopyButton text={worker.node_id} label="Copy" /> : null}
                  </div>
                </DataRow>
                <DataRow label="Trust">
                  <Badge tone={worker.trust_state === "approved" ? "ok" : "warn"}>
                    {worker.trust_state || "unknown"}
                  </Badge>
                </DataRow>
                <DataRow label="Coordinator" value={worker.coordinator_url || "not reported"} mono />
                <DataRow label="Engine" value={worker.engine || "not reported"} mono />
                <DataRow label="Last heartbeat" value={formatTimestamp(worker.last_heartbeat)} />
                <DataRow label="Tasks">
                  <span className="mono">
                    {worker.completed_tasks ?? 0} completed · {worker.failed_tasks ?? 0} failed
                  </span>
                </DataRow>
                <DataRow label="Current task" value={worker.current_task || "idle"} mono />
                {worker.last_error ? (
                  <DataRow label="Last error">
                    <span className="text-danger">{worker.last_error}</span>
                  </DataRow>
                ) : null}
              </div>
            ) : (
              <div className="inline-empty">
                <span>No worker status file yet. Install or start the worker service to begin serving.</span>
                <Button size="sm" variant="primary" onClick={() => navigate("worker")}>
                  Open worker controls
                </Button>
              </div>
            )}
          </Panel>

          <Panel
            title="Serving models"
            description="Models this worker advertises to the network."
            actions={
              <Button size="sm" variant="ghost" icon={<ArrowRight size={14} />} onClick={() => navigate("models")}>
                Model catalog
              </Button>
            }
          >
            {serving.length ? (
              <div className="chip-list">
                {serving.map(model => (
                  <span className="chip mono" key={model}>
                    {model}
                  </span>
                ))}
              </div>
            ) : (
              <div className="inline-empty">
                <span>
                  Automatic mode: every local model is advertised
                  {localCount ? ` (${localCount} available).` : "."}
                </span>
              </div>
            )}
          </Panel>

          <Panel
            title="Recent activity"
            description="Tail of the worker service log."
            actions={
              <Button size="sm" variant="ghost" onClick={() => navigate("activity")}>
                Open activity
              </Button>
            }
          >
            {logTail.length ? (
              <pre className="log-tail">{logTail.join("\n")}</pre>
            ) : (
              <p className="muted">No worker service log entries yet.</p>
            )}
          </Panel>
        </div>

        <div className="page-stack">
          <Panel title="This machine">
            <div className="data-list">
              <DataRow label="Operating system" value={data.hardware.os} />
              <DataRow label="Architecture" value={data.hardware.arch} mono />
              <DataRow label="CPU" value={data.hardware.cpu} />
              <DataRow label="Logical cores" value={String(data.hardware.cores)} mono />
              <DataRow
                label="Memory"
                value={`${formatMb(data.hardware.ramTotalMb - data.hardware.ramFreeMb)} used · ${formatMb(data.hardware.ramFreeMb)} free`}
                mono
              />
              <DataRow label="Bundled Node" value={data.hardware.node} mono />
            </div>
          </Panel>

          <Panel title="Connection">
            <div className="data-list">
              <DataRow label="Endpoint" value={data.connection.base || "not configured"} mono />
              <DataRow label="Mode">
                <Badge tone={data.connection.local ? "muted" : "accent"}>
                  {data.connection.local ? "Local" : "Network"}
                </Badge>
              </DataRow>
              <DataRow label="Credentials">
                <div className="credential-list">
                  {data.credentials.map(file => (
                    <span key={file.name} className="inline-credential">
                      <StatusDot tone={file.present && file.tokenPresent !== false ? "ok" : "neutral"} />
                      <span className="mono">{file.name}</span>
                    </span>
                  ))}
                </div>
              </DataRow>
            </div>
            <div className="panel__footer">
              <Button size="sm" icon={<Settings2 size={14} />} onClick={() => navigate("settings")}>
                Connection settings
              </Button>
              <Button size="sm" variant="ghost" icon={<RefreshCw size={14} />} onClick={() => refresh()}>
                Refresh now
              </Button>
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
