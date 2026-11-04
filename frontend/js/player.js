const Player = (() => {
  const video = document.getElementById('video');
  const seek = document.getElementById('seek');
  const timeCurrent = document.getElementById('time-current');
  const timeDuration = document.getElementById('time-duration');
  const nowPlaying = document.getElementById('now-playing');

  let seeking = false;
  let mode = 'idle';          // 'direct' | 'transcode' | 'test:...'
  let baseOffset = 0;         // сек., с которых начат текущий transcode-поток
  let knownDuration = 0;      // длительность файла из /probe (у fMP4-потока её нет)
  let currentPath = null;
  let currentSubtitlePath = null;
  let currentLabel = '';
  let lastProbe = null;
  let lastProbeError = null;

  function fmt(sec) {
    if (!isFinite(sec) || sec < 0) return '00:00';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60).toString().padStart(2, '0');
    const s = Math.floor(sec % 60).toString().padStart(2, '0');
    return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`;
  }

  function setLabel(text) {
    currentLabel = text || '';
    nowPlaying.textContent = currentLabel;
  }


  function attachSubsIfNeeded() {
    if (currentSubtitlePath) attachSubtitles(video, currentSubtitlePath);
  }

  /** Прямое воспроизведение по URL (обычная раздача или тестовый поток). */
  function playDirect(src, label, subtitlePath, modeName) {
    stopMemPoller();
    mode = modeName || 'direct';
    baseOffset = 0;
    knownDuration = 0;
    currentSubtitlePath = subtitlePath || null;
    setLabel(label);
    video.src = src;
    video.play().catch((e) => console.warn('play() отклонён:', e));
    video.addEventListener('loadedmetadata', attachSubsIfNeeded, { once: true });
    startMemPoller();
  }

  /** Воспроизведение через сервис-стример с ремуксом/перекодированием. */
  function playTranscoded(filePath, label, subtitlePath, duration, startAt) {
    stopPositionPoller();
    stopMemPoller();
    mode = 'transcode';
    baseOffset = startAt || 0;
    lastKnownTime = startAt || 0;
    knownDuration = duration || 0;
    currentSubtitlePath = subtitlePath || null;
    currentPath = filePath;
    setLabel(label);

    // Дожидаемся реального завершения старого ffmpeg перед запуском нового
    fetch(getKillUrl())
      .catch(() => {})
      .then(() => new Promise((r) => setTimeout(r, 150)))
      .then(() => {
        if (mode !== 'transcode' || currentPath !== filePath) return;
        video.src = getStreamUrl(filePath) + '&start=' + encodeURIComponent(baseOffset);
        video.play().catch((e) => console.warn('play() отклонён:', e));
        video.addEventListener('loadedmetadata', attachSubsIfNeeded, { once: true });
        startPositionPoller();
      });
  }

  /** Воспроизведение через сегментированный HLS-плейлист (чанками по 6с). */
  function playHls(filePath, label, subtitlePath, duration, startAt) {
    fetch(getKillUrl()).catch(() => {});
    stopPositionPoller();
    stopMemPoller();
    mode = 'hls';
    baseOffset = 0;
    knownDuration = duration || 0;
    currentSubtitlePath = subtitlePath || null;
    currentPath = filePath;
    setLabel(label);

    const hlsUrl = getHlsUrl(filePath);
    video.src = hlsUrl;
    video.addEventListener('loadedmetadata', () => {
      attachSubsIfNeeded();
      if (startAt > 0) {
        video.currentTime = startAt;
      }
    }, { once: true });
    video.play().catch((e) => console.warn('HLS play() отклонён:', e));
    startMemPoller();
  }

  /** Тестовый поток, который генерирует сам ffmpeg на TV. */
  function playTest(kind, label) {
    lastProbe = { test: kind };
    lastProbeError = null;
    currentPath = 'ТЕСТ: ' + kind;
    playDirect(getTestUrl(kind), label, null, 'test:' + kind);
  }

  /** Спрашиваем /probe и решаем: direct или ремукс/транскод. */
  function playSmart(filePathOrUrl, label, subtitlePath, startAtSec) {
    lastProbe = null;
    lastProbeError = null;
    currentPath = filePathOrUrl;
    const isHttp = /^https?:\/\//i.test(filePathOrUrl);
    const startOffset = typeof startAtSec === 'number' && startAtSec > 0 ? startAtSec : 0;

    fetch(getProbeUrl(filePathOrUrl))
      .then((r) => r.json())
      .then((info) => {
        lastProbe = info;
        if (info.error && !info.direct) {
          // Сервис вернул ошибку (например AV1 без декодера)
          nowPlaying.textContent = '⚠️ ' + info.error + (info.vcodec ? ' [' + info.vcodec + ']' : '');
          return;
        }
        if (info.direct) {
          if (startOffset > 0) {
            playDirectWithOffset(getStreamUrl(filePathOrUrl), label, startOffset);
          } else {
            playDirect(getStreamUrl(filePathOrUrl), label, subtitlePath, 'direct');
          }
        } else {
          // Для не-direct файлов используем сегментированный HLS
          playHls(filePathOrUrl, label, subtitlePath, info.duration, startOffset);
        }
      })
      .catch((e) => {
        lastProbeError = String(e && e.message ? e.message : e);
        const url = isHttp ? filePathOrUrl : getStreamUrl(filePathOrUrl);
        if (startOffset > 0) {
          playDirectWithOffset(url, label, startOffset);
        } else {
          playDirect(url, label, subtitlePath, 'direct');
        }
      });
  }

  function stop() {
    savePlaybackPosition(true);
    stopPositionPoller();
    stopMemPoller();
    if (typeof clearSubtitles === 'function') clearSubtitles(video);
    video.pause();
    video.removeAttribute('src');
    video.load();
    mode = 'idle';
    baseOffset = 0;
    knownDuration = 0;
    lastKnownTime = 0;
    memWarnShown = false;
  }

  function togglePlay() {
    if (video.paused) video.play(); else video.pause();
  }

  let lastKnownTime = 0;  // последняя известная позиция для transcode
  let lastSavedPosition = 0;

  function savePlaybackPosition(force) {
    if (!currentPath || mode === 'idle') return;
    const cur = displayedTime();
    const dur = displayedDuration();
    if (cur <= 0) return;

    const now = Date.now();
    if (!force && (now - lastSavedPosition < 5000)) return;
    lastSavedPosition = now;

    try {
      const storageKey = 'pos_' + encodeURIComponent(currentPath);
      // Если просмотрено более 95% фильма — считаем досмотренным и сбрасываем
      if (dur > 0 && cur / dur > 0.95) {
        localStorage.removeItem(storageKey);
      } else if (cur > 15) {
        localStorage.setItem(storageKey, JSON.stringify({ time: cur, dur: dur, at: Date.now() }));
      }
    } catch (e) {}
  }

  function getSavedPosition(filePath) {
    if (!filePath) return null;
    try {
      const storageKey = 'pos_' + encodeURIComponent(filePath);
      const data = localStorage.getItem(storageKey);
      if (!data) return null;
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed.time === 'number' && parsed.time > 15) {
        return parsed;
      }
    } catch (e) {}
    return null;
  }

  // Единый обработчик timeupdate: обновляет lastKnownTime и UI прогресс-бара
  video.addEventListener('timeupdate', () => {
    if (seeking) return;
    if (mode === 'transcode' && video.currentTime > 0) {
      lastKnownTime = baseOffset + video.currentTime;
    }
    const cur = displayedTime();
    const dur = displayedDuration();
    timeCurrent.textContent = fmt(cur);
    timeDuration.textContent = fmt(dur);
    if (dur) seek.value = String((cur / dur) * 1000);
    savePlaybackPosition(false);
  });

  function displayedTime() {
    if (mode === 'transcode') {
      // Если video ещё не начал играть (currentTime=0), используем позицию из /position
      return lastKnownTime || baseOffset;
    }
    return video.currentTime || 0;
  }

  function displayedDuration() {
    if (mode === 'transcode') return knownDuration || video.duration || 0;
    return video.duration || 0;
  }

  function seekBy(deltaSec) {
    seekTo(Math.max(0, displayedTime() + deltaSec));
  }

  function seekTo(targetSec) {
    if (mode !== 'transcode') {
      video.currentTime = Math.max(0, Math.min(video.duration || 0, targetSec));
      return;
    }
    // transcode: перезапускаем поток с новой стартовой позиции
    const clamped = Math.max(0, Math.min(knownDuration || targetSec, targetSec));
    playTranscoded(currentPath, currentLabel, currentSubtitlePath, knownDuration, clamped);
  }

  function toggleSubtitles() {
    const track = video.textTracks[0];
    if (!track) return;
    track.mode = track.mode === 'showing' ? 'hidden' : 'showing';
  }

  // Polling позиции для transcode-режима (раз в секунду)
  let positionPoller = null;
  // Порог предупреждения о памяти (МБ свободно)
  const MEM_WARN_MB = 60;
  const MEM_FLUSH_MB = 75;   // сброс буфера только при реальном приближении к исчерпанию RAM
  let memWarnShown = false;
  let lastFlushTime = 0;     // timestamp последнего сброса буфера
  const FLUSH_COOLDOWN = 3 * 60 * 1000; // не чаще раза в 3 минуты

  /**
   * Сброс буфера: перезапускаем стрим с текущей позиции.
   * Браузер webOS (старый Chromium) бесконечно копит буфер MPEG-TS потока
   * потому что это непрерывный HTTP-ответ без Range. Единственный способ
   * освободить эту память — задать video.src заново.
   */
  function flushVideoBuffer() {
    if (mode !== 'transcode') return;
    if (!currentPath) return;
    const now = Date.now();
    if (now - lastFlushTime < FLUSH_COOLDOWN) return; // кулдаун
    lastFlushTime = now;

    const savedTime = displayedTime();
    const savedPath = currentPath;
    const savedLabel = currentLabel;
    const savedSub = currentSubtitlePath;
    const savedDur = knownDuration;

    console.log('[mem-flush] Перезапуск стрима с ' + savedTime.toFixed(1) + 'с для сброса буфера браузера');

    // Останавливаем текущий поток
    fetch(getKillUrl()).catch(() => {});
    stopPositionPoller();

    // Очищаем video — это сбрасывает внутренний буфер Chromium
    video.pause();
    video.removeAttribute('src');
    video.load();

    // Перезапускаем через небольшую паузу (даём время на cleanup)
    setTimeout(() => {
      playTranscoded(savedPath, savedLabel, savedSub, savedDur, savedTime > 2 ? savedTime : 0);
    }, 500);
  }

  function checkMemory(freeMB) {
    if (typeof freeMB !== 'number') return;

    // Автоматический сброс буфера при падении памяти
    if (freeMB < MEM_FLUSH_MB && mode === 'transcode') {
      flushVideoBuffer();
    }

    if (freeMB < MEM_WARN_MB) {
      if (!memWarnShown) {
        memWarnShown = true;
        console.warn('[mem] НИЗКАЯ ПАМЯТЬ: свободно ' + freeMB + ' МБ');
      }
      const label = currentLabel || '';
      nowPlaying.textContent = '⚠️ Мало памяти (' + freeMB + ' МБ) · ' + label;
    } else {
      memWarnShown = false;
      // Восстанавливаем нормальный лейбл если он был заменён предупреждением
      if (nowPlaying.textContent.startsWith('⚠️')) {
        nowPlaying.textContent = currentLabel || '';
      }
    }
  }

  function startPositionPoller() {
    stopPositionPoller();
    positionPoller = setInterval(() => {
      if (mode !== 'transcode') { stopPositionPoller(); return; }
      fetch(getPositionUrl()).then((r) => r.json()).then((d) => {
        if (d.running && d.currentSec > 0) {
          lastKnownTime = baseOffset + d.currentSec;
          // Не трогаем UI пока пользователь тащит ползунок — иначе скачет
          if (seeking) return;
          const dur = knownDuration;
          timeCurrent.textContent = fmt(lastKnownTime);
          timeDuration.textContent = fmt(dur);
          if (dur) seek.value = String((lastKnownTime / dur) * 1000);
        }
        checkMemory(d.freeMB);
      }).catch(() => {});
    }, 1000);
  }
  function stopPositionPoller() {
    if (positionPoller) { clearInterval(positionPoller); positionPoller = null; }
  }

  // Лёгкий мониторинг памяти для direct-режима (раз в 30 секунд)
  // В transcode-режиме память проверяется в positionPoller каждую секунду
  let memPoller = null;
  function startMemPoller() {
    stopMemPoller();
    memPoller = setInterval(() => {
      if (mode === 'transcode' || mode === 'idle') { stopMemPoller(); return; }
      fetch(getPositionUrl()).then((r) => r.json()).then((d) => {
        checkMemory(d.freeMB);
      }).catch(() => {});
    }, 30000);
  }
  function stopMemPoller() {
    if (memPoller) { clearInterval(memPoller); memPoller = null; }
  }

  video.addEventListener('error', () => {
    const err = video.error;
    let msg = 'Не удалось воспроизвести файл.';
    if (err && err.code === 4) msg = 'Формат не поддерживается (см. отладку — жёлтая кнопка).';
    nowPlaying.textContent = '⚠️ ' + msg;
  });


  seek.addEventListener('input', () => {
    seeking = true;
    const dur = displayedDuration();
    if (dur) timeCurrent.textContent = fmt((Number(seek.value) / 1000) * dur);
  });
  seek.addEventListener('change', () => {
    const dur = displayedDuration();
    if (dur) seekTo((Number(seek.value) / 1000) * dur);
    seeking = false;
  });

  /** Всё, что нужно экрану отладки. */
  function getState() {
    return {
      mode, baseOffset, knownDuration, currentPath, currentLabel,
      lastProbe, lastProbeError
    };
  }

  /** Запускает URL с заданным смещением (для перезапуска после смены дорожки). */
  function playDirectWithOffset(src, label, offsetSec) {
    mode = 'direct';
    baseOffset = 0;
    knownDuration = 0;
    setLabel(label);
    video.src = src;
    video.addEventListener('loadedmetadata', () => {
      if (offsetSec > 0) video.currentTime = offsetSec;
    }, { once: true });
    video.play().catch((e) => console.warn('play() отклонён:', e));
  }

  /** Обновляет внутреннее состояние транскода без перезапуска видео (для smena дорожки). */
  function setTranscodeState(filePath, label, duration, startAt) {
    mode = 'transcode';
    currentPath = filePath;
    baseOffset = startAt || 0;
    lastKnownTime = startAt || 0;
    knownDuration = duration || 0;
    setLabel(label);
    startPositionPoller();
  }

  return { playSmart, playDirect, playTranscoded, playTest, playDirectWithOffset, setTranscodeState, stop,
           togglePlay, seekBy, seekTo, displayedTime, toggleSubtitles, getState, video,
           getSavedPosition, fmt,
           get currentLabel() { return currentLabel; } };
})();
