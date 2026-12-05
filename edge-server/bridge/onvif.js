// onvif.js — автопоиск камер и получение RTSP-адресов по стандарту ONVIF (v7.6).
//
// Зачем: сейчас монтажник вручную ищет IP, гадает путь (/cam/realmonitor или
// /Streaming/Channels/101) и вбивает всё руками. С ONVIF камера САМА сообщает
// свой RTSP-адрес — независимо от бренда.
//
// Два способа поиска (второй — потому что первый не везде работает):
//  1) WS-Discovery: UDP multicast 239.255.255.250:3702 — быстро, находит всё,
//     но мультикаст часто режется в Docker Desktop на Windows/Mac.
//  2) TCP-развёртка подсети: на каждый IP шлём GetSystemDateAndTime (единственный
//     ONVIF-вызов БЕЗ авторизации). Медленнее, но работает всегда и везде.
//
// Без внешних зависимостей: dgram + fetch + crypto из ядра Node.

import dgram from 'dgram';
import { createHash, randomBytes } from 'crypto';
import { networkInterfaces } from 'os';

const ONVIF_PORTS = [80, 8000, 8080, 2020, 8899];
const SERVICE_PATHS = ['/onvif/device_service', '/onvif/services', '/onvif/Device'];

// ─────────────────────────── SOAP ───────────────────────────

/** WS-Security UsernameToken с дайджестом: Base64(SHA1(nonce + created + password)) */
export function wsSecurityHeader(user, pass, nonceB64 = null, created = null) {
  const nonce = nonceB64 ? Buffer.from(nonceB64, 'base64') : randomBytes(16);
  const ts = created || new Date().toISOString();
  const digest = createHash('sha1')
    .update(Buffer.concat([nonce, Buffer.from(ts, 'utf8'), Buffer.from(pass, 'utf8')]))
    .digest('base64');
  return `<s:Header><Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"><UsernameToken><Username>${esc(user)}</Username><Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password><Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</Nonce><Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${ts}</Created></UsernameToken></Security></s:Header>`;
}

// адрес из ответа ONVIF приходит экранированным для XML: &amp; вместо &
export function unescapeXml(s) {
  if (s == null) return s;
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function soapEnvelope(body, auth = null) {
  return `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tds="http://www.onvif.org/ver10/device/wsdl" xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">${auth || ''}<s:Body>${body}</s:Body></s:Envelope>`;
}

/** Достаёт значение тега независимо от namespace-префикса (tt:, trt:, tds:...) */
export function pickTag(xml, tag) {
  const m = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${tag}[^>]*>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${tag}>`).exec(xml || '');
  return m ? m[1].trim() : null;
}

export function pickAllTags(xml, tag) {
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${tag}[^>]*>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${tag}>`, 'g');
  const out = []; let m;
  while ((m = re.exec(xml || ''))) out.push(m[1].trim());
  return out;
}

/** Токены профилей: атрибут token у <Profiles ...> */
export function pickProfileTokens(xml) {
  const re = /<(?:[A-Za-z0-9_.-]+:)?Profiles\b[^>]*\btoken="([^"]+)"/g;
  const out = []; let m;
  while ((m = re.exec(xml || ''))) out.push(m[1]);
  return out;
}

async function soapCall(url, body, auth, timeoutMs = 4000) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' },
    body: soapEnvelope(body, auth),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, text };
}

// ─────────────────────── Поиск камер ───────────────────────

/** Парсинг ответов WS-Discovery: адреса сервисов устройства */
export function parseProbeMatches(xml) {
  const addrs = [];
  for (const raw of pickAllTags(xml, 'XAddrs')) {
    for (const a of raw.split(/\s+/)) if (/^https?:\/\//i.test(a)) addrs.push(a);
  }
  return addrs;
}

const VIRTUAL_IFACE = /vethernet|wsl|hyper-v|virtualbox|vmware|vmnet|docker|tailscale|zerotier|tap-|tun|loopback|bluetooth|npcap/i;

/** Адреса своих сетевых карт в частных сетях; виртуальные (WSL, Hyper-V, VPN) — в конце. */
export function localAddresses(ifaces = networkInterfaces()) {
  const real = [], virt = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const i of list || []) {
      if (i.family !== 'IPv4' || i.internal || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address)) continue;
      (VIRTUAL_IFACE.test(name) ? virt : real).push(i.address);
    }
  }
  return [...real, ...virt];
}

/**
 * WS-Discovery: UDP multicast. Может не работать в Docker Desktop (Windows/Mac).
 * Запрос уходит с каждой сетевой карты отдельно: на компьютере с Wi-Fi, кабелем и виртуальными
 * адаптерами Windows сам выбирает одну карту, и это может быть не та, где стоят камеры.
 */
export function wsDiscover(timeoutMs = 3000, addresses = localAddresses()) {
  const uuid = `urn:uuid:${randomBytes(16).toString('hex')}`;
  const probe = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl"><e:Header><w:MessageID>${uuid}</w:MessageID><w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To><w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action></e:Header><e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body></e:Envelope>`);
  const found = new Set();
  const one = addr => new Promise(resolve => {
    let sock, done = false;
    const end = () => { if (done) return; done = true; try { sock.close(); } catch {} resolve(); };
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); } catch { return resolve(); }
    sock.on('message', msg => parseProbeMatches(msg.toString()).forEach(a => found.add(a)));
    sock.on('error', end);
    const go = () => {
      try { sock.setBroadcast(true); sock.setMulticastTTL(4); if (addr) sock.setMulticastInterface(addr); } catch {}
      const send = () => { try { sock.send(probe, 3702, '239.255.255.250', () => {}); } catch {} };
      send();
      setTimeout(send, 400); // второй заход: UDP теряется
      setTimeout(end, timeoutMs);
    };
    try { addr ? sock.bind(0, addr, go) : sock.bind(go); } catch { end(); }
  });
  return Promise.all([null, ...addresses.slice(0, 6)].map(one)).then(() => [...found]);
}

/** Жив ли ONVIF на этом адресе: GetSystemDateAndTime не требует авторизации */
export async function probeOnvif(ip, port, path, timeoutMs = 1500) {
  const url = `http://${ip}:${port}${path}`;
  try {
    const r = await soapCall(url, '<tds:GetSystemDateAndTime/>', null, timeoutMs);
    if (/GetSystemDateAndTimeResponse|SystemDateAndTime/i.test(r.text)) return url;
  } catch {}
  return null;
}

/** TCP-развёртка подсети — работает там, где мультикаст зарезан */
export async function sweepSubnet(subnetPrefix, { ports = ONVIF_PORTS, paths = SERVICE_PATHS, concurrency = 40, onProgress } = {}) {
  // сначала быстрая проверка открытых портов, SOAP — только туда, где порт отвечает:
  // иначе каждый пустой адрес ждёт таймаут по всем портам и путям, и сеть перебирается минутами
  const open = await scanSubnet(subnetPrefix, { ports, timeoutMs: 700 });
  const jobs = [];
  for (const [ip, list] of open) jobs.push([ip, list]);
  const found = [];
  let idx = 0, done = 0;

  async function worker() {
    while (idx < jobs.length) {
      const [ip, list] = jobs[idx++];
      outer:
      for (const port of list) {
        for (const path of paths) {
          const url = await probeOnvif(ip, port, path);
          if (url) { found.push(url); break outer; }
        }
      }
      if (onProgress) onProgress(++done, jobs.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length || 1) }, worker));
  return found;
}

// ──────────────── Данные камеры и RTSP-адрес ────────────────

// Часы регистратора. Вход по ONVIF подписан временем, и регистратор отклоняет подпись, если его часы
// расходятся с компьютером: верный пароль выглядит как неверный. Поэтому подписываем временем регистратора
const clocks = new Map();

export function parseDeviceUtc(xml) {
  const blk = /<(?:[A-Za-z0-9_.-]+:)?UTCDateTime\b[\s\S]*?<\/(?:[A-Za-z0-9_.-]+:)?UTCDateTime>/.exec(xml || '')?.[0];
  if (!blk) return null;
  const n = t => Number(pickTag(blk, t));
  const ms = Date.UTC(n('Year'), n('Month') - 1, n('Day'), n('Hour'), n('Minute'), n('Second'));
  return Number.isFinite(ms) ? ms : null;
}

async function signedHeader(serviceUrl, user, pass) {
  let c = clocks.get(serviceUrl);
  if (!c || Date.now() - c.at > 10 * 60000) {
    let offset = 0;
    try {
      const t0 = Date.now();
      const r = await soapCall(serviceUrl, '<tds:GetSystemDateAndTime/>', null, 3000);
      const dev = parseDeviceUtc(r.text);
      if (dev) offset = dev - Math.round((t0 + Date.now()) / 2);
    } catch {}
    c = { offset, at: Date.now() };
    clocks.set(serviceUrl, c);
  }
  return wsSecurityHeader(user, pass, null, new Date(Date.now() + c.offset).toISOString().replace(/\.\d+Z$/, 'Z'));
}

/** Информация об устройстве (нужны логин/пароль) */
export async function getDeviceInfo(serviceUrl, user, pass) {
  const r = await soapCall(serviceUrl, '<tds:GetDeviceInformation/>', await signedHeader(serviceUrl, user, pass));
  if (/NotAuthorized|Sender not Authorized|authentication/i.test(r.text)) throw new Error('неверный логин или пароль');
  return {
    manufacturer: pickTag(r.text, 'Manufacturer'),
    model: pickTag(r.text, 'Model'),
    firmware: pickTag(r.text, 'FirmwareVersion'),
    serial: pickTag(r.text, 'SerialNumber'),
  };
}

/** Адрес медиа-сервиса (может отличаться от device_service) */
export async function getMediaServiceUrl(serviceUrl, user, pass) {
  try {
    const r = await soapCall(serviceUrl, '<tds:GetCapabilities><tds:Category>Media</tds:Category></tds:GetCapabilities>', await signedHeader(serviceUrl, user, pass));
    const media = /<(?:[A-Za-z0-9_.-]+:)?Media\b[\s\S]*?<\/(?:[A-Za-z0-9_.-]+:)?Media>/.exec(r.text);
    const xaddr = media && pickTag(media[0], 'XAddr');
    if (xaddr) return xaddr;
  } catch {}
  return serviceUrl.replace(/\/onvif\/.*$/, '/onvif/media_service');
}

/**
 * Главное: RTSP-адреса всех профилей камеры (основной поток и субпоток).
 * @returns {Promise<Array<{token, name, resolution, rtsp, snapshot}>>}
 */
export async function getStreamProfiles(serviceUrl, user, pass) {
  const mediaUrl = await getMediaServiceUrl(serviceUrl, user, pass);
  const pr = await soapCall(mediaUrl, '<trt:GetProfiles/>', await signedHeader(serviceUrl, user, pass));
  if (/NotAuthorized|Sender not Authorized/i.test(pr.text)) throw new Error('неверный логин или пароль');

  const tokens = pickProfileTokens(pr.text);
  const blocks = (pr.text.match(/<(?:[A-Za-z0-9_.-]+:)?Profiles\b[\s\S]*?<\/(?:[A-Za-z0-9_.-]+:)?Profiles>/g) || []);
  const out = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const blk = blocks[i] || '';
    const w = pickTag(blk, 'Width'), h = pickTag(blk, 'Height');

    let rtsp = null, snapshot = null;
    try {
      const sr = await soapCall(mediaUrl,
        `<trt:GetStreamUri><trt:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></trt:StreamSetup><trt:ProfileToken>${esc(token)}</trt:ProfileToken></trt:GetStreamUri>`,
        await signedHeader(serviceUrl, user, pass));
      rtsp = unescapeXml(pickTag(sr.text, 'Uri'));
    } catch {}
    try {
      const nr = await soapCall(mediaUrl,
        `<trt:GetSnapshotUri><trt:ProfileToken>${esc(token)}</trt:ProfileToken></trt:GetSnapshotUri>`,
        await signedHeader(serviceUrl, user, pass));
      snapshot = unescapeXml(pickTag(nr.text, 'Uri'));
    } catch {}

    out.push({
      token,
      name: pickTag(blk, 'Name') || token,
      resolution: w && h ? `${w}x${h}` : null,
      encoding: pickTag(/<(?:[A-Za-z0-9_.-]+:)?VideoEncoderConfiguration\b[\s\S]*?<\/(?:[A-Za-z0-9_.-]+:)?VideoEncoderConfiguration>/.exec(blk)?.[0] || blk, 'Encoding'),
      rtsp,
      snapshot,
    });
  }
  return out;
}

/** Подставляет логин/пароль в URL: rtsp://host/path → rtsp://user:pass@host/path */
export function withCredentials(url, user, pass) {
  if (!url) return url;
  try {
    const u = new URL(url);
    u.username = encodeURIComponent(user);
    u.password = encodeURIComponent(pass);
    return u.toString();
  } catch { return url; }
}

/** Разбирает RTSP-адрес на поля для админки (host, port, path) */
export function splitRtsp(url) {
  try {
    const u = new URL(url);
    return {
      ip: u.hostname,
      port: u.port ? parseInt(u.port) : 554,
      path: (u.pathname || '') + (u.search || ''),
    };
  } catch { return null; }
}

/**
 * Полный цикл: найти камеры и вытащить их RTSP-адреса.
 * @param {object} opts { subnet, user, pass, useMulticast, onLog }
 */

/**
 * Приводит что угодно к префиксу /24: '192.168.10.8', '192.168.10.0/24'
 * и '192.168.10' дают одинаковый '192.168.10'.
 * Раньше полный адрес приклеивался как есть и развёртка шла по
 * '192.168.10.8.1-254' — несуществующим адресам, поэтому не находила ничего.
 */
import { planTargets } from './discovery-plan.js';
import { findWithoutOnvif, scanSubnet } from './netscan.js';

export function normalizeSubnet(input) {
  if (!input) return null;
  const parts = String(input).trim().split('/')[0].split('.').filter(Boolean);
  if (parts.length < 3) return null;
  const octets = parts.slice(0, 3).map(Number);
  if (octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets.join('.');
}

/** Подсети собственных интерфейсов — там, где бридж реально стоит. Настоящие сетевые карты идут первыми. */
export function localSubnets(ifaces = networkInterfaces()) {
  const out = [];
  for (const address of localAddresses(ifaces)) {
    const sub = normalizeSubnet(address);
    // 172.17/172.18 — внутренние сети докера, камер там не бывает
    if (sub && !sub.startsWith('172.17.') && !sub.startsWith('172.18.') && !out.includes(sub)) out.push(sub);
  }
  return out;
}

export async function discoverCameras({ subnet, user = 'admin', pass = '', creds = null, useMulticast = true, serverMode = false, siteSubnets = [], onLog = () => {} } = {}) {
  const logins = (creds && creds.length ? creds : [{ user, pass }]).slice(0, 4);
  let services = [];

  // на VPS мультикаст бесполезен: туннель его не пропускает, а сеть сервера — чужая
  if (useMulticast && !serverMode) {
    onLog('WS-Discovery (multicast)…');
    services = await wsDiscover();
    onLog(`multicast нашёл: ${services.length}`);
  }
  if (!services.length) {
    const plan = planTargets({ asked: subnet, site: siteSubnets, serverMode, local: localSubnets() });
    if (!plan.targets.length) {
      // на VPS клиенту нужна понятная причина; на месте — прежнее поведение: подсказка и пустой список
      if (serverMode) throw new Error('сеть объекта не задана — её указывает администратор при подключении коробки');
      onLog('не нашёл ни одной частной сети — укажи подсеть вручную');
    }
    onLog(`ищу: ${plan.targets.map(n => n + '.x').join(', ')} (${plan.source})`);
    // все сети, а не до первой с находками: регистраторов может быть два в разных сетях
    for (const net of plan.targets) {
      const found = await sweepSubnet(net, {
        onProgress: (d, t) => { if (d % 50 === 0) onLog(`${net}.x: проверено ${d}/${t}`); },
      });
      onLog(`${net}.x → найдено ${found.length}`);
      services.push(...found);
    }
  }

  const byHost = new Map();
  for (const s of services) {
    try { byHost.set(new URL(s).hostname, s); } catch {}
  }

  const cameras = await inspectDevices(byHost, logins, onLog);

  // камеры с выключенным ONVIF и регистраторы, которые отвечают только по RTSP
  try {
    const plan = planTargets({ asked: subnet, site: siteSubnets, serverMode, local: localSubnets() });
    const done = new Set(cameras.filter(c => c.cred !== null).map(c => c.host));
    const extra = await findWithoutOnvif({ targets: plan.targets, logins, skipHosts: done, onLog });
    for (const cam of extra) {
      const i = cameras.findIndex(c => c.host === cam.host);
      if (i === -1) cameras.push(cam);
      else if (cam.cred !== null) cameras[i] = cam;
    }
  } catch (e) {
    onLog(`поиск без ONVIF не удался: ${e.message}`);
  }
  return cameras;
}

/**
 * Найденные устройства → данные и потоки. Пароли пробуются по очереди:
 * у двух регистраторов в одном магазине они часто разные.
 * @param byHost Map<host, serviceUrl>
 */
export async function inspectDevices(byHost, logins, onLog = () => {}) {
  const cameras = [];
  for (const [host, serviceUrl] of byHost) {
    const cam = { host, serviceUrl, info: null, profiles: [], error: null, cred: null };
    for (let i = 0; i < logins.length && cam.cred === null; i++) {
      try {
        cam.info = await getDeviceInfo(serviceUrl, logins[i].user, logins[i].pass);
        cam.profiles = await getStreamProfiles(serviceUrl, logins[i].user, logins[i].pass);
        for (const p of cam.profiles) p.parsed = splitRtsp(p.rtsp);
        cam.cred = i;
        cam.error = null;
      } catch (e) {
        cam.error = e.message;
      }
    }
    cameras.push(cam);
    onLog(`${host}: ${cam.error ? '⚠ ' + cam.error : (cam.info?.manufacturer || '?') + ' ' + (cam.info?.model || '') + ' — потоков ' + cam.profiles.length}`);
  }
  return cameras;
}
