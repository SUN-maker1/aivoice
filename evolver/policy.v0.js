// 初始策略（探活用）：朝最近核心走，用 queueDirection 转向。
export function decide(s) {
  if (s.state === 'intro' || s.state === 'upgrade') return { dx: 1, dy: 0 };
  if (s.state !== 'playing' || !s.head) return { dx: 1, dy: 0 };
  const goals = s.pickups.filter((p) => p.type === 'core' || p.type === 'prism');
  const list = goals.length ? goals : s.pickups;
  if (!list.length) return null;
  let best = list[0], bd = Infinity;
  for (const p of list) {
    const d = Math.abs(p.x - s.head.x) + Math.abs(p.y - s.head.y);
    if (d < bd) { bd = d; best = p; }
  }
  const dx = best.x - s.head.x, dy = best.y - s.head.y;
  // 不反向
  const d = s.direction;
  if (Math.abs(dx) >= Math.abs(dy)) {
    if (dx > 0 && d.x !== -1) return { dx: 1, dy: 0 };
    if (dx < 0 && d.x !== 1) return { dx: -1, dy: 0 };
    if (dy > 0 && d.y !== -1) return { dx: 0, dy: 1 };
    if (dy < 0 && d.y !== 1) return { dx: 0, dy: -1 };
  } else {
    if (dy > 0 && d.y !== -1) return { dx: 0, dy: 1 };
    if (dy < 0 && d.y !== 1) return { dx: 0, dy: -1 };
    if (dx > 0 && d.x !== -1) return { dx: 1, dy: 0 };
    if (dx < 0 && d.x !== 1) return { dx: -1, dy: 0 };
  }
  return null;
}
