// Надёжное чтение и запасной путь сканера. Только выдуманные треки.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readBarcodes } from 'zxing-wasm';
import { rng, fakeTrack, makeLabel, renderFrame } from './bench/scene.mjs';
import { PASSES, STRICT_OPTIONS, runPass, straighten } from '../site/src/scanpasses.js';
import { ScanFilter } from '../site/src/scanfilter.js';
import { createStore } from '../site/src/store.js';
import { parseNote } from '../site/src/parse.js';

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
}

const band = (img) => {
  const y0 = Math.floor(img.height * 0.15);
  const y1 = Math.ceil(img.height * 0.55);
  return { data: img.data.slice(y0 * img.width * 4, y1 * img.width * 4), width: img.width, height: y1 - y0 };
};

async function readAll(frame) {
  const out = [];
  for (const pass of PASSES) out.push(...(await runPass(readBarcodes, pass, frame)).codes);
  return out;
}

test('стенд: код под наклоном 25–35° раньше не читался, теперь читается; чужих треков не появляется', async () => {
  const rand = rng(101);
  let before = 0;
  let after = 0;
  for (const angle of [25, -28, 32, -35]) {
    const track = fakeTrack(rand);
    const label = await makeLabel(track, rand);
    const full = renderFrame(label, { module: 1.8, angle, blur: 0.6, wrinkle: 0.2, fold: 0, glare: 0, contrast: 0.9, noise: 0.02 }, rand);
    const old = (await readBarcodes(full, STRICT_OPTIONS)).filter((r) => r.isValid).map((r) => r.text);
    const now = await readAll({ full, aim: band(full) });
    if (old.includes(track)) before++;
    if (now.includes(track)) after++;
    assert.deepEqual(now.filter((c) => /^YT\d{13}$/.test(c) && c !== track), []);
  }
  assert.equal(before, 0);
  assert.equal(after, 4);
});

test('стенд: складка поперёк штрихов — новые проходы читают не хуже старого', async () => {
  const rand = rng(202);
  let before = 0;
  let after = 0;
  for (let i = 0; i < 4; i++) {
    const track = fakeTrack(rand);
    const label = await makeLabel(track, rand);
    const full = renderFrame(label, { module: 1.7, angle: 3, blur: 0.7, wrinkle: 0.2, fold: 0.9, glare: 0, contrast: 0.9, noise: 0.02 }, rand);
    const old = (await readBarcodes(full, STRICT_OPTIONS)).filter((r) => r.isValid).map((r) => r.text);
    if (old.includes(track)) before++;
    if ((await readAll({ full, aim: band(full) })).includes(track)) after++;
  }
  assert.ok(after >= before, `было ${before}, стало ${after}`);
});

test('straighten: ровный код не портится, высота делится на along', () => {
  const w = 40;
  const h = 12;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.fill(x % 4 < 2 ? 0 : 255, (y * w + x) * 4, (y * w + x) * 4 + 3);
  const out = straighten({ data, width: w, height: h }, 0, 3);
  assert.equal(out.width, w);
  assert.equal(out.height, 4);
  assert.equal(out.data[0], 0);
  assert.equal(out.data[2 * 4], 255);
});

test('фильтр: слабый проход даёт только совпадения и никогда не красный', () => {
  const f = new ScanFilter({ holdMs: 1500, unknownDelayMs: 700 });
  const lookup = (c) => (c === 'YT1111111111111' ? c : null);
  // Чужой похожий на трек код только в слабых кадрах: красного нет даже через секунды.
  for (let t = 0; t <= 3000; t += 100) assert.deepEqual(f.feed(['YT9999999999999'], t, lookup, () => 0, { weak: true }), []);
  // Свой трек в двух слабых кадрах — зелёный.
  assert.deepEqual(f.feed(['YT1111111111111'], 3100, lookup, () => 0, { weak: true }), []);
  assert.deepEqual(f.feed(['YT1111111111111'], 3500, lookup, () => 0, { weak: true }), [{ type: 'match', code: 'YT1111111111111', track: 'YT1111111111111' }]);
});

test('фильтр: слабое чтение в одном кадре не засчитывается, в двух — засчитывается', () => {
  const lookup = (c) => (/^YT\d{13}$/.test(c) ? c : null); // любой YT-код — трек закупки (худший случай)
  const weak = { weak: true };
  // Ложный код один раз между верными: события нет.
  const f = new ScanFilter();
  assert.deepEqual(f.feed(['YT4920679225750'], 0, lookup, () => 0, weak), []);
  assert.deepEqual(f.feed([], 100, lookup, () => 0, weak), []);
  assert.deepEqual(f.feed(['YT7920679085750'], 200, lookup, () => 0, weak), []);
  assert.deepEqual(f.feed(['YT7920679085750'], 600, lookup, () => 0, weak).map((e) => e.track), ['YT7920679085750']);
  for (let t = 700; t < 5000; t += 100) assert.deepEqual(f.feed([], t, lookup, () => 0, weak), []);
  // Тот же код дважды, но дальше окна (1,5 с и 10 кадров) — не подтверждён; потом ещё раз быстро — подтверждён.
  const g = new ScanFilter();
  assert.deepEqual(g.feed(['YT4920679225750'], 0, lookup, () => 0, weak), []);
  for (let t = 100; t <= 1900; t += 100) g.feed([], t, lookup, () => 0, weak);
  assert.deepEqual(g.feed(['YT4920679225750'], 2000, lookup, () => 0, weak), []);
  assert.equal(g.feed(['YT4920679225750'], 2400, lookup, () => 0, weak).length, 1);
  // Медленный телефон: кадр раз в 0,8 с, второе чтение через 4 кадра (3,2 с) — подтверждено.
  const k = new ScanFilter();
  assert.deepEqual(k.feed(['YT7920679085750'], 0, lookup, () => 0, weak), []);
  for (const t of [800, 1600, 2400]) k.feed([], t, lookup, () => 0, weak);
  assert.equal(k.feed(['YT7920679085750'], 3200, lookup, () => 0, weak).length, 1);
  // Строгое чтение срабатывает с первого кадра, как раньше.
  const h = new ScanFilter();
  assert.equal(h.feed(['YT1111111111111'], 0, lookup).length, 1);
});

test('фильтр: номер заказа, замеченный строгим проходом, глушится, когда слабый проход подтвердил трек', () => {
  const f = new ScanFilter({ holdMs: 1500, unknownDelayMs: 700 });
  const lookup = (c) => (c === 'YT1111111111111' ? c : null);
  assert.deepEqual(f.feed(['6012345678901234567'], 0, lookup), []); // строгий: только номер заказа
  assert.deepEqual(f.feed(['YT1111111111111', '6012345678901234567'], 200, lookup, () => 0, { weak: true }), []);
  const ev = f.feed(['YT1111111111111', '6012345678901234567'], 400, lookup, () => 0, { weak: true });
  assert.deepEqual(ev.map((e) => e.type), ['match']);
  assert.deepEqual(f.feed(['6012345678901234567'], 1000, lookup), []); // строгий снова: красного нет
});

function twoPurchases() {
  const store = createStore(memoryStorage());
  store.importParsed(parseNote('Закуп А\nОля\n1. Шарф YT0000000012345\n5. Варежки YT0000000112345\n2. Носки YT0000000067890\n3. Шапка YT0000000067890\n4. Плед YT0000000099345'), 'А');
  store.importParsed(parseNote('Закуп Б\nИра\n1. Сумка YT0000000055555'), 'Б');
  const [b, a] = store.purchases();
  return { store, a: a.id, b: b.id };
}

test('точный трек только своей закупки: для «слабого» чтения', () => {
  const { store, a, b } = twoPurchases();
  assert.equal(store.exactTrack('yt0000000012345', a), 'YT0000000012345');
  assert.equal(store.exactTrack('YT0000000012345', b), null); // трек другой закупки
  assert.equal(store.exactTrack('XXYT0000000012345', a), null); // трек внутри длинного кода — не точное совпадение
});

test('«Ввести номер»: по последним цифрам находятся посылки закупки, неприехавшие первыми', () => {
  const { store, a, b } = twoPurchases();
  assert.deepEqual(store.findByEnding('345', a), []); // меньше 4 цифр — рано
  const two = store.findByEnding('0012345', a);
  assert.deepEqual(two.map((g) => g.track), ['YT0000000012345']);
  assert.deepEqual(store.findByEnding('5555', a), []); // это трек закупки Б
  assert.equal(store.findByEnding('5555', b).length, 1);
  // Два трека кончаются на 12345: показываются оба, отмеченный — после неотмеченного.
  store.markByTrack('YT0000000012345', 'YT0000000012345', 1000, a);
  assert.deepEqual(store.findByEnding('12345', a).map((g) => g.track), ['YT0000000112345', 'YT0000000012345']);
  // Под одним треком два товара — одна группа с обоими.
  const g = store.findByEnding('67890', a);
  assert.equal(g.length, 1);
  assert.equal(g[0].items.length, 2);
});

test('номер, введённый руками, отмечается «вручную»', () => {
  const { store, a } = twoPurchases();
  const r = store.markByTrack('YT0000000067890', '67890', 1000, a, 'hand');
  assert.equal(r.result, 'found');
  assert.deepEqual(r.items.map((it) => it.arrivedBy), ['hand', 'hand']);
  const s = store.markByTrack('YT0000000012345', 'YT0000000012345', 2000, a);
  assert.equal(s.items[0].arrivedBy, 'scan');
});
