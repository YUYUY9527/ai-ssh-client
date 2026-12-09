/**
 * 通过独立 SSH exec 旁路通道静默探测当前交互式 shell 的真实 PWD，
 * 供终端 Ctrl/Cmd+点击路径与右键打开 SFTP 使用。
 *
 * 注意：绝不向交互 PTY（session.stream）写入探测命令，避免终端多切出一行提示符、
 * 回显噪声或破坏用户未提交的半行输入。
 */

const PWD_TOKEN_RE = /__AIS_PWD_[A-Za-z0-9]+__/g;
const PWD_RESULT_RE = /__AIS_PWD_[A-Za-z0-9]+__:([^\r\n]+)/;
const PWD_COMMAND_RE = /stty -echo 2>\/dev\/null; printf[^\r\n]*/g;

/** 生成一次性探测 token。 */
function makePwdProbeToken() {
  return `__AIS_PWD_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}__`;
}

/** 从广播文本中剔除探测命令与结果行，避免污染终端画面（保留兼容）。 */
function stripPwdProbeArtifacts(text) {
  if (!text || !text.includes('__AIS_PWD_')) {
    // 无 token 时仍可能只回显了 stty 行
    if (text && /stty -echo 2>\/dev\/null; printf/.test(text)) {
      return text
        .replace(PWD_COMMAND_RE, '')
        .replace(/\r\n?\r\n?/g, '\r\n');
    }
    return text;
  }

  return text
    .replace(PWD_RESULT_RE, '')
    .replace(PWD_COMMAND_RE, '')
    .replace(PWD_TOKEN_RE, '')
    // 清理探测留下的空行噪声
    .replace(/(?:\r?\n){3,}/g, '\r\n\r\n');
}

/**
 * 构造旁路 exec 探测脚本（纯 POSIX sh，不含单引号，兼容 bash/zsh/dash/ash/fish/csh 登录 shell）：
 * 利用同一 SSH 连接下 sshd 同时 fork 交互 shell 与 exec 通道的同父进程特性（同 PPID），
 * 在 Linux 上零 fork 扫描 /proc/<pid>/stat 找到带 TTY 的兄弟 shell 及其前台进程组 tpgid，
 * 读取 /proc/<pid>/cwd；在 macOS/BSD 上回退 ps + lsof。
 */
function buildSidebandPwdProbeCommand(token) {
  const script = [
    `tok="${token}"`,
    'if [ -d /proc/$$ ]; then',
    '  find_tty_child() {',
    '    tp="$1"',
    '    for f in /proc/[0-9]*/stat; do',
    '      pid=${f#/proc/}; pid=${pid%/stat}',
    '      [ "$pid" = "$$" ] || [ "$pid" = "$p" ] && continue',
    '      IFS= read -r line < "$f" 2>/dev/null || continue',
    '      rest=${line##*) }',
    '      set -- $rest',
    '      if [ "$2" = "$tp" ] && [ "${5:-0}" != "0" ]; then',
    '        s=$pid; tg=${6:-}; return 0',
    '      fi',
    '    done',
    '    return 1',
    '  }',
    '  p=""',
    '  if IFS= read -r line < "/proc/$$/stat" 2>/dev/null; then',
    '    rest=${line##*) }; set -- $rest; p=$2',
    '  fi',
    '  [ -z "$p" ] && p=$PPID',
    '  s=""; tg=""',
    '  if ! find_tty_child "$p"; then',
    '    if IFS= read -r line < "/proc/$p/stat" 2>/dev/null; then',
    '      rest=${line##*) }; set -- $rest; gp=$2',
    '      [ -n "$gp" ] && [ "$gp" != "0" ] && [ "$gp" != "1" ] && find_tty_child "$gp"',
    '    fi',
    '  fi',
    '  for cand in "$tg" "$s"; do',
    '    [ -z "$cand" ] || [ "$cand" = "-1" ] || [ "$cand" = "0" ] && continue',
    '    c=$(readlink "/proc/$cand/cwd" 2>/dev/null || (cd -P "/proc/$cand/cwd" 2>/dev/null && pwd))',
    '    if [ -n "$c" ]; then printf "%s:%s\\n" "$tok" "$c"; exit 0; fi',
    '  done',
    'else',
    '  p=$PPID',
    '  gp=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d " ")',
    '  for parent in "$p" "$gp"; do',
    '    [ -z "$parent" ] || [ "$parent" = "0" ] || [ "$parent" = "1" ] && continue',
    '    s=$(ps -ax -o pid=,ppid=,tty= 2>/dev/null | while read -r pid ppid tty; do',
    '      [ "$pid" = "$$" ] || [ "$pid" = "$p" ] && continue',
    '      if [ "$ppid" = "$parent" ] && [ -n "$tty" ] && [ "$tty" != "?" ] && [ "$tty" != "??" ] && [ "$tty" != "-" ]; then',
    '        printf "%s\\n" "$pid"; break',
    '      fi',
    '    done)',
    '    if [ -n "$s" ]; then',
    '      c=$(lsof -a -p "$s" -d cwd -Fn 2>/dev/null | sed -n "s/^n//p" | head -n 1)',
    '      if [ -n "$c" ]; then printf "%s:%s\\n" "$tok" "$c"; exit 0; fi',
    '    fi',
    '  done',
    'fi',
  ].join('\n');

  return `sh -c '${script}'`;
}

/**
 * 通过独立 SSH exec 通道静默探测交互 shell 的真实 PWD（不向 PTY 写入任何字符）。
 * 若远端不支持旁路探测（如受限环境/无 /proc 与 lsof），静默返回空串交由前端回退本地解析。
 * @returns {Promise<string>} 绝对路径，无法探测时返回 ''
 */
function probeInteractivePwd(session, options = {}) {
  const timeoutMs = Number(options.timeoutMs || 2500);

  return new Promise((resolve, reject) => {
    const client = session?.client;
    if (!client || typeof client.exec !== 'function' || !session.ready) {
      reject(new Error('SSH session is not connected'));
      return;
    }

    const token = makePwdProbeToken();
    const resultRe = new RegExp(
      `${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:([^\\r\\n]+)`,
    );
    const command = buildSidebandPwdProbeCommand(token);

    let stdout = '';
    let settled = false;
    let execStream = null;

    const finish = (cwd) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (execStream) {
        try {
          execStream.removeAllListeners();
          execStream.close?.();
        } catch {
          // ignore
        }
      }
      resolve(cwd);
    };

    const parseOutput = () => {
      const match = stdout.match(resultRe);
      if (!match) return '';
      const cwd = String(match[1] || '').trim();
      return cwd.startsWith('/') ? cwd : '';
    };

    const timer = setTimeout(() => {
      finish(parseOutput());
    }, timeoutMs);

    try {
      client.exec(command, (error, stream) => {
        if (settled) {
          try {
            stream?.close?.();
          } catch {
            // ignore
          }
          return;
        }
        if (error || !stream) {
          finish('');
          return;
        }
        execStream = stream;
        stream.on('data', (chunk) => {
          stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          if (stdout.length > 8192) {
            stdout = stdout.slice(-8192);
          }
          const found = parseOutput();
          if (found) {
            finish(found);
          }
        });
        stream.stderr?.on('data', () => {
          // 排空 stderr，避免阻塞通道关闭
        });
        stream.on('close', () => {
          finish(parseOutput());
        });
        stream.on('error', () => {
          finish(parseOutput());
        });
      });
    } catch {
      finish('');
    }
  });
}

module.exports = {
  buildSidebandPwdProbeCommand,
  makePwdProbeToken,
  probeInteractivePwd,
  stripPwdProbeArtifacts,
};
