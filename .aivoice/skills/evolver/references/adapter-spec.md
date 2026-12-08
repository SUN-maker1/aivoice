# 任务适配器接口规范

## 统一接口

一套引擎驱动所有场景，靠的是任务与策略的统一接口。

### 任务适配器（task module）

导出 `createTask(seed, options)`，返回一个对象：

```js
{
  observe()        // 返回状态快照（纯数据，可序列化），给策略看
  step(action)     // 执行策略给出的动作，推进任务一步
  result()         // 返回 { success, done, failureCause, score, ... }
}
```

- `success: true` 或 `done: true` 表示任务结束。两者皆非则继续循环。
- `failureCause` 是失败原因字符串（如 `wall` / `self` / `tests_still_failing` / `max_steps`），复盘靠它归因。
- `score` 是数值分数，用于 A/B 对测的次要比较。
- `observe()` 应尽量返回纯数据；复杂对象会被降采样（数组记为 `[N项]`）以免撑爆上下文。

### 策略（policy module）

导出 `decide(state)`，返回 `action`：

```js
export function decide(state) {
  // state 来自 task.observe()
  return action; // 任意可被 task.step 理解的值：'up' / {dx,dy} / 代码字符串 / 提示词字符串
}
```

这是大模型唯一改的东西。真实运行时它是本地纯函数，零延迟。

### 三张表（工作目录）

| 文件 | 内容 |
|---|---|
| `experience.jsonl` | 每次尝试一行：`{ seed, success, failureCause, score, steps, trace }` |
| `policy-registry.json` | `{ current: {policyPath, successRate, ...}, versions: [...] }` |
| `lessons.json` | 教训字符串数组，如 `["BOSS 战必须先锁定目标", "前方有敌人不要直行"]` |

## 四类场景示例

### game（游戏通关）
`assets/examples/game/task.js`：贪吃蛇 + BOSS。动作是方向字符串。已验证 v1 10% → v2 100%。

### param-tune（参数调优）
`assets/examples/param-tune/task.js`：二维参数搜索。动作是 `{dx,dy}`。任务暴露 `gradX/gradY` 梯度反馈，策略利用它收敛。已验证 v1 0% → v2 100%。

### code-fix（代码调试）
`assets/examples/code-fix/task.js`：真实跑测试。动作是补丁后的完整源码字符串。配置：
```bash
export EVOLVER_TARGET_FILE=/path/to/target.js
export EVOLVER_TEST_CMD="node ./test.js"
```

### prompt-opt（提示词优化）
`assets/examples/prompt-opt/task.js`：评测集打分。动作是候选提示词字符串。替换 `scorePrompt()` 接真实模型评测。

## 网页游戏接入（Playwright）

页面需暴露适配器：

```js
window.__GAME_ADAPTER__ = {
  observe()  // 状态快照：{ 位置, 敌人, 目标, 分数, 阶段 }
  step(action)   // 执行动作：'up'|'down'|'left'|'right'|'dash'
  reset(seed)    // 固定种子重开，A/B 才公平
  result()       // { success, done, failureCause, score }
}
```

Playwright 驱动伪代码：

```js
await page.goto(url);
await page.addScriptTag({ content: policySource });
const r = await page.evaluate(async (n) => {
  const A = window.__GAME_ADAPTER__;
  A.reset(seed);
  for (let i = 0; i < n; i++) {
    const st = A.observe();
    const a = window.__decide(st);
    A.step(a);
    const res = A.result();
    if (res.success || res.done) return res;
  }
  return { success: false, failureCause: 'timeout' };
});
```

Playwright 未安装：`npm i playwright && npx playwright install chromium`。

## 接入新场景清单

1. 写 `createTask(seed)`，实现 observe/step/result。
2. 写初始策略 `policy.v1.js` 的 `decide(state)`。
3. 写 `meta.json`（task / label / goal）。
4. 跑 phase1 拿到复盘摘要，教练据此写 `policy.v2.js`。
5. 跑 phase2 对测，胜率高则晋升。
