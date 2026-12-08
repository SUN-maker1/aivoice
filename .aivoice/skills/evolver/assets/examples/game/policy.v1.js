// 初始策略：贪心，不避障。演示"会跑但总撞死"。
export function decide(state) {
  const { head, food, dir } = state;
  if (!food) return 'up';
  const dx = food.x - head.x, dy = food.y - head.y;
  const cand = Math.abs(dx) >= Math.abs(dy)
    ? [dx > 0 ? 'right' : 'left', dy > 0 ? 'down' : 'up']
    : [dy > 0 ? 'down' : 'up', dx > 0 ? 'right' : 'left'];
  const opp = { up: 'down', down: 'up', left: 'right', right: 'left' };
  const cur = dir.x === 1 ? 'right' : dir.x === -1 ? 'left' : dir.y === 1 ? 'down' : 'up';
  for (const c of cand) if (c !== opp[cur]) return c;
  return cand[0];
}
