// 教练改写版 v2：吸取教训「v1 避敌过度导致 timeout」——只躲真正致命的格子，其余大胆吃核心。
export function decide(s) {
  if (s.state === 'upgrade') return { dx: 1, dy: 0 };
  if (s.state !== 'playing' || !s.head) return { dx: 1, dy: 0 };
  const H = s.head, D = s.direction;
  const dirs = [
    { dx: 1, dy: 0 }, { dx: -1, dy: 0 }, { dx: 0, dy: 1 }, { dx: 0, dy: -1 },
  ];
  const body = new Set(s.snake.slice(1).map((p) => `${p.x},${p.y}`));
  const walls = new Set(s.walls.map((p) => `${p.x},${p.y}`));
  // 只把敌人/BOSS中心当危险（不再扩一圈，避免过度保守）
  const hazards = new Set(s.enemies.map((e) => `${Math.floor(e.x)},${Math.floor(e.y)}`));
  if (s.boss) hazards.add(`${Math.floor(s.boss.x)},${Math.floor(s.boss.y)}`);

  const lethal = (x, y) => x < 0 || y < 0 || x >= s.cols || y >= s.rows ||
    body.has(`${x},${y}`) || walls.has(`${x},${y}`);
  const risky = (x, y) => lethal(x, y) || hazards.has(`${x},${y}`);

  const goals = s.pickups.filter((p) => p.type === 'core' || p.type === 'prism');
  const list = (goals.length ? goals : s.pickups).filter((p) => p.x >= 0 && p.x < s.cols && p.y >= 0 && p.y < s.rows);
  let best = null, bd = Infinity;
  for (const p of list) {
    const d = Math.abs(p.x - H.x) + Math.abs(p.y - H.y);
    if (d < bd) { bd = d; best = p; }
  }

  const moves = dirs.filter((d) => !(d.dx === -D.x && d.dy === -D.y));
  // 排序：优先非致命 + 离食物近 + 非危险
  const scored = moves.map((d) => {
    const nx = H.x + d.dx, ny = H.y + d.dy;
    const dist = best ? Math.abs(nx - best.x) + Math.abs(ny - best.y) : 0;
    const danger = risky(nx, ny) ? 1000 : 0;
    const dead = lethal(nx, ny) ? 10000 : 0;
    return { d, score: dead + danger + dist };
  }).sort((a, b) => a.score - b.score);
  const chosen = scored[0].d;

  let skill = null;
  if (s.boss && s.energy >= 45 && (s.cooldowns.pulse || 0) <= 0) skill = 'pulse';
  if (!skill && risky(H.x + chosen.dx, H.y + chosen.dy) && !lethal(H.x + chosen.dx, H.y + chosen.dy)) {
    if (s.energy >= 35 && (s.cooldowns.phase || 0) <= 0) skill = 'phase';
  }
  return skill ? { dx: chosen.dx, dy: chosen.dy, skill } : { dx: chosen.dx, dy: chosen.dy };
}
