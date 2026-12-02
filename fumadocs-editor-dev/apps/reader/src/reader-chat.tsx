import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Bot, History, Plus, Send, Square, X } from "lucide-react";
import { MarkdownArticle } from "./markdown";
import { approvePermission, cancelRun, createAgentRequest, deleteChatSession, getChatSession, listChatSessions, streamAgent, type AgentEvent, type ReaderBridgeConfig, type ReaderChatContext, type ReaderChatSession } from "./chat-client";
import { desktopApi } from "./desktop";

export type ReaderChatProps = {
  context: ReaderChatContext;
  open: boolean;
  onClose: () => void;
};

type ToolUpdate = {
  id: string;
  name: string;
  status: "running" | "complete";
  argumentsText: string;
  resultText: string;
  citations: Citation[];
};

type Citation = { href: string; label: string };
type PermissionRequest = { requestId: string; options: PermissionOption[]; toolName: string };
type PermissionOption = { optionId: string; name: string; kind: string };


type ArchivedTurn = {
  question: string;
  response: string;
  tools: ToolUpdate[];
  error: string | null;
};

type SessionTurn = { question: string; response: string; error: string | null };
const unavailableConfig: ReaderBridgeConfig = { bridgeUrl: null, bridgeCapabilityToken: null };
const collapsedPromptLength = 320;

const chatWidthKey = "bookgraph-reader-chat-width";
const minimumChatWidth = 300;
const defaultChatWidth = 420;
const maximumChatWidth = 640;

export function ReaderChat({ context, open, onClose }: ReaderChatProps) {
  const { docId } = context;
  const sectionKey = `${docId}:${context.sectionId}`;
  const [config, setConfig] = useState<ReaderBridgeConfig>(unavailableConfig);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [draft, setDraft] = useState("");
  const [lastQuestion, setLastQuestion] = useState("");
  const [mode, setMode] = useState<"ask" | "notes" | "auto">("ask");
  const [status, setStatus] = useState<"idle" | "running" | "finished" | "error" | "cancelled">("idle");
  const [response, setResponse] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [tools, setTools] = useState<ToolUpdate[]>([]);
  const [history, setHistory] = useState<ArchivedTurn[]>([]);
  const [sessions, setSessions] = useState<ReaderChatSession[]>([]);
  const [sessionSearch, setSessionSearch] = useState("");
  const [sessionHistoryOpen, setSessionHistoryOpen] = useState(false);
  const [sessionPendingDelete, setSessionPendingDelete] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [permission, setPermission] = useState<PermissionRequest | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const activeRun = useRef<AbortController | null>(null);
  const [threadId, selectThread, startNewThread] = usePersistentThread(sectionKey);
  const [width, setWidth] = useState(readChatWidth);

  useEffect(() => {
    let disposed = false;
    setConfigLoaded(false);
    void (desktopApi().getReaderApiConfig?.() ?? Promise.resolve(unavailableConfig))
      .then((next) => { if (!disposed) setConfig(next); })
      .catch(() => { if (!disposed) setConfig(unavailableConfig); })
      .finally(() => { if (!disposed) setConfigLoaded(true); });
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    activeRun.current?.abort();
    activeRun.current = null;
    setDraft("");
    setLastQuestion("");
    setStatus("idle");
    setResponse("");
    setError(null);
    setTools([]);
    setHistory([]);
    setPermission(null);
    setRunId(null);
  }, [sectionKey]);
  useEffect(() => {
    setSessions([]);
    setSessionSearch("");
    setSessionHistoryOpen(false);
    setSessionPendingDelete(null);
    setSessionError(null);
  }, [sectionKey]);

  useEffect(() => () => activeRun.current?.abort(), []);

  useEffect(() => {
    try { localStorage.setItem(chatWidthKey, String(width)); } catch { /* Resizing remains available for the current session. */ }
  }, [width]);

  const available = Boolean(config.bridgeUrl && config.bridgeCapabilityToken);

  useEffect(() => {
    if (!sessionHistoryOpen || !available) return;
    let disposed = false;
    setSessionError(null);
    void listChatSessions(config, docId, sessionSearch)
      .then((next) => { if (!disposed) setSessions(next); })
      .catch((reason: unknown) => { if (!disposed) setSessionError(reason instanceof Error ? reason.message : "Unable to load chat sessions."); });
    return () => { disposed = true; };
  }, [available, config, docId, sessionHistoryOpen, sessionSearch]);

  const toggleSessionHistory = () => {
    if (!available || status === "running") return;
    setSessionHistoryOpen((current) => !current);
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const question = draft.trim();
    if (!question || !available || status === "running") return;
    const nextRunId = identifier();
    const controller = new AbortController();
    activeRun.current = controller;
    setHistory((current) => lastQuestion
      ? [...current, { question: lastQuestion, response, tools, error }]
      : current);
    setRunId(nextRunId);
    setStatus("running");
    setResponse("");
    setError(null);
    setTools([]);
    setPermission(null);
    setLastQuestion(question);
    setDraft("");
    const request = createAgentRequest(threadId, nextRunId, identifier(), question, context);
    void streamAgent(config, request, controller.signal, (agentEvent) => {
      if (activeRun.current !== controller || controller.signal.aborted) return;
      applyAgentEvent(agentEvent, {
        appendText: (text) => setResponse((current) => current + text),
        tool: (update) => setTools((current) => updateTool(current, update)),
        permission: setPermission,
        finish: () => setStatus("finished"),
        fail: (message) => { setError(message); setStatus("error"); },
      });
    })
      .then(() => { if (!controller.signal.aborted) setStatus((current) => current === "running" ? "finished" : current); })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : "Reader chat failed.");
        setStatus("error");
      })
      .finally(() => { if (activeRun.current === controller) activeRun.current = null; });
  };

  const cancel = () => {
    if (!runId || status !== "running") return;
    activeRun.current?.abort();
    activeRun.current = null;
    setStatus("cancelled");
    void cancelRun(config, runId).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Unable to cancel reader chat."));
  };

  const choosePermission = (requestId: string, optionId: string) => {
    if (!runId) return;
    setError(null);
    void approvePermission(config, runId, requestId, optionId)
      .then(() => setPermission((current) => current?.requestId === requestId ? null : current))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Unable to submit permission choice."));
  };

  const selectSession = (session: ReaderChatSession) => {
    if (status === "running") return;
    setSessionError(null);
    void getChatSession(config, session.threadId, { docId: context.docId, sectionId: session.sectionId })
      .then((restored) => {
        selectThread(restored.threadId);
        setHistory(restored.turns.map(turnToArchived));
        setDraft("");
        setLastQuestion("");
        setResponse("");
        setError(null);
        setTools([]);
        setPermission(null);
        setRunId(null);
        setStatus("idle");
        setSessionHistoryOpen(false);
      })
      .catch((reason: unknown) => setSessionError(reason instanceof Error ? reason.message : "Unable to open chat session."));
  };

  const requestSessionDeletion = (threadId: string) => {
    if (status === "running") return;
    setSessionPendingDelete(threadId);
  };

  const deleteSession = () => {
    const session = sessions.find(({ threadId: currentThreadId }) => currentThreadId === sessionPendingDelete);
    if (!session || status === "running") return;
    setSessionError(null);
    void deleteChatSession(config, session.threadId, { docId: context.docId, sectionId: session.sectionId })
      .then(() => {
        setSessions((current) => current.filter(({ threadId: currentThreadId }) => currentThreadId !== session.threadId));
        setSessionPendingDelete(null);
        if (session.threadId !== threadId) return;
        startNewThread();
        setDraft("");
        setLastQuestion("");
        setResponse("");
        setError(null);
        setTools([]);
        setHistory([]);
        setPermission(null);
        setRunId(null);
        setStatus("idle");
      })
      .catch((reason: unknown) => setSessionError(reason instanceof Error ? reason.message : "Unable to delete chat session."));
  };

  const startNewConversation = () => {
    if (status === "running") return;
    startNewThread();
    setDraft("");
    setLastQuestion("");
    setResponse("");
    setError(null);
    setTools([]);
    setHistory([]);
    setPermission(null);
    setRunId(null);
    setStatus("idle");
    setSessionHistoryOpen(false);
  };

  const resize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    const update = (moveEvent: PointerEvent) => setWidth(clampChatWidth(startWidth + startX - moveEvent.clientX));
    const stop = () => {
      window.removeEventListener("pointermove", update);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
    window.addEventListener("pointermove", update);
    window.addEventListener("pointerup", stop, { once: true });
    window.addEventListener("pointercancel", stop, { once: true });
  };
  const resizeWithKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    setWidth((current) => clampChatWidth(current + (event.key === "ArrowLeft" ? 16 : -16)));
  };


  return <aside className={`reader-chat ${open ? "open" : ""}`} style={{ "--reader-chat-width": `${width}px` } as CSSProperties} aria-label="BookGraph agent" aria-hidden={!open} inert={!open}>
    <div className="reader-chat-resizer" role="separator" aria-label="Resize agent chat" aria-orientation="vertical" aria-valuemin={minimumChatWidth} aria-valuemax={maximumChatWidth} aria-valuenow={width} tabIndex={0} onPointerDown={resize} onKeyDown={resizeWithKeyboard} />
    <header className="reader-chat-header">
      <div className="reader-chat-identity"><span className="reader-chat-logo"><Bot size={16} /></span><div><strong>OMP</strong><span><i className={status === "running" ? "busy" : ""} />{statusLabel(status, configLoaded, available)}</span></div></div>
      <div className="reader-chat-header-actions"><button type="button" aria-label="Open chat history" title="Session history" disabled={!available || status === "running"} aria-expanded={sessionHistoryOpen} onClick={toggleSessionHistory}><History size={18} /></button><button type="button" aria-label="Start new session" title="New session" disabled={status === "running"} onClick={startNewConversation}><Plus size={18} /></button><button type="button" aria-label="Close agent chat" title="Close" onClick={onClose}><X size={18} /></button></div>
    </header>
    {sessionHistoryOpen && <section className="reader-chat-sessions" aria-label="Chat session history"><div><strong>Sessions in this book</strong><button type="button" onClick={startNewConversation}>New session</button></div><input type="search" value={sessionSearch} onChange={(event) => setSessionSearch(event.target.value)} placeholder="Search sessions" aria-label="Search sessions" />{sessionError && <p role="alert">{sessionError}</p>}{sessions.length ? <ol>{sessions.map((session) => <li key={session.threadId}>{sessionPendingDelete === session.threadId ? <div className="reader-chat-session-confirm" role="alertdialog" aria-label={`Confirm deletion: ${session.title}`}><p>Delete this session permanently?</p><div><button type="button" onClick={deleteSession}>Delete</button><button type="button" onClick={() => setSessionPendingDelete(null)}>Cancel</button></div></div> : <><button className="reader-chat-session-select" type="button" aria-current={session.threadId === threadId ? "page" : undefined} onClick={() => selectSession(session)}><strong>{session.title}</strong><span>{session.sectionTitle}</span><span>{session.turnCount} {session.turnCount === 1 ? "turn" : "turns"}</span></button><button className="reader-chat-session-delete" type="button" aria-label={`Delete session: ${session.title}`} title="Delete session" onClick={() => requestSessionDeletion(session.threadId)}><X size={15} /></button></>}</li>)}</ol> : !sessionError && <p>{sessionSearch.trim() ? "No sessions match your search." : "No saved sessions for this book."}</p>}</section>}
    <div className="reader-chat-modes" role="group" aria-label="Agent mode">
      {([ ["ask", "Ask"], ["notes", "Notes"], ["auto", "Auto"] ] as const).map(([value, label]) => <button key={value} type="button" aria-pressed={mode === value} onClick={() => setMode(value)}>{label}</button>)}
    </div>
    <div className="reader-chat-feed" aria-live="polite">
      {!history.length && !lastQuestion && !response && !error && !tools.length && <div className="reader-chat-empty"><h2>Ask about what you’re reading.</h2><p>OMP can use the current section and any selected text as context.</p><div>{["Summarize this section", "Explain the key idea simply", "Make study notes for this section"].map((question) => <button key={question} type="button" onClick={() => { setDraft(question); }}>{question}</button>)}</div></div>}
      {history.map((turn, index) => <ReaderChatTurn key={`${index}-${turn.question}`} question={turn.question} response={turn.response} tools={turn.tools} error={turn.error} />)}
      {lastQuestion && <ReaderChatTurn question={lastQuestion} response={response} tools={tools} error={error} selection={context.selection?.text} working={status === "running"} permission={permission} onPermission={choosePermission} />}
    </div>
    {!available && configLoaded && <p className="reader-chat-unavailable">Agent chat is available only in the BookGraph desktop app.</p>}
    <form className="reader-chat-composer" onSubmit={submit}>
      {(context.title || context.selection) && <div className="reader-chat-chips">{context.title && <span>Reading: {context.title}</span>}{context.selection && <span>Selected text</span>}</div>}
      <textarea id={`reader-chat-${sectionKey}`} value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} disabled={!available || status === "running"} placeholder={available ? "Ask OMP about this section…" : "Desktop agent capability unavailable"} rows={1} aria-label="Message OMP" />
      <div><span>Enter to send · Shift+Enter for a new line</span><button type={status === "running" ? "button" : "submit"} aria-label={status === "running" ? "Stop" : "Send"} disabled={!available || (status !== "running" && !draft.trim())} onClick={status === "running" ? cancel : undefined}>{status === "running" ? <Square size={14} fill="currentColor" /> : <Send size={16} />}</button></div>
    </form>
  </aside>;
}

function ReaderChatTurn({ question, response, tools, error, selection, working = false, permission = null, onPermission }: ArchivedTurn & { selection?: string; working?: boolean; permission?: PermissionRequest | null; onPermission?: (requestId: string, optionId: string) => void }) {
  const [promptExpanded, setPromptExpanded] = useState(false);
  const promptIsLong = question.length > collapsedPromptLength;
  const displayedPrompt = promptExpanded || !promptIsLong ? question : `${question.slice(0, collapsedPromptLength).trimEnd()}…`;

  useEffect(() => { setPromptExpanded(false); }, [question]);

  return <><div className="reader-chat-user-turn">{selection && <blockquote>{selection}</blockquote>}<p>{displayedPrompt}</p>{promptIsLong && <button type="button" className="reader-chat-prompt-toggle" aria-expanded={promptExpanded} onClick={() => setPromptExpanded((expanded) => !expanded)}>{promptExpanded ? "Show less" : "Show more"}</button>}</div>
    {(response || tools.length > 0 || permission || error || working) && <section className="reader-chat-agent-turn"><span className="reader-chat-logo"><Bot size={14} /></span><div className="reader-chat-agent-body">
      {tools.length > 0 && <ol className="reader-chat-tools" aria-label="Tool activity">{tools.map((tool) => <li key={tool.id} data-status={tool.status}><details><summary><span>{tool.name}</span><i>{tool.status === "running" ? "Working" : "Complete"}</i></summary>{(tool.argumentsText || tool.resultText) && <pre>{tool.resultText || tool.argumentsText}</pre>}{tool.citations.length > 0 && <ul>{tool.citations.map((citation) => <li key={citation.href}><a href={citation.href} target="_blank" rel="noreferrer">{citation.label}</a></li>)}</ul>}</details></li>)}</ol>}
      {response && <MarkdownArticle source={normalizeAgentMath(response)} className={`reader-chat-response reader-chat-markdown ${working ? "streaming" : ""}`} />}
      {working && !response && !tools.length && <p className="reader-chat-working">OMP is thinking…</p>}
      {permission && onPermission && <section className="reader-chat-permission" aria-label={`Permission request for ${permission.toolName}`}><p><strong>OMP needs permission</strong> to use {permission.toolName}.</p><div>{permission.options.map((option) => <button key={option.optionId} type="button" className={option.kind.startsWith("allow") ? "allow" : ""} onClick={() => onPermission(permission.requestId, option.optionId)}>{option.name}</button>)}</div></section>}
      {error && <p className="reader-chat-error" role="alert">{error}</p>}
    </div></section>}</>;
}

function normalizeAgentMath(source: string): string {
  return source
    .replace(/\\\[([\s\S]*?)\\\]/g, (_match, expression: string) => `$$\n${expression.trim()}\n$$`)
    .replace(/^\[\s*([^\n]*\\(?:[A-Za-z]+|\\)[^\n]*)\s*\]$/gm, (_match, expression: string) => `$$\n${expression.trim()}\n$$`);
}

function turnToArchived(turn: SessionTurn): ArchivedTurn {
  return { ...turn, tools: [] };
}

function usePersistentThread(sectionKey: string): [string, (threadId: string) => void, () => void] {
  const [threadId, setThreadId] = useState(() => readThread(sectionKey));
  useEffect(() => { setThreadId(readThread(sectionKey)); }, [sectionKey]);
  const select = (next: string) => {
    try { localStorage.setItem(`bookgraph-reader-chat-thread:${sectionKey}`, next); } catch { /* The in-memory thread remains usable. */ }
    setThreadId(next);
  };
  const startNewThread = () => select(identifier());
  return [threadId, select, startNewThread];
}

function readThread(sectionKey: string): string {
  const key = `bookgraph-reader-chat-thread:${sectionKey}`;
  try {
    const existing = localStorage.getItem(key);
    if (existing) return existing;
    const created = identifier();
    localStorage.setItem(key, created);
    return created;
  } catch {
    return identifier();
  }
}

function readChatWidth(): number {
  try { return clampChatWidth(Number(localStorage.getItem(chatWidthKey))); } catch { return defaultChatWidth; }
}

function clampChatWidth(width: number): number {
  return Number.isFinite(width) && width >= minimumChatWidth ? Math.min(width, maximumChatWidth) : defaultChatWidth;
}

function identifier(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function statusLabel(status: "idle" | "running" | "finished" | "error" | "cancelled", configLoaded: boolean, available: boolean): string {
  if (!configLoaded) return "Checking desktop connection…";
  if (!available) return "Unavailable";
  if (status === "running") return "Responding…";
  if (status === "finished") return "Response complete";
  if (status === "cancelled") return "Cancelled";
  if (status === "error") return "Error";
  return "Ready";
}

function applyAgentEvent(event: AgentEvent, handlers: { appendText: (text: string) => void; tool: (update: ToolUpdate) => void; permission: (request: PermissionRequest | null) => void; finish: () => void; fail: (message: string) => void }): void {
  switch (event.type) {
    case "RUN_STARTED":
    case "TEXT_MESSAGE_START":
    case "TEXT_MESSAGE_END":
      break;
    case "TEXT_MESSAGE_CONTENT": {
      const text = stringValue(event, "delta") ?? stringValue(event, "content");
      if (text) handlers.appendText(text);
      break;
    }
    case "TOOL_CALL_START": {
      const id = stringValue(event, "toolCallId") ?? stringValue(event, "id") ?? identifier();
      handlers.tool({ id, name: stringValue(event, "toolCallName") ?? stringValue(event, "toolName") ?? stringValue(event, "name") ?? "Tool", status: "running", argumentsText: "", resultText: "", citations: [] });
      break;
    }
    case "TOOL_CALL_ARGS": {
      const id = stringValue(event, "toolCallId") ?? stringValue(event, "id");
      if (id) handlers.tool({ id, name: "Tool", status: "running", argumentsText: stringValue(event, "delta") ?? stringValue(event, "arguments") ?? "", resultText: "", citations: [] });
      break;
    }
    case "TOOL_CALL_END": {
      const id = stringValue(event, "toolCallId") ?? stringValue(event, "id");
      if (id) handlers.tool({ id, name: "Tool", status: "complete", argumentsText: "", resultText: "", citations: [] });
      break;
    }
    case "TOOL_CALL_RESULT": {
      const id = stringValue(event, "toolCallId") ?? stringValue(event, "id");
      if (id) handlers.tool({ id, name: "Tool", status: "complete", argumentsText: "", resultText: plainToolResult(event), citations: citations(event) });
      break;
    }
    case "CUSTOM": {
      const name = stringValue(event, "name");
      if (name === "bookgraph.permission") handlers.permission(permissionRequest(event));
      if (name === "bookgraph.tool") customToolUpdate(event, handlers.tool);
      break;
    }
    case "RUN_FINISHED": handlers.finish(); break;
    case "RUN_ERROR": handlers.fail(stringValue(event, "message") ?? "Reader chat failed."); break;
  }
}

function customToolUpdate(event: AgentEvent, update: (tool: ToolUpdate) => void): void {
  const value = objectValue(event, "value");
  if (!value) return;
  const id = stringValue(value, "toolCallId") ?? stringValue(value, "id");
  if (!id) return;
  const result = stringValue(value, "result") ?? stringValue(value, "content") ?? "";
  update({
    id,
    name: stringValue(value, "toolCallName") ?? stringValue(value, "toolName") ?? stringValue(value, "name") ?? "Tool",
    status: stringValue(value, "status") === "running" ? "running" : "complete",
    argumentsText: stringValue(value, "arguments") ?? "",
    resultText: result,
    citations: citations({ type: "TOOL_CALL_RESULT", result: value }),
  });
}

function updateTool(current: ToolUpdate[], update: ToolUpdate): ToolUpdate[] {
  const index = current.findIndex((tool) => tool.id === update.id);
  if (index === -1) return [...current, update];
  const previous = current[index];
  const merged: ToolUpdate = {
    ...previous,
    ...update,
    name: update.name === "Tool" ? previous.name : update.name,
    argumentsText: update.argumentsText ? previous.argumentsText + update.argumentsText : previous.argumentsText,
    resultText: update.resultText || previous.resultText,
    citations: update.citations.length ? update.citations : previous.citations,
  };
  return current.map((tool, itemIndex) => itemIndex === index ? merged : tool);
}

function permissionRequest(event: AgentEvent): PermissionRequest | null {
  const value = objectValue(event, "value");
  if (!value) return null;
  const requestId = stringValue(value, "requestId");
  const options = arrayValue(value, "options").flatMap((option) => {
    if (!isObject(option)) return [];
    const optionId = stringValue(option, "optionId");
    const name = stringValue(option, "name");
    const kind = stringValue(option, "kind") ?? "";
    return optionId && name ? [{ optionId, name, kind }] : [];
  });
  const toolCall = objectValue(value, "toolCall");
  return requestId && options.length ? { requestId, options, toolName: stringValue(toolCall, "toolName") ?? stringValue(toolCall, "name") ?? "this tool" } : null;
}

function citations(event: AgentEvent): Citation[] {
  const result = objectValue(event, "result") ?? objectValue(event, "content") ?? objectValue(event, "value");
  if (!result) return [];
  return arrayValue(result, "locations").flatMap((location) => {
    if (!isObject(location)) return [];
    const href = stringValue(location, "url") ?? stringValue(location, "href");
    if (!href || !/^https?:\/\//i.test(href)) return [];
    return [{ href, label: stringValue(location, "title") ?? stringValue(location, "label") ?? href }];
  });
}

function plainToolResult(event: AgentEvent): string {
  const result = event.result ?? event.content ?? event.value;
  if (typeof result === "string") return result;
  if (result === undefined || result === null) return "";
  try { return JSON.stringify(result); } catch { return "Tool returned an unreadable result."; }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function objectValue(value: Record<string, unknown> | null, key: string): Record<string, unknown> | null {
  if (!value || !isObject(value[key])) return null;
  return value[key];
}

function stringValue(value: Record<string, unknown> | null, key: string): string | null {
  if (!value || typeof value[key] !== "string") return null;
  return value[key];
}

function arrayValue(value: Record<string, unknown>, key: string): unknown[] {
  return Array.isArray(value[key]) ? value[key] : [];
}
