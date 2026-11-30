// Стенд: сколько испорченных штрихкодов читает сканер «как было» и «как стало», и сколько ложных чтений.
// Запуск: node tests/bench/run.mjs [наклеек на условие] [seed] [--4k] [--frames=10] [--shake=2] [--neighbors]
//   --4k  полоса прицела с камеры 3840×2160 (дольше)
//   --shake=15  шаг дрожания руки за кадр ±15 px (без опции ±2)
//   --neighbors  рядом вторая наклейка с похожим треком (1–3 последние цифры другие)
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
const TRACE = args.find((a) => a.startsWith('--trace='))?.slice(8); // разобрать одну наклейку по кадрам
const FRAMES = Number(args.find((a) => a.startsWith('--frames='))?.slice(9) || 10); // 10 — два круга проходов, 0,8 с
const FRAME_MS = 80; // ~12 кадров в секунду
// --shake=15 — рука дрожит сильнее: шаг сдвига за кадр до ±15 px (без опции ±2 px).
const SHAKE_ARG = args.find((a) => a.startsWith('--shake='));
const SHAKE = Number(SHAKE_ARG?.slice(8) || 2);
// --neighbors — рядом с каждой наклейкой вторая (другая коробка того же продавца): трек отличается в 1–3
// последних цифрах, центры кодов в 1,2–2 длинах кода. Ложное — событие с треком, которого нет ни на одной.
const NEIGHBORS = args.includes('--neighbors');
const EXTRA = Boolean(SHAKE_ARG) || NEIGHBORS; // без новых опций вывод — как раньше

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
// --neighbors: сколько раз отметились обе наклейки, одна или ни одной; расстояния между кодами.
const pairs = Object.fromEntries(cols.map((c) => [c, { both: 0, one: 0, none: 0 }]));
const gaps = [];
for (const [name, cond] of Object.entries(CONDITIONS)) {
  const got = Object.fromEntries(cols.map((c) => [c, { ok: 0, bad: 0 }]));
  for (let i = 0; i < N; i++) {
    const track = fakeTrack(rand);
    const label = await makeLabel(track, rand);
    const p = pick(cond, rand);
    const seed = Math.floor(rand() * 1e9);
    if (TRACE && track !== TRACE) continue;
    // Сосед — из своего генератора: первая наклейка, порча и рука те же, что без --neighbors.
    let nb = null;
    if (NEIGHBORS) {
      const nr = rng(seed + 50);
      const k = 1 + Math.floor(nr() * 3);
      let track2;
      do track2 = track.slice(0, -k) + Array.from({ length: k }, () => Math.floor(nr() * 10)).join('');
      while (track2 === track);
      const np = { ...pick(cond, nr), module: p.module, angle: p.angle, blur: p.blur };
      nb = { track: track2, label: await makeLabel(track2, nr), p: np, seed: seed + 51, gap: 1.2 + 0.8 * nr(), side: nr() < 0.5 ? -1 : 1 };
    }
    const hand = rng(seed + 1);
    let dx = 0;
    let dy = 0;
    // Код → каким проходом и в каком кадре впервые (для отчёта о ложных).
    const res = { 'было': new Map(), 'стало без подтверждения': new Map(), 'стало': new Map() };
    const note = (map, code, how) => map.has(code) || map.set(code, how);
    const filter = new ScanFilter();
    for (let f = 0; f < FRAMES; f++) {
      dx += (hand() - 0.5) * 2 * SHAKE;
      dy += (hand() - 0.5) * 2 * SHAKE;
      const jitter = { dx, dy, dAngle: (hand() - 0.5) * 1, noise: rng(seed + 100 + f) };
      const full = renderFrame(label, p, rng(seed), 1, [0, 1], jitter, nb);
      const aim = K4 ? crop(renderFrame(label, p, rng(seed), 2, BAND, jitter, nb)) : crop(full);
      if (nb && f === 0) gaps.push(full.neighborGap);
      // Было: каждый кадр — строгое чтение всего кадра.
      (await readBarcodes(full, STRICT_OPTIONS)).filter((r) => r.isValid).forEach((r) => note(res['было'], r.text, `строгий, кадр ${f}`));
      // Стало: проход по кругу.
      const { codes, strict, places } = await runPass(readBarcodes, PASSES[f % PASSES.length], { full, aim });
      const how = `${strict ? 'строгий' : 'слабый'}, кадр ${f}`;
      codes.forEach((c) => note(res['стало без подтверждения'], c, how));
      if (TRACE) console.log(f, PASSES[f % PASSES.length], strict ? 'строго' : 'слабо', codes.filter((c) => YT.test(c)));
      for (const ev of filter.feed(codes, f * FRAME_MS, anyTrack, () => 0, { weak: !strict, places })) {
        if (ev.type === 'match') note(res['стало'], ev.track, how);
      }
    }
    for (const c of cols) {
      if (res[c].has(track)) got[c].ok++;
      if (nb) {
        const n = Number(res[c].has(track)) + Number(res[c].has(nb.track));
        pairs[c][['none', 'one', 'both'][n]]++;
      }
      const wrong = [...res[c].keys()].filter((x) => YT.test(x) && x !== track && x !== nb?.track);
      if (wrong.length) {
        got[c].bad++;
        if (!EXTRA) console.log(`ЛОЖНОЕ (${c}) ${name}: ${track} → ${wrong.join(', ')}`);
        else console.log(`ЛОЖНОЕ (${c}) ${name}: ${track}${nb ? ` (сосед ${nb.track})` : ''} → ${wrong.map((x) => `${x} [${res[c].get(x)}]`).join(', ')}`);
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
if (EXTRA) console.log(`Дрожание руки ±${SHAKE} px за кадр${NEIGHBORS ? ', рядом вторая наклейка (ложное — трек не с этих двух наклеек)' : ''}.`);
console.log(['условие', ...cols].join(' | '));
for (const [name, got] of rows) console.log([name, ...cols.map((c) => `${got[c].ok}/${N}${got[c].bad ? ` (ложных ${got[c].bad})` : ''}`)].join(' | '));
console.log(['ИТОГО', ...cols.map((c) => `${total[c].ok}/${samples} (${Math.round((100 * total[c].ok) / samples)}%), ложных ${total[c].bad}`)].join(' | '));
if (NEIGHBORS) {
  console.log(['обе / одна / ни одной', ...cols.map((c) => `${pairs[c].both} / ${pairs[c].one} / ${pairs[c].none}`)].join(' | '));
  const s = gaps.slice().sort((x, y) => x - y);
  console.log(`Расстояние между центрами кодов, длин кода: от ${s[0].toFixed(2)} до ${s.at(-1).toFixed(2)}, медиана ${s[s.length >> 1].toFixed(2)}.`);
}
