import { useCallback, useEffect, useRef, useState } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { exitItem, reduceChat, type ChatItem, type ChatState } from "../lib/chat";
import { api } from "../lib/tauri";
import { errorMessage } from "../lib/util";

const MAX_ITEMS = 400;
const sessionKey = (projectId: string) => `trace.chat.session.${projectId}`;
const itemsKey = (projectId: string) => `trace.chat.items.${projectId}`;

function load(projectId: string): ChatState {
  try {
    const items = JSON.parse(localStorage.getItem(itemsKey(projectId)) ?? "[]") as ChatItem[];
    return { sessionId: localStorage.getItem(sessionKey(projectId)), items: Array.isArray(items) ? items : [] };
  } catch {
    return { sessionId: localStorage.getItem(sessionKey(projectId)), items: [] };
  }
}

/**
 * The conversation with Claude Code for one project: one session, resumed by each prompt, kept (with its
 * transcript) across restarts until the user starts a new one.
 */
export function useChat(projectId: string, enabled: boolean) {
  const [state, setState] = useState<ChatState>(() => load(projectId));
  const [running, setRunning] = useState(false);
  const sawResult = useRef(false);

  useEffect(() => {
    setState(load(projectId));
  }, [projectId]);
  useEffect(() => {
    if (state.sessionId) localStorage.setItem(sessionKey(projectId), state.sessionId);
    else localStorage.removeItem(sessionKey(projectId));
    localStorage.setItem(itemsKey(projectId), JSON.stringify(state.items.slice(-MAX_ITEMS)));
  }, [projectId, state]);

  useEffect(() => {
    if (!enabled) return;
    const offs: UnlistenFn[] = [];
    let cancelled = false;
    const keep = (p: Promise<UnlistenFn>) => p.then((fn) => (cancelled ? fn() : offs.push(fn)));
    keep(
      api.onClaudeEvent((e) => {
        if ((e as { type?: string })?.type === "result") sawResult.current = true;
        setState((s) => reduceChat(s, e));
      }),
    );
    keep(
      api.onClaudeExit(({ code, stderr }) => {
        setRunning(false);
        const item = exitItem(code, stderr, sawResult.current);
        if (item) setState((s) => ({ ...s, items: [...s.items, item] }));
      }),
    );
    return () => {
      cancelled = true;
      offs.forEach((f) => f());
    };
  }, [enabled]);

  const send = useCallback(
    async (prompt: string) => {
      const text = prompt.trim();
      if (!text || running) return;
      sawResult.current = false;
      setState((s) => ({ ...s, items: [...s.items, { kind: "user", text }] }));
      setRunning(true);
      try {
        await api.sendPrompt(text, state.sessionId);
      } catch (e) {
        setRunning(false);
        setState((s) => ({ ...s, items: [...s.items, { kind: "error", text: errorMessage(e) }] }));
      }
    },
    [running, state.sessionId],
  );

  const stop = useCallback(() => void api.cancelPrompt(), []);
  const reset = useCallback(() => setState({ items: [], sessionId: null }), []);

  return { items: state.items, sessionId: state.sessionId, running, send, stop, reset };
}
