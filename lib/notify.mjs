import { spawnSync } from 'node:child_process';

function assertArg(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`notify 参数 ${name} 必须是非空字符串，收到: ${JSON.stringify(value)}`);
  }
  return value;
}

export async function sendMarkdown({ config }, markdown) {
  const notifyCfg = config.notify || {};
  const exec = config.exec || {};
  const userId = assertArg(notifyCfg.userId, 'notify.userId');
  const md = assertArg(markdown, 'markdown').slice(0, notifyCfg.maxChars || 3500);
  const larkEntry = assertArg(exec.larkEntry, 'exec.larkEntry（config.json，lark-cli 的 run.js 路径）');
  const node = assertArg(exec.node || 'node', 'exec.node');

  const args = [larkEntry, 'im', '+messages-send', '--as', 'bot', '--user-id', userId, '--markdown', md];
  const res = spawnSync(node, args, {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });

  if (res.error) throw new Error(`lark-cli 调用失败: ${res.error.message}`);
  let parsed = null;
  try { parsed = JSON.parse(String(res.stdout || '')); } catch { /* non-JSON output */ }
  if (parsed && parsed.ok === false) {
    throw new Error(`飞书消息发送失败: ${parsed.error?.message || String(res.stdout).slice(0, 200)}`);
  }
  if (res.status !== 0) {
    throw new Error(`lark-cli 退出码 ${res.status}: ${String(res.stderr || res.stdout).slice(0, 300)}`);
  }
  return parsed;
}
