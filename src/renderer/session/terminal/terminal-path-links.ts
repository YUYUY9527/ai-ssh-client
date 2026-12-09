import type { ILink, ILinkProvider, Terminal as XTerm } from '@xterm/xterm';

export interface TerminalPathLinkMatch {
  /** 1-based 起始列号（与 xterm IBufferRange 一致）。 */
  startCol: number;
  /** 1-based 结束列号（包含最后一个字符）。 */
  endCol: number;
  /** 原始路径或文件名文本。 */
  path: string;
  /** 明确已知为目录（如 `ls -l` 首字符为 `d`）或文件（首字符为 `-`），未知为 undefined。 */
  isDirectory?: boolean;
}

const LS_LINE_FOR_LINK_RE = /^([bcdlps-])([rwxstST-]{9})[.@+]?\s+\d+\s+\S+\s+\S+\s+\d+(?:\.\d+)?[KMGTPEZY]?i?B?\s+(?:\d{1,2}月\s+\d{1,2}|[A-Za-z]{3}\s+\d{1,2}|\d{4}-\d{2}-\d{2})\s+(?:\d{2}:\d{2}|\d{4})\s+(.+)$/;

// 匹配文本中的绝对路径（/etc/nginx/nginx.conf）、家目录路径（~/foo/bar）或相对路径（./a.sh、../b.yaml）
const INLINE_PATH_RE = /(?:^|[\s"'`(\[=:])((?:~\/|\.\.?\/|\/)[A-Za-z0-9_.\-/+@]+(?:\.[A-Za-z0-9_.-]+)?)/g;

/** 计算字符串在终端中的显示列宽（东亚全角字符占 2 列，其余占 1 列）。 */
function charDisplayWidth(codePoint: number): number {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f)
    || (codePoint >= 0x2e80 && codePoint <= 0xa4cf)
    || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe10 && codePoint <= 0xfe19)
    || (codePoint >= 0xfe30 && codePoint <= 0xfe6f)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

function displayWidthOf(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += charDisplayWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
}

/** 从单行纯文本中提取可点击的文件名 / 路径范围（1-based 终端列坐标）。 */
export function findTerminalPathLinks(lineText: string): TerminalPathLinkMatch[] {
  if (!lineText || !lineText.trim()) return [];

  // 1) 优先识别 `ls -l` 行：把文件名整段作为可点击链接
  const lsMatch = LS_LINE_FOR_LINK_RE.exec(lineText);
  if (lsMatch) {
    const typeChar = lsMatch[1];
    let rawName = lsMatch[3].trimEnd();
    const arrowIdx = rawName.indexOf(' -> ');
    if (arrowIdx !== -1) {
      rawName = rawName.slice(0, arrowIdx);
    }
    if (rawName && rawName !== '.' && rawName !== '..') {
      const prefixLen = lineText.length - lsMatch[3].length;
      const prefixWidth = displayWidthOf(lineText.slice(0, prefixLen));
      const nameWidth = displayWidthOf(rawName);
      return [{
        startCol: prefixWidth + 1,
        endCol: prefixWidth + nameWidth,
        path: rawName,
        isDirectory: typeChar === 'd' ? true : typeChar === '-' ? false : undefined,
      }];
    }
  }

  // 2) 普通输出中的路径（避开 http:// / https:// 等 URL）
  const matches: TerminalPathLinkMatch[] = [];
  INLINE_PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_PATH_RE.exec(lineText)) !== null) {
    const candidate = m[1];
    if (!candidate || candidate === '/' || candidate.startsWith('//')) continue;
    const candidateStart = m.index + (m[0].length - candidate.length);
    // 跳过 URL（如 https://example.com/path）
    const before = lineText.slice(Math.max(0, candidateStart - 8), candidateStart);
    if (/https?:\/\/?$/i.test(before) || /:\/\/\S*$/.test(before)) continue;
    // 清理末尾标点
    const cleaned = candidate.replace(/[.,;:!?)\]]+$/, '');
    if (cleaned.length < 2 || cleaned === '/') continue;

    const startCol = displayWidthOf(lineText.slice(0, candidateStart)) + 1;
    const endCol = startCol + displayWidthOf(cleaned) - 1;
    matches.push({ startCol, endCol, path: cleaned });
  }

  return matches;
}

/** 将终端相对路径/文件名与当前工作目录合并为规范远端路径。 */
export function resolveClickedTerminalPath(clickedPath: string, currentCwd: string): string {
  const trimmed = clickedPath.trim();
  if (!trimmed) return currentCwd || '~';
  if (trimmed.startsWith('/') || trimmed.startsWith('~')) {
    return trimmed.replace(/\/+/g, '/');
  }
  const base = (currentCwd || '~').replace(/\/+$/, '');
  const rel = trimmed.replace(/^\.\//, '');
  if (!base || base === '/') {
    return `/${rel}`.replace(/\/+/g, '/');
  }
  return `${base}/${rel}`.replace(/\/+/g, '/');
}

export interface TerminalPathLinkActivation {
  path: string;
  isDirectory?: boolean;
  /** 被点击行上方最近提示符中提取出的目录线索（完整路径或最后一级目录名）。 */
  promptDirHint?: string;
}

export interface TerminalPathLinkProviderOptions {
  term: XTerm;
  onActivate: (match: TerminalPathLinkActivation) => void;
}

// 匹配常见 shell 提示符中的目录部分：
// 1) RHEL/CentOS 风格：[user@host dir]# cmd 或 [user@host /full/path]$ cmd
const BRACKET_PROMPT_RE = /^\[[^\]]+@[^\s\]]+\s+([^\]]+)\][#$%]\s*/;
// 2) Debian/Ubuntu 风格：user@host:/path/to/dir$ cmd 或 user@host:~/dir# cmd
const COLON_PROMPT_RE = /^[^@\s]+@[^:\s]+:([^\s#$%]+)[#$%]\s*/;

/** 从单行文本中提取 shell 提示符里的目录名或路径；非提示符行返回 null。 */
export function extractPromptDirFromLine(lineText: string): string | null {
  const trimmed = lineText.trim();
  if (!trimmed) return null;
  // 去掉常见虚拟环境前缀，如 `(base) [root@localhost ~]#`
  const withoutVenv = trimmed.replace(/^(?:\([^)]+\)\s*)+/, '');
  const bracket = BRACKET_PROMPT_RE.exec(withoutVenv);
  if (bracket?.[1]) {
    return bracket[1].trim();
  }
  const colon = COLON_PROMPT_RE.exec(withoutVenv);
  if (colon?.[1]) {
    return colon[1].trim();
  }
  return null;
}

/**
 * 结合「历史提示符目录线索」与「终端当前真实 cwd」还原该行输出当时所在的绝对目录。
 * 例如 currentCwd = `/home/zerui/iot/log/iot-gateway-dahua`，promptDirHint = `iot`，
 * 会沿祖先路径向上精准匹配到 `/home/zerui/iot`。
 */
export function resolveHistoricalLineCwd(promptDirHint: string | undefined, currentCwd: string): string {
  const hint = (promptDirHint || '').trim();
  const cwd = (currentCwd || '~').trim();
  if (!hint) return cwd;

  // 提示符本身就是绝对路径或家目录路径
  if (hint === '~' || hint.startsWith('~/') || hint.startsWith('/')) {
    return hint;
  }

  // 提示符只有最后一级目录名（如 CentOS `[root@host iot]#`）：在 currentCwd 及其祖先中从近到远查找同名目录
  const normalizedCwd = cwd.replace(/\/+$/, '');
  if (normalizedCwd.startsWith('/')) {
    const segments = normalizedCwd.split('/').filter(Boolean);
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (segments[i] === hint) {
        return `/${segments.slice(0, i + 1).join('/')}`;
      }
    }
  } else if (normalizedCwd.startsWith('~/')) {
    const segments = normalizedCwd.slice(2).split('/').filter(Boolean);
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (segments[i] === hint) {
        return `~/${segments.slice(0, i + 1).join('/')}`;
      }
    }
  }

  return cwd;
}

function findNearestPromptDirHint(term: XTerm, bufferLineNumber: number, maxLookback = 250): string | undefined {
  const startIdx = Math.max(0, bufferLineNumber - 2);
  const minIdx = Math.max(0, startIdx - maxLookback);
  for (let idx = startIdx; idx >= minIdx; idx -= 1) {
    const line = term.buffer.active.getLine(idx);
    if (!line) continue;
    const hint = extractPromptDirFromLine(line.translateToString(true));
    if (hint) return hint;
  }
  return undefined;
}

/**
 * 创建 xterm.js 路径/文件名链接提供器：
 * 仅在按住 Ctrl（Windows/Linux）或 Cmd（macOS）点击时触发打开，避免干扰普通选中与光标点击。
 */
export function createTerminalPathLinkProvider({
  term,
  onActivate,
}: TerminalPathLinkProviderOptions): ILinkProvider {
  return {
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void) {
      if (term.buffer.active.type === 'alternate') {
        callback(undefined);
        return;
      }
      const line = term.buffer.active.getLine(bufferLineNumber - 1);
      if (!line) {
        callback(undefined);
        return;
      }
      const text = line.translateToString(true);
      const found = findTerminalPathLinks(text);
      if (found.length === 0) {
        callback(undefined);
        return;
      }
      const links: ILink[] = found.map((item) => ({
        range: {
          start: { x: item.startCol, y: bufferLineNumber },
          end: { x: item.endCol, y: bufferLineNumber },
        },
        text: item.path,
        decorations: {
          pointerCursor: true,
          underline: true,
        },
        activate(event: MouseEvent) {
          if (!event.ctrlKey && !event.metaKey) {
            return;
          }
          const promptDirHint = (!item.path.startsWith('/') && !item.path.startsWith('~'))
            ? findNearestPromptDirHint(term, bufferLineNumber)
            : undefined;
          onActivate({
            path: item.path,
            isDirectory: item.isDirectory,
            promptDirHint,
          });
        },
      }));
      callback(links);
    },
  };
}
