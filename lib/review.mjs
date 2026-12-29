import { spawnSync } from 'node:child_process';

export class ReviewError extends Error {}

function buildPrompt({ repo, pr, files, truncated }) {
  const diffParts = files.map(f =>
    `--- FILE: ${f.filename} (${f.status}, +${f.additions}/-${f.deletions})\n${f.patch}`
  );
  const diffText = diffParts.join('\n\n');
  const truncatedNote = truncated ? '\n\n（注意：diff 超长被截断，可能缺少部分文件或部分行，评审时把这点考虑进去。）' : '';
  return `你是资深代码评审员，以仓库维护者的视角评审下面这个 Gitee Pull Request。

仓库：${repo}
PR #${pr.number}：${pr.title}
作者：${pr.user?.login ?? 'unknown'}
源分支：${pr.head?.ref}  目标分支：${pr.base?.ref}
描述：
${(pr.body || '(无描述)').slice(0, 2000)}

评审重点（只报这些）：
- 正确性 bug（逻辑错误、边界条件、并发/时序问题、错误处理缺失导致故障）
- 安全问题（注入、越权、密钥泄露、不安全的反序列化等）
- 契约/接口破坏（API 形状变更、兼容性破坏、数据迁移风险）
- 明显遗漏（行为变化没有对应实现、删掉了仍在用的东西）

不要报：风格、命名、格式、注释缺失、"建议加测试"这类泛泛意见；没有把握的问题宁可不报。

===== DIFF BEGIN =====
${diffText}
===== DIFF END =====${truncatedNote}

输出要求：只输出一个 JSON 对象，不要 markdown 代码围栏，不要任何其他文字：
{"verdict":"pass|issues","summary":"一句话结论（中文）","findings":[{"severity":"blocker|major|minor","path":"文件路径","line":行号或null,"comment":"问题描述与建议（中文，说清楚为什么是问题）"}]}
没有问题时 verdict 为 "pass"、findings 为空数组。`;
}

export function parseVerdict(text) {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e <= s) throw new ReviewError(`评审输出不是 JSON：${text.slice(0, 200)}`);
  let obj;
  try {
    obj = JSON.parse(text.slice(s, e + 1));
  } catch (err) {
    throw new ReviewError(`评审 JSON 解析失败: ${err.message}；原文开头: ${text.slice(0, 200)}`);
  }
  if (obj.verdict !== 'pass' && obj.verdict !== 'issues') {
    throw new ReviewError(`verdict 非法: ${obj.verdict}`);
  }
  if (!Array.isArray(obj.findings)) obj.findings = [];
  return obj;
}

export function runReview({ pr, repo, files, truncated, config, exec }) {
  const prompt = buildPrompt({ repo, pr, files, truncated });
  const claude = exec?.claude || 'claude';
  const model = config.review?.model || 'claude-sonnet-5-5';
  const timeoutMs = (config.review?.timeoutSec || 600) * 1000;

  const res = spawnSync(claude, ['-p', '--output-format', 'text', '--model', model, '--tools', ''], {
    input: prompt,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });

  if (res.error) {
    if (res.error.killed || res.error.code === 'ETIMEDOUT') {
      throw new ReviewError(`claude -p 超时（${config.review?.timeoutSec || 600}s）`);
    }
    throw new ReviewError(`claude -p 启动失败: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new ReviewError(`claude -p 退出码 ${res.status}: ${String(res.stderr).slice(0, 300)}`);
  }
  return parseVerdict(String(res.stdout || ''));
}
