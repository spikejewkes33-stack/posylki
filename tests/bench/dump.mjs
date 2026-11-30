// Сохраняет по одному кадру каждого условия в PNG (только полосу прицела), чтобы посмотреть глазами.
// Запуск: node tests/bench/dump.mjs <папка> [seed]
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { rng, fakeTrack, makeLabel, renderFrame, CONDITIONS, pick } from './scene.mjs';

const dir = process.argv[2];
const rand = rng(Number(process.argv[3] || 3));
mkdirSync(dir, { recursive: true });

function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (const b of buf) {
    c = (crc ^ b) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
export function png(img) {
  const raw = Buffer.alloc((img.width + 1) * img.height);
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) raw[y * (img.width + 1) + 1 + x] = img.data[(y * img.width + x) * 4];
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

let i = 0;
for (const [name, cond] of Object.entries(CONDITIONS)) {
  const label = await makeLabel(fakeTrack(rand), rand);
  const p = pick(cond, rand);
  const full = renderFrame(label, p, rand);
  const y0 = Math.floor(full.height * 0.2);
  const y1 = Math.floor(full.height * 0.5);
  const band = { data: full.data.slice(y0 * full.width * 4, y1 * full.width * 4), width: full.width, height: y1 - y0 };
  writeFileSync(`${dir}/${i++}-${name}.png`, png(band));
  console.log(name, JSON.stringify(Object.fromEntries(Object.entries(p).map(([k, v]) => [k, +v.toFixed(2)]))));
}
