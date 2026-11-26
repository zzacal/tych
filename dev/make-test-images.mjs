// Generates test photos (PNG, no deps) for end-to-end testing: node dev/make-test-images.mjs <outDir>
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };

function png(w, h, [r, g, b]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * (w * 3 + 1) + 1 + x * 3, stripe = ((x >> 6) + (y >> 6)) % 2 ? 1 : 0.8; // checker so crops are visible
    raw[o] = r * stripe; raw[o + 1] = g * stripe; raw[o + 2] = b * stripe;
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const out = process.argv[2] || 'test-images';
mkdirSync(out, { recursive: true });
const specs = [[1600, 1200, [230, 60, 60]], [900, 1350, [60, 170, 60]], [2000, 1000, [60, 60, 230]], [1200, 1200, [250, 170, 0]], [1500, 1000, [170, 60, 230]], [1000, 1333, [60, 220, 220]]];
specs.forEach(([w, h, c], i) => writeFileSync(join(out, `photo${i + 1}_${w}x${h}.png`), png(w, h, c)));
console.log(specs.map(([w, h], i) => join(out, `photo${i + 1}_${w}x${h}.png`)).join('\n'));
