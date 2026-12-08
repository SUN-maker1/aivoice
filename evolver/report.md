# 进化报告（给教练的介入建议）

## 当前状态
- 最优基因评估：平均 23693 分，到达 level 4，胜 0
- 最近 0 局：最高 level 0，最高分 0
- 死因分布：

## 最优基因
```json
{
  "bossPulseEnergy": 13.887479194845858,
  "bossPulseRange": 3.6247321879017704,
  "bossPhaseEnergy": 23.55658975730329,
  "bossPhaseRange": 5.342254613357614,
  "bossDashEnergy": 25.02941995227839,
  "bossDashRange": 3.2499540012591623,
  "bossKeepDist": 1.7727556693916156,
  "bossEnemyPenalty": 2.336021195583802,
  "enemyNearRange": 1.572438856812955,
  "normalPhaseEnergy": 45.138140921919295,
  "normalPulseEnergy": 28.56167564259614,
  "enemyPenalty": 4.246622642725647,
  "foodWeight": 1.4783113292495544
}
```

## 判断
- 尚未通关（通关=odyssey level≥5）。当前卡在 level 4
- 参数进化已把数字调到较优；若连续多轮 bestLevel 不涨，说明是**策略结构**触顶，需要 AI 介入改结构。

## 给 AI 的结构改进方向（按优先级）
1. **BOSS 战逃生**：BOSS charge（直线冲刺）和环形弹幕是主要死因时，加入"预警闪避"——检测 boss.charge>0 时侧移。
2. **激光规避**：被激光命中多时，读 s.lasers 的 fixed 坐标，提前离开该行/列。
3. **地雷**：地雷致死多时，把 mines 加入 lethal 判定。
4. **能量管理**：若技能常因能量不足放不出，降低技能的触发能量阈值或优先吃 core 回能。
5. **新增结构参数**：上面任意一项加进 policy.gene.js 的 GENES，train.mjs 会自动把它纳入进化。

## 操作
- AI 只需改一次 policy.gene.js 的结构，然后重启 train.mjs，本地进程会继续无限进化，无需逐轮介入。
