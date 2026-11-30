// Стенд: сколько испорченных штрихкодов читает сканер «как было» и «как стало», и сколько ложных чтений.
// Запуск: node tests/bench/run.mjs [наклеек на условие] [seed] [--4k] [--frames=10]
//   --4k  полоса прицела с камеры 3840×2160 (дольше)
//
// Каждая наклейка — короткое «видео»: FRAMES кадров, рука чуть двигается, у каждого кадра свой шум.
// Кадр i разбирается проходом PASSES[i % 5], как в приложении, и идёт в ScanFilter, как в приложении.
// Ложное чтение — событие с другим треком формата YT + 13 цифр. Худший случай: считаем, что любой такой
// код есть в закупке (у одного продавца треки часто идут подряд), то есть точное совпадение его не отсекает.
import { readBarcodes } from 'zxing-wasm';
import { rng, fakeTrack, makeLabel, renderFrame, CONDITIONS, pick } from './scene.mjs';
import { PASSES, STRICT_OPTIONS, runPass } from '../../site/src/scanpasses.js';
import { ScanFilter } from '../../site/src/scanfilter.js';

const args = process.argv.slice(2);
const N = Number(args[0] || 12);
const SEED = Number(args[1] || 7);
const K4 = args.includes('--4k');
const FRAMES = Number(args.find((a) => a.startsWith('--frames='))?.slice(9) || 10); // 10 — два круга проходов, 0,8 с
const FRAME_MS = 80; // ~12 кадров в секунду

// Полоса кадра вокруг рамки прицела (22–48 % экрана) с запасом — как в scanner.js.
const BAND = [0.15, 0.55];
const crop = (img) => {
  const y0 = Math.floor(img.height * BAND[0]);
  const y1 = Math.ceil(img.height * BAND[1]);
  return { data: img.data.slice(y0 * img.width * 4, y1 * img.width * 4), width: img.width, height: y1 - y0 };
};
const YT = /^YT\d{13}$/;
const anyTrack = (c) => (YT.test(c) ? c : null);

const rand = rng(SEED);
const cols = ['было', 'стало без подтверждения', 'стало'];
const rows = [];
const total = Object.fromEntries(cols.map((c) => [c, { ok: 0, bad: 0 }]));
let samples = 0;
for (const [name, cond] of Object.entries(CONDITIONS)) {
  const got = Object.fromEntries(cols.map((c) => [c, { ok: 0, bad: 0 }]));
  for (let i = 0; i < N; i++) {
    const track = fakeTrack(rand);
    const label = await makeLabel(track, rand);
    const p = pick(cond, rand);
    const seed = Math.floor(rand() * 1e9);
    const hand = rng(seed + 1);
    let dx = 0;
    let dy = 0;
    const res = { 'было': new Set(), 'стало без подтверждения': new Set(), 'стало': new Set() };
    const filter = new ScanFilter();
    for (let f = 0; f < FRAMES; f++) {
      dx += (hand() - 0.5) * 4;
      dy += (hand() - 0.5) * 4;
      const jitter = { dx, dy, dAngle: (hand() - 0.5) * 1, noise: rng(seed + 100 + f) };
      const full = renderFrame(label, p, rng(seed), 1, [0, 1], jitter);
      const aim = K4 ? crop(renderFrame(label, p, rng(seed), 2, BAND, jitter)) : crop(full);
      // Было: каждый кадр — строгое чтение всего кадра.
      (await readBarcodes(full, STRICT_OPTIONS)).filter((r) => r.isValid).forEach((r) => res['было'].add(r.text));
      // Стало: проход по кругу.
      const { codes, strict } = await runPass(readBarcodes, PASSES[f % PASSES.length], { full, aim });
      codes.forEach((c) => res['стало без подтверждения'].add(c));
      for (const ev of filter.feed(codes, f * FRAME_MS, anyTrack, () => 0, { weak: !strict })) {
        if (ev.type === 'match') res['стало'].add(ev.track);
      }
    }
    for (const c of cols) {
      if (res[c].has(track)) got[c].ok++;
      const wrong = [...res[c]].filter((x) => YT.test(x) && x !== track);
      if (wrong.length) {
        got[c].bad++;
        console.log(`ЛОЖНОЕ (${c}) ${name}: ${track} → ${wrong.join(', ')}`);
      }
    }
    samples++;
  }
  rows.push([name, got]);
  for (const c of cols) {
    total[c].ok += got[c].ok;
    total[c].bad += got[c].bad;
  }
  process.stderr.write(`${name} готово\n`);
}

console.log(`\nSeed ${SEED}, ${N} наклеек на условие, видео по ${FRAMES} кадров${K4 ? ', камера 4K' : ', камера 1080×1920'}.`);
console.log(['условие', ...cols].join(' | '));
for (const [name, got] of rows) console.log([name, ...cols.map((c) => `${got[c].ok}/${N}${got[c].bad ? ` (ложных ${got[c].bad})` : ''}`)].join(' | '));
console.log(['ИТОГО', ...cols.map((c) => `${total[c].ok}/${samples} (${Math.round((100 * total[c].ok) / samples)}%), ложных ${total[c].bad}`)].join(' | '));
