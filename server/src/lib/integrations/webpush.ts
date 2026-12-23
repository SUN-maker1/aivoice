// Web Push 标准通道（对齐 ios/main.py 13368-13500）：
// RFC 8292 VAPID（ES256 JWT）+ RFC 8291 aes128gcm 加密，零第三方依赖，node:crypto 原生实现。
import { createECDH, createCipheriv, createPrivateKey, createSign, hkdfSync, randomBytes, generateKeyPairSync } from 'node:crypto'
import type { ConfigStore } from '../../config.js'
import { loadConfig, saveConfig } from '../../config.js'

const b64u = (buf: Buffer) => buf.toString('base64url')
const b64uJson = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url')

/** 从 config 里读 vapid_private（base64url 的 32 字节原始私钥）构造 P-256 私钥对象 */
function vapidPrivateKey(privB64: string) {
  const d = Buffer.from(privB64, 'base64url')
  if (d.length !== 32) throw new Error('VAPID 私钥格式不对（应为 32 字节）')
  // 原始 32 字节 → PKCS#8 DER 包装
  const pkcs8 = Buffer.concat([
    Buffer.from('30770201010420', 'hex'), d, Buffer.from('a00a06082a8648ce3d030107', 'hex'),
  ])
  return createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
}

/** RFC 8292 VAPID：ES256 签名的 JWT（Authorization: vapid t=..., k=...） */
function webpushJwt(endpoint: string, privB64: string): string {
  const priv = vapidPrivateKey(privB64)
  const origin = new URL(endpoint)
  const claims = {
    aud: `${origin.protocol}//${origin.host}`,
    exp: Math.floor(Date.now() / 1000) + 43200,
    sub: 'mailto:aivoice@example.com',
  }
  const seg = b64uJson({ typ: 'JWT', alg: 'ES256' }) + '.' + b64uJson(claims)
  // DER 签名 → r||s 各 32 字节的原始形式
  const der = createSign('SHA256').update(seg).sign(priv)
  let offset = 2
  if (der[1]! & 0x80) offset += (der[1]! & 0x7f)
  if (der[offset++] !== 0x02) throw new Error('签名解析失败')
  const rLen = der[offset++]!
  let r = der.subarray(offset, offset + rLen)
  offset += rLen
  if (der[offset++] !== 0x02) throw new Error('签名解析失败')
  const sLen = der[offset++]!
  let s = der.subarray(offset, offset + sLen)
  const pad = (b: Buffer) => (b.length < 32 ? Buffer.concat([Buffer.alloc(32 - b.length), b]) : b)
  return seg + '.' + b64u(Buffer.concat([pad(r), pad(s)]))
}

/** RFC 8291 aes128gcm：用订阅里的 p256dh/auth 做密钥协商，返回含 86 字节头的密文体 */
function encryptPayload(sub: any, body: Buffer): Buffer {
  const keys = sub.keys || {}
  const uaPub = Buffer.from(String(keys.p256dh || ''), 'base64url')
  const uaAuth = Buffer.from(String(keys.auth || ''), 'base64url')
  if (uaPub.length !== 65) throw new Error('订阅的 p256dh 公钥格式不对')

  const ecdh = createECDH('prime256v1')
  const asPub = ecdh.generateKeys() // 未压缩点 65 字节
  const secret = ecdh.computeSecret(uaPub)
  const info = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPub, asPub])
  const km = Buffer.from(hkdfSync('sha256', secret, uaAuth, info, 32))
  const cek = km.subarray(0, 16)
  const nonce = km.subarray(16, 28)

  const rs = 4096
  if (body.length + 1 > rs - 17) throw new Error('payload 过大')
  const salt = randomBytes(16)
  const plaintext = Buffer.concat([body, Buffer.from([0x02]), Buffer.alloc(rs - 17 - body.length - 1)])
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  const header = Buffer.concat([salt, Buffer.from([0, 0, rs >> 8 & 0xff, rs & 0xff]), Buffer.from([asPub.length]), asPub])
  return Buffer.concat([header, ciphertext])
}

/** 首次使用时生成 VAPID 密钥对（config 里没有才生成，永不覆盖） */
export function ensureVapid(store: ConfigStore): void {
  const cfg = loadConfig(store)
  if ((cfg.vapid_private || '').trim() && (cfg.vapid_public || '').trim()) return
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const pubRaw = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
  const dRaw = privateKey.export({ format: 'jwk' }) as { d: string }
  cfg.vapid_public = b64u(Buffer.concat([Buffer.from([0x04]), Buffer.from(pubRaw.x, 'base64url'), Buffer.from(pubRaw.y, 'base64url')]))
  cfg.vapid_private = dRaw.d
  saveConfig(store, cfg)
}

/** Web Push 标准通道：把通知发到主屏幕里的助手应用（零第三方 App）。返回 [是否成功, 说明] */
export async function pushWeb(store: ConfigStore, title: string, body: string): Promise<[boolean, string]> {
  const cfg = loadConfig(store)
  const subs: any[] = cfg.push_subscriptions || []
  if (!subs.length) return [false, '尚未开启通知（设置 → 通知推送 → 开启；网页需先添加到主屏幕）']
  const priv = (cfg.vapid_private || '').trim()
  const pub = (cfg.vapid_public || '').trim()
  if (!priv || !pub) return [false, '推送密钥未就绪，重启服务自动生成']
  const payload = Buffer.from(JSON.stringify({ title: title.slice(0, 60), body: (body || title).slice(0, 400), tag: 'aivoice' }), 'utf8')
  let okCount = 0
  const dead: any[] = []
  let detail = ''
  for (const sub of subs) {
    try {
      const enc = encryptPayload(sub, payload)
      const jwt = webpushJwt(String(sub.endpoint), priv)
      const res = await fetch(String(sub.endpoint), {
        method: 'POST',
        body: new Uint8Array(enc),
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          TTL: '86400',
          Authorization: `vapid t=${jwt}, k=${pub}`,
        },
        signal: AbortSignal.timeout(20000),
      })
      if (res.status < 400) okCount++
      else if (res.status === 404 || res.status === 410) dead.push(sub)
      else detail = `推送返回 ${res.status}: ${(await res.text()).slice(0, 120)}`
    } catch (exc: any) {
      detail = `${exc?.name || 'Error'}: ${exc?.message || exc}`.slice(0, 200)
    }
  }
  if (dead.length) {
    const cfg2 = loadConfig(store)
    cfg2.push_subscriptions = (cfg2.push_subscriptions || []).filter((s: any) => !dead.includes(s))
    saveConfig(store, cfg2)
  }
  if (okCount) return [true, `已推送到 ${okCount} 台设备`]
  return [false, detail || '所有订阅均已失效']
}
