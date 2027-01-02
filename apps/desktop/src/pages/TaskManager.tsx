import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Cpu,
  Gpu,
  HardDrive,
  Layers,
  MemoryStick,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Square,
  Trash2,
  Waypoints,
} from "lucide-react";
import type { BootstrapData, Notify, Page, ServiceStatus, TaskManagerSnapshot, WorkerStatus } from "../types";
import {
  endTaskProcess,
  formatBytes,
  formatMb,
  formatTimestamp,
  loadTaskManager,
  serviceAction,
  setMeshSharing,
  stopMeshSession,
} from "../api";
import { Badge, Button, DataRow, HeartbeatWave, Panel, StatusDot } from "../ui";

type TmTab = "processes" | "performance" | "services" | "storage";
type PerfResource = "cpu" | "memory" | "gpu" | "storage" | "network";
type ProcessScope = "all" | "racon" | "system";
type SortField = "memory" | "cpu" | "pid" | "name";

interface TaskManagerProps {
  data: BootstrapData;
  refresh: (silent?: boolean) => Promise<void>;
  notify: Notify;
  navigate: (page: Page) => void;
  onSyncStatus?: (service: ServiceStatus, worker: WorkerStatus) => void;
}

function formatDuration(seconds: number | null | undefined): string {
  const s = Number(seconds || 0);
  if (!Number.isFinite(s) || s <= 0) return "-";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = Math.floor(s % 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

function AreaChart({
  values,
  color,
  fill,
  height = 140,
}: {
  values: number[];
  color: string;
  fill: string;
  height?: number;
}) {
  const pts = values.length ? values : [0];
  const width = 420;
  const maxIndex = Math.max(1, pts.length - 1);
  const coords = pts.map((v, i) => {
    const x = (i / maxIndex) * width;
    const clamped = Math.max(0, Math.min(100, v));
    const y = height - (clamped / 100) * (height - 10) - 5;
    return [x, y] as const;
  });
  const line = coords.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  const area = `${line} L${width} ${height} L0 ${height} Z`;

  return (
    <svg className="tm-chart" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
      <line x1="0" y1={height * 0.25} x2={width} y2={height * 0.25} className="tm-chart__grid" />
      <line x1="0" y1={height * 0.5} x2={width} y2={height * 0.5} className="tm-chart__grid" />
      <line x1="0" y1={height * 0.75} x2={width} y2={height * 0.75} className="tm-chart__grid" />
      <path d={area} fill={fill} />
      <path d={line} fill="none" stroke={color} strokeWidth="2.2" strokeLinejoin="round" />
    </svg>
  );
}

export function TaskManager({ data, refresh, notify, navigate, onSyncStatus }: TaskManagerProps) {
  const [tab, setTab] = useState<TmTab>("processes");
  const [perfResource, setPerfResource] = useState<PerfResource>("cpu");
  const [procScope, setProcScope] = useState<ProcessScope>("all");
  const [sortBy, setSortBy] = useState<SortField>("memory");
  const [snapshot, setSnapshot] = useState<TaskManagerSnapshot | null>(null);
  const [cpuHistory, setCpuHistory] = useState<number[]>([]);
  const [ramHistory, setRamHistory] = useState<number[]>([]);
  const [gpuHistory, setGpuHistory] = useState<number[]>([]);
  const [paused, setPaused] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [confirmKillPid, setConfirmKillPid] = useState<{ pid: number; name: string } | null>(null);
  const [query, setQuery] = useState("");
  const pollingRef = useRef(false);

  const poll = useCallback(async () => {
    if (pollingRef.current) return;
    pollingRef.current = true;
    try {
      const next = await loadTaskManager();
      setSnapshot(next);
      onSyncStatus?.(next.service, next.worker);
      setCpuHistory(prev => [...prev.slice(-29), next.system.cpuPercent]);
      setRamHistory(prev => [...prev.slice(-29), next.system.ramPercent]);
      const primaryGpuUtil = next.gpus?.[0]?.utilizationPercent;
      if (primaryGpuUtil != null) {
        setGpuHistory(prev => [...prev.slice(-29), primaryGpuUtil]);
      }
    } catch (error) {
      if (!snapshot) {
        notify(error instanceof Error ? error.message : String(error), "error");
      }
    } finally {
      pollingRef.current = false;
      setLoading(false);
    }
  }, [notify, onSyncStatus, snapshot]);

  useEffect(() => {
    void poll();
  }, []);

  useEffect(() => {
    if (paused) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void poll();
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [paused, poll]);

  async function runWorkerAction(action: string) {
    if (busyId) return;
    setBusyId(`worker-${action}`);
    try {
      const res = await serviceAction(action);
      notify(res.result.message || `Service ${action} completed.`, res.result.ok ? "success" : "error");
      await Promise.all([refresh(true), poll()]);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyId("");
    }
  }

  async function toggleMeshShare(enabled: boolean) {
    if (busyId) return;
    setBusyId("mesh-share");
    try {
      const res = await setMeshSharing(enabled);
      notify(
        res.result.message || `Mesh sharing ${enabled ? "enabled" : "disabled"}.`,
        res.result.ok ? "success" : "error"
      );
      await Promise.all([refresh(true), poll()]);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyId("");
    }
  }

  async function handleStopMeshHead() {
    if (busyId) return;
    setBusyId("mesh-head");
    try {
      await stopMeshSession();
      notify("Mesh head session stopped.", "success");
      await Promise.all([refresh(true), poll()]);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyId("");
    }
  }

  async function handleKillOsProcess(pid: number, name: string) {
    if (busyId) return;
    setBusyId(`kill-${pid}`);
    try {
      await endTaskProcess(pid);
      notify(`Ended process ${name} (PID ${pid}).`, "success");
      setConfirmKillPid(null);
      await poll();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyId("");
    }
  }

  const raconProcesses = useMemo(() => {
    const list = snapshot?.processes || [];
    const needle = query.trim().toLowerCase();
    if (!needle) return list;
    return list.filter(
      item =>
        item.name.toLowerCase().includes(needle) ||
        item.category.toLowerCase().includes(needle) ||
        item.detail.toLowerCase().includes(needle)
    );
  }, [snapshot, query]);

  const osProcesses = useMemo(() => {
    const list = [...(snapshot?.osProcesses || [])];
    const needle = query.trim().toLowerCase();
    const filtered = list.filter(proc => {
      if (procScope === "racon" && !proc.isRaconAi) return false;
      if (!needle) return true;
      return (
        proc.name.toLowerCase().includes(needle) ||
        proc.title.toLowerCase().includes(needle) ||
        String(proc.pid).includes(needle)
      );
    });
    filtered.sort((a, b) => {
      if (sortBy === "memory") return b.memoryMb - a.memoryMb;
      if (sortBy === "cpu") return b.cpuSeconds - a.cpuSeconds;
      if (sortBy === "pid") return a.pid - b.pid;
      return a.name.localeCompare(b.name);
    });
    return filtered;
  }, [snapshot, query, procScope, sortBy]);

  const worker = snapshot?.worker || data.worker.status;
  const service = snapshot?.service || data.service;
  const sys = snapshot?.system;
  const primaryGpu = snapshot?.gpus?.[0] || null;
  const primaryDrive = snapshot?.drives?.[0] || null;
  const isLive = snapshot?.source === "live";

  return (
    <div className="tm-shell">
      {/* Task Manager Header Bar */}
      <div className="tm-toolbar">
        <div className="tm-tabs" role="tablist" aria-label="Task Manager views">
          {[
            { id: "processes" as TmTab, label: "Processes", icon: Layers },
            { id: "performance" as TmTab, label: "Performance", icon: Activity },
            { id: "services" as TmTab, label: "Services", icon: Server },
            { id: "storage" as TmTab, label: "Disk & Models", icon: HardDrive },
          ].map(item => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`tm-tab${active ? " is-active" : ""}`}
                onClick={() => setTab(item.id)}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        <div className="tm-toolbar__controls">
          <span className={`tm-live-pill${paused ? " is-paused" : ""}`}>
            <StatusDot tone={paused ? "warn" : "ok"} />
            <span>{paused ? "Paused" : isLive ? "Real-time · 2s" : "Live · 2s"}</span>
          </span>
          <Button
            size="sm"
            variant="ghost"
            icon={paused ? <Play size={13} /> : <Pause size={13} />}
            onClick={() => setPaused(p => !p)}
          >
            {paused ? "Resume" : "Pause"}
          </Button>
          <Button
            size="sm"
            icon={<RefreshCw size={13} className={loading ? "spin" : undefined} />}
            onClick={() => void poll()}
          >
            Refresh
          </Button>
        </div>
      </div>

      {/* Real-time Hardware & Service KPI Strip */}
      <div className="tm-kpi-strip">
        <button
          type="button"
          className="tm-kpi"
          onClick={() => {
            setTab("performance");
            setPerfResource("cpu");
          }}
        >
          <div className="tm-kpi__head">
            <span>
              <Cpu size={14} aria-hidden="true" /> CPU
            </span>
            <strong className="mono">{sys ? `${sys.cpuPercent}%` : "--"}</strong>
          </div>
          <div className="tm-bar">
            <div className="tm-bar__fill tm-bar__fill--accent" style={{ width: `${sys?.cpuPercent || 0}%` }} />
          </div>
          <div className="tm-kpi__foot">
            {sys ? `${sys.perCorePercent.length} logical cores · ${sys.cpuSpeedMhz || "-"} MHz` : "Sampling..."}
          </div>
        </button>

        <button
          type="button"
          className="tm-kpi"
          onClick={() => {
            setTab("performance");
            setPerfResource("memory");
          }}
        >
          <div className="tm-kpi__head">
            <span>
              <MemoryStick size={14} aria-hidden="true" /> Memory
            </span>
            <strong className="mono">{sys ? `${sys.ramPercent}%` : "--"}</strong>
          </div>
          <div className="tm-bar">
            <div className="tm-bar__fill tm-bar__fill--teal" style={{ width: `${sys?.ramPercent || 0}%` }} />
          </div>
          <div className="tm-kpi__foot mono">
            {sys ? `${formatMb(sys.ramUsedMb)} / ${formatMb(sys.ramTotalMb)}` : "Sampling..."}
          </div>
        </button>

        <button
          type="button"
          className="tm-kpi"
          onClick={() => {
            setTab("performance");
            setPerfResource("gpu");
          }}
        >
          <div className="tm-kpi__head">
            <span>
              <Gpu size={14} aria-hidden="true" /> GPU
            </span>
            <strong className="mono">
              {primaryGpu?.utilizationPercent != null
                ? `${primaryGpu.utilizationPercent}%`
                : primaryGpu?.memoryTotalMb
                  ? formatMb(primaryGpu.memoryTotalMb)
                  : "--"}
            </strong>
          </div>
          <div className="tm-bar">
            <div
              className="tm-bar__fill tm-bar__fill--accent"
              style={{
                width: `${
                  primaryGpu?.utilizationPercent != null
                    ? primaryGpu.utilizationPercent
                    : primaryGpu?.memoryUsedMb && primaryGpu?.memoryTotalMb
                      ? Math.round((primaryGpu.memoryUsedMb / primaryGpu.memoryTotalMb) * 100)
                      : 0
                }%`,
              }}
            />
          </div>
          <div className="tm-kpi__foot">
            {primaryGpu ? primaryGpu.name : "No discrete GPU telemetry"}
          </div>
        </button>

        <button
          type="button"
          className="tm-kpi"
          onClick={() => {
            setTab("storage");
          }}
        >
          <div className="tm-kpi__head">
            <span>
              <HardDrive size={14} aria-hidden="true" /> {primaryDrive ? `Drive ${primaryDrive.name}` : "Models Disk"}
            </span>
            <strong className="mono">
              {primaryDrive ? `${primaryDrive.usedPercent}%` : formatBytes(snapshot?.models.totalSizeBytes)}
            </strong>
          </div>
          <div className="tm-bar">
            <div
              className="tm-bar__fill tm-bar__fill--teal"
              style={{ width: `${primaryDrive ? primaryDrive.usedPercent : 0}%` }}
            />
          </div>
          <div className="tm-kpi__foot mono">
            {primaryDrive
              ? `${primaryDrive.freeGb} GB free of ${primaryDrive.totalGb} GB`
              : `${snapshot?.models.gguf.length || 0} local GGUF`}
          </div>
        </button>
      </div>

      {/* Processes Tab */}
      {tab === "processes" ? (
        <div className="page-stack">
          <div className="tm-filter-strip">
            <div className="tm-scope-pills">
              {[
                { id: "all" as ProcessScope, label: `All (${raconProcesses.length + osProcesses.length})` },
                { id: "racon" as ProcessScope, label: "RACoN & AI" },
                { id: "system" as ProcessScope, label: `Windows Processes (${osProcesses.length})` },
              ].map(item => (
                <button
                  key={item.id}
                  type="button"
                  className={`tm-scope-pill${procScope === item.id ? " is-active" : ""}`}
                  onClick={() => setProcScope(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="tm-filter-bar">
              <label className="tm-search">
                <Search size={13} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="Search process name or PID..."
                  aria-label="Search processes"
                />
              </label>
            </div>
          </div>

          {confirmKillPid ? (
            <div className="confirm-bar" role="alert">
              <div className="confirm-bar__text">
                <span>
                  End process <strong>{confirmKillPid.name}</strong> (PID{" "}
                  <code>{confirmKillPid.pid}</code>)? Unsaved work in that app will be lost.
                </span>
              </div>
              <div className="button-row">
                <Button
                  variant="danger"
                  size="sm"
                  busy={busyId === `kill-${confirmKillPid.pid}`}
                  onClick={() => void handleKillOsProcess(confirmKillPid.pid, confirmKillPid.name)}
                >
                  End task
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmKillPid(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : null}

          {procScope !== "system" ? (
            <Panel
              title="RACoN Services & AI Runtimes"
              description="Live status and quick controls for RACoN background services."
              actions={
                <span className="tm-inline-hb">
                  <HeartbeatWave
                    active={Boolean(service.running)}
                    tone={service.running ? "ok" : service.installed ? "warn" : "neutral"}
                  />
                  <span>{service.running ? "Worker live" : service.installed ? "Paused" : "Off"}</span>
                </span>
              }
            >
              <div className="tm-table-wrap">
                <table className="tm-table">
                  <thead>
                    <tr>
                      <th>Service / Runtime</th>
                      <th>Status</th>
                      <th>PID</th>
                      <th>Memory</th>
                      <th>Uptime</th>
                      <th>Details</th>
                      <th className="tm-table__right">Control</th>
                    </tr>
                  </thead>
                  <tbody>
                    {raconProcesses.map(proc => (
                      <tr key={proc.id}>
                        <td>
                          <strong>{proc.name}</strong>
                        </td>
                        <td>
                          <span className={`tm-proc-status tm-proc-status--${proc.status}`}>
                            <HeartbeatWave
                              active={proc.status === "running"}
                              tone={proc.status === "running" ? "ok" : proc.status === "stopped" ? "warn" : "neutral"}
                            />
                            <span>
                              {proc.status === "running" ? "Running" : proc.status === "stopped" ? "Stopped" : "Idle"}
                            </span>
                          </span>
                        </td>
                        <td className="mono">{proc.pid ? String(proc.pid) : "-"}</td>
                        <td className="mono">{proc.memoryMb != null ? `${proc.memoryMb} MB` : "-"}</td>
                        <td className="mono">{formatDuration(proc.uptimeSeconds)}</td>
                        <td className="muted">{proc.detail}</td>
                        <td className="tm-table__right">
                          <div className="tm-row-actions">
                            {proc.actionable === "worker" ? (
                              service.running ? (
                                <>
                                  <Button
                                    size="sm"
                                    icon={<Square size={12} />}
                                    busy={busyId === "worker-stop"}
                                    disabled={Boolean(busyId)}
                                    onClick={() => void runWorkerAction("stop")}
                                  >
                                    Stop
                                  </Button>
                                  <Button
                                    size="sm"
                                    icon={<RotateCcw size={12} />}
                                    busy={busyId === "worker-restart"}
                                    disabled={Boolean(busyId)}
                                    onClick={() => void runWorkerAction("restart")}
                                  >
                                    Restart
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  icon={<Play size={12} />}
                                  busy={busyId === "worker-start" || busyId === "worker-install"}
                                  disabled={Boolean(busyId)}
                                  onClick={() => void runWorkerAction(service.installed ? "start" : "install")}
                                >
                                  {service.installed ? "Start" : "Install"}
                                </Button>
                              )
                            ) : proc.actionable === "meshHead" ? (
                              proc.status === "running" ? (
                                <Button
                                  size="sm"
                                  variant="danger"
                                  icon={<Square size={12} />}
                                  busy={busyId === "mesh-head"}
                                  onClick={() => void handleStopMeshHead()}
                                >
                                  End
                                </Button>
                              ) : (
                                <Button size="sm" variant="ghost" onClick={() => navigate("mesh")}>
                                  Mesh
                                </Button>
                              )
                            ) : proc.actionable === "meshShare" ? (
                              <Button
                                size="sm"
                                variant={proc.status === "running" ? "default" : "ghost"}
                                busy={busyId === "mesh-share"}
                                onClick={() => void toggleMeshShare(proc.status !== "running")}
                              >
                                {proc.status === "running" ? "Disable" : "Enable"}
                              </Button>
                            ) : (
                              <span className="muted">-</span>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          ) : null}

          <Panel
            title="Live System Processes"
            description={`Real running processes on ${sys?.hostname || "this PC"} sorted by ${sortBy}.`}
            actions={
              <div className="tm-sort-pills">
                {(["memory", "cpu", "pid", "name"] as SortField[]).map(field => (
                  <button
                    key={field}
                    type="button"
                    className={`tm-sort-btn${sortBy === field ? " is-active" : ""}`}
                    onClick={() => setSortBy(field)}
                  >
                    {field === "memory" ? "Memory" : field === "cpu" ? "CPU time" : field.toUpperCase()}
                  </button>
                ))}
              </div>
            }
          >
            <div className="tm-table-wrap">
              <table className="tm-table">
                <thead>
                  <tr>
                    <th>Process name</th>
                    <th>PID</th>
                    <th>Memory</th>
                    <th>CPU time</th>
                    <th>Threads</th>
                    <th>Window / Role</th>
                    <th className="tm-table__right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {osProcesses.map(proc => (
                    <tr key={`${proc.pid}-${proc.name}`}>
                      <td>
                        <div className="tm-proc-name">
                          <strong>{proc.name}</strong>
                          {proc.isRaconAi ? <Badge tone="accent">AI / Runtime</Badge> : null}
                        </div>
                      </td>
                      <td className="mono">{proc.pid}</td>
                      <td className="mono">
                        <strong>{proc.memoryMb.toFixed(1)} MB</strong>
                      </td>
                      <td className="mono">{proc.cpuSeconds.toFixed(1)}s</td>
                      <td className="mono">{proc.threads}</td>
                      <td className="muted tm-title-cell">{proc.title || "-"}</td>
                      <td className="tm-table__right">
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<Trash2 size={12} />}
                          onClick={() => setConfirmKillPid({ pid: proc.pid, name: proc.name })}
                        >
                          End task
                        </Button>
                      </td>
                    </tr>
                  ))}
                  {osProcesses.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="muted" style={{ textAlign: "center", padding: 22 }}>
                        {isLive
                          ? "No matching processes found."
                          : "Live Windows process list appears when running on Windows."}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </Panel>
        </div>
      ) : null}

      {/* Performance Tab */}
      {tab === "performance" ? (
        <div className="tm-perf-shell">
          <div className="tm-perf-nav">
            {[
              {
                id: "cpu" as PerfResource,
                label: "CPU",
                sub: sys ? `${sys.cpuPercent}% · ${sys.perCorePercent.length} cores` : "--",
                icon: Cpu,
              },
              {
                id: "memory" as PerfResource,
                label: "Memory",
                sub: sys ? `${formatMb(sys.ramUsedMb)} / ${formatMb(sys.ramTotalMb)}` : "--",
                icon: MemoryStick,
              },
              {
                id: "gpu" as PerfResource,
                label: "GPU",
                sub: primaryGpu ? primaryGpu.name : "No GPU",
                icon: Gpu,
              },
              {
                id: "storage" as PerfResource,
                label: "Drives",
                sub: primaryDrive ? `${primaryDrive.freeGb} GB free` : formatBytes(snapshot?.models.totalSizeBytes),
                icon: HardDrive,
              },
              {
                id: "network" as PerfResource,
                label: "Network & Worker",
                sub: data.connection.connected ? "Connected" : "Offline",
                icon: Waypoints,
              },
            ].map(item => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`tm-perf-item${perfResource === item.id ? " is-active" : ""}`}
                  onClick={() => setPerfResource(item.id)}
                >
                  <Icon size={16} aria-hidden="true" />
                  <div>
                    <strong>{item.label}</strong>
                    <small className="mono">{item.sub}</small>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="tm-perf-detail">
            {perfResource === "cpu" ? (
              <Panel
                title="CPU Utilization"
                description={sys?.cpuModel || data.hardware.cpu}
                actions={<Badge tone="accent">{sys ? `${sys.cpuPercent}%` : "--"}</Badge>}
              >
                <div className="tm-chart-box">
                  <div className="tm-chart-box__labels">
                    <span>100%</span>
                    <span>50%</span>
                    <span>0%</span>
                  </div>
                  <AreaChart values={cpuHistory} color="#4da6ff" fill="rgba(77, 166, 255, 0.16)" />
                </div>

                <div className="data-list" style={{ marginTop: 14 }}>
                  <DataRow label="Utilization" value={sys ? `${sys.cpuPercent}%` : "-"} mono />
                  <DataRow
                    label="Logical processors"
                    value={sys ? String(sys.perCorePercent.length) : String(data.hardware.cores)}
                    mono
                  />
                  <DataRow label="Hostname" value={sys?.hostname || "-"} mono />
                  <DataRow label="Architecture" value={sys?.arch || data.hardware.arch} mono />
                  <DataRow label="Base speed" value={sys?.cpuSpeedMhz ? `${sys.cpuSpeedMhz} MHz` : "-"} mono />
                  <DataRow label="System uptime" value={formatDuration(sys?.uptimeSeconds)} mono />
                </div>
              </Panel>
            ) : null}

            {perfResource === "memory" ? (
              <Panel
                title="Memory (RAM)"
                description="Real-time physical memory usage across OS and AI runtimes."
                actions={<Badge tone="ok">{sys ? `${sys.ramPercent}% in use` : "--"}</Badge>}
              >
                <div className="tm-chart-box">
                  <div className="tm-chart-box__labels">
                    <span>100%</span>
                    <span>50%</span>
                    <span>0%</span>
                  </div>
                  <AreaChart values={ramHistory} color="#31cdb6" fill="rgba(49, 205, 182, 0.16)" />
                </div>

                <div className="data-list" style={{ marginTop: 14 }}>
                  <DataRow label="In use" value={sys ? formatMb(sys.ramUsedMb) : "-"} mono />
                  <DataRow label="Available" value={sys ? formatMb(sys.ramFreeMb) : "-"} mono />
                  <DataRow label="Total installed" value={sys ? formatMb(sys.ramTotalMb) : "-"} mono />
                  <DataRow label="Operating system" value={sys?.os || data.hardware.os} mono />
                  <DataRow label="Bundled Node" value={sys?.nodeVersion || data.hardware.node} mono />
                </div>
              </Panel>
            ) : null}

            {perfResource === "gpu" ? (
              <Panel
                title="Graphics & AI Acceleration (GPU)"
                description="Detected GPU adapters and live VRAM telemetry."
                actions={
                  primaryGpu?.utilizationPercent != null ? (
                    <Badge tone="accent">{primaryGpu.utilizationPercent}% GPU</Badge>
                  ) : null
                }
              >
                {gpuHistory.length > 0 ? (
                  <div className="tm-chart-box" style={{ marginBottom: 14 }}>
                    <div className="tm-chart-box__labels">
                      <span>100%</span>
                      <span>50%</span>
                      <span>0%</span>
                    </div>
                    <AreaChart values={gpuHistory} color="#56c98c" fill="rgba(86, 201, 140, 0.16)" />
                  </div>
                ) : null}

                {(snapshot?.gpus || []).length > 0 ? (
                  <div className="page-stack">
                    {snapshot?.gpus.map((gpu, idx) => (
                      <div className="svc-meta-box" key={`${gpu.name}-${idx}`}>
                        <div className="data-list">
                          <DataRow label={`GPU ${idx}`} value={gpu.name} />
                          <DataRow
                            label="Utilization"
                            value={gpu.utilizationPercent != null ? `${gpu.utilizationPercent}%` : "N/A (WMI adapter)"}
                            mono
                          />
                          <DataRow
                            label="VRAM"
                            value={
                              gpu.memoryUsedMb != null && gpu.memoryTotalMb != null
                                ? `${formatMb(gpu.memoryUsedMb)} / ${formatMb(gpu.memoryTotalMb)}`
                                : gpu.memoryTotalMb != null
                                  ? `${formatMb(gpu.memoryTotalMb)} adapter RAM`
                                  : "-"
                            }
                            mono
                          />
                          {gpu.temperatureC != null ? (
                            <DataRow label="Temperature" value={`${gpu.temperatureC} °C`} mono />
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="muted">No GPU adapter telemetry reported.</p>
                )}
              </Panel>
            ) : null}

            {perfResource === "storage" ? (
              <Panel title="Physical Drives & Model Storage" description="Disk capacity across local volumes.">
                {(snapshot?.drives || []).length > 0 ? (
                  <div className="page-stack">
                    {snapshot?.drives.map(drive => (
                      <div className="svc-meta-box" key={drive.name}>
                        <div className="tm-drive-head">
                          <strong>
                            {drive.name} {drive.label ? `(${drive.label})` : "Local Disk"}
                          </strong>
                          <span className="mono muted">
                            {drive.freeGb} GB free of {drive.totalGb} GB ({drive.usedPercent}% used)
                          </span>
                        </div>
                        <div className="tm-bar" style={{ marginTop: 8 }}>
                          <div className="tm-bar__fill tm-bar__fill--teal" style={{ width: `${drive.usedPercent}%` }} />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="data-list" style={{ marginTop: 14 }}>
                  <DataRow label="RACoN model directory" value={data.paths.modelDir} mono />
                  <DataRow label="Local models footprint" value={formatBytes(snapshot?.models.totalSizeBytes)} mono />
                </div>
              </Panel>
            ) : null}

            {perfResource === "network" ? (
              <Panel
                title="Coordinator & Worker Telemetry"
                description="Live worker heartbeat, task history, and mesh status."
                actions={
                  <Badge tone={data.connection.connected ? "ok" : "danger"}>
                    {data.connection.connected ? "Online" : "Offline"}
                  </Badge>
                }
              >
                <div className="data-list">
                  <DataRow label="Coordinator URL" value={data.connection.base || "-"} mono />
                  <DataRow label="Node ID" value={worker.node_id || "-"} mono />
                  <DataRow label="Trust state" value={worker.trust_state || "unknown"} />
                  <DataRow label="Last heartbeat" value={formatTimestamp(worker.last_heartbeat)} />
                  <DataRow label="Current task" value={worker.current_task || "idle"} mono />
                  <DataRow
                    label="Tasks"
                    value={`${worker.completed_tasks ?? 0} completed · ${worker.failed_tasks ?? 0} failed`}
                    mono
                  />
                  <DataRow label="Mesh RPC sharing" value={snapshot?.mesh.shareEnabled ? "Enabled" : "Disabled"} />
                </div>
              </Panel>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Services Tab */}
      {tab === "services" ? (
        <div className="two-column">
          <Panel
            title="Windows Startup Service"
            description="Background worker daemon started automatically at sign-in."
            actions={
              <Badge tone={service.running ? "ok" : service.installed ? "warn" : "neutral"}>
                {service.running ? "Running" : service.installed ? "Stopped" : "Not installed"}
              </Badge>
            }
          >
            <div className="data-list">
              <DataRow label="Sign-in auto-start" value={service.installed ? "Enabled" : "Disabled"} />
              <DataRow label="State" value={service.running ? "Active" : "Paused"} />
              <DataRow label="Detail" value={service.detail || "-"} />
            </div>
            <div className="panel__footer">
              {service.running ? (
                <>
                  <Button
                    size="sm"
                    icon={<Square size={12} />}
                    busy={busyId === "worker-stop"}
                    onClick={() => void runWorkerAction("stop")}
                  >
                    Stop
                  </Button>
                  <Button
                    size="sm"
                    icon={<RotateCcw size={12} />}
                    busy={busyId === "worker-restart"}
                    onClick={() => void runWorkerAction("restart")}
                  >
                    Restart
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  icon={<Play size={12} />}
                  busy={busyId === "worker-start" || busyId === "worker-install"}
                  onClick={() => void runWorkerAction(service.installed ? "start" : "install")}
                >
                  {service.installed ? "Start" : "Install & start"}
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => navigate("worker")}>
                Full Worker settings
              </Button>
            </div>
          </Panel>

          <Panel
            title="Live Worker Log Output"
            description="Latest output from worker-service.log."
            actions={
              <Button size="sm" variant="ghost" onClick={() => navigate("activity")}>
                Full log
              </Button>
            }
          >
            <pre className="log-view log-view--compact">
              {(snapshot?.recentLogs || data.logs).slice(-10).join("\n") || "No recent log entries."}
            </pre>
          </Panel>
        </div>
      ) : null}

      {/* Storage & Models Tab */}
      {tab === "storage" ? (
        <div className="page-stack">
          {(snapshot?.drives || []).length > 0 ? (
            <Panel title="Windows Logical Drives" description="Live disk space across local volumes.">
              <div className="tm-drives-grid">
                {snapshot?.drives.map(drive => (
                  <div className="svc-meta-box" key={drive.name}>
                    <div className="tm-drive-head">
                      <strong>
                        {drive.name} {drive.label ? `(${drive.label})` : "Local Disk"}
                      </strong>
                      <span className="mono">{drive.usedPercent}%</span>
                    </div>
                    <div className="tm-bar" style={{ margin: "8px 0 6px" }}>
                      <div className="tm-bar__fill tm-bar__fill--teal" style={{ width: `${drive.usedPercent}%` }} />
                    </div>
                    <div className="muted mono" style={{ fontSize: 11.5 }}>
                      {drive.freeGb} GB free / {drive.totalGb} GB total
                    </div>
                  </div>
                ))}
              </div>
            </Panel>
          ) : null}

          <Panel
            title="Installed AI Models & Serving Status"
            description="Every local GGUF, Voice, and Ollama model visible to this node."
            actions={
              <Button size="sm" variant="ghost" onClick={() => navigate("models")}>
                Manage models
              </Button>
            }
          >
            <div className="tm-table-wrap">
              <table className="tm-table">
                <thead>
                  <tr>
                    <th>Model ID</th>
                    <th>Type</th>
                    <th>File / Directory</th>
                    <th>Size</th>
                    <th>Serving</th>
                  </tr>
                </thead>
                <tbody>
                  {(snapshot?.models.gguf || []).map(model => {
                    const isServing = (snapshot?.models.serving || []).includes(model.id);
                    return (
                      <tr key={`gguf-${model.id}`}>
                        <td className="mono">
                          <strong>{model.id}</strong>
                        </td>
                        <td>
                          <Badge tone="accent">GGUF</Badge>
                        </td>
                        <td className="mono muted">{model.filename || model.path || "-"}</td>
                        <td className="mono">{formatBytes(model.sizeBytes)}</td>
                        <td>
                          <Badge tone={isServing ? "ok" : "neutral"}>{isServing ? "Serving" : "Standby"}</Badge>
                        </td>
                      </tr>
                    );
                  })}
                  {(snapshot?.models.voice || []).map(model => (
                    <tr key={`voice-${model.id}`}>
                      <td className="mono">
                        <strong>{model.id}</strong>
                      </td>
                      <td>
                        <Badge tone="muted">Voice</Badge>
                      </td>
                      <td className="mono muted">{model.directory || "-"}</td>
                      <td className="mono">{formatBytes(model.sizeBytes)}</td>
                      <td>
                        <Badge tone="ok">Ready</Badge>
                      </td>
                    </tr>
                  ))}
                  {(snapshot?.models.ollama || []).map(name => (
                    <tr key={`ollama-${name}`}>
                      <td className="mono">
                        <strong>{name}</strong>
                      </td>
                      <td>
                        <Badge tone="muted">Ollama</Badge>
                      </td>
                      <td className="mono muted">Local Ollama daemon</td>
                      <td className="mono">-</td>
                      <td>
                        <Badge tone="neutral">Detected</Badge>
                      </td>
                    </tr>
                  ))}
                  {!(
                    snapshot?.models.gguf.length ||
                    snapshot?.models.voice.length ||
                    snapshot?.models.ollama.length
                  ) ? (
                    <tr>
                      <td colSpan={5} className="muted" style={{ textAlign: "center", padding: 24 }}>
                        No local models installed yet. Visit Models to download or import one.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </Panel>
        </div>
      ) : null}
    </div>
  );
}
