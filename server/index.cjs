const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const posixPath = require('node:path').posix;
const { StringDecoder } = require('node:string_decoder');

const express = require('express');
const { Client } = require('ssh2');
const { WebSocketServer } = require('ws');
const {
  makeSentinelMarker,
  parseSentinel,
  stripCompleteSentinelArtifacts,
  stripVisibleAgentArtifacts,
  wrapCommandWithSentinel,
} = require('./sentinel.cjs');
const {
  createSftpDirectory,
  deleteSftpItem,
  deleteSftpItems,
  readSftpTextFile,
  renameSftpItem,
  setSftpPermissions,
  sftpProtocolPath,
  writeSftpTextFile,
} = require('./sftp-items.cjs');
const { createSftpTransferService } = require('./sftp-transfer.cjs');
const sftpOps = require('./sftp-ops.cjs');
const { buildDownloadEtag, readSftpFileEdges, readSftpSmallFile, EDGE_BYTES } = require('./sftp-download-validator.cjs');
const { createPipelinedReadStream } = require('./sftp-pipelined-read.cjs');
const { execCommand } = require('./ssh-exec.cjs');
const { openTransport } = require('./ssh-transport.cjs');
const { createPortForwardManager } = require('./port-forward.cjs');
const sshKeys = require('./ssh-keys.cjs');
const batchExec = require('./batch-exec.cjs');
const { sudoReadTextFile, sudoWriteTextFile } = require('./sudo-fs.cjs');
const agentTools = require('./agent-tools.cjs');
const { createAgentConversationStore } = require('./agent-conversations.cjs');
const { createAgentAttachmentStore } = require('./agent-attachments.cjs');
const aiProviders = require('./ai-providers/index.cjs');
const {
  buildMonitorCommand,
  parseMonitorOutput,
  listListeningPorts,
  killRemoteProcess,
  listSystemdServices,
  controlSystemdService,
  getSystemdServiceLogs,
  getCrontab,
  saveCrontab,
  getFirewallStatus,
  manageFirewallRule,
} = require('./monitor.cjs');
const {
  listContainers,
  inspectContainer,
  containerLogs,
  openContainerLogStream,
  containerAction,
  updateContainer,
  recreateContainer,
  removeContainer,
  pruneDocker,
  containerStats,
  listImages,
  pullImage,
  removeImage,
  runContainer,
  listVolumes,
  removeVolume,
  listNetworks,
  removeNetwork,
  listComposeProjects,
  readComposeFile,
  saveComposeAndUp,
  composeProjectAction,
  composeProjectLogs,
  quoteArg: quoteDockerArg,
} = require('./docker-manager.cjs');
const { buildSearchCommand, parseSearchOutput } = require('./sftp-search.cjs');
const { readSftpPreview, resolveInlineMime } = require('./sftp-preview.cjs');
const { createAuth } = require('./auth.cjs');
const { createAuditLogger } = require('./audit-log.cjs');
const { createHostTrust } = require('./host-trust.cjs');
const { createSecretStore } = require('./secret-store.cjs');
const { normalizeImportData, applyImportData, importSummary } = require('./store-import.cjs');
const { sessionKeyOf, clientKeysOf } = require('./session-key.cjs');
const { createSessionCleanup } = require('./session-cleanup.cjs');
const { deleteIfCurrent } = require('./agent-exec-registry.cjs');
const {
  createDefaultPolicy: createDefaultMcpPolicy,
  overriddenEnvVars: mcpOverriddenEnvVars,
  readPolicyFile: readMcpPolicyFile,
  writePolicyFile: writeMcpPolicyFile,
} = require('./mcp/policy-file.cjs');
const { resolveTlsOptions } = require('./tls.cjs');
const {
  probeInteractivePwd,
  stripPwdProbeArtifacts,
} = require('./shell-cwd-probe.cjs');

const PORT = Number(process.env.WEB_PORT || 5080);
// 默认仅监听 127.0.0.1，避免凭据暴露到局域网；Docker 需在容器内监听 0.0.0.0（见 compose）。
const HOST = process.env.WEB_HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'config.json');
const SFTP_TRANSFERS_PATH = path.join(DATA_DIR, 'sftp-transfers.json');
const agentConversationStore = createAgentConversationStore({ dataDir: DATA_DIR });
const agentAttachmentStore = createAgentAttachmentStore({ dataDir: DATA_DIR });
const AI_DEBUG_LOG_FILE = process.env.AI_DEBUG_LOG_FILE || '';
const AI_DEBUG_LOG_STDOUT = process.env.AI_DEBUG_LOG === '1';

function redactAiDebugText(value) {
  return String(value || '')
    .replace(/(api[_-]?key|token|password|secret|authorization)\s*[:=]\s*["']?[^"'\s,}]+/gi, '$1=[redacted]')
    .slice(0, 4000);
}

function writeAiDebug(kind, requestId, providerId, content, extra = {}) {
  if (!AI_DEBUG_LOG_FILE && !AI_DEBUG_LOG_STDOUT) return;
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    kind,
    requestId: requestId || '',
    providerId: providerId || '',
    content: redactAiDebugText(content),
    ...extra,
  });
  if (AI_DEBUG_LOG_STDOUT) console.warn(`[ai-debug] ${line}`);
  if (AI_DEBUG_LOG_FILE) {
    const file = path.isAbsolute(AI_DEBUG_LOG_FILE)
      ? AI_DEBUG_LOG_FILE
      : path.join(DATA_DIR, AI_DEBUG_LOG_FILE);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${line}\n`);
    } catch (error) {
      console.warn(`[ai-debug] failed to write log: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
const STATIC_DIR = path.join(__dirname, '..', 'dist', 'renderer');
// HTTPS（可选）：浏览器会拦截纯 HTTP 页面上的不安全下载（.pcap/.zip 等），
// 局域网部署建议用 WEB_TLS=1 自签名证书或 WEB_TLS_CERT/WEB_TLS_KEY 接入正式证书。
const TLS_OPTIONS = (() => {
  try {
    return resolveTlsOptions(process.env, { dataDir: DATA_DIR, log: console.info });
  } catch (error) {
    console.error(`TLS configuration error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
})();

const defaultSettings = {
  // 空字符串 = 跟随系统语言；非受支持语言回退英文
  language: '',
  theme: 'dark',
  fontSize: 14,
  fontFamily: "Consolas, 'Courier New', monospace",
  keepaliveInterval: 60,
  keepaliveCountMax: 3,
  autoReconnect: true,
  maxReconnectAttempts: 5,
  showTerminalOutputPrompt: true,
  terminalTheme: 'dark',
  terminalScrollback: 3000,
  terminalCursorStyle: 'block',
  terminalCursorBlink: true,
  terminalCopyOnSelect: false,
  terminalShellIntegration: true,
  agentSemanticSummaryContextLength: 12000,
  agentReadOnlyMode: false,
  maxPersistedSessions: 8,
  maxScrollbackBytesPerSession: 150 * 1024,
  fileManagerPersistent: false,
  mobileKeyBarMode: 'auto',
};

// 会话表：key 为 sessionKeyOf(connectionId, clientId) 复合键（格式见 session-key.cjs）。
// Web 多客户端隔离：同一连接配置可被多台浏览器同时打开，每个客户端拥有独立 SSH shell 会话，
// 防止两台电脑（或同一浏览器两个标签页）共享同一会话互相串命令。
const sessions = new Map();
const sockets = new Set();
const activeAiRequests = new Map();
// 在途 agent 执行：key = sessionKeyOf(connectionId, clientId)。
// 必须按客户端区分：多客户端连同一台主机时，若只按 connectionId 索引，
// 后发起的执行会覆盖前一个的取消句柄，导致"取消/暂停"误伤别的客户端。
const activeAgentExecs = new Map();
const AGENT_INTERRUPT_SETTLE_MS = 250;
// 幽灵会话宽限期：WS 断开（关标签/崩溃/断网）后延迟释放 SSH 会话，
// 同 clientId 的新 socket 重连（网络瞬断秒级恢复）可取消清理，不误杀 vim 等现场。
const SESSION_CLEANUP_GRACE_MS = 20 * 1000;
// 前端 pagehide 通知后的快清宽限期：F5 刷新重挂需保留现场，因此不立即清，
// 只把宽限缩短到 5s（刷新后新页面秒级重连会取消；真关闭则 5s 后释放）。
const SESSION_CLEANUP_FAST_MS = 5 * 1000;
// WS 发送背压阈值：目标 socket 缓冲超高水位 → 暂停 shell 输出，排空到低水位 → 恢复。
const WS_HIGH_WATER = 512 * 1024;
const WS_LOW_WATER = 128 * 1024;

// 会话延迟清理：WS 断开后按 clientId 宽限释放；同 clientId 重连会取消。
const sessionCleanup = createSessionCleanup({
  sockets,
  sessions,
  closeSessionByKey,
  graceMs: SESSION_CLEANUP_GRACE_MS,
});

/** SSH 路由的客户端标识：优先 x-ssh-client-id，兼容旧版 x-sftp-client-id。 */
function requestClientId(request) {
  return String(request.get('x-ssh-client-id') || request.get('x-sftp-client-id') || '').slice(0, 200);
}

/** 删除连接配置时只关闭发起请求的客户端自己的会话，不能波及其他在线客户端。 */
function closeSessionsForConnection(connectionId, clientId) {
  closeSessionByKey(sessionKeyOf(connectionId, clientId));
}

function success(data) {
  return data === undefined ? { success: true } : { success: true, data };
}

function failure(error) {
  const payload = {
    success: false,
    error: error instanceof Error ? error.message : String(error),
  };
  // 透传业务/系统错误码，便于前端区分冲突、中断与 IO 失败
  if (error && typeof error === 'object' && error.code != null && error.code !== '') {
    payload.code = String(error.code);
  }
  if (error?.task) {
    payload.task = error.task;
  }
  return payload;
}

function normalizeSettings(settings) {
  const normalized = { ...defaultSettings, ...(settings || {}) };
  delete normalized.agentMaxExecutionSteps;
  return normalized;
}

/**
 * 凭据加解密：env 模式（WEB_AUTH_PASSWORD）从口令派生密钥且不落盘，
 * 否则使用 data/secret.key（0600）。威胁模型见 secret-store.cjs。
 */
const secretStore = createSecretStore({
  dataDir: DATA_DIR,
  passphrase: process.env.WEB_AUTH_PASSWORD,
});

function readStore() {
  try {
    const stored = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return secretStore.decryptStore({
      connections: [],
      settings: defaultSettings,
      commandHistory: [],
      quickCommands: [],
      quickCommandGroups: [],
      connectionGroups: [],
      aiProviders: [],
      agentTasks: [],
      hostTrustRecords: [],
      ...stored,
      settings: normalizeSettings(stored.settings),
    });
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      const backupPath = `${STORE_PATH}.bak`;
      try {
        const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
        console.warn(`[store] configuration is damaged; recovered from ${backupPath}`);
        return secretStore.decryptStore({
          connections: [], settings: defaultSettings, commandHistory: [],
          quickCommands: [], quickCommandGroups: [], connectionGroups: [], aiProviders: [],
          agentTasks: [], hostTrustRecords: [], ...backup,
          settings: normalizeSettings(backup.settings),
        });
      } catch (backupError) {
        throw new Error(
          `Unable to read configuration: ${error instanceof Error ? error.message : String(error)}; `
          + `backup unavailable: ${backupError instanceof Error ? backupError.message : String(backupError)}`,
        );
      }
    }
    return {
      connections: [],
      settings: defaultSettings,
      commandHistory: [],
      quickCommands: [],
      quickCommandGroups: [],
      connectionGroups: [],
      aiProviders: [],
      agentTasks: [],
      hostTrustRecords: [],
    };
  }
}

function writeStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // 落盘前加密 SSH 密码/私钥/passphrase 与 AI apiKey；历史明文字段在本次写入时被一并加密。
  const payload = secretStore.encryptStore(store);
  const tempPath = `${STORE_PATH}.${process.pid}.tmp`;
  const backupPath = `${STORE_PATH}.bak`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  // Replace by rename so a process/container interruption cannot leave a
  // half-written config file. Keep one last known-good copy for recovery.
  fs.writeFileSync(tempPath, serialized, { mode: 0o600 });
  try {
    if (fs.existsSync(STORE_PATH)) {
      fs.copyFileSync(STORE_PATH, backupPath);
    }
    fs.renameSync(tempPath, STORE_PATH);
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    throw error;
  }
}

function updateStore(update) {
  const store = readStore();
  update(store);
  writeStore(store);
  return store;
}

function maskSecret(secret) {
  if (!secret) {
    return undefined;
  }
  if (secret.length <= 8) {
    return '*'.repeat(secret.length);
  }

  return `${secret.slice(0, 4)}***${secret.slice(-4)}`;
}

function providerToSummary(provider) {
  const apiKey = provider.apiKey || '';

  return {
    ...provider,
    apiKey: undefined,
    hasApiKey: apiKey.trim().length > 0,
    maskedApiKey: apiKey.trim() ? maskSecret(apiKey.trim()) : undefined,
  };
}

function getProvider(providerId) {
  return readStore().aiProviders.find((provider) => (
    provider.id === providerId && provider.isActive
  ));
}

function defaultBaseUrl(provider) {
  const baseUrl = provider.baseUrl?.trim();
  if (baseUrl) {
    return baseUrl.replace(/\/+$/, '');
  }

  switch (provider.type) {
    case 'ollama':
      return 'http://host.docker.internal:11434/v1';
    case 'gemini':
      return 'https://generativelanguage.googleapis.com/v1beta/openai';
    case 'anthropic':
      return 'https://api.anthropic.com/v1';
    case 'openai':
    case 'openai-compatible':
    default:
      return 'https://api.openai.com/v1';
  }
}

function defaultModel(provider) {
  if (provider.model?.trim()) {
    return provider.model.trim();
  }

  switch (provider.type) {
    case 'ollama':
      return 'llama3.1';
    case 'gemini':
      return 'gemini-2.0-flash';
    case 'anthropic':
      return 'claude-3-5-sonnet-latest';
    case 'openai':
    case 'openai-compatible':
    default:
      return 'gpt-4o-mini';
  }
}

/**
 * 把消息里只带 id 的附件补全为 base64 内容（供多模态请求）。
 * 无法读取的附件直接丢弃并留下文本标记，避免静默失败。
 */
function resolveAgentAttachments(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message) => {
    if (!Array.isArray(message.attachments) || message.attachments.length === 0) return message;
    const resolved = [];
    for (const attachment of message.attachments) {
      if (typeof attachment.dataBase64 === 'string' && attachment.dataBase64) {
        resolved.push(attachment);
        continue;
      }
      if (typeof attachment.id === 'string') {
        const stored = agentAttachmentStore.read(attachment.id);
        if (stored) resolved.push({ ...attachment, type: attachment.type || stored.type, dataBase64: stored.dataBase64 });
      }
    }
    return { ...message, attachments: resolved };
  });
}

async function chatWithProvider(provider, messages, requestId, options = {}) {
  messages = resolveAgentAttachments(messages);
  if (!provider) {
    throw new Error('Provider not found or not active');
  }

  const apiKey = provider.apiKey?.trim() || '';
  if (provider.type !== 'ollama' && !apiKey) {
    throw new Error('缺少 API Key');
  }

  const controller = new AbortController();
  const effectiveRequestId = requestId || `${provider.id}-${Date.now()}`;
  activeAiRequests.set(effectiveRequestId, controller);
  const adapter = aiProviders.resolveAdapter(provider);

  try {
    const response = await fetch(adapter.endpoint(defaultBaseUrl(provider)), {
      method: 'POST',
      headers: adapter.headers(apiKey),
      signal: controller.signal,
      body: JSON.stringify(adapter.buildBody({
        model: defaultModel(provider),
        messages,
        stream: false,
        tools: options.tools,
        temperature: typeof options.temperature === 'number' ? options.temperature : 0.7,
      })),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`AI service error ${response.status}: ${body.slice(0, 500)}`);
    }

    const parsed = adapter.parseMessage(await response.json());
    if (!parsed.content && parsed.toolCalls.length === 0) {
      throw new Error('AI 响应格式无效');
    }

    const result = {
      content: parsed.content || '',
      toolCalls: parsed.toolCalls.length > 0 ? parsed.toolCalls : undefined,
      model: parsed.model || defaultModel(provider),
      finishReason: parsed.finishReason,
      requestId: effectiveRequestId,
      usage: parsed.usage,
    };
    writeAiDebug('response', effectiveRequestId, provider.id, result.content, {
      model: result.model,
      finishReason: result.finishReason,
      toolCalls: result.toolCalls,
    });
    return result;
  } finally {
    activeAiRequests.delete(effectiveRequestId);
  }
}

async function streamChatWithProvider(provider, messages, requestId, sendEvent, options = {}) {
  messages = resolveAgentAttachments(messages);
  if (!provider) throw new Error('Provider not found or not active');
  const apiKey = provider.apiKey?.trim() || '';
  if (provider.type !== 'ollama' && !apiKey) throw new Error('缺少 API Key');
  if (!requestId) throw new Error('Missing AI request ID');
  if (activeAiRequests.has(requestId)) throw new Error('AI request ID is already active');

  const controller = new AbortController();
  activeAiRequests.set(requestId, controller);
  const adapter = aiProviders.resolveAdapter(provider);
  const decoder = adapter.createStreamDecoder();
  try {
    const response = await fetch(adapter.endpoint(defaultBaseUrl(provider)), {
      method: 'POST',
      headers: adapter.headers(apiKey),
      signal: controller.signal,
      body: JSON.stringify(adapter.buildBody({
        model: defaultModel(provider),
        messages,
        stream: true,
        tools: options.tools,
        temperature: typeof options.temperature === 'number' ? options.temperature : 0.7,
      })),
    });
    if (!response.ok || !response.body) {
      const body = await response.text().catch(() => '');
      throw new Error(`AI service error ${response.status}: ${body.slice(0, 500)}`);
    }

    const reader = response.body.getReader();
    const textDecoder = new TextDecoder();
    let buffer = '';
    let providerDone = false;
    while (!providerDone) {
      const { value, done } = await reader.read();
      buffer += textDecoder.decode(value, { stream: !done });
      const records = buffer.split(/\r?\n\r?\n/);
      buffer = records.pop() || '';
      for (const record of records) {
        const payload = record.split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (!payload) continue;
        const { done: streamDone, events } = decoder.ingest(payload);
        for (const event of events) {
          sendEvent({ ...event, requestId });
        }
        if (streamDone) {
          providerDone = true;
          break;
        }
      }
      if (done) break;
    }
    if (!providerDone) throw new Error('AI stream disconnected before completion');
    const result = decoder.result();
    writeAiDebug('stream_response', requestId, provider.id, result.content, {
      model: result.model,
      finishReason: result.finishReason,
      usage: result.usage,
      toolCalls: result.toolCalls,
    });
    sendEvent({
      type: 'done',
      requestId,
      model: result.model,
      finishReason: result.finishReason,
      usage: result.usage,
      content: result.content,
      toolCalls: result.toolCalls.length > 0 ? result.toolCalls : undefined,
    });
  } catch (error) {
    if (controller.signal.aborted) sendEvent({ type: 'canceled', requestId });
    else sendEvent({ type: 'error', requestId, error: error instanceof Error ? error.message : String(error) });
  } finally {
    activeAiRequests.delete(requestId);
  }
}

function runSshCommand(connectionId, command, options = {}, clientId = '') {
  const session = getSession(connectionId, clientId);
  const stream = session.stream;
  const runId = options.runId || `${connectionId}-${Date.now()}`;
  const timeoutMs = Number(options.timeoutMs || 45000);
  const marker = makeSentinelMarker(runId);
  const execKey = sessionKeyOf(connectionId, clientId);

  return new Promise((resolve) => {
    let buffer = '';
    let settled = false;
    let timeout = null;
    // 中断原因（canceled / timeout）。一旦主动发过 Ctrl-C，就必须由它决定 reason：
    // 被中断的 shell 往往会紧接着打印 sentinel（退出码 130），若让 handleData
    // 抢先结算就会报成 "done"，与桌面端"取消即 canceled"的语义不一致。
    let interruptReason = null;
    // 本次执行专属的 UTF-8 解码器：SSH 分片可能把一个多字节字符截断在两个包里，
    // 直接 data.toString('utf8') 会解出乱码（见 #5）。close/finish 时 flush 残余字节。
    // 注意不要复用 session.outputDecoder：它已经被通用输出处理器喂过一遍，共享会重复喂数据。
    const decoder = new StringDecoder('utf8');
    // 本次执行的取消句柄。必须保存到局部变量：若后续 run 覆盖了 map 里的句柄，
    // 本次迟到的 finish 只能删自己那把，不能误删新执行登记的句柄（见 #3）。
    let thisHandle = null;

    const finish = (reason, exitCode = null) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      stream.off('data', handleData);
      stream.off('close', handleClose);
      // flush 解码器里残留的半个多字节字符，避免末尾字符丢失；
      // 必须在 sentinel 解析/剥离之前并入 buffer。
      const trailing = decoder.end();
      if (trailing) {
        buffer += trailing;
      }
      deleteIfCurrent(activeAgentExecs, execKey, thisHandle);
      const output = stripCompleteSentinelArtifacts(buffer);
      resolve(success({ output, exitCode, reason: interruptReason || reason }));
    };

    const handleData = (data) => {
      buffer += decoder.write(data);
      const parsed = parseSentinel(buffer, marker);
      if (parsed) {
        buffer = parsed.output;
        finish('done', parsed.exitCode);
      }
    };

    const handleClose = () => finish('closed');
    const interruptAndFinish = (reason) => {
      interruptReason = reason;
      stream.write('\x03');
      setTimeout(() => finish(reason), AGENT_INTERRUPT_SETTLE_MS);
    };

    thisHandle = () => interruptAndFinish('canceled');
    activeAgentExecs.get(execKey)?.();
    activeAgentExecs.set(execKey, thisHandle);

    stream.on('data', handleData);
    stream.on('close', handleClose);
    timeout = setTimeout(() => interruptAndFinish('timeout'), timeoutMs);

    // 命令行由前端 Agent 输出投影统一打印（`$ command`），这里不再重复下发 echo；
    // 远端对包装命令的回显仍由 sentinel stripper 过滤掉。
    session.agentEchoPending = true;
    stream.write(wrapCommandWithSentinel(command, runId));
  });
}

/**
 * 中止指定连接上、属于指定客户端的在途 agent 执行。
 * 返回是否命中（false 表示当前没有在跑的执行，属正常情况）。
 */
function cancelAgentExec(connectionId, clientId = '') {
  const key = sessionKeyOf(connectionId, clientId);
  const cancel = activeAgentExecs.get(key);
  if (!cancel) {
    return false;
  }
  cancel();
  activeAgentExecs.delete(key);
  return true;
}

/**
 * 中止某客户端全部在途 agent 执行，返回被中止的数量。
 * 对应桌面端 `agent_pause_task` → `cancel_all_execs()`：暂停时真正掐断远端命令，
 * 而不仅仅是前端停止等待。
 */
function cancelAgentExecsForClient(clientId = '') {
  let canceled = 0;
  clientKeysOf(Array.from(activeAgentExecs.keys()), clientId).forEach((key) => {
    activeAgentExecs.get(key)?.();
    activeAgentExecs.delete(key);
    canceled += 1;
  });
  return canceled;
}

/**
 * 定向推送：仅发送给指定客户端的 socket（SSH 事件按客户端隔离）。
 * 返回实际送达的 socket 数，供调用方判断"是否有人能收到"。
 */
function emitToClient(clientId, type, payload) {
  const data = JSON.stringify({ type, payload });
  let delivered = 0;
  sockets.forEach((socket) => {
    const matches = socket.clientId === clientId || socket.sshClientId === clientId;
    if (matches && socket.readyState === socket.OPEN) {
      socket.send(data);
      delivered += 1;
    }
  });
  return delivered;
}

/**
 * 撤销所有现存 WebSocket 授权并关闭连接（改密后调用）。
 * 旧 socket 在升级握手时只鉴权一次，改密不会自动使其失效；必须主动关闭，
 * 否则用泄露密码建立的旧连接仍可继续发送 ssh-write 等操作。
 * 同时标记 revoked 作为兜底：close 完成前若有在途消息，消息处理会直接忽略。
 * 前端会凭新 Cookie 自动重连，会话本身由宽限期清理逻辑保活。
 */
function revokeAllWebSocketSessions() {
  for (const socket of sockets) {
    socket.revoked = true;
    try {
      socket.close(1008, 'Session invalidated');
    } catch {
      // 已关闭或正在关闭的 socket 忽略
    }
  }
}

/**
 * 主机指纹信任：Web 端此前完全不校验主机密钥（ssh2 不传 hostVerifier 时自动接受），
 * 属于中间人风险。此处对齐桌面端 TOFU 语义：首次连接/密钥变更都要用户确认。
 */
const hostTrust = createHostTrust({
  loadRecords: () => readStore().hostTrustRecords || [],
  saveRecords: (records) => updateStore((store) => {
    store.hostTrustRecords = records;
  }),
  emitPrompt: (clientId, prompt) => emitToClient(clientId, 'ssh-host-trust-prompt', prompt),
  // 无前端的自动化场景（纯 HTTP 调用、脚本导入后直连）可显式开启：
  // 自动信任未记录过的主机，但密钥变更依旧拒绝。
  trustOnFirstUse: process.env.WEB_SSH_TRUST_ON_FIRST_USE === 'true',
  promptTimeoutMs: Math.max(5000, Number(process.env.WEB_SSH_HOST_TRUST_TIMEOUT_MS) || 90000),
});

const sftpTransfers = createSftpTransferService({
  getSftp,
  emitEvent: emitToClient,
  // 任务记录持久化：重启后远端 .part/.meta 仍可通过 discard/retry 清理，
  // 不再产生永久孤儿。tmp+rename 原子替换，损坏文件按空处理。
  storage: {
    load: () => {
      try {
        return JSON.parse(fs.readFileSync(SFTP_TRANSFERS_PATH, 'utf8'));
      } catch {
        return null;
      }
    },
    save: (payload) => {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tempPath = `${SFTP_TRANSFERS_PATH}.${process.pid}.tmp`;
      fs.writeFileSync(tempPath, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
      try {
        fs.renameSync(tempPath, SFTP_TRANSFERS_PATH);
      } catch (error) {
        try { fs.rmSync(tempPath, { force: true }); } catch {}
        throw error;
      }
    },
  },
});

function stateFor(connectionId, clientId, patch = {}) {
  const session = sessions.get(sessionKeyOf(connectionId, clientId));

  return {
    connectionId,
    isConnected: Boolean(session?.ready),
    isConnecting: Boolean(session && !session.ready),
    reconnectAttempts: 0,
    ...patch,
  };
}

/** 单会话输出环形缓冲上限：刷新重挂时回放 MOTD/提示符；1MB 避免 vim 大文件滚动频繁截断。 */
const MAX_SSH_OUTPUT_BUFFER = 1024 * 1024;

/** 进入/退出 alt screen 的常见序列族（1049/1047/47）。 */
const ALT_SWITCH_RE = /\x1b\[\?(?:1049|1047|47)([hl])/g;
const ALT_ENTER_SEQUENCE = '\x1b[?1049h';

function scanAltScreenState(text) {
  let last = null;
  ALT_SWITCH_RE.lastIndex = 0;
  let match;
  while ((match = ALT_SWITCH_RE.exec(text)) !== null) {
    last = match[1];
  }
  return last === 'h';
}

function detectAltSwitch(text) {
  let last = null;
  ALT_SWITCH_RE.lastIndex = 0;
  let match;
  while ((match = ALT_SWITCH_RE.exec(text)) !== null) {
    last = match[1];
  }
  return last;
}

/** CSI 终止字节范围（0x40-0x7E，参数中间字节为 0x20-0x3F）。 */
function isCsiFinalByte(code) {
  return code >= 0x40 && code <= 0x7E;
}

/** OSC/DCS/APC/PM/SOS 序列族的第二字节（均以 ST 或 BEL 终止）。 */
const STRING_SEQUENCE_TAILS = new Set([']', 'P', 'X', '^', '_']);

/** 2 字节 ESC 序列族的第二字节（后跟单个终结字节）。 */
const TWO_BYTE_PREFIX = new Set(['(', ')', '*', '+', '-', '.', '/', '#', '%']);

/** 单字节 ESC 序列：ESC + 1 字节即完成（C1 控制/单字节命令）。 */
const SINGLE_BYTE_TAILS = new Set([
  '7', '8', '9', '=', '>', 'D', 'E', 'F', 'G', 'H', 'K', 'M', 'N',
  'O', 'Z', 'c',
]);

/** 扫描 content 中从 escIndex 开始的转义序列，返回结束后的下标；畸形返回 -1。 */
function escapeSequenceEndAt(content, escIndex) {
  const next = content[escIndex + 1];
  if (next === undefined) {
    return -1;
  }
  if (next === '[') {
    let j = escIndex + 2;
    while (j < content.length) {
      const code = content.charCodeAt(j);
      j += 1;
      if (isCsiFinalByte(code)) {
        return j;
      }
    }
    return -1;
  }
  if (STRING_SEQUENCE_TAILS.has(next)) {
    let j = escIndex + 2;
    while (j < content.length) {
      const ch = content[j];
      if (ch === '\x07') {
        return j + 1;
      }
      if (ch === '\x1b' && content[j + 1] === '\\') {
        return j + 2;
      }
      j += 1;
    }
    return -1;
  }
  if (TWO_BYTE_PREFIX.has(next)) {
    return escIndex + 3 <= content.length ? escIndex + 3 : -1;
  }
  if (SINGLE_BYTE_TAILS.has(next)) {
    return escIndex + 2 <= content.length ? escIndex + 2 : -1;
  }
  return escIndex + 2 <= content.length ? escIndex + 2 : -1;
}

/**
 * 截断窗口起点对齐到转义序列边界：
 * nano/vim 在 alt screen 内的重绘流无 LF/CRLF 行边界（全用 CUP/VPA
 * 绝对定位），行边界对齐失效，窗口起点极易落在 `\x1b[8;1H` 这类 CSI
 * 序列内部——ESC 被丢在窗口外，序列残余（如 `8;1H`）被 xterm 当作
 * 普通文本绘制在行尾 → 行号与内容重叠粘连、画面错乱。
 */
function alignToEscapeBoundary(content, cut) {
  if (cut <= 0 || cut >= content.length) {
    return cut;
  }
  const esc = content.lastIndexOf('\x1b', cut - 1);
  if (esc === -1) {
    return cut;
  }
  const seqEnd = escapeSequenceEndAt(content, esc);
  if (seqEnd === -1 || seqEnd > content.length) {
    return cut;
  }
  return cut >= seqEnd ? cut : seqEnd;
}

/**
 * 将 shell 输出写入会话缓冲（丢弃时仍可 HTTP 拉取）。
 * 超限时按行边界截断 + 转义序列边界对齐：重放/合并时 chunk 从完整行
 * 开始，且绝不切断转义序列（nano/vim alt 流内无行边界，行边界对齐失效，
 * 必须再按序列边界对齐，否则 `\x1b[8;1H` 残片会被当文本绘制）。
 * 同时保持 alt screen 状态：vim/nano 的 1049h 只在进入时发送一次
 * 且位于流头部，截断会滑掉它；若截断前处于 alt screen，在截断窗口
 * 头部补写进入序列，刷新重挂回放后终端状态机才不致错位。
 */
function appendSessionOutput(session, text) {
  if (!session || !text) {
    return;
  }
  const next = `${session.outputBuffer || ''}${text}`;
  // 增量维护 alt screen 状态（供 sentinel 清洗跳过全屏重绘流，见 stripVisibleAgentArtifacts）。
  const altSwitch = detectAltSwitch(text);
  if (altSwitch === 'h') {
    session.altScreen = true;
  } else if (altSwitch === 'l') {
    session.altScreen = false;
  }
  if (next.length <= MAX_SSH_OUTPUT_BUFFER) {
    session.outputBuffer = next;
    return;
  }
  // 1) 尾部窗口，切点对齐到转义序列边界（alt 流内无行边界，防止切碎序列）。
  const cut = alignToEscapeBoundary(next, next.length - MAX_SSH_OUTPUT_BUFFER);
  let truncated = next.slice(cut);
  // 2) 行边界对齐：普通 shell 流（含 LF/CRLF）从完整行开始，避免行首残片。
  const lineStart = truncated.search(/[\r\n]/);
  if (lineStart > 0) {
    truncated = truncated.slice(lineStart);
  }
  // 3) 截断前在 alt screen 而窗口内无任何切换序列 → 补 1049h 头，
  //    保证任何以该窗口开头的回放都从 alt 状态开始。
  if (scanAltScreenState(next) && detectAltSwitch(truncated) === null) {
    truncated = ALT_ENTER_SEQUENCE + truncated;
  }
  session.outputBuffer = truncated;
}

/**
 * 应用终端窗口尺寸：session 未就绪（连接握手期）时缓存到 pendingResize，
 * shell 建立后立即套用（见 connectSsh 中 session.ready = true 分支）。
 * 防止 PTY 卡在 connect 请求的初始 200x50，导致 top/vim 按错误行列绘制。
 */
function applySessionResize(session, cols, rows) {
  if (!session) {
    return;
  }
  const c = Math.max(2, Math.min(1000, Number(cols) || 0));
  const r = Math.max(2, Math.min(1000, Number(rows) || 0));
  if (!c || !r) {
    return;
  }
  if (session.ready && session.stream) {
    session.stream.setWindow(r, c);
  } else {
    session.pendingResize = { cols: c, rows: r };
  }
}

/**
 * 释放一个已登记的会话资源（不发送任何事件），返回被移除的 session 或 null。
 * 用于重连时静默替换旧会话：旧连接稍后触发的 close/error 不应再影响新会话。
 */
function disposeSessionByKey(key) {
  const session = sessions.get(key);
  if (!session) {
    return null;
  }
  sessions.delete(key);
  try {
    session.sftp?.end?.();
  } catch {
    // 忽略已断开连接的清理错误
  }
  try {
    session.stream?.end();
  } catch {
    // 忽略已断开连接的清理错误
  }
  try {
    session.client.end();
  } catch {
    // 忽略已断开连接的清理错误
  }
  try {
    // 关掉代理连接与跳板机客户端，避免隧道泄漏
    session.transportDispose?.();
  } catch {
    // 忽略
  }
  try {
    portForwards.stopAllForConnection(session.connectionId, session.clientId);
  } catch {
    // 忽略
  }
  return session;
}

/** 按复合 key 关闭会话，仅通知该会话归属的客户端。 */
function closeSessionByKey(key) {
  const session = disposeSessionByKey(key);
  if (session?.clientId) {
    emitToClient(session.clientId, 'ssh-close', session.connectionId);
  }
}

function closeSession(connectionId, clientId) {
  closeSessionByKey(sessionKeyOf(connectionId, clientId));
}

/** 延迟清理：WS 断开后按 clientId 宽限清理其全部会话；同 clientId 重连（瞬断）可取消。 */
function scheduleSessionCleanup(clientId, graceMs) {
  sessionCleanup.schedule(clientId, graceMs);
}

function cancelSessionCleanup(clientId) {
  sessionCleanup.cancel(clientId);
}

/** 恢复该 client 下被背压暂停的 shell 输出流。 */
function resumeStreamsForClient(clientId) {
  if (!clientId) {
    return;
  }
  for (const session of sessions.values()) {
    if (session.clientId === clientId && session.paused && session.stream) {
      session.stream.resume();
      session.paused = false;
    }
  }
}

/**
 * 低水位恢复：该 client 的 WS 发送缓冲全部回落到 WS_LOW_WATER（或已无在线 socket）时，
 * 恢复被背压暂停的输出流。ws 的 WebSocket 不会触发 'drain' 事件，因此只能靠
 * send 完成回调 + bufferedAmount 检查来可靠恢复，否则一次暂停后终端会永久停止刷新。
 * 无在线 socket 时恢复输出，让数据继续进入 outputBuffer 供重连回放。
 */
function maybeResumeBackpressured(clientId) {
  if (!clientId) {
    return;
  }
  for (const socket of sockets) {
    const matches = socket.clientId === clientId || socket.sshClientId === clientId;
    if (!matches || socket.readyState !== socket.OPEN) {
      continue;
    }
    if (socket.bufferedAmount > WS_LOW_WATER) {
      return; // 仍有积压，保持暂停
    }
  }
  resumeStreamsForClient(clientId);
}

/** 仅当会话表中存的仍是这个 session 实例时才删除，避免旧连接的迟到事件删掉重连后的新会话。 */
function deleteSessionIfCurrent(key, session) {
  if (sessions.get(key) === session) {
    sessions.delete(key);
    return true;
  }
  return false;
}

/**
 * 处理「当前 session 自己的流/连接关闭」：只有它仍是会话表中的活跃实例时才清理并通知客户端。
 * 被新连接替换或已清理的旧会话会自行忽略，防止误删新会话或重复发送 ssh-close。
 */
function emitSessionClose(session) {
  if (!session) {
    return;
  }
  const key = sessionKeyOf(session.connectionId, session.clientId);
  if (deleteSessionIfCurrent(key, session)) {
    try {
      session.transportDispose?.();
    } catch {
      // 忽略
    }
    emitToClient(session.clientId, 'ssh-close', session.connectionId);
  }
}

// 键盘交互认证（2FA / OTP / PAM）挂起队列：按 requestId 等待前端回传用户输入。
const pendingKeyboardPrompts = new Map();
const KB_INTERACTIVE_TIMEOUT_MS = 120000;

function createKeyboardInteractiveHandler(clientId, connectionId, onPrompted) {
  return ({ host, port, name, instructions, prompts, finish }) => {
    const promptList = Array.isArray(prompts)
      ? prompts.map((item) => ({
          prompt: String(item?.prompt || ''),
          echo: Boolean(item?.echo),
        }))
      : [];
    if (promptList.length === 0) {
      finish([]);
      return;
    }
    const requestId = `kb-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
    if (typeof onPrompted === 'function') {
      try { onPrompted(); } catch { /* ignore */ }
    }
    const timer = setTimeout(() => {
      if (!pendingKeyboardPrompts.has(requestId)) return;
      pendingKeyboardPrompts.delete(requestId);
      try { finish([]); } catch { /* ignore */ }
    }, KB_INTERACTIVE_TIMEOUT_MS);
    pendingKeyboardPrompts.set(requestId, {
      clientId,
      connectionId,
      finish: (answers) => {
        clearTimeout(timer);
        pendingKeyboardPrompts.delete(requestId);
        finish(answers);
      },
    });
    emitToClient(clientId, 'ssh-kb-interactive-prompt', {
      requestId,
      connectionId,
      host,
      port: port || 22,
      name: String(name || ''),
      instructions: String(instructions || ''),
      prompts: promptList,
    });
  };
}

/** 根据连接配置创建终端流解码器（默认 utf-8；支持 gbk / gb18030 / latin1 等）。 */
function createOutputDecoder(encoding) {
  const normalized = String(encoding || 'utf-8').trim().toLowerCase();
  if (!normalized || normalized === 'utf-8' || normalized === 'utf8') {
    return new StringDecoder('utf8');
  }
  try {
    const decoder = new TextDecoder(normalized, { fatal: false });
    return {
      write(chunk) {
        return decoder.decode(chunk, { stream: true });
      },
      end() {
        return decoder.decode();
      },
    };
  } catch {
    return new StringDecoder('utf8');
  }
}

// 优先 1-RTT KEX 与现代 AEAD 加密算法（仍完整保留兼容算法），降低跨网握手与加解密延迟
const FAST_SSH_ALGORITHMS = {
  kex: [
    'curve25519-sha256@libssh.org',
    'curve25519-sha256',
    'ecdh-sha2-nistp256',
    'ecdh-sha2-nistp384',
    'ecdh-sha2-nistp521',
    'diffie-hellman-group14-sha256',
    'diffie-hellman-group-exchange-sha256',
    'diffie-hellman-group15-sha512',
    'diffie-hellman-group16-sha512',
    'diffie-hellman-group17-sha512',
    'diffie-hellman-group18-sha512',
  ],
  cipher: [
    'aes128-gcm@openssh.com',
    'aes256-gcm@openssh.com',
    'chacha20-poly1305@openssh.com',
    'aes128-ctr',
    'aes192-ctr',
    'aes256-ctr',
  ],
};

async function connectSsh(rawConnection, cols, rows, settings = defaultSettings, clientId = '') {
  const connection = sshKeys.resolveConnectionCredentials(rawConnection, readStore());
  const kbHandler = createKeyboardInteractiveHandler(clientId, connection.id);
  // 先建立底层传输（HTTP/SOCKS5 代理 + 多级跳板机），拿到通往目标主机的 TCP 流。
  // 直连时 sock 为 null，行为与之前完全一致。
  const { sock, dispose: disposeTransport } = await openTransport({
    connection,
    clientId,
    createVerifier: (options) => hostTrust.createVerifier(options),
    onKeyboardInteractive: kbHandler,
  });
  return new Promise((resolve, reject) => {
    // 只静默替换自己 clientId 的旧会话，绝不顶掉其他客户端的会话。
    // 用 disposeSessionByKey（不发 ssh-close）：重连时旧会话被替换不应通知前端"已断开"，
    // 否则会触发多余的重连循环。
    disposeSessionByKey(sessionKeyOf(connection.id, clientId));

    const client = new Client();
    const session = {
      client,
      stream: null,
      sftp: null,
      sftpPromise: null,
      ready: false,
      clientId,
      connectionId: connection.id,
      transportDispose: disposeTransport,
      outputBuffer: '',
      // 跨 chunk 拼多字节字符，支持 utf-8 及 gbk/gb18030 等遗留编码
      outputDecoder: createOutputDecoder(connection.encoding),
    };
    sessions.set(sessionKeyOf(connection.id, clientId), session);
    emitToClient(clientId, 'ssh-data', {
      connectionId: connection.id,
      data: '',
      type: 'state',
      state: stateFor(connection.id, clientId),
    });

    let settled = false;
    // TCP 黑洞（SYN 无应答）时 ssh2 既不 ready 也不 error/close，HTTP 请求会挂起数分钟，
    // 前端永远停在"重新连接中"。硬超时兜底，保证及时失败并进入下一轮重试。
    const hardTimeoutMs = Math.max(10000, Number(process.env.SSH_CONNECT_TIMEOUT_MS ?? 30000));
    let hardTimeout = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        client.end();
      } catch {
        // ignore
      }
      // 只在仍是当前会话时清理，避免超时兜底误删同 key 的新会话。
      deleteSessionIfCurrent(sessionKeyOf(connection.id, clientId), session);
      try {
        disposeTransport();
      } catch {
        // 忽略
      }
      reject(new Error('SSH connect timed out'));
    }, hardTimeoutMs);
    const extendTimeoutFor2fa = () => {
      if (settled) return;
      clearTimeout(hardTimeout);
      hardTimeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { client.end(); } catch { /* ignore */ }
        deleteSessionIfCurrent(sessionKeyOf(connection.id, clientId), session);
        try { disposeTransport(); } catch { /* ignore */ }
        reject(new Error('SSH interactive authentication timed out'));
      }, KB_INTERACTIVE_TIMEOUT_MS + 15000);
    };
    const mainKbHandler = createKeyboardInteractiveHandler(clientId, connection.id, extendTimeoutFor2fa);
    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(hardTimeout);
      resolve(result);
    };

    /** 解码并广播一帧 shell 输出（含 agent / pwd 探测伪影剥离）。 */
    const publishShellOutput = (raw) => {
      const decoded = typeof raw === 'string'
        ? raw
        : session.outputDecoder.write(raw);
      const text = stripPwdProbeArtifacts(
        stripVisibleAgentArtifacts(session, decoded),
      );
      if (!text) {
        return;
      }
      // 先缓冲再推送：WS 未就绪时刷新后仍可回放
      appendSessionOutput(session, text);
      // 单次构造双事件帧：避免同一内容重复 JSON.stringify + 重复遍历 sockets
      const payload = { connectionId: connection.id, data: text };
      const frameAgent = JSON.stringify({ type: 'agent-terminal-output', payload });
      const frameData = JSON.stringify({ type: 'ssh-data', payload });
      const targets = [...sockets].filter((socket) =>
        (socket.clientId === clientId || socket.sshClientId === clientId)
        && socket.readyState === socket.OPEN,
      );
      for (const socket of targets) {
        socket.send(frameAgent);
        // 用发送完成回调做低水位恢复：ws 的 WebSocket 不会触发 'drain'，
        // 只靠它会导致暂停后终端永久不再刷新。
        socket.send(frameData, () => maybeResumeBackpressured(clientId));
      }
      // 背压：目标 WS 缓冲超水位 → 暂停 shell 输出；缓冲回落到低水位后由
      // send 完成回调（maybeResumeBackpressured）恢复。无目标 socket（WS 全断）时
      // 不 pause：输出继续进 outputBuffer，重连后回放。
      if (targets.length === 0) {
        return;
      }
      if (targets.some((socket) => socket.bufferedAmount > WS_HIGH_WATER)) {
        if (!session.paused) {
          session.stream?.pause();
          session.paused = true;
        }
      } else if (session.paused && targets.every((socket) => socket.bufferedAmount <= WS_LOW_WATER)) {
        session.stream?.resume();
        session.paused = false;
      }
    };

    const shellEnv = connection.env && typeof connection.env === 'object' ? connection.env : undefined;
    client
      .on('keyboard-interactive', (name, instructions, _lang, prompts, cb) => {
        mainKbHandler({
          host: connection.host,
          port: connection.port || 22,
          name,
          instructions,
          prompts,
          finish: cb,
        });
      })
      .on('ready', () => {
        const shellOpts = {
          term: 'xterm-256color',
          cols: cols || 120,
          rows: rows || 32,
          ...(shellEnv ? { env: shellEnv } : {}),
        };
        const shellExtra = connection.agentForward ? { agentForward: true } : undefined;
        const onShell = (error, stream) => {
            if (error) {
              if (!settled) {
                clearTimeout(hardTimeout);
                reject(error);
              }
              return;
            }

            session.stream = stream;
            session.ready = true;
            session.connectedAt = Date.now();
            // 握手期缓存的 resize（连接未 ready 时前端已发出真实尺寸）：
            // shell 建立后立即应用，避免 PTY 卡在 connect 请求的初始 200x50，
            // top/vim 按错误行列绘制（折行、头部挤出可视区）。
            if (session.pendingResize) {
              const { cols: prCols, rows: prRows } = session.pendingResize;
              session.pendingResize = null;
              try {
                stream.setWindow(prRows, prCols);
              } catch {
                // ignore
              }
            }
            let firstChunkSeen = false;
            let initialFinishTimer = null;
            let startupTimer = null;

            const completeConnect = () => {
              if (initialFinishTimer) {
                clearTimeout(initialFinishTimer);
                initialFinishTimer = null;
              }
              finish(success({
                sessionId: connection.id,
                initialOutput: session.outputBuffer || '',
              }));
            };

            // 登录后自动执行初始化命令（如 cd /srv/app && tmux attach）
            const startupCmd = typeof connection.startupCommand === 'string'
              ? connection.startupCommand.trim()
              : '';
            const triggerStartupCmd = () => {
              if (!startupCmd || !startupTimer) {
                return;
              }
              clearTimeout(startupTimer);
              startupTimer = null;
              if (session.ready && session.stream) {
                try {
                  session.stream.write(`${startupCmd}\n`);
                } catch {
                  // ignore
                }
              }
            };

            stream
              .on('data', (data) => {
                publishShellOutput(data);
                if (!firstChunkSeen) {
                  firstChunkSeen = true;
                  // 收到首帧输出后用极短合并窗口（20ms）立刻返回，不再死等 120ms
                  if (!settled && initialFinishTimer) {
                    clearTimeout(initialFinishTimer);
                    initialFinishTimer = setTimeout(completeConnect, 20);
                  }
                  if (startupCmd && startupTimer) {
                    clearTimeout(startupTimer);
                    startupTimer = setTimeout(triggerStartupCmd, 60);
                  }
                }
              })
              .on('close', () => {
                if (initialFinishTimer) {
                  clearTimeout(initialFinishTimer);
                  initialFinishTimer = null;
                }
                if (startupTimer) {
                  clearTimeout(startupTimer);
                  startupTimer = null;
                }
                // 冲刷解码器尾部残留字节
                const tail = session.outputDecoder.end();
                if (tail) {
                  publishShellOutput(tail);
                }
                emitSessionClose(session);
              })
              .stderr.on('data', (data) => {
                emitToClient(clientId, 'ssh-error', {
                  connectionId: connection.id,
                  error: data.toString('utf8'),
                });
              });

            emitToClient(clientId, 'ssh-data', {
              connectionId: connection.id,
              data: '',
              type: 'state',
              state: stateFor(connection.id, clientId),
            });
            if (startupCmd) {
              startupTimer = setTimeout(triggerStartupCmd, 350);
            }
            // 最多等 120ms 兜底（静默 shell），有首帧输出时在上面提前 20ms 返回
            initialFinishTimer = setTimeout(completeConnect, 120);
          };
        if (shellExtra) {
          client.shell(shellOpts, shellExtra, onShell);
        } else {
          client.shell(shellOpts, onShell);
        }
      })
      .on('error', (error) => {
        // 只有仍是当前会话实例时才清理并通知；旧会话的迟到 error 不影响重连后的新会话。
        if (deleteSessionIfCurrent(sessionKeyOf(connection.id, clientId), session)) {
          emitToClient(clientId, 'ssh-error', { connectionId: connection.id, error: error.message });
        }
        try {
          disposeTransport();
        } catch {
          // 忽略
        }
        if (!settled) {
          clearTimeout(hardTimeout);
          reject(error);
        }
      })
      .on('close', () => {
        emitSessionClose(session);
      })
      .connect({
        host: connection.host,
        port: connection.port || 22,
        username: connection.username,
        password: connection.password || undefined,
        privateKey: connection.privateKey || undefined,
        passphrase: connection.passphrase || undefined,
        tryKeyboard: true,
        agent: connection.agentForward ? (process.env.SSH_AUTH_SOCK || undefined) : undefined,
        agentForward: Boolean(connection.agentForward),
        keepaliveInterval: Math.max(0, Number(settings.keepaliveInterval || 0)) * 1000,
        keepaliveCountMax: settings.keepaliveCountMax || 3,
        readyTimeout: 20000,
        algorithms: FAST_SSH_ALGORITHMS,
        // 代理 / 跳板机隧道；直连时为 undefined，ssh2 自行建 TCP。
        sock: sock || undefined,
        // 主机密钥校验（TOFU）：不传则 ssh2 默认自动接受任意主机密钥。
        hostVerifier: hostTrust.createVerifier({
          host: connection.host,
          port: connection.port,
          clientId,
        }),
      });
  });
}

function getSession(connectionId, clientId) {
  const session = sessions.get(sessionKeyOf(connectionId, clientId));
  if (!session?.ready) {
    throw new Error('SSH session is not connected');
  }
  return session;
}

// 端口转发管理器：按「客户端 + 连接」维护本地监听器，底层走 SSH forwardOut。
const portForwards = createPortForwardManager({
  getClientForSession: (connectionId, clientId) => {
    try {
      return getSession(connectionId, clientId);
    } catch {
      return null;
    }
  },
});

/** 拼接远端展示路径，保持 ~ 前缀语义。/home 是真实目录，不按家目录处理。 */
function joinRemoteDisplayPath(parent, name) {
  const base = String(parent || '').replace(/\/+$/, '') || '/';
  if (base === '~' || base === '.' || base === './') {
    return `~/${name}`;
  }
  if (base === '/') {
    return `/${name}`;
  }
  return posixPath.join(base, name);
}

function getSftp(connectionId, clientId) {
  const session = getSession(connectionId, clientId);
  if (session.sftp) {
    return Promise.resolve(session.sftp);
  }
  if (session.sftpPromise) {
    return session.sftpPromise;
  }

  session.sftpPromise = new Promise((resolve, reject) => {
    session.client.sftp((error, sftp) => {
      session.sftpPromise = null;
      if (error) {
        reject(error);
        return;
      }
      const invalidate = () => {
        if (session.sftp === sftp) {
          session.sftp = null;
        }
      };
      sftp.on?.('close', invalidate);
      sftp.on?.('end', invalidate);
      sftp.on?.('error', invalidate);
      session.sftp = sftp;
      resolve(sftp);
    });
  });
  return session.sftpPromise;
}

function route(handler) {
  return async (request, response) => {
    try {
      response.json(await handler(request, response));
    } catch (error) {
      const payload = failure(error);
      const code = String(payload.code || '').toLowerCase();
      const status = Number.isInteger(error?.statusCode) ? error.statusCode
        : code === 'not-found' ? 404
        : code === 'conflict' || code === 'already-exists' ? 409
          : code === 'unauthorized' ? 401
            : code === 'forbidden' ? 403
              : code === 'io-error' || code === 'ssh-error' ? 500 : 400;
      response.status(status).json(payload);
    }
  };
}

const app = express();
// 反向代理信任边界（#6）：默认不信任任何代理转发的 X-Forwarded-For，
// 登录/MCP 限流因此使用真实 socket 地址，伪造该请求头无法绕过限流。
// 仅在 WEB_TRUSTED_PROXIES 显式列出可信代理（逗号分隔 IP/CIDR）时才采用其转发地址。
const trustedProxies = String(process.env.WEB_TRUSTED_PROXIES || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);
if (trustedProxies.length > 0) {
  app.set('trust proxy', trustedProxies);
}
// Agent 附件走 base64 JSON（≈4/3 膨胀），10 MiB 上限需要 ~14 MiB 请求体；
// 单独为该路由放宽解析上限（body-parser 看到前面已解析会自动跳过），其余接口仍 2mb。
app.use('/api/agent/attachments', express.json({ limit: '16mb' }));
app.use(express.json({ limit: '2mb' }));

// 初始化密码鉴权：所有 /api 与页面请求都需通过校验。
// 改密成功后回调撤销所有既有 WebSocket，防止旧连接继续操作 SSH。
const auth = createAuth(DATA_DIR, { onPasswordChanged: revokeAllWebSocketSessions });

// 健康检查无需鉴权，供容器探针使用。
app.get('/api/health', (_request, response) => response.json(success({ ok: true })));

// MCP Streamable HTTP：客户端只连 URL，连接与策略都读本进程的 data 目录
// （也就是 Web 设置页写的那份），不再依赖客户端传 AI_SSH_DATA_DIR。
// 鉴权走 Bearer（Web 登录密码），与 Cookie 会话无关，因此必须挂在 auth.middleware 之前。
let mcpHttpHandlerPromise = null;
function getMcpHttpHandler() {
  if (!mcpHttpHandlerPromise) {
    mcpHttpHandlerPromise = import('./mcp/http.mjs')
      .then(({ createMcpHttpHandler }) => createMcpHttpHandler({
        dataDir: DATA_DIR,
        env: process.env,
        authorize: (request) => auth.verifyMcpToken(request),
      }))
      .catch((error) => {
        // 初始化失败不缓存，下一次请求还能重试。
        mcpHttpHandlerPromise = null;
        throw error;
      });
  }
  return mcpHttpHandlerPromise;
}

app.all('/mcp', (request, response) => {
  getMcpHttpHandler()
    .then((handler) => handler.handle(request, response))
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[mcp-http] 处理器初始化失败：${message}`);
      if (response.headersSent || response.writableEnded) {
        response.end();
        return;
      }
      response.status(500).json({
        success: false,
        error: `MCP HTTP 初始化失败：${message}`,
        code: 'MCP_HTTP_INIT_FAILED',
      });
    });
});

const auditLogger = createAuditLogger(DATA_DIR);

// 登录/登出/状态端点，登录页与前端调用它们建立或清除会话。
app.post('/api/login', (request, response) => {
  const origJson = response.json.bind(response);
  response.json = (body) => {
    auditLogger.record({
      category: 'auth',
      action: 'login',
      actor: String(request.body?.username || 'admin'),
      outcome: body?.success ? 'ok' : 'denied',
      detail: body?.code || body?.error,
    });
    return origJson(body);
  };
  return auth.handleLogin(request, response);
});
app.post('/api/logout', auth.handleLogout);
app.get('/api/auth-status', (request, response) => (
  response.json(success({
    authenticated: auth.isAuthed(request),
    usingDefaultPassword: auth.isUsingDefaultPassword(),
    passwordManaged: auth.isEnvManaged,
    totpEnabled: auth.isTotpEnabled(),
    user: auth.getSessionUser(request),
  }))
));

// 登录页需按当前语言渲染：把 settings.language 挂到请求上供中间件读取。
app.use((request, _response, next) => {
  try {
    request.__loginLang = readStore().settings.language;
  } catch {
    request.__loginLang = undefined;
  }
  next();
});

// 鉴权网关：放行上述端点，其余一律拦截。
app.use(auth.middleware);

// 全局操作审计拦截器：自动记录关键写/删/连接/Docker/批量操作，无需逐条手写漏记。
app.use((request, response, next) => {
  if (request.method === 'GET' || !request.path.startsWith('/api/')) {
    next();
    return;
  }
  const tracked = [
    { prefix: '/api/ssh/connect', category: 'ssh', action: 'connect' },
    { prefix: '/api/ssh/', match: /\/disconnect$/, category: 'ssh', action: 'disconnect' },
    { prefix: '/api/ssh/', match: /\/forwards\//, category: 'port-forward', action: 'port-forward' },
    { prefix: '/api/ssh/', match: /\/docker\//, category: 'docker', action: 'docker-op' },
    { prefix: '/api/ssh/', match: /\/services\//, category: 'ssh', action: 'systemd-op' },
    { prefix: '/api/ssh/', match: /\/monitor\/kill-process/, category: 'ssh', action: 'kill-process' },
    { prefix: '/api/ssh/', match: /\/deploy-key/, category: 'ssh', action: 'deploy-key' },
    { prefix: '/api/sftp/', match: /\/(item|items|rename|permissions|chown|archive|extract|copy|move|symlink|text)/, category: 'sftp', action: 'sftp-write' },
    { prefix: '/api/batch/', category: 'batch', action: 'batch-op' },
    { prefix: '/api/ssh-keys', category: 'settings', action: 'ssh-key' },
    { prefix: '/api/users', category: 'auth', action: 'user-manage' },
    { prefix: '/api/auth/totp', category: 'auth', action: 'totp-config' },
    { prefix: '/api/change-password', category: 'auth', action: 'change-password' },
    { prefix: '/api/mcp/config', category: 'mcp', action: 'mcp-policy-save' },
  ];
  const matched = tracked.find((rule) => (
    request.path.startsWith(rule.prefix) && (!rule.match || rule.match.test(request.path))
  ));
  if (matched) {
    response.on('finish', () => {
      auditLogger.record({
        category: matched.category,
        action: `${request.method} ${matched.action}`,
        actor: request.authUser?.username || 'admin',
        target: request.path,
        outcome: response.statusCode < 400 ? 'ok' : (response.statusCode === 403 ? 'denied' : 'error'),
        detail: request.body?.remotePath || request.body?.command || request.body?.username || undefined,
      });
    });
  }
  next();
});

// 修改密码：已通过鉴权后调用，校验旧密码并保持当前会话登录。
app.post('/api/change-password', auth.changePassword);

// Web 登录 2FA（TOTP）管理端点
app.post('/api/auth/totp/setup', route((request) => {
  if (request.authUser?.role !== 'admin') throw new Error('Admin role required');
  return success(auth.setupTotp());
}));

app.post('/api/auth/totp/enable', route((request) => {
  if (request.authUser?.role !== 'admin') throw new Error('Admin role required');
  return success(auth.enableTotp(request.body?.code));
}));

app.post('/api/auth/totp/disable', route((request) => {
  if (request.authUser?.role !== 'admin') throw new Error('Admin role required');
  return success(auth.disableTotp(request.body?.code));
}));

// 多用户与 RBAC 管理端点（仅 admin 可操作）
app.get('/api/users', route((request) => {
  if (request.authUser?.role !== 'admin') throw new Error('Admin role required');
  return success({ users: auth.listUsers() });
}));

app.post('/api/users', route((request) => {
  if (request.authUser?.role !== 'admin') throw new Error('Admin role required');
  return success({ user: auth.saveUser(request.body?.user || request.body) });
}));

app.delete('/api/users/:id', route((request) => {
  if (request.authUser?.role !== 'admin') throw new Error('Admin role required');
  auth.deleteUser(request.params.id);
  return success();
}));

// 全局操作审计日志只读查询
app.get('/api/audit-logs', route((request) => {
  const entries = auditLogger.query({
    category: String(request.query.category || ''),
    search: String(request.query.search || ''),
    limit: Number(request.query.limit || 200),
  });
  return success({ entries });
}));

// MCP 审计日志在线只读查询（读取 data/mcp-audit.log 最近记录）
app.get('/api/mcp/audit', route((request) => {
  const limit = Math.max(1, Math.min(500, Number(request.query.limit) || 100));
  const auditFile = process.env.MCP_AUDIT_LOG || path.join(DATA_DIR, 'mcp-audit.log');
  if (!fs.existsSync(auditFile)) {
    return success({ entries: [] });
  }
  const lines = fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean);
  const entries = [];
  for (let i = lines.length - 1; i >= 0 && entries.length < limit; i -= 1) {
    try {
      entries.push(JSON.parse(lines[i]));
    } catch { /* ignore */ }
  }
  return success({ entries });
}));

app.get('/api/export', route((request) => {
  const store = readStore();
  const includeSecrets = request.query.includeSecrets !== 'false';
  const connections = includeSecrets
    ? store.connections
    : store.connections.map((item) => ({
      ...item,
      password: undefined,
      privateKey: undefined,
      passphrase: undefined,
    }));
  const aiProviders = includeSecrets
    ? store.aiProviders
    : store.aiProviders.map((item) => ({
      ...item,
      apiKey: undefined,
    }));

  return success({
    data: {
      version: 'ai-ssh-client-1',
      exportedAt: Date.now(),
      includeSecrets,
      connections,
      aiProviders,
      settings: store.settings,
      commandHistory: store.commandHistory,
      quickCommands: store.quickCommands,
      quickCommandGroups: store.quickCommandGroups,
      connectionGroups: store.connectionGroups || [],
      hostTrustRecords: store.hostTrustRecords || [],
    },
  });
}));

app.post('/api/import', route((request) => {
  const imported = normalizeImportData(request.body);
  const merge = request.query.merge !== 'false';

  updateStore((store) => {
    // 统一由纯函数处理：区分“字段缺失”与“显式空数组”，覆盖模式下显式空数组会清空集合。
    applyImportData(store, imported, merge, defaultSettings);
  });

  return success({
    imported: importSummary(imported),
    skipped: [],
  });
}));

app.get('/api/connections', route((request) => {
  const all = readStore().connections || [];
  const filtered = all.filter((conn) => auth.canAccessConnection(request, conn.id));
  return success({ connections: filtered });
}));
app.post('/api/connections', route((request) => {
  updateStore((store) => {
    const next = request.body.connection;
    const index = store.connections.findIndex((item) => item.id === next.id);
    // 更新时保留原位置，避免编辑后跳到列表末尾
    if (index >= 0) {
      store.connections[index] = next;
    } else {
      store.connections.push(next);
    }
  });
  return success();
}));
// 按 id 数组重排连接列表并持久化
app.put('/api/connections/order', route((request) => {
  const connectionIds = Array.isArray(request.body?.connectionIds)
    ? request.body.connectionIds.map(String)
    : [];
  updateStore((store) => {
    const byId = new Map(store.connections.map((item) => [item.id, item]));
    const ordered = [];
    connectionIds.forEach((id) => {
      const item = byId.get(id);
      if (item) {
        ordered.push(item);
        byId.delete(id);
      }
    });
    byId.forEach((item) => ordered.push(item));
    store.connections = ordered;
  });
  return success();
}));
app.delete('/api/connections/:id', route((request) => {
  updateStore((store) => {
    store.connections = store.connections.filter((item) => item.id !== request.params.id);
  });
  closeSessionsForConnection(request.params.id, requestClientId(request));
  return success();
}));

/** 探测主机 TCP 连通性与往返延迟（毫秒），并发上限 12，默认超时 3s。 */
function probeTcpEndpoint(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const net = require('node:net');
    const startedAt = Date.now();
    let settled = false;
    const finish = (reachable, error) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve({
        reachable,
        latencyMs: reachable ? Math.max(1, Date.now() - startedAt) : null,
        error: error || undefined,
        checkedAt: Date.now(),
      });
    };
    const socket = net.createConnection({ host, port: Number(port) || 22 });
    socket.setTimeout(Math.max(500, Math.min(Number(timeoutMs) || 3000, 10000)));
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, 'timeout'));
    socket.once('error', (err) => finish(false, err?.code || err?.message || 'error'));
  });
}

app.post('/api/connections/probe', route(async (request) => {
  const store = readStore();
  const requestedIds = Array.isArray(request.body?.connectionIds) && request.body.connectionIds.length > 0
    ? new Set(request.body.connectionIds.map(String))
    : null;
  const timeoutMs = Number(request.body?.timeoutMs || 3000);
  const targets = (store.connections || []).filter((conn) => !requestedIds || requestedIds.has(conn.id));
  const results = {};
  const concurrency = 12;
  let index = 0;
  const worker = async () => {
    while (index < targets.length) {
      const conn = targets[index++];
      const probeHost = conn.proxy?.host || conn.jumpHosts?.[0]?.host || conn.host;
      const probePort = conn.proxy?.port || conn.jumpHosts?.[0]?.port || conn.port || 22;
      if (!probeHost) {
        results[conn.id] = { connectionId: conn.id, reachable: false, latencyMs: null, error: 'no-host', checkedAt: Date.now() };
        continue;
      }
      const res = await probeTcpEndpoint(probeHost, probePort, timeoutMs);
      results[conn.id] = { connectionId: conn.id, ...res };
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, () => worker()));
  return success({ results });
}));

app.get('/api/settings', route(() => success({ settings: readStore().settings })));
app.post('/api/settings', route((request) => {
  updateStore((store) => {
    store.settings = normalizeSettings(request.body.settings);
  });
  return success();
}));

/** MCP 策略页用的连接摘要：只给定位信息，不带任何凭据。 */
function mcpConnectionSummaries() {
  return readStore().connections.map((connection) => ({
    id: String(connection.id),
    name: String(connection.name || ''),
    host: String(connection.host || ''),
    port: Number(connection.port) || 22,
    username: String(connection.username || ''),
  }));
}

app.get('/api/mcp/config', route(() => {
  const snapshot = readMcpPolicyFile({ dataDir: DATA_DIR, env: process.env });
  return success({
    policy: snapshot.policy,
    defaults: createDefaultMcpPolicy(),
    path: snapshot.path,
    exists: snapshot.exists,
    connections: mcpConnectionSummaries(),
    envOverrides: mcpOverriddenEnvVars(process.env),
  });
}));

app.post('/api/mcp/config', route((request) => {
  const policy = request.body?.policy;
  // 缺省不能当成「全部用默认值」：否则一个坏请求会把执行权限悄悄收回/放开。
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new Error('policy 必须是 JSON 对象');
  }
  const snapshot = writeMcpPolicyFile({
    dataDir: DATA_DIR,
    env: process.env,
    policy,
  });
  return success({
    policy: snapshot.policy,
    path: snapshot.path,
    exists: true,
  });
}));

app.get('/api/command-history', route(() => success({ history: readStore().commandHistory })));
app.post('/api/command-history', route((request) => {
  updateStore((store) => {
    store.commandHistory = [request.body.item, ...store.commandHistory].slice(0, 500);
  });
  return success();
}));
app.delete('/api/command-history', route(() => {
  updateStore((store) => {
    store.commandHistory = [];
  });
  return success();
}));

app.get('/api/quick-commands', route(() => success({ commands: readStore().quickCommands })));
app.post('/api/quick-commands', route((request) => {
  updateStore((store) => {
    const next = request.body.command;
    store.quickCommands = [
      ...store.quickCommands.filter((item) => item.id !== next.id),
      next,
    ];
  });
  return success();
}));
app.delete('/api/quick-commands/:id', route((request) => {
  updateStore((store) => {
    store.quickCommands = store.quickCommands.filter((item) => item.id !== request.params.id);
  });
  return success();
}));

app.get('/api/quick-command-groups', route(() => success({ groups: readStore().quickCommandGroups })));
app.post('/api/quick-command-groups', route((request) => {
  updateStore((store) => {
    const next = request.body.group;
    store.quickCommandGroups = [
      ...store.quickCommandGroups.filter((item) => item.id !== next.id),
      next,
    ];
  });
  return success();
}));
app.delete('/api/quick-command-groups/:id', route((request) => {
  updateStore((store) => {
    store.quickCommandGroups = store.quickCommandGroups.filter((item) => item.id !== request.params.id);
  });
  return success();
}));

// 连接分组（文件夹）：与快捷命令分组同构的 CRUD。连接自身的 groupId/tags 随
// POST /api/connections 透传保存，这里只管理分组实体。
app.get('/api/connection-groups', route(() => success({ groups: readStore().connectionGroups || [] })));
app.post('/api/connection-groups', route((request) => {
  updateStore((store) => {
    const next = request.body.group;
    if (!next || !next.id) return;
    const groups = Array.isArray(store.connectionGroups) ? store.connectionGroups : [];
    store.connectionGroups = [...groups.filter((item) => item.id !== next.id), next];
  });
  return success();
}));
app.delete('/api/connection-groups/:id', route((request) => {
  updateStore((store) => {
    const groups = Array.isArray(store.connectionGroups) ? store.connectionGroups : [];
    const target = groups.find((item) => item.id === request.params.id);
    const parentFallback = target?.parentId || undefined;
    // 删除父分组时，将其子分组提升到上一级，避免出现孤立嵌套分组。
    store.connectionGroups = groups
      .filter((item) => item.id !== request.params.id)
      .map((item) => (
        item.parentId === request.params.id ? { ...item, parentId: parentFallback } : item
      ));
    // 删除分组后，把归属该分组的连接移回未分组，避免悬空引用。
    store.connections = (store.connections || []).map((connection) => (
      connection.groupId === request.params.id ? { ...connection, groupId: undefined } : connection
    ));
  });
  return success();
}));

// 主机指纹信任记录：与桌面端 ssh_*_host_trust_record 六个命令一一对应。
// 必须注册在 /api/ssh/:id/* 之前，避免 "host-trust" 被当成连接 ID 匹配。
app.get('/api/ssh/host-trust', route(() => success({ records: hostTrust.listRecords() })));
app.get('/api/ssh/host-trust/record', route((request) => success({
  record: hostTrust.getRecord(String(request.query.host || ''), Number(request.query.port)),
})));
app.post('/api/ssh/host-trust', route((request) => {
  hostTrust.upsertRecord(request.body?.record || request.body || {});
  return success();
}));
app.delete('/api/ssh/host-trust', route((request) => {
  hostTrust.deleteRecord(String(request.query.host || ''), Number(request.query.port));
  return success();
}));
app.post('/api/ssh/host-trust/clear', route(() => {
  hostTrust.clearRecords();
  return success();
}));
// 前端确认主机指纹；accepted=false 会让对应握手立即以失败结束。
app.post('/api/ssh/host-trust/respond', route((request) => success({
  handled: hostTrust.respond(request.body?.requestId, request.body?.accepted === true),
})));
app.post('/api/ssh/connect', route((request) => (
  connectSsh(
    request.body.connection,
    request.body.cols,
    request.body.rows,
    request.body.settings,
    requestClientId(request),
  )
)));
app.post('/api/ssh/:id/disconnect', route((request) => {
  closeSession(request.params.id, requestClientId(request));
  return success();
}));
// 浏览器 pagehide 时 sendBeacon 调用：自定义 header 带不了，clientId 走 query。
// 关闭标签页时主动缩短清理宽限期；F5 刷新重挂可在快清前重连取消，不丢现场。
app.post('/api/ssh/cleanup', route((request) => {
  const clientId = String(request.query.clientId || request.body?.clientId || '');
  if (clientId) {
    scheduleSessionCleanup(clientId, SESSION_CLEANUP_FAST_MS);
  }
  return success();
}));
app.post('/api/ssh/:id/write', route((request) => {
  getSession(request.params.id, requestClientId(request)).stream.write(request.body.command || '');
  return success();
}));
// 探测交互 shell 的真实 PWD（与 SFTP 家目录无关），供终端右键打开传输
app.post('/api/ssh/:id/pwd', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const cwd = await probeInteractivePwd(session, {
    timeoutMs: Number(request.body?.timeoutMs) || 2500,
  });
  return success({ cwd });
}));
app.post('/api/ssh/:id/resize', route((request) => {
  const { cols, rows } = request.body;
  applySessionResize(
    sessions.get(sessionKeyOf(request.params.id, requestClientId(request))),
    cols,
    rows,
  );
  return success();
}));
// 拉取会话输出缓冲：页面刷新重挂 live session 时补齐提示符
app.get('/api/ssh/:id/output-buffer', route((request) => {
  const session = sessions.get(sessionKeyOf(request.params.id, requestClientId(request)));
  if (!session?.ready) {
    throw new Error('SSH session is not connected');
  }
  return success({
    connectionId: request.params.id,
    data: session.outputBuffer || '',
  });
}));
// 服务器监控仪表盘：独立 exec 通道采集 /proc、/sys 与 df，不干扰交互 shell 与 Agent 执行。
// 按 SSH client 做单飞合并与 2s 短缓存：底栏与工具栏监控卡片同时开启时共用一次采集，避免重复占满 MaxSessions。
const MONITOR_CACHE_TTL_MS = 2000;
const monitorFetchCache = new WeakMap();

app.get('/api/ssh/:id/monitor', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const client = session.client;
  const now = Date.now();
  let entry = client && typeof client === 'object' ? monitorFetchCache.get(client) : null;
  if (entry && !entry.inFlight && entry.data && now - entry.cachedAt < MONITOR_CACHE_TTL_MS) {
    const metrics = { ...entry.data };
    if (session.connectedAt) metrics.sessionConnectedMs = Date.now() - session.connectedAt;
    return success(metrics);
  }
  if (!entry) {
    entry = { inFlight: null, cachedAt: 0, data: null };
    if (client && typeof client === 'object') monitorFetchCache.set(client, entry);
  }
  if (!entry.inFlight) {
    entry.inFlight = (async () => {
      // 先跑一次极轻量命令测一次往返延迟（失败不影响主采集）。
      let latencyMs;
      try {
        const startedAt = Date.now();
        await execCommand(client, 'true', { timeoutMs: 3000 });
        latencyMs = Date.now() - startedAt;
      } catch {
        latencyMs = undefined;
      }
      const { output } = await execCommand(client, buildMonitorCommand(), { timeoutMs: 8000 });
      const metrics = parseMonitorOutput(output);
      if (latencyMs !== undefined) metrics.latencyMs = latencyMs;
      entry.data = metrics;
      entry.cachedAt = Date.now();
      return metrics;
    })().finally(() => {
      entry.inFlight = null;
    });
  }
  const collected = await entry.inFlight;
  const metrics = { ...collected };
  if (session.connectedAt) metrics.sessionConnectedMs = Date.now() - session.connectedAt;
  return success(metrics);
}));

// 监听端口、进程终止、Systemd 服务管理
app.get('/api/ssh/:id/monitor/ports', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await listListeningPorts(session.client));
}));

app.post('/api/ssh/:id/monitor/kill-process', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const { pid, signal } = request.body || {};
  return success(await killRemoteProcess(session.client, pid, signal));
}));

app.get('/api/ssh/:id/services', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await listSystemdServices(session.client));
}));

app.get('/api/ssh/:id/services/:name/logs', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const lines = Number(request.query.lines || 200);
  return success(await getSystemdServiceLogs(session.client, request.params.name, lines));
}));

app.post('/api/ssh/:id/services/:name/:action', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await controlSystemdService(session.client, request.params.name, request.params.action));
}));

app.get('/api/ssh/:id/crontab', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await getCrontab(session.client));
}));

app.put('/api/ssh/:id/crontab', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await saveCrontab(session.client, request.body?.raw ?? ''));
}));

app.get('/api/ssh/:id/firewall', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await getFirewallStatus(session.client));
}));

app.post('/api/ssh/:id/firewall/rule', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await manageFirewallRule(session.client, request.body || {}));
}));

// Docker 容器管理：复用当前 SSH 会话执行 docker CLI（列表/详情/日志/生命周期/资源/镜像/卷/网络/Compose）。
app.get('/api/ssh/:id/docker/stats', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await containerStats(session.client));
}));

app.get('/api/ssh/:id/docker/images', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await listImages(session.client));
}));

app.post('/api/ssh/:id/docker/images/pull', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await pullImage(session.client, request.body?.image));
}));

app.delete('/api/ssh/:id/docker/images/:imageId', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const force = request.query.force === '1' || Boolean(request.body?.force);
  return success(await removeImage(session.client, request.params.imageId, { force }));
}));

app.post('/api/ssh/:id/docker/containers/run', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const result = await runContainer(session.client, request.body || {});
  emitToClient(requestClientId(request), 'docker-containers-changed', { connectionId: request.params.id });
  return success(result);
}));

app.get('/api/ssh/:id/docker/volumes', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await listVolumes(session.client));
}));

app.delete('/api/ssh/:id/docker/volumes/:name', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await removeVolume(session.client, request.params.name));
}));

app.get('/api/ssh/:id/docker/networks', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await listNetworks(session.client));
}));

app.delete('/api/ssh/:id/docker/networks/:networkId', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await removeNetwork(session.client, request.params.networkId));
}));

app.get('/api/ssh/:id/docker/compose', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await listComposeProjects(session.client));
}));

app.get('/api/ssh/:id/docker/compose/file', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await readComposeFile(session.client, String(request.query.path || '')));
}));

app.put('/api/ssh/:id/docker/compose/file', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const { path: configFile, content, project, apply } = request.body || {};
  return success(await saveComposeAndUp(session.client, configFile, content, project, { apply: apply !== false }));
}));

app.post('/api/ssh/:id/docker/compose/action', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const { path: configFile, project, action } = request.body || {};
  const result = await composeProjectAction(session.client, configFile, project, action);
  emitToClient(requestClientId(request), 'docker-containers-changed', { connectionId: request.params.id });
  return success(result);
}));

app.get('/api/ssh/:id/docker/compose/logs', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const tail = Number(request.query.tail || 300);
  return success(await composeProjectLogs(
    session.client,
    String(request.query.path || ''),
    String(request.query.project || ''),
    tail,
  ));
}));

app.get('/api/ssh/:id/docker/containers', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await listContainers(session.client));
}));

app.get('/api/ssh/:id/docker/containers/:containerId', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  return success(await inspectContainer(session.client, request.params.containerId));
}));

app.get('/api/ssh/:id/docker/containers/:containerId/logs', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const tail = Number(request.query.tail || 300);
  const since = String(request.query.since || '');
  return success(await containerLogs(session.client, request.params.containerId, tail, { since }));
}));

// 容器日志实时流（SSE）：EventSource 不能带自定义头，clientId 走 query，鉴权仍用同源 Cookie。
app.get('/api/ssh/:id/docker/containers/:containerId/logs/stream', (request, response) => {
  let session;
  try {
    const clientId = String(request.query.clientId || requestClientId(request));
    session = getSession(request.params.id, clientId);
  } catch (error) {
    response.status(400).json({ success: false, error: error.message });
    return;
  }
  const tail = Number(request.query.tail || 300);
  const since = String(request.query.since || '');
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event, data) => {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send('ready', { containerId: request.params.containerId });
  let closed = false;
  const stream = openContainerLogStream(session.client, request.params.containerId, tail, {
    onData: (text) => {
      if (!closed) send('log', { text });
    },
    onClose: () => {
      if (closed) return;
      closed = true;
      send('end', {});
      response.end();
    },
    onError: (error) => {
      if (closed) return;
      closed = true;
      send('error', { message: error?.message || 'log stream failed' });
      response.end();
    },
  }, { since });
  // 心跳：防止代理/浏览器在长时间无日志时断开连接
  const heartbeat = setInterval(() => {
    if (!closed) response.write(': ping\n\n');
  }, 15000);
  request.on('close', () => {
    closed = true;
    clearInterval(heartbeat);
    stream.close();
  });
});

// 清理已停止容器或悬空镜像。
app.post('/api/ssh/:id/docker/prune', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const target = String(request.body?.target || '');
  const result = await pruneDocker(session.client, target);
  emitToClient(requestClientId(request), 'docker-containers-changed', { connectionId: request.params.id });
  return success(result);
}));

// 容器「更新」：compose 容器 pull + up -d，非 compose 仅 pull。必须注册在通用 :action 路由之前。
app.post('/api/ssh/:id/docker/containers/:containerId/update', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const result = await updateContainer(session.client, request.params.containerId);
  emitToClient(requestClientId(request), 'docker-containers-changed', { connectionId: request.params.id });
  return success(result);
}));

// 容器单服务「重建」：compose 容器 stop + rm -f + up -d --no-deps，不影响同 compose 其他服务。
app.post('/api/ssh/:id/docker/containers/:containerId/recreate', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const result = await recreateContainer(session.client, request.params.containerId);
  emitToClient(requestClientId(request), 'docker-containers-changed', { connectionId: request.params.id });
  return success(result);
}));

// 删除单个容器（支持 force 强制删除，不删数据卷）。
app.post('/api/ssh/:id/docker/containers/:containerId/remove', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const force = Boolean(request.body?.force);
  const result = await removeContainer(session.client, request.params.containerId, { force });
  emitToClient(requestClientId(request), 'docker-containers-changed', { connectionId: request.params.id });
  return success(result);
}));

app.post('/api/ssh/:id/docker/containers/:containerId/:action', route(async (request) => {
  const session = getSession(request.params.id, requestClientId(request));
  const action = request.params.action;
  const result = await containerAction(session.client, request.params.containerId, action);
  emitToClient(requestClientId(request), 'docker-containers-changed', { connectionId: request.params.id });
  return success(result);
}));

app.get('/api/ssh/sessions', route((request) => success({
  sessions: Array.from(sessions.values())
    .filter((session) => session.clientId === requestClientId(request))
    .map((session) => stateFor(session.connectionId, session.clientId)),
})));
app.post('/api/ssh/test', route(async (request) => {
  const connection = sshKeys.resolveConnectionCredentials(request.body.connection, readStore());
  const clientId = requestClientId(request);
  const kbHandler = createKeyboardInteractiveHandler(clientId, connection.id || 'test');
  const { sock, dispose } = await openTransport({
    connection,
    clientId,
    createVerifier: (options) => hostTrust.createVerifier(options),
    onKeyboardInteractive: kbHandler,
  });
  return new Promise((resolve) => {
    const client = new Client();
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      try { client.end(); } catch { /* ignore */ }
      try { dispose(); } catch { /* ignore */ }
      resolve(result);
    };
    client
      .on('keyboard-interactive', (name, instructions, _lang, prompts, cb) => {
        kbHandler({
          host: connection.host,
          port: connection.port || 22,
          name,
          instructions,
          prompts,
          finish: cb,
        });
      })
      .on('ready', () => finish(success()))
      .on('error', (error) => finish(failure(error)))
      .connect({
        host: connection.host,
        port: connection.port || 22,
        username: connection.username,
        password: connection.password || undefined,
        privateKey: connection.privateKey || undefined,
        passphrase: connection.passphrase || undefined,
        tryKeyboard: true,
        readyTimeout: 20000,
        sock: sock || undefined,
        // 与正式连接同等严格：测试连接也校验主机密钥（桌面端 ssh_test_connection 同样会弹确认）。
        hostVerifier: hostTrust.createVerifier({
          host: connection.host,
          port: connection.port,
          clientId,
        }),
      });
  });
}));

// 键盘交互认证（2FA / OTP / PAM）响应提交。
app.post('/api/ssh/kb-interactive/respond', route((request) => {
  const { requestId, answers, canceled } = request.body || {};
  const entry = pendingKeyboardPrompts.get(String(requestId || ''));
  if (!entry) {
    return success({ resolved: false });
  }
  const reply = canceled || !Array.isArray(answers)
    ? []
    : answers.map((item) => String(item ?? ''));
  entry.finish(reply);
  return success({ resolved: true });
}));

// 独立 SSH 密钥库（Key Vault）：CRUD + 生成 + 一键部署公钥到远端 authorized_keys。
app.get('/api/ssh-keys', route(() => {
  const keys = Array.isArray(readStore().sshKeys) ? readStore().sshKeys : [];
  return success({ keys: keys.map(sshKeys.summarizeSshKey) });
}));

app.post('/api/ssh-keys', route((request) => {
  const input = request.body?.key || request.body || {};
  const name = String(input.name || '').trim();
  if (!name) throw new Error('Key name is required');
  let savedSummary = null;
  updateStore((store) => {
    const existingList = Array.isArray(store.sshKeys) ? store.sshKeys : [];
    const existing = input.id ? existingList.find((item) => item.id === input.id) : null;
    const privateKey = typeof input.privateKey === 'string' && input.privateKey.trim()
      ? input.privateKey
      : existing?.privateKey || '';
    const passphrase = input.passphrase !== undefined
      ? (String(input.passphrase || '') || undefined)
      : existing?.passphrase;
    if (!privateKey) throw new Error('Private key content is required');
    const meta = sshKeys.inspectPrivateKey(privateKey, passphrase);
    const record = {
      id: existing?.id || input.id || `key-${Date.now()}`,
      name,
      algorithm: meta.algorithm,
      fingerprint: meta.fingerprint,
      publicKey: input.publicKey || meta.publicKey,
      privateKey,
      passphrase,
      createdAt: existing?.createdAt || Date.now(),
    };
    store.sshKeys = [...existingList.filter((item) => item.id !== record.id), record];
    savedSummary = sshKeys.summarizeSshKey(record);
  });
  return success({ key: savedSummary });
}));

app.post('/api/ssh-keys/generate', route((request) => {
  const { name, algorithm, passphrase } = request.body || {};
  const record = sshKeys.generateSshKeyPair({ name, algorithm, passphrase });
  updateStore((store) => {
    const existingList = Array.isArray(store.sshKeys) ? store.sshKeys : [];
    store.sshKeys = [...existingList, record];
  });
  return success({ key: sshKeys.summarizeSshKey(record) });
}));

app.delete('/api/ssh-keys/:id', route((request) => {
  const keyId = request.params.id;
  updateStore((store) => {
    const existingList = Array.isArray(store.sshKeys) ? store.sshKeys : [];
    store.sshKeys = existingList.filter((item) => item.id !== keyId);
    // 清理连接中对该密钥的引用
    store.connections = (store.connections || []).map((conn) => (
      conn.keyId === keyId ? { ...conn, keyId: undefined } : conn
    ));
  });
  return success();
}));

app.post('/api/ssh/:id/deploy-key', route(async (request) => {
  const clientId = requireClientId(request);
  const { keyId, publicKey } = request.body || {};
  let pub = typeof publicKey === 'string' ? publicKey.trim() : '';
  if (!pub && keyId) {
    const key = (readStore().sshKeys || []).find((item) => item.id === keyId);
    if (!key) throw new Error('SSH key not found');
    pub = key.publicKey || '';
  }
  if (!pub) throw new Error('Public key is required');
  const session = getSession(request.params.id, clientId);
  const result = await sshKeys.deployPublicKeyToServer(session.client, pub);
  return success(result);
}));

// 多机批量命令执行与文件分发
app.post('/api/batch/exec', route(async (request) => {
  const { connectionIds, command, concurrency, timeoutMs } = request.body || {};
  const data = await batchExec.runBatchCommand({
    connectionIds,
    command,
    store: readStore(),
    clientId: requestClientId(request),
    concurrency,
    timeoutMs,
    createVerifier: (options) => hostTrust.createVerifier(options),
  });
  return success(data);
}));

app.post('/api/batch/distribute', route(async (request) => {
  const { connectionIds, remotePath, contentBase64, concurrency, timeoutMs } = request.body || {};
  const data = await batchExec.runBatchDistribute({
    connectionIds,
    remotePath,
    contentBase64,
    store: readStore(),
    clientId: requestClientId(request),
    concurrency,
    timeoutMs,
    createVerifier: (options) => hostTrust.createVerifier(options),
  });
  return success(data);
}));

app.get('/api/ssh/:id/forwards', route((request) => {
  const connection = (readStore().connections || []).find((item) => item.id === request.params.id);
  if (!connection) {
    return failure(new Error('Connection not found'));
  }
  return success({
    rules: connection.portForwards || [],
    active: portForwards.list({ clientId: requestClientId(request), connectionId: request.params.id }),
  });
}));

app.post('/api/ssh/:id/forwards/:ruleId/start', route((request) => {
  const connection = (readStore().connections || []).find((item) => item.id === request.params.id);
  if (!connection) {
    return failure(new Error('Connection not found'));
  }
  const rule = (connection.portForwards || []).find((item) => item.id === request.params.ruleId);
  if (!rule) {
    return failure(new Error('Port forward rule not found'));
  }
  return success(portForwards.start({
    clientId: requestClientId(request),
    connectionId: request.params.id,
    rule,
  }));
}));

app.post('/api/ssh/:id/forwards/:ruleId/stop', route((request) => success({
  stopped: portForwards.stop({
    clientId: requestClientId(request),
    connectionId: request.params.id,
    ruleId: request.params.ruleId,
  }),
})));

app.get('/api/sftp/:id/list', route(async (request) => {
  const requestedPath = String(request.query.path || '~');
  const protocolPath = sftpProtocolPath(requestedPath);
  const sftp = await getSftp(request.params.id, requireClientId(request));

  // realpath 把 ~ / . / ~/foo 解析成绝对路径；/home 保持为真实目录，不映射成家目录
  const resolvedPath = await new Promise((resolve) => {
    if (typeof sftp.realpath !== 'function') {
      resolve(requestedPath);
      return;
    }
    sftp.realpath(protocolPath, (error, absolute) => {
      if (!error && absolute) {
        resolve(String(absolute));
        return;
      }
      resolve(requestedPath);
    });
  });

  return new Promise((resolve, reject) => {
    sftp.readdir(protocolPath, (error, list) => {
      if (error) {
        reject(error);
        return;
      }

      const displayPath = resolvedPath;
      const files = list.map((item) => ({
        name: item.filename,
        path: joinRemoteDisplayPath(displayPath, item.filename),
        size: item.attrs.size,
        isDirectory: typeof item.attrs.isDirectory === 'function'
          ? item.attrs.isDirectory()
          : Boolean(item.attrs.isDirectory),
        isSymbolicLink: typeof item.attrs.isSymbolicLink === 'function'
          ? item.attrs.isSymbolicLink()
          : Boolean(item.attrs.isSymbolicLink),
        mode: String(item.attrs.mode),
        mtime: item.attrs.mtime * 1000,
        atime: item.attrs.atime * 1000,
        fileType: (typeof item.attrs.isDirectory === 'function'
          ? item.attrs.isDirectory()
          : Boolean(item.attrs.isDirectory)) ? 'directory' : 'file',
      })).sort((left, right) => {
        if (left.isDirectory !== right.isDirectory) {
          return left.isDirectory ? -1 : 1;
        }
        return left.name.localeCompare(right.name);
      });

      // path 为规范化后的当前目录，供前端地址栏与 store 同步
      resolve(success({ files, path: displayPath }));
    });
  });
}));

app.post('/api/sftp/:id/rename', route(async (request) => {
  const sftp = await getSftp(request.params.id, requireClientId(request));
  await renameSftpItem(sftp, request.body.remotePath, request.body.newName);
  return success();
}));

app.delete('/api/sftp/:id/item', route(async (request) => {
  const sftp = await getSftp(request.params.id, requireClientId(request));
  await deleteSftpItem(sftp, request.body.remotePath);
  return success();
}));

// 创建单层远程目录
app.post('/api/sftp/:id/directory', route(async (request) => {
  const sftp = await getSftp(request.params.id, requireClientId(request));
  await createSftpDirectory(sftp, request.body.remotePath);
  return success();
}));

// 修改远端权限（chmod）
app.post('/api/sftp/:id/permissions', route(async (request) => {
  const sftp = await getSftp(request.params.id, requireClientId(request));
  const remotePath = String(request.body?.remotePath || '');
  const mode = request.body?.mode;
  return success(await setSftpPermissions(sftp, remotePath, mode));
}));

// SFTP 进阶文件操作：压缩 / 解压 / 同机复制移动 / 创建软链接 / 修改属主 / 目录书签
app.post('/api/sftp/:id/archive', route(async (request) => {
  const clientId = requireClientId(request);
  const connectionId = request.params.id;
  const session = getSession(connectionId, clientId);
  const { baseDir, names, archiveName, format, opId } = request.body || {};
  const label = String(archiveName || (Array.isArray(names) ? names[0] : '') || 'archive');
  const onProgress = opId
    ? (progress) => emitToClient(clientId, 'sftp-op-progress', { opId, connectionId, kind: 'archive', label, ...progress })
    : undefined;
  return success(await sftpOps.archiveRemoteItems(session.client, { baseDir, names, archiveName, format, onProgress }));
}));

app.post('/api/sftp/:id/extract', route(async (request) => {
  const clientId = requireClientId(request);
  const connectionId = request.params.id;
  const session = getSession(connectionId, clientId);
  const { archivePath, destinationDir, opId } = request.body || {};
  const label = path.posix.basename(String(archivePath || '')) || 'archive';
  const onProgress = opId
    ? (progress) => emitToClient(clientId, 'sftp-op-progress', { opId, connectionId, kind: 'extract', label, ...progress })
    : undefined;
  return success(await sftpOps.extractRemoteArchive(session.client, { archivePath, destinationDir, onProgress }));
}));

app.post('/api/sftp/:id/copy', route(async (request) => {
  const session = getSession(request.params.id, requireClientId(request));
  const { sources, destinationDir } = request.body || {};
  return success(await sftpOps.copyOrMoveRemoteItems(session.client, { sources, destinationDir, mode: 'copy' }));
}));

app.post('/api/sftp/:id/move', route(async (request) => {
  const session = getSession(request.params.id, requireClientId(request));
  const { sources, destinationDir } = request.body || {};
  return success(await sftpOps.copyOrMoveRemoteItems(session.client, { sources, destinationDir, mode: 'move' }));
}));

app.post('/api/sftp/:id/symlink', route(async (request) => {
  const session = getSession(request.params.id, requireClientId(request));
  const { targetPath, linkPath } = request.body || {};
  return success(await sftpOps.createRemoteSymlink(session.client, { targetPath, linkPath }));
}));

app.post('/api/sftp/:id/chown', route(async (request) => {
  const session = getSession(request.params.id, requireClientId(request));
  const { remotePath, owner, group, recursive } = request.body || {};
  return success(await sftpOps.chownRemoteItem(session.client, { remotePath, owner, group, recursive }));
}));

app.get('/api/sftp/:id/chunk', route(async (request) => {
  const session = getSession(request.params.id, requireClientId(request));
  const remotePath = String(request.query.path || '');
  const mode = request.query.mode === 'tail' ? 'tail' : 'chunk';
  const offset = Number(request.query.offset || 0);
  const length = Number(request.query.length || 65536);
  const lines = Number(request.query.lines || 300);
  return success(await sftpOps.readRemoteFileChunk(session.client, {
    remotePath,
    mode,
    offset,
    length,
    lines,
  }));
}));

app.get('/api/sftp/:id/tail/stream', (request, response) => {
  let session;
  try {
    const clientId = String(request.query.clientId || requestClientId(request));
    session = getSession(request.params.id, clientId);
  } catch (error) {
    response.status(400).json({ success: false, error: error.message });
    return;
  }
  const remotePath = String(request.query.path || '');
  const lines = Number(request.query.lines || 200);
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event, data) => {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  let closed = false;
  let stream;
  try {
    stream = sftpOps.openRemoteFileTailStream(session.client, remotePath, lines, {
      onData: (text) => {
        if (!closed) send('data', { text });
      },
      onClose: () => {
        if (closed) return;
        closed = true;
        send('end', {});
        response.end();
      },
      onError: (err) => {
        if (closed) return;
        closed = true;
        send('error', { message: err?.message || 'tail stream failed' });
        response.end();
      },
    });
  } catch (err) {
    send('error', { message: err?.message || 'Invalid path' });
    response.end();
    return;
  }
  const heartbeat = setInterval(() => {
    if (!closed) response.write(': ping\n\n');
  }, 15000);
  request.on('close', () => {
    closed = true;
    clearInterval(heartbeat);
    stream?.close();
  });
});

app.get('/api/sftp/bookmarks', route((request) => {
  const connectionId = String(request.query.connectionId || '');
  const list = Array.isArray(readStore().sftpBookmarks) ? readStore().sftpBookmarks : [];
  return success({ bookmarks: connectionId ? list.filter((item) => item.connectionId === connectionId) : list });
}));

app.post('/api/sftp/bookmarks', route((request) => {
  const input = request.body?.bookmark || request.body || {};
  const connectionId = String(input.connectionId || '').trim();
  const bookmarkPath = String(input.path || '').trim();
  const name = String(input.name || bookmarkPath).trim();
  if (!connectionId || !bookmarkPath) throw new Error('connectionId and path are required');
  let saved = null;
  updateStore((store) => {
    const list = Array.isArray(store.sftpBookmarks) ? store.sftpBookmarks : [];
    const existing = list.find((item) => item.connectionId === connectionId && item.path === bookmarkPath);
    saved = {
      id: existing?.id || input.id || `bm-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      connectionId,
      name,
      path: bookmarkPath,
      createdAt: existing?.createdAt || Date.now(),
    };
    store.sftpBookmarks = [...list.filter((item) => item.id !== saved.id), saved];
  });
  return success({ bookmark: saved });
}));

app.delete('/api/sftp/bookmarks/:bookmarkId', route((request) => {
  updateStore((store) => {
    const list = Array.isArray(store.sftpBookmarks) ? store.sftpBookmarks : [];
    store.sftpBookmarks = list.filter((item) => item.id !== request.params.bookmarkId);
  });
  return success();
}));

// Agent 结构化文件工具：供 AI 助手用 list_dir/read_file/search_files/write_file/pane_output 操作远端。
// root 为沙箱根目录，缺省取当前 SFTP 会话的家目录（'.'）。
app.post('/api/ssh/:id/agent/tool', route(async (request) => {
  const clientId = requireClientId(request);
  const body = request.body || {};
  const tool = String(body.tool || '');
  if (!agentTools.TOOL_NAMES.includes(tool)) {
    throw new Error(`unknown agent tool: ${tool}`);
  }
  const args = body.args && typeof body.args === 'object' ? body.args : {};
  const session = getSession(request.params.id, clientId);
  if (tool === 'pane_output') {
    const data = agentTools.readPaneOutput(session?.outputBuffer || '', {
      lines: args.lines,
      maxBytes: args.maxBytes,
    });
    if (session) {
      auditAgentToolCall(session, { tool, path: 'terminal', write: false });
    }
    return success(data);
  }
  const sftp = await getSftp(request.params.id, clientId);
  let root = typeof body.root === 'string' && body.root.trim() ? body.root.trim() : '';
  if (!root) {
    root = await new Promise((resolve) => {
      sftp.realpath('.', (error, resolved) => resolve(error || !resolved ? '/' : resolved));
    });
  }
  let data;
  if (tool === 'list_dir') {
    data = await agentTools.listDir(sftp, { root, path: args.path, limit: args.limit });
  } else if (tool === 'read_file') {
    data = await agentTools.readFileText(sftp, { root, path: args.path, maxBytes: args.maxBytes });
  } else if (tool === 'write_file') {
    // dryRun=true 时只返回 diff 预览，不落盘（供审批前给用户看）。
    data = args.dryRun
      ? await agentTools.previewWriteFile(sftp, { root, path: args.path, content: args.content })
      : await agentTools.writeFileText(sftp, { root, path: args.path, content: args.content });
  } else {
    data = await agentTools.searchFiles(sftp, {
      root,
      path: args.path,
      query: args.query,
      contentQuery: args.contentQuery,
    });
  }

  // 轻量审计：记录每次工具调用的时间/工具/路径/是否写入，供排查与后续审计视图使用。
  if (session) {
    auditAgentToolCall(session, { tool, root, path: args.path, write: tool === 'write_file' && !args.dryRun });
  }
  return success(data);
}));

/** 每个 SSH 会话保留最近 200 条 Agent 工具调用审计记录。 */
function auditAgentToolCall(session, entry) {
  if (!Array.isArray(session.agentAudit)) {
    session.agentAudit = [];
  }
  session.agentAudit.push({ at: new Date().toISOString(), ...entry });
  if (session.agentAudit.length > 200) {
    session.agentAudit.splice(0, session.agentAudit.length - 200);
  }
}

// Agent 工具调用审计记录（只读）。
app.get('/api/ssh/:id/agent/audit', route(async (request) => {
  const session = getSession(request.params.id, requireClientId(request));
  return success({ records: session?.agentAudit ? [...session.agentAudit] : [] });
}));

// —— Agent 会话持久化（按 clientId + connectionId）——

app.get('/api/agent/conversations', route((request) => {
  return success({ conversations: agentConversationStore.list(requireClientId(request)) });
}));

app.get('/api/agent/conversations/:connectionId', route((request) => {
  return success(agentConversationStore.get(requireClientId(request), request.params.connectionId));
}));

app.put('/api/agent/conversations/:connectionId', route((request) => {
  const body = request.body || {};
  return success(agentConversationStore.save(requireClientId(request), request.params.connectionId, {
    messages: body.messages,
  }));
}));

app.delete('/api/agent/conversations/:connectionId', route((request) => {
  const removed = agentConversationStore.remove(requireClientId(request), request.params.connectionId);
  return success({ removed });
}));

// —— Agent 附件（仅元数据入库；真实字节存本地临时文件）——

app.post('/api/agent/attachments', route((request) => {
  const body = request.body || {};
  const meta = agentAttachmentStore.save({
    name: body.name,
    type: body.type,
    dataBase64: body.dataBase64,
  });
  return success(meta);
}));

app.get('/api/agent/attachments/:attachmentId', route((request) => {
  const meta = agentAttachmentStore.read(String(request.params.attachmentId || ''));
  if (!meta) throw new Error('attachment not found');
  if (String(request.query.include || '') === '1') return success(meta);
  return success({ id: meta.id, name: meta.name, type: meta.type, size: meta.size });
}));

app.delete('/api/agent/attachments/:attachmentId', route((request) => {
  const removed = agentAttachmentStore.remove(String(request.params.attachmentId || ''));
  return success({ removed });
}));

// 判断 SFTP 权限错误（codes: 3 = PERMISSION_DENIED；部分实现给 EACCES）
function isSftpPermissionError(error) {
  if (!error) return false;
  if (error.code === 3 || error.code === 'EACCES' || error.code === 'EPERM') return true;
  return /permission denied|access denied|EACCES|EPERM/i.test(String(error.message || ''));
}

// 读取远端文本（在线编辑，有大小上限）。普通 SFTP 无权限时回退 sudo（可用 x-sudo-password 头）。
app.get('/api/sftp/:id/text', route(async (request) => {
  const clientId = requireClientId(request);
  const remotePath = String(request.query.path || '');
  const sudoPassword = String(request.get('x-sudo-password') || '');
  try {
    const sftp = await getSftp(request.params.id, clientId);
    return success(await readSftpTextFile(sftp, remotePath));
  } catch (error) {
    if (!isSftpPermissionError(error)) throw error;
    const session = getSession(request.params.id, clientId);
    return success(await sudoReadTextFile(session.client, remotePath, { password: sudoPassword }));
  }
}));

// 覆盖写入远端文本。普通 SFTP 无权限时回退 sudo（可用 x-sudo-password 头）。
app.put('/api/sftp/:id/text', route(async (request) => {
  const clientId = requireClientId(request);
  const remotePath = String(request.body?.remotePath || '');
  const content = String(request.body?.content ?? '');
  const sudoPassword = String(request.get('x-sudo-password') || '');
  try {
    const sftp = await getSftp(request.params.id, clientId);
    await writeSftpTextFile(sftp, remotePath, content);
    return success();
  } catch (error) {
    if (!isSftpPermissionError(error)) throw error;
    const session = getSession(request.params.id, clientId);
    await sudoWriteTextFile(session.client, remotePath, content, { password: sudoPassword });
    return success();
  }
}));

// 远程文件搜索：按名称(find)或内容(grep)，独立 exec 通道，结果数与超时受限。
app.get('/api/sftp/:id/search', route(async (request) => {
  const clientId = requireClientId(request);
  const session = getSession(request.params.id, clientId);
  const query = String(request.query.query || '');
  const mode = request.query.mode === 'content' ? 'content' : 'name';
  if (!query.trim()) {
    return success({ results: [], truncated: false });
  }
  const sftp = await getSftp(request.params.id, clientId);
  const protocolPath = sftpProtocolPath(String(request.query.path || '~'));
  const absolutePath = await new Promise((resolve) => {
    if (typeof sftp.realpath !== 'function') {
      resolve(protocolPath);
      return;
    }
    sftp.realpath(protocolPath, (error, absolute) => {
      resolve(!error && absolute ? String(absolute) : protocolPath);
    });
  });
  const command = buildSearchCommand({ path: absolutePath, query, mode, limit: request.query.limit });
  const { output, truncated } = await execCommand(session.client, command, { timeoutMs: 20000 });
  return success({ results: parseSearchOutput(output, mode), truncated });
}));

// 远程文件预览（图片/PDF）：SFTP 整读后 base64 下发；超限报 too-large，前端提示改用下载。
app.get('/api/sftp/:id/preview', route(async (request) => {
  const sftp = await getSftp(request.params.id, requireClientId(request));
  const remotePath = String(request.query.path || '');
  return success(await readSftpPreview(sftp, sftpProtocolPath(remotePath)));
}));

// 批量删除文件/目录，返回逐项结果
app.delete('/api/sftp/:id/items', route(async (request) => {
  const sftp = await getSftp(request.params.id, requireClientId(request));
  return success(await deleteSftpItems(sftp, request.body.remotePaths || []));
}));

app.get('/api/sftp/:id/download', async (request, response) => {
  try {
    const remotePath = sftpProtocolPath(String(request.query.path || ''));
    const filename = posixPath.basename(String(request.query.path || remotePath));
    const sftp = await getSftp(request.params.id, resolveClientId(request));
    // 尽量带上 content-length，并支持带校验器（ETag/Last-Modified）的 Range 续传下载。
    let size = 0;
    let mtime = 0;
    try {
      const stats = await new Promise((resolve, reject) => {
        sftp.stat(remotePath, (error, attrs) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(attrs);
        });
      });
      size = Number(stats.size || 0);
      mtime = Number(stats.mtime || 0);
    } catch {
      size = 0;
    }

    // 内容感知的强校验器：size+mtime 之外混入头/尾内容哈希，避免“同秒同大小重写”
    // 让过期的 If-Range 误判为可续传；读取边缘哈希失败时不下发 ETag（etag='')。
    // 小文件一次整读：指纹与正文共用同一份 buffer，不再读两遍。
    let etag = '';
    let smallFileData = null;
    if (size > 0) {
      try {
        if (size <= EDGE_BYTES) {
          const small = await readSftpSmallFile(sftp, remotePath, size);
          etag = buildDownloadEtag(size, mtime, small.head, small.tail);
          smallFileData = small.data;
        } else {
          const edges = await readSftpFileEdges(sftp, remotePath, size);
          etag = buildDownloadEtag(size, mtime, edges.head, edges.tail);
        }
      } catch {
        etag = '';
        smallFileData = null;
      }
    }
    const lastModified = mtime > 0 ? new Date(mtime * 1000).toUTCString() : '';
    if (etag) response.setHeader('ETag', etag);
    if (lastModified) response.setHeader('Last-Modified', lastModified);

    let start = 0;
    let end = size > 0 ? size - 1 : undefined;
    const rangeHeader = String(request.headers.range || '');
    const rangeMatch = /^bytes=(\d+)-(\d+)?$/i.exec(rangeHeader);
    // If-Range：只接受强 ETag；Last-Modified 只有秒级精度，同秒重写会碰撞，
    // 不能作为续传校验器（不匹配时忽略 Range，返回完整 200）。
    const ifRange = String(request.headers['if-range'] || '').trim();
    const ifRangeMatches = !ifRange || (etag !== '' && ifRange === etag);
    if (rangeMatch && size > 0 && ifRangeMatches) {
      start = Number(rangeMatch[1]);
      end = rangeMatch[2] != null ? Number(rangeMatch[2]) : size - 1;
      if (Number.isNaN(start) || start < 0 || start >= size) {
        response.status(416).setHeader('Content-Range', `bytes */${size}`).end();
        return;
      }
      end = Math.min(end, size - 1);
      response.status(206);
      response.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      response.setHeader('Content-Length', String(end - start + 1));
    } else if (size > 0) {
      response.setHeader('Content-Length', String(size));
    }

    // inline=1：供音频/视频/图片等内联预览（浏览器 <video>/<audio>/<img> 直接引用），
    // 用正确 Content-Type + inline 决定浏览器内联播放而非下载；仍复用 Range 流式读取。
    const inlineRequested = request.query.inline === '1' || request.query.inline === 'true';
    const inlineMime = inlineRequested ? resolveInlineMime(filename) : '';
    response.setHeader(
      'Content-Disposition',
      `${inlineMime ? 'inline' : 'attachment'}; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    response.setHeader('Content-Type', inlineMime || 'application/octet-stream');
    response.setHeader('Accept-Ranges', 'bytes');
    // 远端文件随时可能被改写，禁止浏览器/中间层启发式缓存，避免续传或重下时拿到旧内容。
    response.setHeader('Cache-Control', 'no-store');

    // 小文件直接用整读缓存响应，省掉第二次 open/read/close。
    if (smallFileData) {
      response.end(smallFileData.subarray(start, (end != null ? end : size - 1) + 1));
      return;
    }

    const readStream = createPipelinedReadStream(sftp, remotePath, {
      start,
      end: end != null ? end : undefined,
    });
    // 客户端断开时销毁 SFTP 读流，避免空转占用会话。
    request.on('close', () => {
      if (!response.writableEnded) {
        readStream.destroy();
      }
    });
    readStream.on('error', (error) => {
      if (!response.headersSent) {
        response.status(500).json(failure(error));
        return;
      }
      response.destroy(error);
    });
    readStream.pipe(response);
  } catch (error) {
    if (!response.headersSent) {
      response.status(500).json(failure(error));
    }
  }
});

function requireClientId(request) {
  // 两个头都认：SFTP 专用请求发 x-sftp-client-id，
  // 通用 request()（Agent 会话/附件等）发 x-ssh-client-id，语义相同。
  const clientId = request.get('x-sftp-client-id') || request.get('x-ssh-client-id');
  if (!clientId || clientId.length > 200) {
    throw new Error('Missing SFTP client identity');
  }
  return clientId;
}

/**
 * 下载接口的客户端标识解析：请求头优先，其次 URL 上的 clientId。
 *
 * handed-off 下载是浏览器下载管理器发起的顶层导航（<a download>），无法自定义请求头，
 * 只能把 clientId 拼在 query 上（见 sftp-transfer.cjs 的 startDownload）。
 * 该标识仅用于定位本客户端在服务端的 SFTP 会话，鉴权依旧依赖会话 Cookie，
 * 因此在 URL 上传递不会带来额外权限（能改 URL 的调用方本来也能自定义请求头）。
 */
function resolveClientId(request) {
  const header = request.get('x-sftp-client-id') || request.get('x-ssh-client-id');
  if (header && header.length <= 200) {
    return header;
  }
  const fromQuery = String(request.query?.clientId || '');
  if (fromQuery && fromQuery.length <= 200) {
    return fromQuery;
  }
  throw new Error('Missing SFTP client identity');
}

app.post('/api/sftp/transfers/upload', route((request) => {
  const clientId = requireClientId(request);
  return success(sftpTransfers.startUpload(clientId, request.body));
}));

app.post('/api/sftp/transfers/download', route((request) => {
  const clientId = requireClientId(request);
  return success(sftpTransfers.startDownload(clientId, request.body, '/api/sftp'));
}));

app.post('/api/sftp/transfers/cross-server', route((request) => {
  const clientId = requireClientId(request);
  return success(sftpTransfers.startCrossServerTransfer(clientId, request.body));
}));

app.get('/api/sftp/transfers', route((request) => {
  const clientId = requireClientId(request);
  return success(sftpTransfers.list(clientId, request.query.connectionId));
}));

app.post('/api/sftp/transfers/:taskId/conflict', route((request) => {
  const clientId = requireClientId(request);
  sftpTransfers.resolveConflict(clientId, { ...request.body, taskId: request.params.taskId });
  return success();
}));

app.post('/api/sftp/transfers/:taskId/cancel', route((request) => {
  const clientId = requireClientId(request);
  sftpTransfers.cancel(clientId, { taskId: request.params.taskId });
  return success();
}));

app.post('/api/sftp/transfers/:taskId/retry', route(async (request) => {
  const clientId = requireClientId(request);
  return success(await sftpTransfers.retry(clientId, { taskId: request.params.taskId }));
}));

app.post('/api/sftp/transfers/:taskId/pause', route((request) => {
  const clientId = requireClientId(request);
  return success(sftpTransfers.pause(clientId, { taskId: request.params.taskId }));
}));

app.post('/api/sftp/transfers/:taskId/resume', route(async (request) => {
  const clientId = requireClientId(request);
  return success(await sftpTransfers.resume(clientId, { taskId: request.params.taskId }));
}));

// 浏览器 FSA 流式下载把进度/终态回报给服务端，供重试与列表状态保持一致。
app.put('/api/sftp/transfers/:taskId/download-status', route((request) => {
  const clientId = requireClientId(request);
  return success(sftpTransfers.reportDownload(clientId, {
    ...request.body,
    taskId: request.params.taskId,
  }));
}));

app.delete('/api/sftp/transfers/:taskId', route(async (request) => {
  const clientId = requireClientId(request);
  await sftpTransfers.discard(clientId, { taskId: request.params.taskId });
  return success();
}));

app.put('/api/sftp/transfers/:taskId/content', async (request, response) => {
  try {
    const clientId = requireClientId(request);
    // 单次分片也可能较久：关闭 socket 空闲超时，避免传输中被掐断
    request.setTimeout?.(0);
    response.setTimeout?.(0);
    const snapshot = await sftpTransfers.upload(clientId, request.params.taskId, request);
    response.json(success({ task: snapshot }));
  } catch (error) {
    const status = error?.code === 'not-found'
      ? 404
      : error?.code === 'conflict'
        ? 409
        : 400;
    response.status(status).json(failure(error));
  }
});

app.get('/api/ai/providers', route(() => success({
  providers: readStore().aiProviders.map(providerToSummary),
})));
app.post('/api/ai/providers', route((request) => {
  updateStore((store) => {
    const next = request.body.provider;
    const existing = store.aiProviders.find((item) => item.id === next.id);
    const saved = {
      ...existing,
      ...next,
      apiKey: next.apiKey || existing?.apiKey,
    };
    store.aiProviders = [
      ...store.aiProviders
        .map((item) => (saved.isActive ? { ...item, isActive: false } : item))
        .filter((item) => item.id !== saved.id),
      saved,
    ];
  });
  return success();
}));
app.post('/api/ai/providers/:id/active', route((request) => {
  updateStore((store) => {
    store.aiProviders = store.aiProviders.map((provider) => ({
      ...provider,
      isActive: provider.id === request.params.id,
    }));
  });
  return success();
}));
app.delete('/api/ai/providers/:id', route((request) => {
  updateStore((store) => {
    store.aiProviders = store.aiProviders.filter((item) => item.id !== request.params.id);
  });
  return success();
}));
app.get('/api/ai/providers/:id/secret-status', route((request) => {
  const provider = readStore().aiProviders.find((item) => item.id === request.params.id);
  const apiKey = provider?.apiKey?.trim() || '';

  return success({
    providerId: request.params.id,
    hasApiKey: apiKey.length > 0,
    maskedApiKey: maskSecret(apiKey),
  });
}));
app.post('/api/ai/chat/stream', async (request, response) => {
  const { providerId, messages, options } = request.body;
  const requestId = options?.requestId;
  if (!requestId) {
    response.status(400).send('Missing AI request ID');
    return;
  }
  response.status(200);
  response.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders?.();
  let closed = false;
  response.on('close', () => {
    if (response.writableEnded) return;
    closed = true;
    activeAiRequests.get(requestId)?.abort();
  });
  const sendEvent = (event) => {
    if (!closed && !response.writableEnded) response.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  try {
    await streamChatWithProvider(getProvider(providerId), messages || [], requestId, sendEvent, options || {});
  } catch (error) {
    sendEvent({
      type: 'error',
      requestId: requestId || '',
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (!closed && !response.writableEnded) response.end();
});
app.post('/api/ai/chat', route(async (request) => {
  const { providerId, messages, options } = request.body;
  const provider = getProvider(providerId);

  return success(await chatWithProvider(provider, messages || [], options?.requestId, options || {}));
}));
app.post('/api/ai/test', route(async (request) => {
  const provider = request.body.provider;
  return success(await chatWithProvider(
    provider,
    [{
      role: 'user',
      content: '你好，请回复“连接成功”',
    }],
    `test-${Date.now()}`,
  ));
}));
app.post('/api/ai/cancel/:id', route((request) => {
  activeAiRequests.get(request.params.id)?.abort();
  activeAiRequests.delete(request.params.id);
  return success();
}));

app.post('/api/agent/:id/start', route(() => success()));
app.post('/api/agent/:id/stop', route((request) => success({
  canceled: cancelAgentExec(request.params.id, requestClientId(request)),
})));
app.post('/api/agent/:id/exec-await', route((request) => (
  runSshCommand(
    request.params.id,
    request.body.command || '',
    request.body.options,
    requestClientId(request),
  )
)));
app.post('/api/agent/:id/cancel-exec', route((request) => success({
  canceled: cancelAgentExec(request.params.id, requestClientId(request)),
})));
// 暂停：中止在途远端执行（前端本地暂停由 agent store 驱动）。
// 带 connectionId 时只掐断该连接，避免多标签页下误伤其它会话正在跑的 Agent 命令；
// 不带时保持旧行为：取消该客户端全部在途执行。
// 对应桌面端 agent_pause_task(connectionId?)。
app.post('/api/agent/pause', route((request) => {
  const connectionId = typeof request.body?.connectionId === 'string' ? request.body.connectionId : '';
  const clientId = requestClientId(request);
  return success({
    canceled: connectionId
      ? (cancelAgentExec(connectionId, clientId) ? 1 : 0)
      : cancelAgentExecsForClient(clientId),
  });
}));
app.get('/api/agent/tasks', route(() => success({ tasks: readStore().agentTasks })));
app.post('/api/agent/tasks', route((request) => {
  updateStore((store) => {
    const task = request.body.task;
    store.agentTasks = [
      task,
      ...store.agentTasks.filter((item) => item.id !== task.id),
    ].slice(0, 50);
  });
  return success();
}));
app.delete('/api/agent/tasks', route(() => {
  updateStore((store) => {
    store.agentTasks = [];
  });
  return success();
}));
app.delete('/api/agent/tasks/:id', route((request) => {
  updateStore((store) => {
    store.agentTasks = store.agentTasks.filter((item) => item.id !== request.params.id);
  });
  return success();
}));

/**
 * 静态资源缓存策略：
 * - index.html 每次重新获取（no-store）：保证部署后浏览器立即拿到最新入口，
 *   从而引用最新 hash 的构建产物，无需手动强刷；
 * - /assets/ 下带 hash 的构建产物永久缓存（immutable）：内容变化文件名必变，
 *   旧条目永不命中，避免重复下载；
 * - 其余资源（favicon 等非 hash 文件）协商缓存。
 */
app.use(express.static(STATIC_DIR, {
  etag: true,
  lastModified: true,
  setHeaders(response, filePath) {
    if (filePath.endsWith('.html')) {
      response.setHeader('Cache-Control', 'no-store');
    } else if (filePath.split(path.sep).includes('assets')) {
      response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      response.setHeader('Cache-Control', 'no-cache');
    }
  },
}));
app.use((request, response) => {
  // 未匹配的 /api/* 必须返回 JSON 404：否则会落到下面的 SPA 兜底，
  // 把 index.html 以 200 返回，前端 response.json() 抛 "Unexpected token '<'"，
  // 拼错路径或调用已移除的端点时极难定位。
  if (request.path.startsWith('/api/')) {
    response.status(404).json({
      success: false,
      error: `Unknown API endpoint: ${request.method} ${request.path}`,
      code: 'NOT_FOUND',
    });
    return;
  }
  response.setHeader('Cache-Control', 'no-store');
  response.sendFile(path.join(STATIC_DIR, 'index.html'));
});

const server = TLS_OPTIONS
  ? https.createServer(TLS_OPTIONS, app)
  : http.createServer(app);
// Node 默认 requestTimeout=300s：大文件经 SFTP 慢速落盘时，整包 PUT 会在 ~5 分钟被断开（3GB≈16%）。
// 0 表示禁用；可用 WEB_REQUEST_TIMEOUT_MS 覆盖（毫秒）。
const requestTimeoutMs = Number(process.env.WEB_REQUEST_TIMEOUT_MS ?? 0);
server.requestTimeout = Number.isFinite(requestTimeoutMs) ? Math.max(0, requestTimeoutMs) : 0;
server.headersTimeout = server.requestTimeout === 0
  ? 0
  : Math.max(server.requestTimeout + 60_000, 60_000);
server.timeout = 0;
// 手动处理升级，先校验会话 Cookie 再放行 WebSocket，防止未鉴权连接。
const wss = new WebSocketServer({ noServer: true });
const dockerWss = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  if (pathname !== '/api/events' && pathname !== '/api/docker-exec') {
    socket.destroy();
    return;
  }
  if (!auth.verifyUpgrade(request)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  if (pathname === '/api/docker-exec') {
    dockerWss.handleUpgrade(request, socket, head, (ws) => {
      dockerWss.emit('connection', ws, request);
    });
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request);
  });
});

// 容器内交互式 shell：独立 SSH 连接 + docker exec -it（PTY），与主终端会话互不影响。
dockerWss.on('connection', async (ws, request) => {
  const url = new URL(request.url, 'http://localhost');
  const connectionId = url.searchParams.get('connectionId') || '';
  const containerId = url.searchParams.get('containerId') || '';
  const shellParam = (url.searchParams.get('shell') || '').trim();
  const cols = Math.max(2, Math.min(1000, Number(url.searchParams.get('cols')) || 120));
  const rows = Math.max(2, Math.min(1000, Number(url.searchParams.get('rows')) || 32));
  const clientId = url.searchParams.get('clientId') || '';

  let client = null;
  let stream = null;
  let disposeTransport = null;
  let closed = false;

  const teardown = () => {
    if (closed) return;
    closed = true;
    try { stream?.end(); } catch { /* ignore */ }
    try { stream?.close(); } catch { /* ignore */ }
    try { client?.end(); } catch { /* ignore */ }
    try { disposeTransport?.(); } catch { /* ignore */ }
  };

  const fail = (message) => {
    try { ws.send(JSON.stringify({ type: 'docker-exec-error', payload: { message } })); } catch { /* ignore */ }
    teardown();
    try { ws.close(); } catch { /* ignore */ }
  };

  try {
    const store = readStore();
    const connection = (store.connections || []).find((item) => item.id === connectionId);
    if (!connection) {
      fail('Connection not found');
      return;
    }
    const transport = await openTransport({
      connection,
      clientId,
      createVerifier: (options) => hostTrust.createVerifier(options),
    });
    disposeTransport = transport.dispose;
    client = new Client();
    client.on('error', (error) => fail(error?.message || 'SSH error'));
    client.on('close', () => { teardown(); try { ws.close(); } catch { /* ignore */ } });
    client.on('ready', () => {
      // 显式传入 TERM：docker exec 默认不继承宿主的 TERM，缺了它 ls/彩色/补全都会退化。
      // 未指定 shell 时优先用 bash（-i 交互、-l 读 profile 拿到 alias 与补全），没有则退回 sh -i。
      const interactive =
        "if command -v bash >/dev/null 2>&1; then exec bash -il; else exec sh -i; fi";
      const command = shellParam
        ? `docker exec -it -e TERM=xterm-256color -e COLORTERM=truecolor -e LANG=C.UTF-8 ${quoteDockerArg(containerId)} ${quoteDockerArg(shellParam)}`
        : `docker exec -it -e TERM=xterm-256color -e COLORTERM=truecolor -e LANG=C.UTF-8 ${quoteDockerArg(containerId)} sh -c ${quoteDockerArg(interactive)}`;
      client.exec(command, { pty: { term: 'xterm-256color', cols, rows } }, (error, channel) => {
        if (error) {
          fail(error.message);
          return;
        }
        stream = channel;
        channel.on('data', (data) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'docker-exec-data', payload: { data: data.toString('utf8') } }));
        });
        channel.stderr?.on('data', (data) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'docker-exec-data', payload: { data: data.toString('utf8') } }));
        });
        channel.on('close', () => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'docker-exec-exit', payload: {} }));
          teardown();
          try { ws.close(); } catch { /* ignore */ }
        });
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'docker-exec-ready', payload: {} }));
      });
    });
    client.connect({
      host: connection.host,
      port: connection.port,
      username: connection.username,
      password: connection.password,
      privateKey: connection.privateKey,
      passphrase: connection.passphrase,
      keepaliveInterval: 10000,
      keepaliveCountMax: 3,
      readyTimeout: 20000,
      hostVerifier: hostTrust.createVerifier({ host: connection.host, port: connection.port, clientId }),
      sock: transport.sock || undefined,
    });

    ws.on('message', (raw) => {
      const text = raw.toString();
      try {
        const message = JSON.parse(text);
        if (message.type === 'resize' && stream) {
          const nextCols = Math.max(2, Math.min(1000, Number(message.cols) || cols));
          const nextRows = Math.max(2, Math.min(1000, Number(message.rows) || rows));
          stream.setWindow(nextRows, nextCols);
          return;
        }
      } catch {
        // 非 JSON：按原始键入处理
      }
      try { stream?.write(text); } catch { /* ignore */ }
    });
    ws.on('close', teardown);
    ws.on('error', teardown);
  } catch (error) {
    fail(error?.message || 'Failed to open container shell');
  }
});

wss.on('connection', (socket) => {
  sockets.add(socket);
  socket.on('message', (raw) => {
    // 改密后被撤销的旧连接：close 完成前可能仍有在途消息，一律忽略，禁止再操作 SSH。
    if (socket.revoked) {
      return;
    }
    try {
      const message = JSON.parse(raw.toString());
      if (message.type === 'sftp-identify') {
        if (typeof message.clientId !== 'string' || !message.clientId || message.clientId.length > 200) {
          throw new Error('Invalid SFTP client identity');
        }
        socket.clientId = message.clientId;
        // 独立的 SSH 客户端标识：每浏览器标签页一个，用于会话隔离
        if (typeof message.sshClientId === 'string' && message.sshClientId && message.sshClientId.length <= 200) {
          socket.sshClientId = message.sshClientId;
        } else {
          socket.sshClientId = message.clientId;
        }
        // 同 clientId 重连（网络瞬断自动恢复）：取消上一轮 WS 断开触发的延迟清理
        cancelSessionCleanup(socket.sshClientId);
      } else if (message.type === 'ssh-resize') {
        // 终端 resize 有序通道：与 ssh-write 同走 WS，替代乱序的 HTTP POST。
        // 首次 fit 会连发多次尺寸（RAF/50ms/200ms/ResizeObserver），HTTP 无顺序保证，
        // 旧尺寸后到会覆盖新尺寸且不再有后续 SIGWINCH → vim 按错误行列绘制，底部缺行。
        const cols = Math.max(2, Math.min(1000, Number(message.cols) || 0));
        const rows = Math.max(2, Math.min(1000, Number(message.rows) || 0));
        if (cols && rows) {
          applySessionResize(
            sessions.get(sessionKeyOf(
              message.connectionId,
              socket.sshClientId || socket.clientId || '',
            )),
            cols,
            rows,
          );
        }
      } else if (message.type === 'ssh-write') {
        // 终端输入热路径：与 HTTP /write 等价，但经 WS 保序低延迟
        const data = typeof message.data === 'string' ? message.data : '';
        if (data) {
          const session = sessions.get(sessionKeyOf(
            message.connectionId,
            socket.sshClientId || socket.clientId || '',
          ));
          if (!session) {
            // 会话完全不存在（网络/超时/服务端重启后已清理）：立即通知前端
            // 关闭并自动重连，避免 UI 停留在"已连接"但输入全部静默失败（假死）。
            socket.send(JSON.stringify({ type: 'ssh-close', payload: message.connectionId }));
          } else if (session.ready) {
            // 仅就绪后写入；连接握手期间的输入静默丢弃，绝不误发 ssh-close，
            // 否则会把"正在建立连接"误判为"会话已死"，触发重连风暴。
            session.stream.write(data);
          }
        }
      }
    } catch (error) {
      socket.send(JSON.stringify({ type: 'error', payload: failure(error) }));
    }
  });
  socket.on('close', () => {
    sockets.delete(socket);
    // 最后一个目标 socket 断开后，若该 client 的输出流因背压被暂停，需立即恢复，
    // 让后续输出继续进入 outputBuffer 供重连回放（否则会一直暂停到会话被清理）。
    maybeResumeBackpressured(socket.sshClientId || socket.clientId || '');
    // WS 断开 ≠ 用户意图断开：宽限期内同 clientId 重连可取消清理，
    // 真关闭标签/崩溃/断网后 20s 内释放 SSH 会话，避免幽灵 vim 占文件、连接泄漏。
    scheduleSessionCleanup(socket.sshClientId || socket.clientId || '');
  });
});

server.listen(PORT, HOST, () => {
  const scheme = TLS_OPTIONS ? 'https' : 'http';
  console.info(`AI SSH Client web server listening on ${scheme}://${HOST}:${PORT}`);
  if (!TLS_OPTIONS && HOST !== '127.0.0.1' && HOST !== 'localhost') {
    // 明确提示：非 HTTPS 访问时浏览器会拦截部分下载，避免误判为 SFTP 功能故障。
    console.warn(
      'Plain HTTP mode: browsers (Chrome) block "insecure downloads" (.pcap/.zip/...). '
      + 'Set WEB_TLS=1 for a self-signed HTTPS listener, or WEB_TLS_CERT/WEB_TLS_KEY for a real certificate.',
    );
  }
  // 提示登录方式；仍为默认密码时建议尽快修改。
  if (auth.isEnvManaged) {
    console.info('Web login: password provided via WEB_AUTH_PASSWORD.');
  } else if (auth.isUsingDefaultPassword()) {
    console.info('Web login: using default password "admin". Please change it in Settings after signing in.');
  } else {
    console.info('Web login: password authentication enabled.');
  }
});
