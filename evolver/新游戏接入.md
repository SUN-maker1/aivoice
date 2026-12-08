# 新游戏接入指南

## 核心认知：什么通用、什么要重写

| 组件 | 通用性 | 换游戏怎么办 |
|---|---|---|
| `train.mjs` 引擎 | **完全通用** | 不用动。它只认 `createTask(seed)` + `observe/step/result` |
| `train.mjs` 的遗传算法 | **完全通用** | 不用动。种群/精英/变异/交叉与游戏无关 |
| `report.mjs` 报告 | **完全通用** | 不用动（改读新 game 的死因即可） |
| `task.js` 适配器 | **游戏特定** | 要重写：怎么启动游戏、读哪些状态、动作怎么下发 |
| `policy.gene.js` 策略 | **游戏特定** | 要重写：这个游戏的目标、危险、技能逻辑，以及可调基因 |

**一句话**：引擎不用碰，每款新游戏只写「适配器 + 策略」两个文件。

## 接入流程（AI 引用 skill 后按此做）

### 第 1 步：探测游戏引擎类型

读用户给的游戏文件，判断属于哪类：

- **A 类 · CommonJS/ESM 逻辑引擎**（如 `game.js` 导出 `class` 或 `module.exports`）
  → 最理想，Node 里直接 `require`/`import`，确定性可复现。走下面第 2 步。
- **B 类 · 单 HTML 内联脚本**（如 `deepseek-snake.html`，状态挂在 `window.XXX`）
  → 提取内联 JS 到独立文件，或在 Node 里用轻量 DOM 模拟；若引擎无法脱离浏览器，走 C 类。
- **C 类 · 只能浏览器运行的游戏**
  → 用 `window.__GAME_ADAPTER__` 暴露 observe/step/reset/result（见 adapter-spec.md），Playwright 驱动。确定性稍差，但仍可批量。

### 第 2 步：生成 task.js 适配器

复制 `evolver/task.js` 为 `evolver/<新游戏>/task.js`，改这几处：

1. **加载引擎**：`const Game = require('新引擎.js')`（A 类）；B/C 类按探测结果改
2. **createTask(seed)**：
   - 用固定种子 RNG（mulberry32），保证 A/B 对测公平
   - `game.start(...)` 用新游戏的启动参数
3. **observe()**：返回给策略看的状态。必须含：
   - `head`/主角位置、`score`、`state`（游戏阶段）
   - 目标列表（要吃/要达成什么）、障碍/敌人列表
   - 可用技能及其冷却、地图宽高
   - 字段命名可以不同，但**策略里要对应**
4. **step(action)**：把策略的动作翻译成游戏操作（如 `queueDirection` / 按键 / 调方法），再 `tick(dt)` 推进一帧
5. **result()**：`{ success, done, failureCause, score, level }`
   - `success=true` 或 `done=true` 表示结束
   - `failureCause` 是可归类的死因字符串（撞墙/撞自己/被敌人打/超时…）
6. **引擎 bug 兜底**：`try { game.tick } catch { 判为战斗失败 }`，避免批量跑局中断

### 第 3 步：生成 policy.gene.js 策略

复制 `evolver/policy.gene.js` 为 `evolver/<新游戏>/policy.gene.js`，改：

1. **GENE_DEFAULTS / BOUNDS**：把游戏特定的参数换成新游戏的决策阈值
   - 例：贪吃蛇是 bossPulseRange/enemyNearRange；射击游戏可能是 aimTolerance/dodgeRange
2. **decide(state)**：按新游戏的目标写决策逻辑
   - 通用骨架：识别致命格 → 朝目标走 → 危险时放技能 → BOSS/高级阶段特殊处理
   - 所有阈值都从 `G` 基因读，不要写死数字（这样能进化）
3. 接口不变：`decide(state) -> { 动作 }`，动作格式与 task.js 的 step 对应

### 第 4 步：训练

```
ws_run_command {
  "kind": "cmd",
  "command": "D:\\work\\aivoice\\ios\\tools\\node\\node.exe evolver\\<新游戏>\\train.mjs ... --out evolver\\<新游戏>\\best.json",
  "background": true
}
```

（若新游戏目录里没有 train.mjs，直接用 `evolver/train.mjs`，通过参数指定 task/policy 路径——需要 train.mjs 支持从参数加载，见下）

### 第 5 步：卡关时

跑 `report.mjs` 生成结构报告，AI 只改一次 `policy.gene.js` 的结构，再重启训练。

## 让 train.mjs 支持任意 task/policy（增强）

当前 train.mjs 硬编码 `import './task.js'` 和 `'./policy.gene.js'`。为支持多游戏，改成从参数读：

```
node train.mjs --task <新游戏/task.js> --policy <新游戏/policy.gene.js> --out <新游戏/best.json>
```

实现：在 train.mjs 顶部用动态 import 加载 `--task` / `--policy` 指定路径，缺省仍是同目录。

## 验证新游戏接入成功

跑 1 轮小样本：
```
node train.mjs --rounds 1 --pop 4 --seeds 2 --maxsteps 5000 --out /tmp/test.json
```
能打印出「轮1 | 分XXX | 关X」就说明接口对了，可以放开无限跑。
