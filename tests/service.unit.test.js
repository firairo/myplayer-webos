'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myplayer-unit-'));
process.env.MYPLAYER_ROOTS = tmpRoot;
process.env.FFMPEG_PATH = path.join(tmpRoot, 'missing-ffmpeg');
process.env.FFPROBE_PATH = path.join(tmpRoot, 'missing-ffprobe');

const svc = require('../tv-service/service.js');

test('isPathAllowed allows ROOTS, /tmp/, http(s) URLs and rejects traversal', () => {
  assert.equal(svc.isPathAllowed(''), false);
  assert.equal(svc.isPathAllowed(null), false);
  assert.equal(svc.isPathAllowed('http://example.com/video.m3u8'), true);
  assert.equal(svc.isPathAllowed('https://cdn.example.com/a.mp4'), true);
  assert.equal(svc.isPathAllowed(tmpRoot), true);
  assert.equal(svc.isPathAllowed(path.join(tmpRoot, 'sda1', 'movie.mkv')), true);
  assert.equal(svc.isPathAllowed('/tmp/vlcwebos-test.mp4'), true);
  assert.equal(svc.isPathAllowed(path.join(tmpRoot, '..', '..', 'etc', 'passwd')), false);
  assert.equal(svc.isPathAllowed('/etc/passwd'), false);
  assert.equal(svc.isPathAllowed('/home/root/secret'), false);
});

test('mimeFor returns expected MIME types', () => {
  assert.equal(svc.mimeFor('.mp4'), 'video/mp4');
  assert.equal(svc.mimeFor('.m4v'), 'video/mp4');
  assert.equal(svc.mimeFor('.webm'), 'video/webm');
  assert.equal(svc.mimeFor('.mov'), 'video/quicktime');
  assert.equal(svc.mimeFor('.m2ts'), 'video/mp2t');
  assert.equal(svc.mimeFor('.ts'), 'video/mp2t');
  assert.equal(svc.mimeFor('.mkv'), 'video/x-matroska');
  assert.equal(svc.mimeFor('.srt'), 'text/plain; charset=utf-8');
  assert.equal(svc.mimeFor('.vtt'), 'text/vtt; charset=utf-8');
  assert.equal(svc.mimeFor('.avi'), 'application/octet-stream');
});

test('safeReaddir filters hidden files and sorts directories before files', () => {
  const dir = path.join(tmpRoot, 'dir-sort');
  fs.mkdirSync(path.join(dir, 'z-folder'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'a-folder'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.hidden.mkv'), 'x');
  fs.writeFileSync(path.join(dir, 'b.mp4'), 'x');
  fs.writeFileSync(path.join(dir, 'a.mp4'), 'x');

  const entries = svc.safeReaddir(dir);
  assert.deepEqual(
    entries.map((e) => [e.name, e.isDir]),
    [
      ['a-folder', true],
      ['z-folder', true],
      ['a.mp4', false],
      ['b.mp4', false],
    ]
  );
  assert.deepEqual(svc.safeReaddir(path.join(dir, 'nonexistent')), []);
});

test('findUsbMountPoints discovers 2-level mount directories', () => {
  const diskDir = path.join(tmpRoot, 'cdrom', 'disc');
  fs.mkdirSync(diskDir, { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'not-a-dir.txt'), '1');

  const mounts = svc.findUsbMountPoints();
  assert.ok(mounts.some((m) => m.name === 'USB: disc' && m.path === diskDir && m.isDir === true));
});

test('isHighBitDepth and isHdr detect 10/12-bit and HDR transfers', () => {
  assert.equal(svc.isHighBitDepth({ pixFmt: 'yuv420p10le' }), true);
  assert.equal(svc.isHighBitDepth({ pixFmt: 'p010le' }), true);
  assert.equal(svc.isHighBitDepth({ pixFmt: 'yuv420p' }), false);
  assert.equal(svc.isHighBitDepth({ pixFmt: null }), false);

  assert.equal(svc.isHdr({ colorTransfer: 'smpte2084' }), true);
  assert.equal(svc.isHdr({ colorTransfer: 'arib-std-b67' }), true);
  assert.equal(svc.isHdr({ colorTransfer: 'bt709' }), false);
  assert.equal(svc.isHdr({ colorTransfer: null }), false);
});

test('isDirectPlayable checks container, video codec, and audio codec', () => {
  assert.equal(svc.isDirectPlayable('/tmp/usb/a.mp4', { hasVideo: true, vcodec: 'h264', hasAudio: true, acodec: 'aac' }), true);
  assert.equal(svc.isDirectPlayable('/tmp/usb/a.mkv', { hasVideo: true, vcodec: 'hevc', hasAudio: true, acodec: 'ac3' }), true);
  assert.equal(svc.isDirectPlayable('/tmp/usb/a.ts', { hasVideo: true, vcodec: 'h264', hasAudio: true, acodec: 'eac3' }), true);
  assert.equal(svc.isDirectPlayable('/tmp/usb/a.m2ts', { hasVideo: true, vcodec: 'av1', hasAudio: true, acodec: 'aac' }), true);
  assert.equal(svc.isDirectPlayable('/tmp/usb/a.mkv', { hasVideo: true, vcodec: 'av1', hasAudio: true, acodec: 'dts' }), false);
  assert.equal(svc.isDirectPlayable('/tmp/usb/a.avi', { hasVideo: true, vcodec: 'h264', hasAudio: true, acodec: 'aac' }), false);
  assert.equal(svc.isDirectPlayable('/tmp/usb/a.mp4', { hasVideo: true, vcodec: 'vp9', hasAudio: true, acodec: 'aac' }), false);
});

test('buildPlan generates correct plans for blind, audio-only, AV1, HEVC/H264 remux, HDR and SDR reencode', () => {
  // 1. Blind (no probe info)
  const blind = svc.buildPlan('/tmp/usb/x.avi', null, 0);
  assert.match(blind.kind, /blind/);
  assert.equal(blind.contentType, 'video/mp2t');
  assert.ok(blind.args.includes('-c:v') && blind.args.includes('copy'));

  // 2. Audio-only
  const audioOnly = svc.buildPlan('/tmp/usb/song.flac', { hasVideo: false, hasAudio: true, aIndex: 0, acodec: 'flac', channels: 2 }, 0);
  assert.equal(audioOnly.kind, 'audio-only');
  assert.ok(audioOnly.args.includes('-vn'));
  assert.ok(audioOnly.args.includes('aac'));

  // 3. AV1 + DTS -> fMP4 copy video + AAC audio
  const av1 = svc.buildPlan('/tmp/usb/movie.mkv', {
    hasVideo: true, vcodec: 'av1', vIndex: 0,
    hasAudio: true, acodec: 'dts', aIndex: 1, channels: 8,
    streams: [{ i: 1, c: 'dts', ch: 8 }]
  }, 15);
  assert.match(av1.kind, /remux AV1/);
  assert.equal(av1.contentType, 'video/mp4');
  assert.ok(av1.args.includes('-ss') && av1.args.includes('15'));
  assert.ok(av1.args.includes('-c:v') && av1.args.includes('copy'));
  assert.ok(!av1.args.includes('libx264'));
  assert.ok(av1.args.includes('-ac') && av1.args[av1.args.indexOf('-ac') + 1] === 6);
  assert.ok(av1.args.includes('frag_keyframe+empty_moov+default_base_moof'));

  // 4. HEVC remux with mp4toannexb and native audio copy
  const hevc = svc.buildPlan('/tmp/usb/4k.mkv', {
    hasVideo: true, vcodec: 'hevc', vIndex: 0,
    hasAudio: true, acodec: 'ac3', aIndex: 1, channels: 6
  }, 0);
  assert.match(hevc.kind, /remux/);
  assert.equal(hevc.contentType, 'video/mp2t');
  assert.ok(hevc.args.includes('hevc_mp4toannexb'));
  assert.ok(hevc.args.includes('-c:a') && hevc.args[hevc.args.indexOf('-c:a') + 1] === 'copy');

  // 5. Explicit audioIndex override from dts -> aac
  const overrideAudio = svc.buildPlan('/tmp/usb/4k.mkv', {
    hasVideo: true, vcodec: 'h264', vIndex: 0,
    hasAudio: true, acodec: 'dts', aIndex: 1, channels: 6,
    streams: [
      { i: 1, c: 'dts', ch: 6 },
      { i: 2, c: 'aac', ch: 2 }
    ]
  }, 0, 2);
  assert.ok(overrideAudio.args.includes('0:2'));
  assert.ok(overrideAudio.args.includes('h264_mp4toannexb'));
  assert.equal(overrideAudio.args[overrideAudio.args.indexOf('-c:a') + 1], 'copy');

  // 6. HDR non-native video -> HDR->SDR tonemap
  const hdr = svc.buildPlan('/tmp/usb/vp9hdr.webm', {
    hasVideo: true, vcodec: 'vp9', vIndex: 0, colorTransfer: 'smpte2084',
    hasAudio: false
  }, 0);
  assert.equal(hdr.kind, 'reencode HDR->SDR');
  assert.ok(hdr.args.includes('libx264'));
  assert.ok(hdr.args.includes('-an'));

  // 7. SDR non-native video -> h264 8bit
  const sdr = svc.buildPlan('/tmp/usb/xvid.avi', {
    hasVideo: true, vcodec: 'mpeg4', vIndex: 0, colorTransfer: 'bt709',
    hasAudio: true, acodec: 'mp3', aIndex: 1
  }, 0);
  assert.equal(sdr.kind, 'reencode -> h264 8bit');
  assert.ok(sdr.args.includes('libx264'));
});
