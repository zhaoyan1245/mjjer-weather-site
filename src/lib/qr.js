/* 本地二维码编码器（Byte 模式 / 纠错级别 M / 版本 1–6 自动选择）
   纯前端实现，不请求任何在线服务，也不依赖第三方库。
   入口：encodeQR(text) → { size, modules: Uint8Array, version } | null */

/* GF(256) 对数表 */
const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
;(function initGF() {
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
})()

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0
  return EXP[LOG[a] + LOG[b]]
}

/* 生成多项式 ∏(x - α^i) */
function genPoly(n) {
  let g = [1]
  for (let i = 0; i < n; i++) {
    const next = new Array(g.length + 1).fill(0)
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j]
      next[j + 1] ^= gfMul(g[j], EXP[i])
    }
    g = next
  }
  return g
}

function rsEncode(data, ecLen) {
  const g = genPoly(ecLen)
  const res = new Array(ecLen).fill(0)
  for (const d of data) {
    const factor = d ^ res[0]
    res.shift()
    res.push(0)
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) res[i] ^= gfMul(g[i + 1], factor)
    }
  }
  return res
}

/* 版本 → 块结构（纠错 M）：[块数, 每块总码字, 每块数据码字] */
const BLOCKS = {
  1: [[1, 26, 16]],
  2: [[1, 44, 28]],
  3: [[1, 70, 44]],
  4: [[2, 50, 32]],
  5: [[2, 67, 43]],
  6: [[4, 43, 27]]
}

/* 对齐图形中心坐标 */
const ALIGN = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34]
}

function dataCapacity(ver) {
  let n = 0
  for (const [cnt, , data] of BLOCKS[ver]) n += cnt * data
  return n
}

function chooseVersion(len) {
  for (let v = 1; v <= 6; v++) {
    /* 头部：4 位模式 + 8/16 位长度 + 数据；近似按 12 位头部估算，留 1 字节余量 */
    if (dataCapacity(v) >= len + 2) return v
  }
  return 0
}

/* 位流 */
function buildBits(bytes, ver) {
  const bits = []
  const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1) }
  push(4, 4)                       // byte 模式
  push(bytes.length, ver >= 10 ? 16 : 8)
  for (const b of bytes) push(b, 8)

  const capBits = dataCapacity(ver) * 8
  /* 终止符 */
  for (let i = 0; i < 4 && bits.length < capBits; i++) bits.push(0)
  while (bits.length % 8) bits.push(0)
  const pads = [0xec, 0x11]
  let i = 0
  while (bits.length < capBits) {
    push(pads[i++ % 2], 8)
  }
  const out = new Uint8Array(bits.length / 8)
  for (let k = 0; k < out.length; k++) {
    let v = 0
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[k * 8 + j]
    out[k] = v
  }
  return out
}

function interleave(dataCodewords, ver) {
  const groups = []
  let offset = 0
  for (const [cnt, total, dataLen] of BLOCKS[ver]) {
    for (let i = 0; i < cnt; i++) {
      const d = Array.from(dataCodewords.slice(offset, offset + dataLen))
      offset += dataLen
      groups.push({ data: d, ec: rsEncode(d, total - dataLen) })
    }
  }
  const out = []
  const maxData = Math.max(...groups.map((g) => g.data.length))
  for (let i = 0; i < maxData; i++) {
    for (const g of groups) if (i < g.data.length) out.push(g.data[i])
  }
  const ecLen = groups[0].ec.length
  for (let i = 0; i < ecLen; i++) {
    for (const g of groups) out.push(g.ec[i])
  }
  return out
}

function makeMatrix(ver) {
  const size = 17 + ver * 4
  const m = new Int8Array(size * size).fill(-1)   // -1 未填充
  const set = (r, c, v) => { m[r * size + c] = v }
  const get = (r, c) => (r < 0 || c < 0 || r >= size || c >= size ? 0 : m[r * size + c])

  /* 定位图形 + 分隔带 */
  const finder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r, cc = c0 + c
        if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue
        const inRing = (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
                       (c >= 0 && c <= 6 && (r === 0 || r === 6))
        const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4
        set(rr, cc, inRing || inCore ? 1 : 0)
      }
    }
  }
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0)

  /* 定时图形 */
  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0 ? 1 : 0)
    set(i, 6, i % 2 === 0 ? 1 : 0)
  }

  /* 对齐图形 */
  const pos = ALIGN[ver]
  for (const r of pos) {
    for (const c of pos) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const on = Math.max(Math.abs(dr), Math.abs(dc))
          set(r + dr, c + dc, on === 2 || on === 0 ? 1 : 0)
        }
      }
    }
  }

  /* 固定深色模块 */
  set(4 * ver + 9, 8, 1)

  /* 预留格式区 */
  for (let i = 0; i < 9; i++) {
    if (get(8, i) === -1) set(8, i, 0)
    if (get(i, 8) === -1) set(i, 8, 0)
  }
  for (let i = 0; i < 8; i++) {
    if (get(8, size - 1 - i) === -1) set(8, size - 1 - i, 0)
    if (get(size - 1 - i, 8) === -1) set(size - 1 - i, 8, 0)
  }

  return { size, m, get, set }
}

function placeData(mx, codewords) {
  const { size, set, get } = mx
  let bitIdx = 0
  const totalBits = codewords.length * 8
  const nextBit = () => {
    if (bitIdx >= totalBits) return 0
    const b = (codewords[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1
    bitIdx++
    return b
  }
  let up = true
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--                     // 跳过定时列
    for (let i = 0; i < size; i++) {
      const row = up ? size - 1 - i : i
      for (let k = 0; k < 2; k++) {
        const c = col - k
        if (get(row, c) !== -1) continue
        set(row, c, nextBit())
      }
    }
    up = !up
  }
}

/* 掩码 */
const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
]

function applyMask(mx, maskId) {
  const { size, m } = mx
  const out = Int8Array.from(m)
  const fn = MASKS[maskId]
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (out[r * size + c] === -1) continue
      if (isFunctionModule(r, c, size)) continue
      if (fn(r, c)) out[r * size + c] ^= 1
    }
  }
  return out
}

/* 功能图形区域不参与掩码 */
const isFunctionModule = (() => {
  const cache = {}
  return (r, c, size) => {
    const key = size + ':' + r + ':' + c
    if (key in cache) return cache[key]
    const ver = (size - 17) / 4
    let hit = false
    if (r <= 8 && (c <= 8 || c >= size - 8)) hit = true
    if (r >= size - 8 && c <= 8) hit = true
    if (r === 6 || c === 6) hit = true
    if (getAlignCache(ver, r, c, size)) hit = true
    cache[key] = hit
    return hit
  }
})()

const alignCache = {}
function getAlignCache(ver, r, c, size) {
  if (!alignCache[ver]) alignCache[ver] = ALIGN[ver] || []
  for (const ar of alignCache[ver]) {
    for (const ac of alignCache[ver]) {
      if ((ar <= 8 && ac <= 8) || (ar <= 8 && ac >= size - 9) || (ar >= size - 9 && ac <= 8)) continue
      if (Math.abs(r - ar) <= 2 && Math.abs(c - ac) <= 2) return true
    }
  }
  return false
}

function formatBits(ecLevelBits, maskId) {
  const data = (ecLevelBits << 3) | maskId
  let v = data << 10
  for (let i = 14; i >= 10; i--) {
    if ((v >>> i) & 1) v ^= 0x537 << (i - 10)
  }
  return ((data << 10) | v) ^ 0x5412
}

function writeFormat(m, size, ecBits, maskId) {
  const f = formatBits(ecBits, maskId)
  const bit = (i) => (f >>> i) & 1
  /* 副本一：列 8（上段） */
  for (let i = 0; i < 15; i++) {
    let r
    if (i < 6) r = i
    else if (i < 8) r = i + 1
    else r = size - 15 + i
    m[r * size + 8] = bit(i)
  }
  /* 副本二：行 8（右段 → 左段） */
  for (let i = 0; i < 15; i++) {
    let c
    if (i < 8) c = size - 1 - i
    else if (i < 9) c = 7
    else c = 15 - i - 1
    m[8 * size + c] = bit(i)
  }
  /* 固定深色模块 */
  m[(size - 8) * size + 8] = 1
}

/* 简易惩罚评分，用于挑掩码 */
function penalty(m, size) {
  let score = 0
  const at = (r, c) => m[r * size + c]
  for (let r = 0; r < size; r++) {
    let run = 1
    for (let c = 1; c < size; c++) {
      if (at(r, c) === at(r, c - 1)) { run++; if (run === 5) score += 3; else if (run > 5) score++ }
      else run = 1
    }
  }
  for (let c = 0; c < size; c++) {
    let run = 1
    for (let r = 1; r < size; r++) {
      if (at(r, c) === at(r - 1, c)) { run++; if (run === 5) score += 3; else if (run > 5) score++ }
      else run = 1
    }
  }
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = at(r, c)
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) score += 3
    }
  }
  let dark = 0
  for (let i = 0; i < m.length; i++) if (m[i] === 1) dark++
  const ratio = Math.abs((dark / (size * size)) * 100 - 50)
  score += Math.floor(ratio / 5) * 10
  return score
}

function toUtf8(str) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str)
  const out = []
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i)
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  return Uint8Array.from(out)
}

/**
 * @param {string} text 要编码的内容
 * @returns {{size:number, modules:Uint8Array, version:number}|null}
 */
export function encodeQR(text, forceMask) {
  const bytes = toUtf8(String(text || ''))
  if (!bytes.length) return null
  const ver = chooseVersion(bytes.length)
  if (!ver) return null

  const bits = buildBits(bytes, ver)
  const cw = interleave(bits, ver)
  if (typeof window === 'undefined' && globalThis.__QDEBUG) globalThis.__QDEBUG.push({ cw, ver })
  const mx = makeMatrix(ver)
  placeData(mx, cw)
  const size = mx.size

  let best = null
  let bestId = 0
  let bestScore = Infinity
  for (let maskId = 0; maskId < 8; maskId++) {
    const masked = applyMask(mx, maskId)
    writeFormat(masked, size, 0, maskId)      // 纠错级别 M = 0
    const s = penalty(masked, size)
    if (s < bestScore) { bestScore = s; best = masked; bestId = maskId }
    if (forceMask === maskId) { best = masked; bestId = maskId; bestScore = -1 }
    if (bestScore === -1) break
  }
  return { size, modules: best, version: ver, mask: bestId }
}

export const makeQr = encodeQR
export default encodeQR