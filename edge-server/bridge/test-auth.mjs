import net from 'net'; import http from 'http'; import { createHash } from 'crypto';
const md5 = s => createHash('md5').update(s).digest('hex');
const USER = 'admin', PASS = 'Qwe@123#x', REALM = 'IP Camera(K1234)', NONCE = 'abc123';
// регистратор, который присылает два заголовка (сначала Digest, потом Basic) и принимает только Digest
function rtspServer({ basicAllowed = false, qop = false } = {}) {
  return new Promise(res => {
    const s = net.createServer(sock => {
      let buf = '';
      sock.on('data', d => {
        buf += d.toString();
        while (buf.includes('\r\n\r\n')) {
          const i = buf.indexOf('\r\n\r\n'), req = buf.slice(0, i); buf = buf.slice(i + 4);
          const cseq = /CSeq: (\d+)/.exec(req)[1], url = req.split(' ')[1];
          const auth = /Authorization: (.*)/.exec(req)?.[1] || '';
          let ok = false;
          if (auth.startsWith('Digest')) {
            const p = Object.fromEntries([...auth.matchAll(/(\w+)="?([^",]*)"?/g)].map(m => [m[1], m[2]]));
            const ha1 = md5(`${USER}:${REALM}:${PASS}`), ha2 = md5(`DESCRIBE:${p.uri}`);
            const want = qop ? md5(`${ha1}:${NONCE}:${p.nc}:${p.cnonce}:auth:${ha2}`) : md5(`${ha1}:${NONCE}:${ha2}`);
            ok = p.username === USER && p.response === want;
          } else if (auth.startsWith('Basic') && basicAllowed) ok = Buffer.from(auth.slice(6), 'base64').toString() === `${USER}:${PASS}`;
          if (ok) { const sdp = 'v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n'; sock.write(`RTSP/1.0 200 OK\r\nCSeq: ${cseq}\r\nServer: Hikvision\r\nContent-Length: ${sdp.length}\r\n\r\n${sdp}`); }
          else sock.write(`RTSP/1.0 401 Unauthorized\r\nCSeq: ${cseq}\r\nWWW-Authenticate: Digest realm="${REALM}", nonce="${NONCE}"${qop ? ', qop="auth"' : ''}, stale="FALSE"\r\nWWW-Authenticate: Basic realm="${REALM}"\r\n\r\n`);
        }
      });
    }).listen(0, '127.0.0.1', () => res({ port: s.address().port, close: () => s.close() }));
  });
}
// ONVIF с часами регистратора на 10 минут позади: пускает, только если время в подписи близко к его часам
function onvifServer({ skewMs = -10 * 60000 } = {}) {
  return new Promise(res => {
    const s = http.createServer((req, rsp) => {
      let body = ''; req.on('data', d => body += d); req.on('end', () => {
        const dev = new Date(Date.now() + skewMs);
        if (/GetSystemDateAndTime/.test(body)) {
          return rsp.end(`<s:Envelope><s:Body><tds:GetSystemDateAndTimeResponse><tds:SystemDateAndTime><tt:UTCDateTime><tt:Time><tt:Hour>${dev.getUTCHours()}</tt:Hour><tt:Minute>${dev.getUTCMinutes()}</tt:Minute><tt:Second>${dev.getUTCSeconds()}</tt:Second></tt:Time><tt:Date><tt:Year>${dev.getUTCFullYear()}</tt:Year><tt:Month>${dev.getUTCMonth() + 1}</tt:Month><tt:Day>${dev.getUTCDate()}</tt:Day></tt:Date></tt:UTCDateTime></tds:SystemDateAndTime></tds:GetSystemDateAndTimeResponse></s:Body></s:Envelope>`);
        }
        const u = /<Username>([^<]*)</.exec(body)?.[1], pw = /<Password[^>]*>([^<]*)</.exec(body)?.[1], nonce = /<Nonce[^>]*>([^<]*)</.exec(body)?.[1], created = /<Created[^>]*>([^<]*)</.exec(body)?.[1];
        const want = createHash('sha1').update(Buffer.concat([Buffer.from(nonce || '', 'base64'), Buffer.from(created || ''), Buffer.from(PASS)])).digest('base64');
        const fresh = created && Math.abs(new Date(created) - dev) < 60000;
        if (u !== USER || pw !== want || !fresh) { rsp.statusCode = 400; return rsp.end('<s:Envelope><s:Body><s:Fault><s:Code><s:Subcode><s:Value>ter:NotAuthorized</s:Value></s:Subcode></s:Code></s:Fault></s:Body></s:Envelope>'); }
        if (/GetDeviceInformation/.test(body)) return rsp.end('<s:Envelope><s:Body><tds:GetDeviceInformationResponse><tds:Manufacturer>HIKVISION</tds:Manufacturer><tds:Model>DS-7732NI</tds:Model></tds:GetDeviceInformationResponse></s:Body></s:Envelope>');
        rsp.end('<s:Envelope><s:Body/></s:Envelope>');
      });
    }).listen(0, '127.0.0.1', () => res({ port: s.address().port, close: () => s.close() }));
  });
}

let ok = 0, bad = 0;
const t = (name, cond) => { if (cond) { ok++; console.log('  ok  ', name); } else { bad++; console.log('  FAIL', name); } };
const { rtspDescribe } = await import('./netscan.js');
const { getDeviceInfo } = await import('./onvif.js');
let r = await rtspServer(); t('RTSP: Digest и Basic двумя строками, Basic выключен — верный пароль проходит', (await rtspDescribe('127.0.0.1', r.port, '/Streaming/Channels/101', USER, PASS)).status === 200);
t('RTSP: неверный пароль по-прежнему отклоняется', (await rtspDescribe('127.0.0.1', r.port, '/Streaming/Channels/101', USER, 'bad')).status === 401); r.close();
r = await rtspServer({ qop: true }); t('RTSP: Digest с qop — верный пароль проходит', (await rtspDescribe('127.0.0.1', r.port, '/Streaming/Channels/101', USER, PASS)).status === 200); r.close();
let o = await onvifServer(); let info = null; try { info = await getDeviceInfo(`http://127.0.0.1:${o.port}/onvif/device_service`, USER, PASS); } catch {} t('ONVIF: часы регистратора на 10 минут позади — верный пароль проходит', info?.manufacturer === 'HIKVISION'); o.close();
o = await onvifServer({ skewMs: 0 }); let err = ''; try { await getDeviceInfo(`http://127.0.0.1:${o.port}/onvif/device_service`, USER, 'bad'); } catch (e) { err = e.message; } t('ONVIF: неверный пароль по-прежнему отклоняется', err === 'неверный логин или пароль'); o.close();
console.log(`\n  Пройдено: ${ok}, провалено: ${bad}`);
process.exit(bad ? 1 : 0);
