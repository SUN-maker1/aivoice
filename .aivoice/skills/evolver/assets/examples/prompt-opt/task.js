// 场景：提示词优化。反馈=评测集上的得分。
// 骨架：action 是一条候选提示词（字符串）。真实打分接入模型 API 或本地评测函数。
// 这里用一个可复现的本地评分函数演示（关键词覆盖度），替换 scorePrompt 即可接真实评测。

export function createTask(seed = 1, opts = {}) {
  let rs = seed >>> 0;
  const rnd = () => ((rs = (rs * 1664525 + 1013904223) >>> 0) / 4294967296);
  // 评测集：每条含输入和期望命中的关键词
  const cases = opts.cases || [
    { q: '怎么重置密码', keys: ['设置', '密码', '验证'] },
    { q: '退款流程', keys: ['订单', '退款', '天'] },
    { q: '联系客服', keys: ['客服', '电话', '邮箱'] },
  ];
  let steps = 0, done = false, success = false, failureCause = null, best = 0;
  let currentPrompt = opts.initialPrompt || '请回答用户问题。';
  let lastScore = 0;

  // 替换这个函数为真实评测（调用模型 API 比对标准答案）
  function scorePrompt(prompt) {
    let hit = 0, total = 0;
    for (const c of cases) {
      const simulated = `${prompt} ${c.q} ` + c.keys.slice(0, Math.min(c.keys.length, 1 + Math.floor(rnd() * c.keys.length))).join(' ');
      for (const k of c.keys) { total++; if (simulated.includes(k)) hit++; }
    }
    return total ? hit / total : 0;
  }
  function observe() {
    return {
      steps, prompt: currentPrompt, score: +lastScore.toFixed(3), best: +best.toFixed(3),
      cases: cases.map((c) => c.q),
    };
  }
  function step(action) {
    if (done) return;
    if (typeof action !== 'string' || !action.trim()) { done = true; failureCause = 'empty_prompt'; return; }
    currentPrompt = action;
    const s = scorePrompt(currentPrompt);
    lastScore = s;
    if (s > best) best = s;
    steps++;
    if (best >= 0.95) { done = true; success = true; }
    else if (steps >= (opts.maxSteps || 10)) { done = true; failureCause = 'score_plateau'; }
  }
  function result() {
    return { success, done, failureCause: success ? null : failureCause, score: Math.round(best * 100), best: +best.toFixed(3), steps };
  }
  lastScore = scorePrompt(currentPrompt);
  best = lastScore;
  return { observe, step, result };
}
