// Решает, когда считанный код превращается в событие для экрана.
// - Один и тот же код (или трек) не срабатывает повторно, пока он в кадре.
// - Красный экран только для похожих на трек кодов, которые продержались в кадре
//   unknownDelayMs и ни разу не попались в одном кадре с кодом из списка
//   (на одной наклейке бывает несколько кодов: трек, номер заказа и т. п.).
// - Кадр «слабого» прохода (weak) даёт только совпадения с треками; новых красных он не создаёт.
//   Когда слабый трек засчитан, чужие коды, которые ждут красного и видны сейчас (за confirmMs), глушатся:
//   строгий проход читает их рядом с треком, которого сам не видит (номер заказа той же наклейки).
//   Так же и строгий трек глушит все коды своего кадра — где бы они ни были.
// - doubtAt — когда трек списка был отложен из-за похожего кода (чтение неуверенное): экран может
//   сразу подсказать «введи последние цифры».
//
// Защита от ложных чтений (худший сбой — отметить не ту посылку). Ошибка чтения меняет пару цифр
// так, что контрольная сумма Code128 сходится (на стенде: YT7920679085750 → YT4920679225750).
// 1. Слабый трек засчитывается, только когда тот же код прочитан слабым проходом ещё в одном кадре:
//    не дальше confirmMs или не дальше confirmFrames кадров (два круга проходов на медленном телефоне).
// 2. Складка искажает код одинаково на соседних кадрах, ошибка повторяется. Поэтому слабый трек
//    не засчитывается, пока в окне есть любой другой похожий код (та же длина, отличие не больше
//    6 знаков). Тогда решает строгое чтение или ввод номера руками.
// 3. Строгое чтение тоже иногда так ошибается (на стенде: верный трек, через 8 кадров — похожий ложный
//    на том же месте). Строгий трек не срабатывает, если похожий код строгий проход видел за окно
//    на том же месте кадра (places): это та же наклейка. Похожий трек соседней коробки — в другом месте,
//    он не мешает. Коды слабых кадров строгое чтение не блокируют. Первое строгое чтение — сразу, как раньше.
// 4. Похожий на трек код на том же месте, что недавно прочитанный трек, не краснеет: это ошибка чтения.
// 5. Пока в окне есть неподтверждённый слабый трек, красный ждёт: возможно, это его наклейка.
//    Ждёт не дольше confirmMs сверх unknownDelayMs. Трек, заблокированный похожим кодом (правило 2),
//    в ожидание не попадает: иначе ни зелёного, ни красного, пока обе коробки в кадре.
import { isTrackLikeCode } from './match.js';
import { normalizeTrack } from './parse.js';

export class ScanFilter {
  constructor({ holdMs = 1500, unknownDelayMs = 700, confirmMs = 1500, confirmFrames = 10 } = {}) {
    this.holdMs = holdMs;
    this.unknownDelayMs = unknownDelayMs;
    this.confirmMs = confirmMs;
    this.confirmFrames = confirmFrames;
    this.frame = 0; // номер кадра (вызова feed)
    this.doubtAt = null; // когда трек отложен из-за похожего кода
    this.seen = new Map(); // ключ → { first, last, fired, red }
    this.weakSeen = new Map(); // трек из слабого кадра → { at, frame }
    this.recentAll = new Map(); // любой код любого кадра → { at, frame }
    this.recentStrict = new Map(); // код строгого кадра → { at, frame, place, track }
  }

  recent(prev, now) {
    return now - prev.at <= this.confirmMs || this.frame - prev.frame <= this.confirmFrames;
  }

  // Слабый трек подтверждён, если тот же код уже был в другом слабом кадре недавно.
  confirmWeak(code, now) {
    const prev = this.weakSeen.get(code);
    this.weakSeen.set(code, { at: now, frame: this.frame });
    return Boolean(prev) && prev.frame !== this.frame && this.recent(prev, now);
  }

  // Правило 2: в окне или в этом же кадре есть другой похожий код (любого прохода, где угодно).
  similarAnywhere(code, here) {
    for (const other of [...this.recentAll.keys(), ...here.map((h) => h.code)]) if (similar(code, other)) return true;
    return false;
  }

  // Правила 3 и 4: строгий проход видел похожий код на том же месте (за окно или в этом же кадре).
  // onlyTracks — сравнивать только с треками списка.
  similarSamePlace(code, place, here, onlyTracks = false) {
    for (const [other, prev] of [...this.recentStrict, ...here.map((h) => [h.code, h])]) {
      if ((!onlyTracks || prev.track) && similar(code, other) && near(place, prev.place)) return true;
    }
    return false;
  }

  /**
   * @param {string[]} codes тексты штрихкодов в кадре
   * @param {number} now время в мс
   * @param {(code: string) => string | null} lookup трек из списка для кода или null
   * @param {(code: string) => number} [score] насколько код похож на треки списка (из нескольких
   *   чужих кодов одной наклейки красным показывается самый похожий)
   * @param {{ weak?: boolean, places?: Array<{x: number, y: number, len: number}|undefined> }} [opts]
   *   weak — кадр слабого прохода: без красного экрана; places[i] — где код codes[i] в кадре (строгий проход)
   * @returns {Array<{type: 'match', code: string, track: string} | {type: 'unknown', code: string}>}
   */
  feed(codes, now, lookup, score = () => 0, { weak = false, places = [] } = {}) {
    for (const [key, entry] of this.seen) {
      if (now - entry.last > this.holdMs) this.seen.delete(key);
    }
    this.frame++;
    for (const map of [this.weakSeen, this.recentAll, this.recentStrict]) {
      for (const [code, prev] of map) if (!this.recent(prev, now)) map.delete(code);
    }

    // Коды этого кадра: с местом (строгий проход) и признаком «трек списка».
    const here = codes.map((raw, i) => ({ code: normalizeTrack(raw), place: places[i] })).filter((h) => h.code);
    here.forEach((h) => (h.track = Boolean(lookup(h.code))));
    const strictHere = weak ? [] : here;

    const frame = new Map(); // ключ → { code, track, entry, place }
    codes.forEach((raw, i) => {
      const code = normalizeTrack(raw);
      if (!code) return;
      const place = places[i];
      const track = lookup(code);
      const key = track ? `T:${track}` : `C:${code}`;
      if (frame.has(key)) return;
      if (weak && !track && !this.seen.has(key)) return;
      if (track && !this.seen.get(key)?.fired) {
        // Неподтверждённый или спорный трек не учитывается вовсе: ни события, ни «той же наклейки».
        if (weak && this.similarAnywhere(code, here)) {
          this.doubtAt = now;
          return;
        }
        if (weak && !this.confirmWeak(code, now)) return;
        if (!weak && this.similarSamePlace(code, place, strictHere)) return;
      }
      let entry = this.seen.get(key);
      if (!entry) {
        entry = { first: now, last: now, fired: false, red: false };
        this.seen.set(key, entry);
      }
      entry.last = now;
      frame.set(key, { code, track, entry, place });
    });
    // Окна запоминаются после проверки (коды этого кадра проверены через here).
    codes.forEach((raw, i) => {
      const code = normalizeTrack(raw);
      if (!code) return;
      this.recentAll.set(code, { at: now, frame: this.frame });
      if (!weak) this.recentStrict.set(code, { at: now, frame: this.frame, place: places[i], track: Boolean(lookup(code)) });
    });

    const items = [...frame.values()];
    // В кадре код из списка или уже показанный красный: остальные коды — с той же наклейки.
    const sameLabel = items.some((f) => f.track || f.entry.red);

    const events = [];
    for (const f of items) {
      if (f.track && !f.entry.fired) {
        f.entry.fired = true;
        events.push({ type: 'match', code: f.code, track: f.track });
        if (weak) {
          for (const [key, e] of this.seen) if (key.startsWith('C:') && !e.fired && now - e.last <= this.confirmMs) e.fired = true;
        }
      }
    }

    const pending = items.filter((f) => !f.track && !f.entry.fired);
    for (const f of pending) {
      // Служебный код наклейки (QR с адресом и т. п.), второй код той же наклейки
      // или ошибочное чтение недавнего трека на том же месте: молчим.
      if (!isTrackLikeCode(f.code) || sameLabel || this.similarSamePlace(f.code, f.place, strictHere, true)) f.entry.fired = true;
    }
    if (weak) return events;
    // Неподтверждённый слабый трек в окне: красный подождёт (не дольше confirmMs).
    const waitWeak = [...this.weakSeen.keys()].some((code) => lookup(code) && !this.seen.get(`T:${lookup(code)}`)?.fired);
    const delay = this.unknownDelayMs + (waitWeak ? this.confirmMs : 0);
    const ready = pending.filter((f) => !f.entry.fired && now - f.entry.first >= delay);
    if (ready.length) {
      const best = ready.reduce((a, b) => (score(b.code) > score(a.code) ? b : a));
      for (const f of pending) f.entry.fired = true; // одна наклейка — один красный
      best.entry.red = true;
      events.push({ type: 'unknown', code: best.code });
    }
    return events;
  }
}

// Похожие коды: та же длина и отличие не больше чем в 6 знаках (ошибка чтения меняет пару цифр Code128).
function similar(a, b) {
  if (a === b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++diff > 6) return false;
  return true;
}

// Одно место кадра: центры ближе трёх четвертей длины кода. Место неизвестно — считаем, что то же (осторожно).
function near(a, b) {
  if (!a || !b) return true;
  return Math.hypot(a.x - b.x, a.y - b.y) <= 0.75 * Math.max(a.len, b.len, 1);
}
