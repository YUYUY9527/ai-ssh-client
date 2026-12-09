import { useEffect, useState, useRef, useCallback } from 'react';
import {
  X,
  Wifi,
  WifiOff,
  Loader2,
  Copy,
  RefreshCw,
  Edit3,
  MoreVertical,
  ChevronRight,
  Columns2,
  Rows2,
} from 'lucide-react';
import { AssistantHost } from '../assistant/AssistantHost';
import { useConnectionStore } from '../store/useConnectionStore';
import { useAIStore } from '../store/useAIStore';
import { useAgentStore } from '../store/useAgentStore';
import { useSftpTransferStore } from '../store/useSftpTransferStore';
import { useTheme } from '../hooks/useTheme';
import { useI18n } from '../i18n';
import type { CommandSuggestion, HostTrustPromptEvent, SSHConnection, Session, SshKeyboardInteractivePrompt } from '../../shared/types';
import type { AppSettings } from '../../shared/types';
import { useSessionBridge } from '../session/useSessionBridge';
import { useSessionRecovery } from '../session/useSessionRecovery';
import {
  buildRuntimeConnection,
  resolveSessionConnection,
} from '../session/resolve-session-connection';
import { useSessionStore } from '../session/useSessionStore';
import { AppFooter } from './AppFooter';
import { AppShell } from './AppShell';
import { ModalHost } from './ModalHost';
import { ToastHost, type AppToast } from './ToastHost';
import { VersionUpdateBanner } from './VersionUpdateBanner';
import { WorkspaceHeader } from './WorkspaceHeader';
import { SessionWorkspace } from '../workspace/SessionWorkspace';
import { WorkspaceTabs } from '../workspace/WorkspaceTabs';
import { useWorkspaceStore } from '../workspace/useWorkspaceStore';
import { collectLeaves } from '../workspace/paneLayout';

// Tab 类型
interface Tab {
  id: string;
  name: string;
  envTag?: 'prod' | 'staging' | 'dev' | 'test';
  isConnected: boolean;
  isConnecting: boolean;
  lastError?: string;
  restoredFromScrollback?: boolean;
  state?: Session['state'];
}

function areTabsEqual(left: Tab[], right: Tab[]): boolean {
  return left.length === right.length
    && left.every((tab, index) => {
      const next = right[index];
      return next
        && tab.id === next.id
        && tab.name === next.name
        && tab.envTag === next.envTag
        && tab.isConnected === next.isConnected
        && tab.isConnecting === next.isConnecting
        && tab.state === next.state
        && tab.restoredFromScrollback === next.restoredFromScrollback
        && tab.lastError === next.lastError;
    });
}

// 拖拽状态
interface DragState {
  isDragging: boolean;
  draggedTabId: string | null;
  dragOverTabId: string | null;
}

export function AppController() {
  const { t } = useI18n();
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<'terminal' | 'ssh' | 'keys' | 'providers' | 'agent' | 'mcp' | 'language' | 'password' | 'audit'>('terminal');
  // Web 部署下若仍使用默认登录密码，显示提醒横幅。
  const [showDefaultPasswordBanner, setShowDefaultPasswordBanner] = useState(false);
  const [pendingCommand, setPendingCommand] = useState<CommandSuggestion | null>(null);
  const [hostTrustQueue, setHostTrustQueue] = useState<HostTrustPromptEvent[]>([]);
  const pendingHostTrust = hostTrustQueue[0] ?? null;
  const [keyboardPromptQueue, setKeyboardPromptQueue] = useState<SshKeyboardInteractivePrompt[]>([]);
  const pendingKeyboardPrompt = keyboardPromptQueue[0] ?? null;
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [showConnectionDropdown, setShowConnectionDropdown] = useState(false);
  const [editingConnection, setEditingConnection] = useState<SSHConnection | null>(null);
  const [deletingConnection, setDeletingConnection] = useState<string | null>(null);
  const setBrowserView = useSftpTransferStore((state) => state.setBrowserView);
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionTestResult, setConnectionTestResult] = useState<{ success: boolean; message: string } | null>(null);
  const [toasts, setToasts] = useState<AppToast[]>([]);

  const commandStatusTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const intentionalDisconnectsRef = useRef<Set<string>>(new Set());

  // Tab右键菜单
  const [tabContextMenu, setTabContextMenu] = useState<{ x: number; y: number; tabId: string; tabName: string } | null>(null);
  const tabContextMenuRef = useRef<HTMLDivElement>(null);
  const connectionDropdownRef = useRef<HTMLDivElement>(null);

  // 拖拽状态
  const [dragState, setDragState] = useState<DragState>({
    isDragging: false,
    draggedTabId: null,
    dragOverTabId: null,
  });

  const { theme, changeTheme, settings, updateSettings } = useTheme();
  const {
    connections,
    loadConnections,
    connect,
    reconnect,
    disconnect,
    deleteConnection,
  } = useConnectionStore();
  const { loadProviders } = useAIStore();
  const registerSession = useSessionStore((state) => state.registerSession);
  const removeSession = useSessionStore((state) => state.removeSession);
  const sessionRecords = useSessionStore((state) => state.sessions);
  const sessionIds = useSessionStore((state) => state.orderedSessionIds);
  const setActiveSession = useSessionStore((state) => state.setActiveSession);
  const setSessionState = useSessionStore((state) => state.setSessionState);
  const markIntentionalDisconnect = useSessionStore((state) => state.markIntentionalDisconnect);
  const isSftpSidebarOpen = useWorkspaceStore((state) => state.isSftpSidebarOpen);
  const setSftpSidebarOpen = useWorkspaceStore((state) => state.setSftpSidebarOpen);
  const toggleSftpSidebar = useWorkspaceStore((state) => state.toggleSftpSidebar);
  const paneRoot = useWorkspaceStore((state) => state.paneRoot);
  const splitPane = useWorkspaceStore((state) => state.splitPane);
  const replacePane = useWorkspaceStore((state) => state.replacePane);
  const prunePanes = useWorkspaceStore((state) => state.prunePanes);
  const resetLayout = useWorkspaceStore((state) => state.resetLayout);
  const paneLeafIds = paneRoot ? collectLeaves(paneRoot) : [];

  useSessionRecovery(connections, settings);

  // 打开的标签页
  const [openTabs, setOpenTabs] = useState<Tab[]>([]);

  // 命令执行状态
  const [commandStatus, setCommandStatus] = useState<{ command: string; status: 'pending' | 'success' | 'error'; timestamp: number } | null>(null);

  useEffect(() => {
    useAgentStore.getState().syncFromSettings(settings);
  }, [settings]);

  useEffect(() => {
    useAgentStore.getState().setActiveConnection(activeTabId);
  }, [activeTabId]);

  // 文件管理面板常驻：开启后默认展开在终端左侧（仍可用顶栏按钮临时收起/展开）
  const fileManagerPersistent = settings.fileManagerPersistent ?? false;
  useEffect(() => {
    if (fileManagerPersistent && activeTabId) {
      setSftpSidebarOpen(true);
    }
  }, [activeTabId, fileManagerPersistent, setSftpSidebarOpen]);

  // Web 部署：查询登录状态，仍使用默认密码时提示尽快修改。
  useEffect(() => {
    const getAuthStatus = window.electronAPI?.getAuthStatus;
    if (!getAuthStatus) return;
    let cancelled = false;
    void getAuthStatus().then((result) => {
      if (cancelled) return;
      if (result.success && result.data?.usingDefaultPassword) {
        setShowDefaultPasswordBanner(true);
      }
    }).catch(() => {
      // 状态查询失败不影响主流程，静默忽略。
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const updateTabState = (
    connectionId: string,
    state: { isConnected: boolean; isConnecting: boolean },
  ) => {
    setOpenTabs(prev => prev.map(tab =>
      tab.id === connectionId
        ? { ...tab, isConnected: state.isConnected, isConnecting: state.isConnecting }
        : tab
    ));
  };

  const handleConnectionClose = (connectionId: string) => {
    setOpenTabs(prev => prev.map(tab =>
      tab.id === connectionId
        ? { ...tab, isConnected: false, isConnecting: false }
        : tab
    ));
  };

  const markSessionConnectResult = (
    sessionId: string,
    success: boolean,
    lastError?: string,
  ) => {
    setSessionState(sessionId, success
      ? {
          state: 'connected',
          reconnectAttempts: 0,
          lastActiveAt: Date.now(),
          lastError: undefined,
          restoredFromScrollback: false,
        }
      : {
          state: 'error',
          reconnectAttempts: 0,
          lastActiveAt: Date.now(),
          lastError,
          restoredFromScrollback: false,
        });
  };

  const handleTabClick = (tabId: string) => {
    // 分屏时点击了不在两个面板里的标签，则用它替换主面板，保持双屏结构
    // 分屏时点击了不在任何面板里的标签，则用它替换当前聚焦的面板，保持分屏结构
    if (paneLeafIds.length > 1 && activeTabId && paneLeafIds.includes(activeTabId) && !paneLeafIds.includes(tabId)) {
      replacePane(activeTabId, tabId);
    }
    setActiveTabId(tabId);
    setActiveSession(tabId);
    useAgentStore.getState().setActiveConnection(tabId);
  };

  const handleCloseTab = async (e: React.MouseEvent, tabId: string) => {
    e.stopPropagation();
    const { disconnect } = useConnectionStore.getState();
    markIntentionalDisconnect(tabId);
    intentionalDisconnectsRef.current.add(tabId);
    await disconnect(tabId);
    removeSession(tabId);
    useSftpTransferStore.getState().clearBrowserState(tabId);
    setOpenTabs(prev => prev.filter(tab => tab.id !== tabId));
    if (activeTabId === tabId) {
      const remainingTabs = openTabs.filter(tab => tab.id !== tabId);
      if (remainingTabs.length > 0) {
        setActiveTabId(remainingTabs[0].id);
        setActiveSession(remainingTabs[0].id);
        useAgentStore.getState().setActiveConnection(remainingTabs[0].id);
      } else {
        setActiveTabId(null);
        setActiveSession(null);
        setSftpSidebarOpen(false);
      }
    }
  };

  const handleConnect = async (connectionId: string, connectionName: string) => {
    const { connections, connect } = useConnectionStore.getState();
    const fullConnection = connections.find(c => c.id === connectionId);

    if (!fullConnection) {
      return;
    }

    // 检查是否已打开该连接
    const existingTab = openTabs.find(tab => tab.id === connectionId);
    if (existingTab) {
      setActiveTabId(connectionId);
      setActiveSession(connectionId);
      return;
    }

    // 添加新标签页（初始状态为连接中）
    const newTab = { id: connectionId, name: connectionName || fullConnection.name, isConnected: false, isConnecting: true };
    setOpenTabs(prev => [...prev, newTab]);
    setActiveTabId(connectionId);
    registerSession(fullConnection, { state: 'connecting', lastActiveAt: Date.now() });
    setActiveSession(connectionId);
    useAgentStore.getState().setActiveConnection(connectionId);

    // 建连前按当前视口估算接近真实的初始 PTY 行列数，减少连上后的二次重排与多余 resize
    const estimateInitialTerminalSize = (): { cols: number; rows: number } => {
      if (typeof window === 'undefined') return { cols: 120, rows: 32 };
      const fontSize = Math.max(10, Math.min(28, Number(settings?.fontSize) || 14));
      const mainEl = document.querySelector('.app-main') as HTMLElement | null;
      const sidebarWidth = useWorkspaceStore.getState().isSftpSidebarOpen
        ? useWorkspaceStore.getState().sftpSidebarWidth
        : 0;
      const availWidth = Math.max(320, (mainEl?.clientWidth || window.innerWidth) - sidebarWidth - 28);
      const availHeight = Math.max(200, (mainEl?.clientHeight || (window.innerHeight - 110)) - 44);
      const charWidth = fontSize * 0.6;
      const lineHeight = fontSize * 1.28;
      return {
        cols: Math.max(40, Math.min(300, Math.floor(availWidth / charWidth))),
        rows: Math.max(12, Math.min(120, Math.floor(availHeight / lineHeight))),
      };
    };
    const { cols: initCols, rows: initRows } = estimateInitialTerminalSize();

    // 执行连接并检查返回值
    const success = await connect(fullConnection, initCols, initRows, settings);
    markSessionConnectResult(connectionId, success);

    // 根据连接结果更新标签页状态
    setOpenTabs(prev => prev.map(tab =>
      tab.id === connectionId
        ? { ...tab, isConnecting: false, isConnected: success }
        : tab
    ));
  };

  const handleReconnect = async (tabId: string) => {
    setSessionState(tabId, {
      state: 'reconnecting',
      lastActiveAt: Date.now(),
    });
    setOpenTabs(prev => prev.map(tab =>
      tab.id === tabId ? { ...tab, isConnecting: true } : tab
    ));
    const result = await reconnect(tabId);
    markSessionConnectResult(tabId, result);
    if (!result) {
      setOpenTabs(prev => prev.map(tab =>
        tab.id === tabId ? { ...tab, isConnecting: false, isConnected: false } : tab
      ));
    }
  };

  const handleApproveCommand = async () => {
    if (pendingCommand) {
      // 先缓存命令，避免闭包问题
      const command = pendingCommand.command;
      const connectionId = useSessionStore.getState().activeSessionId;
      setCommandStatus({ command, status: 'pending', timestamp: Date.now() });
      const result = connectionId && window.electronAPI
        ? await window.electronAPI.sshExecute(connectionId, `${command}\n`)
        : undefined;
      setPendingCommand(null);

      if (!result?.success) {
        setCommandStatus({ command, status: 'error', timestamp: Date.now() });
        if (commandStatusTimeoutRef.current) {
          clearTimeout(commandStatusTimeoutRef.current);
        }
        commandStatusTimeoutRef.current = setTimeout(() => setCommandStatus(null), 3000);
        return;
      }

      setCommandStatus(prev => prev?.command === command ? { ...prev, status: 'success' } : prev);
      if (commandStatusTimeoutRef.current) {
        clearTimeout(commandStatusTimeoutRef.current);
      }
      commandStatusTimeoutRef.current = setTimeout(() => setCommandStatus(null), 2000);
    }
  };

  const handlePasteToAI = useCallback((_text: string) => {
    // 终端内部已直接将选中内容粘贴到当前会话的 TerminalAgentDock 输入框并聚焦
  }, []);

  const handleRejectCommand = () => {
    setPendingCommand(null);
  };

  // 响应主机指纹确认：接受后落盘并继续握手
  const respondHostTrust = useCallback(async (accepted: boolean) => {
    const requestId = hostTrustQueue[0]?.requestId;
    if (!requestId || !window.electronAPI?.sshRespondHostTrust) {
      return;
    }
    setHostTrustQueue((queue) => queue.filter((prompt) => prompt.requestId !== requestId));
    await window.electronAPI.sshRespondHostTrust(requestId, accepted);
  }, [hostTrustQueue]);

  const handleAcceptHostTrust = useCallback(() => {
    void respondHostTrust(true);
  }, [respondHostTrust]);

  const handleRejectHostTrust = useCallback(() => {
    void respondHostTrust(false);
  }, [respondHostTrust]);

  // 监听后端主机指纹确认请求
  useEffect(() => {
    if (!window.electronAPI?.onSshHostTrustPrompt) {
      return undefined;
    }
    return window.electronAPI.onSshHostTrustPrompt((prompt) => {
      setHostTrustQueue((queue) => (
        queue.some((item) => item.requestId === prompt.requestId)
          ? queue
          : [...queue, prompt]
      ));
    });
  }, []);

  const handleSubmitKeyboardPrompt = useCallback((requestId: string, answers: string[]) => {
    setKeyboardPromptQueue((queue) => queue.filter((item) => item.requestId !== requestId));
    void window.electronAPI?.sshRespondKeyboardInteractive?.(requestId, answers, false);
  }, []);

  const handleCancelKeyboardPrompt = useCallback((requestId: string) => {
    setKeyboardPromptQueue((queue) => queue.filter((item) => item.requestId !== requestId));
    void window.electronAPI?.sshRespondKeyboardInteractive?.(requestId, [], true);
  }, []);

  // 监听 SSH 键盘交互认证（2FA / OTP / PAM）请求
  useEffect(() => {
    if (!window.electronAPI?.onSshKeyboardInteractivePrompt) {
      return undefined;
    }
    return window.electronAPI.onSshKeyboardInteractivePrompt((prompt) => {
      setKeyboardPromptQueue((queue) => (
        queue.some((item) => item.requestId === prompt.requestId)
          ? queue
          : [...queue, prompt]
      ));
    });
  }, []);

  const dismissToast = useCallback((toastId: string) => {
    const timer = toastTimersRef.current.get(toastId);
    if (timer) {
      clearTimeout(timer);
      toastTimersRef.current.delete(toastId);
    }
    setToasts(prev => prev.filter(toast => toast.id !== toastId));
  }, []);

  const showToast = useCallback((toast: Omit<AppToast, 'id'>) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setToasts(prev => [...prev.slice(-2), { ...toast, id }]);
    const timer = setTimeout(() => dismissToast(id), 5000);
    toastTimersRef.current.set(id, timer);
  }, [dismissToast]);

  useSessionBridge({
    connections,
    settings,
    onTransferToast: showToast,
    onSessionStateChange: updateTabState,
    onSessionClosed: (connectionId) => {
      handleConnectionClose(connectionId);
    },
    translate: t,
  });

  useEffect(() => {
    const toTab = (sessionId: string): Tab | null => {
      const session = sessionRecords[sessionId];
      if (!session) {
        return null;
      }

      const conn = connections.find((item) => item.id === session.connectionId || item.id === session.id);
      return {
        id: session.id,
        name: session.title,
        envTag: conn?.envTag,
        isConnected: session.state === 'connected',
        isConnecting: session.state === 'connecting' || session.state === 'reconnecting',
        lastError: session.lastError,
        restoredFromScrollback: session.restoredFromScrollback,
        state: session.state,
      };
    };

    setOpenTabs((previousTabs) => {
      const nextTabs = previousTabs
        .map((tab) => toTab(tab.id))
        .filter((tab): tab is Tab => Boolean(tab));

      sessionIds.forEach((sessionId) => {
        if (nextTabs.some((tab) => tab.id === sessionId)) {
          return;
        }

        const nextTab = toTab(sessionId);
        if (nextTab) {
          nextTabs.push(nextTab);
        }
      });

      return areTabsEqual(previousTabs, nextTabs) ? previousTabs : nextTabs;
    });

    if (!activeTabId && sessionIds.length > 0) {
      setActiveTabId(sessionIds[0]);
      if (useSessionStore.getState().activeSessionId !== sessionIds[0]) {
        setActiveSession(sessionIds[0]);
      }
    }
  }, [activeTabId, connections, sessionIds, sessionRecords, setActiveSession]);

  useEffect(() => {
    if (!window.electronAPI) {
      return;
    }

    loadConnections();
    loadProviders();
    void window.electronAPI.getAgentTaskHistory?.().then((result) => {
      if (!result?.success) return;
      useAgentStore.getState().setTaskHistory(result.data.tasks);
    });

    return () => {
      if (commandStatusTimeoutRef.current != null) {
        clearTimeout(commandStatusTimeoutRef.current);
        commandStatusTimeoutRef.current = null;
      }
      for (const timer of toastTimersRef.current.values()) {
        clearTimeout(timer);
      }
      toastTimersRef.current.clear();
    };
  }, [
    loadConnections,
    loadProviders,
  ]);

  const getConnectionStatus = () => {
    const currentTab = openTabs.find(tab => tab.id === activeTabId);
    if (!currentTab) return { icon: <WifiOff className="w-3 h-3" />, text: t('connection.status.disconnected'), color: 'text-fg-muted' };
    if (currentTab.restoredFromScrollback) return { icon: <WifiOff className="w-3 h-3" />, text: t('connection.status.restored'), color: 'text-fg-muted' };
    if (currentTab.state === 'reconnecting') return { icon: <Loader2 className="w-3 h-3 animate-spin" />, text: t('connection.status.reconnecting'), color: 'text-warning' };
    if (currentTab.isConnecting) return { icon: <Loader2 className="w-3 h-3 animate-spin" />, text: t('connection.status.connecting'), color: 'text-warning' };
    if (currentTab.isConnected) return { icon: <Wifi className="w-3 h-3" />, text: t('connection.status.connected'), color: 'text-success' };
    if (currentTab.state === 'error') return { icon: <WifiOff className="w-3 h-3" />, text: t('connection.status.error'), color: 'text-danger' };
    return { icon: <WifiOff className="w-3 h-3" />, text: t('connection.status.closed'), color: 'text-danger' };
  };

  const status = getConnectionStatus();
  const transferTasks = useSftpTransferStore((state) => state.tasks);
  const activeTransferSummary = (() => {
    const scopeTasks = activeTabId
      ? transferTasks.filter((task) => task.connectionId === activeTabId)
      : transferTasks;
    const activeTasks = scopeTasks.filter(
      (task) => !['completed', 'skipped', 'canceled', 'interrupted', 'failed', 'handed-off'].includes(task.status),
    );
    if (activeTasks.length === 0) {
      return null;
    }

    const progress = Math.round(
      activeTasks.reduce((sum, task) => sum + Math.max(0, Math.min(100, task.progress)), 0)
        / activeTasks.length,
    );

    return {
      count: activeTasks.length,
      progress,
    };
  })();

  // Tab右键菜单处理
  const handleTabContextMenu = (e: React.MouseEvent, tab: Tab) => {
    e.preventDefault();
    setTabContextMenu({ x: e.clientX, y: e.clientY, tabId: tab.id, tabName: tab.name });
  };

  // 复制连接（临时会话，不保存到连接列表）
  const handleCopyConnection = async () => {
    if (!tabContextMenu) return;
    const { tabId } = tabContextMenu;
    const conns = useConnectionStore.getState().connections;
    const sourceSession = useSessionStore.getState().sessions[tabId];
    // 源可能是已保存连接，也可能是已复制的临时会话
    const baseConnection = resolveSessionConnection(
      conns,
      tabId,
      sourceSession?.connectionId,
    );
    if (baseConnection && window.electronAPI) {
      const newConnectionId = `${baseConnection.id}-session-${Date.now()}`;
      const newConnection = buildRuntimeConnection(
        baseConnection,
        newConnectionId,
        `${baseConnection.name} ${t('connection.copySuffix')}`,
      );
      // 不保存到连接列表；session.connectionId 指向基础配置以便重连
      const newTab = { id: newConnectionId, name: newConnection.name, isConnected: false, isConnecting: true };
      setOpenTabs(prev => [...prev, newTab]);
      setActiveTabId(newConnectionId);
      registerSession(newConnection, {
        connectionId: baseConnection.id,
        state: 'connecting',
        lastActiveAt: Date.now(),
      });
      setActiveSession(newConnectionId);

      const copyFontSize = Math.max(10, Math.min(28, Number(settings?.fontSize) || 14));
      const copyMain = typeof document !== 'undefined'
        ? (document.querySelector('.app-main') as HTMLElement | null)
        : null;
      const copyCols = typeof window !== 'undefined'
        ? Math.max(40, Math.min(300, Math.floor(Math.max(320, (copyMain?.clientWidth || window.innerWidth) - 28) / (copyFontSize * 0.6))))
        : 120;
      const copyRows = typeof window !== 'undefined'
        ? Math.max(12, Math.min(120, Math.floor(Math.max(200, (copyMain?.clientHeight || (window.innerHeight - 110)) - 44) / (copyFontSize * 1.28))))
        : 32;
      const result = await window.electronAPI.sshConnect(newConnection, copyCols, copyRows, settings);
      markSessionConnectResult(newConnectionId, result.success, result.success ? undefined : result.error);
      setOpenTabs(prev => prev.map(tab =>
        tab.id === newConnectionId
          ? { ...tab, isConnecting: false, isConnected: result.success }
          : tab
      ));
    }
    setTabContextMenu(null);
  };

  // 重新连接
  const handleReconnectTab = async () => {
    if (!tabContextMenu) return;
    const { tabId } = tabContextMenu;
    await handleReconnect(tabId);
    setTabContextMenu(null);
  };

  // 关闭当前标签页
  const handleCloseCurrentTab = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (tabContextMenu) {
      handleCloseTab(e, tabContextMenu.tabId);
    }
    setTabContextMenu(null);
  };

  // 关闭其他标签页
  const handleCloseOtherTabs = async () => {
    if (!tabContextMenu) return;
    const { tabId } = tabContextMenu;
    const tabsToClose = openTabs.filter(tab => tab.id !== tabId);
    tabsToClose.forEach(tab => {
      markIntentionalDisconnect(tab.id);
      intentionalDisconnectsRef.current.add(tab.id);
    });
    // 等待所有断开连接完成
    await Promise.all(tabsToClose.map(tab => disconnect(tab.id)));
    tabsToClose.forEach((tab) => {
      removeSession(tab.id);
      useSftpTransferStore.getState().clearBrowserState(tab.id);
    });
    setOpenTabs([openTabs.find(tab => tab.id === tabId)!]);
    setActiveTabId(tabId);
    setActiveSession(tabId);
    setTabContextMenu(null);
  };

  // 关闭所有标签页
  const handleCloseAllTabs = async () => {
    openTabs.forEach(tab => {
      markIntentionalDisconnect(tab.id);
      intentionalDisconnectsRef.current.add(tab.id);
    });
    // 等待所有断开连接完成
    await Promise.all(openTabs.map(tab => disconnect(tab.id)));
    openTabs.forEach((tab) => {
      removeSession(tab.id);
      useSftpTransferStore.getState().clearBrowserState(tab.id);
    });
    setOpenTabs([]);
    setActiveTabId(null);
    setActiveSession(null);
    useAgentStore.getState().setActiveConnection(null);
    setSftpSidebarOpen(false);
    setTabContextMenu(null);
  };

  // 编辑连接
  const handleEditConnection = () => {
    if (!tabContextMenu) return;
    const { tabId } = tabContextMenu;
    const connection = connections.find(c => c.id === tabId);
    if (connection) {
      setEditingConnection(connection);
    }
    setTabContextMenu(null);
  };

  // 删除连接
  const handleDeleteConnection = async () => {
    if (!deletingConnection) return;
    await deleteConnection(deletingConnection);
    // 如果该连接有打开的标签页，也关闭它
    const existingTab = openTabs.find(tab => tab.id === deletingConnection);
    if (existingTab) {
      markIntentionalDisconnect(deletingConnection);
      intentionalDisconnectsRef.current.add(deletingConnection);
      await disconnect(deletingConnection);
      removeSession(deletingConnection);
      useSftpTransferStore.getState().clearBrowserState(deletingConnection);
      setOpenTabs(prev => prev.filter(tab => tab.id !== deletingConnection));
      if (activeTabId === deletingConnection) {
        setSftpSidebarOpen(false);
      }
    }
    setDeletingConnection(null);
  };

  // 拖拽相关
  const handleDragStart = (e: React.DragEvent, tabId: string) => {
    setDragState({ isDragging: true, draggedTabId: tabId, dragOverTabId: null });
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', tabId);
    // 自定义类型，便于工作区区分「拖标签」与其他拖拽（如拖连接）
    e.dataTransfer.setData('application/x-workspace-tab', tabId);
  };

  const handleDragOver = (e: React.DragEvent, tabId: string) => {
    e.preventDefault();
    if (dragState.draggedTabId && dragState.draggedTabId !== tabId) {
      setDragState(prev => ({ ...prev, dragOverTabId: tabId }));
    }
  };

  const handleDragLeave = () => {
    setDragState(prev => ({ ...prev, dragOverTabId: null }));
  };

  const handleDrop = (e: React.DragEvent, targetTabId: string) => {
    e.preventDefault();
    const draggedTabId = e.dataTransfer.getData('text/plain');

    if (draggedTabId && draggedTabId !== targetTabId) {
      setOpenTabs(prev => {
        const tabs = [...prev];
        const draggedIndex = tabs.findIndex(t => t.id === draggedTabId);
        const targetIndex = tabs.findIndex(t => t.id === targetTabId);

        if (draggedIndex !== -1 && targetIndex !== -1) {
          const [draggedTab] = tabs.splice(draggedIndex, 1);
          tabs.splice(targetIndex, 0, draggedTab);
        }
        return tabs;
      });
    }

    setDragState({ isDragging: false, draggedTabId: null, dragOverTabId: null });
  };

  const handleDragEnd = () => {
    setDragState({ isDragging: false, draggedTabId: null, dragOverTabId: null });
  };

  // 点击外部关闭右键菜单与连接下拉（结合 composedPath，避免按钮内图标切换卸载触发误关闭）
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      const isInside = (container: HTMLElement | null) =>
        Boolean(container && ((target && container.contains(target)) || path.includes(container)));
      if (tabContextMenuRef.current && !isInside(tabContextMenuRef.current)) {
        setTabContextMenu(null);
      }
      if (connectionDropdownRef.current && !isInside(connectionDropdownRef.current)) {
        setShowConnectionDropdown(false);
      }
    };
    if (tabContextMenu || showConnectionDropdown) {
      document.addEventListener('click', handleClickOutside);
      return () => document.removeEventListener('click', handleClickOutside);
    }
  }, [tabContextMenu, showConnectionDropdown]);

  // 测试连接
  const handleTestConnection = async () => {
    if (!editingConnection?.host || !editingConnection?.username) {
      setConnectionTestResult({ success: false, message: t('connection.fillHostAndUser') });
      return;
    }

    setTestingConnection(true);
    setConnectionTestResult(null);

    try {
      if (window.electronAPI) {
        const result = await window.electronAPI.sshTestConnection(editingConnection);
        if (result.success) {
          setConnectionTestResult({ success: true, message: t('connection.testSuccess') });
        } else {
          setConnectionTestResult({ success: false, message: result.error || t('connection.testFailed') });
        }
      }
    } catch (error) {
      setConnectionTestResult({ success: false, message: (error as Error).message });
    } finally {
      setTestingConnection(false);
    }
  };

  // 粘贴命令到终端
  const handlePasteCommand = useCallback((command: string) => {
    if ((window as any).writeToTerminal) {
      (window as any).writeToTerminal(command);
    }
  }, []);

  // 保存设置
  const handleSaveSettings = async (newSettings: AppSettings) => {
    if (window.electronAPI) {
      const result = await window.electronAPI.saveSettings(newSettings);
      if (!result.success) {
        throw new Error(result.error || t('settings.saveFailed'));
      }
    }
    updateSettings(newSettings);

    // 同步更新智能体配置
    useAgentStore.getState().syncFromSettings(newSettings);
  };

  /** 终端工具栏等局部改动：合并后落盘，避免只改本地 state */
  const handleSettingsPatch = useCallback(async (patch: Partial<AppSettings>) => {
    const newSettings = { ...settings, ...patch };
    updateSettings(newSettings);
    if (window.electronAPI) {
      await window.electronAPI.saveSettings(newSettings);
    }
    useAgentStore.getState().syncFromSettings(newSettings);
  }, [settings, updateSettings]);

  const handleSaveConnection = async () => {
    if (!editingConnection?.name || !editingConnection?.host || !editingConnection?.username) {
      return;
    }

    const connectionToSave = {
      ...editingConnection,
      id: editingConnection.id || Date.now().toString(),
    };
    await useConnectionStore.getState().saveConnection(connectionToSave);
    setEditingConnection(null);
    setConnectionTestResult(null);
  };

  const handleCreateConnection = () => {
    setEditingConnection({ id: '', name: '', host: '', port: 22, username: '' });
    setShowConnectionDropdown(false);
  };

  const openPasswordSettings = () => {
    setSettingsInitialTab('password');
    setShowSettings(true);
  };

  // ---- 终端分屏 ----
  const isSplit = paneLeafIds.length > 1;

  const handleSplitWithTab = (tabId: string, side: 'left' | 'right' | 'top' | 'bottom') => {
    const target = activeTabId ?? paneLeafIds[0] ?? tabId;
    const newTabId = tabId === target ? (openTabs.find((tab) => tab.id !== target)?.id ?? null) : tabId;
    if (target && newTabId) {
      splitPane(target, newTabId, side);
    }
    setTabContextMenu(null);
  };

  // 有分屏会话被关闭后自动清理对应面板
  useEffect(() => {
    if (!paneRoot) {
      return;
    }
    prunePanes(openTabs.map((tab) => tab.id));
  }, [paneRoot, openTabs, prunePanes]);

  return (
    <>
      <AppShell
      banner={showDefaultPasswordBanner && (
        <div className="default-password-banner" role="alert">
          <span className="default-password-banner-text">{t('auth.defaultPasswordBanner.message')}</span>
          <div className="default-password-banner-actions">
            <button
              type="button"
              className="default-password-banner-action"
              onClick={openPasswordSettings}
            >
              {t('auth.defaultPasswordBanner.action')}
            </button>
            <button
              type="button"
              className="default-password-banner-dismiss"
              onClick={() => setShowDefaultPasswordBanner(false)}
              aria-label={t('auth.defaultPasswordBanner.dismiss')}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
      header={(
        <WorkspaceHeader
        activeTabId={activeTabId}
        connections={connections}
        connectionDropdownRef={connectionDropdownRef}
        isConnectionDropdownOpen={showConnectionDropdown}
        isSettingsOpen={showSettings}
        isSftpSidebarOpen={isSftpSidebarOpen}
        theme={theme}
        translate={t}
        onChangeTheme={changeTheme}
        onConnect={(connectionId, connectionName) => {
          void handleConnect(connectionId, connectionName);
          setShowConnectionDropdown(false);
        }}
        onCreateConnection={handleCreateConnection}
        onDeleteConnection={(connectionId) => {
          setDeletingConnection(connectionId);
          setShowConnectionDropdown(false);
        }}
        onEditConnection={(connection) => {
          setEditingConnection(connection);
          setShowConnectionDropdown(false);
        }}
        onPasteCommand={handlePasteCommand}
        onToggleConnectionDropdown={() => setShowConnectionDropdown((isOpen) => !isOpen)}
        onToggleSettings={() => {
          setSettingsInitialTab('terminal');
          setShowSettings((isOpen) => !isOpen);
        }}
        onToggleSftpSidebar={toggleSftpSidebar}
      />
      )}
      tabs={(
        <>
          <WorkspaceTabs
        tabs={openTabs}
        activeTabId={activeTabId}
        dragState={dragState}
        onDragStart={handleDragStart}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onDragEnd={handleDragEnd}
        onTabClick={handleTabClick}
        onTabContextMenu={handleTabContextMenu}
        onCloseTab={handleCloseTab}
      />

          {tabContextMenu && (() => {
            const estimatedHeight = (openTabs.length > 1 ? 396 : 236) + (isSplit ? 36 : 0);
            return (
            <div
              ref={tabContextMenuRef}
              role="menu"
              className="app-popover fixed top-auto z-overlay mt-0 max-h-[calc(100vh-16px)] min-w-[172px] overflow-y-auto py-1"
              style={{
                left: Math.max(8, Math.min(tabContextMenu.x, window.innerWidth - 196)),
                top: Math.max(8, Math.min(tabContextMenu.y, window.innerHeight - estimatedHeight)),
              }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={handleCopyConnection}
                className="app-popover-row text-sm text-fg-secondary"
              >
                <Copy className="h-4 w-4 shrink-0" />
                {t('connection.copyConnection')}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={handleEditConnection}
                className="app-popover-row text-sm text-fg-secondary"
              >
                <Edit3 className="h-4 w-4 shrink-0" />
                {t('connection.editConnection')}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={handleReconnectTab}
                className="app-popover-row text-sm text-fg-secondary"
              >
                <RefreshCw className="h-4 w-4 shrink-0" />
                {t('connection.reconnect')}
              </button>
              {openTabs.length > 1 && (
                <>
                  <div className="my-1 border-t border-line-subtle dark:border-line" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => handleSplitWithTab(tabContextMenu.tabId, 'left')}
                    className="app-popover-row text-sm text-fg-secondary"
                  >
                    <Columns2 className="h-4 w-4 shrink-0" />
                    {t('workspace.split.enableLeft')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => handleSplitWithTab(tabContextMenu.tabId, 'right')}
                    className="app-popover-row text-sm text-fg-secondary"
                  >
                    <Columns2 className="h-4 w-4 shrink-0" />
                    {t('workspace.split.enableRight')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => handleSplitWithTab(tabContextMenu.tabId, 'top')}
                    className="app-popover-row text-sm text-fg-secondary"
                  >
                    <Rows2 className="h-4 w-4 shrink-0" />
                    {t('workspace.split.enableUp')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => handleSplitWithTab(tabContextMenu.tabId, 'bottom')}
                    className="app-popover-row text-sm text-fg-secondary"
                  >
                    <Rows2 className="h-4 w-4 shrink-0" />
                    {t('workspace.split.enableDown')}
                  </button>
                </>
              )}
              {isSplit && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { resetLayout(); setTabContextMenu(null); }}
                  className="app-popover-row text-sm text-fg-secondary"
                >
                  <X className="h-4 w-4 shrink-0" />
                  {t('workspace.split.disable')}
                </button>
              )}
              <div className="my-1 border-t border-line-subtle dark:border-line" />
              <button
                type="button"
                role="menuitem"
                onClick={handleCloseCurrentTab}
                className="app-popover-row text-sm text-fg-secondary"
              >
                <X className="h-4 w-4 shrink-0" />
                {t('tab.closeTab')}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={handleCloseOtherTabs}
                className="app-popover-row text-sm text-fg-secondary"
              >
                <ChevronRight className="h-4 w-4 shrink-0" />
                {t('tab.closeOtherTabs')}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={handleCloseAllTabs}
                className="app-popover-row text-sm text-fg-secondary"
              >
                <MoreVertical className="h-4 w-4 shrink-0" />
                {t('tab.closeAllTabs')}
              </button>
            </div>
            );
          })()}
        </>
      )}
      workspace={(
        <SessionWorkspace
        activeTabId={activeTabId}
        tabs={openTabs}
        connections={connections}
        isSftpSidebarOpen={isSftpSidebarOpen}
        onPasteToAI={handlePasteToAI}
        onCloseSftpSidebar={() => setSftpSidebarOpen(false)}
        onConnect={(connectionId, connectionName) => {
          void handleConnect(connectionId, connectionName);
        }}
        onCreateConnection={handleCreateConnection}
        onOpenSettings={(tab) => {
          setSettingsInitialTab(tab);
          setShowSettings(true);
        }}
        onOpenAssistant={() => {
          setSettingsInitialTab('providers');
          setShowSettings(true);
        }}
        onFocusTab={handleTabClick}
        theme={theme}
        settings={settings}
        onSettingsPatch={handleSettingsPatch}
        translate={t}
        draggingTabId={dragState.draggedTabId}
      />
      )}
      assistant={<AssistantHost />}
      toasts={<ToastHost toasts={toasts} onDismiss={dismissToast} translate={t} />}
      footer={(
        <AppFooter
          status={status}
          commandStatus={commandStatus}
          transferSummary={activeTransferSummary}
          onOpenTransfers={() => {
            setSftpSidebarOpen(true);
            if (activeTabId) {
              setBrowserView(activeTabId, 'tasks');
            }
          }}
          translate={t}
        />
      )}
      modals={(
        <ModalHost
        connectionTestResult={connectionTestResult}
        connections={connections}
        deletingConnection={deletingConnection}
        editingConnection={editingConnection}
        isSettingsOpen={showSettings}
        pendingCommand={pendingCommand}
        pendingHostTrust={pendingHostTrust}
        pendingKeyboardPrompt={pendingKeyboardPrompt}
        settings={settings}
        settingsInitialTab={settingsInitialTab}
        testingConnection={testingConnection}
        translate={t}
        onApproveCommand={handleApproveCommand}
        onChangeEditingConnection={setEditingConnection}
        onCloseSettings={() => setShowSettings(false)}
        onDeleteConnection={handleDeleteConnection}
        onRejectCommand={handleRejectCommand}
        onAcceptHostTrust={handleAcceptHostTrust}
        onRejectHostTrust={handleRejectHostTrust}
        onSubmitKeyboardPrompt={handleSubmitKeyboardPrompt}
        onCancelKeyboardPrompt={handleCancelKeyboardPrompt}
        onSaveConnection={handleSaveConnection}
        onSaveSettings={handleSaveSettings}
        onSetConnectionTestResult={setConnectionTestResult}
        onSetDeletingConnection={setDeletingConnection}
        onTestConnection={handleTestConnection}
        onPasswordChanged={() => setShowDefaultPasswordBanner(false)}
      />
      )}
      />
      <VersionUpdateBanner hasTopBanner={showDefaultPasswordBanner} />
    </>
  );
}
