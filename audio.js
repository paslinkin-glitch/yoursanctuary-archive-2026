/**
 * Yoursanctuary — the music tissue, v10.
 *
 * The exact production engine from yoursanctuary.ru, restored:
 *
 *   - pure Web Audio API: one AudioContext, one decoded-buffer cache (10 beds)
 *     and one GainNode voice at a time. No <audio> tags, no oscillators, no
 *     streaming, no compressor in the path;
 *   - thirty real MP3 beds from the public S3 audio/ catalog (city 01-04,
 *     fire 01-03, fog 01-05, people 01-03, rain 01-04, road 01-04, space 01-03,
 *     water 01-04) plus fourteen legacy ids folded onto a real file of their
 *     own family;
 *   - NOTHING is preloaded in the background. The next bed is fetched only when
 *     the swipe actually needs it, so the whole 4G channel belongs to the
 *     <video> element that is on screen;
 *   - a swipe fades the old bed out over 60 ms, stops it, and starts the new one
 *     at offset 0.0 with a 120 ms ramp to MUSIC_GAIN (0.34 on desktop, 0.26 on
 *     phones and tablets, where a small speaker needs less drive);
 *   - anti-repeat over 16 frames, category families and a guaranteed fallback:
 *     a frame is never allowed to open in silence;
 *   - iOS Safari / installed PWA is unlocked synchronously inside the entry
 *     gesture and every mist touch: ctx.resume() plus a silent 1-sample buffer;
 *   - hold ducks to 45 % over 300 ms, the mist reveal opens 45 % -> 100 % over
 *     65 % of the cleared haze, and the last three frames sit at 0.82, 0.65 and
 *     0.48.
 */
(() => {
  'use strict';

  const MUSIC_GAIN_DESKTOP = 0.34;
  const MUSIC_GAIN_MOBILE = 0.26;
  const HOLD_LEVEL = 0.45;
  const STORY_START_LEVEL = 0.45;
  const STORY_OPEN_PERCENT = 65;
  // The exact production handoff: old bed gone in 60 ms, new bed in over 120 ms.
  const CROSSFADE_OUT = 0.06;
  const CROSSFADE_IN = 0.12;
  const HOLD_FADE = 0.3;
  const STOP_FADE = 0.4;
  const MAX_BUFFERS = 10;
  const ANTI_REPEAT = 16;
  const FINALE_FACTORS = [0.82, 0.65, 0.48];
  // The only public host that resolves is the S3 endpoint with the bucket in the
  // path; the beds live in the untouched production audio/ prefix.
  const AUDIO_BASE = 'https://s3.twcstorage.ru/digital-sanctuary/audio/';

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

  const MUSIC_GAIN = isMobileDevice() ? MUSIC_GAIN_MOBILE : MUSIC_GAIN_DESKTOP;

  // The live registry is the whole production S3 audio catalog — 30 unique MP3
  // files, checked one by one against the bucket. Every scene resolves to one of
  // them, so no frame can open in silence.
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

  // Fourteen legacy ids still named by videos-data.js (fog-06..09, rain-05..06,
  // road-05..06, space-04..05, water-05..08) have no MP3 in the bucket. Each one
  // folds onto a real file of its own family instead of a dead URL.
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

  const RELATED_CATEGORIES = {
    rain: ['water', 'fog', 'space'],
    water: ['rain', 'fog', 'space'],
    fire: ['city', 'space', 'road'],
    city: ['road', 'people', 'space'],
    road: ['city', 'space', 'people'],
    people: ['city', 'fog', 'road'],
    fog: ['space', 'people', 'rain'],
    space: ['fog', 'people', 'rain'],
  };

  const TRACKS_BY_ID = new Map(LIVE_AUDIO_TRACKS.map((track) => [track.id, track]));
  const recentLiveTrackIds = [];
  const playedLiveTrackIds = new Set();
  const audioBufferCache = new Map();
  let sound = null;
  let unlocked = false;

  function liveTrackIdFor(trackId) {
    const id = String(trackId || '');
    if (!id) return '';
    return TRACK_ALIASES[id] || id;
  }

  function unlockIosAudioContext(ctx) {
    if (!ctx) return;
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    try {
      const silent = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(ctx.destination);
      src.start(0);
    } catch (_) {
      /* the gesture still counts even if the silent pulse is refused */
    }
  }

  function activateAudioSession() {
    if (navigator.audioSession) {
      try {
        navigator.audioSession.type = 'playback';
      } catch (_) {
        /* iOS 16.4+ only; older Safari ignores it */
      }
    }
  }

  function ensureAudioContext() {
    if (sound && sound.ctx) {
      unlockIosAudioContext(sound.ctx);
      return sound;
    }
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return null;
    const ctx = new AudioCtor({ latencyHint: 'playback' });
    const masterGain = ctx.createGain();
    masterGain.gain.value = MUSIC_GAIN;
    masterGain.connect(ctx.destination);
    unlockIosAudioContext(ctx);
    sound = {
      ctx,
      masterGain,
      activeSource: null,
      activeGain: null,
      activeTrackId: null,
      activeTrack: null,
      held: false,
      storyFactor: 1,
      token: 0,
      index: 0,
      total: 0,
    };
    return sound;
  }

  function unlock() {
    activateAudioSession();
    const engine = ensureAudioContext();
    if (!engine) return false;
    unlockIosAudioContext(engine.ctx);
    unlocked = true;
    return true;
  }

  // Runs synchronously inside the entry gesture and every mist touch. Never
  // deferred to a promise, a rAF callback or a timer: iOS only honours resume()
  // while the gesture is still in scope.
  function primeAudioGesture() {
    activateAudioSession();
    const engine = ensureAudioContext();
    if (engine) unlockIosAudioContext(engine.ctx);
  }

  function enableSoundscape() {
    activateAudioSession();
    ensureAudioContext();
    // Deliberately no fetch() here: the first bed streams on demand with the
    // first frame, and nothing competes with the video download.
  }

  function finalDoorFade() {
    if (!sound || !sound.total) return 1;
    const fromEnd = sound.total - 1 - sound.index;
    if (fromEnd === 0) return 0.48;
    if (fromEnd === 1) return 0.65;
    if (fromEnd === 2) return 0.82;
    return 1;
  }

  function masterTarget() {
    return MUSIC_GAIN * (sound && sound.held ? HOLD_LEVEL : 1) * (sound ? sound.storyFactor : 1);
  }

  function applyMaster(seconds) {
    if (!sound || !sound.masterGain || !sound.ctx) return;
    const now = sound.ctx.currentTime;
    const target = Math.max(0.0001, masterTarget());
    try {
      sound.masterGain.gain.cancelScheduledValues(now);
      sound.masterGain.gain.setValueAtTime(sound.masterGain.gain.value, now);
      sound.masterGain.gain.linearRampToValueAtTime(target, now + Math.max(0.02, seconds));
    } catch (_) {
      sound.masterGain.gain.value = target;
    }
  }

  async function getTrackBuffer(track) {
    if (!track) return null;
    const engine = ensureAudioContext();
    if (!engine) return null;
    if (audioBufferCache.has(track.id)) {
      const cached = audioBufferCache.get(track.id);
      audioBufferCache.delete(track.id);
      audioBufferCache.set(track.id, cached);
      return cached;
    }
    const response = await fetch(track.url, { mode: 'cors', credentials: 'omit' });
    if (!response.ok) throw new Error(`audio fetch ${response.status}`);
    const data = await response.arrayBuffer();
    const buffer = await new Promise((resolve, reject) => {
      engine.ctx.decodeAudioData(data, resolve, reject);
    });
    audioBufferCache.set(track.id, buffer);
    while (audioBufferCache.size > MAX_BUFFERS) {
      const oldest = audioBufferCache.keys().next().value;
      audioBufferCache.delete(oldest);
    }
    return buffer;
  }

  function liveTracksForCategory(category) {
    return LIVE_AUDIO_TRACKS.filter((track) => track.category === category);
  }

  function chooseLiveTrack(clip) {
    const category = String((clip && clip.soundCategory) || 'fog').toLowerCase();
    const pools = [category, ...(RELATED_CATEGORIES[category] || [])];
    const candidates = [];
    for (const key of pools) {
      for (const track of liveTracksForCategory(key)) {
        if (!candidates.some((item) => item.id === track.id)) candidates.push(track);
      }
    }
    // The track named by the clip wins whenever it is still fresh; the aliased
    // legacy id resolves to a real file, so `preferred` is always a live URL.
    const preferredId = liveTrackIdFor(clip && clip.trackId);
    const preferred = TRACKS_BY_ID.get(preferredId) || null;
    // The family pool is the first choice, the whole registry the last resort —
    // a frame is never allowed to open in silence.
    const pool = candidates.length ? candidates : LIVE_AUDIO_TRACKS;
    const fresh = pool.filter(
      (track) => !recentLiveTrackIds.includes(track.id) && !playedLiveTrackIds.has(track.id)
    );
    const notRecent = pool.filter((track) => !recentLiveTrackIds.includes(track.id));
    const lastId = recentLiveTrackIds[recentLiveTrackIds.length - 1];
    const notLast = LIVE_AUDIO_TRACKS.filter((track) => track.id !== lastId);
    const chosen =
      (preferred && fresh.includes(preferred) ? preferred : null) ||
      fresh[0] ||
      notRecent[0] ||
      notLast[0] ||
      preferred ||
      LIVE_AUDIO_TRACKS[0];
    if (!chosen) return null;
    recentLiveTrackIds.push(chosen.id);
    // The production anti-repeat window: 16 frames.
    if (recentLiveTrackIds.length > ANTI_REPEAT) recentLiveTrackIds.shift();
    playedLiveTrackIds.add(chosen.id);
    return chosen;
  }

  function retireActive(now, fade) {
    if (!sound) return;
    const source = sound.activeSource;
    const gain = sound.activeGain;
    sound.activeSource = null;
    sound.activeGain = null;
    if (gain) {
      try {
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(gain.gain.value, now);
        gain.gain.linearRampToValueAtTime(0.0001, now + fade);
      } catch (_) {
        /* the voice is already gone */
      }
    }
    if (source) {
      try {
        source.stop(now + fade + 0.005);
      } catch (_) {
        /* already stopped */
      }
    }
  }

  // A swipe: the old bed leaves over 60 ms, the new one starts at 0.0 s and
  // ramps to its door level over 120 ms. Nothing else touches the graph.
  function switchSoundtrack(clip) {
    const chosen = chooseLiveTrack(clip);
    if (!chosen) return;
    const engine = ensureAudioContext();
    if (!engine) return;
    unlockIosAudioContext(engine.ctx);
    const token = ++engine.token;
    const now = engine.ctx.currentTime;
    retireActive(now, CROSSFADE_OUT);
    engine.activeTrackId = chosen.id;
    engine.activeTrack = chosen;

    getTrackBuffer(chosen)
      .then((buffer) => {
        if (!buffer || !sound || token !== sound.token) return;
        const ctx = sound.ctx;
        if (ctx.state !== 'running') ctx.resume().catch(() => {});
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.loop = true;
        const gain = ctx.createGain();
        const startAt = ctx.currentTime;
        gain.gain.setValueAtTime(0.0001, startAt);
        gain.gain.linearRampToValueAtTime(finalDoorFade(), startAt + CROSSFADE_IN);
        source.connect(gain);
        gain.connect(sound.masterGain);
        try {
          source.start(startAt);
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
        sound.activeSource = source;
        sound.activeGain = gain;
        // No background MP3 for the next frame here: the audio prefetch was
        // starving the video buffer on 4G, so the next bed is fetched only when
        // the swipe actually needs it.
      })
      .catch(() => {});
  }

  function playFor(clip, meta = {}) {
    if (!clip) return;
    const engine = ensureAudioContext();
    if (!engine) return;
    const index = Number(meta.index);
    const total = Number(meta.total);
    engine.index = Number.isFinite(index) ? index : 0;
    engine.total = Number.isFinite(total) ? total : 0;
    if (engine.ctx.state === 'suspended') engine.ctx.resume().catch(() => {});
    switchSoundtrack(clip);
  }

  function setHold(on) {
    if (!sound) return;
    sound.held = Boolean(on);
    applyMaster(HOLD_FADE);
  }

  function setStoryReveal(percent) {
    if (!sound) return;
    if (percent === null || percent === undefined) {
      sound.storyFactor = 1;
      applyMaster(0.35);
      return;
    }
    const ratio = Math.min(1, Math.max(0, Number(percent) / STORY_OPEN_PERCENT));
    // 0 % cleared is 45 % of the bed, 65 % cleared is the full bed; the sound
    // clears together with the haze.
    sound.storyFactor = STORY_START_LEVEL + (1 - STORY_START_LEVEL) * ratio;
    applyMaster(0.12);
  }

  function stop(fade = STOP_FADE) {
    if (!sound) return;
    sound.token += 1;
    sound.held = false;
    sound.storyFactor = 1;
    const now = sound.ctx.currentTime;
    retireActive(now, fade);
    sound.activeTrackId = null;
    sound.activeTrack = null;
    applyMaster(fade);
  }

  window.SanctuaryAudio = {
    unlock,
    primeAudioGesture,
    enableSoundscape,
    playFor,
    setHold,
    setStoryReveal,
    stop,
    liveTrackIdFor,
    isMobileDevice,
    get trackCount() {
      return LIVE_AUDIO_TRACKS.length;
    },
    get unlocked() {
      return unlocked;
    },
    get currentTrack() {
      return sound ? sound.activeTrackId : null;
    },
  };
})();
