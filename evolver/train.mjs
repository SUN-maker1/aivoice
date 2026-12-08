// 自主进化训练器（通用）：本地进程自己无限跑，不需要 AI 每轮介入。
// 遗传算法：种群评估 → 按适应度排序 → 精英保留 → 变异/交叉 → 下一代 → 一直循环。
// 用法：node train.mjs [--task <task.js>] [--policy <policy.js>] [--rounds N] [--pop 12] [--seeds 4] [--maxsteps 8000] [--out best.json]
// --task / --policy 不传则默认同目录 task.js / policy.gene.js。
// 策略模块需导出 decide / setGenes / GENE_DEFAULTS，可选导出 GENE_BOUNDS（基因取值范围）。
// 不传 --rounds 则无限跑，Ctrl+C 停止（会保存当前最优）。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
function arg(k, d) { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; }
const ROUNDS = Number(arg('rounds', 0)); // 0 = 无限
const POP = Number(arg('pop', 12));      // 种群大小
const SEEDS = Number(arg('seeds', 4));   // 每个个体评估几局
const MAXSTEPS = Number(arg('maxsteps', 8000));
const SEED_BASE = Number(arg('seedbase', 1000));
const OUT = path.resolve(arg('out', 'best.json'));
const ELITE = Math.max(2, Math.floor(POP * 0.3));
const MUT_RATE = 0.35, MUT_SCALE = 0.25;

// 动态加载 task / policy（支持任意游戏，不写死文件名）
// 默认路径相对脚本所在目录，这样从任意 cwd 调用都能跑
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const taskPath = arg('task', '') ? path.resolve(arg('task')) : path.join(HERE, 'task.js');
const policyPath = arg('policy', '') ? path.resolve(arg('policy')) : path.join(HERE, 'policy.gene.js');
const taskMod = await import(pathToFileURL(taskPath).href);
const policyMod = await import(pathToFileURL(policyPath).href);
const createTask = taskMod.createTask;
const { decide, setGenes, GENE_DEFAULTS } = policyMod;

// 基因范围：策略模块导出 GENE_BOUNDS 优先；否则从默认值自动推导 ±N 倍
const GENE_BOUNDS = policyMod.GENE_BOUNDS || null;
const BOUNDS = GENE_BOUNDS || Object.fromEntries(
  Object.entries(GENE_DEFAULTS).map(([k, v]) => {
    if (typeof v !== 'number') return [k, [-100, 100]];
    const span = Math.max(Math.abs(v) * 2, 1);
    return [k, [v - span, v + span]];
  })
);
const KEYS = Object.keys(GENE_DEFAULTS);

function clampG(g) {
  const out = {};
  for (const k of KEYS) {
    const [lo, hi] = BOUNDS[k];
    out[k] = Math.max(lo, Math.min(hi, g[k]));
  }
  return out;
}
function randomG() {
  const g = {};
  for (const k of KEYS) {
    const [lo, hi] = BOUNDS[k];
    g[k] = lo + Math.random() * (hi - lo);
  }
  return clampG(g);
}
function mutate(g) {
  const out = { ...g };
  for (const k of KEYS) {
    if (Math.random() < MUT_RATE) {
      const [lo, hi] = BOUNDS[k];
      const span = (hi - lo) * MUT_SCALE;
      out[k] = g[k] + (Math.random() * 2 - 1) * span;
    }
  }
  return clampG(out);
}
function crossover(a, b) {
  const out = {};
  for (const k of KEYS) out[k] = Math.random() < 0.5 ? a[k] : b[k];
  return clampG(out);
}

// 评估一个基因：跑 SEEDS 局，返回 { fitness, avgScore, bestLevel, wins }
function evaluate(g) {
  setGenes(g);
  let total = 0, wins = 0, bestLevel = 0;
  for (let i = 0; i < SEEDS; i++) {
    const seed = SEED_BASE + i;
    const task = createTask(seed, { maxSteps: MAXSTEPS });
    let steps = 0;
    while (steps < MAXSTEPS) {
      const st = task.observe();
      const a = decide(st);
      task.step(a || { dx: 1, dy: 0 });
      steps++;
      const r = task.result();
      if (r.done) break;
    }
    const r = task.result();
    total += r.score || 0;
    if (r.success) wins++;
    if (r.level > bestLevel) bestLevel = r.level;
  }
  const avgScore = total / SEEDS;
  // 适应度：通关最重要，其次关卡，再其次分数
  const fitness = wins * 100000 + bestLevel * 10000 + avgScore;
  return { fitness, avgScore: Math.round(avgScore), bestLevel, wins };
}

// ---- 主循环 ----
let best = null, bestEval = null;
const stateFile = OUT.replace(/\.json$/, '.state.json');
if (fs.existsSync(OUT)) {
  try {
    const d = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    if (d.genes) {
      // 兼容旧基因：新增的基因用默认值补齐，避免 undefined 导致策略失效
      const merged = { ...GENE_DEFAULTS, ...d.genes };
      best = clampG(merged);
      bestEval = d.eval || null;
      console.log('载入已有最优基因' + (Object.keys(merged).length > Object.keys(d.genes).length ? '（已补齐新增基因）' : ''));
    }
  } catch {}
}

let pop = best ? [best] : [];
while (pop.length < POP) pop.push(best ? mutate(best) : randomG());

let round = 0;
const t0 = Date.now();
function save() {
  fs.writeFileSync(OUT, JSON.stringify({ genes: best, eval: bestEval, at: new Date().toISOString() }, null, 2), 'utf8');
  fs.writeFileSync(stateFile, JSON.stringify({ round, bestEval, genes: best, elapsedSec: Math.round((Date.now() - t0) / 1000) }, null, 2), 'utf8');
}
function stop() {
  if (best) save();
  console.log(`\n已停止。最优：${JSON.stringify(bestEval)} 保存在 ${OUT}`);
  process.exit(0);
}
process.on('SIGINT', stop);

console.log(`启动自主进化：种群${POP} × ${SEEDS}局 × ${MAXSTEPS}帧，${ROUNDS ? ROUNDS + '轮' : '无限轮'}`);

while (ROUNDS === 0 || round < ROUNDS) {
  round++;
  const scored = pop.map((g) => ({ g, e: evaluate(g) }));
  scored.sort((a, b) => b.e.fitness - a.e.fitness);
  const top = scored[0];
  const improved = !bestEval || top.e.fitness > bestEval.fitness;
  if (improved) { best = { ...top.g }; bestEval = { ...top.e }; save(); }
  // 进度每轮落盘：训练面板和 aivoice 里读到的轮数持续更新，不再只在破纪录时刷新
  fs.writeFileSync(stateFile, JSON.stringify({ round, bestEval, genes: best, elapsedSec: Math.round((Date.now() - t0) / 1000) }, null, 2), 'utf8');

  const elite = scored.slice(0, ELITE).map((x) => x.g);
  const next = [...elite];
  while (next.length < POP) {
    if (Math.random() < 0.5 && elite.length >= 2) {
      const a = elite[Math.floor(Math.random() * elite.length)];
      const b = elite[Math.floor(Math.random() * elite.length)];
      next.push(mutate(crossover(a, b)));
    } else {
      next.push(mutate(elite[Math.floor(Math.random() * elite.length)]));
    }
  }
  pop = next;

  const mins = ((Date.now() - t0) / 60000).toFixed(1);
  console.log(
    `轮${String(round).padStart(3)} | ${mins}min | 本轮最佳 分${top.e.avgScore} 关${top.e.bestLevel} 胜${top.e.wins}${improved ? ' ★新最优' : ''} | 全局最优 分${bestEval.avgScore} 关${bestEval.bestLevel}`
  );
}
stop();
