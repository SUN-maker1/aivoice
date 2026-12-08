// 进化报告：从 best.json + 最近经验生成"给 AI 的结构改进建议"。
// 用途：当参数进化触顶（卡在某关不再提升）时，AI 只需读这一份报告，改一次策略结构即可，
// 不需要每轮都输入输出。这是"本地进程持续训练 + AI 偶尔介入"的分工。
// 用法：node report.mjs [--best best.json] [--exp exp.jsonl] [--out report.md]

import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
function arg(k, d) { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; }
const BEST = path.resolve(arg('best', 'best.json'));
const EXP = path.resolve(arg('exp', 'exp.jsonl'));
const OUT = path.resolve(arg('out', 'report.md'));

function readJsonl(f) {
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
}

const best = fs.existsSync(BEST) ? JSON.parse(fs.readFileSync(BEST, 'utf8')) : null;
const exp = readJsonl(EXP);
const recent = exp.slice(-40);
const deaths = {};
let maxLevel = 0, bestScore = 0;
for (const r of recent) {
  const c = r.failureCause || (r.success ? 'win' : 'unknown');
  deaths[c] = (deaths[c] || 0) + 1;
  if (r.level > maxLevel) maxLevel = r.level;
  if (r.score > bestScore) bestScore = r.score;
}

const lines = [
  '# 进化报告（给教练的介入建议）',
  '',
  '## 当前状态',
  best ? `- 最优基因评估：平均 ${best.eval?.avgScore ?? '?'} 分，到达 level ${best.eval?.bestLevel ?? '?'}，胜 ${best.eval?.wins ?? 0}` : '- 尚无 best.json',
  `- 最近 ${recent.length} 局：最高 level ${maxLevel}，最高分 ${bestScore}`,
  '- 死因分布：' + Object.entries(deaths).sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c}=${n}`).join(', '),
  '',
  '## 最优基因',
  '```json',
  JSON.stringify(best?.genes || {}, null, 2),
  '```',
  '',
  '## 判断',
];
if (!best || best.eval?.bestLevel < 5) {
  lines.push(`- 尚未通关（通关=odyssey level≥5）。当前卡在 level ${best?.eval?.bestLevel ?? '?'}`);
  lines.push('- 参数进化已把数字调到较优；若连续多轮 bestLevel 不涨，说明是**策略结构**触顶，需要 AI 介入改结构。');
  lines.push('');
  lines.push('## 给 AI 的结构改进方向（按优先级）');
  lines.push('1. **BOSS 战逃生**：BOSS charge（直线冲刺）和环形弹幕是主要死因时，加入"预警闪避"——检测 boss.charge>0 时侧移。');
  lines.push('2. **激光规避**：被激光命中多时，读 s.lasers 的 fixed 坐标，提前离开该行/列。');
  lines.push('3. **地雷**：地雷致死多时，把 mines 加入 lethal 判定。');
  lines.push('4. **能量管理**：若技能常因能量不足放不出，降低技能的触发能量阈值或优先吃 core 回能。');
  lines.push('5. **新增结构参数**：上面任意一项加进 policy.gene.js 的 GENES，train.mjs 会自动把它纳入进化。');
  lines.push('');
  lines.push('## 操作');
  lines.push('- AI 只需改一次 policy.gene.js 的结构，然后重启 train.mjs，本地进程会继续无限进化，无需逐轮介入。');
} else {
  lines.push('- 已达通关（level≥5）！可停止训练或继续优化分数。');
}

fs.writeFileSync(OUT, lines.join('\n') + '\n', 'utf8');
console.log(lines.join('\n'));
