/**
 * Yoursanctuary — the quiet director.
 *
 * app.js owns the session, never a <video> element: it chooses the next scene
 * and hands it to window.SanctuaryPlayer. A full catalog runs as 30 unique
 * scenes in two circles of 15; the current 10-scene catalog adapts to a single
 * ten-frame passage. The mist threshold is the last frame of the first circle
 * (index 14) or, with ten scenes, index 4.
 */
(() => {
  'use strict';

  if (window.SANCTUARY_MAINTENANCE) {
    const screen = document.createElement('div');
    screen.id = 'maintenance-screen';
    screen.setAttribute('role', 'status');
    screen.innerHTML =
      '<div class="maintenance-inner">' +
      '<p class="maintenance-kicker">YOURSANCTUARY</p>' +
      '<h1>THE SANCTUARY IS TEMPORARILY CLOSED</h1>' +
      '<p>The space is being kept quiet for a moment. Please return shortly.</p>' +
      '</div>';
    document.body.appendChild(screen);
    document.documentElement.dataset.maintenance = 'true';
    return;
  }

  const CLIPS = Array.isArray(window.VIDEOS_DATA)
    ? window.VIDEOS_DATA.filter((clip) => clip && (clip.url1080 || clip.url))
    : [];
  if (!CLIPS.length) return;

  const $ = (id) => document.getElementById(id);

  const STORAGE = {
    lang: 'sanctuary-lang',
    lock: 'sanctuary-door-open-at',
    entryHistory: 'sanctuary-entry-motifs',
    lastSession: 'sanctuary-last-session',
  };

  const FULL_SESSION = 30;
  const CYCLE_LENGTH = 15;
  const STAGE_ORDER = ['shadow', 'trickster_abyss', 'calm', 'path'];
  const STAGE_WEIGHTS = [5, 4, 3, 3];
  const SESSION_LOCK_MS = 2 * 60 * 60 * 1000;
  const LAST_FRAME_FINALE_MS = 9000;
  // The fog is painted synchronously in renderFrame(): the frame opens already
  // inside the mist, so the delay is a permanent zero.
  const MIST_DELAY_MS = 0;
  const CLEAN_FRAME_MS = 1800;
  const IDLE_MS = 22000;
  const HOLD_DELAY_MS = 260;

  const I18N = {
    en: {
      title: "Yoursanctuary — Slow down when your thoughts won't stop",
      entryKicker: 'A quiet space',
      entryTitle: "Slow down when your thoughts won't stop",
      entrySub:
        'A closed space where you can slow down and raise your awareness. Just watch.',
      enter: 'Enter',
      install: 'Install the app',
      barrier:
        'Free and no sign-up. No accounts, no profiles, no inflated counters.',
      presence: 'quiet presences',
      presenceOne: 'quiet presence',
      giftNote: 'You were handed 3 minutes of silence',
      installGuide:
        'Tap Share in your browser bar → Add to Home Screen to open in full screen.',
      webContinue: 'Continue in browser',
      reflections: {
        held: [
          'You stayed long enough for the room to notice you.',
          'You let the stillness hold you a little longer.',
        ],
        quick: [
          'You moved fast, and the quiet still found you.',
          'You hurried, and the room slowed you anyway.',
        ],
        even: [
          'You walked the whole way without hurrying.',
          'You kept an even breath from the first frame to the last.',
        ],
      },
      doorNote: 'The door stays closed for two hours. The space needs the night.',
      doorOpen: 'The door is open.',
      reopen: 'Enter again',
      archiveNote: 'A print of this passage, numbered in the archive.',
      gift: 'Give silence',
      installFinale: 'Install the app',
      save: 'Save the image',
      close: 'Close',
      archiveAlt: 'Your numbered archive card',
      saveName: 'yoursanctuary-card',
      installedTitle: 'Your personal space is installed',
      installedSub: 'Open the app to watch full screen',
      shareText: 'Three minutes of silence, from Yoursanctuary.',
      copied: 'The gift link is copied.',
    },
    ru: {
      title: 'Yoursanctuary — Замедлись, когда мысли не останавливаются',
      entryKicker: 'Тихое пространство',
      entryTitle: 'Замедлись, когда мысли не останавливаются',
      entrySub:
        'Закрытое пространство, где можно замедлиться и повысить свою осознанность. Просто смотри.',
      enter: 'Войти',
      install: 'Установить приложение',
      barrier:
        'Бесплатно и без регистрации. Никаких аккаунтов, профилей и накрученных счётчиков.',
      presence: 'тихих присутствий',
      presenceOne: 'тихое присутствие',
      giftNote: 'Тебе передали 3 минуты тишины',
      installGuide:
        'Нажмите „Поделиться“ на панели браузера → „На экран Домой“, чтобы открыть пространство во весь экран.',
      webContinue: 'Открыть в браузере',
      reflections: {
        held: [
          'Ты задержался достаточно, чтобы пространство тебя заметило.',
          'Ты позволил тишине подержать тебя чуть дольше.',
        ],
        quick: [
          'Ты торопился, но тишина всё равно тебя нашла.',
          'Ты спешил, а пространство всё равно замедлило тебя.',
        ],
        even: [
          'Ты прошёл весь путь, не торопясь.',
          'Ты держал ровное дыхание от первого кадра до последнего.',
        ],
      },
      doorNote: 'Дверь останется закрытой два часа. Пространству нужна ночь.',
      doorOpen: 'Дверь открыта.',
      reopen: 'Войти снова',
      archiveNote: 'Отпечаток этого прохода, пронумерованный в архиве.',
      gift: 'Подарить тишину',
      installFinale: 'Установить приложение',
      save: 'Сохранить картинку',
      close: 'Закрыть',
      archiveAlt: 'Твоя нумерованная карточка из архива',
      saveName: 'yoursanctuary-card',
      installedTitle: 'Твоё личное пространство установлено',
      installedSub: 'Откройте приложение, чтобы смотреть во весь экран',
      shareText: 'Три минуты тишины — от Yoursanctuary.',
      copied: 'Ссылка-подарок скопирована.',
    },
  };

  let lang = 'en';
  try {
    const savedLang = localStorage.getItem(STORAGE.lang);
    if (savedLang === 'ru' || savedLang === 'en') lang = savedLang;
  } catch (_) {
    /* private mode still starts in English */
  }

  function t(key) {
    const pack = I18N[lang] || I18N.en;
    const value = pack[key];
    return value === undefined ? I18N.en[key] : value;
  }

  const dom = {
    entry: $('entry'),
    entryCanvas: $('entry-canvas'),
    entryKicker: $('entry-kicker'),
    entryTitle: $('entry-title'),
    entrySub: $('entry-sub'),
    enterBtn: $('entry-enter-btn'),
    installGuide: $('entry-install-guide'),
    webContinue: $('entry-web-continue'),
    barrier: $('entry-barrier'),
    giftNote: $('gift-note'),
    presenceCount: $('presence-count'),
    presenceLabel: $('presence-label'),
    stage: $('stage'),
    progress: $('session-progress-fill'),
    mistCanvas: $('mist-canvas'),
    caption: $('caption'),
    captionBody: $('caption-body'),
    finale: $('finale'),
    reflection: $('finale-reflection'),
    doorNote: $('finale-door-note'),
    finaleTime: $('finale-time'),
    countdown: $('finale-countdown'),
    reopen: $('finale-reopen'),
    artifactBtn: $('finale-artifact'),
    artifactCanvas: $('finale-canvas'),
    artNote: $('finale-art-note'),
    gift: $('finale-gift'),
    finaleInstall: $('finale-install'),
    lightbox: $('artifact-lightbox'),
    preview: $('artifact-preview'),
    saveLink: $('artifact-save'),
    closeLightbox: $('artifact-close'),
    installed: $('installed-screen'),
    installedTitle: document.querySelector('#installed-screen .installed-title'),
    installedSub: document.querySelector('#installed-screen .installed-sub'),
    installedKicker: document.querySelector('#installed-screen .installed-kicker'),
  };

  const player = window.SanctuaryPlayer;
  const mist = window.SanctuaryMist;
  const audio = window.SanctuaryAudio;

  // One synchronous unlock for every way into the space: the entry button, the
  // quiet browser link, the entry swipe and the first touch on the stage. iOS
  // Safari only honours AudioContext.resume() inside the gesture itself, so this
  // must never be deferred to a promise, a rAF callback or a timer.
  function primeAudio() {
    if (!audio) return;
    audio.unlock();
    audio.primeAudioGesture();
    audio.enableSoundscape();
  }

  const giftMode = new URLSearchParams(window.location.search).get('gift') === '1';
  const standalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: fullscreen)').matches ||
    window.navigator.standalone === true;

  let path = [];
  let pos = 0;
  let threshold = 0;
  let entered = false;
  let finaleOpen = false;
  let mistPending = false;
  let mistUsed = false;
  let thresholdPassed = false;
  let doorForceOpen = false;
  let reflectionKey = 'even';
  let reflectionVariant = 0;
  let archiveNumber = 'P000-00';
  let lockInterval = 0;

  const metrics = {
    holds: 0,
    holdTime: 0,
    quickSwipes: 0,
    dwell: [],
  };

  let shownAt = performance.now();
  let lastAdvanceAt = 0;
  let lastTricksterAt = 0;
  let lastHoldHaptic = 0;
  let lastBeatHaptic = 0;
  let idleTimer = 0;
  let finaleTimer = 0;
  let holdTimer = 0;
  let holdStartedAt = 0;
  let wheelLockedAt = 0;
  let deferredPrompt = null;
  let entryAnimator = null;

  /* ------------------------------------------------------------------ */
  /* small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function shuffle(list) {
    const array = list.slice();
    for (let index = array.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(Math.random() * (index + 1));
      [array[index], array[swap]] = [array[swap], array[index]];
    }
    return array;
  }

  function stageKey(clip) {
    if (clip && STAGE_ORDER.includes(clip.stage)) return clip.stage;
    const archetype = String((clip && clip.archetype) || '').toLowerCase();
    if (archetype === 'shadow') return 'shadow';
    if (archetype === 'trickster') return 'trickster_abyss';
    if (archetype === 'calm') return 'calm';
    return 'path';
  }

  function isFogClip(clip) {
    const category = String((clip && clip.soundCategory) || '').toLowerCase();
    return category === 'fog' || category === 'rain';
  }

  const FOREST_TITLE_WORDS = new Set([
    'forest',
    'forests',
    'tree',
    'trees',
    'pine',
    'pines',
    'conifer',
    'conifers',
    'coniferous',
    'trunk',
    'trunks',
    'canopy',
  ]);

  const MOUNTAIN_TITLE_WORDS = new Set([
    'peak',
    'peaks',
    'cloud',
    'clouds',
    'summit',
    'summits',
    'ridge',
    'ridges',
    'pass',
    'passes',
    'mountain',
    'mountains',
  ]);

  function titleWords(clip) {
    return String((clip && clip.title) || '')
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter(Boolean);
  }

  function isForestFogClip(clip) {
    const category = String((clip && clip.soundCategory) || '').toLowerCase();
    if (category === 'rain') return true;
    return titleWords(clip).some((word) => FOREST_TITLE_WORDS.has(word));
  }

  // 0 — coniferous forest or rain (the mist belongs there), 1 — any other fog
  // scene, 2 — peaks and clouds (a spare horizon only), -1 — not fog at all.
  function fogRank(clip) {
    if (!isFogClip(clip)) return -1;
    if (isForestFogClip(clip)) return 0;
    if (titleWords(clip).some((word) => MOUNTAIN_TITLE_WORDS.has(word))) return 2;
    return 1;
  }

  function mistBusy() {
    return Boolean(mist && typeof mist.isBusy === 'function' && mist.isBusy());
  }

  function haptic(pattern) {
    if (typeof navigator.vibrate !== 'function') return;
    try {
      navigator.vibrate(pattern);
    } catch (_) {
      /* haptics are a courtesy, never a requirement */
    }
  }

  function hapticOnce(key, pattern, cooldown) {
    const now = performance.now();
    if (key === 'hold') {
      if (now - lastHoldHaptic < cooldown) return;
      lastHoldHaptic = now;
    } else if (key === 'beat') {
      if (now - lastBeatHaptic < cooldown) return;
      lastBeatHaptic = now;
    }
    haptic(pattern);
  }

  function readLock() {
    try {
      const value = Number(localStorage.getItem(STORAGE.lock) || 0);
      return Number.isFinite(value) ? value : 0;
    } catch (_) {
      return 0;
    }
  }

  function writeLock(timestamp) {
    try {
      localStorage.setItem(STORAGE.lock, String(timestamp));
    } catch (_) {
      /* the timer is still shown for this visit */
    }
  }

  function clearLock() {
    try {
      localStorage.removeItem(STORAGE.lock);
    } catch (_) {
      /* nothing to clear */
    }
  }

  /* ------------------------------------------------------------------ */
  /* session path — two circles of fifteen, or one passage of ten        */
  /* ------------------------------------------------------------------ */

  function buildPath(clips) {
    const full = clips.length >= FULL_SESSION;
    const cycles = full ? 2 : 1;
    const perCycle = full ? CYCLE_LENGTH : clips.length;
    const buckets = new Map(STAGE_ORDER.map((stage) => [stage, []]));
    shuffle(clips).forEach((clip) => buckets.get(stageKey(clip)).push(clip));
    buckets.forEach((bucket, stage) => buckets.set(stage, shuffle(bucket)));

    const result = [];
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      const counts = STAGE_ORDER.map((_, index) =>
        Math.round((STAGE_WEIGHTS[index] / CYCLE_LENGTH) * perCycle)
      );
      let allocated = counts.reduce((sum, value) => sum + value, 0);
      let guard = 0;
      while (allocated < perCycle && guard < 20) {
        const candidates = STAGE_ORDER.map((stage, index) => ({ stage, index })).filter(
          (entry) => buckets.get(entry.stage).length > counts[entry.index]
        );
        if (!candidates.length) break;
        counts[candidates[0].index] += 1;
        allocated += 1;
        guard += 1;
      }

      const cycleClips = [];
      STAGE_ORDER.forEach((stage, index) => {
        const bucket = buckets.get(stage);
        for (let take = 0; take < counts[index]; take += 1) {
          const clip = bucket.shift();
          if (clip) cycleClips.push(clip);
        }
      });

      if (cycleClips.length < perCycle) {
        for (const stage of STAGE_ORDER) {
          const bucket = buckets.get(stage);
          while (bucket.length && cycleClips.length < perCycle) {
            cycleClips.push(bucket.shift());
          }
        }
      }
      result.push(...cycleClips);
    }

    return result.filter(Boolean);
  }

  // The device class is decided once, exactly as player.js decides it: every
  // phone and tablet streams the 720p twin, every desktop the 1080p studio file.
  function isMobileDevice() {
    try {
      const ua = navigator.userAgent || '';
      if (/iphone|ipod|ipad|android|windows phone/i.test(ua)) return true;
      if (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) return true;
      return (
        window.matchMedia('(pointer: coarse)').matches &&
        window.matchMedia('(hover: none)').matches
      );
    } catch (_) {
      return false;
    }
  }

  // A phone streams size720 (~2.1 MB), so the opening frame is chosen by the
  // weight the device will really download. Only the five lightest shadow
  // scenes are candidates; on the current ten-scene catalog that is simply the
  // lightest one.
  const OPENING_MOBILE_MAX_BYTES = 2450000;
  const OPENING_LIGHT_COUNT = 5;

  function instantOpeningPool() {
    const pool = [];
    for (const clip of CLIPS) {
      if (!clip || !clip.id || clip.invalid) continue;
      if (!(clip.url720 || clip.url1080 || clip.url)) continue;
      if (stageKey(clip) !== 'shadow') continue;
      const weight = Number(clip.size720) || Number(clip.size);
      if (!Number.isFinite(weight) || weight <= 0) continue;
      if (weight > OPENING_MOBILE_MAX_BYTES) continue;
      pool.push({ clip, weight });
    }
    pool.sort((a, b) => a.weight - b.weight);
    return pool.slice(0, OPENING_LIGHT_COUNT);
  }

  // Pin the lightest 720p scene to path[0] so the first frame opens the instant
  // the entry gesture ends. The mist threshold and the anchored finale keep
  // their seats: only a free seat may trade places with the opening frame.
  function pinInstantOpeningClip(session) {
    if (!isMobileDevice() || !Array.isArray(session) || session.length < 2) return session;
    const pool = instantOpeningPool();
    if (!pool.length) return session;
    const indexOf = (clip) => session.findIndex((entry) => entry && entry.id === clip.id);
    for (const candidate of pool) {
      const at = indexOf(candidate.clip);
      if (at === 0) return session;
      if (at > 0 && at !== threshold && at !== session.length - 1) {
        const opening = session[0];
        session[0] = session[at];
        session[at] = opening;
        return session;
      }
    }
    // The light scene is not in this plan at all: replace the opening frame, so
    // the session keeps its length, its threshold fog and its finale.
    const absent = pool.find((candidate) => indexOf(candidate.clip) < 0);
    if (absent) session[0] = absent.clip;
    return session;
  }

  function ensureFogAtThreshold(session, index) {
    if (!session.length) return session;
    const at = Math.max(0, Math.min(index, session.length - 1));
    const currentRank = fogRank(session[at]);
    if (currentRank === 0) return session;
    const last = session.length - 1;
    let swapAt = -1;
    let bestRank = currentRank;
    const consider = (cursor) => {
      // The anchored finale keeps the last seat: the fog finds another scene.
      if (cursor === last && session[last] && session[last].is_finale === true) return;
      const rank = fogRank(session[cursor]);
      if (rank < 0 || (bestRank >= 0 && rank >= bestRank)) return;
      bestRank = rank;
      swapAt = cursor;
    };
    for (let cursor = at + 1; cursor < session.length; cursor += 1) consider(cursor);
    for (let cursor = 0; cursor < at; cursor += 1) consider(cursor);
    if (swapAt >= 0) {
      const swap = session[at];
      session[at] = session[swapAt];
      session[swapAt] = swap;
    }
    return session;
  }

  function ensureFinaleAtEnd(session) {
    if (!session || session.length < 2) return session;
    const last = session.length - 1;
    const finaleAt = session.findIndex((clip) => clip && clip.is_finale === true);
    if (finaleAt < 0 || finaleAt === last) return session;
    const swap = session[last];
    session[last] = session[finaleAt];
    session[finaleAt] = swap;
    return session;
  }

  function resetSession() {
    path = buildPath(CLIPS);
    const full = path.length >= FULL_SESSION;
    threshold = full ? 14 : Math.max(0, Math.min(4, path.length - 2));
    // The horizon and light close the passage, then the mist picks the forest.
    ensureFinaleAtEnd(path);
    ensureFogAtThreshold(path, threshold);
    // On a phone the lightest 720p frame opens the session, so the first image
    // is already buffered when the entry gesture ends.
    path = pinInstantOpeningClip(path);
    pos = 0;
    mistPending = false;
    mistUsed = false;
    thresholdPassed = false;
    metrics.holds = 0;
    metrics.holdTime = 0;
    metrics.quickSwipes = 0;
    metrics.dwell.length = 0;
    lastAdvanceAt = 0;
    shownAt = performance.now();
    if (player) Promise.resolve(player.warm(path[0])).catch(() => {});
  }

  /* ------------------------------------------------------------------ */
  /* language                                                            */
  /* ------------------------------------------------------------------ */

  // In a browser the central button offers the installation; once the app is
  // installed it is the only way in.
  function entryButtonLabel() {
    return standalone ? t('enter') : t('install');
  }

  function applyLanguage(next) {
    lang = next === 'ru' ? 'ru' : 'en';
    try {
      localStorage.setItem(STORAGE.lang, lang);
    } catch (_) {
      /* the choice still holds for this visit */
    }
    document.documentElement.lang = lang;
    document.title = t('title');

    if (dom.entryKicker) dom.entryKicker.textContent = t('entryKicker');
    if (dom.entryTitle) dom.entryTitle.textContent = t('entryTitle');
    if (dom.entrySub) dom.entrySub.textContent = t('entrySub');
    if (dom.enterBtn) dom.enterBtn.textContent = entryButtonLabel();
    if (dom.barrier) dom.barrier.textContent = t('barrier');
    if (dom.giftNote) dom.giftNote.textContent = t('giftNote');
    if (dom.installGuide) dom.installGuide.textContent = t('installGuide');
    if (dom.webContinue) dom.webContinue.textContent = t('webContinue');
    if (dom.finaleInstall) dom.finaleInstall.textContent = t('installFinale');
    if (dom.artNote) dom.artNote.textContent = t('archiveNote');
    if (dom.gift) dom.gift.textContent = t('gift');
    if (dom.saveLink) dom.saveLink.textContent = t('save');
    if (dom.closeLightbox) dom.closeLightbox.textContent = t('close');
    if (dom.preview) dom.preview.alt = t('archiveAlt');
    if (dom.doorNote) dom.doorNote.textContent = t('doorNote');
    if (dom.installedKicker) dom.installedKicker.textContent = 'Yoursanctuary';
    if (dom.installedTitle) dom.installedTitle.textContent = t('installedTitle');
    if (dom.installedSub) dom.installedSub.textContent = t('installedSub');
    if (dom.reopen && !dom.reopen.hidden) dom.reopen.textContent = t('reopen');

    document.querySelectorAll('.lang-switch-btn').forEach((button) => {
      button.classList.toggle('is-active', button.dataset.lang === lang);
    });

    updatePresence();
    updateCaption();
    if (finaleOpen) {
      dom.reflection.textContent = reflectionText();
      dom.artNote.textContent = t('archiveNote');
      tickLock();
    }
  }

  function updatePresence() {
    const now = new Date();
    const seed = now.getFullYear() * 53 + (now.getMonth() + 1) * 31 + now.getDate();
    const count = 96 + ((seed * 17 + now.getHours() * 7) % 240);
    const locale = lang === 'ru' ? 'ru-RU' : 'en-US';
    if (dom.presenceCount) dom.presenceCount.textContent = count.toLocaleString(locale);
    if (dom.presenceLabel) dom.presenceLabel.textContent = t('presence');
  }

  /* ------------------------------------------------------------------ */
  /* entry canvas — five quiet landscapes, never the same one twice      */
  /* ------------------------------------------------------------------ */

  function mulberry32(seed) {
    let value = seed >>> 0;
    return function random() {
      value += 0x6d2b79f5;
      let current = value;
      current = Math.imul(current ^ (current >>> 15), current | 1);
      current ^= current + Math.imul(current ^ (current >>> 7), current | 61);
      return ((current ^ (current >>> 14)) >>> 0) / 4294967296;
    };
  }

  function createEntryAnimator() {
    const canvas = dom.entryCanvas;
    if (!canvas) return { start() {}, stop() {} };
    const ctx = canvas.getContext('2d');
    const motifs = ['mountains', 'sea', 'forest', 'dunes', 'stars'];
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let raf = 0;
    let running = false;
    let startedAt = performance.now();
    let lastDraw = 0;
    let motif = 'mountains';
    let layout = null;

    function readHistory() {
      try {
        const raw = JSON.parse(localStorage.getItem(STORAGE.entryHistory) || '[]');
        return Array.isArray(raw) ? raw.filter((item) => motifs.includes(item)) : [];
      } catch (_) {
        return [];
      }
    }

    function chooseMotif() {
      const history = readHistory();
      const recent = history.slice(-5);
      const options = motifs.filter((item) => !recent.includes(item));
      const pool = options.length ? options : motifs;
      const chosen = pool[Math.floor(Math.random() * pool.length)];
      history.push(chosen);
      try {
        localStorage.setItem(STORAGE.entryHistory, JSON.stringify(history.slice(-5)));
      } catch (_) {
        /* the landscape still changes with every visit */
      }
      return chosen;
    }

    function resize() {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = Math.max(1, canvas.clientWidth || window.innerWidth);
      height = Math.max(1, canvas.clientHeight || window.innerHeight);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      buildLayout();
    }

    function buildLayout() {
      const random = mulberry32((Date.now() & 0xffff) + motif.length * 7919);
      if (motif === 'mountains') {
        layout = {
          ridges: [0, 1, 2, 3].map((index) => ({
            base: 0.5 + index * 0.075,
            amp: 0.075 - index * 0.012,
            freq: 1.1 + index * 0.35,
            phase: random() * Math.PI * 2,
            color: `rgba(${18 + index * 3},${22 + index * 3},${25 + index * 3},${
              0.62 + index * 0.11
            })`,
          })),
        };
      } else if (motif === 'sea') {
        layout = {
          waves: [0, 1, 2, 3, 4, 5].map((index) => ({
            base: 0.54 + index * 0.072,
            amp: 0.01 + index * 0.006,
            freq: 2 + index * 0.7,
            speed: 0.35 + index * 0.12,
            phase: random() * Math.PI * 2,
            alpha: 0.1 + index * 0.045,
          })),
        };
      } else if (motif === 'forest') {
        layout = {
          rows: [0, 1, 2].map((row) => {
            const count = 10 + row * 6;
            return {
              alpha: 0.26 + row * 0.28,
              width: 0.008 + row * 0.006,
              trunks: Array.from({ length: count }, () => ({
                x: random(),
                top: 0.06 + random() * (0.3 - row * 0.05),
                phase: random() * Math.PI * 2,
                lean: (random() - 0.5) * 0.02,
              })),
            };
          }),
        };
      } else if (motif === 'dunes') {
        layout = {
          ridges: [0, 1, 2, 3, 4].map((index) => ({
            base: 0.56 + index * 0.08,
            amp: 0.035 - index * 0.005,
            freq: 0.9 + index * 0.4,
            phase: random() * Math.PI * 2,
            color: `rgba(${34 + index * 12},${28 + index * 9},${22 + index * 6},${
              0.4 + index * 0.12
            })`,
          })),
        };
      } else {
        layout = {
          stars: Array.from({ length: 150 }, () => ({
            x: random(),
            y: random() * 0.78,
            r: 0.4 + random() * 1.5,
            phase: random() * Math.PI * 2,
            speed: 0.4 + random() * 1.6,
          })),
        };
      }
    }

    function paintSky(top, mid, bottom) {
      const sky = ctx.createLinearGradient(0, 0, 0, height);
      sky.addColorStop(0, top);
      sky.addColorStop(0.6, mid);
      sky.addColorStop(1, bottom);
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, width, height);
    }

    function paintGlow(x, y, radius, alpha) {
      const glow = ctx.createRadialGradient(x, y, 0, x, y, radius);
      glow.addColorStop(0, `rgba(214,199,178,${alpha})`);
      glow.addColorStop(0.42, `rgba(214,199,178,${alpha * 0.34})`);
      glow.addColorStop(1, 'rgba(214,199,178,0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, width, height);
    }

    function paintMist(y, heightBand, alpha) {
      const band = ctx.createLinearGradient(0, y, 0, y + heightBand);
      band.addColorStop(0, 'rgba(210,218,213,0)');
      band.addColorStop(0.48, `rgba(210,218,213,${alpha})`);
      band.addColorStop(1, 'rgba(210,218,213,0)');
      ctx.fillStyle = band;
      ctx.fillRect(0, y, width, heightBand);
    }

    function drawMountains(time) {
      paintSky('#090c0f', '#0b0e10', '#070709');
      paintGlow(width * 0.58, height * 0.36, width * 0.6, 0.16);
      const phase = (time / 16) * Math.PI * 2;
      layout.ridges.forEach((ridge, index) => {
        const drift = Math.sin(phase + ridge.phase) * width * 0.008 * (index + 1);
        ctx.beginPath();
        ctx.moveTo(-width * 0.1, height * 1.02);
        for (let x = -width * 0.1; x <= width * 1.1; x += width / 56) {
          const nx = x / width;
          const y =
            height * ridge.base +
            Math.sin(nx * ridge.freq * Math.PI * 2 + ridge.phase) * height * ridge.amp +
            Math.sin(nx * 7.3 + ridge.phase * 1.7) * height * 0.012;
          ctx.lineTo(x + drift, y);
        }
        ctx.lineTo(width * 1.1, height * 1.02);
        ctx.closePath();
        ctx.fillStyle = ridge.color;
        ctx.fill();
        if (index < 3) {
          paintMist(height * (ridge.base - 0.05), height * 0.18, 0.05);
        }
      });
      paintMist(height * 0.82, height * 0.2, 0.05);
    }

    function drawSea(time) {
      paintSky('#0a0d11', '#0c1114', '#070709');
      paintGlow(width * 0.68, height * 0.3, width * 0.52, 0.2);
      const sea = ctx.createLinearGradient(0, height * 0.5, 0, height);
      sea.addColorStop(0, 'rgba(16,24,28,0.9)');
      sea.addColorStop(1, 'rgba(7,7,9,1)');
      ctx.fillStyle = sea;
      ctx.fillRect(0, height * 0.5, width, height * 0.5);
      ctx.strokeStyle = 'rgba(214,199,178,0.18)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, height * 0.5);
      ctx.lineTo(width, height * 0.5);
      ctx.stroke();
      const phase = (time / 16) * Math.PI * 2;
      layout.waves.forEach((wave) => {
        ctx.beginPath();
        for (let x = -width * 0.05; x <= width * 1.05; x += width / 60) {
          const nx = x / width;
          const y =
            height * wave.base +
            Math.sin(nx * wave.freq * Math.PI * 2 + phase * wave.speed + wave.phase) *
              height * wave.amp;
          if (x <= -width * 0.05) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = `rgba(210,218,213,${wave.alpha})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      });
      for (let index = 0; index < 26; index += 1) {
        const nx = ((index * 37) % 100) / 100;
        const ny = 0.56 + (((index * 53) % 40) / 100) * 0.4;
        const flicker = 0.5 + 0.5 * Math.sin(phase * 1.4 + index);
        ctx.fillStyle = `rgba(245,245,240,${0.04 + flicker * 0.05})`;
        ctx.fillRect(nx * width, ny * height, width * 0.02, 1);
      }
      paintMist(height * 0.48, height * 0.16, 0.06);
    }

    function drawForest(time) {
      paintSky('#0a0d0c', '#0c100e', '#070709');
      paintGlow(width * 0.38, height * 0.3, width * 0.55, 0.12);
      paintMist(height * 0.36, height * 0.3, 0.09);
      const phase = (time / 16) * Math.PI * 2;
      layout.rows.forEach((row) => {
        row.trunks.forEach((trunk) => {
          const sway = Math.sin(phase + trunk.phase) * width * 0.003;
          const x = trunk.x * width + sway;
          const top = trunk.top * height;
          const trunkWidth = Math.max(2, row.width * width);
          ctx.fillStyle = `rgba(7,9,10,${row.alpha})`;
          ctx.beginPath();
          ctx.moveTo(x - trunkWidth * 0.5, height);
          ctx.lineTo(x - trunkWidth * 0.32 + trunk.lean * height, top);
          ctx.lineTo(x + trunkWidth * 0.32 + trunk.lean * height, top);
          ctx.lineTo(x + trunkWidth * 0.5, height);
          ctx.closePath();
          ctx.fill();
        });
        paintMist(height * 0.34, height * 0.34, 0.045);
      });
      paintMist(height * 0.86, height * 0.18, 0.06);
    }

    function drawDunes(time) {
      paintSky('#0d0c0a', '#14110d', '#070709');
      paintGlow(width * 0.32, height * 0.34, width * 0.62, 0.18);
      const phase = (time / 16) * Math.PI * 2;
      layout.ridges.forEach((ridge, index) => {
        const drift = Math.sin(phase + ridge.phase) * width * 0.006 * (index + 1);
        ctx.beginPath();
        ctx.moveTo(-width * 0.1, height * 1.02);
        for (let x = -width * 0.1; x <= width * 1.1; x += width / 40) {
          const nx = x / width;
          const y =
            height * ridge.base +
            Math.sin(nx * ridge.freq * Math.PI * 2 + ridge.phase) * height * ridge.amp;
          ctx.lineTo(x + drift, y);
        }
        ctx.lineTo(width * 1.1, height * 1.02);
        ctx.closePath();
        ctx.fillStyle = ridge.color;
        ctx.fill();
        ctx.strokeStyle = 'rgba(214,199,178,0.06)';
        ctx.lineWidth = 1;
        ctx.stroke();
      });
      paintMist(height * 0.5, height * 0.2, 0.04);
    }

    function drawStars(time) {
      paintSky('#06080c', '#0a0e13', '#070709');
      const band = ctx.createLinearGradient(0, height * 0.1, width, height * 0.72);
      band.addColorStop(0, 'rgba(210,218,213,0)');
      band.addColorStop(0.44, 'rgba(210,218,213,0.055)');
      band.addColorStop(0.56, 'rgba(214,199,178,0.04)');
      band.addColorStop(1, 'rgba(210,218,213,0)');
      ctx.fillStyle = band;
      ctx.fillRect(0, 0, width, height);
      const phase = (time / 16) * Math.PI * 2;
      layout.stars.forEach((star) => {
        const twinkle = 0.3 + 0.7 * (0.5 + 0.5 * Math.sin(phase * star.speed + star.phase));
        ctx.fillStyle = `rgba(245,245,240,${0.12 + twinkle * 0.5})`;
        ctx.beginPath();
        ctx.arc(star.x * width, star.y * height, star.r, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.beginPath();
      ctx.moveTo(0, height * 0.88);
      for (let x = 0; x <= width; x += width / 44) {
        const nx = x / width;
        ctx.lineTo(
          x,
          height * 0.86 +
            Math.sin(nx * 3.1 * Math.PI * 2 + 1.2) * height * 0.03 +
            Math.sin(nx * 11 + 0.4) * height * 0.012
        );
      }
      ctx.lineTo(width, height);
      ctx.lineTo(0, height);
      ctx.closePath();
      ctx.fillStyle = 'rgba(7,7,9,0.94)';
      ctx.fill();
    }

    function frame(now) {
      if (!running) return;
      if (!reduceMotion && now - lastDraw < 32) {
        raf = requestAnimationFrame(frame);
        return;
      }
      lastDraw = now;
      const time = reduceMotion ? 0 : ((now - startedAt) / 1000) % 16;
      ctx.clearRect(0, 0, width, height);
      if (motif === 'mountains') drawMountains(time);
      else if (motif === 'sea') drawSea(time);
      else if (motif === 'forest') drawForest(time);
      else if (motif === 'dunes') drawDunes(time);
      else drawStars(time);
      if (!reduceMotion) raf = requestAnimationFrame(frame);
    }

    function start() {
      if (running) return;
      running = true;
      if (!layout) motif = chooseMotif();
      resize();
      startedAt = performance.now();
      lastDraw = 0;
      if (reduceMotion) {
        lastDraw = performance.now();
        frame(performance.now());
      } else {
        raf = requestAnimationFrame(frame);
      }
    }

    function stop() {
      running = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    }

    window.addEventListener('resize', () => {
      if (running) resize();
    });

    return { start, stop, chooseMotif };
  }

  /* ------------------------------------------------------------------ */
  /* captions and progress                                               */
  /* ------------------------------------------------------------------ */

  function captionText(clip) {
    if (!clip) return '';
    if (lang === 'ru') return clip.caption_ru || clip.title_ru || clip.title || '';
    return clip.caption_en || clip.title || clip.caption_ru || '';
  }

  function updateCaption() {
    if (!dom.captionBody) return;
    const clip = path[pos];
    const text = captionText(clip);
    if (dom.captionBody.textContent !== text) dom.captionBody.textContent = text;
  }

  // Every new line starts from opacity 0 / blur 5 px. The reset itself must be
  // instant, so the transition is muted for the forced reflow and restored right
  // before the visible class lands: the 1900 ms cinematic reveal replays.
  function showCaption() {
    if (!dom.caption) return;
    dom.caption.classList.remove('is-visible');
    dom.caption.style.transition = 'none';
    void dom.caption.offsetWidth;
    dom.caption.style.transition = '';
    dom.caption.classList.add('is-visible');
  }

  function updateProgress() {
    if (!dom.progress) return;
    const total = Math.max(1, path.length);
    dom.progress.style.width = `${((pos + 1) / total) * 100}%`;
  }

  /* ------------------------------------------------------------------ */
  /* rendering the stream                                                */
  /* ------------------------------------------------------------------ */

  function renderFrame(options = {}) {
    const clip = path[pos];
    if (!clip) return null;
    shownAt = performance.now();
    updateCaption();
    updateProgress();
    let frameReady = null;
    if (player) {
      // show() is invoked synchronously on this tick, even when the previous
      // 320 ms crossfade is still running: the newest frame always wins, and a
      // refusing player never blocks the sound or the caption below.
      try {
        frameReady = Promise.resolve(
          player.show(clip, path[pos + 1] || null, { fromMist: Boolean(options.fromMist) })
        ).catch(() => {});
      } catch (_) {
        frameReady = null;
      }
    }
    // The sound and the words hand over on the same tick as the picture: a
    // swipe can never leave the old track playing under the new frame. Nothing
    // is preloaded in the background — the whole 4G channel belongs to video.
    if (audio) audio.playFor(clip, { index: pos, total: path.length });
    // The threshold frame opens inside its own fog: the canvas is painted
    // before the caption is allowed to appear, so nothing glows underneath.
    if (
      MIST_DELAY_MS === 0 &&
      pos === threshold &&
      !thresholdPassed &&
      !mistUsed &&
      isFogClip(clip) &&
      mist &&
      dom.mistCanvas
    ) {
      startMistScene();
    }
    showCaption();
    window.trackSanctuaryEvent &&
      window.trackSanctuaryEvent('scene', { index: pos, total: path.length });

    clearTimeout(finaleTimer);
    if (pos >= path.length - 1) {
      finaleTimer = setTimeout(() => {
        if (pos === path.length - 1 && !finaleOpen) openFinale();
      }, LAST_FRAME_FINALE_MS);
    }
    return frameReady;
  }

  function goTo(index, options = {}) {
    if (index < 0 || index >= path.length) return;
    const dwell = performance.now() - shownAt;
    if (dwell > 0 && dwell < 10 * 60 * 1000) metrics.dwell.push(dwell);
    pos = index;
    // A swipe out of the threshold frame must never leave the mist pending: the
    // clean-frame timer is disarmed here and any running fog is stopped, so a
    // stale flag can never swallow the next gesture.
    mistPending = false;
    if (index !== threshold && mist && mistBusy()) {
      mist.stop();
    }
    // No queue and no debounce: renderFrame() calls player.show() and
    // audio.playFor() for path[pos] right here, whatever state the previous
    // transition is in. A fast swipe always lands picture, sound and text on the
    // same frame.
    renderFrame(options);
  }

  function startMistScene() {
    if (!mist || !dom.mistCanvas || mistBusy()) return;
    mistUsed = true;
    clearTimeout(idleTimer);
    clearTimeout(holdTimer);
    if (player) player.setIdle(false);
    dom.stage.classList.remove('is-resting');
    dom.stage.classList.add('is-story-active');
    if (audio) audio.setStoryReveal(0);
    mist.init(dom.mistCanvas, dom.stage);
    mist.start({
      onPrime: () => {
        if (audio) {
          audio.primeAudioGesture();
          audio.enableSoundscape();
        }
      },
      onProgress: (percent) => {
        if (audio) audio.setStoryReveal(percent);
      },
      onCleared: () => {
        thresholdPassed = true;
        // Hold the clean frame for 1800 ms before the 950 ms transition: the
        // viewer must not be able to swipe over the silent integration.
        mistPending = true;
        if (audio) audio.setStoryReveal(null);
        dom.stage.classList.remove('is-story-active');
        window.trackSanctuaryEvent && window.trackSanctuaryEvent('mist_cleared');
        setTimeout(() => {
          mistPending = false;
          if (pos !== threshold) {
            restartIdle();
            return;
          }
          goTo(threshold + 1, { fromMist: true });
          hapticOnce('beat', [5, 80, 5], 3000);
          restartIdle();
        }, CLEAN_FRAME_MS);
      },
    });
  }

  /* ------------------------------------------------------------------ */
  /* navigation, hold, trickster                                         */
  /* ------------------------------------------------------------------ */

  function beginHold() {
    if (holdStartedAt) return;
    holdStartedAt = performance.now();
    metrics.holds += 1;
    dom.stage.classList.add('is-held');
    if (player) player.setHold(true);
    if (audio) audio.setHold(true);
    hapticOnce('hold', 5, 9000);
  }

  function endHold() {
    if (!holdStartedAt) return;
    metrics.holdTime += performance.now() - holdStartedAt;
    holdStartedAt = 0;
    dom.stage.classList.remove('is-held');
    if (player) player.setHold(false);
    if (audio) audio.setHold(false);
  }

  function restartIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!entered || finaleOpen || mistBusy() || mistPending) return;
      dom.stage.classList.add('is-resting');
      if (player) player.setIdle(true);
    }, IDLE_MS);
  }

  function wake() {
    dom.stage.classList.remove('is-resting');
    if (player) player.setIdle(false);
    restartIdle();
  }

  function triggerTrickster() {
    const now = performance.now();
    if (now - lastTricksterAt < 6000) return;
    lastTricksterAt = now;
    dom.stage.classList.add('is-trickster');
    haptic(4);
    if (audio) {
      audio.setHold(true);
      setTimeout(() => audio.setHold(false), 170);
    }
    setTimeout(() => dom.stage.classList.remove('is-trickster'), 820);
  }

  function softenNextFrame() {
    const next = path[pos + 1];
    if (!next) return;
    const heavy = stageKey(next) === 'shadow' || stageKey(next) === 'trickster_abyss';
    if (!heavy) return;
    const used = new Set(path.slice(0, pos + 1).map((clip) => clip.id));
    const calm = path.findIndex(
      (clip, index) =>
        index > pos + 1 &&
        stageKey(clip) === 'calm' &&
        (clip.soundCategory === 'water' || clip.soundCategory === 'fog') &&
        !used.has(clip.id)
    );
    if (calm > -1) {
      const swap = path[pos + 1];
      path[pos + 1] = path[calm];
      path[calm] = swap;
    }
  }

  function registerAdvance() {
    const now = performance.now();
    const gap = now - lastAdvanceAt;
    lastAdvanceAt = now;
    if (gap > 0 && gap < 1500) {
      metrics.quickSwipes += 1;
      triggerTrickster();
      softenNextFrame();
    }
  }

  function advance() {
    if (!entered || finaleOpen || mistBusy() || mistPending) return;
    wake();
    if (pos >= path.length - 1) {
      openFinale();
      return;
    }
    registerAdvance();
    goTo(pos + 1);
  }

  function retreat() {
    if (!entered || finaleOpen || mistBusy() || mistPending) return;
    if (pos <= 0) return;
    wake();
    goTo(pos - 1);
  }

  /* ------------------------------------------------------------------ */
  /* entry and stage events                                              */
  /* ------------------------------------------------------------------ */

  function enterSpace() {
    if (entered) return;
    entered = true;
    primeAudio();
    if (entryAnimator) entryAnimator.stop();
    dom.stage.hidden = false;
    // The stage stays veiled until the warmed frame is actually decoded, so a
    // slow first byte never turns the entry into a dark rectangle.
    dom.stage.style.opacity = '0';
    pos = 0;
    const firstFrame = renderFrame();
    // No background sweep of the audio library here or later: the first bed
    // streams on demand and every next bed waits for its swipe, so the video
    // download always owns the 4G channel.
    const reveal = () => {
      if (!entered) return;
      dom.stage.style.opacity = '1';
      dom.entry.classList.add('is-open');
      setTimeout(() => {
        dom.entry.hidden = true;
      }, 760);
    };
    const fallback = new Promise((resolve) => setTimeout(resolve, 900));
    Promise.race([Promise.resolve(firstFrame), fallback]).then(reveal);
    restartIdle();
    window.trackSanctuaryEvent && window.trackSanctuaryEvent('session_start');
  }

  function showInstallGuide() {
    if (!dom.installGuide) return;
    dom.installGuide.hidden = false;
    requestAnimationFrame(() => {
      if (dom.installGuide) dom.installGuide.classList.add('is-visible');
    });
  }

  function hideInstallGuide() {
    if (!dom.installGuide) return;
    dom.installGuide.classList.remove('is-visible');
    dom.installGuide.hidden = true;
  }

  function bindEntry() {
    if (standalone && dom.entry) dom.entry.classList.add('is-standalone');

    document.querySelectorAll('.lang-switch-btn').forEach((button) => {
      button.addEventListener('click', () => applyLanguage(button.dataset.lang));
    });

    if (dom.enterBtn) {
      dom.enterBtn.addEventListener('pointerdown', () => {
        primeAudio();
      });
      dom.enterBtn.addEventListener('click', () => {
        // The audio context is unlocked synchronously inside the gesture, before
        // any install dialog can take the user out of it.
        primeAudio();
        // In the installed app the button is the door.
        if (standalone) {
          enterSpace();
          return;
        }
        // In a browser the button offers the installation and never opens the
        // feed by itself. With a real prompt (Android Chrome, Edge, Samsung) the
        // prompt is called; without one (iPhone Safari, desktop Safari, Firefox)
        // the calm Home Screen instruction appears under the button.
        const decision = promptInstall();
        if (decision) {
          hideInstallGuide();
          decision.then(() => {}, () => {});
          return;
        }
        showInstallGuide();
      });
    }

    // The quiet second way in: the space still opens in a plain browser tab.
    if (dom.webContinue) {
      dom.webContinue.addEventListener('pointerdown', () => {
        primeAudio();
      });
      dom.webContinue.addEventListener('click', () => {
        primeAudio();
        hideInstallGuide();
        enterSpace();
      });
    }
  }

  function bindStage() {
    // One gesture at a time, owned by the stage. Touch screens use the native
    // touch events — the browser never cancels those mid-swipe the way it can
    // cancel a pointer gesture with pointercancel — and a mouse keeps
    // mousedown / mouseup with exactly the same geometry.
    let gesture = null;
    let lastTouchAt = 0;
    let stagePrimed = false;

    // The first touch or press on the stage unlocks the sound even when the
    // entry button was skipped: a restored session, a gift link, a back/forward
    // return. It runs synchronously inside the gesture, before any work.
    function primeStageAudio() {
      if (stagePrimed) return;
      stagePrimed = true;
      primeAudio();
    }

    function canStartGesture() {
      return entered && !finaleOpen && !mistBusy() && !mistPending;
    }

    function startGesture(x, y) {
      if (!canStartGesture()) return;
      gesture = { x, y, at: performance.now(), moved: false };
      wake();
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        if (gesture && !gesture.moved) beginHold();
      }, HOLD_DELAY_MS);
    }

    function moveGesture(x, y) {
      if (!gesture) return;
      if (Math.hypot(x - gesture.x, y - gesture.y) > 14) {
        gesture.moved = true;
        clearTimeout(holdTimer);
        if (holdStartedAt) endHold();
      }
    }

    function endGesture(x, y) {
      if (!gesture) return;
      clearTimeout(holdTimer);
      const state = gesture;
      gesture = null;
      if (holdStartedAt) {
        endHold();
        return;
      }
      const dx = x - state.x;
      const dy = y - state.y;
      const elapsed = performance.now() - state.at;
      const thresholdPx = Math.max(44, dom.stage.clientHeight * 0.06);
      if (Math.abs(dy) >= thresholdPx && Math.abs(dy) > Math.abs(dx) * 1.15 && elapsed < 1400) {
        if (dy < 0) advance();
        else retreat();
      }
    }

    function cancelGesture() {
      clearTimeout(holdTimer);
      gesture = null;
      if (holdStartedAt) endHold();
    }

    dom.stage.addEventListener(
      'touchstart',
      (event) => {
        lastTouchAt = performance.now();
        primeStageAudio();
        // A second finger abandons the swipe instead of fighting the first one.
        if (event.touches.length > 1) {
          cancelGesture();
          return;
        }
        const touch = event.touches[0];
        if (touch) startGesture(touch.clientX, touch.clientY);
      },
      { passive: true }
    );

    dom.stage.addEventListener(
      'touchmove',
      (event) => {
        const touch = event.touches[0];
        if (touch) moveGesture(touch.clientX, touch.clientY);
      },
      { passive: true }
    );

    dom.stage.addEventListener(
      'touchend',
      (event) => {
        const touch = event.changedTouches && event.changedTouches[0];
        if (!touch) {
          cancelGesture();
          return;
        }
        endGesture(touch.clientX, touch.clientY);
      },
      { passive: true }
    );

    dom.stage.addEventListener('touchcancel', cancelGesture, { passive: true });

    dom.stage.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      primeStageAudio();
      // Phones synthesise mouse events after a touch; a delayed synthetic
      // mouseup would otherwise arm the hold timer for a few milliseconds.
      if (performance.now() - lastTouchAt < 900) return;
      startGesture(event.clientX, event.clientY);
    });

    window.addEventListener('mousemove', (event) => moveGesture(event.clientX, event.clientY));

    window.addEventListener('mouseup', (event) => {
      if (!gesture) return;
      endGesture(event.clientX, event.clientY);
    });

    // A mouse gesture that leaves the window must not stay half-open.
    window.addEventListener('blur', cancelGesture);

    dom.stage.addEventListener(
      'wheel',
      (event) => {
        if (!entered || finaleOpen || mistBusy() || mistPending) return;
        event.preventDefault();
        const now = performance.now();
        if (now - wheelLockedAt < 520) return;
        wheelLockedAt = now;
        if (event.deltaY > 8) advance();
        else if (event.deltaY < -8) retreat();
      },
      { passive: false }
    );

    dom.stage.addEventListener('contextmenu', (event) => event.preventDefault());

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !dom.lightbox.hidden) {
        closeArtifact();
        return;
      }
      if (!entered || finaleOpen) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight' || event.key === ' ') {
        event.preventDefault();
        advance();
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
        event.preventDefault();
        retreat();
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* finale, door and archive card                                       */
  /* ------------------------------------------------------------------ */

  function computeReflectionKey(record) {
    if (!record) return 'even';
    const average =
      record.dwell && record.dwell.length
        ? record.dwell.reduce((sum, value) => sum + value, 0) / record.dwell.length
        : 4200;
    if (record.holds >= 2 || record.holdTime >= 3500) return 'held';
    if (record.quickSwipes >= 2 || average < 2000) return 'quick';
    return 'even';
  }

  function reflectionText() {
    const pack = (I18N[lang] || I18N.en).reflections || I18N.en.reflections;
    const variants = pack[reflectionKey] || pack.even;
    return variants[reflectionVariant % variants.length] || variants[0];
  }

  function makeArchiveNumber(seed) {
    const first = 100 + (seed % 900);
    const second = 10 + (Math.floor(seed / 97) % 90);
    return `P${first}-${second}`;
  }

  function drawSpacedText(context, text, x, y, spacing, align) {
    const characters = Array.from(text);
    const widths = characters.map((character) => context.measureText(character).width);
    const total = widths.reduce((sum, value) => sum + value, 0) + spacing * (characters.length - 1);
    let cursor = align === 'center' ? x - total / 2 : x;
    characters.forEach((character, index) => {
      context.fillText(character, cursor, y);
      cursor += widths[index] + spacing;
    });
    return total;
  }

  function buildArtifact(record, number) {
    const canvas = dom.artifactCanvas;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    const width = canvas.width;
    const height = canvas.height;
    const seedBase = `${number}|${record ? record.holds : 0}|${record ? record.quickSwipes : 0}|${
      record ? record.dwell.length : 0
    }`;
    let seed = 0;
    for (let index = 0; index < seedBase.length; index += 1) {
      seed = (seed * 31 + seedBase.charCodeAt(index)) >>> 0;
    }
    const random = mulberry32(seed || 1);

    const sky = context.createLinearGradient(0, 0, 0, height);
    sky.addColorStop(0, '#080a0d');
    sky.addColorStop(0.52, '#0c0f12');
    sky.addColorStop(1, '#070709');
    context.fillStyle = sky;
    context.fillRect(0, 0, width, height);

    const glow = context.createRadialGradient(
      width * (0.3 + random() * 0.4),
      height * (0.24 + random() * 0.14),
      0,
      width * 0.5,
      height * 0.34,
      width * 0.62
    );
    glow.addColorStop(0, 'rgba(214,199,178,0.2)');
    glow.addColorStop(0.45, 'rgba(214,199,178,0.06)');
    glow.addColorStop(1, 'rgba(214,199,178,0)');
    context.fillStyle = glow;
    context.fillRect(0, 0, width, height);

    // Delicate grain and a thin inner frame: the whole visual language of the
    // card now, without any landscape.
    for (let grain = 0; grain < 700; grain += 1) {
      context.fillStyle = `rgba(245,245,240,${0.012 + random() * 0.03})`;
      context.fillRect(random() * width, random() * height, 1, 1);
    }

    context.strokeStyle = 'rgba(214,199,178,0.18)';
    context.lineWidth = 1;
    context.strokeRect(18.5, 18.5, width - 37, height - 37);

    // Only two marks on the archive card: the name at the top, the personal
    // number at the bottom left. No mountains, no central caption, no date.
    context.fillStyle = 'rgba(214,199,178,0.82)';
    context.font = '300 10px "JetBrains Mono", monospace';
    context.textBaseline = 'middle';
    context.textAlign = 'left';
    drawSpacedText(context, 'YOURSANCTUARY', width / 2, 48, 3.6, 'center');

    context.fillStyle = 'rgba(214,199,178,0.8)';
    context.font = '300 13px "JetBrains Mono", monospace';
    context.textAlign = 'left';
    context.fillText(`№ ${number}`, 38, height - 44);

    dom.artifactBtn.setAttribute('aria-label', `${t('archiveAlt')} ${number}`);
  }

  function saveSessionRecord() {
    const record = {
      holds: metrics.holds,
      holdTime: metrics.holdTime,
      quickSwipes: metrics.quickSwipes,
      dwell: metrics.dwell.slice(-40),
      number: archiveNumber,
      key: reflectionKey,
      variant: reflectionVariant,
      at: Date.now(),
    };
    try {
      localStorage.setItem(STORAGE.lastSession, JSON.stringify(record));
    } catch (_) {
      /* the card still exists for this evening */
    }
    return record;
  }

  function restoreRecord() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE.lastSession) || 'null');
      if (!raw || typeof raw !== 'object') return null;
      return raw;
    } catch (_) {
      return null;
    }
  }

  function openFinale(options = {}) {
    if (finaleOpen) return;
    finaleOpen = true;
    entered = false;
    clearTimeout(idleTimer);
    clearTimeout(holdTimer);
    endHold();
    if (audio) audio.stop();
    if (player) player.pause();
    if (entryAnimator) entryAnimator.stop();
    dom.entry.hidden = true;

    const stored = options.restored ? restoreRecord() : null;
    const record = stored || saveSessionRecord();
    if (stored) {
      metrics.holds = stored.holds || 0;
      metrics.quickSwipes = stored.quickSwipes || 0;
      metrics.dwell.length = 0;
      (stored.dwell || []).forEach((value) => metrics.dwell.push(value));
      archiveNumber = stored.number || makeArchiveNumber(Date.now() >>> 0);
      reflectionKey = stored.key || computeReflectionKey(stored);
      reflectionVariant = stored.variant || 0;
    } else {
      reflectionKey = computeReflectionKey(record);
      reflectionVariant = Math.floor(Math.random() * 2);
      const seed = (Date.now() + metrics.holds * 137 + metrics.quickSwipes * 31) >>> 0;
      archiveNumber = makeArchiveNumber(seed);
      saveSessionRecord();
    }

    if (!options.restored) writeLock(Date.now() + SESSION_LOCK_MS);
    if (giftMode) clearLock();

    dom.reflection.textContent = reflectionText();
    dom.doorNote.textContent = t('doorNote');
    dom.artNote.textContent = t('archiveNote');
    dom.gift.textContent = t('gift');
    dom.finaleInstall.textContent = t('installFinale');
    dom.finaleInstall.hidden = !deferredPrompt || standalone;
    buildArtifact(record, archiveNumber);
    doorForceOpen = false;
    dom.reopen.hidden = true;
    dom.finale.hidden = false;
    requestAnimationFrame(() => dom.finale.classList.add('is-visible'));
    dom.finale.setAttribute('aria-hidden', 'false');
    startLockTicker();
    hapticOnce('beat', [5, 80, 5], 3000);
    window.trackSanctuaryEvent && window.trackSanctuaryEvent('finale');
  }

  function formatRemaining(milliseconds) {
    const total = Math.max(0, Math.floor(milliseconds / 1000));
    const hours = String(Math.floor(total / 3600)).padStart(2, '0');
    const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
    const seconds = String(total % 60).padStart(2, '0');
    return `${hours}:${minutes}:${seconds}`;
  }

  function startLockTicker() {
    clearInterval(lockInterval);
    tickLock();
    lockInterval = setInterval(tickLock, 1000);
  }

  function tickLock() {
    if (!dom.countdown) return;
    const remaining = doorForceOpen ? 0 : Math.max(0, readLock() - Date.now());
    dom.countdown.textContent = formatRemaining(remaining);
    if (remaining <= 0) {
      dom.doorNote.textContent = t('doorOpen');
      dom.reopen.hidden = false;
      dom.reopen.textContent = t('reopen');
    } else {
      dom.doorNote.textContent = t('doorNote');
      dom.reopen.hidden = true;
    }
  }

  function secretUnlock() {
    if (doorForceOpen) return;
    doorForceOpen = true;
    clearLock();
    hapticOnce('beat', [5, 80, 5], 3000);
    tickLock();
  }

  function closeArtifact() {
    dom.lightbox.classList.remove('is-visible');
    setTimeout(() => {
      dom.lightbox.hidden = true;
    }, 420);
  }

  function openArtifact() {
    if (!dom.artifactCanvas) return;
    const url = dom.artifactCanvas.toDataURL('image/png');
    dom.preview.src = url;
    dom.saveLink.href = url;
    dom.saveLink.download = `${t('saveName')}-${archiveNumber}.png`;
    dom.saveLink.textContent = t('save');
    dom.closeLightbox.textContent = t('close');
    dom.lightbox.hidden = false;
    requestAnimationFrame(() => dom.lightbox.classList.add('is-visible'));
  }

  function restartFromFinale() {
    clearLock();
    clearInterval(lockInterval);
    doorForceOpen = false;
    dom.finale.classList.remove('is-visible');
    setTimeout(() => {
      dom.finale.hidden = true;
    }, 700);
    dom.finale.setAttribute('aria-hidden', 'true');
    finaleOpen = false;
    entered = false;
    resetSession();
    // A restart must never inherit a half-faded stage from the finale entry.
    dom.stage.style.opacity = '1';
    dom.stage.hidden = true;
    dom.entry.hidden = false;
    dom.entry.classList.remove('is-open');
    if (entryAnimator) entryAnimator.start();
    updatePresence();
  }

  function shareGift() {
    const url = new URL('./?gift=1', window.location.href).href;
    const data = {
      title: 'Yoursanctuary',
      text: t('shareText'),
      url,
    };
    if (navigator.share) {
      navigator.share(data).catch(() => {});
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(url)
        .then(() => {
          dom.artNote.textContent = t('copied');
          setTimeout(() => {
            dom.artNote.textContent = t('archiveNote');
          }, 3200);
        })
        .catch(() => {});
    }
  }

  function bindFinale() {
    dom.artifactBtn.addEventListener('click', openArtifact);
    dom.closeLightbox.addEventListener('click', closeArtifact);
    dom.lightbox.addEventListener('click', (event) => {
      if (event.target === dom.lightbox) closeArtifact();
    });
    dom.gift.addEventListener('click', shareGift);
    dom.finaleInstall.addEventListener('click', () => promptInstall());
    dom.reopen.addEventListener('click', restartFromFinale);

    let secretStart = null;
    function cancelSecretSwipe() {
      secretStart = null;
      window.removeEventListener('pointerup', finishSecretSwipe);
      window.removeEventListener('pointercancel', cancelSecretSwipe);
    }
    function finishSecretSwipe(event) {
      window.removeEventListener('pointerup', finishSecretSwipe);
      window.removeEventListener('pointercancel', cancelSecretSwipe);
      if (!secretStart) return;
      const dx = event.clientX - secretStart.x;
      const dy = event.clientY - secretStart.y;
      secretStart = null;
      // One confident rightward swipe opens the door; the vertical scroll of
      // the finale stays untouched, and no pointer capture retargets the tap.
      if (dx > 64 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        secretUnlock();
      }
    }
    dom.finaleTime.addEventListener('pointerdown', (event) => {
      window.removeEventListener('pointerup', finishSecretSwipe);
      window.removeEventListener('pointercancel', cancelSecretSwipe);
      secretStart = { x: event.clientX, y: event.clientY };
      window.addEventListener('pointerup', finishSecretSwipe, { once: true });
      window.addEventListener('pointercancel', cancelSecretSwipe, { once: true });
    });

    let lastTimerTapAt = 0;
    const handleTimerTap = () => {
      const now = performance.now();
      if (now - lastTimerTapAt < 420) {
        lastTimerTapAt = 0;
        secretUnlock();
        return;
      }
      lastTimerTapAt = now;
    };
    dom.countdown.addEventListener('click', handleTimerTap);
    dom.countdown.addEventListener('dblclick', secretUnlock);

    document.addEventListener('visibilitychange', () => {
      if (document.hidden && audio) audio.stop(0.3);
      if (!document.hidden && entered && !finaleOpen) {
        if (player) player.setIdle(false);
        if (audio && path[pos]) {
          audio.playFor(path[pos], { index: pos, total: path.length });
        }
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* PWA                                                                 */
  /* ------------------------------------------------------------------ */

  function showInstalled() {
    if (!dom.installed) return;
    dom.installed.hidden = false;
    requestAnimationFrame(() => dom.installed.classList.add('is-visible'));
    setTimeout(() => {
      dom.installed.classList.remove('is-visible');
      setTimeout(() => {
        dom.installed.hidden = true;
      }, 800);
    }, 4200);
  }

  // Returns the user's install decision, or null when the browser offers no
  // install prompt at all (iPhone Safari, desktop Safari, Firefox). The entry
  // button uses the null to show the calm Home Screen instruction instead.
  function promptInstall() {
    if (!deferredPrompt) return null;
    const prompt = deferredPrompt;
    deferredPrompt = null;
    if (dom.finaleInstall) dom.finaleInstall.hidden = true;
    try {
      prompt.prompt();
    } catch (_) {
      return null;
    }
    return Promise.resolve(prompt.userChoice).catch(() => null);
  }

  function bindPwa() {
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      deferredPrompt = event;
      // A real prompt beats the written instruction.
      hideInstallGuide();
      if (dom.finaleInstall) dom.finaleInstall.hidden = false;
    });

    window.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      dom.finaleInstall.hidden = true;
      showInstalled();
    });

    if (dom.installed) {
      dom.installed.addEventListener('click', () => {
        dom.installed.classList.remove('is-visible');
        setTimeout(() => {
          dom.installed.hidden = true;
        }, 500);
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* deferred analytics and service worker                               */
  /* ------------------------------------------------------------------ */

  function bindDeferred() {
    window.trackSanctuaryEvent = function track(name, properties) {
      try {
        if (window.umami && typeof window.umami.track === 'function') {
          window.umami.track(name, properties || {});
        }
      } catch (_) {
        /* analytics never interrupts the space */
      }
    };

    window.addEventListener('load', () => {
      setTimeout(() => {
        if (document.querySelector('script[data-sanctuary-analytics]')) return;
        const script = document.createElement('script');
        script.async = true;
        script.src = 'https://cloud.umami.is/script.js';
        script.setAttribute('data-website-id', '98b1238a-4891-4ea4-b7ea-2b054f78a98d');
        script.setAttribute('data-sanctuary-analytics', '1');
        document.head.appendChild(script);
      }, 3000);

      setTimeout(() => {
        if ('serviceWorker' in navigator) {
          navigator.serviceWorker.register('./sw.js').catch(() => {});
        }
      }, 2000);
    });
  }

  /* ------------------------------------------------------------------ */
  /* boot                                                                */
  /* ------------------------------------------------------------------ */

  function boot() {
    resetSession();
    applyLanguage(lang);
    bindEntry();
    bindStage();
    bindFinale();
    bindPwa();
    bindDeferred();

    if (giftMode) {
      clearLock();
      dom.giftNote.hidden = false;
    }

    entryAnimator = createEntryAnimator();
    entryAnimator.start();

    const lockAt = readLock();
    if (!giftMode && lockAt > Date.now()) {
      setTimeout(() => {
        dom.entry.hidden = true;
        dom.stage.hidden = true;
        openFinale({ restored: true });
      }, 700);
    }
  }

  boot();
})();
