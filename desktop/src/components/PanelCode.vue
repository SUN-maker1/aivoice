<script setup lang="ts">
import { t } from '../lib/i18n'
import { shell, persistShell, type CodeSub } from '../lib/shell'
import { state, toast } from '../lib/state'
import Icon from './Icon.vue'

/** 把常用代码工具做成一键入口：预填提示词到输入框，用户确认后发送（走后端已有的 ws_symbols / ws_review / ws_verify）。 */
function askTool(kind: 'symbols' | 'review' | 'verify') {
  const map = {
    symbols: t('用 ws_symbols 列出工作区的代码符号（函数/类/接口），按文件分组，帮我快速看清结构。'),
    review: t('用 ws_review 审阅本轮改动：只读检查逻辑 bug、边界条件、漏改的引用和回归风险，按严重程度汇报。'),
    verify: t('用 ws_verify 核实本轮任务是否真的完成，指出还没做到的地方，不要只听我的声明。'),
  }
  state.prefill = { text: map[kind], seq: Date.now() }
  toast(t('已填入输入框，确认后发送'))
}
import PanelChanges from './PanelChanges.vue'
import PanelGit from './PanelGit.vue'
import PanelCheckpoints from './PanelCheckpoints.vue'

/** 右面板「代码」页：原「变更」与「源代码」两个页签合并，内部用子页签切换。
 *  本轮变更 = 本对话里 AI 读写过哪些文件（带 diff、可撤销）；
 *  Git 仓库 = 工作区真实 git 状态（暂存 / 提交 / 分支）。 */

function setSub(s: CodeSub) {
  shell.codeSub = s
  persistShell()
}
</script>

<template>
  <div class="pc">
    <div class="pc-sub">
      <button :class="{ on: shell.codeSub === 'changes' }" @click="setSub('changes')">
        <Icon name="diff" :size="13" /><span>{{ t('本轮变更') }}</span>
      </button>
      <button :class="{ on: shell.codeSub === 'git' }" :title="t('真实 Git 状态 / 提交 / 分支')" @click="setSub('git')">
        <Icon name="bolt" :size="13" /><span>{{ t('Git 仓库') }}</span>
      </button>
      <button :class="{ on: shell.codeSub === 'checkpoints' }" :title="t('任务快照、文件级 Diff 与回滚')" @click="setSub('checkpoints')">
        <Icon name="clock" :size="13" /><span>{{ t('检查点') }}</span>
      </button>
    </div>
    <div class="pc-quick">
      <button :title="t('列出代码符号，快速看清结构')" @click="askTool('symbols')"><Icon name="code" :size="12" />{{ t('列符号') }}</button>
      <button :title="t('只读审阅本轮改动')" @click="askTool('review')"><Icon name="diff" :size="12" />{{ t('代码审阅') }}</button>
      <button :title="t('核实本轮任务是否真的完成')" @click="askTool('verify')"><Icon name="check" :size="12" />{{ t('验收') }}</button>
    </div>
    <div class="pc-body">
      <PanelChanges v-if="shell.codeSub === 'changes'" />
      <PanelGit v-else-if="shell.codeSub === 'git'" />
      <PanelCheckpoints v-else />
    </div>
  </div>
</template>

<style scoped>
.pc {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.pc-sub {
  flex: none;
  display: flex;
  gap: 2px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--line);
}
.pc-sub button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--txt-dim);
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
}
.pc-sub button:hover {
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
}
.pc-sub button.on {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
.pc-quick { flex: none; display: flex; gap: 5px; padding: 7px 8px; border-bottom: 1px solid var(--line); }
.pc-quick button { display: inline-flex; align-items: center; gap: 4px; padding: 4px 8px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: var(--txt-dim); font-size: 10.5px; }
.pc-quick button:hover { color: var(--accent-text); border-color: var(--accent); background: rgba(var(--accent-rgb), .08); }
.pc-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
</style>
