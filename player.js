/**
 * Yoursanctuary — the two-slot video stream.
 *
 * Exactly two <video> nodes live in .video-slots. This module owns both of
 * them: it picks the stream for the network, warms the first frame, runs the
 * 320 ms crossfade, the 950 ms exit from the interactive mist scene and the
 * programmatic 7 s loop. app.js never touches a <video> element; it only calls
 * warm() and show().
 *
 * No poster images, no Blob preloading, no CSS filters on the video nodes.
 * A frame is a live stream from its first visible moment.
 */
(() => {
  'use strict';

  const FADE_MS = 320;
  const MIST_FADE_MS = 950;
  const PREWARM_MS = 360;
  const READY_STEP_MS = 450;
  const READY_STEPS = 2;
  const LOOP_EDGE = 0.15;
  const LOOP_START = 0.04;
  const HOLD_RATE = 0.45;
  const IDLE_RATE = 0.82;
  const LOAD_TIMEOUT_MS = 4200;

  const videos = [
    document.getElementById('playerCurrent'),
    document.getElementById('playerNext'),
  ].filter(Boolean);

  if (videos.length < 2) {
    window.SanctuaryPlayer = {
      warm() {},
      show() {},
      setHold() {},
      setIdle() {},
      pause() {},
      get current() { return null; },
      isCellularOrConstrained: () => false,
    };
    return;
  }

  videos.forEach((video) => {
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    if ('disablePictureInPicture' in video) video.disablePictureInPicture = true;
    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('ended', onEnded);
    video.addEventListener('error', onVideoError);
  });

  let activeIndex = 0;
  let currentClip = null;
  let held = false;
  let idle = false;
  let sequence = 0;
  let showBusy = false;
  let prewarmTimer = 0;
  let fadeTimer = 0;

  function isCellularOrConstrained() {
    const connection =
      navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!connection) return false;
    if (connection.saveData) return true;
    const type = String(connection.type || '').toLowerCase();
    if (type === 'cellular') return true;
    const effective = String(connection.effectiveType || '').toLowerCase();
    return effective === 'slow-2g' || effective === '2g' || effective === '3g';
  }

  function sourceFor(clip) {
    if (!clip) return '';
    if (isCellularOrConstrained()) {
      return clip.url720 || clip.url1080 || clip.url || '';
    }
    return clip.url1080 || clip.url || clip.url720 || '';
  }

  function playRate() {
    if (held) return HOLD_RATE;
    if (idle) return IDLE_RATE;
    return 1;
  }

  function applyRate() {
    const rate = playRate();
    videos.forEach((video) => {
      try {
        video.playbackRate = rate;
      } catch (_) {
        /* Safari can refuse while metadata is absent; the next play fixes it. */
      }
    });
  }

  function waitFor(video, eventName, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        video.removeEventListener(eventName, onEvent);
        video.removeEventListener('error', onEvent);
        clearTimeout(timer);
        resolve(value);
      };
      const onEvent = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      video.addEventListener(eventName, onEvent, { once: true });
      video.addEventListener('error', onEvent, { once: true });
      if (video.readyState >= 2) finish(true);
    });
  }

  async function loadInto(video, clip, { autoplay, startAt } = {}) {
    const url = sourceFor(clip);
    if (!url) return false;

    const sameSource = video.dataset.src === url && video.dataset.clipId === clip.id;
    if (!sameSource) {
      video.dataset.src = url;
      video.dataset.clipId = clip.id;
      video.preload = 'auto';
      video.src = url;
      // load() is only ever called on an idle slot. The active slot is never
      // reset while it is streaming: that is what used to expose a black frame.
      video.load();
    }

    if (!sameSource || video.readyState < 1) {
      await waitFor(video, 'loadedmetadata', LOAD_TIMEOUT_MS);
    }

    if (startAt !== false) {
      try {
        if (video.readyState >= 1 && video.currentTime < 0.02) {
          video.currentTime = LOOP_START;
        }
      } catch (_) {
        /* metadata race is harmless */
      }
    }

    if (autoplay) {
      try {
        await video.play();
      } catch (_) {
        /* A muted inline video is allowed to autoplay everywhere; if the
           browser still refuses, the frame simply stays on its first image. */
      }
    }

    applyRate();
    return true;
  }

  async function warm(clip) {
    if (!clip || showBusy) return;
    if (currentClip && currentClip.id === clip.id) return;
    const slot = videos[1 - activeIndex];
    if (slot.dataset.clipId === clip.id && slot.dataset.src === sourceFor(clip)) return;
    await loadInto(slot, clip, { autoplay: false });
    // Decode the first frame, not just the metadata, so the entry screen hands
    // a visible image to the stage instead of a dark rectangle.
    await waitFor(slot, 'loadeddata', 2500);
    if (showBusy || slot === videos[activeIndex]) return;
    slot.classList.remove('is-current', 'is-outgoing');
    slot.pause();
    try {
      if (slot.currentTime < 0.02) slot.currentTime = LOOP_START;
    } catch (_) {
      /* the warm frame is still usable */
    }
  }

  function schedulePrewarm(nextClip, delay = PREWARM_MS) {
    clearTimeout(prewarmTimer);
    if (!nextClip) return;
    prewarmTimer = setTimeout(() => {
      warm(nextClip).catch(() => {});
    }, delay);
  }

  async function show(clip, nextClip, options = {}) {
    if (!clip) return;
    const fromMist = Boolean(options.fromMist);
    const fadeMs = fromMist ? MIST_FADE_MS : FADE_MS;

    if (currentClip && currentClip.id === clip.id && !options.force) {
      const live = videos[activeIndex];
      if (live && live.paused) live.play().catch(() => {});
      schedulePrewarm(nextClip);
      return;
    }

    const token = ++sequence;
    showBusy = true;
    try {
      const incomingIndex = 1 - activeIndex;
      const incoming = videos[incomingIndex];
      const outgoing = videos[activeIndex];

      incoming.classList.remove('is-current', 'is-outgoing');
      incoming.style.setProperty('--player-fade-ms', `${fadeMs}ms`);

      await loadInto(incoming, clip, { autoplay: true });
      if (token !== sequence) return;

      if (fromMist) {
        // The exit from the mist never uncovers a half-decoded frame: wait for
        // readyState >= 2 up to two short pauses of 450 ms.
        for (let step = 0; step < READY_STEPS; step += 1) {
          if (incoming.readyState >= 2) break;
          await new Promise((resolve) => setTimeout(resolve, READY_STEP_MS));
          if (token !== sequence) return;
        }
      }

      incoming.classList.add('is-current');
      outgoing.classList.remove('is-current');
      outgoing.classList.add('is-outgoing');

      activeIndex = incomingIndex;
      currentClip = clip;

      clearTimeout(fadeTimer);
      fadeTimer = setTimeout(() => {
        outgoing.classList.remove('is-outgoing');
        outgoing.pause();
      }, fadeMs + 60);

      schedulePrewarm(nextClip, Math.max(PREWARM_MS, fadeMs + 40));
    } finally {
      showBusy = false;
    }
  }

  function onTimeUpdate(event) {
    const video = event.currentTarget;
    if (video !== videos[activeIndex]) return;
    if (held) return;
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= LOOP_EDGE) return;
    if (video.currentTime >= duration - LOOP_EDGE) {
      try {
        video.currentTime = LOOP_START;
      } catch (_) {
        return;
      }
      video.play().catch(() => {});
    }
  }

  function onEnded(event) {
    const video = event.currentTarget;
    if (video !== videos[activeIndex]) return;
    try {
      video.currentTime = LOOP_START;
    } catch (_) {
      /* no metadata */
    }
    video.play().catch(() => {});
  }

  function onVideoError(event) {
    const video = event.currentTarget;
    const src = video.dataset.src || '';
    if (src.includes('mp4-1080') && video.dataset.retried !== '720') {
      const fallback = src.replace('mp4-1080', 'mp4-720');
      video.dataset.retried = '720';
      video.dataset.src = fallback;
      video.src = fallback;
      video.load();
      video.play().catch(() => {});
    }
  }

  function setHold(on) {
    held = Boolean(on);
    applyRate();
  }

  function setIdle(on) {
    idle = Boolean(on);
    applyRate();
  }

  function pause() {
    videos.forEach((video) => video.pause());
  }

  window.SanctuaryPlayer = {
    warm,
    show,
    setHold,
    setIdle,
    pause,
    sourceFor,
    isCellularOrConstrained,
    get current() {
      return currentClip;
    },
    get activeSlot() {
      return videos[activeIndex];
    },
  };
})();
