import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';

import type { AppSettings } from '../../../shared/types';
import { t } from '../../i18n';
import {
  TERMINAL_THEMES,
  getTerminalFontFamily,
} from './terminal-theme';
import { resolveTerminalRuntimeSettings } from './terminal-settings';
import { ensureWebFontLoaded } from '../../hooks/web-fonts';
import { isOpenableHttpUrl, ShellIntegrationParser, type ShellIntegrationState } from './shell-integration';
import { parseTerminalAgentPaste } from '../../agent/terminal-agent-chat';
import { createClipboardPasteFallback, gateTerminalPaste, wrapBracketedPaste } from './paste-safety';
import { createTerminalPathLinkProvider, type TerminalPathLinkActivation } from './terminal-path-links';
import { useSessionStore } from '../useSessionStore';

interface XtermInstanceOptions {
  copyTerminalSelectionToClipboard: () => boolean;
  fontSize: number;
  liveConnectionId: string | null;
  canSubmitPastedAgentInput?: () => boolean;
  onAgentInput?: (text: string) => void;
  /**
   * Esc 的分发器：返回 `true` 表示这次按键已被 Agent 侧消化（中断任务 / 退出连续对话），
   * xterm 不得再把它当 `\x1b` 写给 PTY。返回 `false` 时按终端原生行为放行。
   */
  onEscapeKey?: () => boolean;
  onInstanceVersionChange: () => void;
  /** 多行粘贴需确认时回调；单行不会触发。 */
  onMultilinePasteRequest?: (previewText: string, preparedText: string) => void;
  /** 粘贴文本已直接写入远端 shell：补记进本地输入行，否则回车提交会丢内容。 */
  recordPastedInput?: (text: string) => void;
  resetInputTracking: () => void;
  searchAddonRef: MutableRefObject<SearchAddon | null>;
  sessionId: string | null;
  settings?: AppSettings;
  syncAlternateScreenState: () => boolean | undefined;
  terminalRef: MutableRefObject<HTMLDivElement | null>;
  terminalTheme: string;
  xtermRef: MutableRefObject<XTerm | null>;
  onShellIntegrationStateChange?: (state: ShellIntegrationState) => void;
  /** Ctrl/Cmd + 单击终端内的路径或 `ls -l` 文件名时回调。 */
  onPathLinkClick?: (match: TerminalPathLinkActivation) => void;
}

/** 打开 HTTP(S) 链接：优先新窗口，失败时用 a 标签回退。 */
function openTerminalUrl(url: string): void {
  if (!isOpenableHttpUrl(url)) {
    return;
  }
  try {
    const opened = window.open(url, '_blank', 'noopener,noreferrer');
    if (opened) {
      return;
    }
  } catch {
    // fall through
  }
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/** Owns xterm lifecycle, sizing, write target registration and option synchronization. */
export function useXtermInstance({
  copyTerminalSelectionToClipboard,
  fontSize,
  liveConnectionId,
  canSubmitPastedAgentInput,
  onAgentInput,
  onEscapeKey,
  onInstanceVersionChange,
  onMultilinePasteRequest,
  recordPastedInput,
  resetInputTracking,
  searchAddonRef,
  sessionId,
  settings,
  syncAlternateScreenState,
  terminalRef,
  terminalTheme,
  xtermRef,
  onShellIntegrationStateChange,
  onPathLinkClick,
}: XtermInstanceOptions) {
  const fitAddonRef = useRef<FitAddon | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const resizeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // resize RAF 节流：高频 resize（窗口拖动/侧栏切换）合并为一帧一次，只发最新尺寸
  const pendingResizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const lastSentResizeRef = useRef<{ connectionId: string; cols: number; rows: number } | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const liveConnectionIdRef = useRef(liveConnectionId);
  const onMultilinePasteRequestRef = useRef(onMultilinePasteRequest);
  const recordPastedInputRef = useRef(recordPastedInput);
  const onAgentInputRef = useRef(onAgentInput);
  const onEscapeKeyRef = useRef(onEscapeKey);
  const canSubmitPastedAgentInputRef = useRef(canSubmitPastedAgentInput);
  const onShellIntegrationStateChangeRef = useRef(onShellIntegrationStateChange);
  const onPathLinkClickRef = useRef(onPathLinkClick);
  onPathLinkClickRef.current = onPathLinkClick;
  const copyOnSelectRef = useRef(false);
  const shellIntegrationEnabledRef = useRef(true);
  const copySelectionRef = useRef(copyTerminalSelectionToClipboard);
  const shellParserRef = useRef(new ShellIntegrationParser());
  const selectionDisposableRef = useRef<{ dispose: () => void } | null>(null);
  const webglAddonRef = useRef<{ dispose: () => void } | null>(null);
  const [renderedOutput, setRenderedOutput] = useState('');
  const runtimeSettings = resolveTerminalRuntimeSettings(settings);

  copyOnSelectRef.current = runtimeSettings.copyOnSelect;
  shellIntegrationEnabledRef.current = runtimeSettings.shellIntegration;
  copySelectionRef.current = copyTerminalSelectionToClipboard;

  useEffect(() => {
    liveConnectionIdRef.current = liveConnectionId;
  }, [liveConnectionId]);

  useEffect(() => {
    onMultilinePasteRequestRef.current = onMultilinePasteRequest;
    recordPastedInputRef.current = recordPastedInput;
  }, [onMultilinePasteRequest, recordPastedInput]);

  useEffect(() => {
    onAgentInputRef.current = onAgentInput;
    onEscapeKeyRef.current = onEscapeKey;
    canSubmitPastedAgentInputRef.current = canSubmitPastedAgentInput;
  }, [canSubmitPastedAgentInput, onAgentInput, onEscapeKey]);

  useEffect(() => {
    onShellIntegrationStateChangeRef.current = onShellIntegrationStateChange;
  }, [onShellIntegrationStateChange]);

  const flushResize = useCallback(() => {
    resizeRafRef.current = null;
    const pending = pendingResizeRef.current;
    pendingResizeRef.current = null;
    const connId = liveConnectionIdRef.current;
    if (pending && connId && window.electronAPI) {
      const last = lastSentResizeRef.current;
      if (last && last.connectionId === connId && last.cols === pending.cols && last.rows === pending.rows) {
        return;
      }
      lastSentResizeRef.current = { connectionId: connId, cols: pending.cols, rows: pending.rows };
      window.electronAPI.sshResize(connId, pending.cols, pending.rows);
    }
  }, []);

  const resizeSSH = useCallback((cols: number, rows: number) => {
    // RAF 合并：同一帧内多次 resize 只发最新值，避免 HTTP 请求乱序导致终端行列错乱
    pendingResizeRef.current = { cols, rows };
    if (resizeRafRef.current == null) {
      resizeRafRef.current = requestAnimationFrame(flushResize);
    }
  }, [flushResize]);

  const fitAndResize = useCallback(() => {
    if (!xtermRef.current || !fitAddonRef.current || !terminalRef.current) {
      return;
    }
    // 容器不可见/未布局时跳过：fit() 会按 0 尺寸算出最小网格，
    // 终端渲染成"左上角一小块"；等容器可见后由 ResizeObserver 触发真正的初始 fit。
    const rect = terminalRef.current.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) {
      return;
    }

    fitAddonRef.current.fit();
    const { cols, rows } = xtermRef.current;
    if (cols > 0 && rows > 0) {
      resizeSSH(cols, rows);
    }
  }, [resizeSSH, terminalRef, xtermRef]);

  useEffect(() => {
    if (liveConnectionId) {
      fitAndResize();
    }
  }, [fitAndResize, liveConnectionId]);

  // 会话就绪（连接/重连/重挂成功）后强制对齐一次 PTY 尺寸：
  // 刷新重挂或自动重连时 liveConnectionId 全程不变，上面的 effect 不会重跑，
  // 若首帧 fit 的 resize 恰在握手期被丢弃，PTY 会卡在初始 200x50 直到下次
  // 手动改容器尺寸（症状：top/vim 头部被顶出可视区）。状态变 connected 即补发，
  // 延迟到容器尺寸稳定后再发，确保 xterm 网格与远端窗口一致。
  // 注意：useSessionStore 必须无条件调用（禁止 liveConnectionId ? useSessionStore() : undefined，
  // 条件调用会让 React hooks 链表错位 → 生产包黑屏崩溃）。
  const liveState = useSessionStore(
    useCallback(
      (state) => (liveConnectionId ? state.sessions[liveConnectionId]?.state : undefined),
      [liveConnectionId],
    ),
  );
  const prevLiveStateRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const prev = prevLiveStateRef.current;
    prevLiveStateRef.current = liveState;
    if (!liveConnectionId || !liveState || liveState !== 'connected' || prev === 'connected') {
      return;
    }
    // 新建/重连成功时重置去重缓存，确保首帧必定同步一次最新尺寸给新 PTY
    lastSentResizeRef.current = null;
    const doFit = () => {
      if (liveConnectionIdRef.current === liveConnectionId) {
        fitAndResize();
      }
    };
    // 就绪事件可能早于终端容器布局完成，等一帧 + 容错定时再补一次
    const raf = requestAnimationFrame(doFit);
    const timer = window.setTimeout(doFit, 120);
    const timer2 = window.setTimeout(doFit, 400);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      window.clearTimeout(timer2);
    };
  }, [fitAndResize, liveConnectionId, liveState]);

  /** 经粘贴门控后发送；多行走确认回调。 */
  const sendPasteText = useCallback((text: string) => {
    const agentCommand = parseTerminalAgentPaste(text);
    const gated = gateTerminalPaste(text, false);
    if (gated.action === 'skip') {
      return;
    }
    if (gated.action === 'confirm') {
      onMultilinePasteRequestRef.current?.(gated.previewText, gated.preparedText);
      return;
    }
    if (agentCommand && canSubmitPastedAgentInputRef.current?.()) {
      onAgentInputRef.current?.(agentCommand.text);
      return;
    }
    if (liveConnectionIdRef.current && window.electronAPI) {
      // 补记进输入行追踪：粘贴不走 onData，否则紧接着的回车只会提交手打的部分
      recordPastedInputRef.current?.(gated.text);
      // 远端开了 bracketed paste（vim/nano）时用起止标记包裹，避免逐行执行/缩进错乱
      const bracketed = xtermRef.current?.modes?.bracketedPasteMode;
      window.electronAPI.sshExecuteSync(
        liveConnectionIdRef.current,
        wrapBracketedPaste(gated.text, bracketed),
      );
    }
  }, [xtermRef]);

  useEffect(() => {
    if (!sessionId || !terminalRef.current) {
      if (xtermRef.current) {
        xtermRef.current.dispose();
        xtermRef.current = null;
        onInstanceVersionChange();
      }
      setRenderedOutput('');
      shellParserRef.current.reset();
      return;
    }

    if (xtermRef.current) {
      return;
    }

    const initialRuntime = resolveTerminalRuntimeSettings(settings);

    const term = new XTerm({
      theme: TERMINAL_THEMES[terminalTheme],
      fontFamily: getTerminalFontFamily(settings?.fontFamily),
      fontSize,
      lineHeight: 1.28,
      cursorBlink: initialRuntime.cursorBlink,
      allowTransparency: true,
      cursorStyle: initialRuntime.cursorStyle,
      scrollback: initialRuntime.scrollback,
    });

    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      openTerminalUrl(uri);
    });

    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.loadAddon(webLinksAddon);

    const pathLinkDisposable = term.registerLinkProvider(
      createTerminalPathLinkProvider({
        term,
        onActivate: (match) => {
          onPathLinkClickRef.current?.(match);
        },
      }),
    );

    term.open(terminalRef.current);
    xtermRef.current = term;
    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;
    setRenderedOutput('');
    shellParserRef.current.reset();
    onInstanceVersionChange();

    // 选中即复制：用 ref 读最新开关，避免重建实例
    selectionDisposableRef.current = term.onSelectionChange(() => {
      if (!copyOnSelectRef.current) {
        return;
      }
      const selection = term.getSelection();
      if (selection) {
        copySelectionRef.current();
      }
    });

    const shouldHandlePaste = (eventTarget: EventTarget | null) => {
      const targetNode = eventTarget instanceof Node ? eventTarget : null;
      const activeElement = document.activeElement;
      // 容器终端弹窗打开时，不要由背后主终端的 document 监听器抢走粘贴事件
      if (document.querySelector('[data-docker-exec-terminal="true"]')) {
        return false;
      }
      const isEditable = activeElement instanceof HTMLElement
        && (
          activeElement.isContentEditable
          || activeElement.tagName === 'INPUT'
          || activeElement.tagName === 'TEXTAREA'
        );

      if (targetNode && terminalRef.current?.contains(targetNode)) {
        return true;
      }

      if (activeElement && terminalRef.current?.contains(activeElement)) {
        return true;
      }

      return !isEditable && Boolean(liveConnectionIdRef.current) && terminalRef.current?.offsetParent !== null;
    };

    // Ctrl+V 的唯一正常路径是浏览器原生 paste 事件（下面的捕获监听统一走粘贴门控）；
    // Clipboard API 只在收不到 paste 事件时兜底，否则安全上下文（HTTPS/localhost）下会粘贴两遍。
    const pasteFallback = createClipboardPasteFallback();

    const handleTerminalPaste = (event: ClipboardEvent) => {
      if (!shouldHandlePaste(event.target)) {
        return;
      }

      const text = event.clipboardData?.getData('text/plain');
      if (!text) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      pasteFallback.markHandled();
      // 多行不直接 sshExecuteSync，统一走门控
      sendPasteText(text);
    };

    terminalRef.current.addEventListener('paste', handleTerminalPaste, true);
    document.addEventListener('paste', handleTerminalPaste, true);

    term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      const key = event.key.toLowerCase();

      // Esc 先问 Agent 侧：任务运行中 = 中断任务，连续对话中 = 退出对话。
      // 返回 false 才落到下面按终端原生行为发送 `\x1b`（vim / less / 菜单等依赖它）。
      if (event.key === 'Escape' && event.type === 'keydown' && onEscapeKeyRef.current?.()) {
        return false;
      }

      if (event.ctrlKey && key === 'c' && event.type === 'keydown') {
        // 全屏程序（vim/nano）里 ^C 是它自己的命令（nano 显示光标位置、vim 中断），
        // 不能被"有选区就复制"劫持；此时放行给远端（复制请用 Ctrl+Shift+C 或右键菜单）。
        if (xtermRef.current?.buffer.active.type === 'alternate') {
          return true;
        }
        return !copyTerminalSelectionToClipboard();
      }

      if (event.ctrlKey && key === 'v') {
        // 全屏程序（vim 可视块 / nano 下一页）里 ^V 是它自己的命令：
        // 纯 Ctrl+V 放行给远端；要粘贴请用 Ctrl+Shift+V 或右键菜单。
        if (
          event.type === 'keydown'
          && !event.shiftKey
          && !event.altKey
          && xtermRef.current?.buffer.active.type === 'alternate'
        ) {
          return true;
        }
        // 只阻止 xterm 把 Ctrl+V 当作 \x16 发给远端，粘贴交给浏览器原生 paste 事件；
        // 窗口期内没等到 paste 事件（个别 webview 不派发）才用 Clipboard API 兜底。
        if (event.type === 'keydown' && liveConnectionIdRef.current && window.electronAPI) {
          pasteFallback.arm(() => {
            if (!liveConnectionIdRef.current) {
              return;
            }
            void navigator.clipboard?.readText?.().then((text) => {
              if (text && liveConnectionIdRef.current) {
                sendPasteText(text);
              }
            }).catch(() => {});
          });
        }
        return false;
      }

      if (event.ctrlKey && key === 'f') {
        // 全屏程序里 ^F 是翻页 / 前移一个字符：放行给远端；
        // 普通 shell 里仍交给搜索栏（xterm 不发 ^F）。
        if (xtermRef.current?.buffer.active.type === 'alternate') {
          return true;
        }
        return false;
      }
      return true;
    });

    let initialFitDone = false;
    const doInitialFit = () => {
      if (initialFitDone || !terminalRef.current) {
        return;
      }

      const rect = terminalRef.current.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) {
        return;
      }

      initialFitDone = true;
      fitAndResize();
    };

    requestAnimationFrame(doInitialFit);
    initTimeoutRef.current = setTimeout(doInitialFit, 50);
    fitTimeoutRef.current = setTimeout(doInitialFit, 200);

    const handleWindowResize = () => {
      if (terminalRef.current) {
        fitAndResize();
      }
    };
    window.addEventListener('resize', handleWindowResize);

    term.clear();
    if (liveConnectionIdRef.current) {
      term.write(`\x1b[1;32m=== ${t('terminal.sshConnected')} ===\x1b[0m\r\n`);
      term.write(`\x1b[1;33m${t('terminal.waitingServer')}\x1b[0m\r\n\r\n`);
    }
    resetInputTracking();

    const writeParsedDisposable = term.onWriteParsed(() => {
      syncAlternateScreenState();
    });

    resizeObserverRef.current = new ResizeObserver(() => {
      if (resizeTimeoutRef.current) {
        clearTimeout(resizeTimeoutRef.current);
      }
      resizeTimeoutRef.current = setTimeout(() => {
        if (!terminalRef.current) {
          return;
        }
        if (!initialFitDone) {
          // 容器可能刚从隐藏变为可见（非活跃标签页 display:none → flex）。
          // 首次拿到有效尺寸即完成初始 fit；若此处直接 return，终端会永远
          // 停在创建时的默认小网格（表现为左上角一小块）。
          doInitialFit();
          return;
        }
        const rect = terminalRef.current.getBoundingClientRect();
        if (rect.width < 10 || rect.height < 10) {
          return;
        }
        fitAndResize();
      }, 50);
    });

    resizeObserverRef.current.observe(terminalRef.current);

    return () => {
      window.removeEventListener('resize', handleWindowResize);
      if (resizeRafRef.current != null) {
        cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
      pendingResizeRef.current = null;
      if (initTimeoutRef.current) {
        clearTimeout(initTimeoutRef.current);
        initTimeoutRef.current = null;
      }
      if (fitTimeoutRef.current) {
        clearTimeout(fitTimeoutRef.current);
        fitTimeoutRef.current = null;
      }
      if (resizeTimeoutRef.current) {
        clearTimeout(resizeTimeoutRef.current);
        resizeTimeoutRef.current = null;
      }
      if (resizeObserverRef.current) {
        resizeObserverRef.current.disconnect();
        resizeObserverRef.current = null;
      }
      if (selectionDisposableRef.current) {
        selectionDisposableRef.current.dispose();
        selectionDisposableRef.current = null;
      }
      terminalRef.current?.removeEventListener('paste', handleTerminalPaste, true);
      document.removeEventListener('paste', handleTerminalPaste, true);
      // 实例销毁后不要再触发 Ctrl+V 的剪贴板兜底，避免把内容发到下一个会话。
      pasteFallback.cancel();
      pathLinkDisposable.dispose();
      writeParsedDisposable.dispose();
      if (webglAddonRef.current) {
        try { webglAddonRef.current.dispose(); } catch { /* ignore */ }
        webglAddonRef.current = null;
      }
      term.dispose();
      xtermRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
      onInstanceVersionChange();
    };
  }, [
    copyTerminalSelectionToClipboard,
    fitAndResize,
    onInstanceVersionChange,
    resetInputTracking,
    searchAddonRef,
    sendPasteText,
    sessionId,
    syncAlternateScreenState,
    terminalRef,
    xtermRef,
  ]);

  useEffect(() => {
    const handler = (command: string) => {
      if (liveConnectionIdRef.current && window.electronAPI) {
        window.electronAPI.sshExecuteSync(liveConnectionIdRef.current, command);
      }
    };

    const claimWriteTarget = () => {
      if (!terminalRef.current || terminalRef.current.offsetParent === null) {
        return;
      }
      (window as any).writeToTerminal = handler;
    };

    claimWriteTarget();

    const observedTargets = [
      terminalRef.current,
      terminalRef.current?.parentElement,
      terminalRef.current?.parentElement?.parentElement,
      terminalRef.current?.parentElement?.parentElement?.parentElement,
    ].filter(Boolean) as HTMLElement[];

    const observer = new MutationObserver(() => {
      window.requestAnimationFrame(claimWriteTarget);
    });

    observedTargets.forEach((target) => {
      observer.observe(target, { attributes: true, attributeFilter: ['style', 'class'] });
    });

    const handleFocus = () => {
      claimWriteTarget();
    };

    terminalRef.current?.addEventListener('pointerenter', handleFocus);
    terminalRef.current?.addEventListener('focusin', handleFocus);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleFocus);

    return () => {
      observer.disconnect();
      terminalRef.current?.removeEventListener('pointerenter', handleFocus);
      terminalRef.current?.removeEventListener('focusin', handleFocus);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleFocus);
      if ((window as any).writeToTerminal === handler) {
        delete (window as any).writeToTerminal;
      }
    };
  }, [terminalRef, xtermRef]);

  useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.options.fontSize = fontSize;
      fitAndResize();
    }
  }, [fitAndResize, fontSize, xtermRef]);

  useEffect(() => {
    let cancelled = false;
    const applyFont = () => {
      if (cancelled || !xtermRef.current) return;
      xtermRef.current.options.fontFamily = getTerminalFontFamily(settings?.fontFamily);
      fitAndResize();
      if (xtermRef.current.rows > 0) {
        xtermRef.current.refresh(0, xtermRef.current.rows - 1);
      }
    };
    applyFont();
    void ensureWebFontLoaded(settings?.fontFamily).then(applyFont);
    return () => {
      cancelled = true;
    };
  }, [fitAndResize, settings?.fontFamily, xtermRef]);

  useEffect(() => {
    if (xtermRef.current && TERMINAL_THEMES[terminalTheme]) {
      xtermRef.current.options.theme = TERMINAL_THEMES[terminalTheme];
    }
  }, [terminalTheme, xtermRef]);

  // 实时应用 scrollback / 光标 / 闪烁
  useEffect(() => {
    if (!xtermRef.current) {
      return;
    }
    xtermRef.current.options.scrollback = runtimeSettings.scrollback;
    xtermRef.current.options.cursorStyle = runtimeSettings.cursorStyle;
    xtermRef.current.options.cursorBlink = runtimeSettings.cursorBlink;
  }, [
    runtimeSettings.scrollback,
    runtimeSettings.cursorStyle,
    runtimeSettings.cursorBlink,
    xtermRef,
  ]);

  // 按需加载/卸载 WebGL 渲染器，GPU 上下文丢失或不支持时自动平滑回退到默认渲染器
  useEffect(() => {
    const term = xtermRef.current;
    if (!term) return undefined;
    if (!runtimeSettings.webgl) {
      if (webglAddonRef.current) {
        try { webglAddonRef.current.dispose(); } catch { /* ignore */ }
        webglAddonRef.current = null;
      }
      return undefined;
    }
    if (webglAddonRef.current) return undefined;
    let cancelled = false;
    void import('@xterm/addon-webgl')
      .then(({ WebglAddon }) => {
        if (cancelled || xtermRef.current !== term || webglAddonRef.current) return;
        try {
          const addon = new WebglAddon();
          addon.onContextLoss(() => {
            try { addon.dispose(); } catch { /* ignore */ }
            if (webglAddonRef.current === addon) webglAddonRef.current = null;
          });
          term.loadAddon(addon);
          webglAddonRef.current = addon;
        } catch {
          // 浏览器不支持 WebGL2 或处于无头测试环境时静默回退
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [runtimeSettings.webgl, sessionId, xtermRef]);

  /** 消费输出分片中的 Shell Integration OSC（不阻断写流）。 */
  const consumeShellIntegration = useCallback((chunk: string): ShellIntegrationState => {
    if (!shellIntegrationEnabledRef.current) {
      return shellParserRef.current.getState();
    }
    const next = shellParserRef.current.feed(chunk);
    onShellIntegrationStateChangeRef.current?.(next);
    return next;
  }, []);

  return {
    renderedOutput,
    setRenderedOutput,
    consumeShellIntegration,
    getShellIntegrationState: () => shellParserRef.current.getState(),
  };
}
