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
  // Ложный код один раз: события нет. Верный код дважды — засчитан, когда ложный ушёл из окна.
  const f = new ScanFilter();
  assert.deepEqual(f.feed(['YT4920679225750'], 0, lookup, () => 0, weak), []);
  for (let t = 100; t <= 1500; t += 100) assert.deepEqual(f.feed([], t, lookup, () => 0, weak), []);
  assert.deepEqual(f.feed(['YT7920679085750'], 1600, lookup, () => 0, weak), []);
  assert.deepEqual(f.feed(['YT7920679085750'], 2000, lookup, () => 0, weak).map((e) => e.track), ['YT7920679085750']);
  for (let t = 2100; t < 5000; t += 100) assert.deepEqual(f.feed([], t, lookup, () => 0, weak), []);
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

test('фильтр: одна наклейка — один трек (слабый проход)', () => {
  const lookup = (c) => (/^YT\d{13}$/.test(c) ? c : null);
  const weak = { weak: true };
  // Как на стенде (складка): верный и ошибочный код читаются слабым проходом в одних и тех же кадрах.
  const f = new ScanFilter();
  const seq = [['YT1020723753049', 'YT1010709753049'], ['YT1010709753049', 'YT1020723753049'], ['YT1010709753049']];
  seq.forEach((codes, i) => assert.deepEqual(f.feed(codes, i * 400, lookup, () => 0, weak), [], `кадр ${i}`));
  // Слабые ошибки не мешают строгому чтению: верный трек срабатывает сразу.
  assert.deepEqual(f.feed(['YT1020723753049'], 1300, lookup, () => 0, { places: [P0] }).map((e) => e.track), ['YT1020723753049']);
  // Ошибочный код и потом не засчитывается: рядом верный.
  assert.deepEqual(f.feed(['YT1010709753049'], 1400, lookup, () => 0, weak), []);
  assert.deepEqual(f.feed(['YT1010709753049'], 1500, lookup, () => 0, weak), []);
  // Совсем другой код (другая длина) — не помеха.
  const g = new ScanFilter();
  assert.deepEqual(g.feed(['YT1020723753049', '6012345678901234567'], 0, lookup, () => 0, weak), []);
  assert.equal(g.feed(['YT1020723753049', '6012345678901234567'], 400, lookup, () => 0, weak).length, 1);
});

// Места кодов в кадре строгого прохода: центр и длина кода.
const P0 = { x: 500, y: 600, len: 300 };
const P0b = { x: 520, y: 610, len: 300 }; // та же наклейка, рука чуть сдвинулась
const P1 = { x: 500, y: 1100, len: 300 }; // соседняя коробка ниже

test('фильтр: одна наклейка — один трек (строгий проход, по месту в кадре)', () => {
  const lookup = (c) => (/^YT\d{13}$/.test(c) ? c : null);
  // Строгий: верный трек, через 8 кадров на том же месте — похожий ложный. Ложный не срабатывает и не краснеет.
  const f = new ScanFilter();
  assert.equal(f.feed(['YT2270044899027'], 0, lookup, () => 0, { places: [P0] }).length, 1);
  for (let t = 80; t < 640; t += 80) f.feed([], t, lookup);
  assert.deepEqual(f.feed(['YT2273044899009'], 640, lookup, () => 0, { places: [P0b] }), []);
  const notList = (c) => null;
  const g = new ScanFilter();
  g.feed(['YT2270044899027'], 0, lookup, () => 0, { places: [P0] });
  for (let t = 100; t <= 1400; t += 100) assert.deepEqual(g.feed(['YT2273044899009'], t, (c) => (c === 'YT2270044899027' ? c : notList(c)), () => 0, { places: [P0b] }), []);
  // Две соседние коробки с треками подряд (разные места) — обе срабатывают сразу, как раньше.
  const h = new ScanFilter();
  const ev = h.feed(['YT0000000012345', 'YT0000000012349'], 0, lookup, () => 0, { places: [P0, P1] });
  assert.deepEqual(ev.map((e) => e.track), ['YT0000000012345', 'YT0000000012349']);
  // Уже отмеченная коробка рядом со следующей похожей: следующая срабатывает сразу.
  const k = new ScanFilter();
  k.feed(['YT0000000012345'], 0, lookup, () => 0, { places: [P0] });
  assert.deepEqual(k.feed(['YT0000000012345', 'YT0000000012349'], 100, lookup, () => 0, { places: [P0, P1] }).map((e) => e.track), ['YT0000000012349']);
});

test('фильтр: пока слабый трек не подтверждён, номер заказа не краснеет', () => {
  const lookup = (c) => (c === 'YT1111111111111' ? c : null);
  const f = new ScanFilter();
  const order = '6012345678901234567';
  const events = [];
  // Круг из 5 кадров по 150 мс: строгий читает только номер заказа, слабый 0° — трек раз за круг.
  for (let i = 0; i < 12; i++) {
    const t = i * 150;
    const slot = i % 5;
    const ev = slot === 1
      ? f.feed(['YT1111111111111', order], t, lookup, () => 0, { weak: true })
      : f.feed(slot === 0 || slot === 3 ? [order] : [], t, lookup, () => 0, { weak: slot !== 0 && slot !== 3, places: [P0] });
    events.push(...ev.map((e) => e.type));
  }
  assert.deepEqual(events, ['match']);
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

test('фильтр: слабый трек, заблокированный похожей чужой коробкой, не держит красный', () => {
  // Коробка A из списка читается только слабым проходом; рядом чужая F с похожим треком читается строго.
  const lookup = (c) => (c === 'YT8008501234567' ? c : null);
  const f = new ScanFilter();
  const events = [];
  for (let i = 0; i < 30; i++) {
    const t = i * 150;
    const slot = i % 5;
    const ev = slot === 1
      ? f.feed(['YT8008501234567', 'YT8008501230000'], t, lookup, () => 0, { weak: true })
      : f.feed(slot === 0 || slot === 3 ? ['YT8008501230000'] : [], t, lookup, () => 0, { weak: slot !== 0 && slot !== 3, places: [P1] });
    events.push(...ev.map((e) => `${e.type}:${e.code}`));
  }
  // F краснеет (один раз), A молча не отмечается — её можно ввести цифрами.
  assert.deepEqual(events, ['unknown:YT8008501230000']);
});

test('фильтр: красный ждёт неподтверждённый слабый трек не дольше 1,5 с сверх обычного', () => {
  const lookup = (c) => (c === 'YT1111111111111' ? c : null);
  const f = new ScanFilter();
  f.feed(['YT1111111111111'], 0, lookup, () => 0, { weak: true }); // слабый трек один раз
  let red = null;
  for (let t = 100; t <= 3000 && red === null; t += 100) {
    if (f.feed(['YT2222222222222'], t, lookup, () => 0, { places: [P1] }).length) red = t;
  }
  // Трек один раз, в окне 1,5 с или 10 кадров: красный не раньше чем через 0,7 с, но и не через вечность.
  assert.ok(red !== null && red <= 100 + 700 + 1500, `красный на ${red} мс`);
});

test('фильтр: номер заказа вне полосы прицела не краснеет после зелёного слабого трека', () => {
  const lookup = (c) => (c === 'YT1111111111111' ? c : null);
  const f = new ScanFilter();
  const events = [];
  // Строгий читает только номер заказа O, слабый — только трек T (O вне полосы прицела).
  for (let i = 0; i < 30; i++) {
    const t = i * 150;
    const slot = i % 5;
    const ev = slot === 1
      ? f.feed(['YT1111111111111'], t, lookup, () => 0, { weak: true })
      : f.feed(slot === 0 || slot === 3 ? ['6012345678901234567'] : [], t, lookup, () => 0, { weak: slot !== 0 && slot !== 3, places: [P0] });
    events.push(...ev.map((e) => e.type));
  }
  assert.deepEqual(events, ['match']);
});

test('фильтр: неуверенное чтение (трек то верно, то с ошибкой) отмечается в doubtAt', () => {
  const lookup = (c) => (/^YT\d{13}$/.test(c) ? c : null);
  const f = new ScanFilter();
  f.feed(['YT1020723753049'], 0, lookup, () => 0, { weak: true });
  assert.equal(f.doubtAt, null);
  assert.deepEqual(f.feed(['YT1010709753049'], 400, lookup, () => 0, { weak: true }), []);
  assert.equal(f.doubtAt, 400);
});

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

test('«Ввести номер»: те же последние цифры в другой закупке — отмечать только нажатием', () => {
  const { store, a, b } = twoPurchases();
  assert.deepEqual(store.listsWithEnding('0012345', a), []);
  store.importParsed(parseNote('Закуп В\nЛена\n1. Зонт YT0000009912345'), 'В');
  assert.deepEqual(store.listsWithEnding('12345', a), ['Закуп В']);
  assert.deepEqual(store.listsWithEnding('5555', a), ['Закуп Б']);
  assert.deepEqual(store.listsWithEnding('5555', b), []);
});

test('номер, введённый руками, отмечается «вручную»', () => {
  const { store, a } = twoPurchases();
  const r = store.markByTrack('YT0000000067890', '67890', 1000, a, 'hand');
  assert.equal(r.result, 'found');
  assert.deepEqual(r.items.map((it) => it.arrivedBy), ['hand', 'hand']);
  const s = store.markByTrack('YT0000000012345', 'YT0000000012345', 2000, a);
  assert.equal(s.items[0].arrivedBy, 'scan');
});
