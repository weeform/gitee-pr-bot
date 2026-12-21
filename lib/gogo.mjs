// Gitee Go 网关客户端（仅只读查询）：查流水线构建历史，按 PR + head sha 匹配构建结论。
// 网关只认 PAT 作 Bearer（OAuth 令牌无效），与 v5 REST 是两套 API。
// 端点规格来自 gitee-cli 源码逆向与 LinKee tools/gitee-pr 的生产实测。

const GO_TIMEOUT_MS = 30_000;
const GO_MAX_ATTEMPTS = 3;
const GO_RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export class GoGatewayError extends Error {}

export function goApiBase(repo) {
  const [owner, name] = repo.split('/');
  return `https://go-api.gitee.com/${owner}/${name}/gitee-go/ipipe`;
}

function normalizeFileName(fileName) {
  const base = String(fileName || '').trim().split('/').pop();
  if (!/\.(yml|yaml)$/i.test(base)) {
    throw new GoGatewayError(`流水线文件名要带扩展名（如 pr-gate.yml），收到 "${fileName}"；不带扩展名网关会静默返回空数据`);
  }
  return base;
}

async function goGet(repo, path, { query = {}, token } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= GO_MAX_ATTEMPTS; attempt++) {
    const url = new URL(goApiBase(repo) + path);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    let res;
    try {
      res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'gitee-cli',
        },
        signal: AbortSignal.timeout(GO_TIMEOUT_MS),
      });
    } catch (err) {
      lastError = new GoGatewayError(`无法连接 Gitee Go 网关: ${err.message}`);
      continue;
    }
    const text = await res.text();
    let payload;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = { msg: text.slice(0, 200) }; }
    if (!res.ok) {
      const detail = payload?.msg || payload?.message || '';
      if (GO_RETRYABLE_STATUS.has(res.status) && attempt < GO_MAX_ATTEMPTS) {
        lastError = new GoGatewayError(`Go 网关 ${res.status}${detail ? `: ${detail}` : ''}，重试中`);
        continue;
      }
      throw new GoGatewayError(`Go 网关 ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    if (payload && typeof payload === 'object' && 'code' in payload) {
      if (payload.code !== 0) {
        throw new GoGatewayError(`Go 网关业务失败（code=${payload.code}）: ${payload.msg || '未知错误'}`);
      }
      return payload.data;
    }
    return payload;
  }
  throw lastError || new GoGatewayError('Go 网关请求失败');
}

/**
 * 查 gate 流水线对这个 PR head sha 的最近一次构建结论。
 * 返回 { found: false } 或 { found: true, status, buildNumber, id }。
 * 匹配依据：build.sources[0].source 的 prId/prSourceCommit/prRevision/revision
 * （实测字段；PR 触发的构建记录挂在 base ref 下，同 base 多 PR 并发时靠 sha 区分）。
 */
export async function findGateBuild({ repo, fileName, baseRef, prNumber, headSha, token }) {
  const file = normalizeFileName(fileName);
  const data = await goGet(repo, '/rest/v5/pipelines/builds/history', {
    query: { fileName: file, ref: baseRef, current: 1, pageSize: 15, order: 'desc' },
    token,
  });
  const builds = Array.isArray(data)
    ? data
    : (Array.isArray(data?.data) ? data.data : (Array.isArray(data?.list) ? data.list : []));
  for (const b of builds) {
    const src = b?.sources?.[0]?.source || {};
    // 实测字段语义（build #473）：prSourceCommit=PR head sha；prId=PR 内部 id；prIid=PR 编号；
    // revision=base sha；prRevision=merge commit sha。编号匹配用 prIid，sha 匹配用 prSourceCommit。
    const shaMatch = src.prSourceCommit === headSha || src.prRevision === headSha;
    const prMatch = src.prIid != null ? String(src.prIid) === String(prNumber) : true;
    if (shaMatch && prMatch) {
      return { found: true, status: String(b.status || '').toUpperCase(), buildNumber: b.buildNumber, id: b.id };
    }
  }
  return { found: false };
}
