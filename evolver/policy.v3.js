// 教练改写版 v3：针对死因 combat。核心教训——
// 1) pulse 是清弹+伤 BOSS 主力，能量够(>=pulse cost)且 BOSS 在范围内就放，不要攒着；
// 2) phase 提供无敌帧，危险/贴 BOSS 时开，可无伤磨血；
// 3) dash 贴身 BOSS 能直接磨血且短暂无敌；
// 4) 非 BOSS 阶段用 BFS 朝核心，避免撞墙/自撞。
export function decide(s) {
  if (s.state === 'upgrade') return { dx: 1, dy: 0 };
  if (s.state !== 'playing' || !s.head) return { dx: 1, dy: 0 };
  const H = s.head, D = s.direction;
  const dirs = [{ dx: 1, dy: 0 }, { dx: -1, dy: 0 }, { dx: 0, dy: 1 }, { dx: 0, dy: -1 }];

  const body = new Set(s.snake.slice(1).map((p) => `${p.x},${p.y}`));
  const walls = new Set(s.walls.map((p) => `${p.x},${p.y}`));
  const enemies = s.enemies.map((e) => ({ x: e.x, y: e.y }));
  const lethal = (x, y) => x < 0 || y < 0 || x >= s.cols || y >= s.rows || body.has(`${x},${y}`) || walls.has(`${x},${y}`);
  // 敌人距离危险（1.2 格内）
  const enemyNear = (x, y) => enemies.some((e) => Math.hypot(e.x - x, e.y - y) < 1.2);

  // === BOSS 战策略 ===
  let skill = null;
  if (s.boss) {
    const bd = Math.hypot(s.boss.x - H.x, s.boss.y - H.y);
    // pulse：能量>=25 且 BOSS 在 5 格内（radius≈1.5）→ 主力输出+清弹
    if (s.energy >= 25 && (s.cooldowns.pulse || 0) <= 0 && bd <= 6) skill = 'pulse';
    // phase 无敌：贴身或近身时开，免伤且可磨血
    else if (s.energy >= 20 && (s.cooldowns.phase || 0) <= 0 && (bd <= 4 || enemyNear(H.x, H.y))) skill = 'phase';
    // dash：贴身磨血 + 短无敌
    else if (s.energy >= 15 && (s.cooldowns.dash || 0) <= 0 && bd <= 2.5) skill = 'dash';
    // 目标：靠近 BOSS（贴身磨血），但别撞上去
    let bestDir = null, bestScore = -Infinity;
    for (const d of dirs) {
      if (d.dx === -D.x && d.dy === -D.y) continue;
      const nx = H.x + d.dx, ny = H.y + d.dy;
      if (lethal(nx, ny)) continue;
      const dist = Math.hypot(nx - s.boss.x, ny - s.boss.y);
      // 想保持 ~2 格距离：太远靠近，太近绕开
      const score = -Math.abs(dist - 2.0) - (enemyNear(nx, ny) ? 3 : 0);
      if (score > bestScore) { bestScore = score; bestDir = d; }
    }
    const dir = bestDir || dirs.find((d) => !(d.dx === -D.x && d.dy === -D.y)) || dirs[0];
    return skill ? { dx: dir.dx, dy: dir.dy, skill } : { dx: dir.dx, dy: dir.dy };
  }

  // === 非 BOSS：朝核心 ===
  if (enemyNear(H.x, H.y) && s.energy >= 20 && (s.cooldowns.phase || 0) <= 0) skill = 'phase';
  else if (enemyNear(H.x + D.x, H.y + D.y) && s.energy >= 25 && (s.cooldowns.pulse || 0) <= 0) skill = 'pulse';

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
    const score = -dist - (enemyNear(nx, ny) ? 5 : 0);
    if (score > bestScore) { bestScore = score; bestDir = d; }
  }
  const dir = bestDir || dirs.find((d) => !(d.dx === -D.x && d.dy === -D.y)) || dirs[0];
  return skill ? { dx: dir.dx, dy: dir.dy, skill } : { dx: dir.dx, dy: dir.dy };
}
