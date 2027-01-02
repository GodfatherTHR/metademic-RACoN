import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDownCircle,
  ArrowRight,
  ChevronDown,
  Cpu,
  Database,
  KeyRound,
  LayoutDashboard,
  Loader2,
  LogOut,
  MessageSquare,
  Mic,
  Play,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Settings,
  Square,
  UserRound,
  Waypoints,
  X,
} from "lucide-react";
import type {
  AppInfo,
  BootstrapData,
  Notify,
  Page,
  ToastMessage,
  UpdateCheckResult,
  UpdateState,
} from "./types";
import {
  bootstrapData,
  checkForUpdate,
  downloadUpdate,
  getAppInfo,
  installUpdate,
  logoutApiKey,
  quitApp,
  serviceAction,
} from "./api";
import type { GoogleAuthPollResult } from "./types";
import { Badge, Button, HeartbeatWave, StatusDot, WifiStatusIcon } from "./ui";
import { GoogleAuthDialog } from "./GoogleAuthDialog";
import { UpdateDialog } from "./UpdateDialog";
import { Overview } from "./pages/Overview";
import { Chat } from "./pages/Chat";
import { Models } from "./pages/Models";
import { Mesh } from "./pages/Mesh";
import { Worker } from "./pages/Worker";
import { TaskManager } from "./pages/TaskManager";
import { Voice } from "./pages/Voice";
import { Activity as ActivityPage } from "./pages/Activity";
import { Updates as UpdatesPage } from "./pages/Updates";
import { Profile as ProfilePage } from "./pages/Profile";
import { Settings as SettingsPage } from "./pages/Settings";

const PAGE_META: Record<Page, { kicker: string; title: string; subtitle: string }> = {
  overview: {
    kicker: "Workspace",
    title: "Overview",
    subtitle: "Worker, connection, and model state at a glance.",
  },
  chat: {
    kicker: "Network chat",
    title: "Chat",
    subtitle: "Stream answers from RACoN workers or the server fallback.",
  },
  models: {
    kicker: "Model hub",
    title: "Models",
    subtitle: "Low, medium, and high tiers with local serving control.",
  },
  mesh: {
    kicker: "Distributed compute",
    title: "Mesh",
    subtitle: "Share this PC, pool your own devices, and serve larger models layer-by-layer.",
  },
  worker: {
    kicker: "Local node",
    title: "Worker",
    subtitle: "Identity, heartbeats, and the startup service.",
  },
  taskmanager: {
    kicker: "System monitor",
    title: "Task Manager",
    subtitle: "Live CPU, memory, processes, background services, and model storage.",
  },
  voice: {
    kicker: "Speech",
    title: "Voice",
    subtitle: "Install STT and TTS models and manage the voice runtime.",
  },
  activity: {
    kicker: "Diagnostics",
    title: "Activity",
    subtitle: "Live worker service log and background output.",
  },
  updates: {
    kicker: "Maintenance",
    title: "Updates",
    subtitle: "Check for new RACoN Desktop releases and verify downloads.",
  },
  profile: {
    kicker: "Account",
    title: "Profile",
    subtitle: "Manage your RACoN identity, Google account, and linked device.",
  },
  settings: {
    kicker: "Configuration",
    title: "Settings",
    subtitle: "Connection credentials, stored auth files, hardware, and local paths.",
  },
};

const PRIMARY_NAV_ITEMS: Array<{ page: Page; label: string; icon: typeof LayoutDashboard }> = [
  { page: "overview", label: "Overview", icon: LayoutDashboard },
  { page: "chat", label: "Chat", icon: MessageSquare },
  { page: "models", label: "Models", icon: Database },
  { page: "mesh", label: "Mesh", icon: Waypoints },
  { page: "worker", label: "Worker", icon: Cpu },
  { page: "taskmanager", label: "Task Manager", icon: Activity },
  { page: "voice", label: "Voice", icon: Mic },
];

const UTILITY_NAV_ITEMS: Array<{ page: Page; label: string; icon: typeof ScrollText }> = [
  { page: "activity", label: "Activity & logs", icon: ScrollText },
  { page: "updates", label: "Updates", icon: ArrowDownCircle },
  { page: "settings", label: "Settings", icon: Settings },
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
      <path
        d="M20 11 27.8 15.5v9L20 29l-7.8-4.5v-9L20 11Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        opacity="0.65"
      />
      <circle cx="20" cy="20" r="2.5" fill="currentColor" />
      <path
        d="M20 11v6.5M27.8 15.5 22.2 18.7M27.8 24.5l-5.6-3.2M20 29v-6.5M12.2 24.5l5.6-3.2M12.2 15.5l5.6 3.2"
        stroke="currentColor"
        strokeWidth="1.1"
        opacity="0.75"
      />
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
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [serviceMenuOpen, setServiceMenuOpen] = useState(false);
  const [serviceBusy, setServiceBusy] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const [meshChatRequest, setMeshChatRequest] = useState<{ model: string; seq: number } | null>(null);
  const refreshingRef = useRef(false);
  const updateBusyRef = useRef(false);
  const toastSeq = useRef(0);
  const hasDataRef = useRef(false);
  const profileTriggerRef = useRef<HTMLButtonElement | null>(null);
  const profilePopoverRef = useRef<HTMLDivElement | null>(null);
  const serviceTriggerRef = useRef<HTMLButtonElement | null>(null);
  const servicePopoverRef = useRef<HTMLDivElement | null>(null);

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
              label: String(line.label || asset.file),
            });
          } else if (line.event === "status" && line.message) {
            setUpdateMessage(String(line.message));
          }
        },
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

  async function handleQuickLogout() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      const result = await logoutApiKey();
      const detail = result.revoked
        ? "Signed out and revoked the account API key."
        : result.removed
          ? "Signed out and removed the saved API key."
          : "No saved sign-in was present.";
      notify(detail, "success");
      setProfileMenuOpen(false);
      await refresh(true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(message, "error");
    } finally {
      setSigningOut(false);
    }
  }

  async function handleQuickService(action: string) {
    if (serviceBusy) return;
    setServiceBusy(action);
    try {
      const response = await serviceAction(action);
      if (response.status) {
        setData(prev =>
          prev
            ? {
                ...prev,
                service: response.status,
                worker: response.status.worker
                  ? { ...prev.worker, status: response.status.worker }
                  : prev.worker,
              }
            : prev
        );
      }
      const message =
        response.result.message || `Startup service '${action}' finished.`;
      notify(message, response.result.ok ? "success" : "error");
      await refresh(true);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setServiceBusy("");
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
    }, 4000);
    return () => window.clearInterval(timer);
  }, [Boolean(data), refresh]);

  useEffect(() => {
    if (serviceMenuOpen) {
      void refresh(true);
    }
  }, [serviceMenuOpen, refresh]);

  useEffect(() => {
    if (!profileMenuOpen && !serviceMenuOpen) return;
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node;
      if (
        profileMenuOpen &&
        !profilePopoverRef.current?.contains(target) &&
        !profileTriggerRef.current?.contains(target)
      ) {
        setProfileMenuOpen(false);
      }
      if (
        serviceMenuOpen &&
        !servicePopoverRef.current?.contains(target) &&
        !serviceTriggerRef.current?.contains(target)
      ) {
        setServiceMenuOpen(false);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setProfileMenuOpen(false);
        setServiceMenuOpen(false);
      }
    }
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [profileMenuOpen, serviceMenuOpen]);

  const navigate = useCallback((next: Page) => {
    setProfileMenuOpen(false);
    setServiceMenuOpen(false);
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
  const account = bootstrap.account || null;
  const signedIn = Boolean(account?.user?.email);
  const displayName = account?.user?.display_name || account?.user?.email || "Guest";
  const accountEmail = account?.user?.email || "Not signed in";
  const accountInitial = (account?.user?.display_name || account?.user?.email || "R").slice(0, 1).toUpperCase();
  const avatarUrl = account?.user?.avatar_url || "";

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
      case "taskmanager":
        return (
          <TaskManager
            data={bootstrap}
            refresh={refresh}
            notify={notify}
            navigate={navigate}
            onSyncStatus={(nextService, nextWorker) => {
              setData(prev =>
                prev
                  ? {
                      ...prev,
                      service: nextService,
                      worker: { ...prev.worker, status: nextWorker },
                    }
                  : prev
              );
            }}
          />
        );
      case "voice":
        return <Voice data={bootstrap} refresh={refresh} notify={notify} />;
      case "activity":
        return <ActivityPage data={bootstrap} notify={notify} />;
      case "updates":
        return (
          <UpdatesPage
            data={bootstrap}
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
          />
        );
      case "profile":
        return (
          <ProfilePage
            data={bootstrap}
            refresh={refresh}
            notify={notify}
            navigate={navigate}
            onGoogleSignIn={() => setGoogleAuthOpen(true)}
            googleAuthBusy={googleAuthOpen}
          />
        );
      case "settings":
        return (
          <SettingsPage
            data={bootstrap}
            refresh={refresh}
            notify={notify}
            navigate={navigate}
            appInfo={appInfo}
          />
        );
      default:
        return null;
    }
  }

  return (
    <div className="app">
      <aside className="sidebar rail" aria-label="RACoN navigation">
        <div className="rail__top">
          <button
            ref={profileTriggerRef}
            type="button"
            className={`rail-profile${profileMenuOpen || page === "profile" ? " is-active" : ""}`}
            aria-label={signedIn ? `Profile: ${displayName}` : "Profiles"}
            aria-expanded={profileMenuOpen}
            aria-haspopup="dialog"
            onClick={() => setProfileMenuOpen(open => !open)}
          >
            <span className="rail-profile__ring">
              {avatarUrl ? (
                <img src={avatarUrl} alt="" className="rail-profile__img" />
              ) : signedIn ? (
                <span className="rail-profile__initial">{accountInitial}</span>
              ) : (
                <UserRound size={20} aria-hidden="true" />
              )}
            </span>
            <span
              className={`rail-profile__status ${bootstrap.connection.connected ? "is-online" : "is-offline"}`}
              aria-hidden="true"
            />
            {!profileMenuOpen ? (
              <span className="rail-speech-tip" role="tooltip">
                {signedIn ? "Profiles" : "Sign in"}
              </span>
            ) : null}
          </button>
        </div>

        <nav className="rail-nav" aria-label="Primary workspace">
          {PRIMARY_NAV_ITEMS.map(item => {
            const Icon = item.icon;
            const active = page === item.page;
            const dotTone =
              item.page === "worker"
                ? worker.running
                  ? "ok"
                  : worker.present
                    ? "warn"
                    : null
                : item.page === "mesh" && worker.mesh?.running
                  ? "ok"
                  : item.page === "voice" && data.voice.runtime.installed
                    ? "ok"
                    : null;

            return (
              <button
                key={item.page}
                type="button"
                className={`rail-btn${active ? " is-active" : ""}`}
                aria-label={item.label}
                aria-current={active ? "page" : undefined}
                onClick={() => navigate(item.page)}
              >
                <span className="rail-btn__icon">
                  <Icon size={19} strokeWidth={active ? 2.2 : 1.85} aria-hidden="true" />
                  {dotTone ? <span className={`rail-btn__dot rail-btn__dot--${dotTone}`} aria-hidden="true" /> : null}
                </span>
                <span className="rail-tooltip" role="tooltip">
                  {item.label}
                </span>
              </button>
            );
          })}
        </nav>

        <div className="rail__footer">
          <div className="rail-utility">
            {UTILITY_NAV_ITEMS.map(item => {
              const Icon = item.icon;
              const active = page === item.page;
              const updateAvailable = item.page === "updates" && Boolean(updateCheck?.updateAvailable);
              const updateBusy =
                item.page === "updates" &&
                (updateState === "downloading" || updateState === "installing");
              const tooltipLabel = updateAvailable
                ? `Update available · v${updateCheck?.latestVersion}`
                : updateBusy
                  ? "Updating RACoN..."
                  : item.label;
              return (
                <button
                  key={item.page}
                  type="button"
                  className={`rail-btn rail-btn--utility${active ? " is-active" : ""}${
                    updateAvailable ? " has-update" : ""
                  }`}
                  aria-label={tooltipLabel}
                  aria-current={active ? "page" : undefined}
                  onClick={() => navigate(item.page)}
                >
                  <span className="rail-btn__icon">
                    {updateBusy ? (
                      <Loader2 size={18} className="spin" aria-hidden="true" />
                    ) : (
                      <Icon size={18} strokeWidth={active || updateAvailable ? 2.2 : 1.85} aria-hidden="true" />
                    )}
                    {updateAvailable ? (
                      <span className="rail-btn__badge" aria-hidden="true">
                        1
                      </span>
                    ) : null}
                  </span>
                  <span className="rail-tooltip" role="tooltip">
                    {tooltipLabel}
                  </span>
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className="rail-brand"
            onClick={() => navigate("overview")}
            aria-label={`RACoN Desktop v${appInfo?.version || data.version}`}
          >
            <BrandMark />
            <span className="rail-tooltip mono" role="tooltip">
              RACoN v{appInfo?.version || data.version}
            </span>
          </button>
        </div>
      </aside>

      {profileMenuOpen ? (
        <div
          ref={profilePopoverRef}
          className="profile-popover"
          role="dialog"
          aria-label="Account menu"
        >
          <div className="profile-popover__head">
            <div className="profile-popover__avatar" aria-hidden="true">
              {avatarUrl ? (
                <img src={avatarUrl} alt="" />
              ) : signedIn ? (
                <span>{accountInitial}</span>
              ) : (
                <UserRound size={28} />
              )}
            </div>
            <div className="profile-popover__name">{displayName}</div>
            <div className="profile-popover__email">{accountEmail}</div>
            <div className="profile-popover__status">
              <StatusDot tone={bootstrap.connection.connected ? "ok" : "danger"} />
              <span>{bootstrap.connection.connected ? "Connected" : "Offline"}</span>
              {bootstrap.connection.base ? (
                <span className="mono">· {bootstrap.connection.base.replace(/^https?:\/\//, "")}</span>
              ) : null}
            </div>
          </div>

          <div className="profile-popover__quick">
            <button
              type="button"
              className="profile-quick-btn"
              onClick={() => navigate("profile")}
              aria-label="Profile"
            >
              <span className="profile-quick-btn__circle">
                <UserRound size={18} aria-hidden="true" />
              </span>
              <span>Profile</span>
            </button>
            <button
              type="button"
              className="profile-quick-btn"
              onClick={() => navigate("settings")}
              aria-label="Settings"
            >
              <span className="profile-quick-btn__circle">
                <Settings size={18} aria-hidden="true" />
              </span>
              <span>Settings</span>
            </button>
          </div>

          <div className="profile-popover__divider" />

          <div className="profile-popover__actions">
            <button
              type="button"
              className="profile-action-row"
              onClick={() => {
                setProfileMenuOpen(false);
                setGoogleAuthOpen(true);
              }}
            >
              <Plus size={17} aria-hidden="true" />
              <span>{signedIn ? "Add or switch account" : "Add account"}</span>
            </button>

            {signedIn ? (
              <button
                type="button"
                className="profile-action-row profile-action-row--danger"
                disabled={signingOut}
                onClick={() => void handleQuickLogout()}
              >
                <LogOut size={16} aria-hidden="true" />
                <span>{signingOut ? "Signing out..." : "Sign out"}</span>
              </button>
            ) : (
              <button
                type="button"
                className="profile-action-row"
                onClick={() => navigate("settings")}
              >
                <KeyRound size={16} aria-hidden="true" />
                <span>Use API key</span>
              </button>
            )}
          </div>
        </div>
      ) : null}

      <main className="workspace">
        <header className="topbar">
          <div className="topbar__title">
            <span className="kicker">{meta.kicker}</span>
            <h1>{meta.title}</h1>
            <p>{meta.subtitle}</p>
          </div>
          <div className="topbar__actions">
            {updateCheck?.updateAvailable ? (
              <button
                type="button"
                className="upd-topbar-pill"
                onClick={() => navigate("updates")}
                title={`Update to RACoN Desktop v${updateCheck.latestVersion}`}
              >
                <ArrowDownCircle size={14} aria-hidden="true" />
                <span>
                  {updateState === "downloading" && updateProgress
                    ? `Updating ${Math.round(updateProgress.percent)}%`
                    : updateState === "installing"
                      ? "Installing..."
                      : `Update v${updateCheck.latestVersion}`}
                </span>
              </button>
            ) : null}

            <div className="svc-topbar-wrap">
              <button
                ref={serviceTriggerRef}
                type="button"
                className={`svc-topbar-pill svc-topbar-pill--${
                  data.service.running ? "ok" : data.service.installed ? "warn" : "neutral"
                }${serviceMenuOpen ? " is-open" : ""}`}
                aria-expanded={serviceMenuOpen}
                aria-haspopup="dialog"
                onClick={() => setServiceMenuOpen(open => !open)}
                title="Startup service status & quick controls"
              >
                <HeartbeatWave
                  active={Boolean(data.service.running)}
                  tone={data.service.running ? "ok" : data.service.installed ? "warn" : "neutral"}
                />
                <span className="svc-topbar-pill__label">
                  Service: <strong>{data.service.running ? "Running" : data.service.installed ? "Stopped" : "Off"}</strong>
                </span>
                <ChevronDown size={13} className="svc-topbar-pill__chev" aria-hidden="true" />
              </button>

              {serviceMenuOpen ? (
                <div
                  ref={servicePopoverRef}
                  className="svc-popover"
                  role="dialog"
                  aria-label="Startup service quick controls"
                >
                  <div className="svc-popover__head">
                    <div>
                      <div className="svc-popover__title">
                        {data.service.running
                          ? "Startup service is running"
                          : data.service.installed
                            ? "Startup service is stopped"
                            : "Auto-start is turned off"}
                      </div>
                      <div className="svc-popover__sub">
                        {data.service.installed
                          ? "Runs automatically at sign-in"
                          : "Not installed for sign-in auto-start"}
                      </div>
                    </div>
                    <Badge tone={data.service.running ? "ok" : data.service.installed ? "warn" : "neutral"}>
                      {data.service.running ? "Active" : data.service.installed ? "Stopped" : "Off"}
                    </Badge>
                  </div>

                  <div className="svc-popover__meta">
                    <div>
                      <span>Sign-in auto-start</span>
                      <strong>{data.service.installed ? "Enabled" : "Off"}</strong>
                    </div>
                    <div>
                      <span>Worker tasks</span>
                      <strong className="mono">{worker.completed_tasks ?? 0} done</strong>
                    </div>
                  </div>

                  <div className="svc-popover__actions">
                    {!data.service.installed ? (
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<Power size={13} />}
                        busy={serviceBusy === "install"}
                        disabled={Boolean(serviceBusy)}
                        onClick={() => void handleQuickService("install")}
                      >
                        Install &amp; start
                      </Button>
                    ) : data.service.running ? (
                      <>
                        <Button
                          size="sm"
                          icon={<Square size={12} />}
                          busy={serviceBusy === "stop"}
                          disabled={Boolean(serviceBusy)}
                          onClick={() => void handleQuickService("stop")}
                        >
                          Stop
                        </Button>
                        <Button
                          size="sm"
                          icon={<RotateCcw size={12} />}
                          busy={serviceBusy === "restart"}
                          disabled={Boolean(serviceBusy)}
                          onClick={() => void handleQuickService("restart")}
                        >
                          Restart
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          variant="primary"
                          size="sm"
                          icon={<Play size={12} />}
                          busy={serviceBusy === "start"}
                          disabled={Boolean(serviceBusy)}
                          onClick={() => void handleQuickService("start")}
                        >
                          Start now
                        </Button>
                        <Button
                          size="sm"
                          icon={<RotateCcw size={12} />}
                          busy={serviceBusy === "restart"}
                          disabled={Boolean(serviceBusy)}
                          onClick={() => void handleQuickService("restart")}
                        >
                          Restart
                        </Button>
                      </>
                    )}
                  </div>

                  <button
                    type="button"
                    className="svc-popover__link"
                    onClick={() => navigate("worker")}
                  >
                    <span>Open Worker &amp; service settings</span>
                    <ArrowRight size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="svc-popover__link svc-popover__link--sub"
                    onClick={() => navigate("taskmanager")}
                  >
                    <span>Open Task Manager</span>
                    <Activity size={13} aria-hidden="true" />
                  </button>
                </div>
              ) : null}
            </div>

            <button
              type="button"
              className={`wifi-pill wifi-pill--${
                refreshing ? "connecting" : data.connection.connected ? "ok" : "danger"
              }`}
              onClick={() => navigate("settings")}
              title={
                refreshing
                  ? "Checking connection..."
                  : data.connection.base
                    ? `${data.connection.connected ? "Connected" : "Offline"} · ${data.connection.base}`
                    : "Connection settings"
              }
            >
              <WifiStatusIcon
                state={refreshing ? "connecting" : data.connection.connected ? "connected" : "offline"}
              />
              <span>
                {refreshing ? "Connecting" : data.connection.connected ? "Online" : "Offline"}
              </span>
            </button>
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
