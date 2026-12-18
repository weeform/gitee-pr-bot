import fs from 'node:fs';
import path from 'node:path';

export function loadState(root) {
  const file = path.join(root, 'state', 'state.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { repos: {} };
  }
}

export function saveState(root, state) {
  const dir = path.join(root, 'state');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'state.json');
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function appendLog(root, entry) {
  const dir = path.join(root, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
  fs.appendFileSync(path.join(dir, 'bot.jsonl'), line);
}

export function repoRecord(state, repo) {
  if (!state.repos[repo]) state.repos[repo] = { prs: {} };
  return state.repos[repo];
}

export function pendingPath(root, repo, number) {
  const owner = repo.split('/')[0].replace(/\//g, '_');
  const name = repo.split('/')[1].replace(/\//g, '_');
  return path.join(root, 'state', 'pending', `${owner}_${name}-${number}.md`);
}

export function writePending(root, repo, number, markdown) {
  const file = pendingPath(root, repo, number);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, markdown);
  return file;
}

export function readPending(root, repo, number) {
  return fs.readFileSync(pendingPath(root, repo, number), 'utf8');
}

export function removePending(root, repo, number) {
  try { fs.unlinkSync(pendingPath(root, repo, number)); return true; } catch { return false; }
}

export function acquireLock(root, timeoutSec) {
  const file = path.join(root, 'state', 'lock.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = fs.openSync(file, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let lock = null;
      try { lock = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* unreadable */ }
      const ageMs = lock?.at ? Date.now() - new Date(lock.at).getTime() : Infinity;
      if (ageMs < timeoutSec * 1000) return { ok: false, holder: lock };
      try { fs.unlinkSync(file); } catch { return { ok: false, holder: lock }; }
      continue;
    }
    try {
      fs.writeFileSync(fd, payload);
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true };
  }
  return { ok: false, holder: null };
}

export function releaseLock(root) {
  try { fs.unlinkSync(path.join(root, 'state', 'lock.json')); } catch { /* already gone */ }
}
