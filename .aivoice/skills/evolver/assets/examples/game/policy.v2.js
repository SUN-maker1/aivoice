// 教练改写后的策略：BFS 找食物，避免自撞/撞墙。演示复盘后胜率跃升。
export function decide(state) {
  const { head, food, boss, dir, snake, width: W, height: H } = state;
  const DIRS = { up: {x:0,y:-1}, down: {x:0,y:1}, left: {x:-1,y:0}, right: {x:1,y:0} };
  const inB = (x,y) => x>=0 && y>=0 && x<W && y<H;
  const occ = (x,y) => snake.some((s)=>s.x===x&&s.y===y) || (boss&&boss.x===x&&boss.y===y);
  function stepToward(target) {
    const seen = new Set([`${head.x},${head.y}`]);
    const q = [{ x:head.x, y:head.y, first:null }];
    while (q.length) {
      const c = q.shift();
      if (c.x===target.x && c.y===target.y) return c.first;
      for (const [name,d] of Object.entries(DIRS)) {
        const nx=c.x+d.x, ny=c.y+d.y, k=`${nx},${ny}`;
        const isTail = snake.length && snake[snake.length-1].x===nx && snake[snake.length-1].y===ny;
        if (!inB(nx,ny) || seen.has(k) || (occ(nx,ny)&&!isTail)) continue;
        seen.add(k); q.push({ x:nx, y:ny, first:c.first||name });
      }
    }
    return null;
  }
  const cur = dir.x===1?'right':dir.x===-1?'left':dir.y===1?'down':'up';
  const opp = { up:'down', down:'up', left:'right', right:'left' };
  let move = food ? stepToward(food) : null;
  if (move && move!==opp[cur]) return move;
  for (const [name,d] of Object.entries(DIRS)) {
    if (name===opp[cur]) continue;
    const nx=head.x+d.x, ny=head.y+d.y;
    if (inB(nx,ny)&&!occ(nx,ny)) return name;
  }
  return Object.keys(DIRS).find((n)=>n!==opp[cur]);
}
