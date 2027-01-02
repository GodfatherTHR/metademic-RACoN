import { useState } from "react";
import {
  Cpu,
  Download,
  FolderOpen,
  KeyRound,
  LogOut,
  Save,
  ShieldCheck,
  UserRound,
  Wifi,
} from "lucide-react";
import type { AppInfo, BootstrapData, Notify, Page } from "../types";
import { formatMb, logoutApiKey, saveApiKey } from "../api";
import { Badge, Button, CopyButton, DataRow, Panel, StatusDot } from "../ui";

type SettingsSection = "connection" | "credentials" | "system" | "about";

interface SettingsProps {
  data: BootstrapData;
  refresh: (silent?: boolean) => Promise<void>;
  notify: Notify;
  navigate: (page: Page) => void;
  appInfo?: AppInfo | null;
}

const SECTIONS: Array<{
  id: SettingsSection;
  label: string;
  description: string;
  icon: typeof Wifi;
}> = [
  {
    id: "connection",
    label: "Connection & API",
    description: "Coordinator URL & key",
    icon: Wifi,
  },
  {
    id: "credentials",
    label: "Stored credentials",
    description: "Resolved CLI auth files",
    icon: KeyRound,
  },
  {
    id: "system",
    label: "System & paths",
    description: "Hardware & local directories",
    icon: FolderOpen,
  },
  {
    id: "about",
    label: "About RACoN",
    description: "Architecture & shortcuts",
    icon: ShieldCheck,
  },
];

export function Settings({
  data,
  refresh,
  notify,
  navigate,
  appInfo = null,
}: SettingsProps) {
  const [section, setSection] = useState<SettingsSection>("connection");
  const [url, setUrl] = useState(data.connection.base || "https://racon.metademic.org");
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [saveMessage, setSaveMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const cliAuth = data.credentials.find(file => file.name === "cli-auth.json");
  const signedIn = Boolean(data.account?.user?.email);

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
    setSaveMessage(null);
    try {
      const result = await logoutApiKey();
      const detail = result.revoked
        ? "Signed out and revoked the account API key."
        : result.removed
          ? "Signed out and removed the saved API key."
          : "No saved sign-in was present.";
      setSaveMessage({ tone: "ok", text: detail });
      notify(detail, "success");
      await refresh(true);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      setSaveMessage({ tone: "error", text });
      notify(text, "error");
    } finally {
      setLoggingOut(false);
    }
  }

  return (
    <div className="settings-shell">
      <nav className="settings-nav" aria-label="Settings sections">
        {SECTIONS.map(item => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`settings-nav__item${active ? " is-active" : ""}`}
              onClick={() => setSection(item.id)}
            >
              <Icon size={16} aria-hidden="true" />
              <span className="settings-nav__text">
                <strong>{item.label}</strong>
                <small>{item.description}</small>
              </span>
            </button>
          );
        })}

        <div className="settings-nav__divider" />

        <button
          type="button"
          className="settings-nav__item"
          onClick={() => navigate("profile")}
        >
          <UserRound size={16} aria-hidden="true" />
          <span className="settings-nav__text">
            <strong>Account &amp; Profile</strong>
            <small>{signedIn ? data.account?.user.email : "Google sign-in"}</small>
          </span>
        </button>

        <button
          type="button"
          className="settings-nav__item"
          onClick={() => navigate("updates")}
        >
          <Download size={16} aria-hidden="true" />
          <span className="settings-nav__text">
            <strong>App Updates</strong>
            <small>v{appInfo?.version || data.version}</small>
          </span>
        </button>
      </nav>

      <div className="settings-pane">
        {section === "connection" ? (
          <Panel
            title="Connection & API key"
            description="Chat and catalog requests use these RACoN coordinator credentials."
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
                <div
                  className={`inline-result ${saveMessage.tone === "ok" ? "inline-result--ok" : "inline-result--error"}`}
                  role="status"
                >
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
        ) : null}

        {section === "credentials" ? (
          <Panel
            title="Stored credentials"
            description="Credential files resolved automatically by the RACoN CLI."
          >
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
              (<code>RACON_CLIENT_TOKEN</code>, <code>RACON_API_KEY</code>) remain supported. Signing
              out revokes the account key and removes <code>cli-auth.json</code> and{" "}
              <code>desktop-auth.json</code>.
            </p>
          </Panel>
        ) : null}

        {section === "system" ? (
          <div className="page-stack">
            <Panel
              title="Hardware & runtime"
              description="Bundled Node runtime and host hardware summary."
              actions={<Cpu size={16} className="muted" aria-hidden="true" />}
            >
              <div className="data-list">
                <DataRow label="App version" value={`RACoN Desktop ${appInfo?.version || data.version}`} mono />
                <DataRow label="Bundled Node" value={data.hardware.node} mono />
                <DataRow label="Platform" value={`${data.hardware.os} · ${data.hardware.arch}`} />
                <DataRow label="CPU" value={data.hardware.cpu} />
                <DataRow
                  label="Memory"
                  value={`${formatMb(data.hardware.ramFreeMb)} free of ${formatMb(data.hardware.ramTotalMb)}`}
                  mono
                />
              </div>
            </Panel>

            <Panel title="Local paths" description="CLI data directories used by the desktop app.">
              <div className="path-list">
                {[
                  ["Data directory", data.paths.dataDir],
                  ["Model directory", data.paths.modelDir],
                  ["Worker config", data.paths.workerConfig],
                  ["Worker log", data.paths.workerLog],
                ].map(([label, value]) => (
                  <div className="path-row" key={label}>
                    <span className="path-row__key">{label}</span>
                    <code>{value}</code>
                    <CopyButton text={value} label="" className="copy-btn--icon" />
                  </div>
                ))}
              </div>
            </Panel>
          </div>
        ) : null}

        {section === "about" ? (
          <Panel title="About RACoN Desktop" description="Security model and bundled runtime design.">
            <div className="info-note">
              <ShieldCheck size={16} aria-hidden="true" />
              <p>
                RACoN Desktop bundles its own Node runtime and the RACoN CLI core. Commands run
                directly without a shell, and credentials stay in the CLI data directory rather than
                the web view.
              </p>
            </div>
            <div className="panel__footer">
              <Button size="sm" icon={<UserRound size={14} />} onClick={() => navigate("profile")}>
                Open Profile
              </Button>
              <Button size="sm" icon={<Download size={14} />} onClick={() => navigate("updates")}>
                Check Updates
              </Button>
            </div>
          </Panel>
        ) : null}
      </div>
    </div>
  );
}
