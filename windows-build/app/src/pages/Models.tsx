import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  RefreshCw,
  Search,
  Trash2,
  Upload
} from "lucide-react";
import type { BootstrapData, CatalogData, CatalogModel, Notify } from "../types";
import {
  chooseGgufFile,
  formatBytes,
  importModel,
  loadCatalogData,
  pullModel,
  removeModel,
  setServingModels
} from "../api";
import { Badge, Button, CopyButton, EmptyState, Panel, ProgressBar } from "../ui";

type Filter = "all" | "low" | "medium" | "high" | "voice" | "installed";

interface ModelsProps {
  data: BootstrapData;
  refresh: (silent?: boolean) => Promise<void>;
  notify: Notify;
}

function tierInfo(model: CatalogModel): { label: string; tone: "ok" | "accent" | "warn" | "muted" } {
  if (model.voice) return { label: "Voice", tone: "muted" };
  if (model.hardwareTier === "cpu") return { label: "Low", tone: "ok" };
  if (model.hardwareTier === "high_gpu") return { label: "High", tone: "warn" };
  return { label: "Medium", tone: "accent" };
}

export function Models({ data, refresh, notify }: ModelsProps) {
  const [catalog, setCatalog] = useState<CatalogData | null>(null);
  const [loading, setLoading] = useState(true);
  const [catalogError, setCatalogError] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [selectedId, setSelectedId] = useState("");
  const [pullingId, setPullingId] = useState("");
  const [progress, setProgress] = useState<{ percent: number; label: string } | null>(null);
  const [hfToken, setHfToken] = useState("");
  const [importing, setImporting] = useState(false);
  const [busyRemoveId, setBusyRemoveId] = useState("");
  const [confirmRemoveId, setConfirmRemoveId] = useState("");
  const [servingDraft, setServingDraft] = useState<string[]>([]);
  const [savingServing, setSavingServing] = useState(false);
  const [actionMessage, setActionMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const result = await loadCatalogData();
        setCatalog(result);
        setCatalogError("");
        setSelectedId(previous => {
          if (previous && result.models.some(model => model.id === previous)) return previous;
          const ordered = [...result.models].sort(
            (left, right) =>
              Number(right.preferred) - Number(left.preferred) || left.name.localeCompare(right.name)
          );
          return ordered[0]?.id || "";
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setCatalogError(message);
        if (!silent) notify(message, "error");
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [notify]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const localOptions = useMemo(() => {
    const out: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    const add = (id: string, label: string) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push({ id, label });
    };
    data.worker.models.forEach(model => add(model.id, `${model.id} · GGUF`));
    data.worker.ollamaModels.forEach(id => add(id, `${id} · Ollama`));
    data.worker.voiceModels.forEach(model =>
      add(model.id, `${model.id} · ${model.voiceKind === "stt" ? "STT" : "TTS"}`)
    );
    return out;
  }, [data.worker]);

  const servingSignature = `${data.worker.serving.join("\u0001")}::${localOptions.map(option => option.id).join("\u0001")}`;
  useEffect(() => {
    setServingDraft(
      data.worker.serving.length ? [...data.worker.serving] : localOptions.map(option => option.id)
    );
  }, [servingSignature]);

  const models = catalog?.models || [];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...models]
      .filter(model => {
        if (filter === "voice" && !model.voice) return false;
        if (filter !== "voice" && filter !== "all" && filter !== "installed" && model.voice) return false;
        if (filter === "installed" && !model.installed) return false;
        if (filter === "low" && model.hardwareTier !== "cpu") return false;
        if (filter === "medium" && !["low_gpu", "medium_gpu"].includes(model.hardwareTier)) return false;
        if (filter === "high" && model.hardwareTier !== "high_gpu") return false;
        if (!q) return true;
        return `${model.name} ${model.id} ${model.params} ${model.family} ${model.hardwareTier}`
          .toLowerCase()
          .includes(q);
      })
      .sort((left, right) => Number(right.preferred) - Number(left.preferred) || left.name.localeCompare(right.name));
  }, [models, filter, query]);

  const selected = models.find(model => model.id === selectedId) || null;
  const installedCount = models.filter(model => model.installed).length;
  const servingCount = data.worker.serving.length;

  function canRemove(model: CatalogModel): boolean {
    if (data.worker.voiceModels.some(item => item.id === model.id)) return true;
    return data.worker.models.some(
      item => item.id === model.id || (model.filename && item.filename === model.filename)
    );
  }

  function toggleServing(id: string) {
    setServingDraft(previous =>
      previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id]
    );
  }

  async function applyServing(auto = false) {
    if (savingServing) return;
    setSavingServing(true);
    setActionMessage(null);
    try {
      const selectedModels = auto ? [] : servingDraft;
      const result = await setServingModels(selectedModels);
      const text = selectedModels.length
        ? `Serving selection saved: ${result.serving.join(", ")}`
        : "Serving selection set to automatic (all local models).";
      setActionMessage({ tone: "ok", text });
      notify(text, "success");
      await Promise.all([refresh(true), load(true)]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setActionMessage({ tone: "error", text: message });
      notify(message, "error");
    } finally {
      setSavingServing(false);
    }
  }

  async function handlePull(model: CatalogModel) {
    if (pullingId) return;
    setPullingId(model.id);
    setProgress({ percent: 0, label: `Starting download for ${model.id}` });
    setActionMessage(null);
    try {
      const result = await pullModel(model.id, hfToken.trim() || undefined, {
        onLine: line => {
          if (line.event === "progress") {
            setProgress({
              percent: Number(line.percent || 0),
              label: String(line.label || line.status || model.id)
            });
          } else if (line.event === "status" && line.message) {
            setProgress(previous => ({
              percent: previous?.percent || 0,
              label: String(line.message)
            }));
          }
        }
      });
      const baseText = result.serving.length
        ? `Installed ${result.modelId} and updated serving selection.`
        : `Installed ${result.modelId}; it is available in automatic serving mode.`;
      const runtimeFailed = Boolean(result.llamaRuntimeError);
      const text = runtimeFailed
        ? `${baseText} Built-in llama.cpp runtime failed: ${result.llamaRuntimeError}`
        : `${baseText}${result.llamaRuntime?.installed ? " Built-in llama.cpp runtime installed." : ""}`;
      setActionMessage({ tone: runtimeFailed ? "error" : "ok", text });
      notify(text, runtimeFailed ? "error" : "success");
      if (result.restart?.attempted && !result.restart.ok) {
        notify(result.restart.message, "error");
      }
      setHfToken("");
      await Promise.all([load(true), refresh(true)]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setActionMessage({ tone: "error", text: message });
      notify(message, "error");
    } finally {
      setPullingId("");
      setProgress(null);
    }
  }

  async function handleRemove(model: CatalogModel) {
    if (confirmRemoveId !== model.id) {
      setConfirmRemoveId(model.id);
      return;
    }
    if (busyRemoveId) return;
    setBusyRemoveId(model.id);
    setActionMessage(null);
    try {
      await removeModel(model.id);
      setConfirmRemoveId("");
      const text = `Removed ${model.id}.`;
      setActionMessage({ tone: "ok", text });
      notify(text, "success");
      await Promise.all([load(true), refresh(true)]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setActionMessage({ tone: "error", text: message });
      notify(message, "error");
    } finally {
      setBusyRemoveId("");
    }
  }

  async function handleImport() {
    if (importing || pullingId) return;
    setActionMessage(null);
    try {
      const path = await chooseGgufFile();
      if (!path) return;
      setImporting(true);
      const result = await importModel(path);
      const runtimeFailed = Boolean(result.llamaRuntimeError);
      const text = runtimeFailed
        ? `Imported ${result.id}, but built-in llama.cpp runtime failed: ${result.llamaRuntimeError}`
        : `Imported ${result.id} into the local model directory.${result.llamaRuntime?.installed ? " Built-in llama.cpp runtime installed." : ""}`;
      setActionMessage({ tone: runtimeFailed ? "error" : "ok", text });
      notify(text, runtimeFailed ? "error" : "success");
      await Promise.all([load(true), refresh(true)]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setActionMessage({ tone: "error", text: message });
      notify(message, "error");
    } finally {
      setImporting(false);
    }
  }

  const filterTabs: Array<{ key: Filter; label: string }> = [
    { key: "all", label: "All" },
    { key: "low", label: "Low" },
    { key: "medium", label: "Medium" },
    { key: "high", label: "High" },
    { key: "voice", label: "Voice" },
    { key: "installed", label: "Installed" }
  ];

  return (
    <div className="page-stack">
      {catalog?.connection && !catalog.connection.connected ? (
        <div className="banner banner--warn" role="status">
          <div>
            <strong>Catalog is showing the built-in fallback.</strong>{" "}
            {catalog.connection.error || "Connect to the RACoN server to load the live catalog."}
          </div>
          <Button size="sm" onClick={() => void load()}>Retry</Button>
        </div>
      ) : null}

      <div className="page-toolbar">
        <label className="search-field search-field--grow">
          <Search size={14} aria-hidden="true" />
          <span className="sr-only">Search models</span>
          <input
            type="search"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="Search by model, family, parameter size..."
          />
        </label>
        <div className="segmented" role="tablist" aria-label="Model tier filter">
          {filterTabs.map(tab => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={filter === tab.key}
              className={`segmented__item${filter === tab.key ? " is-active" : ""}`}
              onClick={() => setFilter(tab.key)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="button-row">
          <Button size="sm" icon={<Upload size={14} />} busy={importing} disabled={Boolean(pullingId)} onClick={handleImport}>
            Import GGUF
          </Button>
          <Button size="sm" icon={<RefreshCw size={14} />} busy={loading} onClick={() => void load()}>
            Refresh
          </Button>
        </div>
      </div>

      <div className="toolbar-summary">
        <span>
          {models.length} catalog entries · {installedCount} installed ·{" "}
          {servingCount ? `${servingCount} selected for serving` : "serving auto (all local)"}
        </span>
        {catalog?.source ? <span className="mono">source: {catalog.source}</span> : null}
      </div>

      {pullingId && progress ? (
        <ProgressBar percent={progress.percent} label={`${pullingId} · ${progress.label}`} />
      ) : null}
      {actionMessage ? (
        <div className={`inline-result ${actionMessage.tone === "ok" ? "inline-result--ok" : "inline-result--error"}`} role="status">
          {actionMessage.tone === "ok" ? <CheckCircle2 size={15} aria-hidden="true" /> : <AlertTriangle size={15} aria-hidden="true" />}
          <span>{actionMessage.text}</span>
        </div>
      ) : null}

      <div className="models-layout">
        <Panel className="models-table-panel">
          {loading && !catalog ? (
            <div className="skeleton-list" aria-label="Loading model catalog">
              <div className="skeleton-row" />
              <div className="skeleton-row" />
              <div className="skeleton-row" />
              <div className="skeleton-row" />
            </div>
          ) : catalogError && !catalog ? (
            <EmptyState
              title="Could not load the model catalog"
              description={catalogError}
              action={<Button variant="primary" onClick={() => void load()}>Retry</Button>}
            />
          ) : filtered.length ? (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Model</th>
                    <th scope="col">Tier</th>
                    <th scope="col">Parameters</th>
                    <th scope="col">Size</th>
                    <th scope="col">State</th>
                    <th scope="col" className="cell-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(model => {
                    const tier = tierInfo(model);
                    const isSelected = selectedId === model.id;
                    return (
                      <tr key={model.id} className={isSelected ? "is-selected" : ""}>
                        <td>
                          <button
                            type="button"
                            className="model-name-btn"
                            onClick={() => setSelectedId(model.id)}
                            aria-pressed={isSelected}
                          >
                            <span className="model-name-btn__title">{model.name}</span>
                            <code className="model-name-btn__id">{model.id}</code>
                          </button>
                          <div className="model-tags">
                            {model.preferred ? <Badge tone="accent">recommended</Badge> : null}
                            {model.voice ? <Badge tone="muted">voice</Badge> : null}
                            {model.requiresAuth && !model.installed ? <Badge tone="warn">HF token</Badge> : null}
                          </div>
                        </td>
                        <td>
                          <Badge tone={tier.tone}>{tier.label}</Badge>
                        </td>
                        <td className="mono">
                          {model.params || "-"}
                          <span className="cell-sub">{model.quantization || model.runtime}</span>
                        </td>
                        <td className="mono cell-nowrap">{formatBytes(model.sizeBytes)}</td>
                        <td>
                          <div className="state-stack">
                            <Badge tone={model.installed ? "ok" : "neutral"}>
                              {model.installed ? "Installed" : "Available"}
                            </Badge>
                            {model.serving ? <Badge tone="accent">Serving</Badge> : null}
                          </div>
                        </td>
                        <td className="cell-actions">
                          {model.installed ? (
                            !canRemove(model) ? (
                              <span className="muted mono cell-note">Ollama</span>
                            ) : confirmRemoveId === model.id ? (
                              <div className="confirm-inline">
                                <Button
                                  size="sm"
                                  variant="danger"
                                  busy={busyRemoveId === model.id}
                                  onClick={() => void handleRemove(model)}
                                >
                                  Confirm
                                </Button>
                                <Button size="sm" variant="ghost" onClick={() => setConfirmRemoveId("")}>
                                  Cancel
                                </Button>
                              </div>
                            ) : (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={<Trash2 size={14} />}
                                disabled={Boolean(pullingId) || Boolean(busyRemoveId)}
                                onClick={() => void handleRemove(model)}
                              >
                                Remove
                              </Button>
                            )
                          ) : (
                            <Button
                              size="sm"
                              variant="primary"
                              icon={<Download size={14} />}
                              busy={pullingId === model.id}
                              disabled={Boolean(pullingId) || importing}
                              onClick={() => void handlePull(model)}
                            >
                              Pull
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              title="No models match this filter"
              description="Clear the search or switch to a different tier filter."
              action={
                <Button
                  size="sm"
                  onClick={() => {
                    setQuery("");
                    setFilter("all");
                  }}
                >
                  Show all models
                </Button>
              }
            />
          )}
        </Panel>

        <aside className="models-aside">
          <Panel title="Model details">
            {selected ? (
              <div className="model-detail">
                <div className="model-detail__head">
                  <div>
                    <h3>{selected.name}</h3>
                    <code>{selected.id}</code>
                  </div>
                  <CopyButton text={selected.id} label="" className="copy-btn--icon" />
                </div>
                <p className="model-detail__description">{selected.description || "No description available."}</p>
                <div className="detail-grid">
                  <div><span>Tier</span><strong><Badge tone={tierInfo(selected).tone}>{tierInfo(selected).label}</Badge></strong></div>
                  <div><span>Runtime</span><strong className="mono">{selected.runtime || "-"}</strong></div>
                  <div><span>Parameters</span><strong className="mono">{selected.params || "Not specified"}</strong></div>
                  <div><span>Quantization</span><strong className="mono">{selected.quantization || "Default"}</strong></div>
                  <div><span>Size</span><strong className="mono">{formatBytes(selected.sizeBytes)}</strong></div>
                  <div><span>License</span><strong>{selected.license || "Not specified"}</strong></div>
                  {selected.activeParams != null ? (
                    <div><span>Active parameters</span><strong className="mono">{selected.activeParams}B</strong></div>
                  ) : null}
                  {selected.thinkingDefault != null ? (
                    <div><span>Thinking default</span><strong>{selected.thinkingDefault ? "On" : "Off"}</strong></div>
                  ) : null}
                  <div><span>Multi-modal</span><strong>{selected.multimodal ? "Yes" : "No"}</strong></div>
                  <div><span>Source</span><strong>{selected.source || "-"}</strong></div>
                </div>
                {selected.filename ? (
                  <div className="model-file">
                    <span>File</span>
                    <code>{selected.filename}</code>
                  </div>
                ) : null}
                {selected.requiresAuth && !selected.installed ? (
                  <div className="form-field model-token-field">
                    <label htmlFor="model-hf-token">Hugging Face read token</label>
                    <input
                      id="model-hf-token"
                      type="password"
                      value={hfToken}
                      onChange={event => setHfToken(event.target.value)}
                      placeholder="hf_..."
                      spellCheck={false}
                      autoComplete="off"
                      disabled={Boolean(pullingId)}
                    />
                    <p className="field-help">
                      This model is gated. Accept its license on Hugging Face first; the token is passed
                      to the download only and is not saved.
                    </p>
                  </div>
                ) : null}
                <div className="button-row">
                  {selected.installed ? (
                    !canRemove(selected) ? (
                      <span className="muted">Installed and managed by Ollama.</span>
                    ) : confirmRemoveId === selected.id ? (
                      <>
                        <Button variant="danger" size="sm" busy={busyRemoveId === selected.id} onClick={() => void handleRemove(selected)}>
                          Confirm remove
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setConfirmRemoveId("")}>
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="danger"
                        size="sm"
                        icon={<Trash2 size={14} />}
                        disabled={Boolean(pullingId) || Boolean(busyRemoveId)}
                        onClick={() => void handleRemove(selected)}
                      >
                        Remove local model
                      </Button>
                    )
                  ) : (
                    <Button
                      variant="primary"
                      icon={<Download size={14} />}
                      busy={pullingId === selected.id}
                      disabled={Boolean(pullingId) || importing}
                      onClick={() => void handlePull(selected)}
                    >
                      Pull model
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <EmptyState title="Select a model" description="Choose a row in the catalog to inspect its details and actions." />
            )}
          </Panel>

          <Panel title="Serving selection" description="Models this worker advertises.">
            {localOptions.length ? (
              <>
                <div className="serving-list">
                  {localOptions.map(option => (
                    <label className="serving-row" key={option.id}>
                      <input
                        type="checkbox"
                        checked={servingDraft.includes(option.id)}
                        onChange={() => toggleServing(option.id)}
                        disabled={savingServing}
                      />
                      <span className="serving-row__label">{option.label}</span>
                    </label>
                  ))}
                </div>
                <p className="field-help">
                  Unchecked all and apply to return to automatic mode, or use the auto button below.
                  Applying restarts the worker service when it is installed.
                </p>
                <div className="button-row">
                  <Button
                    size="sm"
                    variant="primary"
                    busy={savingServing}
                    disabled={Boolean(pullingId)}
                    onClick={() => void applyServing(false)}
                  >
                    Apply selection
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={savingServing || Boolean(pullingId)}
                    onClick={() => void applyServing(true)}
                  >
                    Auto (all)
                  </Button>
                </div>
              </>
            ) : (
              <p className="muted">No local models yet. Pull a model from the catalog to configure serving.</p>
            )}
          </Panel>
        </aside>
      </div>
    </div>
  );
}
