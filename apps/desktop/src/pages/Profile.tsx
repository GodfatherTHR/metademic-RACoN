import { useState } from "react";
import {
  CheckCircle2,
  KeyRound,
  Laptop,
  LogIn,
  LogOut,
  RefreshCw,
  Settings2,
  Shield,
  UserRound,
} from "lucide-react";
import type { BootstrapData, Notify, Page } from "../types";
import { logoutApiKey } from "../api";
import { Badge, Button, DataRow, Panel } from "../ui";

interface ProfileProps {
  data: BootstrapData;
  refresh: (silent?: boolean) => Promise<void>;
  notify: Notify;
  navigate: (page: Page) => void;
  onGoogleSignIn: () => void;
  googleAuthBusy?: boolean;
}

export function Profile({
  data,
  refresh,
  notify,
  navigate,
  onGoogleSignIn,
  googleAuthBusy = false,
}: ProfileProps) {
  const [loggingOut, setLoggingOut] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const account = data.account || null;
  const signedIn = Boolean(account?.user?.email);
  const cliAuth = data.credentials.find(file => file.name === "cli-auth.json");
  const displayName = account?.user?.display_name || account?.user?.email || "Not signed in";
  const initial = (account?.user?.display_name || account?.user?.email || "R").slice(0, 1).toUpperCase();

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
    <div className="page-stack">
      <div className="profile-banner">
        <div className="profile-banner__avatar" aria-hidden="true">
          {account?.user?.avatar_url ? (
            <img src={account.user.avatar_url} alt="" />
          ) : signedIn ? (
            <span>{initial}</span>
          ) : (
            <UserRound size={28} />
          )}
        </div>
        <div className="profile-banner__info">
          <div className="profile-banner__top">
            <h2>{displayName}</h2>
            <Badge tone={signedIn ? "ok" : "neutral"}>
              {signedIn ? "Google linked" : "Guest / Local"}
            </Badge>
          </div>
          <p className="profile-banner__email">
            {signedIn
              ? account?.user?.email
              : "Sign in with Google to link this PC and manage your RACoN identity."}
          </p>
          <div className="profile-banner__actions">
            {signedIn ? (
              <>
                <Button
                  size="sm"
                  icon={<RefreshCw size={14} />}
                  busy={googleAuthBusy}
                  onClick={onGoogleSignIn}
                >
                  Switch account
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<LogOut size={14} />}
                  busy={loggingOut}
                  onClick={handleLogout}
                >
                  Sign out
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<LogIn size={14} />}
                  busy={googleAuthBusy}
                  onClick={onGoogleSignIn}
                >
                  Sign in with Google
                </Button>
                {cliAuth?.present ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<LogOut size={14} />}
                    busy={loggingOut}
                    onClick={handleLogout}
                  >
                    Sign out saved key
                  </Button>
                ) : null}
              </>
            )}
            <Button
              size="sm"
              variant="ghost"
              icon={<Settings2 size={14} />}
              onClick={() => navigate("settings")}
            >
              Connection settings
            </Button>
          </div>
        </div>
      </div>

      {message ? (
        <div
          className={`inline-result ${message.tone === "ok" ? "inline-result--ok" : "inline-result--error"}`}
          role="status"
        >
          {message.text}
        </div>
      ) : null}

      <div className="two-column">
        <Panel
          title="Account identity"
          description="Authentication profile synced with the RACoN coordinator."
          actions={
            <Badge tone={signedIn ? "ok" : "neutral"}>
              {signedIn ? "Verified" : "Unlinked"}
            </Badge>
          }
        >
          {signedIn && account ? (
            <div className="data-list">
              <DataRow label="Display name" value={account.user.display_name || "-"} />
              <DataRow label="Email" value={account.user.email} mono />
              <DataRow label="Provider" value={account.provider === "google" ? "Google OAuth" : account.provider} />
              <DataRow label="Server" value={account.base || data.connection.base} mono />
              <DataRow
                label="Signed in"
                value={account.signed_at ? new Date(account.signed_at).toLocaleString() : "-"}
              />
            </div>
          ) : (
            <div className="info-note">
              <Shield size={16} aria-hidden="true" />
              <p>
                Signing in with Google issues an account-bound inference key for this PC and
                associates your local worker node with your profile.
              </p>
            </div>
          )}
        </Panel>

        <Panel
          title="Linked device"
          description="Hardware and client registration for this desktop session."
          actions={
            account?.device?.id ? (
              <Badge tone="ok">
                <CheckCircle2 size={12} /> Registered
              </Badge>
            ) : (
              <Badge tone="neutral">
                <Laptop size={12} /> Local PC
              </Badge>
            )
          }
        >
          <div className="data-list">
            <DataRow label="Device name" value={account?.device?.name || "This computer"} />
            <DataRow label="Device ID" value={account?.device?.id || "-"} mono />
            <DataRow
              label="Platform"
              value={
                account?.device?.platform
                  ? `${account.device.platform}${account.device.app_version ? ` · v${account.device.app_version}` : ""}`
                  : `${data.hardware.os} · ${data.hardware.arch}`
              }
              mono
            />
            <DataRow label="Worker node" value={data.worker.status.node_id || "not enrolled"} mono />
            <DataRow label="Key mode">
              {cliAuth?.present ? (
                <Badge tone="ok">
                  <KeyRound size={12} /> Active key stored
                </Badge>
              ) : (
                <span className="muted">No saved key</span>
              )}
            </DataRow>
          </div>
        </Panel>
      </div>
    </div>
  );
}
