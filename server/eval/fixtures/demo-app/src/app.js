import { slugify } from './utils.js'

export function calcTotal(items, taxRate) {
  let total = 0
  for (const it of items) total += it.price * it.qty
  // BUG: taxRate 是百分数（如 10 表示 10%），这里没有除以 100，金额被放大 100 倍
  const tax = total * taxRate
  return total + tax
}

export function makeSlug(title) {
  return slugify(title)
}
