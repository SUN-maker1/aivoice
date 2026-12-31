import { classifyTaskRhythm, taskRhythmCard, resolveContextTaskRhythm, persistentRhythmCard } from './src/lib/agent/taskRhythm.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}`, detail) }
}

const c1 = classifyTaskRhythm('帮我生成一个古埃及金字塔动画 不要看我工程内任何文件 然后可以单独弄一个文件夹 文件夹名字是版本号', true)
const k1 = taskRhythmCard('帮我生成一个古埃及金字塔动画 不要看我工程内任何文件 然后可以单独弄一个文件夹 文件夹名字是版本号', true) || ''
check('生成动画+新建文件夹（不看工程文件）分类为视觉骨架优先', c1 === 'visual' && k1.includes('最小骨架') && k1.includes('不看现有文件'))
check('视觉节奏卡不改用户思考档且要求当场修小 bug', k1.includes('视觉骨架优先') && !k1.includes('降低思考') && k1.includes('回继续'))

check('局部改颜色参数优先归为精准小改', classifyTaskRhythm('把按钮颜色改成深蓝色', true) === 'quick-edit')
check('跨文件报错修复归为工程迭代', classifyTaskRhythm('帮我修一下这个接口联调报错，测试一直失败', true) === 'engineering')
check('纯算法题归为逻辑推演且不强迫调工具', classifyTaskRhythm('出一道 LeetCode 动态规划题并推导复杂度', false) === 'reasoning')
check('网页/动画即使要求一次性完整文件不拆模块仍归为视觉（保留看图门禁），且尊重单文件要求',
  classifyTaskRhythm('帮我生成一个动画网页，一次性给我完整文件不要拆', true) === 'visual'
    && classifyTaskRhythm('生成金字塔 3D 动画，集中写进一个文件不要拆很多模块', true) === 'visual'
    && (taskRhythmCard('帮我生成一个动画网页，一次性给我完整文件不要拆', true) || '').includes('单文件'))
check('非视觉代码明确要求一次性完整文件时仍遵从 single-shot',
  classifyTaskRhythm('写一个 Python 文本解析函数，一次性给我完整文件不要拆', true) === 'single-shot')
check('普通闲聊不注入节奏卡', classifyTaskRhythm('今天天气怎么样，陪我聊聊', false) === null && classifyTaskRhythm('给我讲个笑话', false) === null)
check('只读问答题（含把空格替换成什么）不误判为修改，不注入写代码卡',
  classifyTaskRhythm('src/utils.js 里的 slugify 函数把空格替换成什么字符？只回答那个字符。', true) === null
    && classifyTaskRhythm('src/app.js 第一行从哪个模块导入了函数？只回答模块路径', true) === null
    && classifyTaskRhythm('运行 npm run build 确认能过。不要改任何代码。', true) === null)
check('带「改完只回答改了什么」的写任务仍正常识别为精准小改',
  classifyTaskRhythm('把 slugify 里的字符改成下划线，不要动别的地方，改完只回答改了什么', true) === 'quick-edit')
check('飞机拆解图/爆炸图等三维拆解创作归为视觉任务（拿到视觉预算与看图门禁）',
  classifyTaskRhythm('帮我生成一个飞机的拆解图 是那种各个零件可以拆开的 一个个元器件可以单独拿下来 组装上去 要特别细致的 具体到各个元件 而不是大体 不要看我工程内任何文件 然后可以单独弄一个文件夹 文件夹名字是版本号', true) === 'visual'
    && classifyTaskRhythm('做一个汽车发动机爆炸图 可交互旋转', true) === 'visual'
    && classifyTaskRhythm('做一个三维机械臂展示和立体模型预览', true) === 'visual')
check('代码逻辑「拆解」不误判为视觉拆解图',
  classifyTaskRhythm('帮我拆解一下这个函数的结构逻辑并写成 markdown 说明', true) !== 'visual')

check('「继续我要…」短追问缺视觉词时回退到本会话最近一条视觉任务节奏，不丢看图门禁/视觉轮数',
  classifyTaskRhythm('继续我要真实 的无畏契约那样的枪和皮肤 还有英雄的手和技能', true) === null
    && resolveContextTaskRhythm('继续我要真实 的无畏契约那样的枪和皮肤 还有英雄的手和技能', ['我现在想弄一个1:1还原无畏契约的网页版 具体是第一人称'], true) === 'visual'
    && resolveContextTaskRhythm('把颜色改成蓝色', ['帮我做一个动画网页'], true) === 'quick-edit')
check('persistent 专用节奏卡对齐 Codex keep-going 自问与禁「回继续」，不含固定轮数上限/2～4 轮短冲刺锚点',
  persistentRhythmCard('visual').includes('keep going') && !persistentRhythmCard('visual').includes('120') && !persistentRhythmCard('visual').includes('用 2～4 轮') && persistentRhythmCard('visual').includes('回继续'))

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
