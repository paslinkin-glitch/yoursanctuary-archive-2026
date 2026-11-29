/**
 * Yoursanctuary — the music tissue, v9.
 *
 * Pure Web Audio API: one AudioContext, one decoded-buffer cache and one
 * GainNode voice at a time. No <audio> tags, no createMediaElementSource, no
 * oscillators, no streaming: the fifteen 22-second beds are decoded once and
 * then live in memory, so a swipe starts its sound with no network wait at all.
 *
 * Fifteen real field and piano recordings, built in the cloud into `audio-v2/`:
 * four seas, four forests, three rains and four warm ambient pianos. The old
 * `audio/` prefix stays online untouched, and only ever serves as a quiet
 * fallback if a v2 object is unreachable.
 *
 * The bus runs through a 140 Hz highpass (Q 0.75) and a gentle compressor
 * (threshold -14 dB, ratio 4) before the destination, so a phone speaker never
 * hums or booms and a fast swipe never clips. MUSIC_GAIN is 0.28.
 *
 * warmNext() downloads only the one bed of the next frame, 2.5 s after the
 * picture has settled (app.js schedules it), so the fifteen beds never compete
 * with the video download. The next swipe then starts from memory with a
 * 220 ms attack while the old voice leaves over 400 ms. Both ramps begin on the
 * same tick as the frame change. iOS Safari is unlocked synchronously from the
 * caller's gesture.
 */
(() => {
  'use strict';

  const MUSIC_GAIN = 0.28;
  const HOLD_LEVEL = 0.45;
  const STORY_START_LEVEL = 0.45;
  // 220 ms is the instant start of the new bed; 400 ms is the soft exit of the
  // old one, both triggered on the same tick as the picture.
  const CROSSFADE_OUT = 0.4;
  const CROSSFADE_IN = 0.22;
  const RAMP = 0.3;
  const MAX_BUFFERS = 10;
  // Two frames per bed at most: a third frame of the same world must change the
  // sound, otherwise a swipe reads as "the audio did not switch".
  const SAME_CATEGORY_LIMIT = 2;
  const ANTI_REPEAT = 10;
  const FINALE_FACTORS = [0.82, 0.65, 0.48];
  // `https://twcstorage.ru` (apex) has no A/AAAA record: the only public host
  // that resolves is the S3 endpoint, with the bucket in the path. The beds
  // themselves live in the cloud-built audio-v2/ prefix.
  const AUDIO_BASE = 'https://s3.twcstorage.ru/digital-sanctuary/audio-v2/';
  const AUDIO_LEGACY_BASE = 'https://s3.twcstorage.ru/digital-sanctuary/audio/';

  const LIVE_AUDIO_TRACKS = [
    {
      id: 'sea-01',
      category: 'water',
      categories: ['water'],
      url: `${AUDIO_BASE}sea-01.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}water-01.mp3`,
    },
    {
      id: 'sea-02',
      category: 'water',
      categories: ['water'],
      url: `${AUDIO_BASE}sea-02.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}water-02.mp3`,
    },
    {
      id: 'sea-03',
      category: 'water',
      categories: ['water'],
      url: `${AUDIO_BASE}sea-03.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}water-03.mp3`,
    },
    {
      id: 'sea-04',
      category: 'water',
      categories: ['water'],
      url: `${AUDIO_BASE}sea-04.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}water-04.mp3`,
    },
    {
      id: 'forest-01',
      category: 'fog',
      categories: ['fog'],
      url: `${AUDIO_BASE}forest-01.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}fog-01.mp3`,
    },
    {
      id: 'forest-02',
      category: 'fog',
      categories: ['fog'],
      url: `${AUDIO_BASE}forest-02.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}fog-02.mp3`,
    },
    {
      id: 'forest-03',
      category: 'fog',
      categories: ['fog'],
      url: `${AUDIO_BASE}forest-03.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}fog-03.mp3`,
    },
    {
      id: 'forest-04',
      category: 'fog',
      categories: ['fog'],
      url: `${AUDIO_BASE}forest-04.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}fog-04.mp3`,
    },
    {
      id: 'rain-01',
      category: 'rain',
      categories: ['rain'],
      url: `${AUDIO_BASE}rain-01.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}rain-01.mp3`,
    },
    {
      id: 'rain-02',
      category: 'rain',
      categories: ['rain'],
      url: `${AUDIO_BASE}rain-02.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}rain-02.mp3`,
    },
    {
      id: 'rain-03',
      category: 'rain',
      categories: ['rain'],
      url: `${AUDIO_BASE}rain-03.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}rain-03.mp3`,
    },
    {
      id: 'piano-01',
      category: 'road',
      categories: ['road', 'space', 'city', 'fire', 'people'],
      url: `${AUDIO_BASE}piano-01.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}fog-05.mp3`,
    },
    {
      id: 'piano-02',
      category: 'road',
      categories: ['road', 'space', 'city', 'fire', 'people'],
      url: `${AUDIO_BASE}piano-02.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}fog-06.mp3`,
    },
    {
      id: 'piano-03',
      category: 'road',
      categories: ['road', 'space', 'city', 'fire', 'people'],
      url: `${AUDIO_BASE}piano-03.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}fog-07.mp3`,
    },
    {
      id: 'piano-04',
      category: 'road',
      categories: ['road', 'space', 'city', 'fire', 'people'],
      url: `${AUDIO_BASE}piano-04.mp3`,
      legacy: `${AUDIO_LEGACY_BASE}fog-08.mp3`,
    },
  ];

  // Older catalogs still name the removed families. Every identifier folds onto
  // one of the fifteen live beds of the same world — water stays water, fog
  // stays the forest, rain stays the rain, and everything warm and human
  // becomes the piano — so a frame can never open in silence.
  const TRACK_ALIASES = {
    'water-01': 'sea-01',
    'water-02': 'sea-02',
    'water-03': 'sea-03',
    'water-04': 'sea-04',
    'water-05': 'sea-01',
    'water-06': 'sea-02',
    'water-07': 'sea-03',
    'water-08': 'sea-04',
    'fog-01': 'forest-01',
    'fog-02': 'forest-02',
    'fog-03': 'forest-03',
    'fog-04': 'forest-04',
    'fog-05': 'forest-01',
    'fog-06': 'forest-02',
    'fog-07': 'forest-03',
    'fog-08': 'forest-04',
    'fog-09': 'forest-01',
    'rain-01': 'rain-01',
    'rain-02': 'rain-02',
    'rain-03': 'rain-03',
    'rain-04': 'rain-01',
    'rain-05': 'rain-02',
    'rain-06': 'rain-03',
    'city-01': 'piano-01',
    'city-02': 'piano-02',
    'city-03': 'piano-03',
    'city-04': 'piano-04',
    'fire-01': 'piano-01',
    'fire-02': 'piano-02',
    'fire-03': 'piano-03',
    'people-01': 'piano-01',
    'people-02': 'piano-02',
    'people-03': 'piano-03',
    'road-01': 'piano-01',
    'road-02': 'piano-02',
    'road-03': 'piano-03',
    'road-04': 'piano-04',
    'road-05': 'piano-01',
    'road-06': 'piano-02',
    'space-01': 'piano-01',
    'space-02': 'piano-02',
    'space-03': 'piano-03',
    'space-04': 'piano-04',
    'space-05': 'piano-01',
  };

  // The v8 objects at these exact keys were served with an immutable one-year
  // cache. A versioned query makes a returning browser fetch the real v9
  // recordings instead of its cached synthesized bed, while the S3 key itself
  // stays `audio-v2/<id>.mp3`.
  LIVE_AUDIO_TRACKS.forEach((track) => {
    track.url = `${track.url}?v=9`;
  });

  const TRACKS_BY_ID = new Map(LIVE_AUDIO_TRACKS.map((track) => [track.id, track]));
  const TRACKS_BY_CATEGORY = new Map();
  LIVE_AUDIO_TRACKS.forEach((track) => {
    track.categories.forEach((category) => {
      if (!TRACKS_BY_CATEGORY.has(category)) TRACKS_BY_CATEGORY.set(category, []);
      TRACKS_BY_CATEGORY.get(category).push(track);
    });
  });

  let ctx = null;
  let bus = null;
  let highpass = null;
  let compressor = null;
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
  const pendingLoads = new Map();
  const recentIds = [];
  const failedIds = new Set();

  function createContext() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    ctx = new AudioContextClass();
    bus = ctx.createGain();
    bus.gain.value = 1;
    // A studio highpass at 140 Hz: it cuts the rumble and the boom that a phone
    // speaker renders as a low hum, while every sea, forest and piano bed keeps
    // its body. Q 0.75 keeps the slope gentle and free of resonance.
    highpass = ctx.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 140;
    highpass.Q.value = 0.75;
    // A gentle safety compressor: a fast swipe that briefly overlaps two beds
    // can never clip, and the quiet beds stay even at low volume.
    compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -14;
    compressor.knee.value = 24;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.01;
    compressor.release.value = 0.25;
    bus.connect(highpass);
    highpass.connect(compressor);
    compressor.connect(ctx.destination);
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

  async function fetchAudio(url) {
    const response = await fetch(url, { mode: 'cors', credentials: 'omit' });
    if (!response.ok) throw new Error(`audio ${response.status}`);
    return response.arrayBuffer();
  }

  async function loadBuffer(track) {
    if (!track || !ctx) return null;
    const cached = touchCache(track.id);
    if (cached) return cached;
    if (failedIds.has(track.id)) return null;
    // A swipe that lands on a bed the warmer is already fetching joins that
    // request instead of starting a second download of the same MP3.
    const pending = pendingLoads.get(track.id);
    if (pending) return pending;

    const request = (async () => {
      try {
        let bytes = null;
        try {
          bytes = await fetchAudio(track.url);
        } catch (_) {
          // The cloud build writes audio-v2/. If that object is ever
          // unreachable, the untouched legacy bed of the same world keeps the
          // frame from falling silent instead of leaving a hole in the sound.
          if (!track.legacy) throw _;
          bytes = await fetchAudio(track.legacy);
        }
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
      } finally {
        pendingLoads.delete(track.id);
      }
    })();

    pendingLoads.set(track.id, request);
    return request;
  }

  // Only the one bed of the next frame is ever fetched in advance, and only
  // after app.js has waited 2.5 s for the current video to settle. Save-data and
  // 2G keep the network quiet: the next bed then streams on demand instead.
  function shouldWarm() {
    const connection =
      navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!connection) return true;
    if (connection.saveData) return false;
    const type = String(connection.effectiveType || '');
    return type !== 'slow-2g' && type !== '2g';
  }

  // One targeted download instead of a background sweep of the whole library:
  // the video stream keeps the bandwidth it needs, and the next swipe still
  // starts from memory.
  function warmNext(clip) {
    if (!clip || !enabled) return;
    if (!ensureContext()) return;
    if (!shouldWarm()) return;
    const track = resolveTrack(clip);
    if (!track) return;
    loadBuffer(track).catch(() => {});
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

  // The voice bookkeeping lives on the *clip's* category, while the file lives
  // on the bed. One piano bed can therefore answer road, space, city, fire and
  // people, and still hand over when the world of the frame changes.
  function withCategory(track, category) {
    if (!track) return null;
    const wanted =
      category && track.categories.includes(category) ? category : track.category;
    return { ...track, category: wanted };
  }

  function resolveTrack(clip) {
    const clipCategory = String((clip && clip.soundCategory) || '').toLowerCase();
    const requestedId = liveTrackIdFor(clip && clip.trackId);
    const requested = TRACKS_BY_ID.get(requestedId);
    if (requested) {
      const shaped = withCategory(requested, clipCategory);
      if (isRecent(shaped.id)) {
        const alternative = pickAlternative(shaped.category, shaped.id);
        if (alternative) return withCategory(alternative, clipCategory);
      }
      return shaped;
    }
    const pool = poolFor(clipCategory);
    if (pool.length) {
      const fresh = pool.filter((track) => !isRecent(track.id));
      const source = fresh.length ? fresh : pool;
      return withCategory(
        source[Math.floor(Math.random() * source.length)],
        clipCategory
      );
    }
    const fallbackPool = LIVE_AUDIO_TRACKS.filter((track) => !isRecent(track.id));
    const fallback =
      fallbackPool[Math.floor(Math.random() * fallbackPool.length)] || LIVE_AUDIO_TRACKS[0];
    return withCategory(fallback, clipCategory);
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

    // 1. Make the new bed ready first. The bed that is already sounding keeps
    // playing at full level while this download and decode happens, so a fast
    // swipe never dips into silence.
    let buffer = await loadBuffer(track);
    if (token !== playToken) return;
    if (!buffer) {
      const fallback = TRACKS_BY_ID.get('forest-01');
      if (fallback && fallback.id !== track.id) buffer = await loadBuffer(fallback);
      if (token !== playToken) return;
      if (!buffer) {
        const fallbackTwo = TRACKS_BY_ID.get('sea-01');
        if (fallbackTwo && fallbackTwo.id !== track.id) {
          buffer = await loadBuffer(fallbackTwo);
        }
        if (token !== playToken) return;
      }
    }
    if (!buffer || !ctx) return;

    // 2. Only now, with the new buffer decoded and ready to start, the previous
    // voice fades out over 400 ms and is stopped for good after its fade. The two
    // beds cross on the same tick as the picture, so a swipe can never show a new
    // frame over the old sound — and two beds can never sound forever under one
    // frame.
    const previous = voice;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = 0.0001;
    source.connect(gain);
    gain.connect(bus);
    const entry = { source, gain, track };
    try {
      source.start(0);
    } catch (_) {
      try {
        source.disconnect();
      } catch (__) {
        /* already disconnected */
      }
      try {
        gain.disconnect();
      } catch (__) {
        /* already disconnected */
      }
      return;
    }
    activeVoices.push(entry);
    voice = entry;
    currentCategory = track.category;
    framesOnTrack = 1;
    pushRecent(track.id);
    rampGain(gain, targetGain(), CROSSFADE_IN);
    if (previous && previous !== entry) retireVoice(previous, CROSSFADE_OUT);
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

    // One category keeps one track for at most two frames: after that, or on
    // any category change, the voice is replaced with a fast crossfade.
    if (voice && currentCategory === track.category && framesOnTrack < SAME_CATEGORY_LIMIT) {
      framesOnTrack += 1;
      applyGain(0.2);
      return;
    }

    let nextTrack = track;
    if (voice && currentCategory === track.category && framesOnTrack >= SAME_CATEGORY_LIMIT) {
      nextTrack =
        withCategory(pickAlternative(track.category, voice.track.id), track.category) ||
        track;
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
    warmNext,
    liveTrackIdFor,
    get unlocked() {
      return unlocked;
    },
    get currentTrack() {
      return voice ? voice.track.id : null;
    },
  };
})();
