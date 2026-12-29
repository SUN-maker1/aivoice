// 由人森（Tomodachi Life: Living the Dream）原版部件元数据预计算生成：五官纹理索引、基础倾角与表情覆盖参数。
export interface OfficeMiiPartMeta {
  tex: number
  rot?: number
  sz?: number
  ryDeg?: number
}

export interface OfficeMiiExprMeta {
  eyeL?: string
  eyeR?: string
  browL?: string
  browR?: string
  mouth?: string
  eyeRot?: number
  browRot?: number
  mouthRot?: number
  eyeDy?: number
  browDy?: number
  mouthDy?: number
  eyeScaleMul?: number
  browScaleMul?: number
  mouthScaleMul?: number
}

export interface OfficeMiiRuntimeMeta {
  parts: Record<string, OfficeMiiPartMeta>
  expressions: Record<string, OfficeMiiExprMeta>
  nolipMouths: number[]
}

export const OFFICE_MII_META: OfficeMiiRuntimeMeta = {"parts":{"Eye007":{"tex":7},"Eye012":{"tex":12},"Eye013":{"tex":13,"rot":-1,"sz":0.6},"Eye015":{"tex":15},"Eye017":{"tex":17},"Eye019":{"tex":19,"rot":-1},"Eye021":{"tex":21,"rot":-1,"sz":0.7},"Eye022":{"tex":22},"Eye023":{"tex":23,"rot":-1},"Eye027":{"tex":27},"Eye028":{"tex":28},"Eye029":{"tex":29,"rot":-1},"Eye030":{"tex":30},"Eye043":{"tex":43,"rot":-1},"Eye051":{"tex":51,"rot":-1},"Eye052":{"tex":52},"Eye053":{"tex":53},"Eye054":{"tex":54},"Eye055":{"tex":55},"Eye058":{"tex":58},"Eye060":{"tex":60},"Eye065":{"tex":65},"Eye068":{"tex":68},"Eye069":{"tex":69,"sz":0.8},"Eyebrow00":{"tex":0},"Eyebrow01":{"tex":1},"Eyebrow03":{"tex":3,"rot":1},"Eyebrow07":{"tex":7,"rot":1},"Eyebrow08":{"tex":8,"rot":-2},"Eyebrow09":{"tex":9,"rot":1},"Eyebrow15":{"tex":15},"Eyebrow17":{"tex":17,"rot":1},"Eyebrow18":{"tex":18},"Eyebrow19":{"tex":19},"Eyebrow20":{"tex":20,"rot":-1},"Eyebrow25":{"tex":25},"Eyebrow27":{"tex":27},"Eyebrow28":{"tex":28},"Eyebrow38":{"tex":38},"Eyebrow39":{"tex":39},"Mouth000":{"tex":0},"Mouth001":{"tex":1},"Mouth005":{"tex":5},"Mouth007":{"tex":7},"Mouth012":{"tex":12},"Mouth015":{"tex":15},"Mouth017":{"tex":17},"Mouth019":{"tex":19},"Mouth022":{"tex":22},"Mouth024":{"tex":24},"Mouth025":{"tex":25},"Mouth027":{"tex":27},"Mouth029":{"tex":29},"Mouth034":{"tex":34},"Mouth035":{"tex":35},"Mouth037":{"tex":37},"Mouth038":{"tex":38},"Mouth041":{"tex":41},"Mouth043":{"tex":43},"Mouth051":{"tex":51},"Mouth052":{"tex":52}},"expressions":{"Normal":{}},"nolipMouths":[]}
