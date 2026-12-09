/**
 * 终端 `ls -l` / `ll` 列表输出语义着色。
 *
 * 纯前端渲染层增强：不改动远端命令，也不依赖远端安装 eza/lsd。
 * - 全屏程序（vim/top 等 alternate screen）不介入；
 * - 保留远端 `LS_COLORS` 已着色的文件名（目录/压缩包/可执行），只对元数据列和无色普通文件补色；
 * - 全部使用标准 ANSI 16 色码，自动适配亮色/暗色及所有终端主题。
 */

const RESET = '\x1b[0m';
const DIM = '\x1b[90m';

// 匹配标准 POSIX / GNU / macOS `ls -l` 行（支持中文 `12月 7 03:53`、英文 `Dec 7 03:53`、ISO `2026-12-07 03:53`）
const LS_LONG_LINE_RE = /^([bcdlps-])([rwxstST-]{9})([.@+]?)(\s+)(\d+)(\s+)(\S+)(\s+)(\S+)(\s+)(\d+(?:\.\d+)?[KMGTPEZY]?i?B?)(\s+)((?:\d{1,2}月\s+\d{1,2}|[A-Za-z]{3}\s+\d{1,2}|\d{4}-\d{2}-\d{2})\s+(?:\d{2}:\d{2}|\d{4}))(\s+)(.+)$/;

const ARCHIVE_EXT_RE = /\.(?:tar|gz|tgz|bz2|tbz2|xz|txz|zip|7z|rar|zst|lz4|deb|rpm)$/i;
const CONFIG_EXT_RE = /\.(?:json|jsonc|yaml|yml|toml|ini|conf|cfg|env|xml|properties|plist)$/i;
const CODE_EXT_RE = /\.(?:sh|bash|zsh|fish|go|py|js|mjs|cjs|ts|tsx|jsx|rs|java|kt|c|cc|cpp|h|hpp|sql|rb|php|lua|vue|svelte|css|scss|html)$/i;
const ERROR_EXT_RE = /\.(?:err|error)$/i;
const LOG_EXT_RE = /\.(?:log|out)$/i;
const DOC_EXT_RE = /\.(?:md|markdown|txt|rst|csv|pdf)$/i;
const BACKUP_EXT_RE = /(?:\.(?:bak|old|orig|tmp|swp|swo)|\.bak\.\w+)$/i;

function colorizePermissions(typeChar: string, perms: string, extAttr: string): string {
  // 权限列保持低饱和度降噪显示，避免逐字符彩虹着色抢走文件名焦点：
  // 仅保留首字符类型微弱区分（目录蓝 / 软链青 / 特殊设备黄）及特殊权限位（s/S/t/T）提示。
  const typeColor = typeChar === 'd'
    ? '\x1b[34m'
    : typeChar === 'l'
      ? '\x1b[36m'
      : typeChar === '-'
        ? DIM
        : '\x1b[33m';

  let out = `${typeColor}${typeChar}`;
  let currentColor = typeColor;

  for (let i = 0; i < perms.length; i += 1) {
    const ch = perms[i];
    const nextColor = ch === 's' || ch === 'S' || ch === 't' || ch === 'T'
      ? '\x1b[33m'
      : DIM;
    if (nextColor !== currentColor) {
      out += nextColor;
      currentColor = nextColor;
    }
    out += ch;
  }

  if (extAttr) {
    if (currentColor !== DIM) {
      out += DIM;
    }
    out += extAttr;
  }

  return `${out}${RESET}`;
}

function parseSizeBytes(sizeToken: string): number {
  const match = /^(\d+(?:\.\d+)?)([KMGTPEZY])?/i.exec(sizeToken);
  if (!match) return 0;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return 0;
  const unit = (match[2] || '').toUpperCase();
  const multipliers: Record<string, number> = {
    '': 1,
    K: 1024,
    M: 1024 ** 2,
    G: 1024 ** 3,
    T: 1024 ** 4,
    P: 1024 ** 5,
  };
  return value * (multipliers[unit] ?? 1);
}

function colorizeSize(sizeToken: string): string {
  const bytes = parseSizeBytes(sizeToken);
  if (bytes === 0) return `${DIM}${sizeToken}${RESET}`;
  if (bytes >= 100 * 1024 * 1024) return `\x1b[1;91m${sizeToken}${RESET}`;
  if (bytes >= 10 * 1024 * 1024) return `\x1b[1;33m${sizeToken}${RESET}`;
  if (bytes >= 1024 * 1024) return `\x1b[33m${sizeToken}${RESET}`;
  return `\x1b[37m${sizeToken}${RESET}`;
}

function colorizeFileName(typeChar: string, rawName: string): string {
  // 远端 LS_COLORS 已经着色的文件名原样保留，不覆写
  if (rawName.includes('\x1b[')) {
    return rawName;
  }

  if (typeChar === 'd') {
    return `\x1b[1;94m${rawName}${RESET}`;
  }

  if (typeChar === 'l') {
    const arrowIdx = rawName.indexOf(' -> ');
    if (arrowIdx !== -1) {
      const linkName = rawName.slice(0, arrowIdx);
      const target = rawName.slice(arrowIdx + 4);
      return `\x1b[96m${linkName}${RESET}${DIM} -> ${RESET}${target}`;
    }
    return `\x1b[96m${rawName}${RESET}`;
  }

  const trimmed = rawName.trim();
  if (BACKUP_EXT_RE.test(trimmed)) return `${DIM}${rawName}${RESET}`;
  if (ARCHIVE_EXT_RE.test(trimmed)) return `\x1b[91m${rawName}${RESET}`;
  if (ERROR_EXT_RE.test(trimmed)) return `\x1b[31m${rawName}${RESET}`;
  if (CONFIG_EXT_RE.test(trimmed)) return `\x1b[36m${rawName}${RESET}`;
  if (CODE_EXT_RE.test(trimmed)) return `\x1b[32m${rawName}${RESET}`;
  if (DOC_EXT_RE.test(trimmed)) return `\x1b[97m${rawName}${RESET}`;
  if (LOG_EXT_RE.test(trimmed)) return `\x1b[37m${rawName}${RESET}`;
  if (trimmed.startsWith('.')) return `${DIM}${rawName}${RESET}`;
  return rawName;
}

/** 对单行 `ls -l` 输出着色；非 `ls -l` 行原样返回。 */
export function colorizeLsLine(line: string): string {
  if (!line || line.length < 24) return line;
  // 快速过滤首字符，避免对普通日志行跑正则
  const first = line[0];
  if (first !== '-' && first !== 'd' && first !== 'l' && first !== 'c' && first !== 'b' && first !== 'p' && first !== 's') {
    return line;
  }
  const match = LS_LONG_LINE_RE.exec(line);
  if (!match) return line;

  const [
    ,
    typeChar,
    perms,
    extAttr,
    sp1,
    links,
    sp2,
    owner,
    sp3,
    group,
    sp4,
    size,
    sp5,
    dateTime,
    sp6,
    fileName,
  ] = match;

  return (
    colorizePermissions(typeChar, perms, extAttr)
    + `${DIM}${sp1}${links}${sp2}${owner}${sp3}${group}${RESET}`
    + sp4
    + colorizeSize(size)
    + `${DIM}${sp5}${dateTime}${RESET}`
    + sp6
    + colorizeFileName(typeChar, fileName)
  );
}

/**
 * 对终端输出分片中的 `ls -l` 行进行语义着色。
 * 全屏程序（alternate screen）下原样透传。
 */
export function applyTerminalLsColorize(chunk: string, isAlternateScreen = false): string {
  if (!chunk || isAlternateScreen) return chunk;
  const parts = chunk.split(/(\r?\n)/);
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (!line) continue;
    const next = colorizeLsLine(line);
    if (next !== line) {
      parts[i] = next;
      changed = true;
    }
  }
  return changed ? parts.join('') : chunk;
}
