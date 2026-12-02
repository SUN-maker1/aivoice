import { state, toast } from './state'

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
    img.onerror = () => reject(new Error('图片无法读取'))
    img.src = url
  })
}

export function compressImage(file: File, maxSide = 1024, quality = 0.72): Promise<string> {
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
        c.getContext('2d')!.drawImage(img, 0, 0, w, h)
        URL.revokeObjectURL(url)
        resolve(c.toDataURL('image/jpeg', quality))
      } catch (e) {
        URL.revokeObjectURL(url)
        reject(e)
      }
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('图片无法读取'))
    }
    img.src = url
  })
}

/**
 * 把一批图片文件压成 data URL 塞进待发送区。
 * 选文件 / Ctrl+V 粘贴 / 拖拽进来都走这里，保证 4 张上限和压缩参数一致。
 */
export async function addImageFiles(files: File[] | FileList, max = 4): Promise<number> {
  let added = 0
  for (const f of Array.from(files)) {
    if (!f.type.startsWith('image/')) continue
    if (state.pendingImages.length >= max) {
      toast(`最多 ${max} 张图片`)
      break
    }
    try {
      const data = await compressImage(f)
      state.pendingImages.push(data)
      added++
    } catch (err: any) {
      toast(err.message || '图片处理失败')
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
