// 自进化引擎核心：把"游戏"抽象成"任何可评分的可重复任务"。
// 任务适配器（adapter）统一接口：
//   createTask(seed, options) -> task
//   task.observe()            -> 状态快照（纯数据）
//   task.step(action)         -> 执行一个动作
//   task.result()             -> { score, success, failureCause, ... }
// 策略（policy）统一接口：
//   decide(state)             -> action
// 大模型只改 policy，本地程序逐帧执行，零延迟零成本。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function loadModule(p) {
  return import(pathToFileURL(path.resolve(p)).href);
}

// 跑单局。seed 固定 => 完全可复现，A/B 对测才公平。
export function runEpisode(createTask, decide, seed, { maxSteps = 2000, collectTrace = false, traceEvery = 10 } = {}) {
  const task = createTask(seed, { maxSteps });
  const trace = [];
  let steps = 0;
  while (steps < maxSteps) {
    const state = task.observe();
    const action = decide(state);
    if (action === undefined || action === null) {
      return { seed, success: false, failureCause: 'no_action', score: 0, steps, trace };
    }
    if (collectTrace && steps % traceEvery === 0) {
      trace.push({ t: steps, action, snapshot: compact(state) });
    }
    task.step(action);
    steps++;
    const r = task.result();
    // 任务用 success=true 或 done=true 标记结束；两者皆非则继续
    if (r.success === true || r.done === true) {
      return {
        seed, ...r, steps,
        trace: collectTrace ? trace : undefined,
      };
    }
  }
  return { seed, success: false, failureCause: 'timeout', score: 0, steps, trace };
}

// 对状态降采样：只保留标量/短字段，避免整局轨迹塞满上下文
function compact(state) {
  const out = {};
  for (const [k, v] of Object.entries(state || {})) {
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') out[k] = v;
    else if (Array.isArray(v)) out[k] = `[${v.length}项]`;
    else if (v && typeof v === 'object') out[k] = '{对象}';
  }
  return out;
}

export async function runBatch({ taskPath, policyPath, runs, seedBase, out, collectTrace, options, maxSteps }) {
  const { createTask } = await loadModule(taskPath);
  const { decide } = await loadModule(policyPath);
  const records = [];
  for (let i = 0; i < runs; i++) {
    const seed = seedBase + i;
    records.push(runEpisode(createTask, decide, seed, { collectTrace, options, maxSteps }));
  }
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.appendFileSync(path.resolve(out), records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  }
  return summarize(records);
}

export function summarize(records) {
  const n = records.length;
  const successes = records.filter((r) => r.success === true).length;
  const causes = {};
  let totalScore = 0;
  for (const r of records) {
    totalScore += r.score || 0;
    if (r.success !== true) {
      const c = r.failureCause || 'unknown';
      causes[c] = (causes[c] || 0) + 1;
    }
  }
  const sorted = Object.entries(causes).sort((a, b) => b[1] - a[1]);
  return {
    runs: n,
    successes,
    successRate: n ? +(successes / n).toFixed(3) : 0,
    avgScore: n ? Math.round(totalScore / n) : 0,
    failures: Object.fromEntries(sorted),
    topFailure: sorted[0] ? { cause: sorted[0][0], count: sorted[0][1] } : null,
  };
}

export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
}

export function parseArgs(argv, start = 2) {
  const a = {};
  for (let i = start; i < argv.length; i++) {
    if (argv[i].startsWith('--')) a[argv[i].slice(2)] = argv[i + 1]?.startsWith('--') ? true : argv[++i];
  }
  return a;
}
