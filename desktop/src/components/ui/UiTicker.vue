<script setup lang="ts">
import { computed } from 'vue'

/** 数字滚动：每一位数字是一列 0~9，变化时整列上下滚到位（里程表 / iOS 计时器那种）。
 *  非数字字符（¥、%、.、k）原样显示。位数从右往左对齐，数字变长变短时已有位不跳。 */
const props = defineProps<{ value: number | string }>()

const chars = computed(() => String(props.value).split(''))
const isDigit = (ch: string) => ch >= '0' && ch <= '9'
</script>

<template>
  <span class="ui-ticker" :aria-label="String(value)">
    <span v-for="(ch, i) in chars" :key="chars.length - 1 - i" class="ui-tk">
      <span v-if="isDigit(ch)" class="ui-tk-roll" :style="{ translate: `0 ${-Number(ch)}em` }">
        <i v-for="d in 10" :key="d">{{ d - 1 }}</i>
      </span>
      <template v-else>{{ ch }}</template>
    </span>
  </span>
</template>

<style scoped>
.ui-ticker {
  display: inline-flex;
  height: 1em;
  overflow: hidden;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  vertical-align: -0.12em;
}
.ui-tk {
  display: inline-block;
  height: 1em;
  overflow: hidden;
  white-space: pre;
}
.ui-tk-roll {
  display: flex;
  flex-direction: column;
  transition: translate var(--dur-4) var(--ease-out);
}
.ui-tk-roll i {
  display: block;
  height: 1em;
  line-height: 1em;
  font-style: normal;
  text-align: center;
}
</style>
