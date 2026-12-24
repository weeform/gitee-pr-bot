import { runReview, ReviewError } from './review.mjs';
import { sendMarkdown } from './notify.mjs';
import { findGateBuild } from './gogo.mjs';
import { gitDiffFiles } from './gitdiff.mjs';
import {
  loadState, saveState, repoRecord, appendLog,
  writePending, removePending,
} from './state.mjs';

function repoCfg(config, repo) {
  const entry = (config.repos || []).find(r => r.repo === repo) || {};
  return {
    repo,
    autoApprove: entry.autoApprove !== false,
    approveOwnPrs: entry.approveOwnPrs !== false,
    skipDrafts: entry.skipDrafts !== false,
    gatePipelineFile: entry.gatePipelineFile || null,
    localPath: entry.localPath || null,
  };
}

function buildCommentText(repo, pr, verdict) {
  const lines = verdict.findings.map((f, i) => {
    const loc = f.path ? (f.line != null ? `${f.path}:${f.line}` : f.path) : '(未定位)';
    return `${i + 1}. **[${f.severity || 'major'}] ${loc}** — ${f.comment || ''}`;
  });
  return `**AI 评审（经人工确认后发出）**：发现 ${verdict.findings.length} 个问题。

${verdict.summary || ''}

${lines.join('\n\n')}

<sub>此评论由 AI 辅助评审生成，供参考，欢迎讨论。</sub>`;
}

function findingsForNotify(verdict, maxChars = 2600) {
  const parts = [];
  let total = 0;
  for (const [i, f] of verdict.findings.entries()) {
    const loc = f.path ? (f.line != null ? `${f.path}:${f.line}` : f.path) : '(未定位)';
    const one = `${i + 1}. [${f.severity || 'major'}] ${loc} — ${(f.comment || '').slice(0, 500)}`;
    if (total + one.length > maxChars) { parts.push(`……（其余 ${verdict.findings.length - i} 条略，全文见暂存的评论文件）`); break; }
    parts.push(one);
    total += one.length;
  }
  return parts.join('\n');
}

async function notify(ctx, markdown, log) {
  try {
    await sendMarkdown(ctx, markdown);
    log({ actor: 'bot', action: 'notify', outcome: 'ok' });
  } catch (err) {
    log({ actor: 'bot', action: 'notify', outcome: 'failure', reason: String(err.message || err).slice(0, 300) });
    console.error('[notify 失败]', err.message);
  }
}

// 测试门禁：AI 评审 pass 只置「审查」；「测试」必须等 gate 流水线对该 head sha 构建为绿
// 才置（force 仅用于对抗门禁不同步，CI 结论已先经网关核实）。红/取消不置并通知；无记录则等下轮。
async function ensureTestGate(ctx, repoOpts, detail, record) {
  const repo = repoOpts.repo;
  const sha = detail.head?.sha;
  if (!repoOpts.gatePipelineFile || !sha) return;
  if (record.verdict !== 'pass' || record.testedForSha === sha) return;
  if (detail.draft) return;
  if (detail.user?.login === ctx.botLogin && !repoOpts.approveOwnPrs) return;

  let build;
  try {
    build = await findGateBuild({
      repo, fileName: repoOpts.gatePipelineFile,
      baseRef: detail.base?.ref || 'main', prNumber: detail.number, headSha: sha,
      token: ctx.goToken,
    });
  } catch (err) {
    ctx.log({ actor: 'bot', action: 'gate-query', subject: `${repo}#${detail.number}`, outcome: 'failure', reason: String(err.message || err).slice(0, 200) });
    return;
  }

  if (!build.found) {
    ctx.log({ actor: 'bot', action: 'gate-wait', subject: `${repo}#${detail.number}`, outcome: 'ok', reason: 'pr-gate 无该 sha 构建记录' });
    return;
  }

  if (build.status === 'SUCCESS') {
    if (ctx.dryRun) {
      console.log(`[dry-run] 将置测试门禁（pr-gate 构建 #${build.buildNumber} 绿）`);
      return;
    }
    try {
      await ctx.client.testPull(repo, detail.number, true);
      record.testedForSha = sha;
      ctx.log({ actor: 'bot', action: 'test-gate', subject: `${repo}#${detail.number}`, outcome: 'ok', reason: `pr-gate#${build.buildNumber}=SUCCESS` });
      await notify(ctx,
        `## PR 测试门禁已置\n\n**${repo} #${detail.number}** ${detail.title}\n\npr-gate 构建 #${build.buildNumber} 为 SUCCESS（已核实 CI 绿），已置「测试」检查项。\n\n[查看 PR](${detail.html_url})`,
        ctx.log);
    } catch (err) {
      ctx.log({ actor: 'bot', action: 'test-gate', subject: `${repo}#${detail.number}`, outcome: 'failure', reason: String(err.message || err).slice(0, 200) });
    }
  } else if (build.status === 'FAILED' || build.status === 'CANCELED') {
    if (!ctx.dryRun && record.redNotifiedSha !== sha) {
      record.redNotifiedSha = sha;
      ctx.log({ actor: 'bot', action: 'test-gate', subject: `${repo}#${detail.number}`, outcome: 'blocked', reason: `pr-gate#${build.buildNumber}=${build.status}` });
      await notify(ctx,
        `## PR CI 未通过，未置测试\n\n**${repo} #${detail.number}** ${detail.title}\n\npr-gate 构建 #${build.buildNumber} 状态 ${build.status}。AI 评审虽为 pass，但 CI 未绿，按规则不置「测试」；等作者修复后新构建绿了会自动补置。\n\n[查看 PR](${detail.html_url})`,
        ctx.log);
    }
  }
  // RUNNING/WAITING 等状态：下轮再查
}

// 审查门禁：评审 pass 即置「审查通过」。Gitee 不允许作者审自己的 PR，本人 PR 须带 force（仅仓库管理员生效）。
async function ensureApproved(ctx, repoOpts, detail, record) {
  const { client, dryRun, log, botLogin } = ctx;
  const repo = repoOpts.repo;
  const sha = detail.head?.sha;
  const isOwnPr = detail.user?.login === botLogin;
  if (!repoOpts.autoApprove || detail.draft) return '跳过（未启用自动 approve 或 PR 为草稿）';
  if (isOwnPr && !repoOpts.approveOwnPrs) return '作者本人 PR，需人工处理';
  if (record.approvedForSha === sha) return '本 sha 已 approve 过';

  const fresh = await client.getPull(repo, detail.number);
  if (fresh.state !== 'open') return '跳过（PR 已不是 open）';
  if (fresh.head?.sha !== sha) return '跳过（评审期间有新提交，下一轮重评）';
  if (dryRun) return 'dry-run：将 approve';

  try {
    await client.approvePull(repo, detail.number, { force: isOwnPr });
    record.approvedForSha = sha;
    log({ actor: 'bot', action: 'approve', subject: `${repo}#${detail.number}`, outcome: 'ok', reason: `sha=${sha.slice(0, 10)}${isOwnPr ? ' force' : ''}` });
    return isOwnPr ? '已 approve（本人 PR，force）' : '已 approve';
  } catch (err) {
    const msg = `approve 失败: ${String(err.message || err).slice(0, 200)}`;
    log({ actor: 'bot', action: 'approve', subject: `${repo}#${detail.number}`, outcome: 'failure', reason: msg.slice(0, 200) });
    return msg;
  }
}

async function reviewAndAct(ctx, repoCfg, pr, detail, record) {
  const { config, client, root, dryRun, log } = ctx;
  const repo = repoCfg.repo;

  let files, truncated;
  try {
    ({ files, truncated } = await client.listPullFiles(repo, pr.number, config.review?.maxDiffChars || 150_000));
    if (files.length === 0) {
      record.verdict = 'pass';
      record.summary = '无代码改动';
      record.reviewedAt = new Date().toISOString();
      return { verdict: record, skipNotify: false, noDiff: true };
    }
    // Gitee files 接口对个别文件会给不出补丁文本（与令牌无关）→ 有“声明了变更却无补丁”的文件就用本地 git 兜底重算
    const changeCount = f => (Number(f.additions) || 0) + (Number(f.deletions) || 0);
    const patchLen = f => (f.patch ? f.patch.length : 0);
    if (files.some(f => changeCount(f) > 0 && patchLen(f) === 0)) {
      try {
        ({ files, truncated } = gitDiffFiles({
          repo, number: pr.number, baseRef: detail.base?.ref || 'main',
          botRoot: root, seedPath: repoCfg.localPath,
          maxChars: config.review?.maxDiffChars || 150_000, exec: config.exec,
        }));
        log({ actor: 'bot', action: 'diff-fallback-git', subject: `${repo}#${pr.number}`, outcome: 'ok', reason: `files=${files.length}` });
      } catch (err) {
        record.lastError = `Gitee 未返回补丁文本，且 git 兜底失败：${String(err.message || err).slice(0, 200)}`;
        log({ actor: 'bot', action: 'diff-fallback-git', subject: `${repo}#${pr.number}`, outcome: 'failure', reason: String(err.message || err).slice(0, 200) });
        return { verdict: null, error: record.lastError };
      }
    }

    // 空 diff 守卫：文件声明有增删但补丁内容全空 = 取 diff 异常，拒绝盲评（防"没看代码就 pass"）
    const declaredChanges = files.reduce((n, f) => n + changeCount(f), 0);
    const patchTotal = files.reduce((n, f) => n + patchLen(f), 0);
    if (declaredChanges > 0 && patchTotal === 0) {
      record.lastError = `diff 内容为空（声明 ${declaredChanges} 行变更但无补丁文本），拒绝盲评`;
      return { verdict: null, error: record.lastError };
    }
  } catch (err) {
    record.lastError = `取 diff 失败: ${String(err.message || err).slice(0, 200)}`;
    return { verdict: null, error: record.lastError };
  }

  let verdict;
  try {
    verdict = runReview({ repo, pr: detail, files, truncated, config, exec: config.exec });
  } catch (err) {
    record.lastError = String(err.message || err).slice(0, 300);
    return { verdict: null, error: record.lastError };
  }

  record.lastError = null;
  record.verdict = verdict.verdict;
  record.summary = verdict.summary || '';
  record.findingsCount = verdict.findings.length;
  record.reviewedAt = new Date().toISOString();

  if (verdict.verdict === 'pass') {
    const approveOutcome = await ensureApproved(ctx, repoCfg, detail, record);
    return { verdict, approveOutcome };
  }

  const commentText = buildCommentText(repo, pr, verdict);
  if (dryRun) {
    console.log(`[dry-run] 将暂存评论到 ${repo}#${pr.number}`);
  } else {
    writePending(root, repo, pr.number, commentText);
    record.pending = true;
  }
  log({ actor: 'bot', action: 'stage-comment', subject: `${repo}#${pr.number}`, outcome: 'ok', reason: `findings=${verdict.findings.length}` });
  return { verdict, commentText };
}

export async function runRound({ config, dryRun = false, log }) {
  const { GiteeClient, resolveToken } = await import('./gitee.mjs');
  const client = new GiteeClient({ token: resolveToken(config.credentials), log });
  const state = loadState(config._root);
  const ctx = { config, client, root: config._root, dryRun, log };

  const me = await client.currentUser();
  const botLogin = me.login;
  ctx.goToken = resolveToken(config.credentials);
  ctx.botLogin = botLogin;

  for (const entry of config.repos || []) {
    const repoOpts = repoCfg(config, entry.repo);
    const repo = repoOpts.repo;
    const rec = repoRecord(state, repo);
    log({ actor: 'bot', action: 'poll', subject: repo, outcome: 'ok' });

    let pulls;
    try {
      pulls = await client.listOpenPulls(repo);
    } catch (err) {
      log({ actor: 'bot', action: 'poll', subject: repo, outcome: 'failure', reason: String(err.message || err).slice(0, 200) });
      console.error(`[${repo}] 拉取 PR 列表失败:`, err.message);
      continue;
    }

    const openNumbers = new Set();
    for (const pr of pulls) {
      openNumbers.add(String(pr.number));
      const detail = await client.getPull(repo, pr.number);
      const sha = detail.head?.sha;
      const key = String(pr.number);
      const prev = rec.prs[key];
      const isDraft = detail.draft === true;
      const fresh = !prev;

      // 草稿：跳过评审，只通知到达
      if (isDraft && repoOpts.skipDrafts) {
        if (fresh) {
          rec.prs[key] = { sha, draft: true, skipped: true, title: detail.title, author: detail.user?.login };
          log({ actor: 'bot', action: 'arrive', subject: `${repo}#${pr.number}`, outcome: 'ok', reason: 'draft' });
          if (!dryRun) {
            await notify(ctx,
              `## PR 到达（草稿，跳过评审）\n\n**${repo} #${pr.number}** ${detail.title}\n作者：${detail.user?.login}\n\n[查看 PR](${detail.html_url})`,
              log);
          }
        }
        continue;
      }

      const needReview =
        fresh ||
        (prev && prev.sha !== sha) ||
        (prev && prev.skipped) ||      // 之前是草稿，现在转正式
        (prev && prev.lastError);      // 上轮评审失败，重试

      if (!needReview) {
        prev.draft = isDraft;
        prev.skipped = false;
        // 门禁补齐（不重评）：评审已 pass 但审查/测试还没置上的（中途失败、或规则变更后）
        if (prev.verdict === 'pass' && prev.sha === sha) {
          const approvedBefore = prev.approvedForSha;
          await ensureApproved(ctx, repoOpts, detail, prev);
          if (prev.approvedForSha === sha && approvedBefore !== sha) {
            await notify(ctx,
              `## PR 审查已置\n\n**${repo} #${pr.number}** ${detail.title}\n\n评审结论沿用（pass），已补置「审查通过」。\n\n[查看 PR](${detail.html_url})`,
              log);
          }
          await ensureTestGate(ctx, repoOpts, detail, prev);
        }
        continue;
      }

      if (prev && prev.sha !== sha && prev.pending) {
        removePending(config._root, repo, pr.number);
        prev.pending = false;
        log({ actor: 'bot', action: 'invalidate-pending', subject: `${repo}#${pr.number}`, outcome: 'ok', reason: 'PR 有新提交' });
      }

      console.log(`[${repo}] 评审 PR #${pr.number}: ${detail.title}`);
      log({ actor: 'bot', action: 'review-start', subject: `${repo}#${pr.number}`, outcome: 'ok', reason: fresh ? 'new' : prev.sha !== sha ? 'updated' : prev.skipped ? 'undrafted' : 'retry' });

      const result = await reviewAndAct(ctx, repoOpts, pr, detail, rec.prs[key] = rec.prs[key] || {});

      if (result.error) {
        console.error(`[${repo}] PR #${pr.number} 评审失败:`, result.error);
        // 同一 sha 只通知一次（纯二进制 PR 会持续触发空 diff 守卫，避免每轮刷屏）；重试照常
        if (!dryRun && rec.prs[key].lastErrorSha !== sha) {
          rec.prs[key].lastErrorSha = sha;
          await notify(ctx,
            `## PR 评审失败（下一轮自动重试）\n\n**${repo} #${pr.number}** ${detail.title}\n\n原因：${result.error}\n\n[查看 PR](${detail.html_url})`,
            log);
        }
        continue;
      }

      const { verdict, approveOutcome, commentText } = result;
      rec.prs[key].sha = sha;
      rec.prs[key].draft = isDraft;
      rec.prs[key].skipped = false;
      rec.prs[key].title = detail.title;
      rec.prs[key].author = detail.user?.login;

      if (!dryRun && verdict) {
        if (verdict.verdict === 'pass') {
          const gateLine = repoOpts.gatePipelineFile
            ? `\n\n测试门禁：每轮检查 pr-gate，绿后自动置「测试」${repoOpts.approveOwnPrs ? '' : '（本人 PR 除外）'}`
            : '';
          await notify(ctx,
            `## PR 评审通过\n\n**${repo} #${pr.number}** ${detail.title}\n作者：${detail.user?.login} ｜ ${detail.head?.ref} → ${detail.base?.ref}\n\n${verdict.summary || ''}\n\n[查看 PR](${detail.html_url})\n\n处理：${approveOutcome}${gateLine}`,
            log);
        } else {
          await notify(ctx,
            `## PR 评审发现 ${verdict.findings.length} 个问题\n\n**${repo} #${pr.number}** ${detail.title}\n作者：${detail.user?.login} ｜ ${detail.head?.ref} → ${detail.base?.ref}\n\n${findingsForNotify(verdict)}\n\n评论**未发出**。确认后运行：\n\`node ${config._root}\\cli.mjs send ${repo} ${pr.number}\`\n（可先编辑 state/pending/ 下对应文件）\n\n[查看 PR](${detail.html_url})`,
            log);
        }
      } else if (dryRun && verdict) {
        console.log(`[dry-run] verdict=${verdict.verdict} approveOutcome=${approveOutcome}`);
        if (commentText) console.log(`[dry-run] 评论草稿:\n${commentText}`);
      }

      if (verdict && verdict.verdict === 'pass') {
        await ensureTestGate(ctx, repoOpts, detail, rec.prs[key]);
      }
    }

    // 清理：已不在 open 列表的 PR（已关闭/合并）连同待发评论一起丢掉——关闭的 PR 发不了评论，留着只会误导
    for (const key of Object.keys(rec.prs)) {
      if (openNumbers.has(key)) continue;
      if (rec.prs[key].pending) {
        if (dryRun) {
          console.log(`[dry-run] 将丢弃已关闭 PR 的暂存评论 ${repo}#${key}`);
        } else {
          removePending(config._root, repo, Number(key));
          log({ actor: 'bot', action: 'drop-pending', subject: `${repo}#${key}`, outcome: 'ok', reason: 'PR 已不在 open 列表' });
        }
      }
      delete rec.prs[key];
    }

    // 每仓库落盘一次，中途崩溃只丢当前仓库的进度
    if (!dryRun) saveState(config._root, state);
  }

  if (!dryRun) saveState(config._root, state);
  return { state };
}
