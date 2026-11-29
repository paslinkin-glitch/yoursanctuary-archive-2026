/**
 * Yoursanctuary — the music tissue.
 *
 * Pure Web Audio API: one AudioContext, one decoded-buffer cache and one
 * GainNode voice at a time. No <audio> tags, no createMediaElementSource, no
 * oscillators, no compressor and no background preloading of the next MP3.
 *
 * Thirteen clean velvet beds only — fog, water and rain. The low-frequency
 * `space-*` drones are gone, and a 95 Hz highpass sits between the bus and the
 * destination so a phone speaker never hums or booms. A track keeps breathing
 * across frames of the same sound category for at most five frames; a category
 * change (or the fifth frame) is a soft crossfade to MUSIC_GAIN 0.24. Every
 * previous voice is stopped and disconnected after its fade, so two beds can
 * never sound at once. iOS Safari is unlocked synchronously from the caller's
 * gesture.
 */
(() => {
  'use strict';

  const MUSIC_GAIN = 0.24;
  const HOLD_LEVEL = 0.45;
  const STORY_START_LEVEL = 0.45;
  const CROSSFADE_OUT = 0.8;
  const CROSSFADE_IN = 0.9;
  const RAMP = 0.3;
  const MAX_BUFFERS = 10;
  const SAME_CATEGORY_LIMIT = 5;
  const ANTI_REPEAT = 16;
  const FINALE_FACTORS = [0.82, 0.65, 0.48];
  const AUDIO_BASE = 'https://s3.twcstorage.ru/digital-sanctuary/audio/';

  const LIVE_AUDIO_TRACKS = [
    { id: 'fog-01', category: 'fog', url: `${AUDIO_BASE}fog-01.mp3` },
    { id: 'fog-02', category: 'fog', url: `${AUDIO_BASE}fog-02.mp3` },
    { id: 'fog-03', category: 'fog', url: `${AUDIO_BASE}fog-03.mp3` },
    { id: 'fog-04', category: 'fog', url: `${AUDIO_BASE}fog-04.mp3` },
    { id: 'fog-05', category: 'fog', url: `${AUDIO_BASE}fog-05.mp3` },
    { id: 'water-01', category: 'water', url: `${AUDIO_BASE}water-01.mp3` },
    { id: 'water-02', category: 'water', url: `${AUDIO_BASE}water-02.mp3` },
    { id: 'water-03', category: 'water', url: `${AUDIO_BASE}water-03.mp3` },
    { id: 'water-04', category: 'water', url: `${AUDIO_BASE}water-04.mp3` },
    { id: 'rain-01', category: 'rain', url: `${AUDIO_BASE}rain-01.mp3` },
    { id: 'rain-02', category: 'rain', url: `${AUDIO_BASE}rain-02.mp3` },
    { id: 'rain-03', category: 'rain', url: `${AUDIO_BASE}rain-03.mp3` },
    { id: 'rain-04', category: 'rain', url: `${AUDIO_BASE}rain-04.mp3` },
  ];

  // Fire crackle, voices, street noise and the low space drones are gone from
  // the pool. Older catalogs still name those textures, so every removed family
  // folds softly into the fog and water beds instead of falling silent — and
  // never back into a track that hums on a phone speaker.
  const TRACK_ALIASES = {
    'city-01': 'fog-01',
    'city-02': 'fog-02',
    'city-03': 'fog-03',
    'city-04': 'fog-04',
    'fire-01': 'fog-01',
    'fire-02': 'fog-02',
    'fire-03': 'fog-03',
    'people-01': 'water-01',
    'people-02': 'water-02',
    'people-03': 'water-03',
    'road-01': 'water-01',
    'road-02': 'water-02',
    'road-03': 'water-03',
    'road-04': 'water-04',
    'space-01': 'fog-05',
    'space-02': 'water-04',
    'space-03': 'fog-04',
    // Fourteen legacy identifiers folded onto real files of the same family,
    // so an older catalog can never open a frame in silence.
    'fog-06': 'fog-01',
    'fog-07': 'fog-02',
    'fog-08': 'fog-03',
    'fog-09': 'fog-04',
    'rain-05': 'rain-01',
    'rain-06': 'rain-02',
    'road-05': 'water-02',
    'road-06': 'water-03',
    'space-04': 'fog-02',
    'space-05': 'water-01',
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
  let highpass = null;
  let voice = null; // { source, gain, track }
  const activeVoices = [];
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
    // A studio highpass at 95 Hz: it cuts the rumble and the boom that a phone
    // speaker renders as a low hum, while every fog, water and rain bed keeps
    // its body. Q 0.7 keeps the slope gentle and free of resonance.
    highpass = ctx.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 95;
    highpass.Q.value = 0.7;
    bus.connect(highpass);
    highpass.connect(ctx.destination);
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
    let id = String(trackId || '');
    const seen = new Set();
    while (id && TRACK_ALIASES[id] && !seen.has(id)) {
      seen.add(id);
      id = TRACK_ALIASES[id];
    }
    return id;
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

  function retireVoice(entry, fade = CROSSFADE_OUT) {
    if (!entry) return;
    const index = activeVoices.indexOf(entry);
    if (index > -1) activeVoices.splice(index, 1);
    rampGain(entry.gain, 0, fade);
    setTimeout(() => {
      try {
        entry.source.stop();
      } catch (_) {
        /* already stopped */
      }
      try {
        entry.source.disconnect();
      } catch (_) {
        /* already disconnected */
      }
      try {
        entry.gain.disconnect();
      } catch (_) {
        /* already disconnected */
      }
    }, fade * 1000 + 120);
  }

  function retireAllVoices(fade = CROSSFADE_OUT) {
    activeVoices.slice().forEach((entry) => retireVoice(entry, fade));
  }

  async function startVoice(track) {
    if (!ctx || !track) return;
    const token = ++playToken;
    // Every voice already sounding starts its fade on this tick and is stopped
    // and disconnected for good when the fade ends. A fast swipe can therefore
    // never leave two beds playing under one frame.
    retireAllVoices(CROSSFADE_OUT);
    voice = null;
    currentCategory = '';

    let buffer = await loadBuffer(track);
    if (!buffer) {
      const fallback = TRACKS_BY_ID.get('fog-01');
      if (fallback && fallback.id !== track.id) buffer = await loadBuffer(fallback);
      if (!buffer) {
        const fallbackTwo = TRACKS_BY_ID.get('water-01');
        if (fallbackTwo && fallbackTwo.id !== track.id) buffer = await loadBuffer(fallbackTwo);
      }
    }
    // A newer request superseded this one while the MP3 was loading: the newer
    // voice is the only one allowed to exist.
    if (token !== playToken) return;
    if (!buffer || !ctx) return;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = 0.0001;
    source.connect(gain);
    gain.connect(bus);
    const entry = { source, gain, track };
    activeVoices.push(entry);
    voice = entry;
    currentCategory = track.category;
    framesOnTrack = 1;
    pushRecent(track.id);
    try {
      source.start(0);
    } catch (_) {
      retireVoice(entry, 0);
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

    // One category keeps one track for at most five frames: after that, or on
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
    voice = null;
    currentCategory = '';
    framesOnTrack = 0;
    retireAllVoices(fade);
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
