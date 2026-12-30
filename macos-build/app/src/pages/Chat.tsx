import { useEffect, useRef, useState } from "react";
import { RefreshCw, RotateCcw, Send, Settings2, Square, Trash2 } from "lucide-react";
import type { ConnectionInfo, ChatMessage, Notify } from "../types";
import { loadChatModels, sendChat } from "../api";
import { Badge, Button, CopyButton, Panel } from "../ui";

interface ChatProps {
  connection: ConnectionInfo;
  notify: Notify;
  onOpenSettings: () => void;
  preferredModel?: string;
  modelRequestSeq?: number;
}

interface PlanTask {
  taskId: string;
  title: string;
  status: string;
}

interface TaskActivity {
  key: string;
  title: string;
  status: string;
}

let messageSequence = 0;

function nextMessageId(): string {
  messageSequence += 1;
  return `msg-${messageSequence}-${Date.now()}`;
}

function renderInline(text: string) {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, index) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 1) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    return part;
  });
}

function MessageBody({ content }: { content: string }) {
  const parts = content.split(/(```[\s\S]*?```)/g);
  return (
    <div className="message__body">
      {parts.map((part, index) => {
        if (part.startsWith("```") && part.endsWith("```") && part.length >= 6) {
          const inner = part.slice(3, -3);
          const newline = inner.indexOf("\n");
          const language = newline >= 0 ? inner.slice(0, newline).trim() : "";
          const code = newline >= 0 ? inner.slice(newline + 1) : inner;
          return (
            <div className="code-block" key={index}>
              <div className="code-block__head">
                <span>{language || "code"}</span>
                <CopyButton text={code} label="Copy" />
              </div>
              <pre><code>{code}</code></pre>
            </div>
          );
        }
        if (!part) return null;
        return (
          <div className="message__text" key={index}>
            {renderInline(part)}
          </div>
        );
      })}
    </div>
  );
}

const SUGGESTIONS = [
  "Summarize this machine's RACoN worker status",
  "Explain how RACoN routes a task across nodes",
  "Help me design a small distributed workflow"
];

export function Chat({
  connection,
  notify,
  onOpenSettings,
  preferredModel,
  modelRequestSeq
}: ChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [model, setModel] = useState<string>(() => {
    try {
      return window.localStorage.getItem("racon.desktop.chat.model") || "racon";
    } catch {
      return "racon";
    }
  });
  const [models, setModels] = useState<string[]>(["racon"]);
  const [maxTokens, setMaxTokens] = useState(2048);
  const [sending, setSending] = useState(false);
  const [statusText, setStatusText] = useState("");
  const [activity, setActivity] = useState<string[]>([]);
  const [plan, setPlan] = useState<PlanTask[]>([]);
  const [tasks, setTasks] = useState<TaskActivity[]>([]);
  const [chatError, setChatError] = useState("");
  const [modelsError, setModelsError] = useState("");
  const [usage, setUsage] = useState<Record<string, unknown> | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  async function refreshModels() {
    if (loadingModels) return;
    setLoadingModels(true);
    try {
      const result = await loadChatModels();
      const list = result.models.length ? result.models : ["racon"];
      setModels(list);
      setModel(previous =>
        list.includes(previous) ? previous : list.includes("racon") ? "racon" : list[0] || "racon"
      );
      setModelsError(result.error || "");
    } catch (error) {
      setModelsError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingModels(false);
    }
  }

  useEffect(() => {
    void refreshModels();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection.connected, connection.base]);

  useEffect(() => {
    if (!modelRequestSeq || !preferredModel) return;
    updateModel(preferredModel);
    void refreshModels();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelRequestSeq]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages, statusText]);

  function updateModel(value: string) {
    setModel(value);
    try {
      window.localStorage.setItem("racon.desktop.chat.model", value);
    } catch {
      /* storage unavailable */
    }
  }

  async function handleSend(override?: string) {
    const text = String(override ?? input).trim();
    if (!text || sending) return;
    if (!connection.connected) {
      setChatError("Connect to a RACoN server before sending messages.");
      return;
    }
    const userMessage: ChatMessage = {
      id: nextMessageId(),
      role: "user",
      content: text
    };
    const assistantId = nextMessageId();
    const history = [...messages.filter(message => !message.error && message.content.trim()), userMessage]
      .slice(-20)
      .map(message => ({ role: message.role, content: message.content }));
    setMessages(previous => [
      ...previous,
      userMessage,
      { id: assistantId, role: "assistant", content: "", streaming: true, model }
    ]);
    setInput("");
    setSending(true);
    setStatusText("Connecting...");
    setActivity([]);
    setPlan([]);
    setTasks([]);
    setChatError("");
    setUsage(null);

    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const result = await sendChat(history, model, maxTokens, {
        signal: controller.signal,
        onLine: line => {
          if (line.event === "delta" && line.delta) {
            const delta = String(line.delta);
            setMessages(previous =>
              previous.map(message =>
                message.id === assistantId ? { ...message, content: message.content + delta } : message
              )
            );
            setStatusText("Generating...");
          } else if (line.event === "status" && line.message) {
            const message = String(line.message);
            setStatusText(message);
            setActivity(previous => [...previous.slice(-5), message]);
          } else if (line.event === "plan" && Array.isArray(line.tasks)) {
            setPlan(
              line.tasks.map(task => ({
                taskId: String(task.task_id || ""),
                title: String(task.title || ""),
                status: String(task.status || "queued")
              }))
            );
          } else if (line.event === "task") {
            const kind = String(line.kind || "");
            if (line.task_id || line.title || ["task_queued", "task_started", "task_done"].includes(kind)) {
              const key = String(line.task_id || line.title || kind || "task");
              const item: TaskActivity = {
                key,
                title: String(line.title || line.message || key),
                status: String(line.status || kind || "running")
              };
              setTasks(previous => {
                const next = [...previous];
                const index = next.findIndex(entry => entry.key === key);
                if (index >= 0) next[index] = item;
                else next.push(item);
                return next.slice(-8);
              });
            }
            if (line.message) setStatusText(String(line.message));
          } else if ((line.event === "stderr" || line.event === "log") && line.message) {
            setActivity(previous => [...previous.slice(-5), String(line.message)]);
          }
        }
      });
      setMessages(previous =>
        previous.map(message =>
          message.id === assistantId
            ? {
                ...message,
                content: result.text || message.content || "No response text was returned.",
                streaming: false
              }
            : message
        )
      );
      setUsage(Object.keys(result.usage || {}).length ? result.usage : null);
      setStatusText("");
    } catch (error) {
      if (controller.signal.aborted) {
        setMessages(previous =>
          previous.map(message =>
            message.id === assistantId
              ? { ...message, streaming: false, error: "Cancelled." }
              : message
          )
        );
        setStatusText("");
      } else {
        const message = error instanceof Error ? error.message : String(error);
        setMessages(previous =>
          previous.map(item =>
            item.id === assistantId
              ? { ...item, streaming: false, error: message }
              : item
          )
        );
        setChatError(message);
        setStatusText("");
        notify(message, "error");
      }
    } finally {
      setSending(false);
      abortRef.current = null;
    }
  }

  function stopGeneration() {
    if (!abortRef.current) return;
    setStatusText("Cancelling...");
    abortRef.current.abort();
  }

  function clearChat() {
    if (abortRef.current) abortRef.current.abort();
    setMessages([]);
    setPlan([]);
    setTasks([]);
    setActivity([]);
    setUsage(null);
    setStatusText("");
    setChatError("");
    textareaRef.current?.focus();
  }

  const availableModels = models.includes(model) ? models : [model, ...models];

  return (
    <div className="chat-layout">
      <div className="chat-main">
        {!connection.connected ? (
          <div className="banner banner--warn" role="status">
            <div>
              <strong>Chat is offline.</strong> {connection.error || "No RACoN connection is configured."}
            </div>
            <Button size="sm" icon={<Settings2 size={14} />} onClick={onOpenSettings}>
              Connection settings
            </Button>
          </div>
        ) : null}

        <div className="chat-scroll" aria-live="polite">
          {messages.length === 0 ? (
            <div className="chat-empty">
              <h2>Ask the network</h2>
              <p>
                Messages route through the RACoN network when a worker is available, then fall back to
                the server model. The model and tool behavior match the CLI client.
              </p>
              <div className="suggestion-list">
                {SUGGESTIONS.map(suggestion => (
                  <button
                    key={suggestion}
                    type="button"
                    className="suggestion"
                    onClick={() => void handleSend(suggestion)}
                    disabled={sending || !connection.connected}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="message-list">
              {messages.map(message => (
                <article className={`message message--${message.role}`} key={message.id}>
                  <header className="message__head">
                    <span className="message__role">{message.role === "user" ? "You" : "RACoN"}</span>
                    {message.role === "assistant" && message.model ? (
                      <span className="message__model mono">{message.model}</span>
                    ) : null}
                    {message.role === "assistant" && !message.streaming && message.content ? (
                      <CopyButton text={message.content} label="Copy" />
                    ) : null}
                  </header>
                  {message.content ? <MessageBody content={message.content} /> : null}
                  {message.streaming ? (
                    <div className="message__streaming" aria-label="Generating response">
                      <span className="typing-dot" />
                      <span className="typing-dot" />
                      <span className="typing-dot" />
                    </div>
                  ) : null}
                  {message.error ? <div className="message__error">{message.error}</div> : null}
                </article>
              ))}
              <div ref={bottomRef} />
            </div>
          )}
        </div>

        {chatError ? (
          <div className="inline-result inline-result--error" role="alert">
            {chatError}
          </div>
        ) : null}

        <form
          className="composer"
          onSubmit={event => {
            event.preventDefault();
            void handleSend();
          }}
        >
          <textarea
            ref={textareaRef}
            value={input}
            onChange={event => setInput(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void handleSend();
              }
            }}
            placeholder={connection.connected ? "Message RACoN...  (Enter to send, Shift+Enter for newline)" : "Connect to RACoN to chat"}
            rows={2}
            maxLength={16000}
            aria-label="Message"
            disabled={sending}
          />
          <div className="composer__actions">
            <span className="composer__hint">Enter to send · Shift+Enter for a new line</span>
            {sending ? (
              <Button variant="ghost" icon={<Square size={14} />} onClick={stopGeneration}>
                Stop
              </Button>
            ) : (
              <Button
                type="submit"
                variant="primary"
                icon={<Send size={14} />}
                disabled={!input.trim() || !connection.connected}
              >
                Send
              </Button>
            )}
          </div>
        </form>
      </div>

      <aside className="chat-rail">
        <Panel title="Session">
          <div className="form-stack">
            <div className="form-field">
              <label htmlFor="chat-model">Model</label>
              <select
                id="chat-model"
                value={model}
                onChange={event => updateModel(event.target.value)}
                disabled={sending}
              >
                {availableModels.map(id => (
                  <option value={id} key={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <label htmlFor="chat-max-tokens">Max output tokens</label>
              <input
                id="chat-max-tokens"
                type="number"
                min={128}
                max={8192}
                step={128}
                value={maxTokens}
                onChange={event => {
                  const value = Number(event.target.value);
                  if (Number.isFinite(value)) setMaxTokens(Math.max(128, Math.min(8192, Math.round(value))));
                }}
                disabled={sending}
              />
            </div>
            <div className="inline-actions">
              <Button
                size="sm"
                icon={<RefreshCw size={14} />}
                busy={loadingModels}
                onClick={() => void refreshModels()}
              >
                Models
              </Button>
              <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} onClick={clearChat}>
                Clear chat
              </Button>
            </div>
            {modelsError ? <p className="field-help text-danger">{modelsError}</p> : null}
            <div className="connection-line">
              <Badge tone={connection.connected ? "ok" : "danger"}>
                {connection.connected ? "Connected" : "Offline"}
              </Badge>
              <span className="mono">{connection.base || "no endpoint"}</span>
            </div>
          </div>
        </Panel>

        <Panel title="Task plan">
          {plan.length ? (
            <ol className="plan-list">
              {plan.map(task => (
                <li key={task.taskId || task.title}>
                  <span className={`plan-status plan-status--${task.status}`}>{task.status}</span>
                  <span>{task.title || task.taskId}</span>
                </li>
              ))}
            </ol>
          ) : tasks.length ? (
            <div className="task-list">
              {tasks.map(task => (
                <div className="task-row" key={task.key}>
                  <span className="mono muted">{task.status}</span>
                  <span>{task.title}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted">No distributed plan yet. Use a task alias such as racon-task for multi-step work.</p>
          )}
        </Panel>

        <Panel title="Activity">
          <div className="activity-live" role="status">
            {statusText || (sending ? "Working..." : "Idle")}
          </div>
          {activity.length ? (
            <div className="activity-feed">
              {activity.map((line, index) => (
                <div className="activity-feed__line" key={`${index}-${line.slice(0, 24)}`}>
                  {line}
                </div>
              ))}
            </div>
          ) : null}
          {usage ? (
            <div className="usage-grid">
              {Object.entries(usage)
                .filter(([, value]) => typeof value === "number" || typeof value === "string" || typeof value === "boolean")
                .map(([key, value]) => (
                  <div key={key}>
                    <span>{key.replace(/_/g, " ")}</span>
                    <strong className="mono">{String(value)}</strong>
                  </div>
                ))}
            </div>
          ) : null}
        </Panel>

        <div className="rail-note">
          <RotateCcw size={14} aria-hidden="true" />
          <span>Responses come from the live RACoN network and show token usage when reported.</span>
        </div>
      </aside>
    </div>
  );
}
