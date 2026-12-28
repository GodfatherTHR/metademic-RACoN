import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  ShieldCheck,
  X
} from "lucide-react";
import type { GoogleAuthPollResult, GoogleAuthStart, Notify } from "./types";
import { openAuthUrl, pollGoogleAuth, startGoogleAuth } from "./api";
import { Button } from "./ui";

type Phase = "starting" | "waiting" | "finishing" | "approved" | "error";

interface GoogleAuthDialogProps {
  url: string;
  notify: Notify;
  onClose: () => void;
  onSignedIn: (result: GoogleAuthPollResult) => Promise<void> | void;
}

export function GoogleAuthDialog({ url, notify, onClose, onSignedIn }: GoogleAuthDialogProps) {
  const [phase, setPhase] = useState<Phase>("starting");
  const [session, setSession] = useState<GoogleAuthStart | null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState<GoogleAuthPollResult | null>(null);
  const mountedRef = useRef(true);
  const pollingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const begin = useCallback(async () => {
    setPhase("starting");
    setError("");
    setResult(null);
    setSession(null);
    try {
      const started = await startGoogleAuth(url);
      if (!mountedRef.current) return;
      setSession(started);
      setPhase("waiting");
    } catch (caught) {
      if (!mountedRef.current) return;
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
      setPhase("error");
    }
  }, [url]);

  useEffect(() => {
    void begin();
  }, [begin]);

  const finish = useCallback(
    async (approved: GoogleAuthPollResult) => {
      if (!mountedRef.current) return;
      setResult(approved);
      setPhase("approved");
      try {
        await onSignedIn(approved);
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        notify(message, "error");
      }
    },
    [notify, onSignedIn]
  );

  useEffect(() => {
    if (phase !== "waiting" || !session) return;
    let cancelled = false;
    const expiresAt = Date.now() + Math.max(30, session.expires_in || 600) * 1000;
    const timer = window.setInterval(async () => {
      if (cancelled || pollingRef.current) return;
      if (Date.now() > expiresAt) {
        window.clearInterval(timer);
        if (!mountedRef.current) return;
        setError("This sign-in request expired. Start again to get a new code.");
        setPhase("error");
        return;
      }
      pollingRef.current = true;
      try {
        const next = await pollGoogleAuth(session.device_code, session.base);
        if (cancelled || !mountedRef.current) return;
        if (next.status === "approved") {
          window.clearInterval(timer);
          setPhase("finishing");
          await finish(next);
        } else if (next.status === "expired") {
          window.clearInterval(timer);
          setError("This sign-in request expired. Start again to get a new code.");
          setPhase("error");
        } else if (next.status === "consumed") {
          window.clearInterval(timer);
          setError("This sign-in request was already used. Start again in the app.");
          setPhase("error");
        }
      } catch (caught) {
        if (cancelled || !mountedRef.current) return;
        const message = caught instanceof Error ? caught.message : String(caught);
        window.clearInterval(timer);
        setError(message);
        setPhase("error");
      } finally {
        pollingRef.current = false;
      }
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [phase, session, finish]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const userCode = session?.user_code
    ? session.user_code.replace(/^(.{4})(.{4})$/, "$1-$2")
    : "";

  async function reopen() {
    if (!session) return;
    try {
      await openAuthUrl(session.verification_url);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      notify(message, "error");
    }
  }

  return (
    <div
      className="auth-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="auth-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="google-auth-title"
      >
        <button type="button" className="auth-modal__close" aria-label="Close sign-in" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>

        <div className="auth-modal__icon" aria-hidden="true">
          {phase === "approved" ? <CheckCircle2 size={22} /> : <ShieldCheck size={22} />}
        </div>
        <h2 id="google-auth-title">
          {phase === "approved" ? "You are signed in" : "Sign in with Google"}
        </h2>

        {phase === "starting" ? (
          <div className="auth-modal__status" role="status">
            <Loader2 size={16} className="spin" aria-hidden="true" />
            <span>Starting secure sign-in...</span>
          </div>
        ) : null}

        {phase === "waiting" && session ? (
          <>
            <p className="auth-modal__lead">
              Finish signing in through your browser, then approve this computer on the RACoN
              page. This window updates automatically.
            </p>
            <div className="auth-modal__code" aria-label="Device code">
              <span>Device code</span>
              <strong className="mono">{userCode}</strong>
            </div>
            <div className="auth-modal__status" role="status">
              <Loader2 size={15} className="spin" aria-hidden="true" />
              <span>
                {session.opened
                  ? "Waiting for approval in your browser..."
                  : "Open the sign-in page to continue."}
              </span>
            </div>
            <div className="auth-modal__actions">
              <Button variant="primary" icon={<ExternalLink size={14} />} onClick={() => void reopen()}>
                Open browser again
              </Button>
              <Button variant="ghost" onClick={onClose}>
                Cancel
              </Button>
            </div>
            <p className="auth-modal__foot">
              Signing in creates a new API key for this computer and replaces any active key on the
              account.
            </p>
          </>
        ) : null}

        {phase === "finishing" ? (
          <div className="auth-modal__status" role="status">
            <Loader2 size={16} className="spin" aria-hidden="true" />
            <span>Authorized. Finishing setup on this computer...</span>
          </div>
        ) : null}

        {phase === "approved" && result?.user ? (
          <>
            <p className="auth-modal__lead">
              This computer is now linked to <strong>{result.user.email}</strong>. Its worker will
              re-enroll under your account.
            </p>
            <div className="auth-modal__actions">
              <Button variant="primary" onClick={onClose}>
                Done
              </Button>
            </div>
          </>
        ) : null}

        {phase === "error" ? (
          <>
            <div className="auth-modal__error" role="alert">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>{error || "Google sign-in failed."}</span>
            </div>
            <div className="auth-modal__actions">
              <Button variant="primary" onClick={() => void begin()}>
                Try again
              </Button>
              <Button variant="ghost" onClick={onClose}>
                Close
              </Button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
