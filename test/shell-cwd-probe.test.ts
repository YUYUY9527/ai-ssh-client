import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
  buildSidebandPwdProbeCommand,
  makePwdProbeToken,
  probeInteractivePwd,
  stripPwdProbeArtifacts,
} = require('../server/shell-cwd-probe.cjs') as {
  buildSidebandPwdProbeCommand: (token: string) => string;
  makePwdProbeToken: () => string;
  probeInteractivePwd: (session: unknown, options?: { timeoutMs?: number }) => Promise<string>;
  stripPwdProbeArtifacts: (text: string) => string;
};

describe('shell-cwd-probe', () => {
  it('builds unique probe tokens', () => {
    const left = makePwdProbeToken();
    const right = makePwdProbeToken();
    expect(left).toMatch(/^__AIS_PWD_[A-Za-z0-9]+__$/);
    expect(right).toMatch(/^__AIS_PWD_[A-Za-z0-9]+__$/);
    expect(left).not.toBe(right);
  });

  it('builds a POSIX sh sideband command without single quotes inside the body', () => {
    const token = '__AIS_PWD_testhash__';
    const cmd = buildSidebandPwdProbeCommand(token);
    expect(cmd.startsWith("sh -c '")).toBe(true);
    expect(cmd.endsWith("'")).toBe(true);
    const body = cmd.slice("sh -c '".length, -1);
    expect(body).not.toContain("'");
    expect(body).toContain(token);
  });

  it('probes cwd via sideband client.exec without ever writing to interactive PTY stream', async () => {
    const ptyWrite = vi.fn();
    const execStream = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      close: vi.fn(),
    });
    const exec = vi.fn((command: string, cb: (err: Error | null, stream: typeof execStream) => void) => {
      const tokenMatch = command.match(/__AIS_PWD_[A-Za-z0-9]+__/);
      cb(null, execStream);
      queueMicrotask(() => {
        execStream.emit('data', Buffer.from(`noise line\n${tokenMatch?.[0]}:/home/zerui/iot\n`));
        execStream.emit('close');
      });
    });

    const cwd = await probeInteractivePwd({
      ready: true,
      client: { exec },
      stream: { write: ptyWrite },
    });

    expect(cwd).toBe('/home/zerui/iot');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(ptyWrite).not.toHaveBeenCalled();
  });

  it('returns empty string gracefully when sideband exec fails instead of writing to PTY', async () => {
    const ptyWrite = vi.fn();
    const exec = vi.fn((_command: string, cb: (err: Error | null) => void) => {
      cb(new Error('exec channel disabled'));
    });

    const cwd = await probeInteractivePwd({
      ready: true,
      client: { exec },
      stream: { write: ptyWrite },
    });

    expect(cwd).toBe('');
    expect(ptyWrite).not.toHaveBeenCalled();
  });

  it('rejects when session is not connected', async () => {
    await expect(probeInteractivePwd({ ready: false, client: null })).rejects.toThrow(
      'SSH session is not connected',
    );
  });

  it('strips probe command and result from terminal broadcast text', () => {
    const token = '__AIS_PWD_testhash__';
    const raw = [
      `stty -echo 2>/dev/null; printf '%s:%s\\n' '${token}' "$PWD"; stty echo 2>/dev/null`,
      `${token}:/var/log`,
      'root@host:/var/log# ',
    ].join('\r\n');

    const cleaned = stripPwdProbeArtifacts(raw);
    expect(cleaned).not.toContain(token);
    expect(cleaned).not.toContain('stty -echo');
    expect(cleaned).toContain('root@host:/var/log#');
  });

  it('leaves normal shell output untouched', () => {
    const text = 'root@host:/home# ls\r\nfile.txt\r\nroot@host:/home# ';
    expect(stripPwdProbeArtifacts(text)).toBe(text);
  });
});
