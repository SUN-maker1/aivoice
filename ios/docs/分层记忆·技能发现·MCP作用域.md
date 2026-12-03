# 分层记忆 · 技能发现 · MCP 作用域

> 对标 Claude Code / WorkBuddy 的三块升级：记忆分用户/项目两层、技能支持 SKILL.md 自动发现与按需加载、MCP 支持项目级配置。

---

## 一、分层记忆

旧的 `memory_notes` 是一个全局字符串数组——换个项目，记忆还跟着，没法分类、置顶、编辑。现在改成结构化三层：

| 层 | 存哪 | 生效范围 | 例子 |
| --- | --- | --- | --- |
| **用户记忆** | sessions.db `memories`（scope=user） | 跨所有工作区 | "我叫老王""回答用中文" |
| **项目记忆** | sessions.db `memories`（scope=project + ws_id） | 只在绑定该工作区的对话里 | "这个项目用 pnpm""测试命令是 pytest -q" |
| **会话记忆** | `agent_snapshots` + `session_summaries` | 单个会话（重启仍在） | 任务进度、压缩摘要 |

### 怎么用
- **对话里**：直接说「记住：这个项目用 pnpm」——AI 调 `save_memory`，绑定工作区时默认存**项目记忆**，否则存用户记忆。也可以明确说「记住到用户记忆」。
- **界面上**：设置 →「分层记忆」，切换用户/项目，新增/编辑/删除/置顶/搜索。置顶的优先注入且不易被预算裁掉。
- **自动迁移**：启动时把旧的 `memory_notes` 自动迁成用户记忆（幂等，不会重复）。

### 技术细节
- 记忆按 `置顶 → 更新时间` 排序注入 system prompt，总预算 6000 字，超出的条数会提示（可让我按需查询）。
- 历史摘要现在**落盘**到 `session_summaries`，重启后按内容 md5 复用，不再每次重复花 token 摘要。
- 旧接口 `/api/memory` 保留兼容；新接口 `/api/memories` 支持完整 CRUD。

---

## 二、技能（Skill）升级

旧的 skills 是 config.json 里的一个数组，启用后**全文硬塞进 system prompt**——几个技能就能挤掉一大块上下文。现在按 Claude Code 的 Agent Skills 模式重做：

### 1. SKILL.md 完整 frontmatter
```yaml
---
name: code-review
description: |
  审查代码质量
  重点看边界条件和错误处理
allowed-tools: [ws_read_file, ws_grep, ws_edit_file]
version: 1.2
---
# 审查流程
1. 先读代码……
```
支持单行和多行（`|` / `>`）描述、`allowed-tools` 数组、版本号。导入时全解析并保存。

### 2. 项目目录自动发现（技能跟着项目走）
在这些位置放 `SKILL.md`，绑定工作区后自动出现，无需手动导入：
- `.aivoice/skills/<技能名>/SKILL.md`
- `skills/<技能名>/SKILL.md`
- `.claude/skills/<技能名>/SKILL.md`
- `.aivoice/skills/*.md`（单文件）

项目技能同名时**覆盖**用户技能——项目自己的规矩优先。

### 3. 渐进式披露（省 token 的关键）
system prompt 里现在**只放技能的名字 + 一句话简介**（清单），不再塞正文。模型判断要用某个技能时，调用 `use_skill` 工具把完整指令加载进来，再按其中要求执行。

> 这就是 Claude Code 的三级披露：元数据常驻 → 指令按需 → 资源再按需。技能正文最多 30000 字，清单总预算 6000 字。

### 接口
- `/api/skills/discovered?ws_id=…`：列出工作区自动发现的技能
- `/api/skills/all?ws_id=…`：用户 + 项目技能的合并视图（模型实际看到的）
- 原有 skills CRUD 和导入接口保持兼容

---

## 三、MCP 作用域

### 1. 项目级 `.mcp.json`
借鉴 Claude Code 的 `--scope project`：在工作区根目录放 `.mcp.json`（也支持 `.aivoice/mcp.json`）：

```json
{
  "mcpServers": {
    "proj-db": { "command": "npx", "args": ["-y", "@mcp/sqlite", "data.db"] }
  }
}
```

绑定该工作区的对话会自动加载这些服务器；切到别的工作区就消失——**项目工具只在该项目生效**。项目同名服务器覆盖用户级的。

### 2. 修了一个致命 bug
之前**导出配置再导入，所有 MCP 服务器都会丢**——`IMPORT_FIELDS` 白名单漏了 `mcp_servers`。现已补上，同时加入 `hooks`、`commands`。换电脑迁移配置终于完整了。

### 3. 配置校验与接口
- `/api/mcp/validate`：保存前校验名字/URL/command/args/env，前端能给即时错误提示
- `/api/mcp/discovered?ws_id=…`：项目发现的服务器
- `/api/mcp/all?ws_id=…`：用户 + 项目合并视图，带 `scope` / `source` / `enabled`
- `/api/mcp/servers/{name}/scope`：把服务器在用户级和项目级之间迁移（写入项目 `.mcp.json`）

---

## 四、给你的组合建议

- **项目交接**：把团队规范写成 `.aivoice/skills/*/SKILL.md`，把项目专用工具写进 `.mcp.json`，两个文件随 git 提交——新人拉下来，AI 立刻懂这个项目、会用这些工具。
- **跨项目偏好**：个人习惯（称呼、回答风格）存用户记忆；项目约定存项目记忆，不再互相污染。
- **省 token**：技能多了也不用担心——清单只占几百字，正文用到才加载。
