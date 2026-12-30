import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Cpu,
  Database,
  LayoutDashboard,
  Loader2,
  MessageSquare,
  Mic,
  RefreshCw,
  ScrollText,
  Settings,
  Waypoints,
  Wifi,
  WifiOff,
  X
} from "lucide-react";
import type {
  AppInfo,
  BootstrapData,
  Notify,
  Page,
  ToastMessage,
  UpdateCheckResult,
  UpdateState
} from "./types";
import {
  bootstrapData,
  checkForUpdate,
  downloadUpdate,
  getAppInfo,
  installUpdate,
  quitApp
} from "./api";
import type { GoogleAuthPollResult } from "./types";
import { Badge, Button, StatusDot } from "./ui";
import { GoogleAuthDialog } from "./GoogleAuthDialog";
import { UpdateDialog } from "./UpdateDialog";
import { Overview } from "./pages/Overview";
import { Chat } from "./pages/Chat";
import { Models } from "./pages/Models";
import { Mesh } from "./pages/Mesh";
import { Worker } from "./pages/Worker";
import { Voice } from "./pages/Voice";
import { Activity as ActivityPage } from "./pages/Activity";
import { Settings as SettingsPage } from "./pages/Settings";

const PAGE_META: Record<Page, { kicker: string; title: string; subtitle: string }> = {
  overview: {
    kicker: "Workspace",
    title: "Overview",
    subtitle: "Worker, connection, and model state at a glance."
  },
  chat: {
    kicker: "Network chat",
    title: "Chat",
    subtitle: "Stream answers from RACoN workers or the server fallback."
  },
  models: {
    kicker: "Model hub",
    title: "Models",
    subtitle: "Low, medium, and high tiers with local serving control."
  },
  mesh: {
    kicker: "Distributed compute",
    title: "Mesh",
    subtitle: "Share this PC, pool your own devices, and serve larger models layer-by-layer."
  },
  worker: {
    kicker: "Local node",
    title: "Worker",
    subtitle: "Identity, heartbeats, and the startup service."
  },
  voice: {
    kicker: "Speech",
    title: "Voice",
    subtitle: "Install STT and TTS models and manage the voice runtime."
  },
  activity: {
    kicker: "Diagnostics",
    title: "Activity",
    subtitle: "Live worker service log and background output."
  },
  settings: {
    kicker: "Configuration",
    title: "Settings",
    subtitle: "Connection credentials, local paths, and runtime details."
  }
};

const NAV_ITEMS: Array<{ page: Page; label: string; icon: typeof LayoutDashboard }> = [
  { page: "overview", label: "Overview", icon: LayoutDashboard },
  { page: "chat", label: "Chat", icon: MessageSquare },
  { page: "models", label: "Models", icon: Database },
  { page: "mesh", label: "Mesh", icon: Waypoints },
  { page: "worker", label: "Worker", icon: Cpu },
  { page: "voice", label: "Voice", icon: Mic },
  { page: "activity", label: "Activity", icon: ScrollText },
  { page: "settings", label: "Settings", icon: Settings }
];

function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 40 40" role="img" aria-label="RACoN">
      <path
        d="M20 3.5 34.3 11.75v16.5L20 36.5 5.7 28.25v-16.5L20 3.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path d="M20 11 27.8 15.5v9L20 29l-7.8-4.5v-9L20 11Z" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.65" />
      <circle cx="20" cy="20" r="2.5" fill="currentColor" />
      <path d="M20 11v6.5M27.8 15.5 22.2 18.7M27.8 24.5l-5.6-3.2M20 29v-6.5M12.2 24.5l5.6-3.2M12.2 15.5l5.6 3.2" stroke="currentColor" strokeWidth="1.1" opacity="0.75" />
    </svg>
  );
}

export default function App() {
  const [page, setPage] = useState<Page>("overview");
  const [visited, setVisited] = useState<Set<Page>>(() => new Set<Page>(["overview"]));
  const [data, setData] = useState<BootstrapData | null>(null);
  const [loadError, setLoadError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckResult | null>(null);
  const [updateState, setUpdateState] = useState<UpdateState>("idle");
  const [updateProgress, setUpdateProgress] = useState<{ percent: number; label: string } | null>(null);
  const [updateMessage, setUpdateMessage] = useState("");
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [googleAuthOpen, setGoogleAuthOpen] = useState(false);
  const [meshChatRequest, setMeshChatRequest] = useState<{ model: string; seq: number } | null>(null);
  const refreshingRef = useRef(false);
  const updateBusyRef = useRef(false);
  const toastSeq = useRef(0);
  const hasDataRef = useRef(false);

  const notify: Notify = useCallback((message, tone = "info") => {
    const id = (toastSeq.current += 1);
    setToasts(previous => [...previous.slice(-3), { id, tone, message }]);
    window.setTimeout(() => {
      setToasts(previous => previous.filter(toast => toast.id !== id));
    }, 4500);
  }, []);

  const refresh = useCallback(
    async (silent = false) => {
      if (refreshingRef.current) return;
      refreshingRef.current = true;
      if (!silent) setRefreshing(true);
      try {
        const next = await bootstrapData();
        hasDataRef.current = true;
        setData(next);
        setLoadError("");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!hasDataRef.current) {
          setLoadError(message);
        } else if (!silent) {
          notify(message, "error");
        }
      } finally {
        refreshingRef.current = false;
        if (!silent) setRefreshing(false);
      }
    },
    [notify]
  );

  const runUpdateCheck = useCallback(
    async (version: string, silent = false) => {
      if (updateBusyRef.current) return null;
      updateBusyRef.current = true;
      if (!silent) {
        setUpdateState("checking");
        setUpdateMessage("");
      }
      try {
        const result = await checkForUpdate(version);
        setUpdateCheck(result);
        setUpdateDismissed(false);
        if (!silent) {
          setUpdateMessage(
            result.updateAvailable
              ? `RACoN ${result.latestVersion} is available.`
              : "RACoN Desktop is up to date."
          );
          notify(
            result.updateAvailable ? `Update ${result.latestVersion} available.` : "RACoN Desktop is up to date.",
            result.updateAvailable ? "info" : "success"
          );
        }
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!silent) {
          setUpdateState("error");
          setUpdateMessage(message);
          notify(message, "error");
        }
        return null;
      } finally {
        updateBusyRef.current = false;
        if (!silent) setUpdateState(previous => (previous === "checking" ? "idle" : previous));
      }
    },
    [notify]
  );

  const handleGoogleSignedIn = useCallback(
    async (result: GoogleAuthPollResult) => {
      const email = result.user?.email || "";
      const restartNote = result.restart?.ok === false ? " Restart the worker service if it does not reconnect." : "";
      notify(
        `Signed in${email ? ` as ${email}` : ""}. This computer is linked to your RACoN account.${restartNote}`,
        "success"
      );
      await refresh(true);
    },
    [notify, refresh]
  );

  async function startUpdate() {
    if (!updateCheck?.updateAvailable || !updateCheck.asset || updateBusyRef.current) return;
    const asset = updateCheck.asset;
    updateBusyRef.current = true;
    setUpdateState("downloading");
    setUpdateMessage("");
    setUpdateProgress({ percent: 0, label: `Downloading ${asset.file}` });
    try {
      const downloaded = await downloadUpdate(asset, {
        onLine: line => {
          if (line.event === "progress") {
            setUpdateProgress({
              percent: Number(line.percent || 0),
              label: String(line.label || asset.file)
            });
          } else if (line.event === "status" && line.message) {
            setUpdateMessage(String(line.message));
          }
        }
      });
      setUpdateState("installing");
      setUpdateProgress({ percent: 100, label: "Installing update" });
      const result = await installUpdate(downloaded.path, asset.kind);
      setUpdateMessage(result.message || "Update started.");
      notify(result.message || "Update started.", result.started ? "success" : "info");
      if (result.quitRequired) {
        window.setTimeout(() => {
          void quitApp().catch(() => undefined);
        }, 1800);
      } else {
        setUpdateState("installed");
        setUpdateProgress(null);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setUpdateState("error");
      setUpdateMessage(message);
      setUpdateProgress(null);
      notify(message, "error");
    } finally {
      updateBusyRef.current = false;
    }
  }

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const info = await getAppInfo();
        if (cancelled) return;
        setAppInfo(info);
        await runUpdateCheck(info.version, true);
      } catch {
        /* update checks unavailable outside the desktop shell */
      }
    })();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void getAppInfo()
        .then(info => runUpdateCheck(info.version, true))
        .catch(() => undefined);
    }, 6 * 60 * 60 * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [runUpdateCheck]);

  useEffect(() => {
    if (!data) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(true);
    }, 12000);
    return () => window.clearInterval(timer);
  }, [Boolean(data), refresh]);

  const navigate = useCallback((next: Page) => {
    setPage(next);
    setVisited(previous => {
      if (previous.has(next)) return previous;
      const updated = new Set(previous);
      updated.add(next);
      return updated;
    });
  }, []);

  if (!data && loadError) {
    return (
      <div className="center-screen">
        <div className="center-card">
          <BrandMark />
          <h1>RACoN could not start</h1>
          <p>{loadError}</p>
          <Button variant="primary" icon={<RefreshCw size={14} />} busy={refreshing} onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="center-screen">
        <div className="center-card">
          <BrandMark />
          <h1>RACoN</h1>
          <p>
            <Loader2 size={15} className="spin" aria-hidden="true" /> Starting bundled runtime...
          </p>
        </div>
      </div>
    );
  }

  const bootstrap = data;
  const meta = PAGE_META[page];
  const worker = bootstrap.worker.status;

  function renderPage(target: Page) {
    switch (target) {
      case "overview":
        return <Overview data={bootstrap} refresh={refresh} notify={notify} navigate={navigate} />;
      case "chat":
        return (
          <Chat
            connection={bootstrap.connection}
            notify={notify}
            onOpenSettings={() => navigate("settings")}
            preferredModel={meshChatRequest?.model}
            modelRequestSeq={meshChatRequest?.seq}
          />
        );
      case "models":
        return <Models data={bootstrap} refresh={refresh} notify={notify} />;
      case "mesh":
        return (
          <Mesh
            refresh={refresh}
            notify={notify}
            navigate={navigate}
            onGoogleSignIn={() => setGoogleAuthOpen(true)}
            onOpenMeshChat={alias => {
              setMeshChatRequest(previous => ({ model: alias, seq: (previous?.seq || 0) + 1 }));
              navigate("chat");
            }}
          />
        );
      case "worker":
        return <Worker data={bootstrap} refresh={refresh} notify={notify} navigate={navigate} />;
      case "voice":
        return <Voice data={bootstrap} refresh={refresh} notify={notify} />;
      case "activity":
        return <ActivityPage data={bootstrap} notify={notify} />;
      case "settings":
        return (
          <SettingsPage
            data={bootstrap}
            refresh={refresh}
            notify={notify}
            appInfo={appInfo}
            updateCheck={updateCheck}
            updateState={updateState}
            updateProgress={updateProgress}
            updateMessage={updateMessage}
            onCheckUpdates={() => {
              const version = appInfo?.version || bootstrap.version;
              void runUpdateCheck(version, false);
            }}
            onStartUpdate={() => void startUpdate()}
            onGoogleSignIn={() => setGoogleAuthOpen(true)}
            googleAuthBusy={googleAuthOpen}
          />
        );
      default:
        return null;
    }
  }

  return (
    <div className="app">
      <aside className="sidebar" aria-label="RACoN navigation">
        <div className="brand">
          <BrandMark />
          <div>
            <div className="brand__name">RACoN</div>
            <div className="brand__sub mono">Desktop 2.2</div>
          </div>
        </div>

        <nav className="nav">
          {NAV_ITEMS.map(item => {
            const Icon = item.icon;
            const active = page === item.page;
            return (
              <button
                key={item.page}
                type="button"
                className={`nav-item${active ? " is-active" : ""}`}
                aria-current={active ? "page" : undefined}
                onClick={() => navigate(item.page)}
              >
                <Icon size={16} aria-hidden="true" />
                <span>{item.label}</span>
                {item.page === "worker" ? (
                  <StatusDot tone={worker.running ? "ok" : worker.present ? "warn" : "neutral"} />
                ) : null}
                {item.page === "mesh" ? (
                  <StatusDot tone={worker.mesh?.running ? "ok" : "neutral"} />
                ) : null}
                {item.page === "voice" ? (
                  <StatusDot tone={data.voice.runtime.installed ? "ok" : "neutral"} />
                ) : null}
              </button>
            );
          })}
        </nav>

        <div className="sidebar__footer">
          {data.account?.user?.email ? (
            <button
              type="button"
              className="account-card"
              onClick={() => navigate("settings")}
              title={`${data.account.user.email} · account settings`}
            >
              <span className="account-card__avatar" aria-hidden="true">
                {(data.account.user.display_name || data.account.user.email).slice(0, 1).toUpperCase()}
              </span>
              <span className="account-card__text">
                <span className="account-card__name">
                  {data.account.user.display_name || data.account.user.email}
                </span>
                <span className="account-card__email">{data.account.user.email}</span>
              </span>
            </button>
          ) : null}
          <button
            type="button"
            className="connection-card"
            onClick={() => navigate("settings")}
            title={data.connection.base || "Connection settings"}
          >
            <div className="connection-card__top">
              {data.connection.connected ? <Wifi size={14} aria-hidden="true" /> : <WifiOff size={14} aria-hidden="true" />}
              <span>{data.connection.connected ? "Connected" : "Offline"}</span>
              <StatusDot tone={data.connection.connected ? "ok" : "danger"} />
            </div>
            <div className="connection-card__endpoint mono">
              {data.connection.base ? data.connection.base.replace(/^https?:\/\//, "") : "not configured"}
            </div>
          </button>
          <div className="sidebar__version mono">
            <Activity size={12} aria-hidden="true" />
            <span>v{appInfo?.version || data.version} · {data.hardware.arch}</span>
          </div>
        </div>
      </aside>

      <main className="workspace">
        <header className="topbar">
          <div className="topbar__title">
            <span className="kicker">{meta.kicker}</span>
            <h1>{meta.title}</h1>
            <p>{meta.subtitle}</p>
          </div>
          <div className="topbar__actions">
            <Badge tone={data.connection.connected ? "ok" : "danger"}>
              <StatusDot tone={data.connection.connected ? "ok" : "danger"} />
              {data.connection.connected ? "Online" : "Offline"}
            </Badge>
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw size={14} className={refreshing ? "spin" : undefined} />}
              busy={refreshing}
              onClick={() => void refresh()}
            >
              Refresh
            </Button>
          </div>
        </header>

        <div className="content">
          {Array.from(visited).map(target => (
            <div className="page-slot" key={target} hidden={page !== target}>
              {renderPage(target)}
            </div>
          ))}
        </div>
      </main>

      {updateCheck?.updateAvailable && !updateDismissed ? (
        <UpdateDialog
          check={updateCheck}
          state={updateState}
          progress={updateProgress}
          message={updateMessage}
          onUpdate={() => void startUpdate()}
          onLater={() => setUpdateDismissed(true)}
        />
      ) : null}

      {googleAuthOpen ? (
        <GoogleAuthDialog
          url={
            data.connection.local ||
            /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(data.connection.base || "")
              ? ""
              : data.connection.base || ""
          }
          notify={notify}
          onClose={() => setGoogleAuthOpen(false)}
          onSignedIn={handleGoogleSignedIn}
        />
      ) : null}

      <div className="toast-region" aria-live="polite" aria-atomic="false">
        {toasts.map(toast => (
          <div className={`toast toast--${toast.tone}`} key={toast.id} role="status">
            {toast.tone === "error" ? <AlertTriangle size={15} aria-hidden="true" /> : null}
            <span>{toast.message}</span>
            <button
              type="button"
              className="toast__close"
              aria-label="Dismiss notification"
              onClick={() => setToasts(previous => previous.filter(item => item.id !== toast.id))}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
