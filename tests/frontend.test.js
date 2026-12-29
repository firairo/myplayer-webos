'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const JS_DIR = path.join(__dirname, '..', 'frontend', 'js');

function createDomEnv(options = {}) {
  const listeners = {};
  const elements = new Map();
  const fetchCalls = [];
  const store = new Map();

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach((c) => set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return !!force;
      },
      contains: (c) => set.has(c),
    };
  }

  function makeEl(id, extra = {}) {
    const elListeners = {};
    const el = {
      id,
      classList: makeClassList(extra.classes || []),
      dataset: extra.dataset || {},
      style: {},
      children: [],
      textContent: '',
      value: '0',
      innerHTML: '',
      paused: extra.paused !== undefined ? extra.paused : true,
      currentTime: 0,
      duration: 0,
      textTracks: [],
      src: '',
      addEventListener: (ev, fn) => { (elListeners[ev] ||= []).push(fn); },
      dispatchEvent: (ev) => { (elListeners[ev.type] || []).forEach((fn) => fn(ev)); },
      querySelectorAll: () => [],
      querySelector: () => null,
      appendChild: (c) => { el.children.push(c); },
      replaceWith: () => {},
      cloneNode: () => makeEl(id),
      focus: () => {},
      click: () => { if (el.onclick) el.onclick(); },
      play: () => { el.paused = false; return Promise.resolve(); },
      pause: () => { el.paused = true; },
      load: () => {},
      removeAttribute: (a) => { if (a === 'src') el.src = ''; },
      ...extra,
    };
    elements.set(id, el);
    return el;
  }

  const ids = [
    'screen-home', 'screen-browser', 'screen-player', 'main-menu', 'url-form',
    'url-input', 'breadcrumb', 'file-list', 'controls', 'video', 'seek',
    'time-current', 'time-duration', 'now-playing', 'track-dialog', 'track-list',
    'track-dialog-title', 'resume-dialog', 'resume-text', 'resume-btn-continue',
    'resume-btn-restart', 'changelog-dialog', 'play-pause-overlay',
    'glass-icon-pause', 'glass-icon-play', 'debug'
  ];
  ids.forEach((id) => {
    const classes = [];
    if (id === 'screen-home') classes.push('screen', 'active');
    if (id === 'screen-browser' || id === 'screen-player') classes.push('screen');
    if (['track-dialog', 'resume-dialog', 'changelog-dialog', 'url-form', 'play-pause-overlay'].includes(id)) classes.push('hidden');
    makeEl(id, { classes });
  });

  const doc = {
    documentElement: { classList: makeClassList() },
    activeElement: null,
    getElementById: (id) => elements.get(id) || makeEl(id),
    querySelector: (sel) => {
      if (sel === '.screen.active') {
        for (const id of ['screen-home', 'screen-browser', 'screen-player']) {
          if (elements.get(id).classList.contains('active')) return elements.get(id);
        }
      }
      return null;
    },
    querySelectorAll: () => [],
    createElement: (tag) => makeEl(tag),
    createDocumentFragment: () => ({ appendChild: () => {} }),
    addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
    dispatchEvent: (ev) => { (listeners[ev.type] || []).forEach((fn) => fn(ev)); },
  };

  class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const palmSystem = options.palmSystem || { launchParams: '{}' };
  const ctx = vm.createContext({
    document: doc,
    PalmSystem: palmSystem,
    innerWidth: 1920,
    innerHeight: 1080,
    devicePixelRatio: 1,
    screen: { width: 1920, height: 1080 },
    navigator: { userAgent: 'webOS-test' },
    CustomEvent,
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
    Blob: class { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    MutationObserver: class { observe() {} },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    fetch: (u) => {
      fetchCalls.push(u);
      return Promise.resolve({
        json: () => Promise.resolve(options.fetchJson || { entries: [] }),
        text: () => Promise.resolve('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi'),
      });
    },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    console: { log: () => {}, warn: () => {}, error: () => {} },
  });

  // Expose top-level window alias
  vm.runInContext('var window = this;', ctx);

  for (const file of ['luna.js', 'subtitles.js', 'remote.js', 'player.js', 'app.js']) {
    const code = fs.readFileSync(path.join(JS_DIR, file), 'utf8');
    vm.runInContext(code, ctx, { filename: file });
  }

  return { ctx, doc, elements, fetchCalls, store, listeners };
}

test('luna.js builds expected service URLs and triggers ejectDisc', () => {
  const { ctx, fetchCalls } = createDomEnv();
  assert.equal(ctx.getStreamUrl('/tmp/usb/a b.mkv'), 'http://127.0.0.1:7788/stream?path=%2Ftmp%2Fusb%2Fa%20b.mkv');
  assert.equal(ctx.getHlsUrl('/tmp/usb/a.mkv', 2), 'http://127.0.0.1:7788/hls/playlist.m3u8?path=%2Ftmp%2Fusb%2Fa.mkv&aid=2');
  assert.equal(ctx.getProbeUrl('/tmp/usb/a.mkv'), 'http://127.0.0.1:7788/probe?path=%2Ftmp%2Fusb%2Fa.mkv');
  ctx.ejectDisc();
  assert.ok(fetchCalls.includes('http://127.0.0.1:7788/eject'));
});

test('subtitles.js converts SRT to WebVTT properly', () => {
  const { ctx } = createDomEnv();
  const srt = '1\r\n00:00:01,250 --> 00:00:04,500\r\nПривет, мир!\r\n\r\n2\r\n00:00:05,000 --> 00:00:06,000\r\nСтрока 2';
  const vtt = ctx.srtToVtt(srt);
  assert.equal(
    vtt,
    'WEBVTT\n\n00:00:01.250 --> 00:00:04.500\nПривет, мир!\n\n00:00:05.000 --> 00:00:06.000\nСтрока 2'
  );
});

test('player.js formats time and handles saved positions', () => {
  const { ctx, store } = createDomEnv();
  const Player = vm.runInContext('Player', ctx);
  assert.equal(Player.fmt(65), '01:05');
  assert.equal(Player.fmt(3661), '1:01:01');

  store.set('pos_' + encodeURIComponent('/tmp/usb/movie.mp4'), JSON.stringify({ time: 120, dur: 1000 }));
  const saved = Player.getSavedPosition('/tmp/usb/movie.mp4');
  assert.equal(saved.time, 120);

  store.set('pos_' + encodeURIComponent('/tmp/usb/short.mp4'), JSON.stringify({ time: 10, dur: 1000 }));
  assert.equal(Player.getSavedPosition('/tmp/usb/short.mp4'), null);
});

test('remote.js dispatches ejectDisc on 406 (Blue) and 413 (Stop), and app:back on 461', () => {
  const { doc, fetchCalls } = createDomEnv();
  let backCount = 0;
  let debugPageCount = 0;
  doc.addEventListener('app:back', () => { backCount += 1; });
  doc.addEventListener('app:debug-page', () => { debugPageCount += 1; });

  doc.dispatchEvent({ type: 'keydown', keyCode: 413, preventDefault: () => {} });
  doc.dispatchEvent({ type: 'keydown', keyCode: 406, preventDefault: () => {} });
  doc.dispatchEvent({ type: 'keydown', keyCode: 461, preventDefault: () => {} });

  assert.equal(fetchCalls.filter((u) => u === 'http://127.0.0.1:7788/eject').length, 2);
  assert.equal(debugPageCount, 1);
  assert.equal(backCount, 1);
});

test('app.js autoOpen launches browser and webOSRelaunch protects active playback', () => {
  const { elements, doc } = createDomEnv({
    palmSystem: { launchParams: JSON.stringify({ autoOpen: true }) }
  });
  // autoOpen should switch from home to browser
  assert.equal(elements.get('screen-browser').classList.contains('active'), true);

  // Switch to active playing player
  vm_show_player: {
    elements.get('screen-browser').classList.remove('active');
    elements.get('screen-player').classList.add('active');
    elements.get('video').paused = false;
    doc.dispatchEvent({ type: 'webOSRelaunch' });
    // Must stay on player while video is actively playing
    assert.equal(elements.get('screen-player').classList.contains('active'), true);
    assert.equal(elements.get('screen-browser').classList.contains('active'), false);
  }

  // When paused, webOSRelaunch opens browser
  elements.get('video').paused = true;
  doc.dispatchEvent({ type: 'webOSRelaunch' });
  assert.equal(elements.get('screen-browser').classList.contains('active'), true);
});
