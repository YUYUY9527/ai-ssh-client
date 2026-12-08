import { create } from 'zustand';

import type {
  SSHConnection,
  Session,
  SessionPersistenceSettings,
  SessionScrollbackSnapshot,
  SSHSessionState,
} from '../../shared/types';
import { DEFAULT_SETTINGS } from '../../shared/constants';
import {
  persistSessionScrollbackSnapshot,
  removeSessionScrollbackSnapshot,
} from './session-scrollback';
import { prepareWindowForReplay } from './terminal/terminal-alt';
import {
  clearTerminalModeState,
  getTerminalModeStorage,
} from './terminal/terminal-modes';
import type { SessionOutputRecord, SessionRecord } from './session-types';
import { useAgentStore } from '../store/useAgentStore';

const FALLBACK_PERSISTENCE_SETTINGS: SessionPersistenceSettings = {
  maxPersistedSessions: DEFAULT_SETTINGS.maxPersistedSessions,
  maxScrollbackBytesPerSession: DEFAULT_SETTINGS.maxScrollbackBytesPerSession,
};

/**
 * 会话（重新）连上服务器时开一段新的 Agent 会话。
 *
 * 用户要求「每次重新连接服务器后新开一个 ai 会话，不要加载历史会话」——
 * 否则重连后 AI 会带着上次的任务上下文继续聊。这里覆盖所有入口：
 * 手动重连、自动重连、恢复重连与首次连接都走同一个状态跃迁。
 */
function startFreshAgentConversation(
  sessionId: string,
  previousState: Session['state'] | undefined,
  nextState: Session['state'] | undefined,
): void {
  if (nextState !== 'connected' || previousState === 'connected') {
    return;
  }
  useAgentStore.getState().startNewConversationForConnection(sessionId);
}

function deriveSessionState(
  state?: SSHSessionState,
): Session['state'] {
  if (!state) {
    return 'closed';
  }
  if (state.isConnecting && state.reconnectAttempts > 0) {
    return 'reconnecting';
  }
  if (state.isConnecting) {
    return 'connecting';
  }
  if (state.isConnected) {
    return 'connected';
  }
  if (state.lastError) {
    return 'error';
  }
  return 'closed';
}

function buildSessionFromConnection(
  connection: SSHConnection,
  overrides?: Partial<Session>,
): Session {
  // connectionId 可指向已保存连接；临时会话 id 与 connectionId 可不同
  return {
    id: overrides?.id ?? connection.id,
    connectionId: overrides?.connectionId ?? connection.id,
    title: overrides?.title ?? connection.name,
    state: overrides?.state ?? 'closed',
    isPinned: overrides?.isPinned,
    scrollbackKey: overrides?.scrollbackKey ?? connection.id,
    reconnectAttempts: overrides?.reconnectAttempts ?? 0,
    lastActiveAt: overrides?.lastActiveAt ?? Date.now(),
    lastError: overrides?.lastError,
    cwd: overrides?.cwd,
    restoredFromScrollback: overrides?.restoredFromScrollback,
  };
}

/**
 * 按字节上限裁剪终端输出，避免 Zustand 无限增长。
 * 超限时丢弃到下一个行首：重放时 chunk 从完整行开始，
 * 避免切断转义序列（如 \x1b[?1049h）导致终端状态解析错乱。
 * 同时保证 alt screen 状态：全屏程序（vim/nano）的 1049h 只在打开
 * 时发送一次、位于流头部，截断会滑掉它；若截断前处于 alt screen，
 * 在窗口头部补写进入序列，重放后终端状态机才不会错位。
 */
function boundSessionOutput(content: string, maxBytes: number): string {
  if (!content || maxBytes <= 0 || content.length <= maxBytes) {
    return content || '';
  }
  return prepareWindowForReplay(content, maxBytes);
}

function shouldClearRestoredFlag(patch: Partial<Session>): boolean {
  return patch.restoredFromScrollback === undefined
    && patch.state !== undefined
    && patch.state !== 'closed';
}

interface SessionStoreState {
  sessions: SessionRecord;
  orderedSessionIds: string[];
  activeSessionId: string | null;
  outputs: SessionOutputRecord;
  persistenceSettings: SessionPersistenceSettings;
  intentionalDisconnectIds: string[];
  registerSession: (connection: SSHConnection, overrides?: Partial<Session>) => Session;
  restoreSnapshots: (
    snapshots: SessionScrollbackSnapshot[],
    connections: SSHConnection[],
  ) => void;
  setActiveSession: (sessionId: string | null) => void;
  reorderSessions: (orderedSessionIds: string[]) => void;
  removeSession: (sessionId: string) => void;
  setSessionState: (sessionId: string, state: Partial<Session>) => void;
  syncSessionStateFromSsh: (sessionId: string, state: SSHSessionState) => void;
  appendOutput: (sessionId: string, data: string) => void;
  replaceOutput: (sessionId: string, data: string) => void;
  setSessionCwd: (sessionId: string, cwd: string) => void;
  setPersistenceSettings: (settings: Partial<SessionPersistenceSettings>) => void;
  persistSessionOutput: (sessionId: string) => void;
  markIntentionalDisconnect: (sessionId: string) => void;
  consumeIntentionalDisconnect: (sessionId: string) => boolean;
}

/** Stores runtime SSH session state independently from saved connection configs. */
export const useSessionStore = create<SessionStoreState>((set, get) => ({
  sessions: {},
  orderedSessionIds: [],
  activeSessionId: null,
  outputs: {},
  persistenceSettings: FALLBACK_PERSISTENCE_SETTINGS,
  intentionalDisconnectIds: [],

  registerSession: (connection, overrides) => {
    const session = buildSessionFromConnection(connection, overrides);
    set((state) => {
      const existing = state.sessions[session.id];
      return {
        sessions: {
          ...state.sessions,
          [session.id]: existing ? { ...existing, ...session } : session,
        },
        orderedSessionIds: state.orderedSessionIds.includes(session.id)
          ? state.orderedSessionIds
          : [...state.orderedSessionIds, session.id],
      };
    });
    return get().sessions[session.id] ?? session;
  },

  restoreSnapshots: (snapshots, connections) => {
    set((state) => {
      const sessions = { ...state.sessions };
      const outputs = { ...state.outputs };
      const orderedSessionIds = [...state.orderedSessionIds];

      snapshots.forEach((snapshot) => {
        if (sessions[snapshot.sessionId]) {
          return;
        }

        const connection = connections.find((item) => item.id === snapshot.connectionId);
        const title = snapshot.title || connection?.name || snapshot.connectionId;
        sessions[snapshot.sessionId] = {
          id: snapshot.sessionId,
          connectionId: snapshot.connectionId,
          title,
          state: 'closed',
          scrollbackKey: snapshot.sessionId,
          reconnectAttempts: 0,
          lastActiveAt: snapshot.updatedAt,
          cwd: snapshot.cwd,
          restoredFromScrollback: true,
        };
        outputs[snapshot.sessionId] = snapshot.content;
        orderedSessionIds.push(snapshot.sessionId);
      });

      return {
        sessions,
        outputs,
        orderedSessionIds,
        activeSessionId: state.activeSessionId ?? orderedSessionIds[0] ?? null,
      };
    });
  },

  setActiveSession: (sessionId) => {
    set((state) => ({
      activeSessionId: sessionId,
      sessions: sessionId && state.sessions[sessionId]
        ? {
            ...state.sessions,
            [sessionId]: {
              ...state.sessions[sessionId],
              lastActiveAt: Date.now(),
            },
          }
        : state.sessions,
    }));
  },

  reorderSessions: (orderedSessionIds) => {
    set({ orderedSessionIds });
  },

  removeSession: (sessionId) => {
    set((state) => {
      const nextSessions = { ...state.sessions };
      const nextOutputs = { ...state.outputs };
      delete nextSessions[sessionId];
      delete nextOutputs[sessionId];

      const orderedSessionIds = state.orderedSessionIds.filter((item) => item !== sessionId);
      const activeSessionId = state.activeSessionId === sessionId
        ? orderedSessionIds[0] ?? null
        : state.activeSessionId;

      return {
        sessions: nextSessions,
        outputs: nextOutputs,
        orderedSessionIds,
        activeSessionId,
      };
    });
    removeSessionScrollbackSnapshot(sessionId);
    clearTerminalModeState(getTerminalModeStorage(), sessionId);
  },

  setSessionState: (sessionId, patch) => {
    const previousState = get().sessions[sessionId]?.state;
    set((state) => {
      const current = state.sessions[sessionId];
      if (!current) {
        return state;
      }

      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...current,
            ...patch,
            ...(shouldClearRestoredFlag(patch) ? { restoredFromScrollback: false } : null),
          },
        },
      };
    });
    startFreshAgentConversation(sessionId, previousState, get().sessions[sessionId]?.state);
  },

  syncSessionStateFromSsh: (sessionId, sshState) => {
    const previousState = get().sessions[sessionId]?.state;
    set((state) => {
      const current = state.sessions[sessionId];
      if (!current) {
        return state;
      }

      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...current,
            state: deriveSessionState(sshState),
            reconnectAttempts: sshState.reconnectAttempts,
            lastError: sshState.lastError,
            restoredFromScrollback: false,
            lastActiveAt: Date.now(),
          },
        },
      };
    });
    startFreshAgentConversation(sessionId, previousState, get().sessions[sessionId]?.state);
  },

  appendOutput: (sessionId, data) => {
    if (!data) {
      return;
    }

    set((state) => {
      const maxBytes = state.persistenceSettings.maxScrollbackBytesPerSession;
      const merged = `${state.outputs[sessionId] || ''}${data}`;
      return {
        outputs: {
          ...state.outputs,
          [sessionId]: boundSessionOutput(merged, maxBytes),
        },
      };
    });
  },

  replaceOutput: (sessionId, data) => {
    set((state) => {
      const maxBytes = state.persistenceSettings.maxScrollbackBytesPerSession;
      return {
        outputs: {
          ...state.outputs,
          [sessionId]: boundSessionOutput(data || '', maxBytes),
        },
      };
    });
  },

  setSessionCwd: (sessionId, cwd) => {
    get().setSessionState(sessionId, { cwd });
  },

  setPersistenceSettings: (settings) => {
    set((state) => ({
      persistenceSettings: {
        ...state.persistenceSettings,
        ...settings,
      },
    }));
  },

  persistSessionOutput: (sessionId) => {
    const state = get();
    const session = state.sessions[sessionId];
    if (!session) {
      return;
    }

    persistSessionScrollbackSnapshot(
      session,
      state.outputs[sessionId] || '',
      state.persistenceSettings,
    );
  },

  markIntentionalDisconnect: (sessionId) => {
    set((state) => ({
      intentionalDisconnectIds: state.intentionalDisconnectIds.includes(sessionId)
        ? state.intentionalDisconnectIds
        : [...state.intentionalDisconnectIds, sessionId],
    }));
  },

  consumeIntentionalDisconnect: (sessionId) => {
    const isIntentional = get().intentionalDisconnectIds.includes(sessionId);
    if (!isIntentional) {
      return false;
    }

    set((state) => ({
      intentionalDisconnectIds: state.intentionalDisconnectIds.filter((item) => item !== sessionId),
    }));
    return true;
  },
}));
