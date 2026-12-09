import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  isMultiLinePaste,
  prepareTerminalPaste,
  wrapBracketedPaste,
} from './paste-safety';

export interface DockerExecPasteOptions {
  bracketedPasteMode?: boolean;
  isAlternateScreen?: boolean;
}

/**
 * 格式化容器交互终端的粘贴文本：
 * 1. 统一换行符为 `\r`，并剔除剪贴板中意外携带的 bracketed paste 标记；
 * 2. 仅在远端开启了 bracketed paste 且为多行粘贴或处于全屏程序（vim/nano 等）时才包裹
 *    `\x1b[200~ ... \x1b[201~`。普通 shell 下的单行粘贴直接发纯文本，避免容器精简 shell /
 *    子进程不支持 DECSET 2004 时把转义序列原样打印成 `~~[]`、`00~`、`01~` 等乱码。
 */
export function formatDockerExecPaste(
  text: string,
  options: DockerExecPasteOptions = {},
): string {
  if (!text) {
    return '';
  }

  const sanitized = text
    .split(BRACKETED_PASTE_START)
    .join('')
    .split(BRACKETED_PASTE_END)
    .join('');

  if (!sanitized) {
    return '';
  }

  const prepared = prepareTerminalPaste(sanitized);
  const shouldBracket = Boolean(options.bracketedPasteMode)
    && (isMultiLinePaste(sanitized) || Boolean(options.isAlternateScreen));

  return wrapBracketedPaste(prepared, shouldBracket);
}

export interface DockerExecKeyEventLike {
  type: string;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export interface DockerExecKeyContext {
  hasSelection: boolean;
  isAlternateScreen: boolean;
}

export type DockerExecKeyAction = 'passthrough' | 'copy' | 'paste' | 'block';

/**
 * 决定容器终端键盘事件的处理动作：
 * - 非全屏下 Ctrl+V / Ctrl+Shift+V / Cmd+V 阻止 xterm 发送 `\x16`（quoted-insert），交由粘贴通道处理；
 * - 全屏程序（vim/nano）下纯 Ctrl+V 放行给远端，Ctrl+Shift+V / Cmd+V 执行粘贴；
 * - 有选区时支持 Ctrl+C（非全屏）、Ctrl+Shift+C、Cmd+C 复制。
 */
export function classifyDockerExecKeyEvent(
  event: DockerExecKeyEventLike,
  context: DockerExecKeyContext,
): DockerExecKeyAction {
  const key = event.key.toLowerCase();
  const isKeyDown = event.type === 'keydown';

  // 粘贴：Ctrl+V / Ctrl+Shift+V / Cmd+V
  if ((event.ctrlKey || event.metaKey) && !event.altKey && key === 'v') {
    const isPlainCtrlV = event.ctrlKey && !event.metaKey && !event.shiftKey;
    if (isPlainCtrlV && context.isAlternateScreen) {
      return 'passthrough';
    }
    return isKeyDown ? 'paste' : 'block';
  }

  // 复制：Ctrl+Shift+C / Cmd+C，以及非全屏下有选区时的 Ctrl+C
  if ((event.ctrlKey || event.metaKey) && !event.altKey && key === 'c') {
    const isExplicitCopy = event.metaKey || event.shiftKey;
    if (isExplicitCopy) {
      if (!context.hasSelection) {
        return event.ctrlKey && event.shiftKey ? 'block' : 'passthrough';
      }
      return isKeyDown ? 'copy' : 'block';
    }
    if (context.isAlternateScreen) {
      return 'passthrough';
    }
    if (context.hasSelection) {
      return isKeyDown ? 'copy' : 'block';
    }
    return 'passthrough';
  }

  return 'passthrough';
}
