// 纯本地单位换算：零网络、零延迟。每类以标准单位为基准，先转基准再转目标。
// 支持中文单位名与常见别名；温度单独处理（有偏移）。
export type ConvertResult = { ok: boolean; for_model?: string; value?: number; error?: string }

type UnitDef = { names: string[]; factor: number }
type Category = { label: string; base: string; units: UnitDef[] }
const CATEGORIES: Record<string, Category> = {
  length: {
    label: '长度', base: '米',
    units: [
      { names: ['米', 'm', 'meter', 'metre', '公尺'], factor: 1 },
      { names: ['千米', '公里', 'km', 'kilometer'], factor: 1000 },
      { names: ['厘米', 'cm', 'centimeter'], factor: 0.01 },
      { names: ['毫米', 'mm', 'millimeter'], factor: 0.001 },
      { names: ['微米', 'um', 'μm'], factor: 1e-6 },
      { names: ['纳米', 'nm'], factor: 1e-9 },
      { names: ['英尺', '尺', 'ft', 'foot', 'feet'], factor: 0.3048 },
      { names: ['英寸', '寸', 'in', 'inch'], factor: 0.0254 },
      { names: ['码', 'yd', 'yard'], factor: 0.9144 },
      { names: ['英里', 'mile', 'mi'], factor: 1609.344 },
      { names: ['海里', 'nmi'], factor: 1852 },
      { names: ['光年', 'ly'], factor: 9.4607304725808e15 },
    ],
  },
  weight: {
    label: '重量', base: '千克',
    units: [
      { names: ['千克', '公斤', 'kg', 'kilogram'], factor: 1 },
      { names: ['克', 'g', 'gram'], factor: 0.001 },
      { names: ['毫克', 'mg'], factor: 1e-6 },
      { names: ['吨', 't', 'tonne', '公吨'], factor: 1000 },
      { names: ['磅', 'lb', 'pound'], factor: 0.45359237 },
      { names: ['盎司', 'oz', 'ounce'], factor: 0.028349523125 },
      { names: ['斤'], factor: 0.5 },
      { names: ['两'], factor: 0.05 },
      { names: ['克拉', 'ct'], factor: 0.0002 },
    ],
  },
  area: {
    label: '面积', base: '平方米',
    units: [
      { names: ['平方米', 'm2', '㎡', 'sqm'], factor: 1 },
      { names: ['平方千米', '平方公里', 'km2'], factor: 1e6 },
      { names: ['平方厘米', 'cm2'], factor: 1e-4 },
      { names: ['公顷', 'ha'], factor: 10000 },
      { names: ['亩'], factor: 2000 / 3 },
      { names: ['平方英尺', 'sqft', 'ft2'], factor: 0.09290304 },
      { names: ['平方英寸', 'in2'], factor: 0.00064516 },
      { names: ['英亩', 'acre'], factor: 4046.8564224 },
    ],
  },
  volume: {
    label: '体积', base: '升',
    units: [
      { names: ['升', 'l', 'liter', 'litre'], factor: 1 },
      { names: ['毫升', 'ml'], factor: 0.001 },
      { names: ['立方米', 'm3'], factor: 1000 },
      { names: ['立方厘米', 'cm3', 'cc'], factor: 0.001 },
      { names: ['加仑', 'gal', 'gallon'], factor: 3.785411784 },
      { names: ['英制加仑'], factor: 4.54609 },
      { names: ['品脱', 'pint'], factor: 0.473176473 },
      { names: ['杯', 'cup'], factor: 0.2365882365 },
      { names: ['汤匙', 'tbsp'], factor: 0.0147867648 },
    ],
  },
  data: {
    label: '数据存储', base: '字节',
    units: [
      { names: ['字节', 'b', 'byte'], factor: 1 },
      { names: ['千字节', 'kb', 'kilobyte'], factor: 1024 },
      { names: ['兆字节', 'mb', 'megabyte'], factor: 1024 ** 2 },
      { names: ['吉字节', 'gb', 'gigabyte'], factor: 1024 ** 3 },
      { names: ['太字节', 'tb', 'terabyte'], factor: 1024 ** 4 },
      { names: ['pb', 'petabyte'], factor: 1024 ** 5 },
      { names: ['位', 'bit', '比特'], factor: 0.125 },
      { names: ['兆比特', 'mbps', 'mbits'], factor: 128 },
    ],
  },
  time: {
    label: '时间', base: '秒',
    units: [
      { names: ['秒', 's', 'second'], factor: 1 },
      { names: ['毫秒', 'ms'], factor: 0.001 },
      { names: ['微秒', 'us', 'μs'], factor: 1e-6 },
      { names: ['分钟', '分', 'min', 'minute'], factor: 60 },
      { names: ['小时', '时', 'h', 'hour'], factor: 3600 },
      { names: ['天', '日', 'd', 'day'], factor: 86400 },
      { names: ['周', '星期', 'week'], factor: 604800 },
      { names: ['月'], factor: 2629800 },
      { names: ['年', 'y', 'year'], factor: 31557600 },
    ],
  },
  speed: {
    label: '速度', base: '米每秒',
    units: [
      { names: ['米每秒', 'm/s', 'mps'], factor: 1 },
      { names: ['千米每小时', '公里每小时', 'km/h', 'kmh', 'kph'], factor: 1 / 3.6 },
      { names: ['英里每小时', 'mph'], factor: 0.44704 },
      { names: ['节', 'knot', 'kn'], factor: 0.514444 },
      { names: ['英尺每秒', 'ft/s'], factor: 0.3048 },
    ],
  },
  pressure: {
    label: '压强', base: '帕',
    units: [
      { names: ['帕', 'pa', 'pascal'], factor: 1 },
      { names: ['千帕', 'kpa'], factor: 1000 },
      { names: ['兆帕', 'mpa'], factor: 1e6 },
      { names: ['标准大气压', 'atm'], factor: 101325 },
      { names: ['毫米汞柱', 'mmhg'], factor: 133.322387415 },
      { names: ['巴', 'bar'], factor: 100000 },
      { names: ['psi'], factor: 6894.7572932 },
    ],
  },
  energy: {
    label: '能量', base: '焦',
    units: [
      { names: ['焦', 'j', 'joule'], factor: 1 },
      { names: ['千焦', 'kj'], factor: 1000 },
      { names: ['卡', 'cal'], factor: 4.184 },
      { names: ['千卡', '大卡', 'kcal'], factor: 4184 },
      { names: ['千瓦时', '度', 'kwh'], factor: 3.6e6 },
      { names: ['电子伏', 'ev'], factor: 1.602176634e-19 },
    ],
  },
}
// 温度：以摄氏度为基准，转基准/从基准各一条公式
const TEMP_TO_C: Record<string, (v: number) => number> = {
  c: (v) => v, '℃': (v) => v, '摄氏度': (v) => v, '°c': (v) => v,
  f: (v) => (v - 32) * 5 / 9, '℉': (v) => (v - 32) * 5 / 9, '华氏度': (v) => (v - 32) * 5 / 9, '°f': (v) => (v - 32) * 5 / 9,
  k: (v) => v - 273.15, '开尔文': (v) => v - 273.15,
}
const TEMP_FROM_C: Record<string, (v: number) => number> = {
  c: (v) => v, '℃': (v) => v, '摄氏度': (v) => v, '°c': (v) => v,
  f: (v) => v * 9 / 5 + 32, '℉': (v) => v * 9 / 5 + 32, '华氏度': (v) => v * 9 / 5 + 32, '°f': (v) => v * 9 / 5 + 32,
  k: (v) => v + 273.15, '开尔文': (v) => v + 273.15,
}
const TEMP_LABEL: Record<string, string> = { c: '°C', f: '°F', k: 'K' }
function tempNorm(u: string): string {
  const t = u.trim().toLowerCase()
  if (['c', '℃', '摄氏度', '°c'].includes(t)) return 'c'
  if (['f', '℉', '华氏度', '°f'].includes(t)) return 'f'
  if (['k', '开尔文'].includes(t)) return 'k'
  return ''
}
function findUnit(cat: Category, u: string): UnitDef | undefined {
  const t = u.trim().toLowerCase()
  return cat.units.find((x) => x.names.some((n) => n.toLowerCase() === t))
}

export function unitConvert(args: Record<string, any> = {}): ConvertResult {
  const valueRaw = args.value ?? args.amount ?? args.n
  if (valueRaw === undefined || valueRaw === null || String(valueRaw).trim() === '') {
    return { ok: false, error: '缺少有效的 value（要换算的数值）。' }
  }
  const value = Number(String(valueRaw).trim())
  if (!Number.isFinite(value)) return { ok: false, error: '缺少有效的 value（要换算的数值）。' }
  const from = String(args.from || args.unit || '').trim()
  const to = String(args.to || args.target || '').trim()
  if (!from || !to) return { ok: false, error: '需要 from（原单位）和 to（目标单位）两个参数。' }

  // 温度单独处理
  const tf = tempNorm(from), tt = tempNorm(to)
  if (tf && tt) {
    const celsius = (TEMP_TO_C[from.toLowerCase()] || TEMP_TO_C[tf] || TEMP_TO_C['c'])!(value)
    const out = (TEMP_FROM_C[to.toLowerCase()] || TEMP_FROM_C[tt] || TEMP_FROM_C['c'])!(celsius)
    const rounded = Math.round(out * 1e6) / 1e6
    return { ok: true, value: rounded, for_model: `${value}${from} = ${rounded}${to}（${TEMP_LABEL[tt] || ''}）` }
  }
  if (tf !== tt && (tf || tt)) return { ok: false, error: '温度只能和温度换算（摄氏度/华氏度/开尔文）。' }

  // 找到同时含 from 和 to 的类别
  for (const cat of Object.values(CATEGORIES)) {
    const fu = findUnit(cat, from), tu = findUnit(cat, to)
    if (fu && tu) {
      const out = value * fu.factor / tu.factor
      if (!Number.isFinite(out)) return { ok: false, error: '换算结果溢出，请检查数值。' }
      const rounded = Math.round(out * 1e10) / 1e10
      return { ok: true, value: rounded, for_model: `${value} ${from} = ${rounded} ${to}（${cat.label}）` }
    }
  }
  return { ok: false, error: `不支持「${from} → ${to}」的换算。支持长度/重量/面积/体积/数据存储/时间/速度/压强/能量/温度。` }
}
