import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Download,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type { AppInfo, BootstrapData, UpdateCheckResult, UpdateState } from "../types";
import { formatBytes } from "../api";
import { Badge, Button, DataRow, Panel, ProgressBar } from "../ui";

interface UpdatesProps {
  data: BootstrapData;
  appInfo?: AppInfo | null;
  updateCheck?: UpdateCheckResult | null;
  updateState?: UpdateState;
  updateProgress?: { percent: number; label: string } | null;
  updateMessage?: string;
  onCheckUpdates?: () => void;
  onStartUpdate?: () => void;
}

export function Updates({
  data,
  appInfo = null,
  updateCheck = null,
  updateState = "idle",
  updateProgress = null,
  updateMessage = "",
  onCheckUpdates,
  onStartUpdate,
}: UpdatesProps) {
  const currentVersion = appInfo?.version || data.version;
  const available = Boolean(updateCheck?.updateAvailable);
  const busyInstalling = updateState === "downloading" || updateState === "installing";
  const heroTone =
    updateState === "error"
      ? "danger"
      : available
        ? "accent"
        : updateCheck
          ? "ok"
          : "neutral";

  return (
    <div className="two-column">
      <div className="page-stack">
        <Panel
          title="Software updates"
          description="Checks the RACoN release manifest and verifies installers with SHA-256."
          actions={
            <Button
              size="sm"
              icon={<RefreshCw size={14} className={updateState === "checking" ? "spin" : undefined} />}
              busy={updateState === "checking"}
              disabled={busyInstalling}
              onClick={onCheckUpdates}
            >
              Check for updates
            </Button>
          }
        >
          <div className={`upd-hero upd-hero--${heroTone}`} role="status" aria-live="polite">
            <div className="upd-hero__top">
              <div className="upd-hero__identity">
                <div className={`upd-hero__icon upd-hero__icon--${heroTone}`} aria-hidden="true">
                  {updateState === "checking" || busyInstalling ? (
                    <Loader2 size={22} className="spin" />
                  ) : updateState === "error" ? (
                    <AlertTriangle size={22} />
                  ) : available ? (
                    <Sparkles size={22} />
                  ) : (
                    <CheckCircle2 size={22} />
                  )}
                </div>
                <div className="upd-hero__content">
                  <div className="upd-hero__title">
                    {updateState === "checking"
                      ? "Checking for updates..."
                      : updateState === "downloading"
                        ? `Downloading RACoN v${updateCheck?.latestVersion}...`
                        : updateState === "installing"
                          ? "Launching verified installer..."
                          : updateState === "error"
                            ? "Update check failed"
                            : available
                              ? `New update available: v${updateCheck?.latestVersion}`
                              : updateCheck
                                ? "RACoN Desktop is up to date"
                                : "Ready to check for updates"}
                  </div>
                  <p className="upd-hero__subtitle">
                    {available && updateCheck ? (
                      <>
                        Version <code className="mono">{currentVersion}</code>{" "}
                        <ArrowRight size={12} style={{ verticalAlign: "-2px" }} aria-hidden="true" />{" "}
                        <code className="mono">{updateCheck.latestVersion}</code>
                        {updateCheck.asset?.sizeBytes
                          ? ` · ${formatBytes(updateCheck.asset.sizeBytes)}`
                          : ""}
                      </>
                    ) : updateMessage ? (
                      updateMessage
                    ) : (
                      updateCheck?.note ||
                      `You are running RACoN Desktop v${currentVersion}. Automatic checks run every 6 hours.`
                    )}
                  </p>
                </div>
              </div>

              {available ? (
                <div className="upd-hero__action">
                  <Button
                    variant="primary"
                    icon={<Download size={14} />}
                    busy={busyInstalling}
                    disabled={updateState === "checking" || updateState === "installed"}
                    onClick={onStartUpdate}
                  >
                    {updateState === "installed"
                      ? "Installer started"
                      : busyInstalling
                        ? "Updating..."
                        : `Update to v${updateCheck?.latestVersion}`}
                  </Button>
                </div>
              ) : null}
            </div>

            {updateState === "downloading" && updateProgress ? (
              <div style={{ marginTop: 12 }}>
                <ProgressBar percent={updateProgress.percent} label={updateProgress.label} />
              </div>
            ) : null}
          </div>

          <div className="svc-meta-box">
            <div className="data-list">
              <DataRow label="Status">
                {available ? (
                  <Badge tone="accent">Update available</Badge>
                ) : updateCheck ? (
                  <Badge tone="ok">
                    <CheckCircle2 size={12} /> Up to date
                  </Badge>
                ) : (
                  <Badge tone="neutral">Not checked yet</Badge>
                )}
              </DataRow>
              <DataRow label="Current version" value={`RACoN Desktop ${currentVersion}`} mono />
              <DataRow label="Latest version" value={updateCheck?.latestVersion || "Not checked yet"} mono />
              <DataRow
                label="Platform"
                value={
                  appInfo
                    ? `${appInfo.platform} · ${appInfo.arch}`
                    : `${data.hardware.os} · ${data.hardware.arch}`
                }
                mono
              />
              {updateCheck?.checkedAt ? (
                <DataRow label="Last checked" value={new Date(updateCheck.checkedAt).toLocaleString()} />
              ) : null}
            </div>
          </div>

          {updateMessage && updateState !== "error" ? (
            <div className="inline-result inline-result--ok" role="status" style={{ marginTop: 12 }}>
              {updateMessage}
            </div>
          ) : null}
        </Panel>
      </div>

      <div className="page-stack">
        <Panel
          title={available ? "Release & package details" : "Package verification"}
          description="Integrity details and release notes for the latest build."
        >
          {updateCheck?.asset ? (
            <div className="page-stack">
              <div className="data-list">
                <DataRow label="Version" value={`v${updateCheck.asset.version}`} mono />
                <DataRow label="Installer" value={updateCheck.asset.file} mono />
                <DataRow label="Format" value={updateCheck.asset.kind} mono />
                <DataRow label="Size" value={formatBytes(updateCheck.asset.sizeBytes)} mono />
                <DataRow label="SHA-256" value={updateCheck.asset.sha256} mono />
              </div>
              {updateCheck.asset.notes || updateCheck.notes ? (
                <div className="info-note">
                  <Sparkles size={15} aria-hidden="true" />
                  <p>{updateCheck.asset.notes || updateCheck.notes}</p>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="info-note">
              <ShieldCheck size={16} aria-hidden="true" />
              <p>
                Every RACoN Desktop update package is verified against its published SHA-256
                checksum before the installer is launched.
              </p>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
