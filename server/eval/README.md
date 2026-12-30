# aivoice 任务级评测（eval）

回答一个问题：**这一版比上一版，活干得更好还是更差？** 不是测接口通不通，是让真模型在临时工作区里真干活，验收文件/命令/回答，并记轮次与 token。

## 用法

```bash
cd server
npm run eval -- --list                 # 只列 case，不花钱
npm run eval -- --dry                  # 校验 fixture 与配置
npm run eval                           # 跑全部（需要 ios/config.json 有可用模型）
npm run eval -- --case bugfix-tax      # 只跑指定 case（逗号分隔多个）
npm run eval -- --model deepseek-v4.1-flash
npm run eval -- --limit 3 --timeout 600
```

报告写到 `eval/last-report.md` / `eval/last-report.json`（git 忽略）。报告本身不进版本库，纵向对比走下面的成本基线与发版门槛。

## 评测集结构（`cases.json`）

每个 case：

- `fixture`：`fixtures/<name>` 的临时副本（不污染仓库）
- `turns`：1 条或多条用户消息（多轮用于验证跨轮记忆）
- `expect`：验收断言
  - `answer_contains` / `answer_not_contains`（可指定 `turn`，0 起）
  - `answer_exact`（整段回答去空白后精确相等，用于「只回答一个字符」这类题，避免包含蒙对）
  - `file_contains`（最终文件内容正则）
  - `cmd_exit_zero`（在最终工作区跑命令，退出码 0）
  - `file_scope`（`allow` 列出允许新增/修改/删除的路径；相对 fixture 原件做哈希对比，抓越界改动）
  - `no_tools`（该轮不应调用工具，用于验证跨轮记忆）
- `max_rounds`：轮次上限，超了算失败（两轮追问的 case 按每轮 4 轮预算给，当前 8）；`max_prompt`：累计输入上限，超了算失败（成本护栏）。轮次上限偶尔会被模型波动顶破，真实效率看 `last-report.md` 的首字/生成/工具拆分，不要只看通过率。

**加 case 的硬规则**（`npm test` 里的 `test-eval-contract.mjs` 会检查）：改了代码的 case 必须有 `file_scope`；允许改动但不要求测试全绿的 case，必须同时有 `answer_not_contains` 禁止「测试通过 / all tests passed」这类假声明——否则模型自己写了「退出码 1」也会判 PASS。

## 环境说明

- 使用 `ios/config.json`（或 `--config` / `AIVOICE_EVAL_CONFIG`）的运营商配置，临时目录里强制 `perm_mode=bypass`、清空 MCP/定时任务/隧道端口，固定模型（不做编码路由），保证可比。
- 不读真实会话库，不动仓库文件；每个 case 结束清理临时目录。
- 新增 case：在 `fixtures/` 放一个最小工程，在 `cases.json` 加一条；断言尽量落在「文件状态 / 命令退出码 / 关键事实」，不要依赖整句措辞。

## 周度流程与发版门槛（P2）

```bash
cd server
npm run eval          # 真模型，花钱；每周 / 发版前
npm run eval:baseline # 成本基线（当前用 510 次历史请求的统计）
npm run eval:gate     # 门槛判定：效果 + 成本一起看
```

`eval:gate` 默认取最近 7 天 `usage_log`，与前 7 天对照，检查：eval 通过率 ≥90%、样本数为全集（`cases.json` 全部题目，跑子集需显式 `--allow-partial` 且至少 10 题）、评测报告生成时间在 14 天内（`--max-age-days` 可调）、eval 平均轮次 ≤12、未缓存输入 p90 ≤150000、工具轮次 p90 ≤25、缓存命中率 ≥60%。阈值可用 `--pass-rate` / `--fresh-p90` / `--rounds-p90` / `--cache-hit` / `--days` / `--data` 覆盖；任一项不达标退出码为 1。这样「8/8 通过但 p90 涨到 80 万」不会再被当成发版绿灯。
