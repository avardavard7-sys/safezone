import { lightPath, cleanPath, transcodeCommand, LivePlan, pickEncoder } from './livecodec.js';
import { authorize, localLiveSession, MediaSync } from './media.js';
let ok = 0, bad = 0;
const t = (name, cond) => { if (cond) { ok++; console.log('  ok  ', name); } else { bad++; console.log('  FAIL', name); } };

t('Dahua: второй поток, &amp; убран', lightPath('/cam/realmonitor?channel=1&amp;subtype=0&amp;unicast=true&amp;proto=Onvif') === '/cam/realmonitor?channel=1&subtype=1&unicast=true&proto=Onvif');
t('Hikvision: 101 → 102, 1201 → 1202', lightPath('/Streaming/Channels/101') === '/Streaming/Channels/102' && lightPath('/Streaming/Channels/1201') === '/Streaming/Channels/1202');
t('Xiongmai: stream=0 → stream=1', lightPath('/user=a_password=b_channel=0_stream=0&amp;onvif=0.sdp?real_stream') === '/user=a_password=b_channel=0_stream=1&onvif=0.sdp?real_stream');
t('незнакомый путь — второго потока нет', lightPath('/live/main') === null && cleanPath('a&amp;b') === 'a&b');

const cmd = transcodeCommand({ ffmpeg: 'C:\\Users\\A\\AppData\\Local\\Programs\\SafeZone Bridge\\resources\\ffmpeg\\ffmpeg.exe', encoder: { args: ['-c:v', 'h264_nvenc'] }, src: 'rtsp://admin:p%40ss@1.2.3.4:554/x', secret: 'ab12' });
t('команда: путь к ffmpeg в кавычках с прямыми косыми', cmd.startsWith('"C:/Users/A/AppData/Local/Programs/SafeZone Bridge/resources/ffmpeg/ffmpeg.exe" '));
t('команда: публикует в свой путь с секретом бриджа', cmd.endsWith('"rtsp://bridge:ab12@127.0.0.1:$RTSP_PORT/$MTX_PATH"') && cmd.includes('-i "rtsp://admin:p%40ss@1.2.3.4:554/x"'));

const codecs = { '/main': 'H265', '/main2': 'H265', '/cam/realmonitor?channel=1&subtype=0': 'H265', '/cam/realmonitor?channel=1&subtype=1': 'H264', '/Streaming/Channels/101': 'H264' };
let calls = 0;
const describe = async (ip, port, path) => { calls++; return { status: 200, codec: codecs[path] }; };
const cams = [
  { id: 'a', ip_address: '1', rtsp_path: '/cam/realmonitor?channel=1&amp;subtype=0' },
  { id: 'b', ip_address: '2', rtsp_path: '/main' },
  { id: 'c', ip_address: '3', rtsp_path: '/Streaming/Channels/101' },
];
const lp = new LivePlan({ describe });
let plan = await lp.plan(cams, { canTranscode: true, budget: 10 });
t('H.265 со вторым потоком H.264 — второй поток без перекодировки', plan.get('a')?.kind === 'sub' && plan.get('a')?.path === '/cam/realmonitor?channel=1&subtype=1');
t('H.265 без второго потока — перекодировка', plan.get('b')?.kind === 'transcode' && plan.get('b')?.path === '/main');
t('H.264 — смотрится как раньше', !plan.has('c'));
const before = calls; plan = await lp.plan(cams, { canTranscode: true, budget: 10 });
t('кодеки запоминаются, камеры повторно не опрашиваются', calls === before && plan.size === 2);
plan = await new LivePlan({ describe }).plan(cams, { canTranscode: false, budget: 10 });
t('без перекодировщика камера H.265 без второго потока остаётся как была', !plan.has('b') && plan.get('a')?.kind === 'sub');
calls = 0; await new LivePlan({ describe }).plan(cams, { canTranscode: true, budget: 2 });
t('за проход опрашивается не больше заданного числа камер', calls === 2);
t('подбор кодировщика: первый рабочий', (await pickEncoder('ff', { tryOne: async (_, e) => e.name === 'h264_mf' }))?.name === 'h264_mf');

const S = 'sec';
const pub = (over) => authorize({ ip: '127.0.0.1', action: 'publish', protocol: 'rtsp', user: 'bridge', password: S, path: 'cam_' + 'a'.repeat(32) + '_live', ...over }, { key: null, bridgeSecret: S });
t('публикация: перекодировщик бриджа в путь LIVE — можно', pub({}).allow === true);
t('публикация: в основной путь камеры — нельзя', pub({ path: 'cam_' + 'a'.repeat(32) }).allow === false);
t('публикация: не с этой машины — нельзя', pub({ ip: '10.0.0.5' }).allow === false);
t('публикация: чужой пароль — нельзя', pub({ password: 'x' }).allow === false);

const ms = new MediaSync({ apiBase: 'http://x' });
const d = ms.desired([{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ip_address: '1' }], c => 'rtsp://' + c.ip_address + (c.rtsp_path || ''), new Map([['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', { kind: 'transcode', path: '/sub' }]]), src => 'CMD ' + src);
const live = d.get('cam_aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa_live');
t('видеосервер: путь LIVE запускает перекодировку только по запросу', live?.source === 'publisher' && live?.runOnDemand === 'CMD rtsp://1/sub' && live?.sourceOnDemand === false);

const media = { enabled: true, whep: 'http://127.0.0.1:8889', key: { privateKey: true } };
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
let s1 = null; try { s1 = localLiveSession({ media: { ...media, key: null }, cameras: [{ id }], cameraId: id }); } catch {}
t('без ключа LIVE выключен', s1?.status === 503);
console.log(`\n  Пройдено: ${ok}, провалено: ${bad}`);
process.exit(bad ? 1 : 0);
