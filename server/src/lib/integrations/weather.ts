// 天气查询：open-meteo 免费公开接口（零 Key、无需注册）。地理编码 + 预报。
// 只暴露必要字段，WMO 天气码转中文描述。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36'

// 常用城市兜底经纬度：地理编码失败/超时时仍能查主要城市
const CITY_FALLBACK: Record<string, [number, number, string]> = {
  北京: [39.9075, 116.3972, '北京'], 上海: [31.2304, 121.4737, '上海'], 广州: [23.1291, 113.2644, '广州'],
  深圳: [22.5431, 114.0579, '深圳'], 杭州: [30.2741, 120.1551, '杭州'], 成都: [30.5728, 104.0668, '成都'],
  重庆: [29.563, 106.5516, '重庆'], 武汉: [30.5928, 114.3055, '武汉'], 西安: [34.3416, 108.9398, '西安'],
  南京: [32.0603, 118.7969, '南京'], 天津: [39.3434, 117.3616, '天津'], 苏州: [31.2989, 120.5853, '苏州'],
  长沙: [28.2282, 112.9388, '长沙'], 郑州: [34.7466, 113.6254, '郑州'], 青岛: [36.0671, 120.3826, '青岛'],
  厦门: [24.4798, 118.0894, '厦门'], 昆明: [25.0389, 102.7183, '昆明'], 大连: [38.914, 121.6147, '大连'],
  香港: [22.3193, 114.1694, '中国香港'], 台北: [25.033, 121.5654, '中国台湾·台北'], 澳门: [22.1987, 113.5439, '中国澳门'],
  东京: [35.6762, 139.6503, '东京'], 纽约: [40.7128, -74.006, '纽约'], 伦敦: [51.5074, -0.1278, '伦敦'],
  首尔: [37.5665, 126.978, '首尔'], 新加坡: [1.3521, 103.8198, '新加坡'], 巴黎: [48.8566, 2.3522, '巴黎'],
}
// WMO weather interpretation codes → 中文
const WMO: Record<number, string> = {
  0: '晴', 1: '大部晴朗', 2: '局部多云', 3: '阴',
  45: '雾', 48: '冻雾',
  51: '小毛毛雨', 53: '毛毛雨', 55: '强毛毛雨', 56: '冻毛毛雨', 57: '强冻毛毛雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '强冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '小阵雨', 81: '中阵雨', 82: '强阵雨', 85: '小阵雪', 86: '强阵雪',
  95: '雷阵雨', 96: '雷阵雨伴冰雹', 99: '强雷阵雨伴冰雹',
}
const wmo = (code: number): string => WMO[code] || `天气码${code}`
const cache = new Map<string, { t: number; data: any }>()
const TTL = 10 * 60 * 1000

async function getJson(url: string, timeoutMs = 8000): Promise<any | null> {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) return null
    return await r.json()
  } catch { return null }
}
async function geocode(city: string): Promise<{ lat: number; lon: number; name: string; country: string } | null> {
  const key = String(city).trim()
  if (CITY_FALLBACK[key]) {
    const [lat, lon, name] = CITY_FALLBACK[key]!
    return { lat, lon, name, country: '' }
  }
  const data = await getJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(key)}&count=1&language=zh&format=json`, 7000)
  const first = data?.results?.[0]
  if (!first || typeof first.latitude !== 'number') return null
  return { lat: first.latitude, lon: first.longitude, name: first.name || key, country: first.country || '' }
}
const windDir = (deg: number): string => {
  const dirs = ['北', '东北', '东', '东南', '南', '西南', '西', '西北']
  return dirs[Math.round(((deg % 360) / 45)) % 8] || ''
}

export type WeatherResult = { ok: boolean; for_model?: string; error?: string; city?: string }
/** args: { city?: string, days?: number } —— 不传 city 默认北京 */
export async function weather(args: Record<string, any> = {}): Promise<WeatherResult> {
  const city = String(args.city || args.location || '').trim() || '北京'
  const days = Math.max(1, Math.min(Number(args.days) || 3, 7))
  const key = `${city}:${days}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.t < TTL) return { ...hit.data, ok: true }

  const geo = await geocode(city)
  if (!geo) return { ok: false, error: `找不到城市「${city}」，请换个更明确的城市名（如北京、上海、东京）。` }
  const current = ['temperature_2m', 'relative_humidity_2m', 'apparent_temperature', 'precipitation', 'weather_code', 'wind_speed_10m', 'wind_direction_10m'].join(',')
  const daily = ['weather_code', 'temperature_2m_max', 'temperature_2m_min', 'precipitation_probability_max', 'wind_speed_10m_max'].join(',')
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${geo.lat}&longitude=${geo.lon}&current=${current}&daily=${daily}&timezone=auto&forecast_days=${days}`
  const data = await getJson(url, 9000)
  if (!data?.current) return { ok: false, error: `暂时取不到「${geo.name}」的天气数据，请稍后再试。` }

  const c = data.current
  const place = geo.country ? `${geo.country}·${geo.name}` : geo.name
  const lines: string[] = []
  lines.push(`【${place} 当前天气】${wmo(c.weather_code)}`)
  lines.push(`气温 ${c.temperature_2m}°C（体感 ${c.apparent_temperature}°C）· 湿度 ${c.relative_humidity_2m}%`)
  lines.push(`风 ${windDir(c.wind_direction_10m ?? 0)}风 ${c.wind_speed_10m} km/h · 当前降水 ${c.precipitation ?? 0} mm`)
  const d = data.daily
  if (d?.time?.length) {
    lines.push('')
    lines.push(`未来 ${Math.min(days, d.time.length)} 天：`)
    for (let i = 0; i < Math.min(days, d.time.length); i++) {
      const pop = d.precipitation_probability_max?.[i]
      const wd = d.wind_speed_10m_max?.[i]
      lines.push(`${i === 0 ? '今天' : i === 1 ? '明天' : d.time[i]?.slice(5) || ''}：${wmo(d.weather_code?.[i] ?? 0)} ${d.temperature_2m_min?.[i]}~${d.temperature_2m_max?.[i]}°C${typeof pop === 'number' ? ` · 降水概率 ${pop}%` : ''}${typeof wd === 'number' ? ` · 风 ${wd}km/h` : ''}`)
    }
  }
  lines.push('')
  lines.push('（数据来源：Open-Meteo，模型据此回答，不要编造）')
  const data2 = { city: place, for_model: lines.join('\n') }
  cache.set(key, { t: Date.now(), data: data2 })
  if (cache.size > 40) for (const k of [...cache.keys()].slice(0, 20)) cache.delete(k)
  return { ...data2, ok: true }
}
