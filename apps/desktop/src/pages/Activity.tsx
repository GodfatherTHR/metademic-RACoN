import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import type { BootstrapData, Notify } from "../types";
import { loadLogs } from "../api";
import { Button, CopyButton, EmptyState, Panel } from "../ui";

interface ActivityProps {
  data: BootstrapData;
  notify: Notify;
}

export function Activity({ data, notify }: ActivityProps) {
  const [lines, setLines] = useState<string[]>(data.logs || []);
  const [path, setPath] = useState(data.paths.workerLog);
  const [loading, setLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [query, setQuery] = useState("");
  const loadingRef = useRef(false);

  const load = useCallback(
    async (silent = false) => {
      if (loadingRef.current) return;
      loadingRef.current = true;
      if (!silent) setLoading(true);
      try {
        const result = await loadLogs(300);
        setLines(result.lines || []);
        setPath(result.path || data.paths.workerLog);
      } catch (error) {
        if (!silent) notify(error instanceof Error ? error.message : String(error), "error");
      } finally {
        loadingRef.current = false;
        if (!silent) setLoading(false);
      }
    },
    [data.paths.workerLog, notify]
  );

  useEffect(() => {
    load(true);
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") load(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, load]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return lines;
    return lines.filter(line => line.toLowerCase().includes(needle));
  }, [lines, query]);

  return (
    <div className="page-stack">
      <Panel
        title="Worker service log"
        description={path}
        actions={
          <>
            <Button size="sm" icon={<RefreshCw size={14} />} busy={loading} onClick={() => load()}>
              Refresh
            </Button>
            <CopyButton text={lines.join("\n")} label="Copy log" />
          </>
        }
      >
        <div className="toolbar">
          <label className="search-field">
            <Search size={14} aria-hidden="true" />
            <span className="sr-only">Filter log lines</span>
            <input
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="Filter log lines"
            />
          </label>
          <label className="check-field">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={event => setAutoRefresh(event.target.checked)}
            />
            <span>Auto refresh every 5s</span>
          </label>
          <span className="toolbar__meta mono">
            {visible.length} / {lines.length} lines
          </span>
        </div>

        {visible.length ? (
          <div className="log-view" role="log" aria-label="Worker service log">
            {visible.map((line, index) => (
              <div className="log-line" key={`${index}-${line.slice(0, 24)}`}>
                <span className="log-line__number">{index + 1}</span>
                <span className="log-line__text">{line}</span>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState
            title={lines.length ? "No matching lines" : "No log output yet"}
            description={
              lines.length
                ? "Try a different filter or clear the search."
                : "Start the worker service to see enrollment, heartbeat, and task activity here."
            }
            action={query ? <Button size="sm" onClick={() => setQuery("")}>Clear filter</Button> : undefined}
          />
        )}
      </Panel>
    </div>
  );
}
