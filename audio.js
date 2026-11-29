/**
 * Yoursanctuary — the music tissue.
 *
 * Pure Web Audio API: one AudioContext, one decoded-buffer cache and one
 * GainNode voice at a time. No <audio> tags, no createMediaElementSource, no
 * oscillators, no compressor and no background preloading of the next MP3.
 *
 * A track keeps breathing across frames of the same sound category for at most
 * three frames; a category change (or the third frame) gets a 500 ms fade-out
 * and a 600 ms fade-in to MUSIC_GAIN. iOS Safari is unlocked synchronously from
 * the caller's gesture.
 */
(() => {
  'use strict';

  const MUSIC_GAIN = 0.34;
  const HOLD_LEVEL = 0.45;
  const STORY_START_LEVEL = 0.45;
  const CROSSFADE_OUT = 0.5;
  const CROSSFADE_IN = 0.6;
  const RAMP = 0.3;
  const MAX_BUFFERS = 10;
  const SAME_CATEGORY_LIMIT = 3;
  const ANTI_REPEAT = 16;
  const FINALE_FACTORS = [0.82, 0.65, 0.48];
  const AUDIO_BASE = 'https://s3.twcstorage.ru/digital-sanctuary/audio/';

  const LIVE_AUDIO_TRACKS = [
    { id: 'city-01', category: 'city', url: `${AUDIO_BASE}city-01.mp3` },
    { id: 'city-02', category: 'city', url: `${AUDIO_BASE}city-02.mp3` },
    { id: 'city-03', category: 'city', url: `${AUDIO_BASE}city-03.mp3` },
    { id: 'city-04', category: 'city', url: `${AUDIO_BASE}city-04.mp3` },
    { id: 'fire-01', category: 'fire', url: `${AUDIO_BASE}fire-01.mp3` },
    { id: 'fire-02', category: 'fire', url: `${AUDIO_BASE}fire-02.mp3` },
    { id: 'fire-03', category: 'fire', url: `${AUDIO_BASE}fire-03.mp3` },
    { id: 'fog-01', category: 'fog', url: `${AUDIO_BASE}fog-01.mp3` },
    { id: 'fog-02', category: 'fog', url: `${AUDIO_BASE}fog-02.mp3` },
    { id: 'fog-03', category: 'fog', url: `${AUDIO_BASE}fog-03.mp3` },
    { id: 'fog-04', category: 'fog', url: `${AUDIO_BASE}fog-04.mp3` },
    { id: 'fog-05', category: 'fog', url: `${AUDIO_BASE}fog-05.mp3` },
    { id: 'people-01', category: 'people', url: `${AUDIO_BASE}people-01.mp3` },
    { id: 'people-02', category: 'people', url: `${AUDIO_BASE}people-02.mp3` },
    { id: 'people-03', category: 'people', url: `${AUDIO_BASE}people-03.mp3` },
    { id: 'rain-01', category: 'rain', url: `${AUDIO_BASE}rain-01.mp3` },
    { id: 'rain-02', category: 'rain', url: `${AUDIO_BASE}rain-02.mp3` },
    { id: 'rain-03', category: 'rain', url: `${AUDIO_BASE}rain-03.mp3` },
    { id: 'rain-04', category: 'rain', url: `${AUDIO_BASE}rain-04.mp3` },
    { id: 'road-01', category: 'road', url: `${AUDIO_BASE}road-01.mp3` },
    { id: 'road-02', category: 'road', url: `${AUDIO_BASE}road-02.mp3` },
    { id: 'road-03', category: 'road', url: `${AUDIO_BASE}road-03.mp3` },
    { id: 'road-04', category: 'road', url: `${AUDIO_BASE}road-04.mp3` },
    { id: 'space-01', category: 'space', url: `${AUDIO_BASE}space-01.mp3` },
    { id: 'space-02', category: 'space', url: `${AUDIO_BASE}space-02.mp3` },
    { id: 'space-03', category: 'space', url: `${AUDIO_BASE}space-03.mp3` },
    { id: 'water-01', category: 'water', url: `${AUDIO_BASE}water-01.mp3` },
    { id: 'water-02', category: 'water', url: `${AUDIO_BASE}water-02.mp3` },
    { id: 'water-03', category: 'water', url: `${AUDIO_BASE}water-03.mp3` },
    { id: 'water-04', category: 'water', url: `${AUDIO_BASE}water-04.mp3` },
  ];

  // Fourteen legacy identifiers folded onto real files of the same family, so
  // an older catalog can never open a frame in silence.
  const TRACK_ALIASES = {
    'fog-06': 'fog-01',
    'fog-07': 'fog-02',
    'fog-08': 'fog-03',
    'fog-09': 'fog-04',
    'rain-05': 'rain-01',
    'rain-06': 'rain-02',
    'road-05': 'road-01',
    'road-06': 'road-02',
    'space-04': 'space-01',
    'space-05': 'space-02',
    'water-05': 'water-01',
    'water-06': 'water-02',
    'water-07': 'water-03',
    'water-08': 'water-04',
  };

  const TRACKS_BY_ID = new Map(LIVE_AUDIO_TRACKS.map((track) => [track.id, track]));
  const TRACKS_BY_CATEGORY = new Map();
  LIVE_AUDIO_TRACKS.forEach((track) => {
    if (!TRACKS_BY_CATEGORY.has(track.category)) TRACKS_BY_CATEGORY.set(track.category, []);
    TRACKS_BY_CATEGORY.get(track.category).push(track);
  });

  let ctx = null;
  let bus = null;
  let voice = null; // { source, gain, track }
  let currentCategory = '';
  let framesOnTrack = 0;
  let holdFactor = 1;
  let storyFactor = 1;
  let finaleFactor = 1;
  let enabled = false;
  let unlocked = false;
  let playToken = 0;
  const bufferCache = new Map();
  const recentIds = [];
  const failedIds = new Set();

  function createContext() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    ctx = new AudioContextClass();
    bus = ctx.createGain();
    bus.gain.value = 1;
    bus.connect(ctx.destination);
    return ctx;
  }

  function ensureContext() {
    if (!ctx) createContext();
    return ctx;
  }

  function silentPulse() {
    if (!ctx) return;
    try {
      const buffer = ctx.createBuffer(1, 1, ctx.sampleRate || 44100);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(0);
      source.stop(0);
    } catch (_) {
      /* the gesture is still a gesture even if this pulse is refused */
    }
  }

  function primeAudioGesture() {
    ensureContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    silentPulse();
  }

  function unlock() {
    ensureContext();
    if (!ctx) return false;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    silentPulse();
    unlocked = true;
    return true;
  }

  function enableSoundscape() {
    enabled = true;
    ensureContext();
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  }

  function disableSoundscape() {
    enabled = false;
  }

  function targetGain() {
    return MUSIC_GAIN * holdFactor * storyFactor * finaleFactor;
  }

  function rampGain(gainNode, value, seconds) {
    if (!ctx || !gainNode) return;
    const now = ctx.currentTime;
    const safeValue = Math.max(0.0001, value);
    try {
      gainNode.gain.cancelScheduledValues(now);
      gainNode.gain.setValueAtTime(Math.max(0.0001, gainNode.gain.value), now);
      gainNode.gain.linearRampToValueAtTime(safeValue, now + Math.max(0.02, seconds));
    } catch (_) {
      gainNode.gain.value = safeValue;
    }
  }

  function applyGain(seconds = 0.25) {
    if (!voice) return;
    rampGain(voice.gain, targetGain(), seconds);
  }

  function touchCache(id) {
    if (!bufferCache.has(id)) return null;
    const value = bufferCache.get(id);
    bufferCache.delete(id);
    bufferCache.set(id, value);
    return value;
  }

  async function loadBuffer(track) {
    if (!track || !ctx) return null;
    const cached = touchCache(track.id);
    if (cached) return cached;
    if (failedIds.has(track.id)) return null;
    try {
      const response = await fetch(track.url, { mode: 'cors', credentials: 'omit' });
      if (!response.ok) throw new Error(`audio ${response.status}`);
      const bytes = await response.arrayBuffer();
      const buffer = await ctx.decodeAudioData(bytes);
      bufferCache.set(track.id, buffer);
      while (bufferCache.size > MAX_BUFFERS) {
        const oldest = bufferCache.keys().next().value;
        bufferCache.delete(oldest);
      }
      return buffer;
    } catch (_) {
      failedIds.add(track.id);
      return null;
    }
  }

  function liveTrackIdFor(trackId) {
    const id = String(trackId || '');
    if (!id) return '';
    return TRACK_ALIASES[id] || id;
  }

  function isRecent(id) {
    return recentIds.includes(id);
  }

  function pushRecent(id) {
    recentIds.push(id);
    while (recentIds.length > ANTI_REPEAT) recentIds.shift();
  }

  function poolFor(category) {
    return TRACKS_BY_CATEGORY.get(category) || [];
  }

  function pickAlternative(category, currentId) {
    const pool = poolFor(category).filter((track) => track.id !== currentId);
    if (!pool.length) return null;
    const fresh = pool.filter((track) => !isRecent(track.id));
    const source = fresh.length ? fresh : pool;
    return source[Math.floor(Math.random() * source.length)];
  }

  function resolveTrack(clip) {
    const requestedId = liveTrackIdFor(clip && clip.trackId);
    const requested = TRACKS_BY_ID.get(requestedId);
    if (requested) {
      if (isRecent(requested.id)) {
        const alternative = pickAlternative(requested.category, requested.id);
        if (alternative) return alternative;
      }
      return requested;
    }
    const category = String((clip && clip.soundCategory) || '').toLowerCase();
    const pool = poolFor(category);
    if (pool.length) {
      const fresh = pool.filter((track) => !isRecent(track.id));
      const source = fresh.length ? fresh : pool;
      return source[Math.floor(Math.random() * source.length)];
    }
    const fallbackPool = LIVE_AUDIO_TRACKS.filter((track) => !isRecent(track.id));
    return fallbackPool[Math.floor(Math.random() * fallbackPool.length)] || LIVE_AUDIO_TRACKS[0];
  }

  function factorFor(index, total) {
    if (!Number.isFinite(index) || !Number.isFinite(total) || total <= 0) return 1;
    const finalStart = Math.max(0, total - FINALE_FACTORS.length);
    if (index < finalStart) return 1;
    return FINALE_FACTORS[index - finalStart] || 1;
  }

  async function startVoice(track) {
    if (!ctx || !track) return;
    const token = ++playToken;
    const previous = voice;
    if (previous) {
      rampGain(previous.gain, 0, CROSSFADE_OUT);
      const previousVoice = previous;
      setTimeout(() => {
        try {
          previousVoice.source.stop();
        } catch (_) {
          /* already stopped */
        }
        try {
          previousVoice.gain.disconnect();
        } catch (_) {
          /* already disconnected */
        }
      }, CROSSFADE_OUT * 1000 + 120);
    }

    let buffer = await loadBuffer(track);
    if (!buffer) {
      const fallback = TRACKS_BY_ID.get('fog-01');
      if (fallback && fallback.id !== track.id) buffer = await loadBuffer(fallback);
      if (!buffer) {
        const fallbackTwo = TRACKS_BY_ID.get('water-01');
        if (fallbackTwo && fallbackTwo.id !== track.id) buffer = await loadBuffer(fallbackTwo);
      }
    }
    if (token !== playToken) return;
    if (!buffer || !ctx) return;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = 0.0001;
    source.connect(gain);
    gain.connect(bus);
    voice = { source, gain, track };
    currentCategory = track.category;
    framesOnTrack = 1;
    pushRecent(track.id);
    try {
      source.start(0);
    } catch (_) {
      return;
    }
    rampGain(gain, targetGain(), CROSSFADE_IN);
  }

  function playFor(clip, meta = {}) {
    if (!enabled || !clip) return;
    if (!ensureContext()) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const track = resolveTrack(clip);
    if (!track) return;

    const index = Number(meta.index);
    const total = Number(meta.total);
    finaleFactor = factorFor(Number.isFinite(index) ? index : 0, Number.isFinite(total) ? total : 30);

    // One category keeps one track for at most three frames: after that, or on
    // any category change, the voice is replaced with a soft crossfade.
    if (voice && currentCategory === track.category && framesOnTrack < SAME_CATEGORY_LIMIT) {
      framesOnTrack += 1;
      applyGain(0.2);
      return;
    }

    let nextTrack = track;
    if (voice && currentCategory === track.category && framesOnTrack >= SAME_CATEGORY_LIMIT) {
      nextTrack = pickAlternative(track.category, voice.track.id) || track;
    }
    startVoice(nextTrack).catch(() => {});
  }

  function setHold(on) {
    holdFactor = on ? HOLD_LEVEL : 1;
    applyGain(RAMP);
  }

  function setStoryReveal(percent) {
    if (percent === null || percent === undefined) {
      storyFactor = 1;
      applyGain(0.5);
      return;
    }
    const ratio = Math.min(1, Math.max(0, Number(percent) / 65));
    storyFactor = STORY_START_LEVEL + (1 - STORY_START_LEVEL) * ratio;
    applyGain(0.12);
  }

  function stop(fade = CROSSFADE_OUT) {
    playToken += 1;
    if (!voice) return;
    const previousVoice = voice;
    voice = null;
    currentCategory = '';
    framesOnTrack = 0;
    rampGain(previousVoice.gain, 0, fade);
    setTimeout(() => {
      try {
        previousVoice.source.stop();
      } catch (_) {
        /* already stopped */
      }
      try {
        previousVoice.gain.disconnect();
      } catch (_) {
        /* already disconnected */
      }
    }, fade * 1000 + 120);
  }

  window.SanctuaryAudio = {
    unlock,
    primeAudioGesture,
    enableSoundscape,
    disableSoundscape,
    playFor,
    setHold,
    setStoryReveal,
    stop,
    liveTrackIdFor,
    get unlocked() {
      return unlocked;
    },
    get currentTrack() {
      return voice ? voice.track.id : null;
    },
  };
})();
