import { useState } from "react";
import { Download, LogIn, LogOut, RefreshCw, Save, ShieldCheck } from "lucide-react";
import type { AppInfo, BootstrapData, Notify, UpdateCheckResult, UpdateState } from "../types";
import { logoutApiKey, saveApiKey } from "../api";
import { formatMb } from "../api";
import { Badge, Button, CopyButton, DataRow, Panel, ProgressBar, StatusDot } from "../ui";

interface SettingsProps {
  data: BootstrapData;
  refresh: (silent?: boolean) => Promise<void>;
  notify: Notify;
  appInfo?: AppInfo | null;
  updateCheck?: UpdateCheckResult | null;
  updateState?: UpdateState;
  updateProgress?: { percent: number; label: string } | null;
  updateMessage?: string;
  onCheckUpdates?: () => void;
  onStartUpdate?: () => void;
  onGoogleSignIn?: () => void;
  googleAuthBusy?: boolean;
}

export function Settings({
  data,
  refresh,
  notify,
  appInfo = null,
  updateCheck = null,
  updateState = "idle",
  updateProgress = null,
  updateMessage = "",
  onCheckUpdates,
  onStartUpdate,
  onGoogleSignIn,
  googleAuthBusy = false,
}: SettingsProps) {
  const [url, setUrl] = useState(data.connection.base || "https://racon.metademic.org");
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [saveMessage, setSaveMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const cliAuth = data.credentials.find(file => file.name === "cli-auth.json");
  const account = data.account || null;
  const signedIn = Boolean(account?.user?.email);

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaveMessage(null);
    if (!apiKey.trim()) {
      setSaveMessage({ tone: "error", text: "Paste an API key before saving." });
      return;
    }
    setSaving(true);
    try {
      const result = await saveApiKey(url.trim(), apiKey.trim());
      setApiKey("");
      setSaveMessage({
        tone: "ok",
        text: `Saved and verified API key for ${result.base}${result.device ? ` (device ${result.device})` : ""}.`,
      });
      notify("API key saved and verified.", "success");
      await refresh(true);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      setSaveMessage({ tone: "error", text });
      notify(text, "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleLogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    setMessage(null);
    try {
      const result = await logoutApiKey();
      const detail = result.revoked
        ? "Signed out and revoked the account API key."
        : result.removed
          ? "Signed out and removed the saved API key."
          : "No saved sign-in was present.";
      setMessage({ tone: "ok", text: detail });
      notify(detail, "success");
      await refresh(true);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      setMessage({ tone: "error", text });
      notify(text, "error");
    } finally {
      setLoggingOut(false);
    }
  }

  return (
    <div className="two-column">
      <div className="page-stack">
        <Panel
          title="Account"
          description="Sign in with Google to identify this computer and its worker on the RACoN network."
          actions={
            signedIn ? (
              <Badge tone="ok">Google</Badge>
            ) : (
              <Badge tone="neutral">Not signed in</Badge>
            )
          }
        >
          {signedIn && account ? (
            <>
              <div className="account-identity">
                <div className="account-identity__avatar" aria-hidden="true">
                  {(account.user.display_name || account.user.email).slice(0, 1).toUpperCase()}
                </div>
                <div className="account-identity__text">
                  <strong>{account.user.display_name || account.user.email}</strong>
                  <span>{account.user.email}</span>
                </div>
              </div>
              <div className="data-list">
                <DataRow label="Provider" value="Google" />
                <DataRow label="Server" value={account.base || data.connection.base} mono />
                {account.device?.name ? (
                  <DataRow label="Device" value={account.device.name} />
                ) : null}
                {account.device?.platform ? (
                  <DataRow
                    label="Platform"
                    value={`${account.device.platform}${account.device.app_version ? ` · ${account.device.app_version}` : ""}`}
                    mono
                  />
                ) : null}
                {account.signed_at ? (
                  <DataRow label="Signed in" value={new Date(account.signed_at).toLocaleString()} />
                ) : null}
              </div>
              <div className="button-row" style={{ marginTop: 12 }}>
                <Button
                  variant="ghost"
                  icon={<LogOut size={14} />}
                  busy={loggingOut}
                  onClick={handleLogout}
                >
                  Sign out
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="field-help" style={{ marginTop: 0 }}>
                Signing in creates a RACoN API key for this computer and links its worker to your
                verified Google account. It replaces any active key on the account.
              </p>
              <div className="button-row" style={{ marginTop: 12 }}>
                <Button
                  variant="primary"
                  icon={<LogIn size={14} />}
                  busy={googleAuthBusy}
                  disabled={!onGoogleSignIn}
                  onClick={onGoogleSignIn}
                >
                  Sign in with Google
                </Button>
                {cliAuth?.present ? (
                  <Button
                    variant="ghost"
                    icon={<LogOut size={14} />}
                    busy={loggingOut}
                    onClick={handleLogout}
                  >
                    Sign out saved key
                  </Button>
                ) : null}
              </div>
            </>
          )}
          {message ? (
            <div
              className={`inline-result ${message.tone === "ok" ? "inline-result--ok" : "inline-result--error"}`}
              role="status"
              style={{ marginTop: 12 }}
            >
              {message.text}
            </div>
          ) : null}
        </Panel>

        <Panel
          title="Connection"
          description="Chat and catalog requests use these RACoN credentials."
          actions={
            <Badge tone={data.connection.connected ? "ok" : "danger"}>
              <StatusDot tone={data.connection.connected ? "ok" : "danger"} />
              {data.connection.connected ? "Connected" : "Offline"}
            </Badge>
          }
        >
          <div className="data-list">
            <DataRow label="Active endpoint" value={data.connection.base || "not configured"} mono />
            <DataRow label="Mode">
              {data.connection.local ? "Local desktop engine" : "RACoN network"}
            </DataRow>
            {data.connection.error ? (
              <DataRow label="Last error">
                <span className="text-danger">{data.connection.error}</span>
              </DataRow>
            ) : null}
          </div>

          <form className="form-stack" onSubmit={handleSave}>
            <div className="form-field">
              <label htmlFor="racon-url">Server URL</label>
              <input
                id="racon-url"
                type="url"
                value={url}
                onChange={event => setUrl(event.target.value)}
                placeholder="https://racon.metademic.org"
                spellCheck={false}
                autoComplete="url"
              />
            </div>
            <div className="form-field">
              <label htmlFor="racon-api-key">API key</label>
              <input
                id="racon-api-key"
                type="password"
                value={apiKey}
                onChange={event => setApiKey(event.target.value)}
                placeholder="rk_..."
                spellCheck={false}
                autoComplete="off"
              />
              <p className="field-help">
                Create an inference key in Chat → Profile → API keys. The key is stored in the CLI
                data directory with owner-only permissions. One active key per account.
              </p>
            </div>
            {saveMessage ? (
              <div className={`inline-result ${saveMessage.tone === "ok" ? "inline-result--ok" : "inline-result--error"}`} role="status">
                {saveMessage.text}
              </div>
            ) : null}
            <div className="button-row">
              <Button type="submit" variant="primary" icon={<Save size={14} />} busy={saving}>
                Save and test key
              </Button>
              <Button
                variant="ghost"
                icon={<LogOut size={14} />}
                busy={loggingOut}
                disabled={!cliAuth?.present && !signedIn}
                onClick={handleLogout}
              >
                Sign out saved key
              </Button>
            </div>
          </form>
        </Panel>

        <Panel title="Stored credentials" description="Credential files resolved by the RACoN CLI.">
          <div className="credential-table">
            {data.credentials.map(file => (
              <div className="credential-row" key={file.name}>
                <div className="credential-row__name">
                  <StatusDot tone={file.present && file.tokenPresent !== false ? "ok" : "neutral"} />
                  <code>{file.name}</code>
                </div>
                <div className="credential-row__base mono">{file.base || "no endpoint recorded"}</div>
                <Badge tone={file.present ? "ok" : "neutral"}>
                  {file.present ? (file.tokenPresent === false ? "no token" : "present") : "missing"}
                </Badge>
              </div>
            ))}
          </div>
          <p className="field-help">
            Existing installer files (<code>client.json</code>) and environment variables
            (<code>RACON_CLIENT_TOKEN</code>, <code>RACON_API_KEY</code>) remain supported. Signing out
            revokes the account key and removes <code>cli-auth.json</code> and{" "}
            <code>desktop-auth.json</code>.
          </p>
        </Panel>
      </div>

      <div className="page-stack">
        <Panel
          title="App updates"
          description="Checks the RACoN release manifest and downloads verified updates."
          actions={
            <Button
              size="sm"
              icon={<RefreshCw size={14} />}
              busy={updateState === "checking"}
              disabled={updateState === "downloading" || updateState === "installing"}
              onClick={onCheckUpdates}
            >
              Check now
            </Button>
          }
        >
          <div className="data-list">
            <DataRow label="Current version" value={`RACoN Desktop ${appInfo?.version || data.version}`} mono />
            <DataRow label="Latest version" value={updateCheck?.latestVersion || "Not checked yet"} mono />
            <DataRow
              label="Platform"
              value={appInfo ? `${appInfo.platform} · ${appInfo.arch}` : `${data.hardware.os} · ${data.hardware.arch}`}
              mono
            />
            {updateCheck?.checkedAt ? (
              <DataRow label="Last checked" value={new Date(updateCheck.checkedAt).toLocaleString()} />
            ) : null}
          </div>
          <div className="page-stack" style={{ gap: 10, marginTop: 12 }}>
            {updateState === "downloading" && updateProgress ? (
              <ProgressBar percent={updateProgress.percent} label={updateProgress.label} />
            ) : null}
            {updateState === "installing" ? (
              <p className="field-help">Launching the verified installer...</p>
            ) : null}
            {updateCheck?.updateAvailable ? (
              <div className="button-row">
                <Button
                  variant="primary"
                  icon={<Download size={14} />}
                  busy={updateState === "downloading" || updateState === "installing"}
                  disabled={updateState === "checking" || updateState === "installed"}
                  onClick={onStartUpdate}
                >
                  {updateState === "installed" ? "Update launched" : `Update to ${updateCheck.latestVersion}`}
                </Button>
              </div>
            ) : updateCheck && !updateCheck.updateAvailable ? (
              <p className="field-help">{updateCheck.note || "You are running the latest RACoN Desktop version."}</p>
            ) : (
              <p className="field-help">
                Automatic checks run on launch and every 6 hours. Updates are downloaded with SHA-256 verification.
              </p>
            )}
            {updateMessage ? (
              <div
                className={`inline-result ${updateState === "error" ? "inline-result--error" : "inline-result--ok"}`}
                role="status"
              >
                {updateMessage}
              </div>
            ) : null}
          </div>
        </Panel>

        <Panel title="Application" description="Bundled RACoN runtime details.">
          <div className="data-list">
            <DataRow label="App version" value={`RACoN Desktop ${appInfo?.version || data.version}`} mono />
            <DataRow label="Bundled Node" value={data.hardware.node} mono />
            <DataRow label="Platform" value={`${data.hardware.os} · ${data.hardware.arch}`} />
            <DataRow label="CPU" value={data.hardware.cpu} />
            <DataRow label="Memory" value={`${formatMb(data.hardware.ramFreeMb)} free of ${formatMb(data.hardware.ramTotalMb)}`} mono />
          </div>
        </Panel>

        <Panel title="Local paths" description="CLI data used by the desktop app.">
          <div className="path-list">
            {[
              ["Data directory", data.paths.dataDir],
              ["Model directory", data.paths.modelDir],
              ["Worker config", data.paths.workerConfig],
              ["Worker log", data.paths.workerLog]
            ].map(([label, value]) => (
              <div className="path-row" key={label}>
                <span className="path-row__key">{label}</span>
                <code>{value}</code>
                <CopyButton text={value} label="" className="copy-btn--icon" />
              </div>
            ))}
          </div>
        </Panel>

        <Panel title="How this app works">
          <div className="info-note">
            <ShieldCheck size={16} aria-hidden="true" />
            <p>
              RACoN Desktop bundles its own Node runtime and the RACoN CLI core. Commands run
              directly without a shell, and credentials stay in the CLI data directory rather than
              the web view.
            </p>
          </div>
        </Panel>
      </div>
    </div>
  );
}
