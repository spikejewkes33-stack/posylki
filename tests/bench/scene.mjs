// Стенд сканера: рисует «кадр камеры» с наклейкой и портит его, как портит жизнь.
// Только выдуманные треки (YT + 13 цифр) и номера. Никаких настоящих наклеек.
import { readFileSync } from 'node:fs';
import { writeBarcode, prepareZXingModule } from 'zxing-wasm';

// Файл wasm берём из node_modules, а не из интернета (по умолчанию библиотека качает его с CDN).
const wasmBinary = readFileSync(new URL('../../node_modules/zxing-wasm/dist/full/zxing_full.wasm', import.meta.url));
prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true });

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const digits = (rand, n) => Array.from({ length: n }, () => Math.floor(rand() * 10)).join('');
export const fakeTrack = (rand) => `YT${digits(rand, 13)}`;

// Полосы Code128 одной строкой: true — штрих.
export async function bars(text) {
  const r = await writeBarcode(text, { format: 'Code128', scale: 1, addQuietZones: false });
  if (r.error) throw new Error(r.error);
  const { data, width } = r.symbol;
  return Array.from({ length: width }, (_, x) => data[x] < 128);
}

/**
 * Наклейка в координатах «модулей» большого кода: большой трек посередине, сверху номер заказа (19 цифр),
 * снизу сортировочный код и две мелкие копии трека на корешке.
 * Возвращает функцию «яркость наклейки в точке (u, v)» (0 — чёрный, 1 — белый, null — вне наклейки).
 */
export async function makeLabel(track, rand) {
  const main = await bars(track);
  const order = await bars(digits(rand, 19));
  const sort = await bars(`${String.fromCharCode(65 + Math.floor(rand() * 20))}${digits(rand, 2)}-${digits(rand, 2)}`);
  const W = main.length + 40; // поля по 20 модулей
  const H = 200;
  // [x0, y0, модулей на единицу, высота, полосы]
  const codes = [
    [20, 70, 1, 45, main],
    [20 + (main.length - order.length * 0.7) / 2, 20, 0.7, 25, order],
    [24, 140, 0.75, 18, sort],
    [24, 172, 0.45, 14, main],
    [W / 2 + 4, 172, 0.45, 14, main],
  ];
  return {
    W,
    H,
    at(u, v) {
      if (u < 0 || v < 0 || u >= W || v >= H) return null;
      for (const [x0, y0, s, h, b] of codes) {
        if (v >= y0 && v < y0 + h && u >= x0 && u < x0 + b.length * s) return b[Math.floor((u - x0) / s)] ? 0.06 : 0.97;
      }
      // Строчки «текста» серым шумом между кодами.
      if ((v > 50 && v < 62) || (v > 120 && v < 132)) return ((Math.floor(u / 3) * 7 + Math.floor(v / 4)) % 5 === 0) ? 0.4 : 0.97;
      return 0.97;
    },
  };
}

function gaussBlur(img, w, h, sigma) {
  if (sigma < 0.3) return img;
  const r = Math.ceil(sigma * 3);
  const k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)));
  const sum = k.reduce((a, b) => a + b);
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let i = -r; i <= r; i++) s += img[y * w + Math.min(w - 1, Math.max(0, x + i))] * k[i + r];
      tmp[y * w + x] = s / sum;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let i = -r; i <= r; i++) s += tmp[Math.min(h - 1, Math.max(0, y + i)) * w + x] * k[i + r];
      out[y * w + x] = s / sum;
    }
  }
  return out;
}

/**
 * Кадр камеры (портрет, как у iPhone: 1080×1920 или 2160×3840 при scale 2) с наклейкой в рамке прицела.
 * p: { module — пикселей на модуль большого кода при scale 1, angle — наклон в градусах,
 *      blur — размытие в пикселях (при scale 1), wrinkle — мятость (смещение в модулях),
 *      fold — складка поперёк штрихов (0..1), glare — блик (0..1), contrast — контраст печати (0..1),
 *      noise — шум (0..1 яркости) }
 */
// jitter — следующий кадр того же видео: та же наклейка и порча (тот же rand), рука сдвинулась на dx, dy px
// и повернулась на dAngle°, свой шум датчика (noise — отдельный генератор).
// neighbor (необязательно) — вторая наклейка рядом (другая коробка того же продавца):
//   { label, p — своя порча (мятость, складка, блик, контраст; размер модуля, наклон и размытие — как у первой),
//     seed — генератор её порчи (одинаковый во всех кадрах), gap — расстояние между центрами больших кодов
//     в длинах кода, side — с какой стороны (-1 / 1) }.
//   Обе наклейки лежат в ряд вдоль оси кода, середина пары — там, где без соседа была бы первая наклейка.
//   Если пара не влезает в ширину кадра, gap уменьшается (не меньше 1,2). Итог — в поле neighborGap ответа.
export function renderFrame(label, p, rand, scale = 1, band = [0, 1], jitter = {}, neighbor = null) {
  const w = 1080 * scale;
  const h = 1920 * scale;
  const m = p.module * scale; // px на модуль
  const a = ((p.angle + (jitter.dAngle || 0)) * Math.PI) / 180;
  // Центр наклейки — в рамке прицела (22–48 % высоты экрана), чуть со сдвигом.
  const cx0 = w * (0.5 + (rand() - 0.5) * 0.1);
  const cx = cx0 + (jitter.dx || 0) * scale;
  const cy = h * (0.35 + (rand() - 0.5) * 0.06) + (jitter.dy || 0) * scale;
  const noiseRand = jitter.noise || rand;
  const look = labelLook(label, p, rand);
  const bag = 0.12 + rand() * 0.08;

  const img = new Float32Array(w * h);
  img.fill(bag);
  let neighborGap;
  if (!neighbor) {
    paintLabel(img, w, h, band, scale, label, p, look, m, a, cx, cy, bag);
  } else {
    const L = (label.W - 40) * m; // длина большого кода в px
    const base = (p.angle * Math.PI) / 180;
    const room = Math.min(cx0, w - cx0) - 40 * scale; // от середины пары до края кадра с запасом
    const most = (2 * room) / Math.max(Math.abs(Math.cos(base)), 0.3) - L;
    const D = Math.max(1.2 * L, Math.min(neighbor.gap * L, most));
    neighborGap = D / L;
    const ox = (neighbor.side * D * Math.cos(a)) / 2;
    const oy = (neighbor.side * D * Math.sin(a)) / 2;
    paintLabel(img, w, h, band, scale, label, p, look, m, a, cx - ox, cy - oy, bag);
    // Сосед рисуется поверх: вне его наклейки остаётся то, что уже нарисовано.
    const nLook = labelLook(neighbor.label, neighbor.p, rng(neighbor.seed));
    paintLabel(img, w, h, band, scale, neighbor.label, neighbor.p, nLook, m, a, cx + ox, cy + oy, null);
  }
  const blurred = gaussBlur(img, w, h, p.blur * scale);
  const out = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    // Шум датчика (приблизительно нормальный) и насыщение.
    const n = (noiseRand() + noiseRand() + noiseRand() - 1.5) * p.noise;
    const g = Math.round(Math.min(1, Math.max(0, blurred[i] + n)) * 255);
    out[i * 4] = g;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = g;
    out[i * 4 + 3] = 255;
  }
  return neighbor ? { data: out, width: w, height: h, neighborGap } : { data: out, width: w, height: h };
}

// Порча одной наклейки, которая не меняется от кадра к кадру (порядок rand — как был в renderFrame).
function labelLook(label, p, rand) {
  // Мятость: несколько синусоид смещения по u (меняют ширину модулей вдоль строки и изгибают штрихи).
  const waves = Array.from({ length: 4 }, () => ({
    fu: (0.02 + rand() * 0.08) * Math.PI * 2 / 6,
    fv: (rand() * 0.06) * Math.PI * 2 / 6,
    ph: rand() * 7,
    amp: (0.4 + rand() * 0.6) * p.wrinkle,
  }));
  const foldV = 70 + rand() * 45; // складка внутри большого кода
  const foldAngle = (rand() - 0.5) * 0.3;
  const glareX = label.W * (0.2 + rand() * 0.6);
  const glareTilt = (rand() - 0.5) * 1.2;
  const glareWidth = 6 + rand() * 14;
  return { waves, foldV, foldAngle, glareX, glareTilt, glareWidth };
}

// Рисует наклейку с центром (cx, cy) в img (яркость 0..1). under — яркость вне наклейки;
// null — оставить то, что уже нарисовано в этом пикселе (для второй наклейки поверх первой).
function paintLabel(img, w, h, band, scale, label, p, look, m, a, cx, cy, under) {
  const { waves, foldV, foldAngle, glareX, glareTilt, glareWidth } = look;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const ss = scale === 1 ? 3 : 2; // подвыборка внутри пикселя
  for (let y = Math.floor(h * band[0]); y < Math.ceil(h * band[1]); y++) {
    for (let x = 0; x < w; x++) {
      // Далеко от наклейки — просто пакет (так быстрее).
      const ux = (cos * (x - cx) + sin * (y - cy)) / m;
      const vy = (-sin * (x - cx) + cos * (y - cy)) / m;
      if (Math.abs(ux) > label.W / 2 + 8 || Math.abs(vy) > label.H / 2 + 8) continue;
      const bg = under === null ? img[y * w + x] : under;
      let acc = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const dx = (x + (sx + 0.5) / ss - cx) / m;
          const dy = (y + (sy + 0.5) / ss - cy) / m;
          let u = cos * dx + sin * dy + label.W / 2;
          let v = -sin * dx + cos * dy + label.H / 2;
          for (const wv of waves) u += wv.amp * Math.sin(u * wv.fu + v * wv.fv + wv.ph);
          // Складка: вдоль линии поперёк штрихов полосы сдвинуты и тень.
          const fd = v - (foldV + foldAngle * (u - label.W / 2));
          let shade = 1;
          if (p.fold > 0 && Math.abs(fd) < 6) {
            u += p.fold * 2.5 * Math.sign(fd) * (1 - Math.abs(fd) / 6);
            shade = 1 - p.fold * 0.45 * (1 - Math.abs(fd) / 6);
          }
          const val = label.at(u, v);
          if (val === null) {
            acc += bg;
            continue;
          }
          let lum = 0.5 + (val - 0.5) * p.contrast;
          lum *= shade;
          // Блик: полоса почти белого света под углом.
          const gd = Math.abs(u - (glareX + glareTilt * (v - label.H / 2)));
          if (p.glare > 0 && gd < glareWidth) lum = lum + (1.15 - lum) * p.glare * (1 - (gd / glareWidth) ** 2);
          acc += lum;
        }
      }
      img[y * w + x] = acc / (ss * ss);
    }
  }
}

// Плохие условия по отдельности и вместе. Значения — диапазоны [от, до].
export const CONDITIONS = {
  мелкий: { module: [0.9, 1.4], angle: [-4, 4], blur: [0.4, 0.7], wrinkle: [0, 0], fold: [0, 0], glare: [0, 0], contrast: [0.85, 1], noise: [0.015, 0.03] },
  размытие: { module: [1.6, 2.4], angle: [-4, 4], blur: [1.2, 2.2], wrinkle: [0, 0], fold: [0, 0], glare: [0, 0], contrast: [0.85, 1], noise: [0.015, 0.03] },
  мятый: { module: [1.4, 2.2], angle: [-4, 4], blur: [0.5, 0.9], wrinkle: [0.5, 1.4], fold: [0, 0], glare: [0, 0], contrast: [0.85, 1], noise: [0.015, 0.03] },
  складка: { module: [1.4, 2.2], angle: [-4, 4], blur: [0.5, 0.9], wrinkle: [0, 0.3], fold: [0.6, 1], glare: [0, 0], contrast: [0.85, 1], noise: [0.015, 0.03] },
  блик: { module: [1.4, 2.2], angle: [-4, 4], blur: [0.5, 0.9], wrinkle: [0, 0.3], fold: [0, 0], glare: [0.6, 1], contrast: [0.85, 1], noise: [0.015, 0.03] },
  'низкий контраст': { module: [1.4, 2.2], angle: [-4, 4], blur: [0.5, 0.9], wrinkle: [0, 0], fold: [0, 0], glare: [0, 0], contrast: [0.15, 0.3], noise: [0.015, 0.03] },
  наклон: { module: [1.4, 2.2], angle: [15, 40], blur: [0.5, 0.9], wrinkle: [0, 0.3], fold: [0, 0], glare: [0, 0], contrast: [0.85, 1], noise: [0.015, 0.03] },
  'всё вместе': { module: [1.3, 2.2], angle: [-10, 10], blur: [0.5, 1.0], wrinkle: [0.3, 1.0], fold: [0, 0.8], glare: [0, 0.5], contrast: [0.4, 0.9], noise: [0.015, 0.03] },
};

export function pick(cond, rand) {
  const p = {};
  for (const [k, [lo, hi]] of Object.entries(cond)) p[k] = lo + (hi - lo) * rand();
  if (rand() < 0.5) p.angle = -p.angle;
  return p;
}
