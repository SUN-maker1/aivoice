<script setup lang="ts">
import { computed } from 'vue'
import { state, activeConv } from '../lib/state'
import { sendMessage } from '../lib/chat'
import { openWsSheet } from '../lib/api'
import Icon from './Icon.vue'

/** 空对话的欢迎页（WorkBuddy 新建任务页式）：欢迎语 + 随工作区变化的建议卡片 + 快捷键提示 */

const ws = computed(() => {
  const c = activeConv()
  if (!c?.ws) return null
  return state.workspaces.find((w) => w.id === c.ws) || null
})

type Card = { icon: string; title: string; desc: string; prompt: string }

const cards = computed<Card[]>(() =>
  ws.value
    ? [
        {
          icon: 'layers',
          title: '熟悉这个项目',
          desc: '概览目录结构、入口文件和主要模块',
          prompt: '请先浏览工作区的目录结构，找出入口文件和主要模块，用一段话给我讲清楚这个项目是做什么的、怎么组织的。',
        },
        {
          icon: 'search',
          title: '定位一段实现',
          desc: '描述功能，让 AI 找到对应文件',
          prompt: '我想找一段实现：',
        },
        {
          icon: 'bug',
          title: '修复一个问题',
          desc: '贴上报错或现象，AI 定位并修改',
          prompt: '遇到了一个问题：',
        },
        {
          icon: 'code',
          title: '写个脚本 / 工具',
          desc: '在工作区里新建文件并写好',
          prompt: '帮我在工作区里写一个脚本：',
        },
      ]
    : [
        {
          icon: 'clock',
          title: '安排今天的工作',
          desc: '把待办拖进来，帮你排优先级',
          prompt: '帮我安排今天的工作，先问我几个问题再给方案。',
        },
        {
          icon: 'translate',
          title: '翻译 / 润色一段文字',
          desc: '中英互译、改得更专业或更口语',
          prompt: '帮我把下面这段话润色一下，更专业：',
        },
        {
          icon: 'code',
          title: '写一段代码',
          desc: 'Python / JS / SQL 都行，直接说需求',
          prompt: '用 Python 写一个',
        },
        {
          icon: 'sparkle',
          title: '解释一个概念',
          desc: '用三句话讲明白复杂的东西',
          prompt: '用三句话解释量子纠缠',
        },
      ],
)

const hour = new Date().getHours()
const greeting = hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好'

function pick(c: Card) {
  const t = c.prompt
  if (t.endsWith('：') || t.endsWith('一个')) {
    // 半句话的卡片：填进输入框让用户接着说，而不是直接发出去
    const ta = document.querySelector('#cpInput') as HTMLTextAreaElement | null
    if (ta) {
      const ev = new Event('input', { bubbles: true })
      ta.value = t
      ta.dispatchEvent(ev)
      ta.focus()
      // 光标放到末尾
      ta.setSelectionRange(t.length, t.length)
    }
    return
  }
  sendMessage(t)
}
</script>

<template>
  <div class="welcome">
    <h1>{{ greeting }}，有什么可以帮你？</h1>
    <p class="w-sub">
      <template v-if="ws">
        已连接工作区 <b>{{ ws.name }}</b>，AI 可以读取并修改里面的文件（写入前会弹确认）。
      </template>
      <template v-else>
        直接提问即可；<button class="lnk" @click="openWsSheet(true)">添加工作区</button>后，AI 还能读写你电脑上的文件。
      </template>
    </p>

    <div class="w-grid">
      <button v-for="c in cards" :key="c.title" class="w-card" @click="pick(c)">
        <span class="w-card-ico"><Icon :name="c.icon" :size="17" /></span>
        <b>{{ c.title }}</b>
        <small>{{ c.desc }}</small>
      </button>
    </div>

    <div class="w-hints">
      <span><kbd>Space</kbd> 按住说话</span>
      <span><kbd>Enter</kbd> 发送</span>
      <span><kbd>Ctrl</kbd><kbd>K</kbd> 搜索</span>
    </div>
  </div>
</template>

<style scoped>
.welcome {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding-top: 0;
  animation: win 0.3s var(--ease) both;
}
@keyframes win {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
h1 {
  font-size: 28px;
  font-weight: 650;
  letter-spacing: -0.4px;
  color: var(--txt);
  margin: 0 0 10px;
}
.w-sub {
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--txt-dim);
  margin: 0 0 24px;
  max-width: 560px;
}
.w-sub b {
  color: var(--txt);
  font-weight: 600;
}
.lnk {
  color: var(--accent-text);
  padding: 0 2px;
}
.lnk:hover {
  text-decoration: underline;
}

.w-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  width: 100%;
  max-width: 640px;
}
.w-card {
  display: grid;
  grid-template-columns: 34px 1fr;
  grid-template-rows: auto auto;
  column-gap: 10px;
  row-gap: 2px;
  align-items: center;
  text-align: left;
  padding: 12px 14px;
  border-radius: var(--radius-l);
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--txt);
  transition: border-color 0.15s, background 0.15s, transform 0.15s var(--ease);
}
.w-card:hover {
  border-color: var(--border-strong);
  background: var(--surface-2);
  transform: translateY(-1px);
}
.w-card:active {
  transform: translateY(0) scale(0.99);
}
.w-card-ico {
  grid-row: 1 / span 2;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.12);
}
.w-card b {
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.3;
}
.w-card small {
  font-size: 12px;
  line-height: 1.4;
  color: var(--txt-faint);
}

.w-hints {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px 16px;
  margin-top: 20px;
  font-size: 12px;
  color: var(--txt-faint);
}
.w-hints span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
</style>
