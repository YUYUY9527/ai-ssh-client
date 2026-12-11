/**
 * MCP 工具定义（stdio 与 Streamable HTTP 共用）。
 *
 * 只负责把 services 包装成 MCP server，不关心传输层：
 * - `index.mjs` 用 StdioServerTransport 起本地进程；
 * - `http.mjs` 由 Web 网关按请求创建 stateless transport。
 * 两份入口共用这里的工具注册，避免工具名单在两条通道上漂移。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createRequire } from 'node:module';
import { z } from 'zod';

const require = createRequire(import.meta.url);
const packageJson = require('../../package.json');

/** 成功结果统一带上 ok:true，失败结果带 ok:false 与错误码，便于 agent 判断。 */
function ok(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: true, ...data }) }],
  };
}

function fail(error) {
  return {
    isError: true,
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: false,
        error: {
          message: error instanceof Error ? error.message : String(error),
          code: error?.code || 'mcp-error',
        },
      }),
    }],
  };
}

async function run(action) {
  try {
    return ok(await action());
  } catch (error) {
    return fail(error);
  }
}

const connectionIdSchema = z.string().min(1).describe(
  '已保存连接的 id（也可用唯一名称）。先用 list_connections 查询，不要猜。',
);

const readOnlyAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

/**
 * 创建 MCP server 实例。
 * @param {object} services 由 services.cjs 的 createServices() 返回的工具层
 */
export function createAiSshMcpServer(services) {
  const server = new McpServer({
    name: 'ai-ssh-client',
    version: packageJson.version,
  });

  server.registerTool('list_connections', {
    title: '列出已保存的 SSH 连接',
    description:
      '列出 AI SSH Client 里已保存的连接：id、名称、主机、端口、用户名、认证方式、主机指纹是否已信任、执行/写入权限与目录约束。'
      + '不返回任何密码/私钥。支持按 query 关键字筛选；MCP 只允许使用这些已保存的连接，不能临时指定新主机。',
    inputSchema: {
      query: z.string().optional().describe('可选筛选关键字（按 id、名称、主机或用户名大小写不敏感子串过滤）'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async (args) => run(() => services.listConnections(args)));

  server.registerTool('get_server_info', {
    title: '查看 MCP 服务状态',
    description:
      '返回 MCP 服务版本、读取的数据目录、当前策略（命令执行/文件写入是否开启、传输与读取上限、本机目录约束）和审计日志位置。'
      + '当工具因权限或策略被拒时，可先调用它确认原因。',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => run(() => services.getServerInfo()));

  server.registerTool('test_connection', {
    title: '测试 SSH 连接',
    description:
      '用已保存的凭据建立 SSH 连接并执行固定探测命令 echo，返回延迟、主机指纹及当前连接的权限模式。'
      + '用于在读取文件或执行命令前确认连接可用；主机指纹未信任时会失败并说明原因。',
    inputSchema: {
      connection_id: connectionIdSchema,
    },
    annotations: { ...readOnlyAnnotations, openWorldHint: true },
  }, async ({ connection_id: connectionId }) => run(
    () => services.testConnection({ connection_id: connectionId }),
  ));

  server.registerTool('ssh_exec', {
    title: '执行远程命令',
    description:
      '在已保存连接上执行一条非交互命令（SSH exec 通道，不分配 PTY），返回 stdout、stderr、exitCode、耗时。'
      + '默认只读，需在 Web 设置 → MCP 中为默认或目标连接开启 exec（或设 MCP_ALLOW_EXEC=1）。'
      + '支持通过 cwd 指定工作目录（无需手写 cd）；rm -rf /、关机、分区、写块设备、curl|sh 等破坏性命令会被策略拦截。'
      + '不要用交互式 sudo 或全屏程序；长任务请加 timeout 并拆小。',
    inputSchema: {
      connection_id: connectionIdSchema,
      command: z.string().min(1).max(65536).describe('要执行的 shell 命令，建议幂等、可重复执行'),
      cwd: z.string().min(1).optional().describe('可选的远端工作目录（会先校验目录白名单再安全切换）'),
      timeout_ms: z.number().int().min(1000).max(300000).optional().describe(
        '超时毫秒数，默认 30000，最大 300000',
      ),
      max_output_bytes: z.number().int().min(1024).max(4194304).optional().describe(
        '单次输出字节上限（受服务端 limits.maxOutputBytes 约束）',
      ),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  }, async (args) => run(() => services.execCommand(args)));

  server.registerTool('sftp_list', {
    title: '列出远端目录',
    description:
      '通过 SFTP 列出远端目录内容（名称、类型、大小、权限、修改时间），自动跳过 . 与 ..。'
      + '支持 filter（子串或 */? 通配符）、include_hidden 和 limit；最多返回 1000 项，超出时 truncated=true。',
    inputSchema: {
      connection_id: connectionIdSchema,
      path: z.string().optional().describe('远端目录路径，例如 ~、/var/log；默认 .'),
      filter: z.string().optional().describe('可选名称过滤（大小写不敏感子串，含 * 或 ? 时按通配符匹配）'),
      include_hidden: z.boolean().optional().describe('是否包含以 . 开头的隐藏文件，默认 true'),
      limit: z.number().int().min(1).max(1000).optional().describe('最多返回条数（1–1000，默认 1000）'),
    },
    annotations: readOnlyAnnotations,
  }, async (args) => run(() => services.listDirectory(args)));

  server.registerTool('sftp_stat', {
    title: '查看远端文件信息',
    description:
      '通过 SFTP 获取单个路径的类型、大小、权限、mtime、uid/gid，不读取内容。'
      + '支持 follow_symlinks=false 查看符号链接本身的属性。',
    inputSchema: {
      connection_id: connectionIdSchema,
      path: z.string().min(1).describe('远端文件或目录路径，支持 ~'),
      follow_symlinks: z.boolean().optional().describe('是否跟随符号链接（默认 true；false 使用 lstat）'),
    },
    annotations: readOnlyAnnotations,
  }, async (args) => run(() => services.statPath(args)));

  server.registerTool('sftp_read_text', {
    title: '读取远端文本文件',
    description:
      '通过 SFTP 读取远端 UTF-8 文本文件（日志、配置等）。'
      + '默认上限 256KB；支持 start_line/end_line 按行范围读取，或 tail_lines 高效读取大日志末尾 N 行（自动定位文件尾部）。'
      + '二进制文件请改用 sftp_download。这是只读操作，不会修改远端文件。',
    inputSchema: {
      connection_id: connectionIdSchema,
      path: z.string().min(1).describe('远端文本文件路径，支持 ~'),
      max_bytes: z.number().int().min(1024).max(1048576).optional().describe(
        '最多读取的字节数，默认 262144，最大 1048576（受服务端 limits.maxReadBytes 约束）',
      ),
      start_line: z.number().int().min(1).optional().describe('起始行号（从 1 开始，含）；不能与 tail_lines 同用'),
      end_line: z.number().int().min(1).optional().describe('结束行号（从 1 开始，含）；不能与 tail_lines 同用'),
      tail_lines: z.number().int().min(1).max(5000).optional().describe(
        '仅读取末尾 N 行（适合大日志文件，超过 max_bytes 时自动从文件尾部截取读取）',
      ),
    },
    annotations: readOnlyAnnotations,
  }, async (args) => run(() => services.readFile(args)));

  server.registerTool('sftp_write_text', {
    title: '写入远端文本文件',
    description:
      '通过 SFTP 写入远端 UTF-8 文本文件。默认关闭，需在 MCP 策略开启 allowWrite（或 MCP_ALLOW_WRITE=1）。'
      + '支持 dry_run=true 仅返回 unified diff 预览而不落盘、overwrite=false 防止误覆盖、create_dirs=true 自动建父目录、mode 设置权限。',
    inputSchema: {
      connection_id: connectionIdSchema,
      path: z.string().min(1).describe('远端文本文件路径，支持 ~'),
      content: z.string().describe('完整的新文件内容（UTF-8）'),
      dry_run: z.boolean().optional().describe('设为 true 仅返回 diff 预览，不落盘'),
      overwrite: z.boolean().optional().describe('目标已存在时是否允许覆盖，默认 true；设为 false 可防误覆盖'),
      create_dirs: z.boolean().optional().describe('父目录不存在时是否递归创建，默认 false'),
      mode: z.string().optional().describe('可选八进制权限，例如 "644" 或 "755"'),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  }, async (args) => run(() => services.writeFile(args)));

  server.registerTool('sftp_upload', {
    title: '上传文件到远端',
    description:
      '通过 SFTP 上传文件到远端（支持二进制与大文件并发流水上传），返回字节数、SHA-256 校验和与耗时。'
      + '需开启 allowWrite（或 MCP_ALLOW_WRITE=1）并受连接目录白名单与本机 localRoots 约束。'
      + 'local_path（流式读取本机文件，默认上限 512MB，可在 Web 设置 → MCP 调至最高 10GB）与 content_base64（内联 Base64，上限 4MB，适合远程 HTTP 客户端）二选一。'
      + '默认 overwrite=false 防止误覆盖。',
    inputSchema: {
      connection_id: connectionIdSchema,
      remote_path: z.string().min(1).describe('远端目标文件路径（使用 local_path 时以 "/" 结尾可自动拼接本地文件名）'),
      local_path: z.string().min(1).optional().describe('本机源文件路径（流式上传，与 content_base64 二选一）'),
      content_base64: z.string().optional().describe('Base64 编码的文件内容（与 local_path 二选一，上限 4MB）'),
      overwrite: z.boolean().optional().describe('远端文件已存在时是否覆盖，默认 false'),
      create_dirs: z.boolean().optional().describe('远端父目录不存在时是否递归创建，默认 false'),
      mode: z.string().optional().describe('上传后设置的八进制权限，例如 "644" 或 "755"'),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  }, async (args) => run(() => services.uploadFile(args)));

  server.registerTool('sftp_download', {
    title: '从远端下载文件',
    description:
      '通过 SFTP 下载远端文件（支持二进制与大文件并发流水下载），返回字节数、SHA-256 校验和与耗时。'
      + '传入 local_path 时流式下载并原子落盘到本机（默认上限 512MB，可在 Web 设置 → MCP 调至最高 10GB，默认 overwrite=false 防误覆盖）；'
      + '不传 local_path 时直接返回 contentBase64（内联上限 4MB，适合远程 HTTP 客户端）。受远端目录白名单与本机 localRoots 约束。',
    inputSchema: {
      connection_id: connectionIdSchema,
      remote_path: z.string().min(1).describe('远端源文件路径，支持 ~'),
      local_path: z.string().min(1).optional().describe(
        '可选本机目标文件路径（传已有目录或以路径分隔符结尾时自动拼接远端文件名；省略时返回 contentBase64）',
      ),
      overwrite: z.boolean().optional().describe('下载到 local_path 时若本机文件已存在是否覆盖，默认 false'),
      create_dirs: z.boolean().optional().describe('下载到 local_path 时父目录不存在是否自动创建，默认 true'),
      max_bytes: z.number().int().min(1024).optional().describe(
        '可选最大下载字节数（受服务端 limits.maxTransferBytes 约束；不传 local_path 时额外受 4MB 内联上限约束）',
      ),
    },
    annotations: readOnlyAnnotations,
  }, async (args) => run(() => services.downloadFile(args)));

  return server;
}
