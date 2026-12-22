import fs from 'node:fs';

const API_TIMEOUT_MS = 30_000;
const GET_RETRIES = 3;

export class GiteeError extends Error {
  constructor(status, body) {
    super(`Gitee API ${status}: ${String(body).slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
}

export function resolveToken(credentials) {
  if (process.env.GITEE_BOT_TOKEN) return process.env.GITEE_BOT_TOKEN;
  const file = credentials?.tokenFile;
  if (!file) throw new Error('缺少 Gitee 令牌：设置 credentials.tokenFile 或环境变量 GITEE_BOT_TOKEN');
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!token) throw new Error(`令牌文件为空: ${file}`);
  return token;
}

export class GiteeClient {
  constructor({ token, apiBase = 'https://gitee.com/api/v5', log }) {
    this.token = token;
    this.apiBase = apiBase.replace(/\/$/, '');
    this.log = log || (() => {});
  }

  async request(method, path, { query = {}, form = {}, retryOnGet = true } = {}) {
    const url = new URL(`${this.apiBase}${path}`);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    url.searchParams.set('access_token', this.token);

    const isGet = method === 'GET';
    let lastError;
    for (let attempt = 1; attempt <= (isGet && retryOnGet ? GET_RETRIES : 1); attempt++) {
      try {
        const res = await fetch(url, {
          method,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: isGet
            ? undefined
            : new URLSearchParams(Object.entries(form).filter(([, v]) => v !== undefined && v !== null)),
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
        });
        const text = await res.text();
        let data;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        if (!res.ok) throw new GiteeError(res.status, data);
        return data;
      } catch (err) {
        lastError = err;
        const retryable = isGet && retryOnGet && (
          err instanceof TypeError ||
          err.name === 'TimeoutError' ||            // AbortSignal.timeout 抛 DOMException
          (err.status >= 500) ||
          err.status === 429
        );
        if (!retryable || attempt === GET_RETRIES) throw err;
        await new Promise(r => setTimeout(r, 3000 * attempt));
      }
    }
    throw lastError;
  }

  async currentUser() {
    return this.request('GET', '/user');
  }

  async listOpenPulls(repo) {
    const [owner, name] = repo.split('/');
    const all = [];
    for (let page = 1; ; page++) {
      const items = await this.request('GET', `/repos/${owner}/${name}/pulls`, {
        query: { state: 'open', per_page: 50, page },
      });
      if (!Array.isArray(items)) {
        throw new Error(`PR 列表响应异常（非数组）: ${JSON.stringify(items).slice(0, 200)}`);
      }
      all.push(...items);
      if (items.length < 50) break;
    }
    return all;
  }

  async getPull(repo, number) {
    const [owner, name] = repo.split('/');
    return this.request('GET', `/repos/${owner}/${name}/pulls/${number}`);
  }

  async listPullFiles(repo, number, maxChars = 150_000) {
    const [owner, name] = repo.split('/');
    const all = [];
    let total = 0;
    let truncated = false;
    for (let page = 1; ; page++) {
      const items = await this.request('GET', `/repos/${owner}/${name}/pulls/${number}/files`, {
        query: { per_page: 100, page },
      });
      if (!Array.isArray(items) || items.length === 0) break;
      for (const f of items) {
        // Gitee 的 patch 字段可能是字符串，也可能是对象形态 { diff, new_path, ... }
        const raw = f.patch;
        const patch = typeof raw === 'string' ? raw : (raw && typeof raw.diff === 'string' ? raw.diff : '');
        const kept = patch.slice(0, Math.max(0, maxChars - total));
        total += kept.length;
        if (kept.length < patch.length) truncated = true;
        all.push({
          filename: f.filename,
          status: f.status,
          additions: Number(f.additions) || 0,
          deletions: Number(f.deletions) || 0,
          patch: kept,
        });
        if (total >= maxChars) { truncated = true; break; }
      }
      if (truncated || items.length < 100) break;
    }
    return { files: all, truncated };
  }

  async commentPull(repo, number, body) {
    const [owner, name] = repo.split('/');
    return this.request('POST', `/repos/${owner}/${name}/pulls/${number}/comments`, { form: { body } });
  }

  async approvePull(repo, number, { force = false } = {}) {
    // force 用于作者自审（Gitee 默认不允许），仅仓库管理员生效
    const [owner, name] = repo.split('/');
    return this.request('POST', `/repos/${owner}/${name}/pulls/${number}/review`, { form: force ? { force: 'true' } : {} });
  }

  async testPull(repo, number, force) {
    // 置合并门禁的「测试」检查项；force 仅仓库管理员生效。force 只应在核实 CI 结论为绿后使用。
    const [owner, name] = repo.split('/');
    return this.request('POST', `/repos/${owner}/${name}/pulls/${number}/test`, { form: { force: String(Boolean(force)) } });
  }
}
