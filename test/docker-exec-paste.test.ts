import { describe, expect, it } from 'vitest';
import {
  classifyDockerExecKeyEvent,
  formatDockerExecPaste,
} from '../src/renderer/session/terminal/docker-exec-paste';

describe('docker-exec-paste', () => {
  describe('formatDockerExecPaste', () => {
    it('普通 shell 单行粘贴即使开启 bracketedPasteMode 也不包裹 200~/201~，避免容器内打印 ~~[] 乱码', () => {
      expect(formatDockerExecPaste('ls -la /app', { bracketedPasteMode: true, isAlternateScreen: false }))
        .toBe('ls -la /app');
      expect(formatDockerExecPaste('ls -la /app', { bracketedPasteMode: false, isAlternateScreen: false }))
        .toBe('ls -la /app');
    });

    it('剔除剪贴板中意外携带的 bracketed paste 起止标记', () => {
      expect(formatDockerExecPaste('\x1b[200~echo hi\x1b[201~', { bracketedPasteMode: true }))
        .toBe('echo hi');
    });

    it('多行粘贴在开启 bracketedPasteMode 时包裹起止标记，并规范换行为 CR', () => {
      expect(formatDockerExecPaste('line1\r\nline2', { bracketedPasteMode: true, isAlternateScreen: false }))
        .toBe('\x1b[200~line1\rline2\x1b[201~');
      expect(formatDockerExecPaste('line1\nline2', { bracketedPasteMode: false, isAlternateScreen: false }))
        .toBe('line1\rline2');
    });

    it('全屏编辑器（如 vim/nano）开启 bracketedPasteMode 时单行也包裹起止标记', () => {
      expect(formatDockerExecPaste('hello', { bracketedPasteMode: true, isAlternateScreen: true }))
        .toBe('\x1b[200~hello\x1b[201~');
    });

    it('空文本或仅含控制标记时返回空串', () => {
      expect(formatDockerExecPaste('')).toBe('');
      expect(formatDockerExecPaste('\x1b[200~\x1b[201~')).toBe('');
    });
  });

  describe('classifyDockerExecKeyEvent', () => {
    const base = {
      type: 'keydown',
      key: 'v',
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
    };

    it('普通 shell 下拦截 Ctrl+V / Ctrl+Shift+V / Cmd+V 执行粘贴（不发送 \\x16）', () => {
      expect(classifyDockerExecKeyEvent({ ...base, ctrlKey: true }, { hasSelection: false, isAlternateScreen: false }))
        .toBe('paste');
      expect(classifyDockerExecKeyEvent({ ...base, ctrlKey: true, shiftKey: true }, { hasSelection: false, isAlternateScreen: false }))
        .toBe('paste');
      expect(classifyDockerExecKeyEvent({ ...base, metaKey: true }, { hasSelection: false, isAlternateScreen: false }))
        .toBe('paste');
      expect(classifyDockerExecKeyEvent({ ...base, type: 'keyup', ctrlKey: true }, { hasSelection: false, isAlternateScreen: false }))
        .toBe('block');
    });

    it('全屏模式下放行纯 Ctrl+V，但支持 Ctrl+Shift+V / Cmd+V 粘贴', () => {
      expect(classifyDockerExecKeyEvent({ ...base, ctrlKey: true }, { hasSelection: false, isAlternateScreen: true }))
        .toBe('passthrough');
      expect(classifyDockerExecKeyEvent({ ...base, ctrlKey: true, shiftKey: true }, { hasSelection: false, isAlternateScreen: true }))
        .toBe('paste');
      expect(classifyDockerExecKeyEvent({ ...base, metaKey: true }, { hasSelection: false, isAlternateScreen: true }))
        .toBe('paste');
    });

    it('复制快捷键：非全屏有选区时 Ctrl+C 复制，无选区放行 ^C；Ctrl+Shift+C 有选区复制', () => {
      expect(classifyDockerExecKeyEvent({ ...base, key: 'c', ctrlKey: true }, { hasSelection: true, isAlternateScreen: false }))
        .toBe('copy');
      expect(classifyDockerExecKeyEvent({ ...base, key: 'c', ctrlKey: true }, { hasSelection: false, isAlternateScreen: false }))
        .toBe('passthrough');
      expect(classifyDockerExecKeyEvent({ ...base, key: 'c', ctrlKey: true }, { hasSelection: true, isAlternateScreen: true }))
        .toBe('passthrough');
      expect(classifyDockerExecKeyEvent({ ...base, key: 'c', ctrlKey: true, shiftKey: true }, { hasSelection: true, isAlternateScreen: true }))
        .toBe('copy');
    });
  });
});
