import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

import { createPolicy } from '../server/mcp/policy.cjs';
import { createServices, joinRemotePath } from '../server/mcp/services.cjs';

const connection = {
  id: 'c1',
  name: 'demo',
  host: '10.0.0.9',
  port: 22,
  username: 'root',
  password: 'pw',
};

function buildServices(overrides: {
  policy?: any;
  pool?: any;
  audit?: any;
} = {}) {
  const policy = overrides.policy || {
    execAllowed: true,
    trustOnFirstUse: false,
    execTimeoutMs: 30_000,
    maxOutputBytes: 1024,
    maxReadBytes: 1024,
    evaluateCommand: vi.fn(() => ({ allowed: true, code: 'ok' })),
    describe: () => ({ execAllowed: true }),
  };
  const pool = overrides.pool || {
    exec: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: 7,
      stdout: 'ok\n',
      stderr: '',
      truncated: false,
    })),
    list: vi.fn(async () => []),
    stat: vi.fn(async () => ({ type: 'file', size: 5, mode: '644' })),
    withSftp: vi.fn(),
    observedFingerprint: () => 'SHA256:observed',
    closeAll: vi.fn(),
  };
  const audit = overrides.audit || { enabled: true, file: '/tmp/audit.log', record: vi.fn() };
  const config = {
    read: () => ({ connections: [connection], hostTrustRecords: [] }),
    trustRecords: () => [],
    saveTrustRecords: vi.fn(),
  };
  const services = createServices({
    env: {},
    deps: { config, policy, pool, audit, hostTrust: {} },
  });
  return { services, policy, pool, audit };
}

describe('mcp services', () => {
  it('lists connections without credentials', () => {
    const { services } = buildServices();
    const result = services.listConnections();
    expect(result.count).toBe(1);
    expect(result.connections[0]).toMatchObject({ id: 'c1', name: 'demo', authType: 'password' });
    expect(JSON.stringify(result)).not.toContain('"pw"');
  });

  it('refuses blocked commands before touching SSH and audits the refusal', async () => {
    const evaluateCommand = vi.fn(() => ({
      allowed: false,
      code: 'blocked',
      rule: 'rm-critical-target',
      reason: '禁止递归删除关键路径',
    }));
    const { services, pool, audit } = buildServices({
      policy: {
        execAllowed: true,
        trustOnFirstUse: false,
        execTimeoutMs: 30_000,
        maxOutputBytes: 1024,
        maxReadBytes: 1024,
        evaluateCommand,
        describe: () => ({}),
      },
    });

    await expect(services.execCommand({ connection_id: 'c1', command: 'rm -rf /' }))
      .rejects.toThrow('禁止递归删除关键路径');
    expect(pool.exec).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      tool: 'ssh_exec',
      outcome: 'blocked',
      rule: 'rm-critical-target',
    }));
  });

  it('runs allowed commands, clamps timeouts, and audits the result', async () => {
    const { services, pool, audit } = buildServices();
    const result = await services.execCommand({
      connection_id: 'c1',
      command: 'uptime',
      timeout_ms: 999_999,
    });

    expect(result).toMatchObject({ exitCode: 0, stdout: 'ok\n', timedOut: false });
    expect(pool.exec).toHaveBeenCalledWith('c1', 'uptime', {
      timeoutMs: 300_000,
      maxOutputBytes: 1024,
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      tool: 'ssh_exec',
      outcome: 'ok',
      exitCode: 0,
    }));
  });

  it('sorts directories first, joins display paths, and truncates huge listings', async () => {
    const entries = [
      { name: 'z.txt', type: 'file', size: 1, mode: '644' },
      { name: 'alpha', type: 'directory', size: 0, mode: '755' },
    ];
    const huge = Array.from({ length: 1001 }, (_, index) => ({
      name: `file-${String(index).padStart(4, '0')}`,
      type: 'file',
      size: index,
      mode: '644',
    }));
    const pool = {
      exec: vi.fn(),
      list: vi.fn(async (_id: string, path: string) => (path === '/huge' ? huge : entries)),
      stat: vi.fn(),
      withSftp: vi.fn(),
      observedFingerprint: () => null,
      closeAll: vi.fn(),
    };
    const { services } = buildServices({ pool });

    const listing = await services.listDirectory({ connection_id: 'c1', path: '~/demo' });
    expect(listing.entries.map((entry: any) => entry.name)).toEqual(['alpha', 'z.txt']);
    expect(listing.entries[0].path).toBe('~/demo/alpha');

    const capped = await services.listDirectory({ connection_id: 'c1', path: '/huge' });
    expect(capped.count).toBe(1001);
    expect(capped.truncated).toBe(true);
    expect(capped.entries).toHaveLength(1000);
  });

  it('reads a text file through the shared sftp reader', async () => {
    const sftp = {
      stat: (remotePath: string, callback: Function) => callback(null, {
        isDirectory: () => false,
        size: 5,
      }),
      createReadStream: () => Readable.from([Buffer.from('hello')]),
    };
    const pool = {
      exec: vi.fn(),
      list: vi.fn(),
      stat: vi.fn(),
      withSftp: vi.fn(async (_id: string, task: Function) => task(sftp)),
      observedFingerprint: () => null,
      closeAll: vi.fn(),
    };
    const { services } = buildServices({ pool });

    const file = await services.readFile({ connection_id: 'c1', path: '/tmp/a.txt' });
    expect(file).toMatchObject({ path: '/tmp/a.txt', content: 'hello', size: 5, encoding: 'utf-8' });
  });

  it('reports server policy and joins remote paths safely', async () => {
    const { services } = buildServices();
    expect(services.getServerInfo()).toMatchObject({
      name: 'ai-ssh-client',
      policy: { execAllowed: true },
    });
    expect(joinRemotePath('/', 'etc')).toBe('/etc');
    expect(joinRemotePath('.', 'a.txt')).toBe('./a.txt');
    expect(joinRemotePath('~', 'a.txt')).toBe('~/a.txt');
  });

  it('filters connections with query and exposes write/roots permissions', () => {
    const policy = createPolicy({ MCP_ALLOW_EXEC: '1', MCP_ALLOW_WRITE: '1' }, {
      filePolicy: {
        connectionRoots: { c1: ['/srv/app'] },
        connectionCommandPrefixes: { c1: ['docker ps'] },
      },
    });
    const { services } = buildServices({ policy });
    const matched = services.listConnections({ query: 'DEMO' });
    expect(matched.count).toBe(1);
    expect(matched.totalCount).toBe(1);
    expect(matched.writeAllowed).toBe(true);
    expect(matched.connections[0]).toMatchObject({
      id: 'c1',
      mode: 'exec',
      writeAllowed: true,
      allowedRoots: ['/srv/app'],
      commandPrefixes: ['docker ps'],
    });
    expect(services.listConnections({ query: 'not-found' }).count).toBe(0);
  });

  it('supports cwd and max_output_bytes in ssh_exec', async () => {
    const { services, pool, audit } = buildServices();
    const res = await services.execCommand({
      connection_id: 'c1',
      command: 'ls -la',
      cwd: "/var/it's app",
      max_output_bytes: 512,
    });
    expect(res.cwd).toBe("/var/it's app");
    // max_output_bytes 被夹紧在 [1024, policy.maxOutputBytes]
    expect(pool.exec).toHaveBeenCalledWith(
      'c1',
      "cd -- '/var/it'\\''s app' && ls -la",
      { timeoutMs: 30_000, maxOutputBytes: 1024 },
    );
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      tool: 'ssh_exec',
      cwd: "/var/it's app",
      outcome: 'ok',
    }));
  });

  it('filters hidden entries, dot entries, glob patterns, and limit in sftp_list', async () => {
    const entries = [
      { name: '.', type: 'directory', size: 0, mode: '755' },
      { name: '..', type: 'directory', size: 0, mode: '755' },
      { name: '.env', type: 'file', size: 12, mode: '600' },
      { name: 'app.log', type: 'file', size: 100, mode: '644' },
      { name: 'error.log', type: 'file', size: 200, mode: '644' },
      { name: 'readme.md', type: 'file', size: 50, mode: '644' },
    ];
    const pool = {
      exec: vi.fn(),
      list: vi.fn(async () => entries),
      stat: vi.fn(),
      lstat: vi.fn(async () => ({ type: 'symlink', size: 10, mode: '777' })),
      withSftp: vi.fn(),
      observedFingerprint: () => null,
      closeAll: vi.fn(),
    };
    const { services } = buildServices({ pool });

    const visibleLogs = await services.listDirectory({
      connection_id: 'c1',
      path: '/var/log',
      filter: '*.log',
      include_hidden: false,
      limit: 1,
    });
    expect(visibleLogs.count).toBe(2);
    expect(visibleLogs.truncated).toBe(true);
    expect(visibleLogs.entries.map((item: any) => item.name)).toEqual(['app.log']);

    const linkStat = await services.statPath({
      connection_id: 'c1',
      path: '/var/log/current',
      follow_symlinks: false,
    });
    expect(pool.lstat).toHaveBeenCalledWith('c1', '/var/log/current');
    expect(linkStat.type).toBe('symlink');
  });

  it('supports start_line/end_line and tail_lines (with byte seeking) in sftp_read_text', async () => {
    const fullText = 'line1\nline2\nline3\nline4\nline5\n';
    const bigPrefix = 'x'.repeat(2000);
    const bigTail = 'partial\nlast-1\nlast-2\nlast-3\n';
    const bigBuffer = Buffer.from(bigPrefix + bigTail, 'utf8');

    const sftp = {
      stat: (remotePath: string, callback: Function) => callback(null, {
        isDirectory: () => false,
        size: remotePath === '/var/log/big.log' ? bigBuffer.length : Buffer.byteLength(fullText),
      }),
      createReadStream: (remotePath: string, opts?: { start?: number }) => {
        if (remotePath === '/var/log/big.log') {
          const start = opts?.start ?? 0;
          return Readable.from([bigBuffer.subarray(start)]);
        }
        return Readable.from([Buffer.from(fullText)]);
      },
    };
    const pool = {
      exec: vi.fn(),
      list: vi.fn(),
      stat: vi.fn(),
      withSftp: vi.fn(async (_id: string, task: Function) => task(sftp)),
      observedFingerprint: () => null,
      closeAll: vi.fn(),
    };
    const { services } = buildServices({ pool });

    const ranged = await services.readFile({
      connection_id: 'c1',
      path: '/tmp/sample.txt',
      start_line: 2,
      end_line: 4,
    });
    expect(ranged).toMatchObject({
      content: 'line2\nline3\nline4',
      startLine: 2,
      endLine: 4,
      truncated: true,
    });

    // big.log 大于 policy.maxReadBytes(1024)，tail_lines 应自动从尾部偏移读取而不报 file-too-large
    const tailed = await services.readFile({
      connection_id: 'c1',
      path: '/var/log/big.log',
      tail_lines: 2,
    });
    expect(tailed).toMatchObject({
      content: 'last-2\nlast-3',
      returnedLines: 2,
      truncatedByBytes: true,
    });
  });

  it('supports dry_run on ~/ paths, overwrite guard, create_dirs, and mode in sftp_write_text', async () => {
    const files = new Map<string, Buffer>([['./hello.txt', Buffer.from('old\n')]]);
    const dirs = new Set<string>();
    const chmodCalls: Array<{ p: string; mode: number }> = [];

    const sftp = {
      lstat: (p: string, cb: Function) => {
        if (files.has(p)) return cb(null, { isDirectory: () => false, size: files.get(p)!.length });
        if (dirs.has(p)) return cb(null, { isDirectory: () => true, size: 0 });
        const err: any = new Error('No such file');
        err.code = 2;
        return cb(err);
      },
      stat: (p: string, cb: Function) => sftp.lstat(p, cb),
      mkdir: (p: string, cb: Function) => { dirs.add(p); cb(null); },
      chmod: (p: string, mode: number, cb: Function) => { chmodCalls.push({ p, mode }); cb(null); },
      createReadStream: (p: string) => Readable.from([files.get(p)!]),
      createWriteStream: (p: string) => {
        const chunks: Buffer[] = [];
        return new Writable({
          write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
          final(cb) { files.set(p, Buffer.concat(chunks)); cb(); },
        });
      },
    };
    const pool = {
      exec: vi.fn(),
      list: vi.fn(),
      stat: vi.fn(),
      withSftp: vi.fn(async (_id: string, task: Function) => task(sftp)),
      observedFingerprint: () => null,
      closeAll: vi.fn(),
    };
    const policy = createPolicy({ MCP_ALLOW_WRITE: '1' });
    const { services } = buildServices({ policy, pool });

    const preview = await services.writeFile({
      connection_id: 'c1',
      path: '~/hello.txt',
      content: 'new\n',
      dry_run: true,
    });
    expect(preview).toMatchObject({ dryRun: true, exists: true, changed: true });
    expect(preview.diff).toContain('-old');
    expect(preview.diff).toContain('+new');

    await expect(services.writeFile({
      connection_id: 'c1',
      path: '~/hello.txt',
      content: 'new\n',
      overwrite: false,
    })).rejects.toMatchObject({ code: 'already-exists' });

    const written = await services.writeFile({
      connection_id: 'c1',
      path: '~/sub/script.sh',
      content: '#!/bin/sh\necho ok\n',
      create_dirs: true,
      mode: '755',
    });
    expect(written).toMatchObject({ written: true, mode: '755' });
    expect(written.sha256).toBe(crypto.createHash('sha256').update('#!/bin/sh\necho ok\n').digest('hex'));
    expect(dirs.has('sub') || dirs.has('./sub')).toBe(true);
    expect(chmodCalls).toEqual([{ p: './sub/script.sh', mode: 0o755 }]);
  });

  it('uploads and downloads binary files via local_path and base64 with pipelined SFTP and safety checks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-ssh-mcp-xfer-'));
    const remoteFiles = new Map<string, Buffer>();
    const remoteDirs = new Set<string>(['/srv']);
    const chmodCalls: Array<{ p: string; mode: number }> = [];
    const handles = new Map<number, { path: string; chunks: Array<{ pos: number; data: Buffer }> }>();
    let nextHandle = 1;

    // 模拟支持 open/read/write/close 的 ssh2 SFTP，验证并发流水读写路径
    const sftp = {
      lstat: (p: string, cb: Function) => {
        if (remoteFiles.has(p)) return cb(null, { isDirectory: () => false, size: remoteFiles.get(p)!.length });
        if (remoteDirs.has(p)) return cb(null, { isDirectory: () => true, size: 0 });
        const err: any = new Error('No such file');
        err.code = 2;
        return cb(err);
      },
      stat: (p: string, cb: Function) => sftp.lstat(p, cb),
      mkdir: (p: string, cb: Function) => { remoteDirs.add(p); cb(null); },
      chmod: (p: string, mode: number, cb: Function) => { chmodCalls.push({ p, mode }); cb(null); },
      open: (p: string, flags: string, cb: Function) => {
        if (flags === 'r' && !remoteFiles.has(p)) {
          const err: any = new Error('No such file');
          err.code = 2;
          return cb(err);
        }
        const id = nextHandle++;
        handles.set(id, { path: p, chunks: [] });
        if (flags === 'w') {
          remoteFiles.set(p, Buffer.alloc(0));
        }
        return cb(null, id);
      },
      write: (id: number, buf: Buffer, offset: number, len: number, pos: number, cb: Function) => {
        const entry = handles.get(id)!;
        entry.chunks.push({ pos, data: Buffer.from(buf.subarray(offset, offset + len)) });
        cb(null, offset + len);
      },
      read: (id: number, buf: Buffer, offset: number, len: number, pos: number, cb: Function) => {
        const entry = handles.get(id)!;
        const data = remoteFiles.get(entry.path) || Buffer.alloc(0);
        if (pos >= data.length) {
          return cb(null, 0, Buffer.alloc(0));
        }
        const slice = data.subarray(pos, Math.min(pos + len, data.length));
        slice.copy(buf, offset);
        return cb(null, slice.length, slice);
      },
      close: (id: number, cb: Function) => {
        const entry = handles.get(id);
        if (entry && entry.chunks.length > 0) {
          const total = entry.chunks.reduce((max, item) => Math.max(max, item.pos + item.data.length), 0);
          const merged = Buffer.alloc(total);
          for (const item of entry.chunks) {
            item.data.copy(merged, item.pos);
          }
          remoteFiles.set(entry.path, merged);
        }
        handles.delete(id);
        cb(null);
      },
    };

    const pool = {
      exec: vi.fn(),
      list: vi.fn(),
      stat: vi.fn(),
      withSftp: vi.fn(async (_id: string, task: Function) => task(sftp)),
      observedFingerprint: () => null,
      closeAll: vi.fn(),
    };

    try {
      // 1. 默认未开启 allowWrite 时，sftp_upload 必须被拒并写审计
      const roPolicy = createPolicy({});
      const ro = buildServices({ policy: roPolicy, pool });
      await expect(ro.services.uploadFile({
        connection_id: 'c1',
        remote_path: '/srv/a.bin',
        content_base64: Buffer.from('abc').toString('base64'),
      })).rejects.toMatchObject({ code: 'write-disabled' });
      expect(ro.audit.record).toHaveBeenCalledWith(expect.objectContaining({
        tool: 'sftp_upload',
        outcome: 'blocked',
        code: 'write-disabled',
      }));

      // 2. 开启 allowWrite + localRoots + connectionRoots
      const rwPolicy = createPolicy({
        MCP_ALLOW_WRITE: '1',
        MCP_LOCAL_ROOTS: JSON.stringify([tmpDir]),
      }, {
        filePolicy: { connectionRoots: { c1: ['/srv'] } },
      });
      const { services, audit } = buildServices({ policy: rwPolicy, pool });

      const payload = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47]);
      const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
      const srcFile = path.join(tmpDir, 'logo.png');
      fs.writeFileSync(srcFile, payload);

      // 本地文件流式上传，remote_path 以 "/" 结尾自动拼接文件名，并递归建父目录 + chmod
      const up = await services.uploadFile({
        connection_id: 'c1',
        remote_path: '/srv/assets/',
        local_path: srcFile,
        create_dirs: true,
        mode: '640',
      });
      expect(up).toMatchObject({
        remotePath: '/srv/assets/logo.png',
        source: 'local',
        bytes: payload.length,
        sha256: expectedSha,
        overwritten: false,
        mode: '640',
      });
      expect(remoteFiles.get('/srv/assets/logo.png')).toEqual(payload);
      expect(chmodCalls).toEqual([{ p: '/srv/assets/logo.png', mode: 0o640 }]);

      // 默认 overwrite=false 防误覆盖
      await expect(services.uploadFile({
        connection_id: 'c1',
        remote_path: '/srv/assets/logo.png',
        local_path: srcFile,
      })).rejects.toMatchObject({ code: 'already-exists' });

      // Base64 内联上传覆盖
      const b64Payload = Buffer.from('hello-base64-binary\0!');
      const upB64 = await services.uploadFile({
        connection_id: 'c1',
        remote_path: '/srv/assets/logo.png',
        content_base64: b64Payload.toString('base64'),
        overwrite: true,
      });
      expect(upB64).toMatchObject({
        source: 'base64',
        bytes: b64Payload.length,
        overwritten: true,
      });

      // 下载到本机（自动建子目录 + 原子落盘）
      const dstFile = path.join(tmpDir, 'out', 'fetched.bin');
      const dlLocal = await services.downloadFile({
        connection_id: 'c1',
        remote_path: '/srv/assets/logo.png',
        local_path: dstFile,
      });
      expect(dlLocal).toMatchObject({
        remotePath: '/srv/assets/logo.png',
        localPath: dstFile,
        target: 'local',
        bytes: b64Payload.length,
        overwritten: false,
      });
      expect(fs.readFileSync(dstFile)).toEqual(b64Payload);

      // 已存在且 overwrite=false 时拒绝覆盖本机文件
      await expect(services.downloadFile({
        connection_id: 'c1',
        remote_path: '/srv/assets/logo.png',
        local_path: dstFile,
      })).rejects.toMatchObject({ code: 'already-exists' });

      // 不传 local_path 时返回内联 base64
      const dlB64 = await services.downloadFile({
        connection_id: 'c1',
        remote_path: '/srv/assets/logo.png',
      });
      expect(dlB64).toMatchObject({
        target: 'base64',
        encoding: 'base64',
        bytes: b64Payload.length,
        contentBase64: b64Payload.toString('base64'),
      });

      // 越出 connectionRoots 或 localRoots 均被拒绝
      await expect(services.downloadFile({
        connection_id: 'c1',
        remote_path: '/etc/passwd',
      })).rejects.toMatchObject({ code: 'path-forbidden' });

      await expect(services.downloadFile({
        connection_id: 'c1',
        remote_path: '/srv/assets/logo.png',
        local_path: path.join(os.tmpdir(), 'outside-mcp-root.bin'),
      })).rejects.toMatchObject({ code: 'local-path-forbidden' });

      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
        tool: 'sftp_upload',
        outcome: 'ok',
      }));
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
        tool: 'sftp_download',
        outcome: 'ok',
      }));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});