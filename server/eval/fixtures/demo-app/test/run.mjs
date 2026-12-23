import assert from 'node:assert/strict'
import { calcTotal } from '../src/app.js'
import { slugify } from '../src/utils.js'

const total = calcTotal([{ price: 10, qty: 2 }], 10)
assert.equal(Math.round(total * 100) / 100, 22, 'calcTotal 应把 taxRate 当百分数处理')
assert.equal(slugify('Hello World!'), 'hello-world')
console.log('all tests passed')
