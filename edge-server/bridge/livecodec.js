// livecodec.js — живое видео для камер H.265.
//
// Браузер (и окно программы) показывает по WebRTC только H.264. Поэтому для камеры H.265
// живое видео идёт отдельным путём видеосервера:
//   • второй поток камеры, если он H.264 — без всякой перекодировки;
//   • иначе перекодировка в H.264, которую видеосервер запускает, только пока кто-то смотрит.
// Анализ по-прежнему читает основной путь камеры, его это не касается.
//
// Перекодировщик выбирается из того, что есть в поставляемом ffmpeg (сборка LGPL):
// видеокарта NVIDIA, кодировщик Windows, OpenH264. libx264 — последним, его в сборке LGPL нет.

import { spawn } from 'child_process';
import { rtspDescribe } from './netscan.js';

export const LIVE_SUFFIX = '_live';

export const ENCODERS = [
  { name: 'h264_nvenc', args: ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'll', '-bf', '0', '-g', '30', '-b:v', '1500k'] },
  { name: 'h264_mf', args: ['-c:v', 'h264_mf', '-g', '30', '-b:v', '1500k'] },
  { name: 'libopenh264', args: ['-c:v', 'libopenh264', '-g', '30', '-b:v', '1500k'] },
  { name: 'libx264', args: ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '30'] },
];

/** Пробует закодировать секунду тестовой картинки: кодировщик есть и драйвер работает. */
export function tryEncoder(ffmpeg, enc, timeoutMs = 20000) {
  return new Promise(resolve => {
    let p;
    try {
      p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=10', '-t', '1',
        '-pix_fmt', 'yuv420p', ...enc.args, '-f', 'null', '-'], { stdio: 'ignore', windowsHide: true });
    } catch { return resolve(false); }
    const t = setTimeout(() => { try { p.kill(); } catch {} resolve(false); }, timeoutMs);
    p.on('error', () => { clearTimeout(t); resolve(false); });
    p.on('exit', code => { clearTimeout(t); resolve(code === 0); });
  });
}

export async function pickEncoder(ffmpeg, { tryOne = tryEncoder, list = ENCODERS } = {}) {
  for (const enc of list) if (await tryOne(ffmpeg, enc)) return enc;
  return null;
}

/** Адрес из ответа ONVIF бывает записан с &amp; вместо &. */
export function cleanPath(path) {
  return String(path || '').replace(/&amp;/g, '&');
}

/** Второй (лёгкий) поток камеры по её основному пути; null — если путь незнакомый. */
export function lightPath(path) {
  const p = cleanPath(path);
  if (/[?&]subtype=0(?=&|$)/.test(p)) return p.replace(/([?&]subtype=)0(?=&|$)/, '$11');
  if (/\/Streaming\/Channels\/\d*01(?=[/?]|$)/i.test(p)) return p.replace(/(\/Streaming\/Channels\/\d*)01(?=[/?]|$)/i, '$102');
  if (/stream=0(?=[_&.]|$)/.test(p)) return p.replace(/stream=0(?=[_&.]|$)/, 'stream=1');
  return null;
}

/**
 * Команда для видеосервера: читает поток камеры и публикует его в H.264 в свой путь.
 * Путь к ffmpeg — с прямыми косыми и в кавычках: в нём бывают пробелы («SafeZone Bridge»).
 */
export function transcodeCommand({ ffmpeg, encoder, src, secret }) {
  const bin = String(ffmpeg).replace(/\\/g, '/');
  const out = `rtsp://bridge:${encodeURIComponent(secret)}@127.0.0.1:$RTSP_PORT/$MTX_PATH`;
  return [
    `"${bin}"`, '-hide_banner', '-loglevel', 'error',
    '-rtsp_transport', 'tcp', '-i', `"${src}"`,
    '-an', '-vf', 'scale=960:-2', '-pix_fmt', 'yuv420p', ...encoder.args,
    '-f', 'rtsp', '-rtsp_transport', 'tcp', `"${out}"`,
  ].join(' ');
}

/**
 * Какой путь живого видео у каждой камеры. Кодек узнаётся по описанию потока (RTSP DESCRIBE)
 * и запоминается, чтобы не дёргать камеры каждый проход; новых проверок за проход — не больше budget.
 * @returns Map<cameraId, {kind:'sub', path} | {kind:'transcode', path}> — камеры без записи смотрятся как раньше
 */
export class LivePlan {
  constructor({ describe = rtspDescribe, okMs = 30 * 60000, failMs = 5 * 60000, now = () => Date.now() } = {}) {
    Object.assign(this, { describe, okMs, failMs, now });
    this.codecs = new Map();
  }

  async codec(cam, path, budget) {
    const key = `${cam.ip_address}:${cam.port || 554}${path}|${cam.username || ''}`;
    const c = this.codecs.get(key);
    if (c && this.now() - c.at < (c.codec ? this.okMs : this.failMs)) return c.codec;
    if (budget.left <= 0) return c ? c.codec : undefined;
    budget.left--;
    let codec = null;
    try {
      const r = await this.describe(cam.ip_address, cam.port || 554, path, cam.username || '', cam.password || '');
      codec = r && r.status === 200 ? r.codec || 'unknown' : null;
    } catch {}
    this.codecs.set(key, { codec, at: this.now() });
    return codec;
  }

  async plan(cams, { budget = 6, canTranscode = false } = {}) {
    const left = { left: budget };
    const out = new Map();
    for (const cam of cams) {
      if (!cam?.id || !cam.ip_address) continue;
      const main = cleanPath(cam.rtsp_path);
      if (await this.codec(cam, main, left) !== 'H265') continue;
      const light = lightPath(main);
      if (light && await this.codec(cam, light, left) === 'H264') { out.set(cam.id, { kind: 'sub', path: light }); continue; }
      if (canTranscode) out.set(cam.id, { kind: 'transcode', path: light || main });
    }
    return out;
  }
}
