import { describe, expect, it } from 'vitest';
import {
  applyTerminalLsColorize,
  colorizeLsLine,
} from '../src/renderer/session/terminal/terminal-ls-colorize';
import {
  extractPromptDirFromLine,
  findTerminalPathLinks,
  resolveClickedTerminalPath,
  resolveHistoricalLineCwd,
} from '../src/renderer/session/terminal/terminal-path-links';

describe('terminal-ls-colorize', () => {
  it('对中文日期的 ls -l 普通文件行着色（权限与元数据降暗、配置/代码/报错扩展名补色）', () => {
    const jsonLine = '-rw-r--r--.  1 root root    2118 12月  7 04:40 pack.json';
    const colored = colorizeLsLine(jsonLine);
    expect(colored).toContain('\x1b[90m-rw-r--r--.\x1b[0m');
    expect(colored).toContain('\x1b[90m  1 root root\x1b[0m');
    expect(colored).toContain('\x1b[36mpack.json\x1b[0m');

    const errLine = '-rw-r--r--.  1 root root       0 12月  7 06:06 q4bench.err';
    const coloredErr = colorizeLsLine(errLine);
    expect(coloredErr).toContain('\x1b[90m0\x1b[0m');
    expect(coloredErr).toContain('\x1b[31mq4bench.err\x1b[0m');

    const suidLine = '-rwsr-xr-x.  1 root root   27832 12月  7 06:06 passwd';
    const coloredSuid = colorizeLsLine(suidLine);
    expect(coloredSuid).toContain('\x1b[33ms\x1b[90m');
  });

  it('大文件体积按 MB / 10MB / 100MB 分级高亮', () => {
    const line22m = '-rw-r--r--.  1 root root 23914165 4月  7 2026 archive.tar.gz';
    const colored = colorizeLsLine(line22m);
    expect(colored).toContain('\x1b[1;33m23914165\x1b[0m');
    expect(colored).toContain('\x1b[91marchive.tar.gz\x1b[0m');
  });

  it('保留远端 LS_COLORS 已经着色的文件名，不覆写原色', () => {
    const line = 'drwxr-xr-x.  4 root root     170 8月  20 05:55 \x1b[01;34mpoi_service\x1b[0m';
    const colored = colorizeLsLine(line);
    expect(colored).toContain('\x1b[01;34mpoi_service\x1b[0m');
    expect(colored).toContain('\x1b[34md\x1b[90mrwxr-xr-x.\x1b[0m');
  });

  it('全屏模式下不介入，非 ls -l 行原样返回', () => {
    const line = '-rw-r--r--.  1 root root    2118 12月  7 04:40 pack.json';
    expect(applyTerminalLsColorize(line, true)).toBe(line);
    expect(applyTerminalLsColorize('total 128\r\nhello world', false)).toBe('total 128\r\nhello world');
  });
});

describe('terminal-path-links', () => {
  it('识别 ls -l 行文件名并准确计算含中文日期的 1-based 列坐标', () => {
    const line = 'drwxr-xr-x.  4 root root     170 8月  20 05:55 poi_service';
    const links = findTerminalPathLinks(line);
    expect(links).toHaveLength(1);
    expect(links[0].path).toBe('poi_service');
    expect(links[0].isDirectory).toBe(true);
    // '8月' 里的 '月' 占 2 列，总前缀宽 = 前缀字符数 + 1
    const prefix = line.slice(0, line.indexOf('poi_service'));
    expect(links[0].startCol).toBe(prefix.length + 1 + 1);
    expect(links[0].endCol).toBe(links[0].startCol + 'poi_service'.length - 1);
  });

  it('识别普通日志中的绝对/相对路径并跳过 HTTP URL', () => {
    const line = 'Loaded /etc/nginx/nginx.conf and ./config.yaml from https://example.com/a/b';
    const links = findTerminalPathLinks(line);
    expect(links.map((item) => item.path)).toEqual(['/etc/nginx/nginx.conf', './config.yaml']);
  });

  it('正确拼接相对文件名与当前工作目录', () => {
    expect(resolveClickedTerminalPath('pack.json', '/home/zerui/conf')).toBe('/home/zerui/conf/pack.json');
    expect(resolveClickedTerminalPath('./server.go', '/root')).toBe('/root/server.go');
    expect(resolveClickedTerminalPath('/etc/hosts', '/root')).toBe('/etc/hosts');
  });

  it('从历史提示符还原祖先目录（点击上方历史 ll 输出不会错拼到当前更深目录）', () => {
    expect(extractPromptDirFromLine('[root@k8s-slave2 iot]# ll')).toBe('iot');
    expect(extractPromptDirFromLine('(base) [root@localhost ~]# ls')).toBe('~');
    expect(extractPromptDirFromLine('ubuntu@prod:/var/log/nginx$ ll')).toBe('/var/log/nginx');

    expect(resolveHistoricalLineCwd('iot', '/home/zerui/iot/log/iot-gateway-dahua'))
      .toBe('/home/zerui/iot');
    expect(resolveHistoricalLineCwd('log', '/home/zerui/iot/log/iot-gateway-dahua'))
      .toBe('/home/zerui/iot/log');
    expect(resolveHistoricalLineCwd('/var/log', '/home/zerui/iot'))
      .toBe('/var/log');
  });
});
