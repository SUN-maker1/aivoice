// 教练改写版 v1：从 v0 复盘（死因 combat）出发，加入避障、避敌、技能使用。
export function decide(s) {
  if (s.state === 'upgrade') return { dx: 1, dy: 0 };
  if (s.state !== 'playing' || !s.head) return { dx: 1, dy: 0 };

  const H = s.head, D = s.direction, COLS = s.cols, ROWS = s.rows;
  const dirs = [
    { dx: 1, dy: 0, name: 'right' }, { dx: -1, dy: 0, name: 'left' },
    { dx: 0, dy: 1, name: 'down' }, { dx: 0, dy: -1, name: 'up' },
  ];
  const body = new Set(s.snake.slice(1).map((p) => `${p.x},${p.y}`));
  const walls = new Set(s.walls.map((p) => `${p.x},${p.y}`));
  const hazards = new Set();
  for (const e of s.enemies) {
    const ex = Math.floor(e.x), ey = Math.floor(e.y);
    hazards.add(`${ex},${ey}`);
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) hazards.add(`${ex+dx},${ey+dy}`);
  }
  if (s.boss) {
    const bx = Math.floor(s.boss.x), by = Math.floor(s.boss.y);
    for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) hazards.add(`${bx+dx},${by+dy}`);
  }
  const safe = (x, y) => x >= 0 && y >= 0 && x < COLS && y < ROWS &&
    !body.has(`${x},${y}`) && !walls.has(`${x},${y}`) && !hazards.has(`${x},${y}`);

  // 目标：最近 core/prism
  const goals = s.pickups.filter((p) => p.type === 'core' || p.type === 'prism');
  const list = goals.length ? goals : s.pickups;
  const valid = list.filter((p) => p.x >= 0 && p.x < COLS && p.y >= 0 && p.y < ROWS);
  let best = null, bd = Infinity;
  for (const p of valid) {
    const d = Math.abs(p.x - H.x) + Math.abs(p.y - H.y);
    if (d < bd) { bd = d; best = p; }
  }

  const candidates = dirs.filter((d) => {
    if (d.dx === -D.x && d.dy === -D.y) return false; // 禁止反向
    return safe(H.x + d.dx, H.y + d.dy);
  });

  let chosen = null;
  if (best && candidates.length) {
    candidates.sort((a, b) => {
      const da = Math.abs(H.x + a.dx - best.x) + Math.abs(H.y + a.dy - best.y);
      const db = Math.abs(H.x + b.dx - best.x) + Math.abs(H.y + b.dy - best.y);
      return da - db;
    });
    chosen = candidates[0];
  } else if (candidates.length) {
    chosen = candidates[0];
  }

  // 技能：BOSS 战用 pulse；危险时 phase/dash
  let skill = null;
  if (s.boss && s.energy >= 45 && (s.cooldowns.pulse || 0) <= 0) skill = 'pulse';
  const forward = { x: H.x + D.x, y: H.y + D.y };
  const inDanger = !safe(forward.x, forward.y);
  if (inDanger && !skill) {
    if (s.energy >= 35 && (s.cooldowns.phase || 0) <= 0) skill = 'phase';
    else if (s.energy >= 25 && (s.cooldowns.dash || 0) <= 0) skill = 'dash';
  }

  const dir = chosen || dirs.find((d) => !(d.dx === -D.x && d.dy === -D.y)) || dirs[0];
  return skill ? { dx: dir.dx, dy: dir.dy, skill } : { dx: dir.dx, dy: dir.dy };
}
