# 操作流程

## 触发场景

用户想让 AI 自动玩游戏通关、反复调试代码、优化提示词/参数，或任何"重复尝试→看反馈→改进"的迭代任务。

## 标准流程

### 第一步：分类与接入

判断任务属于哪类：
- 游戏通关 → 参考 `assets/examples/game/`
- 代码调试 → 参考 `assets/examples/code-fix/`
- 提示词优化 → 参考 `assets/examples/prompt-opt/`
- 参数调优 → 参考 `assets/examples/param-tune/`
- 新场景 → 按 `adapter-spec.md` 写任务适配器

网页游戏若未暴露状态对象，先加 `window.__GAME_ADAPTER__`。

### 第二步：建三张表

工作目录下建 `experience.jsonl`、`policy-registry.json`、`lessons.json`。

### 第三步：Phase 1 批量跑 + 复盘

```bash
node <plugin>/skills/evolver/scripts/iterate.mjs phase1 \
  --task <task.js> --policy <policy.js> \
  --runs 20 --seed 1000 \
  --out experience.jsonl --digest digest.json \
  --lessons lessons.json --meta meta.json
```

输出 coachPrompt。**大模型读它，改写策略脚本**，并把规律写入 lessons.json（长期记忆）。

### 第四步：Phase 2 A/B 对测 + 晋升

```bash
node <plugin>/skills/evolver/scripts/iterate.mjs phase2 \
  --task <task.js> \
  --current <旧策略.js> --candidate <新策略.js> \
  --runs 40 --seed 5000 --registry policy-registry.json
```

候选成功率更高（或持平但分数更高）才晋升。

### 第五步：重复

重复第三、四步，直到成功率不再提升。

## 关键约束

- 实时循环里不调用大模型；模型只在复盘点介入。
- 种子固定，A/B 对测公平。
- 只喂复盘摘要，不读整份经验库。
- 教训落盘，跨轮积累。

## 首次验证（推荐先跑）

用内置示例确认引擎可用：

```bash
cd <plugin>/skills/evolver
# 游戏：v1 vs v2
node scripts/iterate.mjs phase2 --task assets/examples/game/task.js \
  --current assets/examples/game/policy.v1.js \
  --candidate assets/examples/game/policy.v2.js --runs 30 --seed 5000
# 预期：current 0.1 → candidate 1.0，PROMOTE_CANDIDATE

# 参数调优
node scripts/iterate.mjs phase2 --task assets/examples/param-tune/task.js \
  --current assets/examples/param-tune/policy.v1.js \
  --candidate assets/examples/param-tune/policy.v2.js --runs 20 --seed 5000
# 预期：0 → 1.0，PROMOTE_CANDIDATE
```
