'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const externalUrl = process.env.MYPLAYER_EXTERNAL_URL || '';
const tmpRoot = process.env.MYPLAYER_TEST_TMP || fs.mkdtempSync(path.join(os.tmpdir(), 'myplayer-http-'));
const usbMount = path.join(tmpRoot, 'sda', 'sda1');
fs.mkdirSync(usbMount, { recursive: true });
const mp4File = path.join(usbMount, 'sample.mp4');
fs.writeFileSync(mp4File, '0123456789ABCDEF');
const mkvFile = path.join(usbMount, 'av1.mkv');
fs.writeFileSync(mkvFile, 'MKV-DUMMY');

// Create mock ffprobe & ffmpeg executables
const mockFfprobe = path.join(tmpRoot, 'ffprobe');
fs.writeFileSync(mockFfprobe, `#!/usr/bin/env node
const target = process.argv[process.argv.length - 1];
if (target.endsWith('av1.mkv')) {
  console.log(JSON.stringify({
    format: { duration: '12.5', format_name: 'matroska,webm', size: '1000', bit_rate: '2000' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'av1', width: 3840, height: 1636, pix_fmt: 'yuv420p10le', r_frame_rate: '24/1', disposition: { default: 1 } },
      { index: 1, codec_type: 'audio', codec_name: 'dts', channels: 6, channel_layout: '5.1(side)', tags: { language: 'rus' }, disposition: { default: 1 } },
      { index: 2, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'rus' } }
    ]
  }));
} else {
  console.log(JSON.stringify({
    format: { duration: '10.0', format_name: 'mp4', size: '16', bit_rate: '100' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, pix_fmt: 'yuv420p', r_frame_rate: '24/1', disposition: { default: 1 } },
      { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, channel_layout: 'stereo', tags: { language: 'eng' }, disposition: { default: 1 } }
    ]
  }));
}
`, { mode: 0o755 });

const mockFfmpeg = path.join(tmpRoot, 'ffmpeg');
fs.writeFileSync(mockFfmpeg, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('-version')) {
  console.log('ffmpeg version 7.0.2-mock');
  process.exit(0);
}
if (args.includes('webvtt')) {
  const out = args[args.length - 1];
  fs.writeFileSync(out, 'WEBVTT\\n\\n00:00:01.000 --> 00:00:03.000\\nHello\\n');
  process.exit(0);
}
process.stderr.write('frame=10 time=00:00:02.50 bitrate=1000kbits/s\\n');
process.stdout.write(Buffer.from('STREAMDATA'));
process.exit(0);
`, { mode: 0o755 });

process.env.MYPLAYER_ROOTS = tmpRoot;
process.env.FFPROBE_PATH = mockFfprobe;
process.env.FFMPEG_PATH = mockFfmpeg;

const svc = externalUrl ? null : require('../tv-service/service.js');

let server;
let baseUrl;

test.before(async () => {
  if (externalUrl) {
    baseUrl = externalUrl;
    return;
  }
  server = http.createServer(svc.handleRequest);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('OPTIONS returns 204 with CORS headers', async () => {
  const res = await fetch(`${baseUrl}/listDir`, { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('/listDir lists USB root and blocks path traversal', async () => {
  const r1 = await fetch(`${baseUrl}/listDir`);
  const d1 = await r1.json();
  assert.equal(r1.status, 200);
  assert.ok(d1.entries.some((e) => e.name === 'sample.mp4'));

  const r2 = await fetch(`${baseUrl}/listDir?path=${encodeURIComponent('/etc')}`);
  assert.equal(r2.status, 403);
});

test('/probe detects direct MP4 and AV1 fMP4 remux MKV', async () => {
  const rMp4 = await fetch(`${baseUrl}/probe?path=${encodeURIComponent(mp4File)}`);
  const dMp4 = await rMp4.json();
  assert.equal(dMp4.direct, true);
  assert.match(dMp4.plan.kind, /direct/);

  const rMkv = await fetch(`${baseUrl}/probe?path=${encodeURIComponent(mkvFile)}`);
  const dMkv = await rMkv.json();
  assert.equal(dMkv.direct, false);
  assert.equal(dMkv.vcodec, 'av1');
  assert.match(dMkv.plan.kind, /remux AV1/);

  const r400 = await fetch(`${baseUrl}/probe`);
  assert.equal(r400.status, 400);
});

test('/tracks returns audio and subtitle streams', async () => {
  const res = await fetch(`${baseUrl}/tracks?path=${encodeURIComponent(mkvFile)}`);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.audio.length, 1);
  assert.equal(data.audio[0].codec, 'dts');
  assert.equal(data.subs.length, 1);
  assert.equal(data.subs[0].codec, 'subrip');
});

test('/subtitle extracts WebVTT', async () => {
  const res = await fetch(`${baseUrl}/subtitle?path=${encodeURIComponent(mkvFile)}&index=2`);
  const txt = await res.text();
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/vtt/);
  assert.match(txt, /^WEBVTT/);
});

test('/stream serves direct files with Range 200, 206, 416', async () => {
  const rFull = await fetch(`${baseUrl}/stream?path=${encodeURIComponent(mp4File)}`);
  assert.equal(rFull.status, 200);
  assert.equal(await rFull.text(), '0123456789ABCDEF');

  const rPart = await fetch(`${baseUrl}/stream?path=${encodeURIComponent(mp4File)}`, {
    headers: { Range: 'bytes=2-5' }
  });
  assert.equal(rPart.status, 206);
  assert.equal(rPart.headers.get('content-range'), 'bytes 2-5/16');
  assert.equal(await rPart.text(), '2345');

  const rBad = await fetch(`${baseUrl}/stream?path=${encodeURIComponent(mp4File)}`, {
    headers: { Range: 'bytes=100-200' }
  });
  assert.equal(rBad.status, 416);
});

test('/stream transcodes/remuxes AV1 MKV with video/mp4 Content-Type', async () => {
  const res = await fetch(`${baseUrl}/stream?path=${encodeURIComponent(mkvFile)}&start=0`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.equal(await res.text(), 'STREAMDATA');
});

test('/hls/playlist.m3u8 and /hls/segment.ts work', async () => {
  const rPl = await fetch(`${baseUrl}/hls/playlist.m3u8?path=${encodeURIComponent(mkvFile)}&aid=1`);
  const m3u8 = await rPl.text();
  assert.equal(rPl.status, 200);
  assert.match(m3u8, /^#EXTM3U/);
  assert.match(m3u8, /\/hls\/segment\.ts\?path=/);
  assert.match(m3u8, /&aid=1/);

  const rSeg = await fetch(`${baseUrl}/hls/segment.ts?path=${encodeURIComponent(mkvFile)}&start=0&dur=6`);
  assert.equal(rSeg.status, 200);
  assert.equal(rSeg.headers.get('content-type'), 'video/mp2t');
  assert.equal(await rSeg.text(), 'STREAMDATA');
});

test('/position, /debug, /kill, /eject and 404 endpoints respond properly', async () => {
  const rPos = await fetch(`${baseUrl}/position`);
  const dPos = await rPos.json();
  assert.equal(rPos.status, 200);
  assert.equal(typeof dPos.freeMB, 'number');

  const rDbg = await fetch(`${baseUrl}/debug`);
  const dDbg = await rDbg.json();
  assert.equal(rDbg.status, 200);
  assert.equal(dDbg.service.ffmpeg, true);
  assert.equal(dDbg.service.ffprobe, true);

  const rKill = await fetch(`${baseUrl}/kill`);
  assert.equal((await rKill.json()).ok, true);

  const rEject = await fetch(`${baseUrl}/eject`);
  assert.equal((await rEject.json()).ok, true);

  const r404 = await fetch(`${baseUrl}/unknown-route`);
  assert.equal(r404.status, 404);
});
