import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { config, home } from './config.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const node = process.execPath;
const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const name = 'vertex-bridge';

function write(path, content, previous) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const old = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  if (old === content) return;
  if (old !== previous) throw new Error('Существующий файл оставлен без изменений — ' + path);
  const tmp = join(dirname(path), '.' + randomUUID());
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function addServer(provider) {
  const args = [cli, 'mcp', '--provider', provider];
  const env = 'VERTEX_BRIDGE_HOME=' + home;
  if (provider === 'codex') {
    const found = JSON.parse(run('codex', ['mcp', 'list', '--json'])).find((s) => s.name === name);
    if (found) {
      const t = found.transport;
      if (
        t?.command === node &&
        JSON.stringify(t.args) === JSON.stringify(args) &&
        t.env?.VERTEX_BRIDGE_HOME === home
      )
        return;
      throw new Error('Имя vertex-bridge в Codex уже занято.');
    }
    run('codex', ['mcp', 'add', name, '--env', env, '--', node, ...args]);
    return;
  }
  const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const path = join(dir, 'settings.json');
  const old = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  const settings = JSON.parse(old ?? '{}');
  settings.hooks ??= {};
  const command = 'VERTEX_BRIDGE_HOME=' + quote(home) + ' ' + quote(node) + ' ' + quote(cli) + ' claude-hook';
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']) {
    const entries = (settings.hooks[event] ??= []);
    if (!entries.some((e) => e.hooks.some((h) => h.command === command)))
      entries.push({ hooks: [{ type: 'command', command }] });
  }
  const account = process.env.CLAUDE_CONFIG_DIR ? join(dir, '.claude.json') : join(homedir(), '.claude.json');
  const found = existsSync(account) && JSON.parse(readFileSync(account, 'utf8')).mcpServers?.[name];
  if (!found)
    run('claude', [
      'mcp',
      'add',
      '--scope',
      'user',
      '--transport',
      'stdio',
      name,
      '--env',
      env,
      '--',
      node,
      ...args,
    ]);
  else if (
    found.command !== node ||
    JSON.stringify(found.args) !== JSON.stringify(args) ||
    found.env?.VERTEX_BRIDGE_HOME !== home
  )
    throw new Error('Имя vertex-bridge в Claude Code уже занято.');
  write(path, JSON.stringify(settings, null, 2) + '\n', old);
}

function installPi() {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
  const path = join(dir, 'extensions', name + '.ts');
  const extension = fileURLToPath(new URL('./pi.js', import.meta.url));
  write(
    path,
    'import start from ' +
      JSON.stringify(extension) +
      ';\nexport default (pi) => start(pi, ' +
      JSON.stringify(node) +
      ', ' +
      JSON.stringify(home) +
      ');\n',
  );
}

function autostart() {
  config();
  const envs = ['VERTEX_BRIDGE_HOME=' + home];
  if (process.env.CODEX_HOME) envs.push('CODEX_HOME=' + process.env.CODEX_HOME);
  const argv = [node, cli, 'serve'];
  if (process.platform === 'linux') {
    const path = join(
      process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
      'systemd/user/vertex-bridge.service',
    );
    const unit = (s) => JSON.stringify(s.replaceAll('%', '%%'));
    const lines = [
      '[Unit]',
      'Description=Vertex Bridge',
      '[Service]',
      ...envs.map((s) => 'Environment=' + unit(s)),
      'ExecStart=:' + argv.map(unit).join(' '),
      'Restart=on-failure',
      'RestartSec=10',
      'RestartPreventExitStatus=1',
      '[Install]',
      'WantedBy=default.target',
      '',
    ];
    write(path, lines.join('\n'));
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', '--now', name + '.service']);
  } else if (process.platform === 'darwin') {
    const label = 'ru.vertex-nexus.bridge';
    const path = join(homedir(), 'Library/LaunchAgents', label + '.plist');
    const xml = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const string = (s) => '<string>' + xml(s) + '</string>';
    const vars = envs.map((s) => '<key>' + s.split('=')[0] + '</key>' + string(s.slice(s.indexOf('=') + 1)));
    write(
      path,
      '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key>' +
        string(label) +
        '<key>ProgramArguments</key><array>' +
        argv.map(string).join('') +
        '</array>' +
        '<key>EnvironmentVariables</key><dict>' +
        vars.join('') +
        '</dict><key>RunAtLoad</key><true/></dict></plist>\n',
    );
    const domain = 'gui/' + process.getuid();
    try {
      run('launchctl', ['print', domain + '/' + label]);
    } catch {
      run('launchctl', ['bootstrap', domain, path]);
    }
  } else throw new Error('Автозапуск доступен на Linux и macOS.');
}

export function install(opts) {
  if (!Object.keys(opts).length) throw new Error('Выберите --codex, --claude, --pi или --autostart.');
  for (const provider of ['codex', 'claude', 'pi', 'autostart']) {
    if (!opts[provider]) continue;
    if (provider === 'pi') installPi();
    else if (provider === 'autostart') autostart();
    else addServer(provider);
    console.log('Подключено — ' + provider);
  }
}
