import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

type ButtonVariant = "default" | "primary" | "ghost" | "danger";
type ButtonSize = "sm" | "md";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: ReactNode;
  busy?: boolean;
}

export function Button({
  variant = "default",
  size = "md",
  icon,
  busy = false,
  children,
  className = "",
  disabled,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`btn btn--${variant} btn--${size}${className ? ` ${className}` : ""}`}
      disabled={disabled || busy}
      {...rest}
    >
      {busy ? <Loader2 size={14} className="spin" aria-hidden="true" /> : icon}
      {children ? <span>{children}</span> : null}
    </button>
  );
}

export function Badge({
  tone = "neutral",
  children,
  title,
}: {
  tone?: "neutral" | "ok" | "warn" | "danger" | "accent" | "muted";
  children: ReactNode;
  title?: string;
}) {
  return (
    <span className={`badge badge--${tone}`} title={title}>
      {children}
    </span>
  );
}

export function StatusDot({ tone = "neutral" }: { tone?: "ok" | "warn" | "danger" | "neutral" }) {
  return <span className={`status-dot status-dot--${tone}`} aria-hidden="true" />;
}

export function HeartbeatWave({
  active,
  tone = active ? "ok" : "neutral",
}: {
  active: boolean;
  tone?: "ok" | "warn" | "danger" | "neutral";
}) {
  const ecgPath =
    "M1 8.5h7l2.1-5.5 3.1 10.5 2.7-7 1.9 2h8.2l2.1-5.5 3.1 10.5 2.7-7 1.9 2H47";
  return (
    <span
      className={`hb-wave hb-wave--${tone}${active ? " is-beating" : ""}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 48 16" fill="none">
        {active ? (
          <>
            <path className="hb-wave__track" d={ecgPath} />
            <path className="hb-wave__pulse" d={ecgPath} />
          </>
        ) : (
          <path className="hb-wave__flat" d="M1 8.5h46" />
        )}
      </svg>
    </span>
  );
}

export function WifiStatusIcon({
  state,
}: {
  state: "connected" | "connecting" | "offline";
}) {
  return (
    <span className={`wifi-icon wifi-icon--${state}`} aria-hidden="true">
      <svg viewBox="0 0 20 16" fill="none">
        <path
          className="wifi-arc wifi-arc--3"
          d="M2.2 5.6a11.2 11.2 0 0 1 15.6 0"
        />
        <path
          className="wifi-arc wifi-arc--2"
          d="M5 8.5a7.2 7.2 0 0 1 10 0"
        />
        <path
          className="wifi-arc wifi-arc--1"
          d="M7.8 11.3a3.3 3.3 0 0 1 4.4 0"
        />
        <circle className="wifi-dot" cx="10" cy="13.8" r="1.25" fill="currentColor" />
        {state === "offline" ? (
          <path className="wifi-slash" d="M3.5 14 16.5 2" />
        ) : null}
      </svg>
    </span>
  );
}

export function Panel({
  title,
  description,
  actions,
  children,
  className = "",
}: {
  title?: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel${className ? ` ${className}` : ""}`}>
      {(title || actions) && (
        <header className="panel__head">
          <div>
            {title ? <h2 className="panel__title">{title}</h2> : null}
            {description ? <p className="panel__description">{description}</p> : null}
          </div>
          {actions ? <div className="panel__actions">{actions}</div> : null}
        </header>
      )}
      <div className="panel__body">{children}</div>
    </section>
  );
}

export function DataRow({
  label,
  value,
  mono = false,
  children,
}: {
  label: string;
  value?: ReactNode;
  mono?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="data-row">
      <div className="data-row__label">{label}</div>
      <div className={`data-row__value${mono ? " mono" : ""}`}>{children ?? value}</div>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <h3>{title}</h3>
      <p>{description}</p>
      {action ? <div className="empty-state__action">{action}</div> : null}
    </div>
  );
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back below */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand("copy");
    document.body.removeChild(area);
    return copied;
  } catch {
    return false;
  }
}

export function CopyButton({
  text,
  label = "Copy",
  className = "",
}: {
  text: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleCopy = useCallback(async () => {
    const ok = await copyText(text);
    if (ok) setCopied(true);
  }, [text]);

  return (
    <button
      type="button"
      className={`copy-btn${className ? ` ${className}` : ""}`}
      onClick={handleCopy}
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
    >
      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
}

export function ProgressBar({
  percent,
  label,
}: {
  percent: number;
  label?: string;
}) {
  const value = Math.max(0, Math.min(100, Number(percent || 0)));
  return (
    <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)}>
      <div className="progress__meta">
        <span>{label || "Working"}</span>
        <span className="mono">{value.toFixed(0)}%</span>
      </div>
      <div className="progress__track">
        <div className="progress__fill" style={{ width: `${value}%` }} />
      </div>
    </div>
  );
}
