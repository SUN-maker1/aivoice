// 参数化策略：所有决策阈值来自基因对象（由 train.mjs 注入）。
// 这样策略可进化——训练器只需改数字，不需要大模型逐轮参与。

let GENES = null;
export function setGenes(g) { GENES = g; }

const DEFAULT = {
  bossPulseEnergy: 25, bossPulseRange: 6,
  bossPhaseEnergy: 20, bossPhaseRange: 4,
  bossDashEnergy: 15, bossDashRange: 2.5,
  bossKeepDist: 2.0, bossEnemyPenalty: 3,
  enemyNearRange: 1.2,
  normalPhaseEnergy: 20, normalPulseEnergy: 25,
  enemyPenalty: 5, foodWeight: 1,
  laserPenalty: 30, minePenalty: 25, bulletPenalty: 15, chargePenalty: 20,
};

export function decide(s) {
  const G = GENES || DEFAULT;
  if (s.state === 'upgrade') return { dx: 1, dy: 0 };
  if (s.state !== 'playing' || !s.head) return { dx: 1, dy: 0 };
  const H = s.head, D = s.direction;
  const dirs = [{ dx: 1, dy: 0 }, { dx: -1, dy: 0 }, { dx: 0, dy: 1 }, { dx: 0, dy: -1 }];

  const body = new Set(s.snake.slice(1).map((p) => `${p.x},${p.y}`));
  const walls = new Set(s.walls.map((p) => `${p.x},${p.y}`));
  const enemies = s.enemies.map((e) => ({ x: e.x, y: e.y }));
  const lethal = (x, y) => x < 0 || y < 0 || x >= s.cols || y >= s.rows || body.has(`${x},${y}`) || walls.has(`${x},${y}`);
  const enemyNear = (x, y) => enemies.some((e) => Math.hypot(e.x - x, e.y - y) < G.enemyNearRange);

  // 危险格判定：激光行/列、地雷、子弹、BOSS 冲刺路径
  function dangerScore(x, y) {
    let d = 0;
    for (const l of (s.lasers || [])) {
      if (l.horizontal && Math.abs(y - l.fixed) < 0.7) d += G.laserPenalty;
      if (!l.horizontal && Math.abs(x - l.fixed) < 0.7) d += G.laserPenalty;
    }
    for (const m of (s.mines || [])) if (Math.hypot(m.x - x, m.y - y) < 1.0) d += G.minePenalty;
    for (const b of (s.bullets || [])) if (Math.hypot(b.x - x, b.y - y) < 1.2) d += G.bulletPenalty;
    if (s.boss && s.boss.charge > 0) {
      // BOSS 冲刺：沿 angle 方向的直线都危险
      const vx = x - s.boss.x, vy = y - s.boss.y;
      const along = vx * Math.cos(s.boss.angle) + vy * Math.sin(s.boss.angle);
      const perp = Math.abs(-vx * Math.sin(s.boss.angle) + vy * Math.cos(s.boss.angle));
      if (along > 0 && perp < 1.5) d += G.chargePenalty;
    }
    return d;
  }

  let skill = null;
  if (s.boss) {
    const bd = Math.hypot(s.boss.x - H.x, s.boss.y - H.y);
    // 弹幕/地雷贴脸时，pulse 清屏、phase 免伤比贴身磨血更优先。
    // 之前只看 BOSS 距离，弹幕已经进身位还在绕圈，白有技能不用。
    const bulletsNear = (s.bullets || []).some((b) => Math.hypot(b.x - H.x, b.y - H.y) < 5.5);
    const minesNear = (s.mines || []).some((m) => Math.hypot(m.x - H.x, m.y - H.y) < 3.2);
    const dangerNear = bulletsNear || minesNear || (s.lasers || []).length > 0;
    if (s.energy >= G.bossPulseEnergy && (s.cooldowns.pulse || 0) <= 0 && (bd <= G.bossPulseRange || dangerNear)) skill = 'pulse';
    else if (s.energy >= G.bossPhaseEnergy && (s.cooldowns.phase || 0) <= 0 && (bd <= G.bossPhaseRange || dangerNear || enemyNear(H.x, H.y))) skill = 'phase';
    else if (s.energy >= G.bossDashEnergy && (s.cooldowns.dash || 0) <= 0 && bd <= G.bossDashRange) skill = 'dash';

    let bestDir = null, bestScore = -Infinity;
    for (const d of dirs) {
      if (d.dx === -D.x && d.dy === -D.y) continue;
      const nx = H.x + d.dx, ny = H.y + d.dy;
      if (lethal(nx, ny)) continue;
      const dist = Math.hypot(nx - s.boss.x, ny - s.boss.y);
      const score = -Math.abs(dist - G.bossKeepDist) - (enemyNear(nx, ny) ? G.bossEnemyPenalty : 0) - dangerScore(nx, ny);
      if (score > bestScore) { bestScore = score; bestDir = d; }
    }
    const dir = bestDir || dirs.find((d) => !(d.dx === -D.x && d.dy === -D.y)) || dirs[0];
    return skill ? { dx: dir.dx, dy: dir.dy, skill } : { dx: dir.dx, dy: dir.dy };
  }

  if (enemyNear(H.x, H.y) && s.energy >= G.normalPhaseEnergy && (s.cooldowns.phase || 0) <= 0) skill = 'phase';
  else if (enemyNear(H.x + D.x, H.y + D.y) && s.energy >= G.normalPulseEnergy && (s.cooldowns.pulse || 0) <= 0) skill = 'pulse';

  const goals = s.pickups.filter((p) => p.type === 'core' || p.type === 'prism');
  const list = (goals.length ? goals : s.pickups).filter((p) => p.x >= 0 && p.x < s.cols && p.y >= 0 && p.y < s.rows);
  let best = null, bd = Infinity;
  for (const p of list) {
    const d = Math.abs(p.x - H.x) + Math.abs(p.y - H.y);
    if (d < bd) { bd = d; best = p; }
  }
  let bestDir = null, bestScore = -Infinity;
  for (const d of dirs) {
    if (d.dx === -D.x && d.dy === -D.y) continue;
    const nx = H.x + d.dx, ny = H.y + d.dy;
    if (lethal(nx, ny)) continue;
    const dist = best ? Math.abs(nx - best.x) + Math.abs(ny - best.y) : 0;
    const score = -dist * G.foodWeight - (enemyNear(nx, ny) ? G.enemyPenalty : 0) - dangerScore(nx, ny);
    if (score > bestScore) { bestScore = score; bestDir = d; }
  }
  const dir = bestDir || dirs.find((d) => !(d.dx === -D.x && d.dy === -D.y)) || dirs[0];
  return skill ? { dx: dir.dx, dy: dir.dy, skill } : { dx: dir.dx, dy: dir.dy };
}

// 基因取值范围：换游戏时改这里 + DEFAULT + decide 即可，train.mjs 会自动读取
export const GENE_BOUNDS = {
  bossPulseEnergy: [10, 60], bossPulseRange: [2, 10],
  bossPhaseEnergy: [8, 50], bossPhaseRange: [2, 8],
  bossDashEnergy: [8, 40], bossDashRange: [1, 5],
  bossKeepDist: [0.8, 4], bossEnemyPenalty: [0, 8],
  enemyNearRange: [0.5, 3],
  normalPhaseEnergy: [8, 50], normalPulseEnergy: [10, 60],
  enemyPenalty: [0, 12], foodWeight: [0.5, 3],
  laserPenalty: [5, 50], minePenalty: [5, 50], bulletPenalty: [5, 40], chargePenalty: [5, 45],
};

export { DEFAULT as GENE_DEFAULTS };
