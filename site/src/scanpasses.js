// Проходы распознавания: какой кусок кадра и как подготовить перед zxing.
// Без DOM и без экранов: сюда приходят пиксели, отсюда уходят тексты кодов. Работает и в node (стенд tests/bench).
//
// Почему несколько проходов (измерено на стенде tests/bench, см. 05-build-log.md):
// - линейный код, повёрнутый больше чем на ~15°, zxing почти не читает: ни одна строка не проходит через весь код;
// - мятый код и код с низким контрастом читаются лучше, если усреднить несколько строк вдоль штрихов
//   (шум уходит, полосы не размываются) и принять одну чистую строку (minLineCount 1).
// Каждый кадр — один проход, по кругу: время на кадр как раньше, полный круг — несколько кадров.

export const FORMATS = ['Code128', 'Code39', 'Code93', 'EANUPC', 'ITF', 'Codabar', 'QRCode', 'DataMatrix'];

// Строгое чтение, как было всегда: по его результату может быть и красный экран «нет в списке».
export const STRICT_OPTIONS = {
  formats: FORMATS,
  tryHarder: true,
  tryRotate: true, // вертикальный штрихкод сбоку наклейки
  tryInvert: false,
  maxNumberOfSymbols: 8,
};

// «Слабое» чтение подготовленной полосы: только линейные коды, достаточно одной строки.
// Его результат засчитывается, только если код точно совпал с треком открытой закупки
// и прочитан так в двух кадрах (ScanFilter в scanfilter.js; фото — после «Это она?»).
const WEAK_OPTIONS = {
  formats: ['Code128', 'Code39', 'Code93', 'ITF', 'Codabar'],
  tryHarder: true,
  tryRotate: false,
  tryInvert: false,
  tryDownscale: false,
  minLineCount: 1,
  maxNumberOfSymbols: 8,
};

/**
 * Проходы по кругу. region: 'full' — весь кадр (не больше 1920 по длинной стороне),
 * 'aim' — полоса вокруг рамки прицела в полном разрешении камеры.
 * angle — на сколько градусов повёрнут код; along — сколько строк усреднить вдоль штрихов.
 */
export const PASSES = [
  { region: 'full', strict: true },
  { region: 'aim', angle: 0, along: 1 },
  { region: 'aim', angle: 25, along: 2 },
  { region: 'full', strict: true },
  { region: 'aim', angle: -25, along: 2 },
];

function toGray(img) {
  const { data, width, height } = img;
  const g = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
  return g;
}

/**
 * Поворачивает картинку так, чтобы код под углом angle лёг ровно, и усредняет along строк вдоль штрихов.
 * Возвращает RGBA-картинку для zxing (ширина — вдоль кода, высота в along раз меньше).
 */
export function straighten(img, angle = 0, along = 1) {
  const { width: w, height: h } = img;
  const gray = toGray(img);
  const a = (angle * Math.PI) / 180;
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  // Ось кода d = (ca, sa), вдоль штрихов n = (-sa, ca). Рамка повёрнутой картинки — по проекциям углов.
  const corners = [[0, 0], [w, 0], [0, h], [w, h]];
  const ps = corners.map(([x, y]) => x * ca + y * sa);
  const qs = corners.map(([x, y]) => -x * sa + y * ca);
  const p0 = Math.min(...ps);
  const q0 = Math.min(...qs);
  const W = Math.ceil(Math.max(...ps) - p0);
  const H = Math.max(1, Math.floor((Math.max(...qs) - q0) / along));
  const out = new Uint8ClampedArray(W * H * 4);
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      const p = p0 + c + 0.5;
      let s = 0;
      for (let j = 0; j < along; j++) {
        const q = q0 + r * along + j + 0.5;
        let x = p * ca - q * sa - 0.5;
        let y = p * sa + q * ca - 0.5;
        x = x < 0 ? 0 : x > w - 1.001 ? w - 1.001 : x;
        y = y < 0 ? 0 : y > h - 1.001 ? h - 1.001 : y;
        const x0 = x | 0;
        const y0 = y | 0;
        const tx = x - x0;
        const ty = y - y0;
        const i = y0 * w + x0;
        s += (gray[i] * (1 - tx) + gray[i + 1] * tx) * (1 - ty) + (gray[i + w] * (1 - tx) + gray[i + w + 1] * tx) * ty;
      }
      const v = s / along;
      const o = (r * W + c) * 4;
      out[o] = out[o + 1] = out[o + 2] = v;
      out[o + 3] = 255;
    }
  }
  return { data: out, width: W, height: H };
}

/**
 * Один проход. read — функция zxing readBarcodes; frame — { full, aim } (картинки RGBA, aim может не быть).
 * Возвращает { codes, strict, places }: strict = false значит «слабое» чтение (только точное совпадение с треком);
 * places[i] — где код codes[i] в кадре строгого прохода { x, y, len } (центр и длина), у слабого — нет.
 */
export async function runPass(read, pass, frame) {
  if (pass.region === 'full' || !frame.aim) {
    const res = valid(await read(frame.full, STRICT_OPTIONS));
    return { codes: res.map((r) => r.text), strict: true, places: res.map(place) };
  }
  const img = straighten(frame.aim, pass.angle, pass.along);
  const res = valid(await read(img, WEAK_OPTIONS));
  return { codes: res.map((r) => r.text), strict: false, places: [] };
}

function valid(results) {
  return results.filter((r) => r.isValid && r.text);
}

function place({ position: p }) {
  if (!p) return undefined;
  const pts = [p.topLeft, p.topRight, p.bottomRight, p.bottomLeft];
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  return {
    x: pts.reduce((s, q) => s + q.x, 0) / 4,
    y: pts.reduce((s, q) => s + q.y, 0) / 4,
    len: Math.max(dist(p.topLeft, p.topRight), dist(p.topLeft, p.bottomLeft)),
  };
}
