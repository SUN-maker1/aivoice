// 场景：游戏自动通关（贪吃蛇 + BOSS）。任务适配器示例。
// 统一接口：createTask(seed) -> task{ observe, step, result }

export function createTask(seed = 1, opts = {}) {
  const W = opts.width || 15, H = opts.height || 15;
  const MAX = opts.maxCores || 12, BOSS_AT = opts.bossAt || 6;
  let rs = seed >>> 0;
  const rnd = () => ((rs = (rs * 1664525 + 1013904223) >>> 0) / 4294967296);
  let snake, food, boss, dir, ate, steps, done, success, failureCause;

  function spawn() {
    const free = [];
    for (let x = 0; x < W; x++) for (let y = 0; y < H; y++)
      if (!snake.some((s) => s.x === x && s.y === y) && !(boss && boss.x === x && boss.y === y)) free.push({ x, y });
    return free.length ? free[Math.floor(rnd() * free.length)] : null;
  }
  function reset() {
    const cx = Math.floor(W / 2), cy = Math.floor(H / 2);
    snake = [{ x: cx, y: cy }, { x: cx - 1, y: cy }, { x: cx - 2, y: cy }];
    dir = { x: 1, y: 0 }; ate = 0; steps = 0; done = false; success = false; failureCause = null; boss = null;
    food = spawn();
  }
  function observe() {
    return {
      width: W, height: H, snake: snake.map((s) => ({ ...s })), head: { ...snake[0] },
      food: food ? { ...food } : null, boss: boss ? { ...boss } : null,
      dir: { ...dir }, ate, steps, maxCores: MAX,
    };
  }
  function step(action) {
    if (done) return;
    const M = { up: { x: 0, y: -1 }, down: { x: 0, y: 1 }, left: { x: -1, y: 0 }, right: { x: 1, y: 0 } };
    const nd = M[action];
    if (!nd) { done = true; failureCause = 'invalid_action'; return; }
    if (nd.x === -dir.x && nd.y === -dir.y) { done = true; failureCause = 'reverse'; return; }
    dir = nd;
    const h = snake[0], nx = h.x + dir.x, ny = h.y + dir.y;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) { done = true; failureCause = 'wall'; return; }
    if (snake.slice(0, -1).some((s) => s.x === nx && s.y === ny)) { done = true; failureCause = 'self'; return; }
    if (boss && boss.x === nx && boss.y === ny) { done = true; failureCause = 'boss'; return; }
    const eating = food && nx === food.x && ny === food.y;
    snake.unshift({ x: nx, y: ny });
    if (eating) {
      ate++; food = spawn();
      if (ate === BOSS_AT && !boss) { const b = spawn(); boss = b ? { ...b } : null; }
    } else snake.pop();
    if (boss && steps % 2 === 0) {
      const bx = boss.x + Math.sign(h.x - boss.x), by = boss.y + Math.sign(h.y - boss.y);
      const cand = [{ x: bx, y: boss.y }, { x: boss.x, y: by }].filter(
        (p) => p.x >= 0 && p.y >= 0 && p.x < W && p.y < H && !snake.some((s) => s.x === p.x && s.y === p.y));
      if (cand.length) boss = cand[Math.floor(rnd() * cand.length)];
    }
    steps++;
    if (ate >= MAX) { done = true; success = true; }
    if (steps > W * H * 6 && !done) { done = true; failureCause = 'timeout'; }
  }
  function result() {
    return {
      success, done, failureCause: success ? null : failureCause,
      score: ate * 10, ate, cleared: success,
    };
  }
  reset();
  return { observe, step, result, reset };
}
