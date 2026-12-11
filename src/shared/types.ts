// SSH 独立密钥库记录
export interface SSHKeyRecord {
  id: string;
  name: string;
  algorithm: string;
  fingerprint: string;
  publicKey?: string;
  /** 仅保存/创建时传入，列表返回时脱敏不回传明文私钥。 */
  privateKey?: string;
  passphrase?: string;
  hasPassphrase?: boolean;
  createdAt: number;
}

// SSH 连接配置
export interface SSHConnection {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  password?: string;
  /** 引用独立密钥库中的密钥 ID；存在时优先于内联 privateKey。 */
  keyId?: string;
  privateKey?: string;
  passphrase?: string;
  /** 所属分组（文件夹）id；缺省表示未分组。 */
  groupId?: string;
  /** 自由标签，用于跨分组的筛选与归类。 */
  tags?: string[];
  /** 环境标识（生产/预发/开发/测试），用于视觉警示防误操作。 */
  envTag?: 'prod' | 'staging' | 'dev' | 'test';
  /** 代理：先经由该代理连到第一跳（有跳板机时是第一台，否则是目标主机）。 */
  proxy?: SshProxyConfig;
  /** 多级跳板机，按顺序逐跳建连；最后一跳之后连到目标主机。 */
  jumpHosts?: SshJumpHost[];
  /** 端口转发规则（本地转发 / 远程转发 / 动态 SOCKS5）。 */
  portForwards?: PortForwardRule[];
  /** 是否启用 SSH Agent 转发。 */
  agentForward?: boolean;
  /** 登录成功后自动执行的初始化命令（如 `cd /srv/app && ls`）。 */
  startupCommand?: string;
  /** 会话级环境变量（注入 PTY）。 */
  env?: Record<string, string>;
  /** 终端字符编码（默认 utf-8；可配 gbk / gb18030 / latin1 等）。 */
  encoding?: string;
}

export interface SshProxyConfig {
  type: 'http' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface SshJumpHost {
  /** 可选：直接引用已保存的连接作为跳板机（填写后自动复用该连接的主机/端口/凭据）。 */
  connectionId?: string;
  host: string;
  port: number;
  username: string;
  keyId?: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export type PortForwardType = 'local' | 'remote' | 'dynamic';

export interface PortForwardRule {
  id: string;
  type: PortForwardType;
  /** 备注名，便于区分多条规则。 */
  label?: string;
  /** local/dynamic：本地监听地址，默认 127.0.0.1；remote：远端监听地址，默认 127.0.0.1。 */
  bindHost?: string;
  /** local/dynamic：本地监听端口；remote：远端监听端口。 */
  bindPort: number;
  /** local：远端目标地址；remote：本地/网关侧目标地址。 */
  targetHost?: string;
  /** local：远端目标端口；remote：本地/网关侧目标端口。 */
  targetPort?: number;
}

// 键盘交互认证（2FA / OTP / PAM）提示事件
export interface SshKeyboardInteractivePrompt {
  requestId: string;
  connectionId: string;
  host: string;
  port: number;
  name: string;
  instructions: string;
  prompts: Array<{ prompt: string; echo: boolean }>;
}

// SFTP 目录书签
export interface SftpBookmark {
  id: string;
  connectionId: string;
  name: string;
  path: string;
  createdAt: number;
}

// 全局操作审计日志条目
export interface AuditLogEntry {
  ts: string;
  category: 'auth' | 'ssh' | 'sftp' | 'docker' | 'port-forward' | 'batch' | 'settings' | 'mcp';
  action: string;
  actor?: string;
  connectionId?: string;
  target?: string;
  outcome: 'ok' | 'error' | 'denied';
  detail?: string;
}

// Web 多用户与 RBAC 角色
export type WebUserRole = 'admin' | 'operator' | 'viewer';

export interface WebUserSummary {
  id: string;
  username: string;
  role: WebUserRole;
  /** 为空表示可访问全部连接；非空则限制为指定连接 ID 列表。 */
  allowedConnectionIds?: string[];
  totpEnabled: boolean;
  createdAt: number;
}

// 连接分组（文件夹）。parentId 预留嵌套能力，当前 UI 按平铺分组渲染。
export interface ConnectionGroup {
  id: string;
  name: string;
  parentId?: string;
  order?: number;
}

export interface HostTrustRecord {
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  trustedAt: number;
}

export type HostTrustPromptKind = 'firstConnect' | 'keyChanged';

export interface HostTrustPromptEvent {
  requestId: string;
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  kind: HostTrustPromptKind;
  previousAlgorithm?: string;
  previousFingerprint?: string;
}

export type AIProviderType = 'openai' | 'openai-compatible' | 'anthropic' | 'gemini' | 'ollama';

// AI 供应商配置
export interface AIProviderConfig {
  id: string;
  name: string;
  type: AIProviderType;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  isActive: boolean;
}

export interface AIProviderSecretInput {
  providerId: string;
  apiKey: string;
}

export interface AIProviderSummary extends Omit<AIProviderConfig, 'apiKey'> {
  hasApiKey: boolean;
  maskedApiKey?: string;
}

// 聊天消息
export interface MessageAttachment {
  id: string;
  name: string;
  type: string;
  size: number;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  /** 用户消息携带的附件（仅元数据，真实字节在服务端临时文件）。 */
  attachments?: MessageAttachment[];
}

// 命令建议
export interface CommandSuggestion {
  command: string;
  description: string;
  isDangerous: boolean;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  riskDescription?: string;
  /** 是否只读命令（不修改远端状态）；只读模式下只有这类命令可执行。 */
  readOnly?: boolean;
}

// 命令历史记录
export interface CommandHistoryItem {
  id: string;
  command: string;
  timestamp: number;
  connectionId: string;
  connectionName: string;
  host?: string;
  username?: string;
  executedBy: 'user' | 'ai';
  approved: boolean;
  cwd?: string; // 命令执行时的工作目录
}

export type SessionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'closed'
  | 'error';

export interface Session {
  id: string;
  connectionId: string;
  title: string;
  state: SessionStatus;
  isPinned?: boolean;
  scrollbackKey?: string;
  reconnectAttempts: number;
  lastActiveAt: number;
  lastError?: string;
  cwd?: string;
  restoredFromScrollback?: boolean;
}

export interface SessionScrollbackSnapshot {
  sessionId: string;
  connectionId: string;
  updatedAt: number;
  cwd?: string;
  content: string;
  title?: string;
}

export interface SessionPersistenceSettings {
  maxPersistedSessions: number;
  maxScrollbackBytesPerSession: number;
}

export interface CommandHistoryIndex {
  host: string;
  username: string;
  cwd: string;
  commands: CommandHistoryItem[];
}

// 快速命令分组
export interface QuickCommandGroup {
  id: string;
  name: string;
  color?: string;
}

// 快速命令
export interface QuickCommand {
  id: string;
  name: string;
  command: string;
  description?: string;
  groupId?: string;
  /** 点击时是否直接回车执行（默认 false，仅粘贴到终端）。 */
  autoExecute?: boolean;
}

// IPC 消息
export interface IPCMessage {
  type: string;
  payload?: any;
}

// SSH 会话状态
export interface SSHSessionState {
  connectionId: string;
  isConnected: boolean;
  isConnecting: boolean;
  reconnectAttempts: number;
  lastError?: string;
}

export type TerminalHighlightColor = 'danger' | 'warning' | 'success' | 'info' | 'accent';

export interface TerminalHighlightRule {
  id: string;
  pattern: string;
  color: TerminalHighlightColor;
  enabled: boolean;
  caseInsensitive?: boolean;
}

// 应用设置
export interface AppSettings {
  language: string;
  theme: 'dark' | 'light' | 'system';
  fontSize: number;
  fontFamily: string;
  keepaliveInterval: number;
  keepaliveCountMax: number;
  autoReconnect: boolean;
  maxReconnectAttempts: number;
  approveHighRisk?: boolean;
  approveMediumRisk?: boolean;
  rememberChoice?: boolean;
  showTerminalOutputPrompt?: boolean;
  terminalTheme?: string;
  /** xterm scrollback 行数 */
  terminalScrollback?: number;
  /** 光标样式：block / underline / bar */
  terminalCursorStyle?: 'block' | 'underline' | 'bar';
  /** 光标是否闪烁 */
  terminalCursorBlink?: boolean;
  /** 选中即复制 */
  terminalCopyOnSelect?: boolean;
  /** 客户端识别 Shell Integration OSC 序列 */
  terminalShellIntegration?: boolean;
  /** 启用 xterm WebGL 硬件加速渲染（大日志流更流畅） */
  terminalWebgl?: boolean;
  /** 启用终端关键词高亮着色 */
  terminalHighlightsEnabled?: boolean;
  /** 自定义终端关键词高亮规则 */
  terminalHighlightRules?: TerminalHighlightRule[];
  /** 启用 ZMODEM (rz/sz) 握手检测与 SFTP 透明桥接（默认开启） */
  terminalZmodem?: boolean;
  agentEnabled?: boolean;
  agentSemanticSummaryContextLength?: number;
  /** 只读模式：Agent 只允许执行不改动远端状态的命令。 */
  agentReadOnlyMode?: boolean;
  /**
   * Agent 权限模式（批次四）：ask=全部询问 / auto=自动放行低中风险、高危仍询问 /
   * full=全自动 / readonly=只读。设置后优先生效，未设置时回退旧的三个开关。
   */
  agentPermissionMode?: 'ask' | 'auto' | 'full' | 'readonly';
  /** 每轮拼给模型的上下文预算（字符数），超出部分折叠为摘要。 */
  agentContextBudgetChars?: number;
  /** 可选独立审核模型（AI Provider ID），对中高风险命令做二次自动评估。 */
  agentReviewerProviderId?: string;
  /** 单次任务允许的最大工具调用次数，默认 12。 */
  agentMaxToolCallsPerTurn?: number;
  /** 单次 AI 请求超时（秒），默认 120。 */
  agentRequestTimeoutSec?: number;
  /** 按连接 ID 配置的命令白名单（命中则跳过人工审批）。 */
  agentConnectionAllowlist?: Record<string, string[]>;
  /** 移动端/触摸屏底部虚拟快捷键栏开关（auto/on/off）。 */
  mobileKeyBarMode?: 'auto' | 'on' | 'off';
  maxPersistedSessions?: number;
  maxScrollbackBytesPerSession?: number;
  /** 文件管理面板是否常驻左侧显示（默认关闭，按需从顶栏切换）。 */
  fileManagerPersistent?: boolean;
}

// SFTP 文件信息
export interface SFTPFileInfo {
  name: string;
  path: string;
  size: number;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  mode: string;
  mtime: number;
  atime: number;
}

export type AgentState = 'idle' | 'thinking' | 'planning' | 'executing' | 'observing' | 'paused' | 'finished' | 'error';

export type ThinkingStepType = 'understanding' | 'planning' | 'command_generation' | 'execution' | 'observation' | 'decision' | 'complete';

export interface ThinkingStep {
  id: string;
  type: ThinkingStepType;
  title: string;
  content: string;
  timestamp: number;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
}

export interface AgentExecution {
  id: string;
  stepId: string;
  command: string;
  output: string;
  timestamp: number;
  success: boolean;
  /** 哨兵捕获到的远端退出码；null 表示未捕获（超时/断线/仅按提示符判定结束）。 */
  exitCode?: number | null;
  /** 命令下发时刻（本地时间），用于计算真实执行耗时。 */
  startedAt?: number;
  /** 命令结束时刻（本地时间）。 */
  completedAt?: number;
}

export interface AgentTask {
  id: string;
  conversationId?: string;
  /** 发起任务时绑定的 SSH 会话；终端内对话输出只投影到该会话。 */
  connectionId?: string;
  userInput: string;
  /** 随本次任务一起提交的附件（元数据）。 */
  attachments?: MessageAttachment[];
  state: AgentState;
  thinkingSteps: ThinkingStep[];
  executions: AgentExecution[];
  startTime: number;
  endTime?: number;
  error?: string;
  finishReason?: string;
  /** 本任务累计消耗的 token（provider 返回 usage 时才统计）。 */
  tokenUsage?: number;
}

export interface AgentConfig {
  enabled: boolean;
  semanticSummaryContextLength: number;
  approveHighRisk: boolean;
  approveMediumRisk: boolean;
  /** 只读模式：非只读命令一律不执行，并把原因回给模型换方案。 */
  readOnlyMode: boolean;
  /** 上下文预算（字符），超出折叠为摘要；默认 120000。 */
  contextBudgetChars: number;
  /** 可选独立审核模型 Provider ID。 */
  reviewerProviderId?: string;
  /** 单任务工具调用上限（默认 12）。 */
  maxToolCallsPerTurn?: number;
  /** 单次 AI 请求超时秒数（默认 120）。 */
  requestTimeoutSec?: number;
  /** 按连接 ID 的命令白名单。 */
  connectionAllowlist?: Record<string, string[]>;
}

export interface PendingApproval {
  command: string;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  /** write_file 等结构化工具审批时携带的原始工具调用。 */
  toolCall?: { id: string; name: string; arguments: string };
}

export type AgentDecision = 'execute' | 'finish' | 'ask';

export interface AgentThought {
  reasoning: string;
  observation?: string;
}

export interface AgentResponse {
  thought: AgentThought;
  decision: AgentDecision;
  command?: string;
  finishReason?: string;
  question?: string;
}

// ---------------------------------------------------------------------------
// MCP 服务端策略（data/mcp-policy.json）
// ---------------------------------------------------------------------------

/** read-only：只允许列目录/读文件；exec：额外允许 ssh_exec。 */
export type McpPolicyMode = 'read-only' | 'exec';

export interface McpPolicyLimits {
  maxOutputBytes: number;
  execTimeoutMs: number;
  maxCommandChars: number;
  maxReadBytes: number;
  maxTransferBytes?: number;
}

export interface McpPolicyConfig {
  defaultMode: McpPolicyMode;
  trustOnFirstUse: boolean;
  /** 是否允许 MCP 通过 sftp_write_text / sftp_upload 写入或上传远端文件（默认 false）。 */
  allowWrite?: boolean;
  /** 限制 sftp_upload / sftp_download 使用 local_path 时可访问的本机目录白名单（留空表示不额外限制，但仍始终禁止访问数据目录）。 */
  localRoots?: string[];
  /** 按连接 id（或唯一名称）覆盖默认模式。 */
  connections: Record<string, McpPolicyMode>;
  /** 按连接限制 SFTP 允许访问的根目录前缀列表（留空表示不额外限制）。 */
  connectionRoots?: Record<string, string[]>;
  /** 按连接限制允许执行的命令前缀白名单（留空表示不额外限制）。 */
  connectionCommandPrefixes?: Record<string, string[]>;
  commands: {
    /** 追加到内置黑名单的正则（只收紧，不放松）。 */
    deny: string[];
    /** 精确匹配整条命令的例外，用于放行被内置规则拦下但确实需要的命令。 */
    exceptions: string[];
  };
  limits: McpPolicyLimits;
  audit: { enabled: boolean };
}

export interface McpPolicyConnection {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
}

export interface McpConfigSnapshot {
  policy: McpPolicyConfig;
  defaults: McpPolicyConfig;
  /** data/mcp-policy.json 的绝对路径。 */
  path: string;
  exists: boolean;
  connections: McpPolicyConnection[];
  /** 已设置、会覆盖策略文件的环境变量名。 */
  envOverrides: string[];
}

export interface McpConfigSaveResult {
  policy: McpPolicyConfig;
  path: string;
  exists: boolean;
}
