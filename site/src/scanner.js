// Камера и распознавание штрихкодов (zxing-wasm, файл библиотеки лежит рядом, работает без интернета).
// Какие проходы и как готовить кадр — в scanpasses.js (без DOM, проверяется стендом tests/bench).
/* global ZXingWASM */
import { PASSES, runPass } from './scanpasses.js';

let prepared = false;
function prepare() {
  if (prepared) return;
  prepared = true;
  const wasmUrl = new URL('../vendor/zxing_reader.wasm', import.meta.url).href;
  ZXingWASM.prepareZXingModule({
    overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) },
    fireImmediately: true,
  });
}

function read(input, options) {
  prepare();
  return ZXingWASM.readBarcodes(input, options);
}

// Длинная сторона кадра для прохода «весь кадр»: как было до камеры 4K.
const FULL_MAX = 1920;

/**
 * Распознаёт коды на фото (запасной путь, если камера капризничает): все проходы по очереди.
 * Возвращает { strict, weak }: weak — коды «слабых» проходов (засчитывать только при точном совпадении).
 */
export async function decodeImage(file) {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const k = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
  canvas.width = Math.round(bitmap.width * k);
  canvas.height = Math.round(bitmap.height * k);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const out = { strict: new Set(), weak: new Set() };
  for (const pass of PASSES) {
    const { codes, strict } = await runPass(read, pass, { full: image, aim: image });
    codes.forEach((c) => out[strict ? 'strict' : 'weak'].add(c));
  }
  return { strict: [...out.strict], weak: [...out.weak] };
}

const CAMERA_KEY = 'parcel-scanner:camera';

/** Список задних камер (на iPhone Pro их несколько: обычная, широкая, «тройная» для близких предметов). */
export async function listCameras() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === 'videoinput');
}

export async function openCamera(video, deviceId) {
  const saved = deviceId ?? localStorage.getItem(CAMERA_KEY);
  const video_ = {
    // 4K, если камера даёт: мелкий штрихкод получает вдвое больше пикселей (на стенде мелкие 2 из 10 → 10 из 10).
    // Если не даёт — браузер возьмёт ближайшее, обычно 1920×1080.
    width: { ideal: 3840 },
    height: { ideal: 2160 },
    ...(saved ? { deviceId: { exact: saved } } : { facingMode: { ideal: 'environment' } }),
  };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: video_ });
  } catch (err) {
    if (!saved) throw err;
    localStorage.removeItem(CAMERA_KEY); // сохранённая камера пропала: берём обычную заднюю
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
  }
  if (deviceId) localStorage.setItem(CAMERA_KEY, deviceId);
  video.setAttribute('playsinline', '');
  video.muted = true;
  video.srcObject = stream;
  await video.play();
  return stream;
}

export function closeCamera(stream) {
  stream?.getTracks().forEach((t) => t.stop());
}

/** Фонарик, если камера его поддерживает. Возвращает функцию включения или null. */
export function torchControl(stream) {
  const track = stream?.getVideoTracks()[0];
  const caps = track?.getCapabilities?.();
  if (!caps?.torch) return null;
  return (on) => track.applyConstraints({ advanced: [{ torch: on }] });
}

/**
 * Приближение камеры, если оно есть: мелкий штрихкод можно читать издалека, где камера в фокусе.
 * Возвращает { levels, set(level) } или null.
 */
export function zoomControl(stream) {
  const track = stream?.getVideoTracks()[0];
  const caps = track?.getCapabilities?.();
  if (!caps?.zoom || caps.zoom.max <= caps.zoom.min) return null;
  const levels = [1, 2, 3].filter((z) => z >= caps.zoom.min && z <= caps.zoom.max);
  if (levels.length < 2) return null;
  return { levels, set: (z) => track.applyConstraints({ advanced: [{ zoom: z }] }) };
}

/**
 * Полоса кадра вокруг рамки прицела в координатах видео (видео растянуто как object-fit: cover).
 * Берётся видимая ширина и рамка с запасом в половину её высоты сверху и снизу.
 */
function aimRect(video, aim) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const vr = video.getBoundingClientRect();
  const ar = aim?.getBoundingClientRect();
  if (!ar || !vr.width || !vr.height || !ar.height) return null;
  const k = Math.max(vr.width / vw, vr.height / vh);
  const ox = vr.left + (vr.width - vw * k) / 2;
  const oy = vr.top + (vr.height - vh * k) / 2;
  const x0 = Math.max(0, (vr.left - ox) / k);
  const x1 = Math.min(vw, (vr.right - ox) / k);
  const y0 = Math.max(0, (ar.top - ar.height / 2 - oy) / k);
  const y1 = Math.min(vh, (ar.bottom + ar.height / 2 - oy) / k);
  if (x1 - x0 < 50 || y1 - y0 < 50) return null;
  return { x: Math.floor(x0), y: Math.floor(y0), w: Math.floor(x1 - x0), h: Math.floor(y1 - y0) };
}

/**
 * Цикл распознавания: кадр → проход → onCodes(codes, now, { weak, places }). Следующий кадр — когда прошлый разобран.
 * Проходы идут по кругу (scanpasses.js). weak = true: коды «слабого» прохода, засчитывать только точное
 * совпадение с треком и не показывать по ним «нет в списке». aim — элемент рамки прицела (необязательно).
 */
export function createScanLoop(video, onCodes, { aim } = {}) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let running = false;
  let n = 0;

  function grab(sx, sy, sw, sh, dw, dh) {
    if (canvas.width !== dw || canvas.height !== dh) {
      canvas.width = dw;
      canvas.height = dh;
    }
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, dw, dh);
    return ctx.getImageData(0, 0, dw, dh);
  }

  async function tick() {
    if (!running) return;
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (w && h && video.readyState >= 2) {
      const pass = PASSES[n++ % PASSES.length];
      const rect = pass.region === 'aim' ? aimRect(video, aim) : null;
      let frame;
      if (rect) {
        frame = { aim: grab(rect.x, rect.y, rect.w, rect.h, rect.w, rect.h) };
      } else {
        const k = Math.min(1, FULL_MAX / Math.max(w, h));
        frame = { full: grab(0, 0, w, h, Math.round(w * k), Math.round(h * k)) };
      }
      try {
        const { codes, strict, places } = await runPass(read, rect ? pass : { region: 'full' }, frame);
        if (running) onCodes(codes, performance.now(), { weak: !strict, places });
      } catch (err) {
        console.error('Ошибка распознавания', err);
      }
    }
    if (running) requestAnimationFrame(tick);
  }

  return {
    start() {
      if (running) return;
      running = true;
      requestAnimationFrame(tick);
    },
    stop() {
      running = false;
    },
  };
}
