const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const posixPath = path.posix;

const packageJson = require('../../package.json');
const { createHostTrust } = require('../host-trust.cjs');
const {
  ensureRemoteDirectory,
  parsePermissionMode,
  readSftpTextFile,
  setSftpPermissions,
  sftpProtocolPath,
  validateItemPath,
  writeSftpTextFile,
} = require('../sftp-items.cjs');
const { createPipelinedReadStream } = require('../sftp-pipelined-read.cjs');
const { writePipelined } = require('../sftp-pipelined-write.cjs');
const { createAuditLog } = require('./audit.cjs');
const {
  createConfigStore,
  listConnectionSummaries,
  resolveConnection,
  resolveDataDir,
} = require('./config.cjs');
const { toolError } = require('./errors.cjs');
const {
  createPolicy,
  DEFAULT_MAX_TRANSFER_BYTES,
  HARD_MAX_EXEC_TIMEOUT_MS,
} = require('./policy.cjs');
const { overriddenEnvVars, readPolicyFile } = require('./policy-file.cjs');
const { createSshPool, normalizeSftpError } = require('./ssh.cjs');

const MAX_DIRECTORY_ENTRIES = 1000;
/** 内联 base64 传输上限（4 MiB），避免把超大二进制直接灌进模型上下文。 */
const MAX_INLINE_TRANSFER_BYTES = 4 * 1024 * 1024;
const NO_SUCH_FILE = 2;

/** 拼接远端展示路径，保留 `~` 与 `.` 的语义（与 Web 网关的展示习惯一致）。 */
function joinRemotePath(parent, name) {
  const base = String(parent || '.').replace(/\/+$/, '') || '/';
  if (base === '/') {
    return `/${name}`;
  }
  return `${base}/${name}`;
}

function connectionRef(connection) {
  return {
    id: String(connection.id),
    name: String(connection.name || ''),
    host: String(connection.host || ''),
    port: Number(connection.port) || 22,
    username: String(connection.username || ''),
  };
}

function clampTimeout(value, fallback) {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) {
    return fallback;
  }
  return Math.min(Math.max(Math.round(requested), 1000), HARD_MAX_EXEC_TIMEOUT_MS);
}

function clampPositiveInt(value, { min = 1, max, fallback }) {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) {
    return fallback;
  }
  return Math.min(Math.max(Math.round(requested), min), max);
}

/** POSIX 单引号安全转义（用于 ssh_exec 的 cwd 包装）。 */
function quotePosix(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** 目录过滤：含 `*` / `?` 时按通配符匹配，否则大小写不敏感子串匹配。 */
function matchNameFilter(name, filter) {
  const needle = String(filter || '').trim();
  if (!needle) {
    return true;
  }
  if (needle.includes('*') || needle.includes('?')) {
    const escaped = needle.replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`, 'i').test(name);
  }
  return String(name).toLowerCase().includes(needle.toLowerCase());
}

/** 严格校验并解码 base64；非法字符直接报错而非静默丢弃。 */
function decodeBase64Strict(value) {
  if (typeof value !== 'string') {
    throw toolError('content_base64 必须是字符串', 'invalid-argument');
  }
  const compact = value.replace(/\s+/g, '');
  if (compact.length === 0) {
    return Buffer.alloc(0);
  }
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw toolError('content_base64 不是合法的 Base64 编码', 'invalid-argument');
  }
  return Buffer.from(compact, 'base64');
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function callSftp(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    sftp[method](...args, (error, value) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(value);
    });
  });
}

async function statOptional(sftp, protocolPath) {
  const method = typeof sftp.lstat === 'function' ? 'lstat' : 'stat';
  try {
    return await callSftp(sftp, method, protocolPath);
  } catch (error) {
    if (error?.code === NO_SUCH_FILE || /no such file/i.test(String(error?.message || ''))) {
      return null;
    }
    throw error;
  }
}

function isAttrsDirectory(attrs) {
  if (!attrs) return false;
  return typeof attrs.isDirectory === 'function' ? attrs.isDirectory() : Boolean(attrs.isDirectory);
}

/** 轻量 unified diff 预览（支持任意远端路径，包括 `~`）。 */
function buildPreviewDiff(filePath, beforeText, afterText) {
  const oldLines = beforeText === '' ? [] : beforeText.split('\n');
  const newLines = afterText === '' ? [] : afterText.split('\n');
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  const header = [`--- a/${filePath}`, `+++ b/${filePath}`];
  if (removed.length === 0 && added.length === 0) {
    return { changed: false, text: `${header.join('\n')}\n(no changes)` };
  }
  const ctxBefore = oldLines.slice(Math.max(0, prefix - 2), prefix);
  const ctxAfter = oldLines.slice(oldLines.length - suffix, oldLines.length - suffix + 2);
  const oldStart = Math.max(1, prefix - ctxBefore.length + 1);
  const newStart = oldStart;
  const oldCount = ctxBefore.length + removed.length + ctxAfter.length;
  const newCount = ctxBefore.length + added.length + ctxAfter.length;
  const body = [
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    ...ctxBefore.map((line) => ` ${line}`),
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ...ctxAfter.map((line) => ` ${line}`),
  ];
  return { changed: true, text: [...header, ...body].join('\n') };
}

/** 将 Node Readable/AsyncIterable 写入本地文件，正确处理背压。 */
async function writeChunkToStream(stream, chunk) {
  if (!stream.write(chunk)) {
    await new Promise((resolve, reject) => {
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        stream.removeListener('drain', onDrain);
        stream.removeListener('error', onError);
      };
      stream.once('drain', onDrain);
      stream.once('error', onError);
    });
  }
}

async function finishWriteStream(stream) {
  await new Promise((resolve, reject) => {
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      stream.removeListener('finish', onFinish);
      stream.removeListener('error', onError);
    };
    stream.once('finish', onFinish);
    stream.once('error', onError);
    stream.end();
  });
}

/** 通过 SFTP 流式写入远端文件，优先使用并发流水写（writePipelined）。 */
async function streamUploadToSftp(sftp, protocolPath, source, maxBytes) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;

  async function* meteredSource() {
    for await (const rawChunk of source) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (chunk.length === 0) continue;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        throw toolError(`上传内容超过大小上限（最大 ${maxBytes} 字节）`, 'file-too-large');
      }
      hash.update(chunk);
      yield chunk;
    }
  }

  if (
    typeof sftp.open === 'function'
    && typeof sftp.write === 'function'
    && typeof sftp.close === 'function'
  ) {
    const handle = await callSftp(sftp, 'open', protocolPath, 'w');
    try {
      await writePipelined(sftp, handle, meteredSource(), 0);
    } finally {
      try {
        await callSftp(sftp, 'close', handle);
      } catch {
        // 忽略关闭句柄时的次生错误，避免掩盖主错误。
      }
    }
    return { bytes, sha256: hash.digest('hex') };
  }

  // 兼容简单 mock 或不支持底层 handle API 的 SFTP 包装对象。
  const writeStream = sftp.createWriteStream(protocolPath, { flags: 'w' });
  const done = new Promise((resolve, reject) => {
    let settled = false;
    const ok = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    const fail = (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    writeStream.once('error', fail);
    writeStream.once('close', ok);
    writeStream.once('finish', ok);
  });

  try {
    for await (const chunk of meteredSource()) {
      await writeChunkToStream(writeStream, chunk);
    }
    writeStream.end();
    await done;
  } catch (error) {
    try { writeStream.destroy(); } catch {}
    await done.catch(() => {});
    throw error;
  }

  return { bytes, sha256: hash.digest('hex') };
}

/** 读取远端文件末尾字节（供 tail_lines 读取大日志时避免受整文件大小限制）。 */
async function readRemoteTailText(sftp, remotePath, { limit, tailLines }) {
  validateItemPath(remotePath);
  const protocolPath = sftpProtocolPath(remotePath);
  const attrs = await callSftp(sftp, 'stat', protocolPath);
  if (isAttrsDirectory(attrs)) {
    throw toolError(`远端路径是目录，不能读取文本：${remotePath}`, 'is-directory');
  }
  const fileSize = Number(attrs.size || 0);
  const startOffset = fileSize > limit ? fileSize - limit : 0;

  const buffer = await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const stream = startOffset > 0
      ? sftp.createReadStream(protocolPath, { start: startOffset })
      : sftp.createReadStream(protocolPath);
    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        stream.destroy();
        reject(toolError(`读取字节数超过上限（最大 ${limit} 字节）`, 'file-too-large'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });

  let slice = buffer;
  // 从文件中间偏移开始读时，可能切在多字节 UTF-8 字符中间，跳过前导续字节（10xxxxxx）。
  if (startOffset > 0) {
    let offset = 0;
    while (offset < slice.length && (slice[offset] & 0xc0) === 0x80) {
      offset += 1;
    }
    slice = slice.subarray(offset);
  }

  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(slice);
  } catch {
    throw toolError('文件不是有效的 UTF-8 文本，无法以文本方式读取', 'unsupported-encoding');
  }
  if (text.includes('\u0000')) {
    throw toolError('文件包含空字节（疑似二进制），请改用 sftp_download 下载', 'unsupported-encoding');
  }

  // 去掉文件末尾单个换行符带来的空尾元素，保持与 `tail -n` 行为一致。
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmedEnding = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  let lines = trimmedEnding === '' ? [] : trimmedEnding.split('\n');
  // 从中间偏移开始读时，第一行大概率是不完整的残行，丢弃掉。
  if (startOffset > 0 && lines.length > 1) {
    lines = lines.slice(1);
  }
  const selected = lines.slice(-tailLines);
  return {
    size: fileSize,
    encoding: 'utf-8',
    content: selected.join('\n'),
    tailLines,
    returnedLines: selected.length,
    truncatedByBytes: startOffset > 0,
  };
}

/**
 * 把「配置 + 策略 + SSH 连接池 + 审计」组装成工具层。
 * 依赖可注入，单测不需要真的连 SSH。
 */
function createServices({ env = process.env, deps = {} } = {}) {
  const dataDir = resolveDataDir(env);
  // 策略文件在启动时读一次：文件损坏直接让 MCP 启动失败，不静默退回只读。
  const policyFileState = deps.policyFileState !== undefined
    ? deps.policyFileState
    : deps.policy
      ? null
      : readPolicyFile({ dataDir, env });
  const policy = deps.policy || createPolicy(env, { filePolicy: policyFileState?.policy });
  const config = deps.config || createConfigStore({
    dataDir,
    passphrase: env.WEB_AUTH_PASSWORD,
  });
  const audit = deps.audit || createAuditLog({
    file: env.MCP_AUDIT_LOG || path.join(dataDir, 'mcp-audit.log'),
    enabled: policy.auditEnabled ?? true,
  });
  const hostTrust = deps.hostTrust || createHostTrust({
    loadRecords: () => config.trustRecords(),
    saveRecords: (records) => config.saveTrustRecords(records),
    // stdio 场景没有前端可问：返回 0 让 host-trust 立即拒绝未知主机。
    emitPrompt: () => 0,
    trustOnFirstUse: policy.trustOnFirstUse,
  });
  // getConnection 每次 connect 都会被调用，且 config.read() 每次都读盘：
  // 因此用户在 Web 设置里改了 host/port/凭据后，无需重建 services，
  // 下一次请求就会按最新配置连接（连接池内部用配置指纹判断是否需要重连）。
  const pool = deps.pool || createSshPool({
    getConnection: (connectionId) => resolveConnection(config.read(), connectionId),
    hostTrust,
  });

  /** 兼容注入的假 policy（单测）：没有对应方法时按默认推断。 */
  function modeFor(connection) {
    if (typeof policy.modeFor === 'function') {
      return policy.modeFor(connection);
    }
    return policy.defaultMode || (policy.execAllowed ? 'exec' : 'read-only');
  }

  function rootsFor(connection) {
    if (typeof policy.rootsFor === 'function') {
      return policy.rootsFor(connection);
    }
    return [];
  }

  function commandPrefixesFor(connection) {
    if (typeof policy.commandPrefixesFor === 'function') {
      return policy.commandPrefixesFor(connection);
    }
    return [];
  }

  function effectiveMaxTransferBytes() {
    const value = Number(policy.maxTransferBytes);
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_TRANSFER_BYTES;
  }

  function assertPathAllowed(remotePath, connection) {
    if (typeof policy.checkPathAllowed !== 'function') return;
    const verdict = policy.checkPathAllowed(remotePath, connection);
    if (!verdict.allowed) {
      throw toolError(verdict.reason, verdict.code || 'path-forbidden');
    }
  }

  function assertLocalPathAllowed(localPath) {
    if (typeof policy.checkLocalPathAllowed === 'function') {
      const verdict = policy.checkLocalPathAllowed(localPath, { dataDir });
      if (!verdict.allowed) {
        throw toolError(verdict.reason, verdict.code || 'local-path-forbidden');
      }
      return verdict.resolvedPath || path.resolve(localPath);
    }
    const raw = String(localPath || '').trim();
    if (!raw) {
      throw toolError('local_path 不能为空', 'invalid-argument');
    }
    return path.resolve(raw);
  }

  function listConnections({ query } = {}) {
    const store = config.read();
    const allConnections = listConnectionSummaries(store, store.hostTrustRecords)
      .map((connection) => {
        const ref = { id: connection.id, name: connection.name };
        const allowedRoots = rootsFor(ref);
        const commandPrefixes = commandPrefixesFor(ref);
        return {
          ...connection,
          mode: modeFor(ref),
          writeAllowed: Boolean(policy.allowWrite),
          ...(allowedRoots.length > 0 ? { allowedRoots } : {}),
          ...(commandPrefixes.length > 0 ? { commandPrefixes } : {}),
        };
      });

    const keyword = String(query || '').trim().toLowerCase();
    const connections = keyword
      ? allConnections.filter((item) => (
        item.id.toLowerCase().includes(keyword)
        || item.name.toLowerCase().includes(keyword)
        || item.host.toLowerCase().includes(keyword)
        || item.username.toLowerCase().includes(keyword)
      ))
      : allConnections;

    return {
      dataDir,
      count: connections.length,
      ...(keyword ? { totalCount: allConnections.length, query: String(query).trim() } : {}),
      execAllowed: policy.execAllowed,
      writeAllowed: Boolean(policy.allowWrite),
      defaultMode: policy.defaultMode || 'read-only',
      connections,
    };
  }

  function getServerInfo() {
    return {
      name: 'ai-ssh-client',
      version: packageJson.version,
      dataDir,
      node: process.version,
      policy: policy.describe(),
      policyFile: policyFileState
        ? { path: policyFileState.path, exists: policyFileState.exists }
        : null,
      envOverrides: overriddenEnvVars(env),
      audit: { enabled: audit.enabled, file: audit.file },
    };
  }

  async function testConnection({ connection_id: connectionKey }) {
    const connection = resolveConnection(config.read(), connectionKey);
    const result = await pool.exec(connection.id, 'echo ai-ssh-client-mcp-ok', {
      timeoutMs: 10_000,
      maxOutputBytes: 4096,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.exitCode !== 0 || !output.includes('ai-ssh-client-mcp-ok')) {
      audit.record({
        tool: 'test_connection',
        connection: connection.id,
        host: connection.host,
        outcome: 'failed',
        exitCode: result.exitCode,
        timedOut: result.timedOut,
      });
      throw toolError(
        `连接测试失败（exitCode=${result.exitCode}）：${result.stderr.trim() || result.stdout.trim() || '无输出'}`,
        'ssh-test-failed',
      );
    }
    audit.record({
      tool: 'test_connection',
      connection: connection.id,
      host: connection.host,
      outcome: 'ok',
      durationMs: result.durationMs,
    });
    return {
      ok: true,
      connection: connectionRef(connection),
      mode: modeFor(connection),
      writeAllowed: Boolean(policy.allowWrite),
      latencyMs: result.durationMs,
      hostKeyFingerprint: pool.observedFingerprint(connection.id),
    };
  }

  async function execCommand({
    connection_id: connectionKey,
    command,
    timeout_ms: timeoutMs,
    cwd,
    max_output_bytes: maxOutputBytes,
  }) {
    // 先解析连接：连接级模式需要知道是哪台机器，未知连接也不能靠策略报错掩盖。
    const connection = resolveConnection(config.read(), connectionKey);
    const mode = modeFor(connection);

    let cleanCwd = null;
    if (cwd !== undefined && cwd !== null && String(cwd).trim() !== '') {
      cleanCwd = String(cwd).trim();
      if (/[\r\n\0]/.test(cleanCwd)) {
        throw toolError('cwd 不能包含换行符或空字节', 'invalid-argument');
      }
      assertPathAllowed(cleanCwd, connection);
    }

    const decision = policy.evaluateCommand(command, { connection });
    if (!decision.allowed) {
      audit.record({
        tool: 'ssh_exec',
        connection: connection.id,
        host: connection.host,
        command: String(command || ''),
        ...(cleanCwd ? { cwd: cleanCwd } : {}),
        mode,
        outcome: 'blocked',
        code: decision.code,
        rule: decision.rule || null,
      });
      throw toolError(decision.reason, decision.code);
    }

    const effectiveMaxOutput = clampPositiveInt(maxOutputBytes, {
      min: 1024,
      max: policy.maxOutputBytes,
      fallback: policy.maxOutputBytes,
    });
    const finalCommand = cleanCwd ? `cd -- ${quotePosix(cleanCwd)} && ${command}` : command;

    let result;
    try {
      result = await pool.exec(connection.id, finalCommand, {
        timeoutMs: clampTimeout(timeoutMs, policy.execTimeoutMs),
        maxOutputBytes: effectiveMaxOutput,
      });
    } catch (error) {
      audit.record({
        tool: 'ssh_exec',
        connection: connection.id,
        host: connection.host,
        command,
        ...(cleanCwd ? { cwd: cleanCwd } : {}),
        mode,
        outcome: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }

    audit.record({
      tool: 'ssh_exec',
      connection: connection.id,
      host: connection.host,
      command,
      ...(cleanCwd ? { cwd: cleanCwd } : {}),
      mode,
      outcome: result.timedOut ? 'timeout' : result.exitCode === 0 ? 'ok' : 'nonzero-exit',
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      truncated: result.truncated,
      exception: decision.rule === 'exception',
    });

    return {
      connection: connectionRef(connection),
      mode,
      ...(cleanCwd ? { cwd: cleanCwd } : {}),
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      stdout: result.stdout,
      stderr: result.stderr,
      truncated: result.truncated,
    };
  }

  async function listDirectory({
    connection_id: connectionKey,
    path: remotePath,
    filter,
    include_hidden: includeHidden = true,
    limit,
  }) {
    const connection = resolveConnection(config.read(), connectionKey);
    const requested = String(remotePath || '.').trim() || '.';
    assertPathAllowed(requested, connection);
    const effectiveLimit = clampPositiveInt(limit, {
      min: 1,
      max: MAX_DIRECTORY_ENTRIES,
      fallback: MAX_DIRECTORY_ENTRIES,
    });
    const entries = await pool.list(connection.id, requested);
    const sorted = entries
      .filter((entry) => entry.name !== '.' && entry.name !== '..')
      .filter((entry) => (includeHidden ? true : !String(entry.name).startsWith('.')))
      .filter((entry) => matchNameFilter(entry.name, filter))
      .map((entry) => ({
        ...entry,
        path: joinRemotePath(requested, entry.name),
      }))
      .sort((a, b) => {
        if (a.type !== b.type) {
          return a.type === 'directory' ? -1 : b.type === 'directory' ? 1 : 0;
        }
        return a.name.localeCompare(b.name);
      });
    return {
      connection: connectionRef(connection),
      path: requested,
      ...(filter ? { filter: String(filter).trim() } : {}),
      count: sorted.length,
      truncated: sorted.length > effectiveLimit,
      entries: sorted.slice(0, effectiveLimit),
    };
  }

  async function statPath({
    connection_id: connectionKey,
    path: remotePath,
    follow_symlinks: followSymlinks = true,
  }) {
    const connection = resolveConnection(config.read(), connectionKey);
    const requested = String(remotePath || '').trim();
    if (!requested) {
      throw toolError('path 不能为空', 'invalid-argument');
    }
    assertPathAllowed(requested, connection);
    const attributes = followSymlinks === false && typeof pool.lstat === 'function'
      ? await pool.lstat(connection.id, requested)
      : await pool.stat(connection.id, requested);
    return {
      connection: connectionRef(connection),
      path: requested,
      ...attributes,
    };
  }

  async function readFile({
    connection_id: connectionKey,
    path: remotePath,
    max_bytes: maxBytes,
    start_line: startLine,
    end_line: endLine,
    tail_lines: tailLines,
  }) {
    const connection = resolveConnection(config.read(), connectionKey);
    const requested = String(remotePath || '').trim();
    if (!requested) {
      throw toolError('path 不能为空', 'invalid-argument');
    }
    if (tailLines !== undefined && (startLine !== undefined || endLine !== undefined)) {
      throw toolError('tail_lines 不能与 start_line / end_line 同时使用', 'invalid-argument');
    }
    if (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1)) {
      throw toolError('start_line 必须是 >= 1 的整数', 'invalid-argument');
    }
    if (endLine !== undefined && (!Number.isInteger(endLine) || endLine < 1)) {
      throw toolError('end_line 必须是 >= 1 的整数', 'invalid-argument');
    }
    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      throw toolError('end_line 不能小于 start_line', 'invalid-argument');
    }
    if (tailLines !== undefined && (!Number.isInteger(tailLines) || tailLines < 1)) {
      throw toolError('tail_lines 必须是 >= 1 的整数', 'invalid-argument');
    }

    assertPathAllowed(requested, connection);
    const requestedMax = Number(maxBytes);
    const limit = Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.min(Math.round(requestedMax), policy.maxReadBytes)
      : policy.maxReadBytes;

    if (tailLines !== undefined) {
      const tailed = await pool.withSftp(connection.id, async (sftp) => {
        try {
          return await readRemoteTailText(sftp, requested, { limit, tailLines });
        } catch (error) {
          throw normalizeSftpError(error, requested);
        }
      });
      return {
        connection: connectionRef(connection),
        path: requested,
        ...tailed,
      };
    }

    const file = await pool.withSftp(connection.id, async (sftp) => {
      try {
        // 复用 Web 网关的读取实现：它内部会做 ~ 转换、路径校验、大小限制与二进制粗检。
        return await readSftpTextFile(sftp, requested, limit);
      } catch (error) {
        throw normalizeSftpError(error, requested);
      }
    });

    if (startLine !== undefined || endLine !== undefined) {
      const allLines = file.content.replace(/\r\n/g, '\n').split('\n');
      const from = startLine || 1;
      const to = Math.min(endLine || allLines.length, allLines.length);
      const sliced = from > allLines.length ? [] : allLines.slice(from - 1, to);
      return {
        connection: connectionRef(connection),
        path: requested,
        size: file.size,
        encoding: file.encoding,
        totalLines: allLines.length,
        startLine: from,
        endLine: sliced.length > 0 ? from + sliced.length - 1 : from - 1,
        truncated: from > 1 || to < allLines.length,
        content: sliced.join('\n'),
      };
    }

    return {
      connection: connectionRef(connection),
      path: requested,
      size: file.size,
      encoding: file.encoding,
      content: file.content,
    };
  }

  async function writeFile({
    connection_id: connectionKey,
    path: remotePath,
    content,
    dry_run: dryRun = false,
    overwrite = true,
    create_dirs: createDirs = false,
    mode,
  }) {
    const connection = resolveConnection(config.read(), connectionKey);
    const requested = String(remotePath || '').trim();
    if (!requested) {
      throw toolError('path 不能为空', 'invalid-argument');
    }
    if (typeof content !== 'string') {
      throw toolError('content 必须是字符串', 'invalid-argument');
    }
    if (mode !== undefined && mode !== null && String(mode).trim() !== '') {
      try {
        parsePermissionMode(mode);
      } catch {
        throw toolError(`mode "${mode}" 无效，应为八进制权限（例如 "644" 或 "755"）`, 'invalid-argument');
      }
    }
    if (!policy.allowWrite && !dryRun) {
      audit.record({
        tool: 'sftp_write_text',
        connection: connection.id,
        host: connection.host,
        path: requested,
        outcome: 'blocked',
        code: 'write-disabled',
      });
      throw toolError('MCP 文件写入未开启。请在 Web 设置 → MCP 中启用 allowWrite，或设置 MCP_ALLOW_WRITE=1。', 'write-disabled');
    }
    try {
      validateItemPath(requested);
    } catch {
      throw toolError(`不允许写入受保护路径：${requested}`, 'path-forbidden');
    }
    assertPathAllowed(requested, connection);

    if (dryRun) {
      const preview = await pool.withSftp(connection.id, async (sftp) => {
        const protocolPath = sftpProtocolPath(requested);
        let existing = null;
        try {
          const attrs = await statOptional(sftp, protocolPath);
          if (attrs) {
            if (isAttrsDirectory(attrs)) {
              throw toolError(`远端路径是目录，不能覆盖写入：${requested}`, 'is-directory');
            }
            const loaded = await readSftpTextFile(sftp, requested, policy.maxReadBytes);
            existing = loaded.content;
          }
        } catch (error) {
          throw normalizeSftpError(error, requested);
        }
        const diff = buildPreviewDiff(requested, existing ?? '', content);
        return {
          path: requested,
          exists: existing !== null,
          changed: diff.changed,
          diff: diff.text,
        };
      });
      return {
        connection: connectionRef(connection),
        dryRun: true,
        ...preview,
      };
    }

    let appliedMode = null;
    try {
      await pool.withSftp(connection.id, async (sftp) => {
        const protocolPath = sftpProtocolPath(requested);
        const existingAttrs = await statOptional(sftp, protocolPath);
        if (existingAttrs) {
          if (isAttrsDirectory(existingAttrs)) {
            throw toolError(`远端路径是目录，不能覆盖写入：${requested}`, 'is-directory');
          }
          if (!overwrite) {
            throw toolError(`远端文件已存在（${requested}）；如需覆盖请设置 overwrite=true`, 'already-exists');
          }
        }
        if (createDirs) {
          const parentDir = posixPath.dirname(requested);
          if (parentDir && parentDir !== '.' && parentDir !== '/' && parentDir !== '~') {
            await ensureRemoteDirectory(sftp, parentDir);
          }
        }
        await writeSftpTextFile(sftp, requested, content);
        if (mode !== undefined && mode !== null && String(mode).trim() !== '') {
          const chmodRes = await setSftpPermissions(sftp, requested, mode);
          appliedMode = chmodRes.mode;
        }
      });
    } catch (error) {
      const normalized = normalizeSftpError(error, requested);
      audit.record({
        tool: 'sftp_write_text',
        connection: connection.id,
        host: connection.host,
        path: requested,
        outcome: 'error',
        code: normalized.code || 'sftp-error',
        error: normalized.message,
      });
      throw normalized;
    }

    const buffer = Buffer.from(content, 'utf8');
    const bytes = buffer.length;
    const sha256 = sha256Hex(buffer);
    audit.record({
      tool: 'sftp_write_text',
      connection: connection.id,
      host: connection.host,
      path: requested,
      bytes,
      sha256,
      outcome: 'ok',
    });
    return {
      connection: connectionRef(connection),
      path: requested,
      bytes,
      sha256,
      written: true,
      ...(appliedMode ? { mode: appliedMode } : {}),
    };
  }

  async function uploadFile({
    connection_id: connectionKey,
    remote_path: remotePathInput,
    local_path: localPathInput,
    content_base64: contentBase64,
    overwrite = false,
    create_dirs: createDirs = false,
    mode,
  }) {
    const startedAt = Date.now();
    const connection = resolveConnection(config.read(), connectionKey);
    const rawRemote = String(remotePathInput || '').trim();
    if (!rawRemote) {
      throw toolError('remote_path 不能为空', 'invalid-argument');
    }

    const hasLocal = localPathInput !== undefined && localPathInput !== null && String(localPathInput).trim() !== '';
    const hasBase64 = contentBase64 !== undefined && contentBase64 !== null;
    if (hasLocal === hasBase64) {
      throw toolError('local_path 与 content_base64 必须二选一提供', 'invalid-argument');
    }

    if (mode !== undefined && mode !== null && String(mode).trim() !== '') {
      try {
        parsePermissionMode(mode);
      } catch {
        throw toolError(`mode "${mode}" 无效，应为八进制权限（例如 "644" 或 "755"）`, 'invalid-argument');
      }
    }

    if (!policy.allowWrite) {
      audit.record({
        tool: 'sftp_upload',
        connection: connection.id,
        host: connection.host,
        remotePath: rawRemote,
        source: hasLocal ? 'local' : 'base64',
        outcome: 'blocked',
        code: 'write-disabled',
      });
      throw toolError(
        'MCP 文件写入/上传未开启。请在 Web 设置 → MCP 中启用 allowWrite，或设置 MCP_ALLOW_WRITE=1。',
        'write-disabled',
      );
    }

    const maxTransfer = effectiveMaxTransferBytes();
    let resolvedLocal = null;
    let inlineBuffer = null;
    let finalRemote = rawRemote;

    if (hasLocal) {
      resolvedLocal = assertLocalPathAllowed(localPathInput);
      let stat;
      try {
        stat = fs.statSync(resolvedLocal);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          throw toolError(`本地文件不存在：${resolvedLocal}`, 'local-not-found');
        }
        throw toolError(`无法读取本地文件（${resolvedLocal}）：${error.message}`, 'local-io-error');
      }
      if (!stat.isFile()) {
        throw toolError(`local_path 不是普通文件（暂不支持直接上传目录）：${resolvedLocal}`, 'is-directory');
      }
      if (stat.size > maxTransfer) {
        throw toolError(
          `本地文件过大（${stat.size} 字节，上限 ${maxTransfer} 字节）；可调整 limits.maxTransferBytes 或 MCP_MAX_TRANSFER_BYTES`,
          'file-too-large',
        );
      }
      if (finalRemote.endsWith('/')) {
        finalRemote = joinRemotePath(finalRemote, path.basename(resolvedLocal));
      }
    } else {
      if (finalRemote.endsWith('/')) {
        throw toolError('使用 content_base64 上传时 remote_path 必须包含具体文件名，不能以 "/" 结尾', 'invalid-argument');
      }
      inlineBuffer = decodeBase64Strict(contentBase64);
      const inlineLimit = Math.min(maxTransfer, MAX_INLINE_TRANSFER_BYTES);
      if (inlineBuffer.length > inlineLimit) {
        throw toolError(
          `Base64 上传内容过大（${inlineBuffer.length} 字节，内联上限 ${inlineLimit} 字节）；大文件请改用 local_path 流式上传`,
          'file-too-large',
        );
      }
    }

    try {
      validateItemPath(finalRemote);
    } catch {
      throw toolError(`不允许上传到受保护路径：${finalRemote}`, 'path-forbidden');
    }
    assertPathAllowed(finalRemote, connection);

    let result;
    let overwritten = false;
    let appliedMode = null;

    try {
      result = await pool.withSftp(connection.id, async (sftp) => {
        const protocolPath = sftpProtocolPath(finalRemote);
        const existingAttrs = await statOptional(sftp, protocolPath);
        if (existingAttrs) {
          if (isAttrsDirectory(existingAttrs)) {
            throw toolError(
              `远端目标 "${finalRemote}" 是已存在的目录；请指定完整文件路径（或以 "/" 结尾自动拼接本地文件名）`,
              'is-directory',
            );
          }
          if (!overwrite) {
            throw toolError(
              `远端文件已存在（${finalRemote}）；为防止误覆盖默认拒绝，如需覆盖请设置 overwrite=true`,
              'already-exists',
            );
          }
          overwritten = true;
        }

        if (createDirs) {
          const parentDir = posixPath.dirname(finalRemote);
          if (parentDir && parentDir !== '.' && parentDir !== '/' && parentDir !== '~') {
            await ensureRemoteDirectory(sftp, parentDir);
          }
        }

        const source = hasLocal ? fs.createReadStream(resolvedLocal) : [inlineBuffer];
        const uploaded = await streamUploadToSftp(sftp, protocolPath, source, maxTransfer);

        if (mode !== undefined && mode !== null && String(mode).trim() !== '') {
          const chmodRes = await setSftpPermissions(sftp, finalRemote, mode);
          appliedMode = chmodRes.mode;
        }
        return uploaded;
      });
    } catch (error) {
      const normalized = normalizeSftpError(error, finalRemote);
      audit.record({
        tool: 'sftp_upload',
        connection: connection.id,
        host: connection.host,
        remotePath: finalRemote,
        ...(resolvedLocal ? { localPath: resolvedLocal } : {}),
        source: hasLocal ? 'local' : 'base64',
        outcome: 'error',
        code: normalized.code || 'sftp-error',
        error: normalized.message,
      });
      throw normalized;
    }

    const durationMs = Date.now() - startedAt;
    audit.record({
      tool: 'sftp_upload',
      connection: connection.id,
      host: connection.host,
      remotePath: finalRemote,
      ...(resolvedLocal ? { localPath: resolvedLocal } : {}),
      source: hasLocal ? 'local' : 'base64',
      bytes: result.bytes,
      sha256: result.sha256,
      overwritten,
      durationMs,
      outcome: 'ok',
    });

    return {
      connection: connectionRef(connection),
      remotePath: finalRemote,
      ...(resolvedLocal ? { localPath: resolvedLocal } : {}),
      source: hasLocal ? 'local' : 'base64',
      bytes: result.bytes,
      sha256: result.sha256,
      overwritten,
      ...(appliedMode ? { mode: appliedMode } : {}),
      durationMs,
    };
  }

  async function downloadFile({
    connection_id: connectionKey,
    remote_path: remotePathInput,
    local_path: localPathInput,
    overwrite = false,
    create_dirs: createDirs = true,
    max_bytes: maxBytes,
  }) {
    const startedAt = Date.now();
    const connection = resolveConnection(config.read(), connectionKey);
    const remotePath = String(remotePathInput || '').trim();
    if (!remotePath) {
      throw toolError('remote_path 不能为空', 'invalid-argument');
    }
    try {
      validateItemPath(remotePath);
    } catch {
      throw toolError(`无效的远端文件路径：${remotePath}`, 'path-forbidden');
    }
    assertPathAllowed(remotePath, connection);

    const hasLocal = localPathInput !== undefined && localPathInput !== null && String(localPathInput).trim() !== '';
    const target = hasLocal ? 'local' : 'base64';
    const maxTransfer = effectiveMaxTransferBytes();
    const baseCap = target === 'local' ? maxTransfer : Math.min(maxTransfer, MAX_INLINE_TRANSFER_BYTES);
    const effectiveLimit = clampPositiveInt(maxBytes, {
      min: 1024,
      max: baseCap,
      fallback: baseCap,
    });

    let finalLocalPath = null;
    let overwritten = false;

    if (hasLocal) {
      const rawLocal = String(localPathInput).trim();
      const remoteName = posixPath.basename(remotePath.replace(/\/+$/, ''));
      let candidate = rawLocal;
      const endsWithSep = rawLocal.endsWith('/') || rawLocal.endsWith('\\');
      if (endsWithSep) {
        candidate = path.join(rawLocal, remoteName);
      } else {
        try {
          if (fs.existsSync(path.resolve(rawLocal)) && fs.statSync(path.resolve(rawLocal)).isDirectory()) {
            candidate = path.join(rawLocal, remoteName);
          }
        } catch {
          // 让后续校验处理不可访问路径。
        }
      }

      finalLocalPath = assertLocalPathAllowed(candidate);
      if (fs.existsSync(finalLocalPath)) {
        const existingStat = fs.statSync(finalLocalPath);
        if (existingStat.isDirectory()) {
          throw toolError(`本地目标是目录，不能覆盖写入：${finalLocalPath}`, 'is-directory');
        }
        if (!overwrite) {
          throw toolError(
            `本地文件已存在（${finalLocalPath}）；如需覆盖请设置 overwrite=true`,
            'already-exists',
          );
        }
        overwritten = true;
      }

      const parentDir = path.dirname(finalLocalPath);
      if (!fs.existsSync(parentDir) && !createDirs) {
        throw toolError(
          `本地父目录不存在（${parentDir}）；请先创建目录或设置 create_dirs=true`,
          'parent-not-found',
        );
      }
    }

    let transferred;
    try {
      transferred = await pool.withSftp(connection.id, async (sftp) => {
        const protocolPath = sftpProtocolPath(remotePath);
        const attrs = await callSftp(sftp, 'stat', protocolPath);
        if (isAttrsDirectory(attrs)) {
          throw toolError(`远端路径是目录，暂不支持直接下载目录：${remotePath}`, 'is-directory');
        }
        const remoteSize = Number(attrs.size || 0);
        if (remoteSize > effectiveLimit) {
          const hint = target === 'base64'
            ? '；大文件请传 local_path 流式下载到本地'
            : '；可调整 limits.maxTransferBytes 或 MCP_MAX_TRANSFER_BYTES';
          throw toolError(
            `远端文件过大（${remoteSize} 字节，上限 ${effectiveLimit} 字节）${hint}`,
            'file-too-large',
          );
        }

        const usePipelined = (
          typeof sftp.open === 'function'
          && typeof sftp.read === 'function'
          && typeof sftp.close === 'function'
        );
        const readStream = usePipelined
          ? createPipelinedReadStream(sftp, protocolPath)
          : sftp.createReadStream(protocolPath);

        const hash = crypto.createHash('sha256');
        let bytes = 0;

        if (target === 'local') {
          const parentDir = path.dirname(finalLocalPath);
          if (createDirs) {
            fs.mkdirSync(parentDir, { recursive: true });
          }
          const tempPath = `${finalLocalPath}.mcp-dl-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
          const writeStream = fs.createWriteStream(tempPath, { mode: 0o600 });
          try {
            for await (const rawChunk of readStream) {
              const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
              bytes += chunk.length;
              if (bytes > effectiveLimit) {
                throw toolError(`下载字节数超过上限（最大 ${effectiveLimit} 字节）`, 'file-too-large');
              }
              hash.update(chunk);
              await writeChunkToStream(writeStream, chunk);
            }
            await finishWriteStream(writeStream);
            fs.renameSync(tempPath, finalLocalPath);
          } catch (error) {
            try { readStream.destroy(); } catch {}
            try { writeStream.destroy(); } catch {}
            try { fs.rmSync(tempPath, { force: true }); } catch {}
            throw error;
          }
          return { bytes, sha256: hash.digest('hex') };
        }

        const chunks = [];
        try {
          for await (const rawChunk of readStream) {
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            bytes += chunk.length;
            if (bytes > effectiveLimit) {
              throw toolError(`下载字节数超过上限（最大 ${effectiveLimit} 字节）`, 'file-too-large');
            }
            hash.update(chunk);
            chunks.push(chunk);
          }
        } catch (error) {
          try { readStream.destroy(); } catch {}
          throw error;
        }
        return {
          bytes,
          sha256: hash.digest('hex'),
          contentBase64: Buffer.concat(chunks).toString('base64'),
        };
      });
    } catch (error) {
      const normalized = normalizeSftpError(error, remotePath);
      audit.record({
        tool: 'sftp_download',
        connection: connection.id,
        host: connection.host,
        remotePath,
        ...(finalLocalPath ? { localPath: finalLocalPath } : {}),
        target,
        outcome: 'error',
        code: normalized.code || 'sftp-error',
        error: normalized.message,
      });
      throw normalized;
    }

    const durationMs = Date.now() - startedAt;
    audit.record({
      tool: 'sftp_download',
      connection: connection.id,
      host: connection.host,
      remotePath,
      ...(finalLocalPath ? { localPath: finalLocalPath } : {}),
      target,
      bytes: transferred.bytes,
      sha256: transferred.sha256,
      ...(target === 'local' ? { overwritten } : {}),
      durationMs,
      outcome: 'ok',
    });

    if (target === 'local') {
      return {
        connection: connectionRef(connection),
        remotePath,
        localPath: finalLocalPath,
        target,
        bytes: transferred.bytes,
        sha256: transferred.sha256,
        overwritten,
        durationMs,
      };
    }

    return {
      connection: connectionRef(connection),
      remotePath,
      target,
      bytes: transferred.bytes,
      sha256: transferred.sha256,
      encoding: 'base64',
      contentBase64: transferred.contentBase64,
      durationMs,
    };
  }

  function close() {
    pool.closeAll();
  }

  return {
    dataDir,
    policy,
    audit,
    listConnections,
    getServerInfo,
    testConnection,
    execCommand,
    listDirectory,
    statPath,
    readFile,
    writeFile,
    uploadFile,
    downloadFile,
    close,
  };
}

module.exports = {
  MAX_DIRECTORY_ENTRIES,
  MAX_INLINE_TRANSFER_BYTES,
  joinRemotePath,
  matchNameFilter,
  decodeBase64Strict,
  createServices,
};
