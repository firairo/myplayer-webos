'use strict';

/**
 * Standalone-сервис MyPlayer. Запускается как обычный Node-процесс на TV
 * (через SSH или автозапуском из /var/lib/webosbrew/init.d), НЕ как
 * официальный webOS Luna-сервис.
 *
 * HTTP-эндпоинты (127.0.0.1:PORT):
 *   GET /listDir?path=...            — список файлов/папок
 *   GET /probe?path=...              — всё о файле (потоки, кодеки, план: direct/remux/reencode, команда ffmpeg)
 *   GET /stream?path=...&start=N     — раздача файла (Range) или транскод/ремукс через ffmpeg
 *   GET /teststream?kind=...         — тестовые видео, которые генерирует сам ffmpeg
 *   GET /tracks?path=...             — список аудио/субтитров дорожек
 *   GET /subtitle?path=...&index=N   — извлечение субтитров в WebVTT
 *   GET /kill                        — убить текущий ffmpeg
 *   GET /position                    — текущая позиция ffmpeg (для polling)
 *   GET /debug                       — состояние сервиса и последнего запуска ffmpeg
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const os = require('os');
const { spawn, execFileSync, execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const PORT = parseInt(process.env.PORT || '7788', 10);
const STARTED_AT = Date.now();

const FFMPEG_PATH = process.env.FFMPEG_PATH || '/home/root/bin/ffmpeg';
const FFPROBE_PATH = process.env.FFPROBE_PATH || '/home/root/bin/ffprobe';

// Максимальная ширина видео при перекодировании (99999 = без ограничения).
const TRANSCODE_MAX_WIDTH = 99999;

// true = принудительно перекодировать 10-бит HEVC/HDR в 8-бит H.264.
const FORCE_REENCODE_HIGH_BIT_DEPTH = false;

const ROOTS = process.env.MYPLAYER_ROOTS ? process.env.MYPLAYER_ROOTS.split(':').filter(Boolean) : ['/tmp/usb'];
const OPTICAL_MOUNT_DIR = process.env.OPTICAL_MOUNT_DIR || '/tmp/usb/cdrom/disc';
const OPTICAL_DEV = process.env.OPTICAL_DEV || '/dev/sr0';

const DIRECT_EXT = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.m2ts', '.ts', '.vob']);
const NATIVE_VIDEO_CODECS = new Set(['h264', 'hevc', 'av1']);
const NATIVE_AUDIO_CODECS = new Set(['aac', 'mp3', 'ac3', 'eac3']);

const TEST_FILE = '/tmp/vlcwebos-test-h264.mp4';

// ---------- состояние для экрана отладки ----------
const debugState = {
  ffmpeg: null,   // последний запуск ffmpeg
  direct: null    // последняя раздача файла напрямую
};

// ---------- защита от path traversal ----------
function isPathAllowed(filePath) {
  if (!filePath) return false;
  // HTTP(S) URL-ы пропускаем (ffprobe/ffmpeg умеют работать с ними)
  if (/^https?:\/\//i.test(filePath)) return true;
  const resolved = path.resolve(filePath);
  for (const root of ROOTS) {
    const resolvedRoot = path.resolve(root);
    if (resolved.startsWith(resolvedRoot + '/') || resolved === resolvedRoot) return true;
  }
  // Разрешаем /tmp/ для временных файлов (тесты, субтитры)
  if (resolved.startsWith('/tmp/')) return true;
  return false;
}

// ---------- утилиты ----------
function findUsbMountPoints() {
  const found = [];
  for (const usbRoot of ROOTS) {
    let disks;
    try { disks = fs.readdirSync(usbRoot, { withFileTypes: true }); } catch (e) { continue; }
    for (const disk of disks) {
      if (!disk.isDirectory()) continue;
      const diskPath = path.join(usbRoot, disk.name);
      let parts;
      try { parts = fs.readdirSync(diskPath, { withFileTypes: true }); } catch (e) { continue; }
      for (const part of parts) {
        if (!part.isDirectory()) continue;
        found.push({ name: 'USB: ' + part.name, isDir: true, path: path.join(diskPath, part.name) });
      }
    }
  }
  return found;
}

function mimeFor(ext) {
  switch (ext) {
    case '.mp4': case '.m4v': return 'video/mp4';
    case '.webm': return 'video/webm';
    case '.mov': return 'video/quicktime'; case '.m2ts': case '.ts': return 'video/mp2t';
    case '.mkv': return 'video/x-matroska';
    case '.srt': return 'text/plain; charset=utf-8';
    case '.vtt': return 'text/vtt; charset=utf-8';
    default: return 'application/octet-stream';
  }
}

function safeReaddir(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => !d.name.startsWith('.'))
      .map((d) => ({ name: d.name, isDir: d.isDirectory(), path: path.join(dirPath, d.name) }))
      .sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name));
  } catch (e) {
    return [];
  }
}

function ffmpegAvailable() { try { return fs.existsSync(FFMPEG_PATH); } catch (e) { return false; } }
function ffprobeAvailable() { try { return fs.existsSync(FFPROBE_PATH); } catch (e) { return false; } }

function niceAvailable() {
  try { execFileSync('sh', ['-c', 'command -v nice']); return true; } catch (e) { return false; }
}
const NICE_AVAILABLE = niceAvailable();

let FFMPEG_VERSION = 'n/a';
try {
  FFMPEG_VERSION = execFileSync(FFMPEG_PATH, ['-version']).toString().split('\n')[0];
} catch (e) { /* ffmpeg может быть ещё не установлен */ }

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// На Linux os.freemem() возвращает только MemFree (без учёта дисковых кэшей и буферов).
// Читаем реальный MemAvailable из /proc/meminfo.
function getAvailableMemMB() {
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const m = /MemAvailable:\s+(\d+)\s+kB/.exec(meminfo);
    if (m) return Math.round(parseInt(m[1], 10) / 1024);
  } catch (_) {}
  return Math.round(os.freemem() / 1048576);
}

// Очистка системной памяти при старте / по запросу:
// 1. Закрываем тяжелые фоновые приложения (YouTube, браузер и т.д.) через официальный Luna API
// 2. Сбрасываем кэш файловой системы Linux (/proc/sys/vm/drop_caches)
// 3. Вызываем сборщик мусора V8
function cleanupSystemMemory() {
  const appsToClose = [
    'youtube.leanback.v4',
    'com.webos.app.browser',
    'com.netflix.ninja',
    'amazon',
    'ivi'
  ];

  for (const appId of appsToClose) {
    try {
      execFile('luna-send', [
        '-n', '1',
        'luna://com.webos.applicationManager/closeByAppId',
        JSON.stringify({ id: appId })
      ], () => {});
    } catch (_) {}
  }

  // Глушим системный медиа-индексатор cbox, который сканирует тысячи файлов на флешках и перегружает USB I/O
  try {
    execFileSync('killall', ['-STOP', 'cbox']);
  } catch (_) {}

  // Сброс дискового кэша страниц
  try {
    fs.writeFileSync('/proc/sys/vm/drop_caches', '3');
  } catch (_) {}

  // Принудительный GC
  if (global.gc) {
    try { global.gc(); } catch (_) {}
  }

  console.log('[cleanup] Память очищена, cbox приостановлен, фоновые приложения закрыты');
}

// ---------- ffprobe (async — не блокирует event loop) ----------
async function probeFile(filePath) {
  const { stdout: raw } = await execFileAsync(FFPROBE_PATH, [
    '-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath
  ], { maxBuffer: 2 * 1024 * 1024 });

  const data = JSON.parse(raw);
  const allStreams = data.streams || [];
  const isCover = (s) => !!(s.disposition && s.disposition.attached_pic);

  const vStream = allStreams.find((s) => s.codec_type === 'video' && !isCover(s));
  const audioStreams = allStreams.filter((s) => s.codec_type === 'audio');
  const aStream = audioStreams.find((s) => s.disposition && s.disposition.default) || audioStreams[0];
  const duration = parseFloat((data.format && data.format.duration) || (vStream && vStream.duration) || (aStream && aStream.duration) || 0);

  const streamsSummary = allStreams.map((s) => ({
    i: s.index, t: s.codec_type, c: s.codec_name, profile: s.profile,
    pixFmt: s.pix_fmt, w: s.width, h: s.height, fps: s.r_frame_rate,
    ch: s.channels, layout: s.channel_layout,
    lang: s.tags && s.tags.language,
    def: !!(s.disposition && s.disposition.default),
    cover: isCover(s),
    br: s.bit_rate,
    transfer: s.color_transfer, primaries: s.color_primaries, space: s.color_space,
    side: (s.side_data_list || []).map((x) => x.side_data_type)
  }));

  const fmt = data.format || {};
  return {
    duration: isFinite(duration) ? duration : 0,
    hasVideo: !!vStream,
    hasAudio: !!aStream,
    vIndex: vStream ? vStream.index : undefined,
    aIndex: aStream ? aStream.index : undefined,
    vcodec: vStream ? vStream.codec_name : null,
    acodec: aStream ? aStream.codec_name : null,
    channels: aStream ? aStream.channels : 2,
    pixFmt: vStream ? vStream.pix_fmt : null,
    colorTransfer: vStream ? vStream.color_transfer : null,
    width: vStream ? vStream.width : null,
    container: { format: fmt.format_name, size: fmt.size, bitrate: fmt.bit_rate },
    streams: streamsSummary
  };
}

function isHighBitDepth(info) {
  return !!(info.pixFmt && /10le|12le|p10|p12/.test(info.pixFmt));
}
function isHdr(info) {
  return !!(info.colorTransfer && /smpte2084|arib-std-b67/.test(info.colorTransfer));
}

function isDirectPlayable(filePath, info) {
  const ext = path.extname(filePath).toLowerCase();
  if (!DIRECT_EXT.has(ext)) return false;
  if (info.hasVideo && !NATIVE_VIDEO_CODECS.has(info.vcodec)) return false;
  if (info.hasVideo && FORCE_REENCODE_HIGH_BIT_DEPTH && isHighBitDepth(info)) return false;
  if (info.hasAudio && !NATIVE_AUDIO_CODECS.has(info.acodec)) return false;
  return true;
}

// ---------- план ffmpeg ----------
function buildPlan(filePath, info, startSec, audioIndex, subIndex) {
  const needsReencode = !info || !info.hasVideo
    ? false
    : (!NATIVE_VIDEO_CODECS.has(info.vcodec) || (FORCE_REENCODE_HIGH_BIT_DEPTH && isHighBitDepth(info)));

  let kind;
  let vArgs;
  let inputArgs = [];
  let isRemux = false;
  let formatArgs = [
    '-avoid_negative_ts', 'make_zero',
    '-mpegts_flags', 'resend_headers+initial_discontinuity',
    '-f', 'mpegts'
  ];
  let contentType = 'video/mp2t';

  if (!info) {
    kind = 'blind (ffprobe не сработал)';
    vArgs = ['-c:v', 'copy'];
    isRemux = true;
  } else if (!info.hasVideo) {
    kind = 'audio-only';
    vArgs = ['-vn'];
    isRemux = true;
  } else if (info.vcodec === 'av1') {
    kind = 'remux AV1 (видео копируется, fMP4)';
    vArgs = ['-c:v', 'copy'];
    isRemux = true;
    formatArgs = [
      '-avoid_negative_ts', 'make_zero',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4'
    ];
    contentType = 'video/mp4';
  } else if (!needsReencode) {
    kind = 'remux (видео копируется)';
    // Для HEVC и H.264 в MPEG-TS обязателен фильтр mp4toannexb — он вставляет VPS/SPS/PPS
    // перед каждым ключевым кадром. Без этого при перемотке/старте декодер webOS не видит заголовков и зависает!
    const bsf = (info && info.vcodec === 'hevc')
      ? ['-bsf:v', 'hevc_mp4toannexb']
      : ((info && info.vcodec === 'h264') ? ['-bsf:v', 'h264_mp4toannexb'] : []);
    vArgs = ['-c:v', 'copy', ...bsf];
    isRemux = true;
  } else if (isHdr(info)) {
    kind = 'reencode HDR->SDR';
    vArgs = [
      '-threads', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28',
      '-vf', "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,scale='min(" + TRANSCODE_MAX_WIDTH + ",iw)':-2"
    ];
  } else {
    kind = 'reencode -> h264 8bit';
    vArgs = [
      '-threads', '2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-vf', "format=yuv420p,scale='min(" + TRANSCODE_MAX_WIDTH + ",iw)':-2"
    ];
  }

  // Если явно передан audioIndex, проверяем кодек именно этой дорожки, а не дефолтной info.acodec
  let selectedAcodec = info ? info.acodec : null;
  let selectedChannels = (info && info.channels) || 2;
  if (audioIndex !== null && audioIndex !== undefined && info && info.streams) {
    const s = info.streams.find((x) => x.i === audioIndex);
    if (s) {
      selectedAcodec = s.c;
      selectedChannels = s.ch || 2;
    }
  }

  const aArgs = (!info || info.hasAudio !== false)
    ? (selectedAcodec && NATIVE_AUDIO_CODECS.has(selectedAcodec)
        ? ['-c:a', 'copy']
        : ['-c:a', 'aac', '-b:a', '256k', '-ac', Math.min(6, selectedChannels)])
    : ['-an'];

  // Ограничиваем скорость отдачи ffmpeg:
  // Remux: readrate 1.05 с начальным берстом 3.0с — видео стартует мгновенно (3 сек за долю секунды),
  // а затем идёт строго в темпе воспроизведения (+5%). Это исключает переполнение RAM Chromium на 4K Remux (75+ Mbps).
  // Reencode: readrate 1.4 с начальным берстом 2.0с — достаточный запас для плавного транскодинга.
  const readrateArgs = isRemux
    ? ['-readrate', '1.05', '-readrate_initial_burst', '3.0']
    : ['-readrate', '1.4', '-readrate_initial_burst', '2.0'];

  const args = [
    '-nostdin', '-hide_banner',
    ...(startSec > 0 ? ['-ss', String(startSec)] : []),
    ...inputArgs,
    ...readrateArgs,
    '-i', filePath,
    // Видео: всегда берём дефолтный видео-поток
    ...(info && info.hasVideo && info.vIndex !== undefined ? ['-map', '0:' + info.vIndex] : []),
    // Аудио: явно выбранная дорожка или дефолтная из probe
    ...(audioIndex !== null && audioIndex !== undefined
      ? ['-map', '0:' + audioIndex]
      : (info && info.hasAudio && info.aIndex !== undefined ? ['-map', '0:' + info.aIndex] : [])),
    '-sn',
    ...vArgs,
    ...aArgs,
    ...formatArgs,
    'pipe:1'
  ];
  return { kind, args, contentType };
}

// ---------- управление процессом ffmpeg ----------
function spawnFfmpeg(args) {
  // Ограничиваем буферы stdio чтобы Node не копил данные в RAM.
  // highWaterMark=65536 (64KB) вместо дефолтных ~1MB для stdout.
  // Запускаем напрямую FFMPEG_PATH (без nice), чтобы ff.pid указывал на сам ffmpeg,
  // а не на оболочку nice — иначе SIGKILL убивал nice, оставляя ffmpeg зомби!
  const opts = { stdio: ['ignore', 'pipe', 'pipe'] };
  const proc = spawn(FFMPEG_PATH, args, opts);
  if (proc.stdout) proc.stdout.highWaterMark = 64 * 1024;
  return proc;
}

// Убиваем текущий ffmpeg перед запуском нового — предотвращает зомби-процессы
function killActiveFFmpeg() {
  const f = debugState.ffmpeg;
  if (f && f.running && f.pid) {
    try { process.kill(f.pid, 'SIGKILL'); } catch (e) { /* уже мёртв */ }
    f.running = false;
    console.log('[ffmpeg] принудительно убит pid=' + f.pid);
  }
  // Гарантированно подчищаем любые сиротские процессы ffmpeg
  try { execFileSync('killall', ['-9', 'ffmpeg']); } catch (_) {}
}

function runFfmpeg(req, res, args, meta) {
  // Убиваем предыдущий ffmpeg перед запуском нового
  killActiveFFmpeg();

  const ff = spawnFfmpeg(args);
  const st = {
    kind: meta.kind, path: meta.path || null,
    cmd: 'ffmpeg ' + args.join(' '),
    pid: ff.pid, nice: NICE_AVAILABLE,
    startedAt: Date.now(), bytesSent: 0,
    running: true, exitCode: null, signal: null,
    closedByClient: false, error: null, stderrTail: '', currentSec: 0
  };
  debugState.ffmpeg = st;
  console.log('[ffmpeg] pid=' + ff.pid + ' kind=' + meta.kind);

  // Backpressure: флаг draining предотвращает накопление drain-слушателей.
  // Суть проблемы: res.once('drain') добавляется при каждом вызове pump()
  // пока res.write() возвращает false. Если 'readable' файрится несколько
  // раз до drain — получаем N слушателей и утечку памяти.
  // Решение: входим в pump() только если мы НЕ ждём drain прямо сейчас.
  let headersSent = false;
  let ffEnded = false;
  let draining = false;

  function sendHeaders() {
    if (headersSent) return;
    headersSent = true;
    const cType = (meta && meta.contentType) || 'video/mp2t';
    res.writeHead(200, { 'Content-Type': cType, 'Cache-Control': 'no-store' });
  }

  function pump() {
    if (draining) return; // уже ждём drain — не добавляем ещё один слушатель
    if (!ff.stdout.readable) return;
    let chunk;
    while ((chunk = ff.stdout.read()) !== null) {
      if (!headersSent) sendHeaders();
      st.bytesSent += chunk.length;
      if (!res.write(chunk)) {
        draining = true;
        ff.stdout.pause();
        res.once('drain', () => {
          draining = false;
          ff.stdout.resume();
          pump(); // продолжаем после того как буфер освободился
        });
        return;
      }
    }
    if (ffEnded) {
      try { res.end(); } catch (_) {}
    }
  }

  ff.stdout.on('readable', pump);
  ff.stdout.on('end', () => {
    ffEnded = true;
    if (st.bytesSent > 0 || headersSent) {
      try { res.end(); } catch (_) {}
    }
  });

  ff.stderr.on('data', (c) => {
    const txt = c.toString();
    st.stderrTail = (st.stderrTail + txt).slice(-1500);
    const m = /time=([\d:]+\.?\d*)/.exec(txt);
    if (m) {
      const parts = m[1].split(':');
      st.currentSec = parts.reduce((acc, v) => acc * 60 + parseFloat(v), 0);
    }
  });

  ff.on('error', (e) => {
    st.running = false; st.error = e.message;
    console.error('[ffmpeg] ошибка запуска:', e);
    if (!headersSent) sendHeaders();
    try { res.end(); } catch (_) {}
  });

  ff.on('close', (code, signal) => {
    st.running = false; st.exitCode = code; st.signal = signal;
    console.log('[ffmpeg] завершился code=' + code + ' signal=' + signal + ' bytes=' + st.bytesSent + ' closedByClient=' + st.closedByClient);
    if (code !== 0 && code !== null) console.log('[ffmpeg] stderr:\n' + st.stderrTail);
    // Очищаем хвост stderr после завершения — он уже залогирован, держать в памяти незачем
    setTimeout(() => { if (st.stderrTail) st.stderrTail = ''; }, 5000);
  });

  req.on('close', () => {
    if (st.running && !res.writableFinished) {
      st.closedByClient = true;
      ff.kill('SIGKILL');
    }
  });
}

// ---------- раздача файла с Range ----------
function serveFileRange(req, res, filePath, contentType) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (e) { res.writeHead(404); res.end('not found'); return; }
  const range = req.headers.range;
  debugState.direct = { path: filePath, contentType, size: stat.size, lastRange: range || null, at: Date.now() };

  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (end >= stat.size) end = stat.size - 1;
    if (start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size }); res.end(); return; }
    res.writeHead(206, {
      'Content-Range': 'bytes ' + start + '-' + end + '/' + stat.size,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'Content-Length': stat.size, 'Accept-Ranges': 'bytes', 'Content-Type': contentType });
    fs.createReadStream(filePath).pipe(res);
  }
}

// ---------- тестовые видео ----------
const TEST_SRC = [
  '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'
];
const FRAG_FLAGS = ['-f', 'mpegts'];

let testFileWaiters = null;
function ensureTestFile(cb) {
  try { if (fs.existsSync(TEST_FILE) && fs.statSync(TEST_FILE).size > 10000) { cb(null); return; } } catch (e) { /* ignore */ }
  if (testFileWaiters) { testFileWaiters.push(cb); return; }
  testFileWaiters = [cb];
  const g = spawnFfmpeg([
    '-nostdin', '-hide_banner', '-y', ...TEST_SRC, '-t', '20',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '48',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', TEST_FILE
  ]);
  let err = '';
  g.stderr.on('data', (c) => { err = (err + c.toString()).slice(-2000); });
  g.on('error', (e) => { const w = testFileWaiters; testFileWaiters = null; w.forEach((f) => f(e.message)); });
  g.on('close', (code) => {
    const w = testFileWaiters; testFileWaiters = null;
    w.forEach((f) => f(code === 0 ? null : ('ffmpeg code ' + code + '\n' + err)));
  });
}

// ---------- сервер ----------
async function handleRequest(req, res) {
  // CORS — без этого fetch() из webOS-приложения может быть заблокирован
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  try {
    const parsed = url.parse(req.url, true);
    const filePath = parsed.query.path;

    if (parsed.pathname === '/eject') {
      require('child_process').exec('/bin/umount -l ' + OPTICAL_MOUNT_DIR + ' 2>/dev/null; /usr/bin/eject ' + OPTICAL_DEV);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (parsed.pathname === '/listDir') {
      if (!filePath) {
        const mounts = findUsbMountPoints();
        sendJson(res, 200, { entries: mounts.length === 1 ? safeReaddir(mounts[0].path) : mounts });
        return;
      }
      if (!isPathAllowed(filePath)) { sendJson(res, 403, { error: 'Path not allowed' }); return; }
      sendJson(res, 200, { entries: safeReaddir(filePath) });
      return;
    }

    if (parsed.pathname === '/kill') {
      killActiveFFmpeg();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (parsed.pathname === '/cleanup') {
      cleanupSystemMemory();
      sendJson(res, 200, { ok: true, freeMB: getAvailableMemMB() });
      return;
    }

    if (parsed.pathname === '/position') {
      const f = debugState.ffmpeg;
      sendJson(res, 200, {
        running: !!(f && f.running),
        currentSec: (f && f.currentSec) || 0,
        bytesSent: (f && f.bytesSent) || 0,
        freeMB: getAvailableMemMB()
      });
      return;
    }

    if (parsed.pathname === '/debug') {
      sendJson(res, 200, {
        service: {
          node: process.version, arch: os.arch(), uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
          loadavg: os.loadavg().map((x) => x.toFixed(2)), freeMemMB: getAvailableMemMB(),
          totalMemMB: Math.round(os.totalmem() / 1048576), cpus: os.cpus().length,
          ffmpeg: ffmpegAvailable(), ffprobe: ffprobeAvailable(), ffmpegVersion: FFMPEG_VERSION, nice: NICE_AVAILABLE,
          forceReencode10bit: FORCE_REENCODE_HIGH_BIT_DEPTH, maxWidth: TRANSCODE_MAX_WIDTH
        },
        ffmpeg: debugState.ffmpeg
          ? Object.assign({}, debugState.ffmpeg, { elapsedSec: Math.round((Date.now() - debugState.ffmpeg.startedAt) / 1000) })
          : null,
        direct: debugState.direct
      });
      return;
    }

    if (parsed.pathname === '/probe') {
      console.log('[probe] path=' + filePath);
      if (!filePath) { sendJson(res, 400, { error: 'Missing path' }); return; }
      if (!isPathAllowed(filePath)) { sendJson(res, 403, { error: 'Path not allowed' }); return; }
      const extIsDirect = DIRECT_EXT.has(path.extname(filePath).toLowerCase());

      if (!ffprobeAvailable()) {
        sendJson(res, 200, {
          duration: 0, hasVideo: true, hasAudio: true, direct: extIsDirect,
          warning: extIsDirect ? null : 'ffprobe не найден на TV — для этого формата нужен ffmpeg'
        });
        return;
      }
      try {
        const info = await probeFile(filePath);
        info.direct = fs.existsSync(filePath) ? isDirectPlayable(filePath, info) : false;
        if (info.direct) {
          info.plan = { kind: 'direct (файл отдаётся как есть, Range)', cmd: null };
        } else if (ffmpegAvailable()) {
          const plan = buildPlan(filePath, info, 0);
          info.plan = { kind: plan.kind, cmd: 'ffmpeg ' + plan.args.join(' ') };
        } else {
          info.warning = 'Нужен транскод, но ffmpeg не найден на TV';
        }
        sendJson(res, 200, info);
      } catch (e) {
        sendJson(res, 200, {
          error: e.message, duration: 0, hasVideo: true, hasAudio: true, direct: extIsDirect,
          warning: extIsDirect ? null : 'ffprobe упал — не удалось определить кодеки'
        });
      }
      return;
    }

    if (parsed.pathname === '/subtitle') {
      if (!filePath) { sendJson(res, 400, { error: 'Missing path' }); return; }
      if (!isPathAllowed(filePath)) { sendJson(res, 403, { error: 'Path not allowed' }); return; }
      const sidx = parsed.query.index;
      if (!sidx) { sendJson(res, 400, { error: 'Missing index' }); return; }
      if (!ffmpegAvailable()) { res.writeHead(500); res.end('ffmpeg not found'); return; }

      const tmpVtt = '/tmp/vlcwebos_sub_' + Date.now() + '.vtt';
      const args = ['-nostdin', '-hide_banner', '-y', '-i', filePath, '-map', '0:' + sidx, '-c:s', 'webvtt', tmpVtt];
      console.log('[subtitle] конвертирую дорожку ' + sidx + ' -> ' + tmpVtt);
      const ff = spawn(FFMPEG_PATH, args);
      let ffErr = '';
      ff.stderr.on('data', (c) => { ffErr = (ffErr + c.toString()).slice(-2000); });

      const cleanup = () => { try { fs.unlinkSync(tmpVtt); } catch (_) {} };

      ff.on('close', (code) => {
        if (code !== 0) {
          cleanup();
          console.error('[subtitle] ffmpeg code=' + code + ' stderr:\n' + ffErr);
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Ошибка конвертации: ' + ffErr.slice(-300));
          return;
        }
        try {
          const vtt = fs.readFileSync(tmpVtt, 'utf-8');
          cleanup();
          console.log('[subtitle] готово, ' + vtt.length + ' байт');
          res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(vtt);
        } catch (e) {
          cleanup();
          console.error('[subtitle] ошибка чтения файла:', e);
          res.writeHead(500); res.end(e.message);
        }
      });
      ff.on('error', (e) => { cleanup(); console.error('[subtitle] spawn error:', e); res.writeHead(500); res.end(e.message); });
      req.on('close', () => { try { ff.kill('SIGKILL'); } catch (_) {} cleanup(); });
      return;
    }

    if (parsed.pathname === '/tracks') {
      if (!filePath) { sendJson(res, 400, { error: 'Missing path' }); return; }
      if (!isPathAllowed(filePath)) { sendJson(res, 403, { error: 'Path not allowed' }); return; }
      console.log('[tracks] path=' + filePath);
      if (!ffprobeAvailable()) { sendJson(res, 200, { audio: [], subs: [] }); return; }
      try {
        const info = await probeFile(filePath);
        const audio = (info.streams || [])
          .filter((s) => s.t === 'audio')
          .map((s) => ({ index: s.i, codec: s.c, channels: s.ch, layout: s.layout, lang: s.lang, label: [s.lang, s.c, s.layout].filter(Boolean).join(' ') }));
        const subs = (info.streams || [])
          .filter((s) => s.t === 'subtitle')
          .map((s) => ({ index: s.i, codec: s.c, lang: s.lang, label: [s.lang, s.c].filter(Boolean).join(' ') }));
        console.log('[tracks] audio=' + audio.length + ' subs=' + subs.length);
        sendJson(res, 200, { audio, subs });
      } catch (e) {
        console.error('[tracks] error:', e.message);
        sendJson(res, 200, { audio: [], subs: [], error: e.message });
      }
      return;
    }

    if (parsed.pathname === '/hls/playlist.m3u8') {
      if (!filePath) { res.writeHead(400); res.end('Missing path'); return; }
      if (!isPathAllowed(filePath)) { res.writeHead(403); res.end('Path not allowed'); return; }
      try {
        const info = await probeFile(filePath);
        const duration = info.duration || 0;
        const segmentDur = 6.0;
        const totalSegments = Math.ceil(duration / segmentDur) || 1;
        const aid = parsed.query.aid !== undefined ? '&aid=' + parsed.query.aid : '';

        let m3u8 = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:' + Math.ceil(segmentDur) + '\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n';
        for (let i = 0; i < totalSegments; i++) {
          const segStart = (i * segmentDur).toFixed(2);
          const thisDur = (i === totalSegments - 1 && duration > 0) ? (duration - (i * segmentDur)).toFixed(2) : segmentDur.toFixed(2);
          m3u8 += '#EXTINF:' + thisDur + ',\n';
          m3u8 += 'http://127.0.0.1:' + PORT + '/hls/segment.ts?path=' + encodeURIComponent(filePath) + '&start=' + segStart + '&dur=' + segmentDur + aid + '\n';
        }
        m3u8 += '#EXT-X-ENDLIST\n';

        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        res.end(m3u8);
      } catch (err) {
        console.error('[hls/playlist] error:', err);
        res.writeHead(500); res.end(err.message);
      }
      return;
    }

    if (parsed.pathname === '/hls/segment.ts') {
      if (!filePath) { res.writeHead(400); res.end('Missing path'); return; }
      if (!isPathAllowed(filePath)) { res.writeHead(403); res.end('Path not allowed'); return; }

      const startSec = parseFloat(parsed.query.start || '0') || 0;
      const durSec = parseFloat(parsed.query.dur || '6') || 6;
      const audioIndex = parsed.query.aid !== undefined ? parseInt(parsed.query.aid, 10) : null;

      let info = null;
      try { info = await probeFile(filePath); } catch (_) {}

      // Для сегментов HLS нарезаем быстро: -ss ДО -i для мгновенного seek
      const aArgs = (!info || info.hasAudio !== false)
        ? (info && NATIVE_AUDIO_CODECS.has(info.acodec)
            ? ['-c:a', 'copy']
            : ['-c:a', 'aac', '-b:a', '256k'])
        : ['-an'];

      const segmentArgs = [
        '-nostdin', '-hide_banner',
        '-ss', String(startSec),
        '-i', filePath,
        '-t', String(durSec),
        ...(info && info.hasVideo && info.vIndex !== undefined ? ['-map', '0:' + info.vIndex] : []),
        ...(audioIndex !== null ? ['-map', '0:' + audioIndex] : (info && info.hasAudio && info.aIndex !== undefined ? ['-map', '0:' + info.aIndex] : [])),
        '-sn',
        '-c:v', 'copy',
        ...aArgs,
        '-avoid_negative_ts', 'make_zero',
        '-f', 'mpegts',
        'pipe:1'
      ];

      res.writeHead(200, {
        'Content-Type': 'video/mp2t',
        'Cache-Control': 'public, max-age=3600'
      });

      const segFf = spawnFfmpeg(segmentArgs);
      segFf.stdout.pipe(res);
      segFf.on('error', (e) => { console.error('[hls/segment] spawn error:', e); try { res.end(); } catch(_) {} });
      req.on('close', () => { try { segFf.kill('SIGKILL'); } catch(_) {} });
      return;
    }

    if (parsed.pathname === '/stream') {
      console.log('[stream] path=' + filePath + ' start=' + (parsed.query.start || '0') + ' range=' + (req.headers.range || '-'));
      if (!filePath) { res.writeHead(400); res.end('Missing path'); return; }
      if (!isPathAllowed(filePath)) { res.writeHead(403); res.end('Path not allowed'); return; }

      const startSec = parseFloat(parsed.query.start || '0') || 0;
      const audioIndex = parsed.query.aid !== undefined ? parseInt(parsed.query.aid, 10) : null;
      const subIndex = parsed.query.sid !== undefined ? parseInt(parsed.query.sid, 10) : null;
      const localFile = fs.existsSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const extIsDirect = DIRECT_EXT.has(ext);
      const hasStart = !!(parsed.query.start || parsed.query.aid !== undefined || parsed.query.sid !== undefined);

      let direct = false;
      let info = null;
      if (localFile && !hasStart) {
        if (!ffprobeAvailable()) {
          direct = extIsDirect;
        } else {
          try { info = await probeFile(filePath); direct = isDirectPlayable(filePath, info); }
          catch (e) { direct = extIsDirect; }
        }
      }

      if (direct) { serveFileRange(req, res, filePath, mimeFor(ext)); return; }

      if (!ffmpegAvailable()) {
        res.writeHead(415, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Этот формат требует ffmpeg на TV, а он не найден: ' + FFMPEG_PATH);
        return;
      }
      if (!info) { try { info = await probeFile(filePath); } catch (e) { info = null; } }

      const plan = buildPlan(filePath, info, startSec, audioIndex, subIndex);
      if (!plan.args) {
        res.writeHead(415, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: plan.kind, vcodec: info ? info.vcodec : null }));
        return;
      }
      runFfmpeg(req, res, plan.args, { kind: plan.kind, path: filePath, contentType: plan.contentType });
      return;
    }

    if (parsed.pathname === '/teststream') {
      const kind = parsed.query.kind;
      console.log('[teststream] kind=' + kind + ' range=' + (req.headers.range || '-'));
      if (!ffmpegAvailable()) {
        res.writeHead(415, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('ffmpeg не найден: ' + FFMPEG_PATH);
        return;
      }
      if (kind === 'h264-frag') {
        runFfmpeg(req, res, [
          '-nostdin', '-hide_banner', ...TEST_SRC, '-t', '60',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '48',
          '-c:a', 'aac', '-b:a', '128k', ...FRAG_FLAGS, 'pipe:1'
        ], { kind: 'TEST h264-ts (тест-картинка 720p, MPEG-TS поток)' });
        return;
      }
      if (kind === 'hevc10-frag') {
        const testFile = '/tmp/usb/sda/sda2/VIDEO/Astérix & Obélix- Mission Cléopâtre (2002) UHD BDRip.4K.HDR.2160p.mkv';
        const fallback = '/tmp/usb/sda/sda2/VIDEO';
        let src = testFile;
        try {
          if (!fs.existsSync(testFile)) {
            const files = fs.readdirSync(fallback).filter((f) => f.endsWith('.mkv'));
            src = path.join(fallback, files[0]);
          }
        } catch (e) { /* используем основной */ }
        runFfmpeg(req, res, [
          '-nostdin', '-hide_banner',
          '-t', '30',
          '-i', src,
          '-map', '0:0', '-map', '0:1', '-sn',
          '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k',
          '-avoid_negative_ts', 'make_zero',
          ...FRAG_FLAGS, 'pipe:1'
        ], { kind: 'TEST hevc-copy-ts (первые 30с реального HEVC MKV в TS)' });
        return;
      }
      if (kind === 'h264-file') {
        ensureTestFile((err) => {
          if (err) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(String(err)); return; }
          serveFileRange(req, res, TEST_FILE, 'video/mp4');
        });
        return;
      }
      res.writeHead(400); res.end('unknown kind');
      return;
    }

    res.writeHead(404);
    res.end('Not found');

  } catch (e) {
    console.error('[server] необработанная ошибка:', e);
    if (!res.headersSent) { res.writeHead(500); res.end(e.message || 'Internal error'); }
  }
}

function startServer() {
  const server = http.createServer(handleRequest).listen(PORT, '127.0.0.1', () => {
    console.log('MyPlayer standalone service listening on 127.0.0.1:' + PORT);
    cleanupSystemMemory();
  });

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error('Порт ' + PORT + ' уже занят — старая копия сервиса ещё работает. Выполните: pkill -f "node service.js"');
    } else {
      console.error('Ошибка сервера:', e);
    }
    process.exit(1);
  });

  // Graceful shutdown: убиваем ffmpeg при остановке сервиса
  process.on('SIGTERM', () => { killActiveFFmpeg(); process.exit(0); });
  process.on('SIGINT', () => { killActiveFFmpeg(); process.exit(0); });

  // ---------- мониторинг памяти ----------
  // Каждые 30 секунд проверяем состояние памяти.
  // Если свободной RAM меньше порога — убиваем ffmpeg заблаговременно,
  // чтобы система (webOS OOM killer) не убила всё приложение целиком.
  const LOW_MEM_MB = 30;       // порог: < 30 МБ доступно (MemAvailable) — останавливаем ffmpeg
  const NODE_RSS_LIMIT_MB = 80; // порог: RSS Node.js > 80 МБ — форсим GC
  setInterval(() => {
    // Гарантируем, что медиа-индексатор cbox не запустился повторно при вставке USB
    try { execFileSync('killall', ['-STOP', 'cbox']); } catch (_) {}

    const availMB = getAvailableMemMB();
    const totalMB = Math.round(os.totalmem() / 1048576);
    const mem = process.memoryUsage();
    const rss = Math.round(mem.rss / 1048576);
    const heap = Math.round(mem.heapUsed / 1048576);
    console.log('[mem] avail=' + availMB + 'MB total=' + totalMB + 'MB node_rss=' + rss + 'MB heap=' + heap + 'MB');
    if (availMB < LOW_MEM_MB) {
      console.warn('[mem] КРИТИЧНО: доступно ' + availMB + 'МБ < ' + LOW_MEM_MB + 'МБ — останавливаем ffmpeg');
      killActiveFFmpeg();
    }
    // Если Node.js сам раздулся — пробуем освободить память
    if (rss > NODE_RSS_LIMIT_MB) {
      console.warn('[mem] Node RSS=' + rss + 'MB > ' + NODE_RSS_LIMIT_MB + 'MB — форсим GC');
      if (global.gc) {
        global.gc();
      }
      // Убиваем ffmpeg если он работает — это основной потребитель буферов
      killActiveFFmpeg();
    }
  }, 30 * 1000).unref(); // .unref() — не мешаем process.exit()

  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  DIRECT_EXT,
  NATIVE_VIDEO_CODECS,
  NATIVE_AUDIO_CODECS,
  debugState,
  isPathAllowed,
  findUsbMountPoints,
  mimeFor,
  safeReaddir,
  isHighBitDepth,
  isHdr,
  isDirectPlayable,
  buildPlan,
  serveFileRange,
  handleRequest,
  startServer
};
