// 场景：参数调优。在二维参数空间搜索最优解（模拟"目标函数评估"）。
// 任务暴露梯度反馈（有限差分），策略学会利用它 => 展示同一引擎用于非游戏任务。

export function createTask(seed = 1, opts = {}) {
  let rs = seed >>> 0;
  const rnd = () => ((rs = (rs * 1664525 + 1013904223) >>> 0) / 4294967296);
  const target = { x: opts.tx ?? 4.5, y: opts.ty ?? 4.5 };
  const noisy = opts.noisy !== false;
  let x = opts.startX ?? 0, y = opts.startY ?? 0;
  let steps = 0, done = false, success = false, failureCause = null, best = -Infinity;

  function scoreAt(px, py, useNoise = true) {
    const d2 = (px - target.x) ** 2 + (py - target.y) ** 2;
    const base = 100 / (1 + d2);
    return useNoise && noisy ? base + (rnd() - 0.5) * 2 : base;
  }
  function observe() {
    const e = 0.4;
    // 梯度符号：探测两轴哪边分数更高（无噪声，模拟有限差分）
    const gx = scoreAt(x + e, y, false) - scoreAt(x - e, y, false);
    const gy = scoreAt(x, y + e, false) - scoreAt(x, y - e, false);
    return {
      x: +x.toFixed(2), y: +y.toFixed(2), steps, best: +best.toFixed(2),
      score: +scoreAt(x, y, false).toFixed(2),
      gradX: Math.sign(gx), gradY: Math.sign(gy),
    };
  }
  function step(action) {
    if (done) return;
    let dx = 0, dy = 0;
    if (typeof action === 'string') {
      const M = { right:[1,0], left:[-1,0], up:[0,1], down:[0,-1] };
      if (M[action]) [dx, dy] = M[action];
    } else if (action && typeof action === 'object') {
      dx = action.dx || 0; dy = action.dy || 0;
    }
    x = Math.max(-10, Math.min(10, x + dx));
    y = Math.max(-10, Math.min(10, y + dy));
    const s = scoreAt(x, y);
    if (s > best) best = s;
    steps++;
    if (best >= 98) { done = true; success = true; }
    else if (steps >= 40) { done = true; failureCause = 'max_steps'; }
  }
  function result() {
    return {
      success, done, failureCause: success ? null : failureCause,
      score: Math.round(best), best: +best.toFixed(2), finalX: +x.toFixed(2), finalY: +y.toFixed(2),
    };
  }
  return { observe, step, result };
}
