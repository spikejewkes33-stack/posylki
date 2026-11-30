// Решает, когда считанный код превращается в событие для экрана.
// - Один и тот же код (или трек) не срабатывает повторно, пока он в кадре.
// - Красный экран только для похожих на трек кодов, которые продержались в кадре
//   unknownDelayMs и ни разу не попались в одном кадре с кодом из списка
//   (на одной наклейке бывает несколько кодов: трек, номер заказа и т. п.).
// - Кадр «слабого» прохода (weak) даёт только совпадения с треками; новых красных он не создаёт,
//   но глушит уже замеченные чужие коды той же наклейки, если в нём есть трек.
// - Слабое чтение может ошибиться в паре цифр так, что контрольная сумма Code128 сойдётся
//   (на стенде: YT7920679085750 прочитан как YT4920679225750). Поэтому трек из слабого кадра
//   засчитывается, только когда тот же код прочитан слабым проходом ещё в одном кадре: не дальше confirmMs
//   или не дальше confirmFrames кадров (два круга проходов — если телефон разбирает кадры медленно).
//   Строгое чтение срабатывает с первого кадра, как раньше.
import { isTrackLikeCode } from './match.js';
import { normalizeTrack } from './parse.js';

export class ScanFilter {
  constructor({ holdMs = 1500, unknownDelayMs = 700, confirmMs = 1500, confirmFrames = 10 } = {}) {
    this.holdMs = holdMs;
    this.unknownDelayMs = unknownDelayMs;
    this.confirmMs = confirmMs;
    this.confirmFrames = confirmFrames;
    this.frame = 0; // номер кадра (вызова feed)
    this.seen = new Map(); // ключ → { first, last, fired }
    this.weakSeen = new Map(); // код слабого кадра → { at, frame } последнего чтения
  }

  // Слабый код подтверждён, если тот же код уже был в другом слабом кадре недавно (по времени или по кадрам).
  confirmWeak(code, now) {
    const prev = this.weakSeen.get(code);
    this.weakSeen.set(code, { at: now, frame: this.frame });
    return Boolean(prev) && prev.frame !== this.frame && this.recent(prev, now);
  }

  recent(prev, now) {
    return now - prev.at <= this.confirmMs || this.frame - prev.frame <= this.confirmFrames;
  }

  /**
   * @param {string[]} codes тексты штрихкодов в кадре
   * @param {number} now время в мс
   * @param {(code: string) => string | null} lookup трек из списка для кода или null
   * @param {(code: string) => number} [score] насколько код похож на треки списка (из нескольких
   *   чужих кодов одной наклейки красным показывается самый похожий)
   * @param {{ weak?: boolean }} [opts] weak — кадр слабого прохода: без красного экрана
   * @returns {Array<{type: 'match', code: string, track: string} | {type: 'unknown', code: string}>}
   */
  feed(codes, now, lookup, score = () => 0, { weak = false } = {}) {
    for (const [key, entry] of this.seen) {
      if (now - entry.last > this.holdMs) this.seen.delete(key);
    }
    this.frame++;
    for (const [code, prev] of this.weakSeen) {
      if (!this.recent(prev, now)) this.weakSeen.delete(code);
    }

    const frame = new Map(); // ключ → { code, track, entry }
    for (const raw of codes) {
      const code = normalizeTrack(raw);
      if (!code) continue;
      const track = lookup(code);
      const key = track ? `T:${track}` : `C:${code}`;
      if (frame.has(key)) continue;
      if (weak && !track && !this.seen.has(key)) continue;
      // Неподтверждённый слабый трек не учитывается вовсе: ни события, ни «той же наклейки».
      if (weak && track && !this.seen.get(key)?.fired && !this.confirmWeak(code, now)) continue;
      let entry = this.seen.get(key);
      if (!entry) {
        entry = { first: now, last: now, fired: false, red: false };
        this.seen.set(key, entry);
      }
      entry.last = now;
      frame.set(key, { code, track, entry });
    }
    const items = [...frame.values()];
    // В кадре код из списка или уже показанный красный: остальные коды — с той же наклейки.
    const sameLabel = items.some((f) => f.track || f.entry.red);

    const events = [];
    for (const f of items) {
      if (f.track && !f.entry.fired) {
        f.entry.fired = true;
        events.push({ type: 'match', code: f.code, track: f.track });
      }
    }

    const pending = items.filter((f) => !f.track && !f.entry.fired);
    for (const f of pending) {
      // Служебный код наклейки (QR с адресом и т. п.) или второй код той же наклейки: молчим.
      if (!isTrackLikeCode(f.code) || sameLabel) f.entry.fired = true;
    }
    if (weak) return events;
    const ready = pending.filter((f) => !f.entry.fired && now - f.entry.first >= this.unknownDelayMs);
    if (ready.length) {
      const best = ready.reduce((a, b) => (score(b.code) > score(a.code) ? b : a));
      for (const f of pending) f.entry.fired = true; // одна наклейка — один красный
      best.entry.red = true;
      events.push({ type: 'unknown', code: best.code });
    }
    return events;
  }
}
