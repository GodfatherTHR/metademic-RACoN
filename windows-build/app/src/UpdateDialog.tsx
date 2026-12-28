import { useEffect } from "react";
import {
  AlertTriangle,
  Download,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X
} from "lucide-react";
import type { UpdateCheckResult, UpdateState } from "./types";
import { formatBytes } from "./api";
import { Button, ProgressBar } from "./ui";

interface UpdateDialogProps {
  check: UpdateCheckResult;
  state: UpdateState;
  progress?: { percent: number; label: string } | null;
  message?: string;
  onUpdate: () => void;
  onLater: () => void;
}

export function UpdateDialog({
  check,
  state,
  progress = null,
  message = "",
  onUpdate,
  onLater
}: UpdateDialogProps) {
  const busy = state === "downloading" || state === "installing";
  const asset = check.asset;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onLater();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onLater]);

  return (
    <div
      className="auth-backdrop update-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !busy) onLater();
      }}
    >
      <div
        className="auth-modal update-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-dialog-title"
      >
        <button
          type="button"
          className="auth-modal__close"
          aria-label="Close update prompt"
          disabled={busy}
          onClick={onLater}
        >
          <X size={16} aria-hidden="true" />
        </button>

        <p className="update-modal__eyebrow">Automatic update</p>
        <div className="update-modal__head">
          <div className="auth-modal__icon" aria-hidden="true">
            {state === "error" ? (
              <AlertTriangle size={22} />
            ) : state === "installed" ? (
              <ShieldCheck size={22} />
            ) : (
              <Download size={22} />
            )}
          </div>
          <div>
            <h2 id="update-dialog-title">
              RACoN Desktop {check.latestVersion} is available
            </h2>
            <p className="auth-modal__lead">
              You are running {check.currentVersion}. Download the verified package and install
              the new version without visiting the website.
            </p>
          </div>
        </div>

        {asset ? (
          <div className="update-modal__meta">
            <div>
              <span>Package</span>
              <strong className="mono">{asset.file}</strong>
            </div>
            <div>
              <span>Size</span>
              <strong>{asset.sizeBytes ? formatBytes(asset.sizeBytes) : "unknown"}</strong>
            </div>
            <div>
              <span>Platform</span>
              <strong className="mono">
                {check.platform} · {check.arch}
              </strong>
            </div>
            <div>
              <span>Version</span>
              <strong className="mono">{asset.version || check.latestVersion}</strong>
            </div>
          </div>
        ) : null}

        {check.notes ? <p className="update-modal__notes">{check.notes}</p> : null}

        {busy ? (
          <div className="update-modal__progress" role="status" aria-live="polite">
            {state === "downloading" && progress ? (
              <ProgressBar percent={progress.percent} label={progress.label || asset?.file || "Downloading update"} />
            ) : (
              <div className="auth-modal__status">
                <Loader2 size={15} className="spin" aria-hidden="true" />
                <span>{state === "installing" ? "Launching the verified installer..." : "Preparing update..."}</span>
              </div>
            )}
            {message ? <p className="update-modal__status-text">{message}</p> : null}
          </div>
        ) : null}

        {state === "error" ? (
          <div className="auth-modal__error" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>{message || "The update could not be installed."}</span>
          </div>
        ) : null}

        {state === "installed" ? (
          <div className="inline-result inline-result--ok" role="status">
            {message || "Update launched. The app may close so the installer can finish."}
          </div>
        ) : null}

        <div className="auth-modal__actions">
          {state === "installed" ? (
            <Button variant="primary" onClick={onLater}>
              Done
            </Button>
          ) : busy ? (
            <Button variant="ghost" busy disabled>
              Updating...
            </Button>
          ) : (
            <>
              <Button variant="primary" icon={<Download size={14} />} onClick={onUpdate}>
                {state === "error" ? "Retry update" : "Update now"}
              </Button>
              <Button variant="ghost" icon={<RefreshCw size={14} />} onClick={onLater}>
                Later
              </Button>
            </>
          )}
        </div>

        {!busy && state !== "installed" ? (
          <p className="auth-modal__foot">
            Updates are verified with SHA-256 before installation. You can also check again
            later from Settings → App updates.
          </p>
        ) : null}
      </div>
    </div>
  );
}
