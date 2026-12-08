// 复盘分析器：从经验库汇总失败分布，输出教练摘要（喂给大模型）。
// 只喂失败摘要 + 代表性样本，不把整局轨迹塞进上下文（省 token）。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJsonl, parseArgs } from './core.mjs';

export function analyze(records, lessons = [], meta = {}) {
  const n = records.length;
  const successes = records.filter((r) => r.success === true).length;
  const causes = {};
  const failures = [];
  for (const r of records) {
    if (r.success === true) continue;
    const c = r.failureCause || 'unknown';
    causes[c] = (causes[c] || 0) + 1;
    failures.push({ seed: r.seed, cause: c, score: r.score, tail: (r.trace || []).slice(-5) });
  }
  const sorted = Object.entries(causes).sort((a, b) => b[1] - a[1]);
  const label = meta.label || '任务';
  const digest = {
    task: meta.task || 'unknown',
    totalRuns: n,
    successes,
    successRate: n ? +(successes / n).toFixed(3) : 0,
    failureDistribution: Object.fromEntries(sorted),
    topFailure: sorted[0] ? { cause: sorted[0][0], count: sorted[0][1] } : null,
    knownLessons: lessons,
    representativeFailures: Object.fromEntries(
      sorted.map(([cause]) => [cause, failures.filter((f) => f.cause === cause).slice(0, 3)])
    ),
    coachPrompt: buildCoachPrompt(label, successes, n, sorted, lessons, meta),
  };
  return digest;
}

function buildCoachPrompt(label, successes, n, sorted, lessons, meta) {
  const lines = [
    `【${label}】本轮 ${n} 次尝试，成功 ${successes} 次，成功率 ${n ? Math.round((successes / n) * 100) : 0}%。`,
    '失败分布：' + (sorted.length ? sorted.map(([c, k]) => `${c}=${k}`).join(', ') : '无'),
  ];
  if (meta.goal) lines.push('目标：' + meta.goal);
  if (sorted.length) {
    const [top, count] = sorted[0];
    lines.push(`首要问题是「${top}」，出现 ${count} 次。请针对这个原因修改策略脚本。`);
  }
  if (lessons.length) {
    lines.push('已有教训（必须遵守，不要重复踩坑）：');
    lessons.forEach((l) => lines.push('- ' + (typeof l === 'string' ? l : JSON.stringify(l))));
  }
  lines.push('请输出：1) 新的策略脚本（完整 decide 函数）；2) 新增的教训条目（如有）。');
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const a = parseArgs(process.argv);
  const records = readJsonl(path.resolve(a.in));
  let lessons = [];
  if (a.lessons && fs.existsSync(path.resolve(a.lessons))) lessons = JSON.parse(fs.readFileSync(path.resolve(a.lessons), 'utf8'));
  let meta = {};
  if (a.meta && fs.existsSync(path.resolve(a.meta))) meta = JSON.parse(fs.readFileSync(path.resolve(a.meta), 'utf8'));
  const digest = analyze(records, lessons, meta);
  if (a.out) {
    fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
    fs.writeFileSync(path.resolve(a.out), JSON.stringify(digest, null, 2), 'utf8');
  }
  console.log(digest.coachPrompt);
}
