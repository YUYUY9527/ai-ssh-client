import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  quoteArg,
  parseContainerLines,
  listContainers,
  inspectContainer,
  containerAction,
  updateContainer,
  recreateContainer,
  removeContainer,
  pruneDocker,
  containerLogs,
  openContainerLogStream,
} = require('../server/docker-manager.cjs');

function fakeClient(handler: (command: string) => { stdout?: string; stderr?: string; code: number }) {
  return {
    exec(command: string, callback: (error: Error | null, stream: any) => void) {
      const stream: any = new EventEmitter();
      stream.stderr = new EventEmitter();
      const result = handler(command);
      setImmediate(() => {
        if (result.stdout) stream.emit('data', Buffer.from(result.stdout));
        if (result.stderr) stream.stderr.emit('data', Buffer.from(result.stderr));
        stream.emit('close', result.code);
      });
      callback(null, stream);
    },
  };
}

describe('docker-manager', () => {
  it('quoteArg 做 POSIX 单引号转义，防注入', () => {
    expect(quoteArg('web-1')).toBe("'web-1'");
    expect(quoteArg("a'b; rm -rf /")).toBe("'a'\\''b; rm -rf /'");
  });

  it('容器 id 只引用一次，不会被二次加引号', async () => {
    const commands: string[] = [];
    const client = fakeClient((command) => {
      commands.push(command);
      if (command.startsWith('docker inspect')) return { stdout: JSON.stringify([{ Id: 'cid', Name: '/web', State: { Running: true }, Config: { Image: 'nginx' }, NetworkSettings: { Networks: {} } }]), code: 0 };
      if (command.startsWith('docker logs')) return { stdout: 'ok\n', code: 0 };
      if (command.startsWith('docker stop')) return { stdout: 'cid\n', code: 0 };
      return { code: 0 };
    });
    await inspectContainer(client, 'cid');
    await containerLogs(client, 'cid', 5);
    await containerAction(client, 'cid', 'stop');
    expect(commands.some((command) => command.includes("'cid'"))).toBe(false);
    expect(commands.some((command) => command.includes('docker inspect cid'))).toBe(true);
    expect(commands.some((command) => command.includes('docker logs --tail 5 --timestamps cid'))).toBe(true);
    expect(commands.some((command) => command.includes('docker stop cid'))).toBe(true);
  });

  it('parseContainerLines 解析逐行 JSON 并忽略无效行', () => {
    const output = [
      JSON.stringify({ ID: 'abc', Names: 'web', Image: 'nginx:latest', State: 'running', Status: 'Up 2 hours', Ports: '0.0.0.0:80->80/tcp' }),
      'docker: some noise',
      JSON.stringify({ ID: 'def', Names: 'db', Image: 'postgres:16', State: 'exited', Status: 'Exited (0)', Ports: '' }),
    ].join('\n');
    const list = parseContainerLines(output);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ id: 'abc', name: 'web', image: 'nginx:latest', state: 'running' });
    expect(list[1].name).toBe('db');
  });

  it('listContainers 先探版本再拉列表', async () => {
    const commands: string[] = [];
    const client = fakeClient((command) => {
      commands.push(command);
      if (command.includes('version')) return { stdout: '24.0.7\n', code: 0 };
      if (command.includes('ps -a')) return { stdout: JSON.stringify({ ID: 'x', Names: 'web', Image: 'nginx', State: 'running' }), code: 0 };
      return { code: 1 };
    });
    const result = await listContainers(client);
    expect(result.available).toBe(true);
    expect(result.version).toBe('24.0.7');
    expect(result.containers).toHaveLength(1);
    // 含空格的格式串必须被引号包住，否则 docker 会把它拆成位置参数报 “accepts no arguments”。
    expect(commands.some((command) => command.includes("'{{json .}}'"))).toBe(true);
  });

  it('docker 不可用时返回 available=false 与错误信息', async () => {
    const client = fakeClient(() => ({ stderr: 'bash: docker: command not found', code: 127 }));
    const result = await listContainers(client);
    expect(result.available).toBe(false);
    expect(result.containers).toEqual([]);
    expect(result.error).toContain('docker');
  });

  it('inspectContainer 归一化详情', async () => {
    const payload = [{
      Id: 'cid',
      Name: '/web',
      Config: { Image: 'nginx', Cmd: ['nginx', '-g', 'daemon off;'], Env: ['A=1'] },
      State: { Status: 'running', Running: true, ExitCode: 0, StartedAt: '2026-01-01T00:00:00Z' },
      RestartCount: 3,
      Platform: 'linux',
      NetworkSettings: { Ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }] }, Networks: { bridge: {} } },
      Mounts: [{ Type: 'bind', Source: '/srv', Destination: '/data', Mode: '', RW: true }],
    }];
    const client = fakeClient(() => ({ stdout: JSON.stringify(payload), code: 0 }));
    const detail = await inspectContainer(client, 'cid');
    expect(detail.name).toBe('web');
    expect(detail.running).toBe(true);
    expect(detail.command).toBe('nginx -g daemon off;');
    expect(detail.ports[0]).toEqual({ container: '80/tcp', host: '0.0.0.0:8080' });
    expect(detail.networks).toEqual(['bridge']);
  });

  it('containerAction 拒绝未知动作并透传错误', async () => {
    const client = fakeClient(() => ({ code: 0 }));
    await expect(containerAction(client, 'cid', 'explode')).rejects.toThrow(/Unsupported/);
    const failing = fakeClient(() => ({ stderr: 'No such container', code: 1 }));
    await expect(containerAction(failing, 'cid', 'stop')).rejects.toThrow(/No such container/);
  });

  it('containerLogs 合并 stdout/stderr', async () => {
    const client = fakeClient((command) => {
      if (command.includes('logs')) return { stdout: 'line1\n', stderr: 'errline\n', code: 0 };
      return { code: 1 };
    });
    const result = await containerLogs(client, 'cid', 10);
    expect(result.logs).toContain('line1');
    expect(result.logs).toContain('errline');
  });

  it('openContainerLogStream 用 docker logs -f 并把增量与关闭事件转发出去', () => {
    const events: string[] = [];
    let capturedCommand = '';
    const channel: any = new EventEmitter();
    channel.stderr = new EventEmitter();
    channel.close = () => events.push('closed');
    const client: any = {
      exec(command: string, callback: (error: Error | null, stream: any) => void) {
        capturedCommand = command;
        setImmediate(() => callback(null, channel));
        const stream: any = new EventEmitter();
        stream.close = () => events.push('stream-closed');
        return stream;
      },
    };
    const handle = openContainerLogStream(client, 'cid', 5, {
      onData: (text: string) => events.push(`data:${text}`),
      onClose: () => events.push('end'),
    });
    return new Promise<void>((resolve) => {
      setImmediate(() => {
        channel.emit('data', Buffer.from('hello\n'));
        channel.emit('close');
        handle.close();
        expect(capturedCommand).toBe('docker logs -f --tail 5 --timestamps cid');
        expect(events).toContain('data:hello\n');
        expect(events).toContain('end');
        resolve();
      });
    });
  });

  it('parseContainerLines 解析 compose 项目/服务标签', () => {
    const output = JSON.stringify({
      ID: 'abc', Names: 'web', Image: 'nginx', State: 'running',
      Labels: 'com.docker.compose.project=shop,com.docker.compose.service=web,other=1',
    });
    const list = parseContainerLines(output);
    expect(list[0]).toMatchObject({ composeProject: 'shop', composeService: 'web' });
  });

  it('updateContainer 对 compose 容器执行 pull + up -d', async () => {
    const commands: string[] = [];
    const client = fakeClient((command) => {
      commands.push(command);
      if (command.includes('Config.Labels')) {
        return {
          stdout: JSON.stringify({
            'com.docker.compose.project': 'shop',
            'com.docker.compose.service': 'web',
            'com.docker.compose.project.working_dir': '/srv/shop',
            'com.docker.compose.project.config_files': '/srv/shop/docker-compose.yml',
          }),
          code: 0,
        };
      }
      if (command.includes('compose') && command.includes(' pull ')) return { stdout: 'pulled\n', code: 0 };
      if (command.includes('compose') && command.includes(' up -d ')) return { stdout: 'started\n', code: 0 };
      return { code: 1, stderr: 'unexpected' };
    });
    const result = await updateContainer(client, 'cid');
    expect(result).toMatchObject({ mode: 'compose', project: 'shop', service: 'web' });
    expect(commands.some((command) => command.includes('compose --project-directory /srv/shop -f /srv/shop/docker-compose.yml -p shop pull web'))).toBe(true);
    expect(commands.some((command) => command.includes('compose --project-directory /srv/shop -f /srv/shop/docker-compose.yml -p shop up -d web'))).toBe(true);
  });

  it('updateContainer 对非 compose 容器只拉取镜像', async () => {
    const commands: string[] = [];
    const client = fakeClient((command) => {
      commands.push(command);
      if (command.includes('Config.Labels')) return { stdout: '{}', code: 0 };
      if (command.includes('Config.Image')) return { stdout: 'nginx:latest\n', code: 0 };
      if (command.startsWith('docker pull')) return { stdout: 'pulled\n', code: 0 };
      return { code: 1 };
    });
    const result = await updateContainer(client, 'cid');
    expect(result).toMatchObject({ mode: 'pull', image: 'nginx:latest' });
    expect(result.message).toContain('手动重建');
    expect(commands.some((command) => command.includes('docker pull nginx:latest'))).toBe(true);
  });

  it('updateContainer 在 pull 失败时抛出错误', async () => {
    const client = fakeClient((command) => {
      if (command.includes('Config.Labels')) return { stdout: '{}', code: 0 };
      if (command.includes('Config.Image')) return { stdout: 'nginx:latest', code: 0 };
      return { stderr: 'pull access denied', code: 1 };
    });
    await expect(updateContainer(client, 'cid')).rejects.toThrow(/pull access denied/);
  });

  it('recreateContainer 对 compose 容器执行 stop -> rm -f -> up -d --no-deps，不触发 down', async () => {
    const commands: string[] = [];
    const client = fakeClient((command) => {
      commands.push(command);
      if (command.includes('Config.Labels')) {
        return {
          stdout: JSON.stringify({
            'com.docker.compose.project': 'shop',
            'com.docker.compose.service': 'web',
            'com.docker.compose.project.working_dir': '/srv/shop',
            'com.docker.compose.project.config_files': '/srv/shop/docker-compose.yml',
          }),
          code: 0,
        };
      }
      if (command.includes(' stop web')) return { stdout: 'stopped\n', code: 0 };
      if (command.includes(' rm -f web')) return { stdout: 'removed\n', code: 0 };
      if (command.includes(' up -d --no-deps web')) return { stdout: 'recreated\n', code: 0 };
      return { code: 1, stderr: 'unexpected' };
    });
    const result = await recreateContainer(client, 'cid');
    expect(result).toMatchObject({ project: 'shop', service: 'web' });
    const composePrefix = 'compose --project-directory /srv/shop -f /srv/shop/docker-compose.yml -p shop';
    const stopIndex = commands.findIndex((c) => c.includes(`${composePrefix} stop web`));
    const rmIndex = commands.findIndex((c) => c.includes(`${composePrefix} rm -f web`));
    const upIndex = commands.findIndex((c) => c.includes(`${composePrefix} up -d --no-deps web`));
    expect(stopIndex).toBeGreaterThan(-1);
    expect(rmIndex).toBeGreaterThan(stopIndex);
    expect(upIndex).toBeGreaterThan(rmIndex);
    expect(commands.some((c) => c.includes(' down'))).toBe(false);
  });

  it('recreateContainer 对非 compose 容器拒绝并在单步失败时抛错', async () => {
    const nonCompose = fakeClient((command) => {
      if (command.includes('Config.Labels')) return { stdout: '{}', code: 0 };
      return { code: 1 };
    });
    await expect(recreateContainer(nonCompose, 'cid')).rejects.toThrow(/非 compose/);

    const stopFails = fakeClient((command) => {
      if (command.includes('Config.Labels')) {
        return {
          stdout: JSON.stringify({
            'com.docker.compose.project': 'shop',
            'com.docker.compose.service': 'web',
          }),
          code: 0,
        };
      }
      return { stderr: 'stop failed', code: 1 };
    });
    await expect(recreateContainer(stopFails, 'cid')).rejects.toThrow(/stop failed/);
  });

  it('removeContainer 支持普通删除与强制删除且不传 -v', async () => {
    const commands: string[] = [];
    const client = fakeClient((command) => {
      commands.push(command);
      return { stdout: 'cid\n', code: 0 };
    });
    await removeContainer(client, 'cid', { force: false });
    await removeContainer(client, 'cid', { force: true });
    expect(commands[0]).toBe('docker rm cid');
    expect(commands[1]).toBe('docker rm -f cid');
    expect(commands.some((c) => c.includes(' -v'))).toBe(false);
  });

  it('pruneDocker 支持清理已停止容器/悬空镜像并解析回收空间', async () => {
    const commands: string[] = [];
    const client = fakeClient((command) => {
      commands.push(command);
      if (command.includes('container prune -f')) {
        return { stdout: 'Deleted Containers:\nabc\n\nTotal reclaimed space: 128MB\n', code: 0 };
      }
      if (command.includes('image prune -f')) {
        return { stdout: 'Total reclaimed space: 512MB\n', code: 0 };
      }
      return { code: 1 };
    });
    const containersRes = await pruneDocker(client, 'containers');
    const imagesRes = await pruneDocker(client, 'images');
    expect(containersRes).toMatchObject({ target: 'containers', reclaimedSpace: '128MB' });
    expect(imagesRes).toMatchObject({ target: 'images', reclaimedSpace: '512MB' });
    expect(commands).toContain('docker container prune -f');
    expect(commands).toContain('docker image prune -f');
    await expect(pruneDocker(client, 'volumes')).rejects.toThrow(/Unsupported prune target/);
  });

  it('listContainers 缓存同一连接的 docker 版本，避免轮询重复探测', async () => {
    let versionCalls = 0;
    const client = fakeClient((command) => {
      if (command.includes('version')) {
        versionCalls += 1;
        return { stdout: '26.1.0\n', code: 0 };
      }
      if (command.includes('ps -a')) {
        return { stdout: JSON.stringify({ ID: 'c1', Names: 'app', Image: 'node', State: 'running' }), code: 0 };
      }
      return { code: 1 };
    });
    const first = await listContainers(client);
    const second = await listContainers(client);
    expect(first.available).toBe(true);
    expect(second.available).toBe(true);
    expect(versionCalls).toBe(1);
  });

  it('listContainers 遇到临时通道打开失败会自动重试一次，不会误判无 Docker', async () => {
    let versionAttempts = 0;
    const client = {
      exec(command: string, callback: (error: Error | null, stream?: any) => void) {
        if (command.includes('version')) {
          versionAttempts += 1;
          if (versionAttempts === 1) {
            callback(new Error('Channel open failure: administratively prohibited'));
            return;
          }
        }
        const stream: any = new EventEmitter();
        stream.stderr = new EventEmitter();
        setImmediate(() => {
          if (command.includes('version')) {
            stream.emit('data', Buffer.from('26.1.0\n'));
          } else {
            stream.emit('data', Buffer.from(JSON.stringify({ ID: 'c1', Names: 'app', Image: 'node', State: 'running' })));
          }
          stream.emit('close', 0);
        });
        callback(null, stream);
      },
    };
    const result = await listContainers(client);
    expect(result.available).toBe(true);
    expect(result.version).toBe('26.1.0');
    expect(versionAttempts).toBe(2);
  });

  it('listContainers 重试后仍因超时失败时抛出异常，而不是伪装成 available=false', async () => {
    const client = {
      exec(_command: string, callback: (error: Error | null) => void) {
        const err: any = new Error('Remote command timed out after 15000ms');
        err.code = 'timeout';
        callback(err);
      },
    };
    await expect(listContainers(client)).rejects.toThrow(/timed out/i);
  });
});
