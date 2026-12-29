const screens = {
  home: document.getElementById('screen-home'),
  browser: document.getElementById('screen-browser'),
  player: document.getElementById('screen-player')
};

// Тестовые видео, которые ffmpeg генерирует на TV (для диагностики вывода картинки)
const TESTS = {
  'test-h264-frag': { kind: 'h264-frag', label: 'Тест A: H.264 потоком (fMP4)' },
  'test-h264-file': { kind: 'h264-file', label: 'Тест B: H.264 обычный MP4-файл' },
  'test-hevc-frag': { kind: 'hevc10-frag', label: 'Тест C: HEVC 10-бит потоком (fMP4)' }
};

let pathStack = []; // стек пройденных папок для файлового браузера
let currentBrowseDir = null; // текущая открытая папка в браузере
let lastScreenBeforePlayer = 'home'; // экран, с которого запустили плеер
let currentFilePath = null;   // путь к текущему файлу (для выбора дорожки)
let currentAudioIndex = null; // выбранная аудио-дорожка (индекс потока)
let currentSubIndex = null;   // выбранные субтитры (индекс потока), null = нет
let trackDialogMode = null;   // 'audio' | 'sub'
let urlFormOpen = false;

function showScreen(name) {
  Object.values(screens).forEach((s) => s.classList.remove('active'));
  screens[name].classList.add('active');
  document.documentElement.classList.toggle('playing', name === 'player');
  if (name === 'player') {
    hideGlassImmediate();
    showControls();
  }
  Remote.refresh(screens[name]);
}

// ---------- Главное меню ----------
document.getElementById('main-menu').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  if (btn.dataset.action === 'open-url') {
    urlFormOpen = true;
    document.getElementById('url-form').classList.remove('hidden');
    Remote.refresh(document.getElementById('screen-home'));
    document.getElementById('url-input').focus();
  } else if (btn.dataset.action === 'open-browser') {
    pathStack = [];
    currentBrowseDir = null;
    openBrowser(null);
  } else if (btn.dataset.action === 'eject-disc') {
    ejectDisc();
  } else if (btn.dataset.action === 'open-changelog') {
    openChangelogDialog();
  } else if (TESTS[btn.dataset.action]) {
    const t = TESTS[btn.dataset.action];
    lastScreenBeforePlayer = 'home';
    showScreen('player');
    Player.playTest(t.kind, t.label);
  }
});

document.getElementById('url-form').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  if (btn.dataset.action === 'play-url') {
    const url = document.getElementById('url-input').value.trim();
    if (url) {
      lastScreenBeforePlayer = 'home';
      showScreen('player');
      Player.playSmart(url, url, null);
    }
  } else if (btn.dataset.action === 'cancel-url') {
    urlFormOpen = false;
    document.getElementById('url-form').classList.add('hidden');
    Remote.refresh(document.getElementById('screen-home'));
  }
});

// ---------- Файловый браузер ----------
function openBrowser(dirPath, focusPath) {
  currentBrowseDir = dirPath || null;
  showScreen('browser');
  document.getElementById('breadcrumb').textContent = dirPath || 'USB-накопитель';
  const list = document.getElementById('file-list');
  list.innerHTML = '<div class="file-item">Загрузка...</div>';

  listDir(dirPath, (data) => {
    renderEntries(data.entries || [], focusPath);
  }, (err) => {
    list.innerHTML = '<div class="file-item">Ошибка: ' + (err.errorText || 'сервис недоступен') + '</div>';
  });
}

function renderEntries(entries, focusPath) {
  const list = document.getElementById('file-list');
  // Убираем старый делегированный listener перед перерисовкой
  list.replaceWith(list.cloneNode(false));
  const newList = document.getElementById('file-list');

  if (!entries.length) {
    newList.innerHTML = '<div class="file-item">Пусто</div>';
    Remote.refresh(screens.browser);
    return;
  }

  const fragment = document.createDocumentFragment();
  // Индекс для быстрого поиска по data-index без closure на весь entries
  const entryMap = {};

  let targetIndex = -1;
  if (focusPath) {
    const targetName = focusPath.split('/').filter(Boolean).pop();
    targetIndex = entries.findIndex((e) => e.path === focusPath || e.name === focusPath || (targetName && e.name === targetName));
  }

  entries.forEach((entry, idx) => {
    const el = document.createElement('div');
    el.dataset.focusable = 'true';
    el.dataset.entryIndex = idx;
    el.tabIndex = -1;
    el.textContent = entry.name;

    const isSub = !entry.isDir && /\.(srt|vtt)$/i.test(entry.name);
    const isAudio = !entry.isDir && /\.(mp3|flac|wav|ogg|oga|opus|m4a|wma|aac|ape|alac|aiff?)$/i.test(entry.name);
    el.classList.add('file-item', entry.isDir ? 'is-dir' : (isSub ? 'is-sub' : (isAudio ? 'is-audio' : 'is-video')));

    if (idx === targetIndex) {
      el.classList.add('focused');
    }

    entryMap[idx] = entry;
    fragment.appendChild(el);
  });

  newList.appendChild(fragment);

  // Единый делегированный обработчик — не создаёт замыкания на каждый item
  newList.addEventListener('click', (e) => {
    const el = e.target.closest('[data-entry-index]');
    if (!el) return;
    const entry = entryMap[el.dataset.entryIndex];
    if (!entry) return;

    newList.querySelectorAll('.focused').forEach((n) => n.classList.remove('focused'));
    el.classList.add('focused');

    if (entry.isDir) {
      pathStack.push(currentBrowseDir);
      openBrowser(entry.path);
    } else {
      const isSub = /\.(srt|vtt)$/i.test(entry.name);
      if (!isSub) {
        lastScreenBeforePlayer = 'browser';
        const subtitlePath = findMatchingSubtitle(entries, entry);
        currentFilePath = entry.path;
        currentAudioIndex = null;
        currentSubIndex = null;

        const saved = Player.getSavedPosition(entry.path);
        if (saved && saved.time > 20) {
          showResumeDialog(entry.path, entry.name, subtitlePath, saved.time);
        } else {
          showScreen('player');
          fetch(getKillUrl()).catch(() => {});
          Player.playSmart(entry.path, entry.name, subtitlePath, 0);
        }
      }
    }
  });

  Remote.refresh(screens.browser);
  if (targetIndex >= 0) {
    const focusedEl = newList.querySelector('.focused');
    if (focusedEl && focusedEl.scrollIntoView) {
      focusedEl.scrollIntoView({ block: 'center' });
    }
  }
}

function findMatchingSubtitle(entries, videoEntry) {
  const base = videoEntry.name.replace(/\.[^.]+$/, '');
  const match = entries.find((e) => !e.isDir && e.name.startsWith(base) && /\.(srt|vtt)$/i.test(e.name));
  return match ? match.path : null;
}

// ---------- Плеер: кнопки управления ----------
// Автоскрытие оверлея через 10 секунд бездействия
const controls = document.getElementById('controls');
let hideTimer = null;

function isAnyDialogOpen() {
  const resume = document.getElementById('resume-dialog');
  const track = document.getElementById('track-dialog');
  const changelog = document.getElementById('changelog-dialog');
  return (resume && !resume.classList.contains('hidden')) ||
         (track && !track.classList.contains('hidden')) ||
         (changelog && !changelog.classList.contains('hidden'));
}

function showControls() {
  if (isAnyDialogOpen()) return; // Не трогаем управление и фокус, если открыт диалог!
  controls.style.display = '';
  Remote.refresh(document.getElementById('screen-player'));
  clearTimeout(hideTimer);
  // Скрываем только если плеер активен и видео играет
  hideTimer = setTimeout(() => {
    if (document.getElementById('screen-player').classList.contains('active') && !Player.video.paused) {
      controls.style.display = 'none';
    }
  }, 10000);
}

function resetHideTimer() {
  if (isAnyDialogOpen()) return;
  if (document.getElementById('screen-player').classList.contains('active')) {
    showControls();
  }
}

// ---------- Индикатор Пауза / Плей (Жидкое стекло) ----------
let glassFadeTimer = null;
let isPausedOverlayActive = false;

function showGlassPause() {
  const overlay = document.getElementById('play-pause-overlay');
  const iconPause = document.getElementById('glass-icon-pause');
  const iconPlay = document.getElementById('glass-icon-play');
  if (!overlay || !iconPause || !iconPlay) return;

  clearTimeout(glassFadeTimer);
  isPausedOverlayActive = true;
  iconPlay.classList.add('hidden');
  iconPause.classList.remove('hidden');
  overlay.classList.remove('hidden', 'fade-out');
}

function showGlassPlayAndFade() {
  const overlay = document.getElementById('play-pause-overlay');
  const iconPause = document.getElementById('glass-icon-pause');
  const iconPlay = document.getElementById('glass-icon-play');
  if (!overlay || !iconPause || !iconPlay) return;
  if (!isPausedOverlayActive) return; // показываем и скрываем плей только после паузы
  isPausedOverlayActive = false;

  clearTimeout(glassFadeTimer);
  iconPause.classList.add('hidden');
  iconPlay.classList.remove('hidden');
  overlay.classList.remove('hidden', 'fade-out');

  // Даём увидеть смену иконки на Play (~280мс), затем плавно растворяем
  glassFadeTimer = setTimeout(() => {
    overlay.classList.add('fade-out');
    glassFadeTimer = setTimeout(() => {
      overlay.classList.add('hidden');
      overlay.classList.remove('fade-out');
    }, 420);
  }, 280);
}

function hideGlassImmediate() {
  const overlay = document.getElementById('play-pause-overlay');
  isPausedOverlayActive = false;
  clearTimeout(glassFadeTimer);
  if (overlay) {
    overlay.classList.add('hidden');
    overlay.classList.remove('fade-out');
  }
}

// Показываем оверлей при любой активности
document.addEventListener('keydown', resetHideTimer);
Player.video.addEventListener('pause', () => {
  if (!screens.player.classList.contains('active')) return;
  if (isAnyDialogOpen()) return;
  if (Player.getState && Player.getState().mode === 'idle') return;
  showControls();
  showGlassPause();
});
Player.video.addEventListener('play', () => {
  if (!screens.player.classList.contains('active')) return;
  if (isAnyDialogOpen()) return;
  resetHideTimer();
  showGlassPlayAndFade();
});

document.getElementById('controls').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  switch (btn.dataset.action) {
    case 'toggle-play': Player.togglePlay(); break;
    case 'audio-track': openTrackDialog('audio'); break;
    case 'seek-back': Player.seekBy(-10); break;
    case 'seek-fwd': Player.seekBy(10); break;
    case 'close-player': closePlayer(); break;
  }
});

// ---------- Диалог выбора дорожки ----------
function openTrackDialog(mode) {
  if (!currentFilePath) return;
  trackDialogMode = mode;
  const dialog = document.getElementById('track-dialog');
  const title = document.getElementById('track-dialog-title');
  const list = document.getElementById('track-list');
  title.textContent = mode === 'audio' ? '🎵 Выбор аудио-дорожки' : '💬 Выбор субтитров';
  list.innerHTML = '<div class="track-item">Загрузка…</div>';
  dialog.classList.remove('hidden');
  Remote.refresh(dialog);

  fetch(getTracksUrl(currentFilePath))
    .then((r) => r.json())
    .then((data) => {
      list.innerHTML = '';
      const tracks = mode === 'audio' ? data.audio : data.subs;

      if (mode === 'sub') {
        // Добавляем пункт "Нет субтитров"
        const none = document.createElement('div');
        none.className = 'track-item' + (currentSubIndex === null ? ' active-track' : '');
        none.dataset.focusable = 'true';
        none.tabIndex = -1;
        none.textContent = '— Без субтитров —';
        none.addEventListener('click', () => {
          currentSubIndex = null;
          replayWithTracks();
          closeTrackDialog();
        });
        list.appendChild(none);
      }

      if (!tracks || tracks.length === 0) {
        list.innerHTML += '<div class="track-item">Нет доступных дорожек</div>';
        Remote.refresh(dialog);
        return;
      }

      tracks.forEach((t) => {
        const el = document.createElement('div');
        el.className = 'track-item';
        const activeIdx = mode === 'audio' ? currentAudioIndex : currentSubIndex;
        if (activeIdx === t.index) el.classList.add('active-track');
        el.dataset.focusable = 'true';
        el.tabIndex = -1;
        el.textContent = '#' + t.index + '  ' + t.label;
        el.addEventListener('click', () => {
          if (mode === 'audio') currentAudioIndex = t.index;
          else currentSubIndex = t.index;
          replayWithTracks();
          closeTrackDialog();
        });
        list.appendChild(el);
      });
      Remote.refresh(dialog);
    })
    .catch((e) => {
      list.innerHTML = '<div class="track-item">Ошибка: ' + e.message + '</div>';
      Remote.refresh(dialog);
    });
}

function closeTrackDialog() {
  document.getElementById('track-dialog').classList.add('hidden');
  Remote.refresh(document.getElementById('screen-player'));
}

// ---------- Диалог продолжения просмотра ----------
function showResumeDialog(filePath, label, subtitlePath, savedSec) {
  const dialog = document.getElementById('resume-dialog');
  const text = document.getElementById('resume-text');
  const btnContinue = document.getElementById('resume-btn-continue');
  const btnRestart = document.getElementById('resume-btn-restart');

  text.textContent = 'Ранее вы остановились на ' + Player.fmt(savedSec) + '. Продолжить просмотр?';
  showScreen('player');
  dialog.classList.remove('hidden');

  btnContinue.onclick = () => {
    closeResumeDialog();
    fetch(getKillUrl()).catch(() => {});
    Player.playSmart(filePath, label, subtitlePath, savedSec);
  };

  btnRestart.onclick = () => {
    closeResumeDialog();
    fetch(getKillUrl()).catch(() => {});
    Player.playSmart(filePath, label, subtitlePath, 0);
  };

  setTimeout(() => {
    Remote.refresh(dialog);
  }, 50);
}

function closeResumeDialog() {
  document.getElementById('resume-dialog').classList.add('hidden');
  Remote.refresh(document.getElementById('screen-player'));
}

// ---------- Диалог Changelog ----------
function openChangelogDialog() {
  const dialog = document.getElementById('changelog-dialog');
  dialog.classList.remove('hidden');
  Remote.refresh(dialog);
}

function closeChangelogDialog() {
  const dialog = document.getElementById('changelog-dialog');
  dialog.classList.add('hidden');
  Remote.refresh(document.getElementById('screen-home'));
}

document.getElementById('changelog-dialog').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action="close-changelog"]');
  if (btn) closeChangelogDialog();
});

/** Перезапускаем текущий файл с выбранными дорожками. */
function replayWithTracks() {
  if (!currentFilePath) return;

  const savedTime = Player.displayedTime();
  const savedPath = currentFilePath;
  const savedAudio = currentAudioIndex;
  const label = Player.currentLabel || savedPath;

  // Ждём завершения kill + небольшая пауза для очистки процесса
  fetch(getKillUrl())
    .catch(() => {})
    .then(() => new Promise((r) => setTimeout(r, 300)))
    .then(() => {
      const streamUrl = getStreamUrl(savedPath) +
        (savedAudio !== null ? '&aid=' + savedAudio : '') +
        (savedTime > 2 ? '&start=' + encodeURIComponent(savedTime.toFixed(3)) : '');

      return fetch(getProbeUrl(savedPath))
        .then((r) => r.json())
        .then((info) => {
          if (info.direct && savedAudio === null) {
            Player.playSmart(savedPath, label, null, savedTime);
          } else {
            Player.video.src = streamUrl;
            Player.video.play().catch(() => {});
            Player.setTranscodeState(savedPath, label, info.duration || 0, savedTime);
          }
        })
        .catch(() => {
          Player.video.src = streamUrl;
          Player.video.play().catch(() => {});
          Player.setTranscodeState(savedPath, label, 0, savedTime);
        });
    });
}

let _inlineSubBlobUrl = null;
function loadAndAttachSubtitles(filePath, subIndex) {
  const subUrl = getSubtitleUrl(filePath, subIndex);
  fetch(subUrl)
    .then((r) => r.text())
    .then((vtt) => {
      if (!vtt || !vtt.includes('WEBVTT')) {
        console.warn('Субтитры: некорректный WebVTT ответ');
        return;
      }
      if (_inlineSubBlobUrl) { URL.revokeObjectURL(_inlineSubBlobUrl); _inlineSubBlobUrl = null; }
      const blob = new Blob([vtt], { type: 'text/vtt' });
      _inlineSubBlobUrl = URL.createObjectURL(blob);
      function attach() {
        Array.from(Player.video.querySelectorAll('track')).forEach((t) => t.remove());
        const track = document.createElement('track');
        track.kind = 'subtitles';
        track.label = 'Sub';
        track.src = _inlineSubBlobUrl;
        track.default = true;
        Player.video.appendChild(track);
        setTimeout(() => {
          if (Player.video.textTracks[0]) Player.video.textTracks[0].mode = 'showing';
        }, 500);
      }
      if (Player.video.readyState >= 1) {
        attach();
      } else {
        Player.video.addEventListener('loadedmetadata', attach, { once: true });
      }
    })
    .catch((e) => console.warn('Субтитры не загрузились:', e));
}

function closePlayer() {
  hideGlassImmediate();
  if (_inlineSubBlobUrl) {
    URL.revokeObjectURL(_inlineSubBlobUrl);
    _inlineSubBlobUrl = null;
  }
  fetch(getKillUrl()).catch(() => {});
  Player.stop();
  showScreen(lastScreenBeforePlayer || 'home');
}

// ---------- Глобальные события пульта ----------
document.addEventListener('app:back', () => {
  const changelog = document.getElementById('changelog-dialog');
  if (changelog && !changelog.classList.contains('hidden')) {
    closeChangelogDialog();
    return;
  }
  if (!document.getElementById('track-dialog').classList.contains('hidden')) {
    closeTrackDialog();
    return;
  }
  if (!document.getElementById('resume-dialog').classList.contains('hidden')) {
    closeResumeDialog();
    closePlayer();
    return;
  }
  if (screens.player.classList.contains('active')) {
    closePlayer();
  } else if (screens.browser.classList.contains('active')) {
    if (pathStack.length > 0) {
      const prevDir = pathStack.pop();
      const exitedPath = currentBrowseDir;
      openBrowser(prevDir, exitedPath);
    } else {
      showScreen('home');
    }
  } else if (urlFormOpen) {
    urlFormOpen = false;
    document.getElementById('url-form').classList.add('hidden');
    Remote.refresh(document.getElementById('screen-home'));
  }
});

document.addEventListener('app:playpause', () => {
  if (screens.player.classList.contains('active')) Player.togglePlay();
});

document.addEventListener('app:seek', (e) => {
  if (screens.player.classList.contains('active')) {
    showControls();
    Player.seekBy(e.detail);
  }
});

// ---------- Старт ----------
triggerCleanup();
showScreen('home');

// Автооткрытие файлового браузера при вставке оптического диска (без сброса активного плеера)
document.addEventListener('webOSRelaunch', () => {
  if (screens.player && screens.player.classList.contains('active') && Player.video && !Player.video.paused) return;
  pathStack = [];
  currentBrowseDir = null;
  openBrowser(null);
});
try {
  const lp = JSON.parse(window.PalmSystem ? window.PalmSystem.launchParams : '{}');
  if (lp && lp.autoOpen) {
    pathStack = [];
    currentBrowseDir = null;
    openBrowser(null);
  }
} catch (e) {}
