// Renders assets/icon-180.png from the same geometry as icon.svg.
//
// The awesome-list / market tile must be a raster image (png/jpeg/webp); the
// plugin card itself uses icon.svg. No image tooling is available here, so the
// PNG is encoded directly with node:zlib — three rounded layer bars, the two
// dots and the bottom line, anti-aliased by 4x supersampling.
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SIZE = 180
const SS = 4
const SCALE = SIZE / 64

const hex = (value) => {
  const n = Number.parseInt(value.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
// [startColor, endColor, alphaStart, alphaEnd] along the bar's x axis.
const BARS = [
  { x: 10, y: 12, w: 44, h: 12, r: 6, c0: hex('#FF7A59'), c1: hex('#FFB648'), a0: 1, a1: 1 },
  { x: 10, y: 28, w: 44, h: 12, r: 6, c0: hex('#7A8BFF'), c1: hex('#9FD0FF'), a0: 0.95, a1: 0.95 },
  { x: 10, y: 44, w: 44, h: 8, r: 4, c0: hex('#4C6FFF'), c1: hex('#7BE0D0'), a0: 0.55, a1: 0.55 },
]
const DOTS = [
  { cx: 46, cy: 18, r: 2.4, a: 0.92 },
  { cx: 18, cy: 34, r: 1.8, a: 0.75 },
]

const insideRounded = (px, py, bar) => {
  const { x, y, w, h, r } = bar
  if (px < x || px > x + w || py < y || py > y + h) return false
  const cx = Math.min(Math.max(px, x + r), x + w - r)
  const cy = Math.min(Math.max(py, y + r), y + h - r)
  return (px - cx) ** 2 + (py - cy) ** 2 <= r * r
}

const insideDot = (px, py, dot) => (px - dot.cx) ** 2 + (py - dot.cy) ** 2 <= dot.r * dot.r

const insideLine = (px, py) => {
  const x0 = 27
  const x1 = 37
  const cy = 48
  const half = 1
  if (px < x0 || px > x1) return false
  return Math.abs(py - cy) <= (px <= x0 + half || px >= x1 - half ? half * 0.75 : half)
}

const lerp = (a, b, t) => a + (b - a) * t
const sample = (x, y) => {
  const px = x / SCALE
  const py = y / SCALE
  let r = 0, g = 0, b = 0, a = 0
  const over = (cr, cg, cb, ca) => {
    const out = ca + a * (1 - ca)
    if (out <= 0) return
    r = (cr * ca + r * a * (1 - ca)) / out
    g = (cg * ca + g * a * (1 - ca)) / out
    b = (cb * ca + b * a * (1 - ca)) / out
    a = out
  }
  for (const bar of BARS) {
    if (!insideRounded(px, py, bar)) continue
    const t = Math.min(1, Math.max(0, (px - bar.x) / bar.w))
    over(
      lerp(bar.c0[0], bar.c1[0], t),
      lerp(bar.c0[1], bar.c1[1], t),
      lerp(bar.c0[2], bar.c1[2], t),
      lerp(bar.a0, bar.a1, t),
    )
  }
  for (const dot of DOTS) if (insideDot(px, py, dot)) over(255, 255, 255, dot.a)
  if (insideLine(px, py)) over(255, 255, 255, 0.65)
  return [r, g, b, a]
}

const raw = Buffer.alloc(SIZE * SIZE * 4)
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let r = 0, g = 0, b = 0, a = 0
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const [pr, pg, pb, pa] = sample(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS)
        r += pr * pa; g += pg * pa; b += pb * pa; a += pa
      }
    }
    const n = SS * SS
    const alpha = a / n
    const at = (y * SIZE + x) * 4
    raw[at] = alpha > 0 ? Math.round(r / a) : 0
    raw[at + 1] = alpha > 0 ? Math.round(g / a) : 0
    raw[at + 2] = alpha > 0 ? Math.round(b / a) : 0
    raw[at + 3] = Math.round(alpha * 255)
  }
}

const chunk = (type, data) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body) >>> 0)
  return Buffer.concat([len, body, crc])
}

let CRC_TABLE
const crc32 = (buf) => {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      CRC_TABLE[n] = c
    }
  }
  let c = -1
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8)
  return c ^ -1
}

const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8   // bit depth
ihdr[9] = 6   // truecolour + alpha
const scanlines = Buffer.alloc(SIZE * (SIZE * 4 + 1))
for (let y = 0; y < SIZE; y++) {
  scanlines[y * (SIZE * 4 + 1)] = 0
  raw.copy(scanlines, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4)
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(scanlines, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
])
mkdirSync(join(ROOT, 'assets'), { recursive: true })
writeFileSync(join(ROOT, 'assets', 'icon-180.png'), png)
console.log(`assets/icon-180.png ${png.length} bytes`)
