// Gitee files 接口有时给不出补丁文本（patch.diff 为空、status 为 null，与令牌无关），
// 这里用本地裸镜像 + git 自己算 diff 兜底。镜像归机器人所有，不碰用户的工作检出。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function git(exec, args, cwd) {
  const res = spawnSync(exec?.git || 'git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });
  if (res.error) throw new Error(`git ${args[0]} 失败: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`git ${args.slice(0, 2).join(' ')} 退出码 ${res.status}: ${String(res.stderr).slice(0, 300)}`);
  }
  return res.stdout;
}

export function mirrorPathFor(botRoot, repo) {
  return path.join(botRoot, 'state', 'repos', repo.replace('/', '_') + '.git');
}

function ensureMirror({ repo, mirrorPath, seedPath, exec }) {
  const remoteUrl = `https://gitee.com/${repo}.git`;
  if (fs.existsSync(path.join(mirrorPath, 'HEAD'))) return;
  fs.mkdirSync(path.dirname(mirrorPath), { recursive: true });
  // 先克隆到临时目录再原子改名：播种中断不会留下被永久复用的半截镜像
  const tmp = `${mirrorPath}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  if (seedPath && fs.existsSync(path.join(seedPath, '.git'))) {
    // 从本地检出播种（秒级、不走网络），再把 origin 指向远端；整库网络克隆在大仓库上容易断流
    git(exec, ['clone', '--bare', '--quiet', '--', seedPath, tmp]);
    fs.renameSync(tmp, mirrorPath);
    git(exec, ['-C', mirrorPath, 'remote', 'set-url', 'origin', remoteUrl]);
  } else {
    git(exec, ['clone', '--bare', '--quiet', '--', remoteUrl, tmp]);
    fs.renameSync(tmp, mirrorPath);
  }
}

// git 对含特殊字符或非 ASCII 的路径加引号，非 ASCII 字节写成八进制转义（\NNN）
function unquotePath(raw) {
  if (!raw) return raw;
  let s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < s.length; i++) {
      const oct = s.slice(i, i + 4).match(/^\\([0-7]{3})/);
      if (oct) {
        bytes.push(parseInt(oct[1], 8));
        i += 3;
      } else if (s[i] === '\\' && i + 1 < s.length) {
        bytes.push(...Buffer.from(s[i + 1], 'utf8'));
        i++;
      } else {
        bytes.push(...Buffer.from(s[i], 'utf8'));
      }
    }
    s = Buffer.from(bytes).toString('utf8');
  }
  return s;
}

const stripPrefix = p => p.replace(/^[ab]\//, '');

// --- / +++ 行的路径：含空格时 git 会在末尾补一个 TAB
function pathToken(raw) {
  const s = raw.replace(/\t.*$/, '');
  return stripPrefix(s.startsWith('"') ? unquotePath(s) : s);
}

function headerPaths(firstLine) {
  const h = firstLine.replace(/^diff --git /, '');
  const quoted = h.match(/^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/);
  if (quoted) return [stripPrefix(unquotePath(quoted[1])), stripPrefix(unquotePath(quoted[2]))];
  // 未加引号且路径含空格时有歧义，按最后一个 " b/" 切分
  const cut = h.lastIndexOf(' b/');
  if (h.startsWith('a/') && cut > 0) return [stripPrefix(h.slice(0, cut)), stripPrefix(h.slice(cut + 1))];
  const sp = h.indexOf(' ');
  return sp > 0 ? [stripPrefix(h.slice(0, sp)), stripPrefix(h.slice(sp + 1))] : [h, h];
}

export function parseUnifiedDiff(text) {
  const chunks = text.split(/^(?=diff --git )/m).filter(Boolean);
  const files = [];
  for (const chunk of chunks) {
    const lines = chunk.replace(/\r\n/g, '\n').split('\n');
    let aPath = null;
    let bPath = null;
    let status = 'modified';
    let additions = 0;
    let deletions = 0;
    let inHunk = false;
    for (const line of lines) {
      if (inHunk) {
        if (line.startsWith('+')) additions++;
        else if (line.startsWith('-')) deletions++;
        continue;
      }
      if (line.startsWith('@@')) { inHunk = true; continue; }
      if (line.startsWith('diff --git ')) { [aPath, bPath] = headerPaths(line); }
      else if (line.startsWith('--- ')) { const p = pathToken(line.slice(4)); if (p !== '/dev/null') aPath = p; }
      else if (line.startsWith('+++ ')) { const p = pathToken(line.slice(4)); if (p === '/dev/null') status = 'removed'; else bPath = p; }
      else if (line.startsWith('rename from ')) aPath = unquotePath(line.slice(12));
      else if (line.startsWith('rename to ')) { bPath = unquotePath(line.slice(10)); status = 'renamed'; }
      else if (line.startsWith('new file mode')) status = 'added';
      else if (line.startsWith('deleted file mode')) status = 'removed';
      else if (line.startsWith('Binary files ')) status = 'binary';
    }
    files.push({ filename: bPath || aPath || '(unknown)', status, additions, deletions, patch: lines.join('\n') });
  }
  return files;
}

/**
 * 用镜像算 PR diff：拉 refs/pull/<n>/head 与 base 分支，取 merge-base 到 PR head 的差异。
 * 返回与 GiteeClient.listPullFiles 同构的 { files, truncated }。
 */
export function gitDiffFiles({ repo, number, baseRef, botRoot, seedPath, maxChars = 150_000, exec }) {
  const mirrorPath = mirrorPathFor(botRoot, repo);
  ensureMirror({ repo, mirrorPath, seedPath, exec });

  const prRef = `refs/bot/pr/${number}`;
  const baseFullName = `refs/heads/${baseRef}`;
  git(exec, ['-C', mirrorPath, 'fetch', '--quiet', 'origin',
    `+refs/pull/${number}/head:${prRef}`, `+refs/heads/${baseRef}:${baseFullName}`]);

  const mergeBase = git(exec, ['-C', mirrorPath, 'merge-base', baseFullName, prRef]).trim();
  if (!mergeBase) throw new Error(`PR #${number} 与 ${baseRef} 没有共同祖先`);
  const full = git(exec, ['-C', mirrorPath, 'diff', '--no-color', '--no-ext-diff', mergeBase, prRef]);

  const files = [];
  let total = 0;
  let truncated = false;
  for (const f of parseUnifiedDiff(full)) {
    const kept = f.patch.slice(0, Math.max(0, maxChars - total));
    total += kept.length;
    if (kept.length < f.patch.length) truncated = true;
    files.push({ ...f, patch: kept });
    if (total >= maxChars) { truncated = true; break; }
  }
  return { files, truncated };
}
