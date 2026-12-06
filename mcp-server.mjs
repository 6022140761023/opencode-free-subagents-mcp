import fs from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PROXY_MCP_URL = process.env.OPENCODE_PROXY_MCP_URL || 'http://127.0.0.1:8787/mcp';
const PROXY_HEALTH_URL = process.env.OPENCODE_PROXY_HEALTH_URL || 'http://127.0.0.1:8787/health';
const VBS_PATH = path.join(__dirname, 'start-hidden.vbs');
const SERVER_PATH = path.join(__dirname, 'server.mjs');
const CACHE_PATH = path.join(__dirname, 'models-cache.json');

let ensuringPromise = null;

async function isProxyHealthy(timeoutMs = 800) {
  try {
    const res = await fetch(PROXY_HEALTH_URL, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

function spawnDetachedDaemon() {
  if (process.platform === 'win32') {
    const ocExe =
      process.env.OPENCODE_CLI_PATH ||
      path.join(
        process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local'),
        'Programs',
        'ai.opencode.desktop',
        'resources',
        'opencode-cli.exe'
      );
    const serverUrl = pathToFileURL(SERVER_PATH).href;
    const cmdLine = fs.existsSync(ocExe)
      ? `cmd.exe /c "set BUN_BE_BUN=1&& "${ocExe}" -e "import('${serverUrl}')""`
      : `cmd.exe /c ""${process.execPath}" "${SERVER_PATH}""`;
    try {
      const ps = [
        `$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }`,
        `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}'; CurrentDirectory = '${__dirname.replace(/'/g, "''")}'; ProcessStartupInformation = $si } | Out-Null`
      ].join('; ');
      const encoded = Buffer.from(ps, 'utf16le').toString('base64');
      execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], {
        stdio: 'ignore',
        windowsHide: true
      });
      return;
    } catch {}
    if (fs.existsSync(VBS_PATH)) {
      const child = spawn('wscript.exe', [VBS_PATH], {
        cwd: __dirname,
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref();
      return;
    }
  }
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: __dirname,
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  child.unref();
}

async function ensureProxyRunning() {
  if (await isProxyHealthy(800)) return true;
  if (ensuringPromise) return ensuringPromise;

  ensuringPromise = (async () => {
    try {
      spawnDetachedDaemon();
    } catch {}

    for (let i = 0; i < 65; i++) {
      await new Promise(r => setTimeout(r, 150));
      if (await isProxyHealthy(600)) return true;
    }
    return false;
  })();

  try {
    return await ensuringPromise;
  } finally {
    ensuringPromise = null;
  }
}

function buildOfflineToolSchema() {
  let countNote = '现役可用模型';
  let recTeam = ['tidepool-alpha-free', 'deepseek-v4.1-flash-free', 'hy4-flash-free'];
  try {
    if (fs.existsSync(CACHE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
      const list = (Array.isArray(raw) ? raw : raw.data || []).filter(
        m => m && m.providerID === 'opencode' && m.enabled !== false
      );
      if (list.length > 0) {
        countNote = `全部 ${list.length} 款现役可用模型`;
        const ids = new Set(list.map(m => m.id));
        const pick = prefs => prefs.find(id => ids.has(id)) || list[0].id;
        recTeam = Array.from(
          new Set([
            pick(['tidepool-alpha-free', 'beam-free', 'deepseek-v4.1-flash-free']),
            pick(['deepseek-v4.1-flash-free', 'tidepool-alpha-free', 'flint-40b-free']),
            pick(['hy4-flash-free', 'mimo-v2.6-flash-free', 'nemotron-3.5-super-vl-free'])
          ])
        );
      }
    }
  } catch {}

  const flagship = recTeam[0] || 'deepseek-v4.1-flash-free';
  return [
    {
      name: 'list_free_models',
      description: `列出本地 OpenCode 免费模型池中的${countNote}（当前主力：${recTeam.join('、')} 等）及其实际可用上下文限制（约 200K tokens）、思考挡位与适用场景（首次调用时自动按需拉起本地反代）。`,
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'run_subagent',
      description: `调用 OpenCode 现役免费模型（当前默认 '${flagship}'）作为独立子 Agent 执行聚焦的小任务（局部代码审查、定向 Bug 排查、单文件分析、思路验证、脚本生成）。首次调用将自动在后台拉起本地反代。【重要上下文限制】免费通道有效上下文约 200K tokens，请保持输入精简。`,
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '交给子 Agent 执行的具体、聚焦的任务指令或问题。' },
          model: { type: 'string', description: `可选：免费模型 ID 或 'auto'（默认自动选用现役旗舰 '${flagship}'）。` },
          system_prompt: { type: 'string', description: '可选：给子 Agent 设定的系统提示词或角色。' },
          reasoning_effort: { type: 'string', description: "可选：思考强度挡位（'low' | 'medium' | 'high' | 'xhigh' | 'max'）。" },
          file_paths: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：需要读取分析的本地文件绝对路径列表（总计自动限流在 120,000 字符以内）。'
          }
        },
        required: ['prompt']
      }
    },
    {
      name: 'parallel_subagents',
      description: `并行唤醒多个现役免费模型子 Agent 同时会诊聚焦小任务。可直接传入 top-level 'prompt'（自动唤醒默认团队：${recTeam.join(' + ')}），或自定义 'tasks' 列表。首次调用将自动拉起本地反代。【重要上下文限制】免费通道有效上下文约 200K tokens。`,
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: `可选：省略 tasks 时自动并行分发给默认团队（${recTeam.join(' + ')}）。` },
          reasoning_effort: { type: 'string', description: "可选：自动团队模式下统一传入的思考强度（如 'high'）。" },
          tasks: {
            type: 'array',
            description: '可选：自定义并行子 Agent 任务列表。',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: '子任务标签或角色名称。' },
                model: { type: 'string', description: "可选：免费模型 ID 或 'auto'。" },
                prompt: { type: 'string', description: '该子 Agent 的具体、精简任务指令。' },
                reasoning_effort: { type: 'string', description: '可选思考强度。' }
              },
              required: ['prompt']
            }
          },
          file_paths: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：共享读取的少量核心本地文件绝对路径列表（总计上限 120,000 字符）。'
          }
        }
      }
    }
  ];
}

async function forwardRpcToDaemon(msg) {
  const ready = await ensureProxyRunning();
  if (!ready) {
    throw new Error(`OpenCode API Proxy failed to start within 10s. Check ${path.join(__dirname, 'proxy.log')}`);
  }
  const res = await fetch(PROXY_MCP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(msg)
  });
  if (res.status === 202 || msg.id === undefined || msg.id === null) {
    return null;
  }
  return await res.json();
}

const rl = readline.createInterface({
  input: process.stdin,
  terminal: false
});

rl.on('line', async line => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  try {
    // Ignore JSON-RPC notifications (e.g. notifications/initialized) without waking the proxy daemon
    if (msg.id === undefined || msg.id === null) {
      return;
    }

    // True lazy startup: initialize, ping, and offline tools/list DO NOT wake the backend daemon.
    // The proxy daemon stays dormant (0 CPU/RAM) until the user sends an actual tools/call request.
    if (msg.method === 'initialize') {
      const resp = {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || '2024-11-05',
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: {
            name: 'opencode-free-subagents',
            version: '1.1.0'
          }
        }
      };
      process.stdout.write(JSON.stringify(resp) + '\n');
      return;
    }

    if (msg.method === 'ping' && msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
      return;
    }

    if (msg.method === 'tools/list' && msg.id !== undefined) {
      if (await isProxyHealthy(350)) {
        const resp = await forwardRpcToDaemon(msg);
        if (resp) {
          process.stdout.write(JSON.stringify(resp) + '\n');
          return;
        }
      }
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: buildOfflineToolSchema() }
        }) + '\n'
      );
      return;
    }

    if (msg.method === 'resources/list' && msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resources: [] } }) + '\n');
      return;
    }

    if (msg.method === 'prompts/list' && msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { prompts: [] } }) + '\n');
      return;
    }

    // Actual request (tools/call, etc.) -> auto-start daemon on demand!
    const resp = await forwardRpcToDaemon(msg);
    if (resp) {
      process.stdout.write(JSON.stringify(resp) + '\n');
    }
  } catch (err) {
    if (msg?.id !== undefined && msg?.id !== null) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32603,
            message: `OpenCode MCP bridge error: ${err.message}`
          }
        }) + '\n'
      );
    }
  }
});
