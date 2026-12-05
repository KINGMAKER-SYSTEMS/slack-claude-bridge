import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { runAgentTurn } from "./agent.js";
import { log } from "./log.js";
import { bus } from "./events.js";

const PORTAL_DIR = path.resolve(process.env.PORTAL_DIR || "./data/portal");
const DEFAULT_CONVO_ID = "main";
const portalUpdates = new Map<string, Promise<unknown>>();
const portalTurns = new Map<string, { file: string; controller: AbortController }>();

export class PortalConflictError extends Error {
  readonly statusCode = 409;
}

export type PortalToolUse = {
  name: string;
  input?: any;
  ts: number;
  isError?: boolean;
};

export type PortalMsg = {
  role: "user" | "assistant";
  text: string;
  ts: number;
  toolUses?: PortalToolUse[];
};

export type PortalState = {
  id: string;
  title: string;
  sessionId: string | null;
  messages: PortalMsg[];
  createdAt: number;
  updatedAt: number;
};

export type PortalSummary = {
  id: string;
  title: string;
  messageCount: number;
  lastMessage: string;
  updatedAt: number;
};

async function ensureDir() {
  await fs.mkdir(PORTAL_DIR, { recursive: true });
}

function fileFor(id: string) {
  const safe = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(PORTAL_DIR, `${safe}.json`);
}

function defaultTitleFor(id: string) {
  return id === DEFAULT_CONVO_ID ? "main" : `chat ${id.slice(0, 6)}`;
}

function emptyPortal(id: string): PortalState {
  const now = Date.now();
  return {
    id,
    title: defaultTitleFor(id),
    sessionId: null,
    messages: [],
    createdAt: now,
    updatedAt: now,
  };
}

async function updatePortal<T>(id: string, update: () => Promise<T>): Promise<T> {
  const key = fileFor(id).toLowerCase();
  const previous = portalUpdates.get(key) ?? Promise.resolve();
  const next = previous.then(update, update);
  portalUpdates.set(key, next);
  try {
    return await next;
  } finally {
    if (portalUpdates.get(key) === next) portalUpdates.delete(key);
  }
}

function cancelTurn(file: string, reason: string) {
  const turn = portalTurns.get(file.toLowerCase());
  if (turn?.file === file) turn.controller.abort(new PortalConflictError(reason));
}

export async function loadPortal(
  id: string = DEFAULT_CONVO_ID,
): Promise<PortalState> {
  return (await readPortal(id)) ?? emptyPortal(id);
}

async function readPortal(id: string): Promise<PortalState | null> {
  const file = fileFor(id);
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (id.toLowerCase() === DEFAULT_CONVO_ID && id !== DEFAULT_CONVO_ID) {
      throw new PortalConflictError("Use lowercase main for the default conversation");
    }
    return null;
  }

  let parsed: PortalState;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Saved portal conversation contains invalid JSON");
  }
  if (
    !parsed ||
    typeof parsed.id !== "string" ||
    !Array.isArray(parsed.messages)
  ) {
    throw new Error("Saved portal conversation has an invalid shape");
  }
  if (fileFor(parsed.id) !== file) {
    throw new PortalConflictError("Use the saved conversation ID exactly");
  }
  if (!parsed.title) parsed.title = defaultTitleFor(parsed.id);
  if (!parsed.createdAt) parsed.createdAt = parsed.updatedAt || Date.now();
  return parsed;
}

export async function savePortal(state: PortalState) {
  await ensureDir();
  const file = fileFor(state.id);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(state, null, 2), { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export async function listPortals(): Promise<PortalSummary[]> {
  await ensureDir();
  const files = await fs.readdir(PORTAL_DIR);
  const entries: PortalSummary[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const state = await readPortal(file.slice(0, -5));
      if (state) entries.push(summarizePortal(state));
    } catch (error) {
      await log({
        kind: "portal_read_failed",
        file,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  entries.sort((a, b) => b.updatedAt - a.updatedAt);
  const defaultFile = path.basename(fileFor(DEFAULT_CONVO_ID));
  if (!files.some((file) => file.toLowerCase() === defaultFile)) {
    const main = await updatePortal(DEFAULT_CONVO_ID, async () => {
      const existing = await readPortal(DEFAULT_CONVO_ID);
      if (existing) return existing;
      const state = emptyPortal(DEFAULT_CONVO_ID);
      await savePortal(state);
      return state;
    });
    entries.unshift(summarizePortal(main));
  }
  return entries;
}

function summarizePortal(state: PortalState): PortalSummary {
  const last = state.messages.at(-1);
  return {
    id: state.id,
    title: state.title,
    messageCount: state.messages.length,
    lastMessage: last ? last.text.slice(0, 120).replace(/\s+/g, " ") : "",
    updatedAt: state.updatedAt || 0,
  };
}

function makeId() {
  return `c_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

export async function createPortal(title?: string): Promise<PortalState> {
  const id = makeId();
  const now = Date.now();
  const fresh: PortalState = {
    id,
    title: title?.trim() || `chat ${new Date(now).toISOString().slice(11, 16)}`,
    sessionId: null,
    messages: [],
    createdAt: now,
    updatedAt: now,
  };
  await savePortal(fresh);
  return fresh;
}

export async function renamePortal(id: string, title: string) {
  return updatePortal(id, async () => {
    const state = await loadPortal(id);
    state.title = title.trim() || state.title;
    state.updatedAt = Date.now();
    await savePortal(state);
    return state;
  });
}

export async function deletePortal(id: string) {
  if (id === DEFAULT_CONVO_ID) {
    return resetPortal(DEFAULT_CONVO_ID);
  }
  return updatePortal(id, async () => {
    const file = fileFor(id);
    await readPortal(id);
    try {
      await fs.unlink(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    cancelTurn(file, "Conversation was deleted");
    return { ok: true };
  });
}

export async function resetPortal(id: string = DEFAULT_CONVO_ID) {
  return updatePortal(id, async () => {
    await readPortal(id);
    const fresh = emptyPortal(id);
    await savePortal(fresh);
    cancelTurn(fileFor(id), "Conversation was reset");
    bus.emit({ kind: "portal_reset", convoId: id, ts: fresh.updatedAt });
    return fresh;
  });
}

export async function sendPortalMessage(
  text: string,
  id: string = DEFAULT_CONVO_ID,
): Promise<{
  reply: string;
  toolUses: PortalToolUse[];
  sessionId: string | null;
  convoId: string;
}> {
  const file = fileFor(id);
  const key = file.toLowerCase();
  if (portalTurns.has(key)) {
    throw new PortalConflictError("A reply is already running for this conversation");
  }
  const controller = new AbortController();
  portalTurns.set(key, { file, controller });
  try {
    return await sendPortalTurn(text, id, controller.signal);
  } finally {
    portalTurns.delete(key);
  }
}

async function sendPortalTurn(text: string, id: string, signal: AbortSignal) {
  const userTs = Date.now();
  const sessionId = await updatePortal(id, async () => {
    signal.throwIfAborted();
    const state = await loadPortal(id);
    state.messages.push({ role: "user", text, ts: userTs });
    state.updatedAt = userTs;
    if (
      state.messages.length === 1 &&
      (!state.title || state.title.startsWith("chat "))
    ) {
      state.title = text.slice(0, 60).replace(/\s+/g, " ").trim() || state.title;
    }
    await savePortal(state);
    return state.sessionId;
  });
  signal.throwIfAborted();
  bus.emit({ kind: "portal_user", convoId: id, text, ts: userTs });

  const toolUses = new Map<string, PortalToolUse>();
  let assistantStreamed = "";

  await log({
    kind: "portal_send",
    convoId: id,
    chars: text.length,
    resume: !!sessionId,
  });

  signal.throwIfAborted();
  bus.emit({
    kind: "portal_assistant_start",
    convoId: id,
    ts: Date.now(),
  });

  let result;
  try {
    result = await runAgentTurn({
      prompt: text,
      resumeSessionId: sessionId,
      abortSignal: signal,
      onAssistantText: (chunk) => {
        assistantStreamed += chunk;
        bus.emit({
          kind: "portal_assistant_delta",
          convoId: id,
          chunk,
        });
      },
      onToolUse: ({ toolUseId, name, input }) => {
        if (toolUses.has(toolUseId)) return;
        const tu: PortalToolUse = { name, input, ts: Date.now() };
        toolUses.set(toolUseId, tu);
        bus.emit({
          kind: "portal_tool_use",
          convoId: id,
          toolUseId,
          name,
          input,
          ts: tu.ts,
        });
      },
      onToolResult: ({ toolUseId, isError }) => {
        const toolUse = toolUses.get(toolUseId);
        if (!toolUse) return;
        toolUse.isError = isError;
        bus.emit({
          kind: "portal_tool_result",
          convoId: id,
          toolUseId,
          name: toolUse.name,
          isError,
          ts: Date.now(),
        });
      },
    });
  } catch (err) {
    signal.throwIfAborted();
    const msg = err instanceof Error ? err.message : String(err);
    bus.emit({
      kind: "portal_error",
      convoId: id,
      message: msg,
      ts: Date.now(),
    });
    await log({ kind: "portal_error", convoId: id, message: msg });
    throw err;
  }

  const completedToolUses = [...toolUses.values()];
  const replyText = result.text || assistantStreamed.trim() || "(no response)";
  const assistantMsg: PortalMsg = {
    role: "assistant",
    text: replyText,
    ts: Date.now(),
    toolUses: completedToolUses.length ? completedToolUses : undefined,
  };
  const savedSessionId = await updatePortal(id, async () => {
    signal.throwIfAborted();
    const state = await loadPortal(id);
    if (result.sessionId) state.sessionId = result.sessionId;
    state.messages.push(assistantMsg);
    state.updatedAt = assistantMsg.ts;
    await savePortal(state);
    return state.sessionId;
  });

  bus.emit({
    kind: "portal_assistant_done",
    convoId: id,
    text: replyText,
    sessionId: savedSessionId,
    ts: assistantMsg.ts,
  });

  await log({
    kind: "portal_reply",
    convoId: id,
    chars: replyText.length,
    toolCalls: completedToolUses.length,
    tokens: result.totalTokens,
    isError: result.isError,
  });

  return {
    reply: replyText,
    toolUses: completedToolUses,
    sessionId: savedSessionId,
    convoId: id,
  };
}
