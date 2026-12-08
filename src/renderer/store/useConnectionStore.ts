import { create } from 'zustand';
import type { AppSettings, SSHConnection } from '../../shared/types';
import { loadRecentConnectionIds, markRecentConnection } from '../connection/recent-connections';
import { applyRemoteOutputBuffer } from '../session/merge-remote-output';
import {
  buildRuntimeConnection,
  resolveSessionConnection,
} from '../session/resolve-session-connection';
import { useSessionStore } from '../session/useSessionStore';
import {
  TERMINAL_MODE_RESET_SEQUENCE,
  clearTerminalModeState,
  getTerminalModeStorage,
} from '../session/terminal/terminal-modes';

interface ConnectionState {
  connections: SSHConnection[];
  /** 最近成功连接过的连接 id，最近的排在前面 */
  recentConnectionIds: string[];

  // 连接操作
  loadConnections: () => Promise<void>;
  saveConnection: (connection: SSHConnection) => Promise<void>;
  deleteConnection: (connectionId: string) => Promise<void>;
  /** 按 id 顺序重排并持久化 */
  reorderConnections: (connectionIds: string[]) => Promise<void>;
  connect: (connection: SSHConnection, cols?: number, rows?: number, settings?: AppSettings) => Promise<boolean>;
  disconnect: (connectionId: string) => Promise<void>;
  reconnect: (connectionId: string) => Promise<boolean>;
}

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  connections: [],
  recentConnectionIds: loadRecentConnectionIds(),

  loadConnections: async () => {
    if (!window.electronAPI) return;
    const result = await window.electronAPI.getConnections();
    if (result.success && result.data) {
      set({ connections: result.data.connections });
    }
  },

  saveConnection: async (connection: SSHConnection) => {
    if (!window.electronAPI) return;
    const result = await window.electronAPI.saveConnection(connection);
    if (result.success) {
      await get().loadConnections();
    }
  },

  deleteConnection: async (connectionId: string) => {
    if (!window.electronAPI) return;
    const result = await window.electronAPI.deleteConnection(connectionId);
    if (result.success) {
      await get().loadConnections();
    }
  },

  reorderConnections: async (connectionIds: string[]) => {
    if (!window.electronAPI) return;
    const current = get().connections;
    const byId = new Map(current.map((item) => [item.id, item]));
    // 先乐观更新 UI，失败再回读
    const ordered: SSHConnection[] = [];
    connectionIds.forEach((id) => {
      const item = byId.get(id);
      if (item) {
        ordered.push(item);
        byId.delete(id);
      }
    });
    byId.forEach((item) => ordered.push(item));
    set({ connections: ordered });

    const result = await window.electronAPI.reorderConnections(connectionIds);
    if (!result.success) {
      await get().loadConnections();
    }
  },

  connect: async (connection: SSHConnection, cols?: number, rows?: number, settings?: AppSettings) => {
    if (!window.electronAPI) return false;

    // 每次建立全新 SSH 连接（新 PTY）前，清掉旧会话持久化的终端私有模式（如 ?1003h/?1006h 鼠标跟踪），
    // 防止新连上的普通 shell 继承旧 TUI 状态导致鼠标移动狂刷 ^[[<35;col;rowM。
    clearTerminalModeState(getTerminalModeStorage(), connection.id);
    const existingOutput = useSessionStore.getState().outputs[connection.id];
    if (existingOutput && !existingOutput.endsWith(TERMINAL_MODE_RESET_SEQUENCE)) {
      useSessionStore.getState().appendOutput(connection.id, TERMINAL_MODE_RESET_SEQUENCE);
    }

    const result = await window.electronAPI.sshConnect(connection, cols, rows, settings);
    if (!result.success) {
      return false;
    }

    // 只有已保存的连接才参与“最近连接”排序，临时会话不写入历史。
    if (get().connections.some((item) => item.id === connection.id)) {
      set({ recentConnectionIds: markRecentConnection(connection.id) });
    }

    // Web：把 connect 响应里的首包输出写入 store（补偿 WS 竞态）
    const initialOutput = result.data?.initialOutput;
    if (initialOutput) {
      applyRemoteOutputBuffer(connection.id, initialOutput);
    } else if (window.electronAPI.sshGetOutputBuffer) {
      // 兜底再拉一次缓冲（慢 MOTD / 重挂）
      try {
        const bufferResult = await window.electronAPI.sshGetOutputBuffer(connection.id);
        if (bufferResult.success && bufferResult.data?.data) {
          applyRemoteOutputBuffer(connection.id, bufferResult.data.data);
        }
      } catch {
        // ignore
      }
    }

    // 同步真实终端尺寸，避免 shell 按默认 cols 绘制后前端才 fit
    if (typeof cols === 'number' && typeof rows === 'number' && cols > 0 && rows > 0) {
      void window.electronAPI.sshResize(connection.id, cols, rows);
    }

    return true;
  },

  disconnect: async (connectionId: string) => {
    if (!window.electronAPI) return;
    await window.electronAPI.sshDisconnect(connectionId);
  },

  reconnect: async (connectionId: string) => {
    if (!window.electronAPI) return false;
    const { connections } = get();
    const session = useSessionStore.getState().sessions[connectionId];
    // 临时会话不在连接列表：用 session.connectionId / `-session-` 前缀解析基础配置
    const base = resolveSessionConnection(
      connections,
      connectionId,
      session?.connectionId,
    );
    if (!base) return false;
    return get().connect(buildRuntimeConnection(base, connectionId, session?.title || base.name));
  },
}));
