import { state, toast } from './state'
import { t } from './i18n'
import { activeModelMeta, activeModel } from './models'

/* 图像输入预算：和服务端 vision_image.py 保持一致。
 *
 * 目标不是把图压到最小，而是把「视觉 token 成本」压到合理区间：
 * - 默认边长 1024（跟服务端一致），面积直接决定视觉 token 数与首字延迟；
 *   需要辨认截图小字时手动调高到 1568/2000，代价是 token 涨 2~4 倍。
 * - 小图 / 截图优先无损 PNG，代码和小字不会被 JPEG 糊掉；
 * - 大图先缩最长边，再按 JPEG 质量阶梯降到字节预算内；
 * - 服务端还有一道兜底，API 直传原图也不会拖垮首字延迟。
 */
const MAX_SIDE = 1024
const BYTE_BUDGET = 3_750_000
const JPEG_LADDER = [82, 72, 60, 45]

/** 把生成的图片 data URL 缩到 maxSide，避免 localStorage 被大图撑爆 */
export function shrinkDataUrl(url: string, maxSide = 1024, quality = 0.85): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      try {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height))
        const w = Math.max(1, Math.round(img.width * scale))
        const h = Math.max(1, Math.round(img.height * scale))
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        c.getContext('2d')!.drawImage(img, 0, 0, w, h)
        resolve(c.toDataURL('image/jpeg', quality))
      } catch (e) {
        reject(e)
      }
    }
    img.onerror = () => reject(new Error(t('图片无法读取')))
    img.src = url
  })
}

function bytesOfDataUrl(url: string): number {
  const i = url.indexOf(',')
  if (i < 0) return Infinity
  const b64 = url.slice(i + 1)
  return Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0)
}

/**
 * 按预算压缩一张图，返回可直接塞进 image_url 的 data URL。
 * maxSide / byteBudget 保留参数，方便特殊场景（例如只想生成缩略图）复用。
 */
export function compressImage(file: File, maxSide = MAX_SIDE, byteBudget = BYTE_BUDGET): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      try {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height))
        const w = Math.max(1, Math.round(img.width * scale))
        const h = Math.max(1, Math.round(img.height * scale))
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const ctx = c.getContext('2d')!
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(img, 0, 0, w, h)
        URL.revokeObjectURL(url)

        // 无损直通：PNG（含缩放后）在预算内就保留，文字截图不会被 JPEG 糊掉
        if (file.type === 'image/png') {
          const png = c.toDataURL('image/png')
          if (bytesOfDataUrl(png) <= byteBudget) return resolve(png)
        }
        for (const q of JPEG_LADDER) {
          const jpg = c.toDataURL('image/jpeg', q / 100)
          if (bytesOfDataUrl(jpg) <= byteBudget) return resolve(jpg)
        }
        resolve(c.toDataURL('image/jpeg', 0.35))
      } catch (e) {
        URL.revokeObjectURL(url)
        reject(e)
      }
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error(t('图片无法读取')))
    }
    img.src = url
  })
}

/**
 * 把一批图片文件压成 data URL 塞进待发送区。
 * 选文件 / Ctrl+V 粘贴 / 拖拽进来都走这里，保证 4 张上限和压缩参数一致。
 */
export async function addImageFiles(files: File[] | FileList, max = 4): Promise<number> {
  // 视觉能力门禁：当前模型不支持看图时，粘贴/拖拽/相册选图统一在这里拦下——
  // 不让图进输入框（进了也只会被服务端剥掉），直接告诉用户换支持视觉的模型
  const imgs = Array.from(files).filter((f) => f.type.startsWith('image/'))
  if (imgs.length && !(activeModelMeta().caps || []).includes('vision')) {
    toast(t('当前模型 {model} 不支持图片识别，换支持视觉的模型后再贴图', { model: activeModel().model || '' }).replace(/\s+/g, ' ').trim())
    return 0
  }
  let added = 0
  for (const f of Array.from(files)) {
    if (!f.type.startsWith('image/')) continue
    if (state.pendingImages.length >= max) {
      toast(t('最多 {n} 张图片', { n: String(max) }))
      break
    }
    try {
      const before = f.size
      const data = await compressImage(f)
      console.info(`[图片] ${f.name || f.type} ${Math.round(before / 1024)}KB → ${Math.round(bytesOfDataUrl(data) / 1024)}KB`)
      state.pendingImages.push(data)
      added++
    } catch (err: any) {
      toast(err.message || t('图片处理失败'))
    }
  }
  return added
}

/** 拍照 / 从相册选：原版是一个隐藏 input，这里按需创建，行为一致 */
export function pickImages(capture = false) {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.multiple = true
  input.style.display = 'none'
  if (capture) input.setAttribute('capture', 'environment')
  document.body.appendChild(input)

  input.onchange = async () => {
    const files = [...(input.files || [])]
    input.value = ''
    document.body.removeChild(input)
    if (files.length) await addImageFiles(files)
  }
  input.click()
}
