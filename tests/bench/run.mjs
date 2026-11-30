// Стенд: сколько испорченных штрихкодов читает сканер «как было» и «как стало».
// Запуск: node tests/bench/run.mjs [кадров на условие] [seed] [--4k] [--all]
//   --4k  ещё и кадр камеры 3840×2160 (полоса прицела в полном разрешении)
//   --all  каждый проход по отдельности (для подбора проходов)
import { readBarcodes } from 'zxing-wasm';
import { rng, fakeTrack, makeLabel, renderFrame, CONDITIONS, pick } from './scene.mjs';
import { PASSES, STRICT_OPTIONS, runPass, straighten } from '../../site/src/scanpasses.js';

const args = process.argv.slice(2);
const N = Number(args[0] || 12);
const SEED = Number(args[1] || 7);
const K4 = args.includes('--4k');
const ALL = args.includes('--all');

// Полоса кадра вокруг рамки прицела (22–48 % экрана) с запасом — как в scanner.js.
export const BAND = [0.15, 0.55];

function crop(img, band) {
  const y0 = Math.floor(img.height * band[0]);
  const y1 = Math.ceil(img.height * band[1]);
  return { data: img.data.slice(y0 * img.width * 4, y1 * img.width * 4), width: img.width, height: y1 - y0 };
}

const WEAK = { formats: ['Code128'], tryHarder: true, tryRotate: false, tryInvert: false, tryDownscale: false, minLineCount: 1, maxNumberOfSymbols: 8 };
const SINGLE = [];
if (ALL) {
  for (const angle of [0, 12, -12, 25, -25, 40, -40]) {
    for (const along of [1, 3, 5]) SINGLE.push({ name: `угол ${angle}, вдоль ${along}`, angle, along });
  }
}

const rand = rng(SEED);
const rows = [];
const time = { old: 0, cycle: 0, cycle4k: 0 };
let frames = 0;
let wrongTotal = 0;
const passTime = [];
for (const [name, cond] of Object.entries(CONDITIONS)) {
  const got = { old: 0, cycle: 0, cycle4k: 0 };
  for (const s of SINGLE) got[s.name] = 0;
  for (let i = 0; i < N; i++) {
    const track = fakeTrack(rand);
    const label = await makeLabel(track, rand);
    const p = pick(cond, rand);
    const seed = Math.floor(rand() * 1e9);
    const full = renderFrame(label, p, rng(seed));
    const frame = { full, aim: crop(full, BAND) };
    const ok = (codes) => codes.includes(track);
    const wrong = (codes) => codes.filter((c) => /^YT\d{13}$/.test(c) && c !== track);

    let t0 = performance.now();
    const old = (await readBarcodes(full, STRICT_OPTIONS)).filter((r) => r.isValid).map((r) => r.text);
    time.old += performance.now() - t0;
    if (ok(old)) got.old++;

    // Круг проходов: как несколько кадров подряд одной и той же наклейки.
    t0 = performance.now();
    let hit = false;
    for (const [pi, pass] of PASSES.entries()) {
      const tp = performance.now();
      const { codes } = await runPass(readBarcodes, pass, frame);
      passTime[pi] = (passTime[pi] || 0) + performance.now() - tp;
      if (wrong(codes).length) {
        wrongTotal++;
        console.log('ЛОЖНОЕ', name, pass, wrong(codes), track);
      }
      if (ok(codes)) hit = true;
    }
    time.cycle += (performance.now() - t0) / PASSES.length;
    if (hit) got.cycle++;

    if (K4) {
      const big = { full, aim: crop(renderFrame(label, p, rng(seed), 2, BAND), BAND) };
      t0 = performance.now();
      let hit4 = false;
      for (const pass of PASSES) if (ok((await runPass(readBarcodes, pass, big)).codes)) hit4 = true;
      time.cycle4k += (performance.now() - t0) / PASSES.length;
      if (hit4) got.cycle4k++;
    }
    for (const s of SINGLE) {
      const res = await readBarcodes(straighten(frame.aim, s.angle, s.along), WEAK);
      if (res.some((r) => r.isValid && r.text === track)) got[s.name]++;
    }
    frames++;
  }
  rows.push([name, got]);
  process.stderr.write(`${name} готово\n`);
}

const cols = [['old', 'было'], ['cycle', 'стало'], ...(K4 ? [['cycle4k', 'стало + камера 4K']] : []), ...SINGLE.map((s) => [s.name, s.name])];
console.log(`Кадров на условие: ${N}, seed ${SEED}. Кадр камеры 1080×1920, наклейка в рамке прицела.\n`);
console.log(['условие', ...cols.map((c) => c[1])].join(' | '));
const sum = {};
for (const [name, got] of rows) {
  console.log([name, ...cols.map(([k]) => `${got[k]}/${N}`)].join(' | '));
  for (const [k] of cols) sum[k] = (sum[k] || 0) + got[k];
}
console.log(['ИТОГО', ...cols.map(([k]) => `${sum[k]}/${frames} (${Math.round((100 * sum[k]) / frames)}%)`)].join(' | '));
console.log(`мс на кадр (этот ПК, node): было ${(time.old / frames).toFixed(0)}, стало ${(time.cycle / frames).toFixed(0)}${K4 ? `, 4K ${(time.cycle4k / frames).toFixed(0)}` : ''}`);
console.log(`мс по проходам: ${PASSES.map((p, i) => `${p.region}${p.angle !== undefined ? ` ${p.angle}°` : ''} ${(passTime[i] / frames).toFixed(0)}`).join(', ')}`);
console.log(`Ложных чтений (другой трек вместо нужного): ${wrongTotal}`);
