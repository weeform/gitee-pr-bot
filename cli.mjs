import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRound } from './lib/bot.mjs';
import { loadState, saveState, appendLog, acquireLock, releaseLock, readPending, removePending, pendingPath } from './lib/state.mjs';
import { resolveToken, GiteeClient } from './lib/gitee.mjs';
import { runReview } from './lib/review.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

function loadConfig() {
  const file = path.join(ROOT, 'config.json');
  if (!fs.existsSync(file)) {
    throw new Error(`缺少 config.json：复制 config.example.json 为 config.json 并填好仓库、通知与凭据`);
  }
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config._root = ROOT;
  return config;
}

function log(entry) {
  appendLog(ROOT, entry);
}

function printUsage() {
  console.log(`用法：node cli.mjs <命令>

  run                  跑一轮轮询（新 PR/更新 → 评审 → approve 或暂存评论 + 通知）
    --dry-run            只读模式：不 approve、不写评论、不发通知、不落状态
  watch                常驻循环（间隔 config.poll.intervalMinutes）
  send <repo> <编号>   把暂存的评审评论发到 PR（先核对 PR 仍 open 且 sha 未变）
  status               查看轮询状态与待发评论
  review-diff <文件>   本地测试评审链路（读 diff 文件，跑 claude，打印 JSON 结论）`);
}

async function cmdRun(config, dryRun) {
  const lock = acquireLock(ROOT, config.poll?.lockTimeoutSec || 900);
  if (!lock.ok) {
    console.log(`已有实例在运行（pid=${lock.holder?.pid}，${lock.holder?.at}），本轮跳过`);
    return;
  }
  try {
    const t0 = Date.now();
    await runRound({ config, dryRun, log });
    console.log(`本轮完成，用时 ${Math.round((Date.now() - t0) / 1000)}s`);
  } finally {
    releaseLock(ROOT);
  }
}

async function cmdSend(config, repo, number) {
  const lock = acquireLock(ROOT, config.poll?.lockTimeoutSec || 1800);
  if (!lock.ok) throw new Error('评审轮次正在进行，请等本轮结束后再试');
  try {
    const client = new GiteeClient({ token: resolveToken(config.credentials), log });
    const state = loadState(ROOT);
    const record = state.repos?.[repo]?.prs?.[String(number)];
    if (!record?.pending) throw new Error(`${repo}#${number} 没有待发评论`);
    if (!record.sha) throw new Error('记录缺少 sha，无法核对');

    let content;
    try {
      content = readPending(ROOT, repo, number);
    } catch {
      throw new Error(`暂存文件不存在: ${pendingPath(ROOT, repo, number)}`);
    }

    const detail = await client.getPull(repo, number);
    if (detail.state !== 'open') throw new Error(`PR 已不是 open（state=${detail.state}），评论作废；可手动删除暂存文件`);
    if (detail.head?.sha !== record.sha) {
      throw new Error(`PR 有新提交（${record.sha.slice(0, 10)} → ${detail.head?.sha?.slice(0, 10)}），评论内容已过期；下一轮会自动重评`);
    }

    const res = await client.commentPull(repo, number, content);
    removePending(ROOT, repo, number);
    record.pending = false;
    record.commentPostedSha = record.sha;
    saveState(ROOT, state);
    log({ actor: 'user-confirmed', action: 'post-comment', subject: `${repo}#${number}`, outcome: 'ok', reason: `sha=${record.sha.slice(0, 10)}` });
    console.log(`评论已发出: ${detail.html_url}`);
    if (res?.id) console.log(`comment id: ${res.id}`);
  } finally {
    releaseLock(ROOT);
  }
}

async function cmdReviewDiff(config, diffFile) {
  const diff = fs.readFileSync(diffFile, 'utf8');
  const pr = {
    number: 0,
    title: `本地测试评审 (${path.basename(diffFile)})`,
    body: 'review-diff 本地链路测试',
    user: { login: 'local-test' },
    head: { ref: 'local-test' },
    base: { ref: 'main' },
  };
  const files = diff.split('\n--- FILE: ').filter(Boolean).map(block => {
    const nl = block.indexOf('\n');
    const header = block.slice(0, nl);
    const m = header.match(/^([^\s(]+)\s*\(([^,]+), \+(\d+)\/-(\d+)\)/);
    const patch = block.slice(nl + 1);
    return {
      filename: m ? m[1] : header,
      status: m ? m[2] : 'modified',
      additions: m ? Number(m[3]) : 0,
      deletions: m ? Number(m[4]) : 0,
      patch,
    };
  });
  const verdict = runReview({ repo: '(local)', pr, files, truncated: false, config, exec: config.exec });
  console.log(JSON.stringify(verdict, null, 2));
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const dryRun = argv.includes('--dry-run');

  if (!command || command === '-h' || command === '--help') { printUsage(); return; }
  const config = loadConfig();

  switch (command) {
    case 'run':
      await cmdRun(config, dryRun);
      break;
    case 'watch': {
      const intervalMs = (config.poll?.intervalMinutes || 5) * 60_000;
      for (;;) {
        const t0 = Date.now();
        try {
          await cmdRun(config, dryRun);
        } catch (err) {
          console.error('轮询出错:', err.message);
          log({ actor: 'bot', action: 'round', outcome: 'failure', reason: String(err.message || err).slice(0, 300) });
        }
        const sleep = Math.max(10_000, intervalMs - (Date.now() - t0));
        await new Promise(r => setTimeout(r, sleep));
      }
      break;
    }
    case 'send':
      await cmdSend(config, argv[1], Number(argv[2]));
      break;
    case 'status': {
      const state = loadState(ROOT);
      const pendingDir = path.join(ROOT, 'state', 'pending');
      const pendingFiles = fs.existsSync(pendingDir) ? fs.readdirSync(pendingDir) : [];
      console.log('=== 待发评论 ===');
      if (pendingFiles.length === 0) console.log('(无)');
      for (const f of pendingFiles) console.log(`- ${f}`);
      console.log('\n=== PR 状态 ===');
      console.log(JSON.stringify(state, null, 2));
      break;
    }
    case 'review-diff':
      await cmdReviewDiff(config, argv[1]);
      break;
    default:
      printUsage();
      process.exitCode = 2;
  }
}

main().catch(err => {
  console.error('错误:', err.message);
  log({ actor: 'bot', action: 'round', outcome: 'failure', reason: String(err.message || err).slice(0, 300) });
  process.exitCode = 1;
});
