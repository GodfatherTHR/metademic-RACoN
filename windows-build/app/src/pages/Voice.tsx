import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Mic, RefreshCw, Square } from "lucide-react";
import type { BootstrapData, Notify, VoiceStatusData } from "../types";
import { loadVoiceStatus, runVoiceSetup } from "../api";
import { formatBytes } from "../api";
import { Badge, Button, CopyButton, DataRow, Panel, ProgressBar } from "../ui";

interface VoiceProps {
  data: BootstrapData;
  refresh: (silent?: boolean) => Promise<void>;
  notify: Notify;
}

export function Voice({ data, refresh, notify }: VoiceProps) {
  const [status, setStatus] = useState<VoiceStatusData>(data.voice);
  const [token, setToken] = useState("");
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [progress, setProgress] = useState<{ percent: number; label: string } | null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setStatus(data.voice);
  }, [data.voice]);

  async function refreshStatus() {
    if (loadingStatus) return;
    setLoadingStatus(true);
    try {
      const fresh = await loadVoiceStatus();
      setStatus(fresh);
      await refresh(true);
    } catch (caught) {
      notify(caught instanceof Error ? caught.message : String(caught), "error");
    } finally {
      setLoadingStatus(false);
    }
  }

  async function startSetup(event: React.FormEvent) {
    event.preventDefault();
    if (running) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setError("");
    setResult(null);
    setLog([]);
    setProgress(null);
    try {
      const response = await runVoiceSetup(token.trim() || undefined, {
        signal: controller.signal,
        onLine: line => {
          if (line.event === "status" && line.message) {
            setLog(previous => [...previous.slice(-40), String(line.message)]);
          } else if (line.event === "progress") {
            setProgress({
              percent: Number(line.percent || 0),
              label: String(line.label || line.status || "Downloading model"),
            });
          } else if (line.event === "stderr" && line.message) {
            setLog(previous => [...previous.slice(-40), String(line.message)]);
          }
        }
      });
      const missing = response.missing || [];
      if (missing.length) {
        const text = `Voice setup finished with missing models: ${missing.join(", ")}.`;
        setResult({ ok: false, text });
        notify(text, "error");
      } else {
        const text = `Voice runtime ready. Installed: ${response.installed.join(", ") || "none"}.`;
        setResult({ ok: true, text });
        notify("Voice setup complete.", "success");
      }
      setToken("");
      const fresh = await loadVoiceStatus();
      setStatus(fresh);
      await refresh(true);
    } catch (caught) {
      if (controller.signal.aborted) {
        setResult({ ok: false, text: "Voice setup cancelled." });
      } else {
        const text = caught instanceof Error ? caught.message : String(caught);
        setError(text);
        notify(text, "error");
      }
    } finally {
      setRunning(false);
      setProgress(null);
      abortRef.current = null;
    }
  }

  function cancelSetup() {
    abortRef.current?.abort();
  }

  const runtime = status.runtime;
  const installedIds = new Set(status.models.map(model => model.id));

  return (
    <div className="two-column">
      <div className="page-stack">
        <Panel
          title="Voice runtime"
          description="Local STT and TTS models served by this computer."
          actions={
            <Button size="sm" icon={<RefreshCw size={14} />} busy={loadingStatus} onClick={refreshStatus}>
              Refresh
            </Button>
          }
        >
          <div className="data-list">
            <DataRow label="Runtime">
              <Badge tone={runtime.installed ? "ok" : "warn"}>
                {runtime.installed ? "Installed" : "Not installed"}
              </Badge>
            </DataRow>
            <DataRow label="Python environment">
              <Badge tone={runtime.managed ? "accent" : "neutral"}>
                {runtime.managed ? "Built-in portable Python" : "System Python"}
              </Badge>
            </DataRow>
            <DataRow label="Interpreter">
              <div className="inline-copy">
                <code>{runtime.python}</code>
                <CopyButton text={runtime.python} label="Copy" />
              </div>
            </DataRow>
            <DataRow label="Environment directory">
              <div className="inline-copy">
                <code>{runtime.venv}</code>
                <CopyButton text={runtime.venv} label="Copy" />
              </div>
            </DataRow>
            <DataRow label="Hugging Face token">
              <Badge tone={status.envTokenConfigured ? "ok" : "neutral"}>
                {status.envTokenConfigured ? "Configured in environment" : "Not set in environment"}
              </Badge>
            </DataRow>
          </div>
        </Panel>

        <Panel title="Voice models" description="STT runs on recording input; TTS reads replies aloud.">
          <div className="voice-model-list">
            {status.specs.map(spec => {
              const model = status.models.find(item => item.id === spec.id);
              const installed = installedIds.has(spec.id);
              return (
                <div className="voice-model-row" key={spec.id}>
                  <div className="voice-model-row__main">
                    <div className="voice-model-row__title">
                      <strong>{spec.label}</strong>
                      <Badge tone={spec.voiceKind === "stt" ? "accent" : "muted"}>
                        {spec.voiceKind.toUpperCase()}
                      </Badge>
                    </div>
                    <code className="voice-model-row__id">{spec.id}</code>
                    {model?.directory ? <span className="muted mono">{model.directory}</span> : null}
                  </div>
                  <div className="voice-model-row__side">
                    {model?.sizeBytes ? <span className="mono">{formatBytes(model.sizeBytes)}</span> : null}
                    <Badge tone={installed ? "ok" : "neutral"}>{installed ? "Installed" : "Missing"}</Badge>
                  </div>
                </div>
              );
            })}
          </div>
        </Panel>
      </div>

      <div className="page-stack">
        <Panel
          title="One-command voice setup"
          description="Installs portable Python, packages, both voice models, adds them to serving, and restarts the worker."
        >
          <form className="form-stack" onSubmit={startSetup}>
            <div className="form-field">
              <label htmlFor="voice-hf-token">Hugging Face read token (optional)</label>
              <input
                id="voice-hf-token"
                type="password"
                value={token}
                onChange={event => setToken(event.target.value)}
                placeholder={status.envTokenConfigured ? "Using HF_TOKEN from environment" : "hf_..."}
                spellCheck={false}
                autoComplete="off"
                disabled={running}
              />
              <p className="field-help">
                Required only for the gated NeuTTS Mini 1 download. Accept the license at
                huggingface.co/neuphonic/neutts-mini-1 first. The token is passed to this setup
                run only and is not saved by the app. NeuTTS CPU inference requires AVX2 on Intel/AMD.
              </p>
            </div>
            <div className="button-row">
              <Button type="submit" variant="primary" icon={<Mic size={14} />} busy={running} disabled={running}>
                Run voice setup
              </Button>
              {running ? (
                <Button variant="ghost" icon={<Square size={14} />} onClick={cancelSetup}>
                  Cancel
                </Button>
              ) : null}
            </div>
          </form>

          {progress ? <ProgressBar percent={progress.percent} label={progress.label} /> : null}

          {error ? (
            <div className="inline-result inline-result--error" role="alert">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{error}</span>
            </div>
          ) : null}
          {result ? (
            <div className={`inline-result ${result.ok ? "inline-result--ok" : "inline-result--error"}`} role="status">
              {result.ok ? <CheckCircle2 size={15} aria-hidden="true" /> : <AlertTriangle size={15} aria-hidden="true" />}
              <span>{result.text}</span>
            </div>
          ) : null}

          {log.length ? (
            <div className="setup-log" role="log" aria-label="Voice setup log">
              {log.map((line, index) => (
                <div className="setup-log__line" key={`${index}-${line.slice(0, 30)}`}>
                  <span>{line}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted setup-placeholder">
              Setup progress appears here. Existing models and the Python environment are reused on repeat runs.
            </p>
          )}
        </Panel>

        <Panel title="Setup notes">
          <ul className="note-list">
            <li><code>faster-whisper-small</code> is public and downloads without a token.</li>
            <li><code>neutts-mini-1</code> is gated on Hugging Face and needs an accepted license and read token.</li>
            <li>Voice setup runs in a portable Python environment inside the RACoN data directory, so no system Python install is required.</li>
            <li>After setup, the worker advertises <code>voice_stt</code> and <code>voice_tts</code> when those models are selected for serving.</li>
          </ul>
        </Panel>
      </div>
    </div>
  );
}
