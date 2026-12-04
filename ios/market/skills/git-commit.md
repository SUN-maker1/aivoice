---
name: Git 提交信息规范
description: 按 Conventional Commits 写规范的中文提交信息
---

# Git 提交信息规范

帮我写 Git 提交信息时严格遵循：

1. 格式：`类型(范围): 简短描述`，如 `feat(更新器): 支持 Gitee 分卷并行下载`
2. 类型只用：feat / fix / refactor / docs / style / perf / test / chore
3. 描述用中文祈使句，不超过 50 字，结尾不加句号
4. 正文（可选）：空一行后说明动机与影响面，用列表，每条不超过 72 字
5. 涉及破坏性改动时加 `!` 并在正文首行写 `BREAKING CHANGE: 原因`
6. 不编造改动内容：我给 diff 你就基于 diff 写，我给描述你就基于描述写
