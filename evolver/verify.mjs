// 通关验收：用当前最优基因在固定种子上复跑，确认是否真的 victory。
// 用法：node evolver/verify.mjs [状态文件] [种子列表] [maxSteps]
// 例：node evolver/verify.mjs evolver/best.state.json 1000,1001,1002,1003 12000
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const statePath = path.resolve(argv[0] || path.join(HERE, 'best.state.json'));
const seeds = (argv[1] || '1000,1001,1002,1003').split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
const maxSteps = Number(argv[2] || 12000);

const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const genes = state.genes;
if (!genes) throw new Error('状态文件里没有 genes 字段：' + statePath);

const taskMod = await import(pathToFileURL(path.join(HERE, 'task.js')).href);
const policyMod = await import(pathToFileURL(path.join(HERE, 'policy.gene.js')).href);
policyMod.setGenes(genes);

let wins = 0;
const rows = [];
for (const seed of seeds) {
  const task = taskMod.createTask(seed, { maxSteps });
  let steps = 0;
  while (steps < maxSteps) {
    const st = task.observe();
    const action = policyMod.decide(st);
    task.step(action || { dx: 1, dy: 0 });
    steps++;
    const r = task.result();
    if (r.done) break;
  }
  const r = task.result();
  if (r.success) wins++;
  rows.push({ seed, 通关: r.success ? '是' : '否', 分数: r.score, 关卡: r.level, 步数: r.steps, 死因: r.failureCause || '-' });
}
console.table(rows);
console.log(`通关 ${wins}/${seeds.length}，来源：${statePath}，maxSteps=${maxSteps}`);
process.exit(wins > 0 ? 0 : 1);
