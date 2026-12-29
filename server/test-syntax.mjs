// 写后语法校验门测试：py/json/js/ts/vue 各测正确与错误两态。
import { syntaxCheck } from './src/lib/tools/syntaxCheck.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

function main() {
  console.log('\n== Python ==')
  check('正确 py 无错', syntaxCheck('def foo(x):\n    return x + 1\n', 'a.py') === '')
  const pyErr = syntaxCheck('def foo(:\n  return 1\n', 'bad.py')
  check('语法错 py 报错', /语法错误|第 .* 行|SyntaxError/.test(pyErr), pyErr)

  console.log('\n== JSON ==')
  check('正确 json 无错', syntaxCheck('{"a":1,"b":[2,3]}', 'a.json') === '')
  const jErr = syntaxCheck('{"a": }', 'bad.json')
  check('语法错 json 报错', /JSON 语法错误/.test(jErr), jErr)
  check('json 错误带行列', /第 \d+ 行第 \d+ 列/.test(jErr), jErr)

  console.log('\n== JavaScript ==')
  check('正确 js 无错', syntaxCheck('const x = () => 1;\nconsole.log(x());', 'a.js') === '')
  check('ESM import 的 .js 无扩展上下文不误报', syntaxCheck("import fs from 'node:fs'; export const read = (p) => fs.readFileSync(p, 'utf8');\n", 'analyze.js') === '')
  const jsErr = syntaxCheck('function ( {', 'bad.js')
  check('语法错 js 报错', /语法错误|SyntaxError|Unexpected/.test(jsErr), jsErr)

  console.log('\n== TypeScript ==')
  check('正确 ts 无错', syntaxCheck('const x: number = 1; export default x;', 'a.ts') === '')
  const tsErr = syntaxCheck('const x: = 1;', 'bad.ts')
  check('语法错 ts 报错', /语法错误|Expected|error/i.test(tsErr), tsErr)
  check('正确 tsx 无错', syntaxCheck('export const A = () => <div>hi</div>;', 'a.tsx') === '')

  console.log('\n== Vue ==')
  const vue = `<script setup lang="ts">\nconst x: number = 1\n</script>\n<template><div>{{ x }}</div></template>`
  check('正确 vue 无错', syntaxCheck(vue, 'a.vue') === '')
  const vueErr = `<script setup lang="ts">\nconst x: = 1\n</script>`
  check('语法错 vue 报错', /语法错误|Expected|error/i.test(syntaxCheck(vueErr, 'bad.vue')), syntaxCheck(vueErr, 'bad.vue'))
  check('无 script 的 vue 跳过', syntaxCheck('<template><div>hi</div></template>', 'tpl.vue') === '')

  console.log('\n== 无关文件 ==')
  check('markdown 不检查', syntaxCheck('# 标题\n内容', 'README.md') === '')
  check('txt 不检查', syntaxCheck('any text', 'a.txt') === '')

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}
main()
