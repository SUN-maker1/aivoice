// 迭代协调器：跑局→复盘→(大模型改策略)→A/B 对测→晋升。
// 本脚本不调用大模型。"改策略"由 WorkBuddy 读 digest 后完成，成本只在决策点发生。
//
// phase1 --task <task.mjs> --policy <policy.mjs> --runs N --seed S --out <exp.jsonl> --digest <d.json> --lessons <l.json> --meta <meta.json>
// phase2 --task <task.mjs> --current <pA.mjs> --candidate <pB.mjs> --runs N --seed S --registry <reg.json>

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBatch, readJsonl, parseArgs } from './core.mjs';
import { analyze } from './analyze.mjs';

const phase = process.argv[2];
const a = parseArgs(process.argv, 3);

const maxSteps = a.maxsteps ? Number(a.maxsteps) : undefined;

if (phase === 'phase1') {
  const runs = Number(a.runs || 20);
  const summary = await runBatch({
    taskPath: a.task, policyPath: a.policy, runs,
    seedBase: Number(a.seed || 1000), out: a.out, collectTrace: true, maxSteps,
  });
  const readLessons = () => (a.lessons && fs.existsSync(path.resolve(a.lessons)))
    ? JSON.parse(fs.readFileSync(path.resolve(a.lessons), 'utf8')) : [];
  const readMeta = () => (a.meta && fs.existsSync(path.resolve(a.meta)))
    ? JSON.parse(fs.readFileSync(path.resolve(a.meta), 'utf8')) : {};
  const records = a.out ? readJsonl(path.resolve(a.out)).slice(-runs) : [];
  const digest = analyze(records, readLessons(), readMeta());
  if (a.digest) {
    fs.mkdirSync(path.dirname(path.resolve(a.digest)), { recursive: true });
    fs.writeFileSync(path.resolve(a.digest), JSON.stringify(digest, null, 2), 'utf8');
  }
  console.log('批量结果：' + JSON.stringify(summary));
  console.log('\n=== 给教练（大模型）的复盘摘要 ===\n');
  console.log(digest.coachPrompt);
} else if (phase === 'phase2') {
  const runs = Number(a.runs || 40);
  const seed = Number(a.seed || 5000);
  const cur = await runBatch({ taskPath: a.task, policyPath: a.current, runs, seedBase: seed, maxSteps });
  const cand = await runBatch({ taskPath: a.task, policyPath: a.candidate, runs, seedBase: seed, maxSteps });
  const promote = cand.successRate > cur.successRate ||
    (cand.successRate === cur.successRate && cand.avgScore > cur.avgScore);
  console.log(JSON.stringify({
    current: { successRate: cur.successRate, avgScore: cur.avgScore },
    candidate: { successRate: cand.successRate, avgScore: cand.avgScore },
    decision: promote ? 'PROMOTE_CANDIDATE' : 'KEEP_CURRENT',
  }, null, 2));
  if (promote && a.registry) {
    const p = path.resolve(a.registry);
    let reg = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : { versions: [] };
    reg.current = {
      policyPath: path.resolve(a.candidate), successRate: cand.successRate,
      avgScore: cand.avgScore, at: new Date().toISOString(),
    };
    reg.versions.push(reg.current);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(reg, null, 2), 'utf8');
    console.log('已更新策略注册表：' + p);
  }
} else {
  console.error('未知阶段，请用 phase1 或 phase2');
  process.exit(1);
}
