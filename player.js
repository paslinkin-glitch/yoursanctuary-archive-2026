/* Yoursanctuary — SanctuaryPlayer (v10, production v140 mechanics restored).
 *
 * One small isolated video layer. It owns exactly two <video> elements and no
 * poster image: the stream itself is the picture, from the very first frame.
 *
 *   #playerCurrent (or #playerNext)  the frame on screen, z-index 2
 *   the other slot                   the frame warming up, z-index 1
 *
 * One show(clip, nextClip, opts) does:
 *   1. pick the source by device class and never by the current link: every
 *      phone / tablet gets the compact 720p twin (url720, 1.37-2.15 MB,
 *      720x1280) so a 4G session never stalls, every desktop gets the full
 *      1080p studio file (url1080). The level is decided once per device, so
 *      it cannot jump in the middle of a session;
 *   2. if the hidden slot already holds that source, promote it — the outgoing
 *      frame stays visible underneath while the new one breathes in over
 *      320 ms of pure opacity (no transform, filter or black curtain);
 *   3. otherwise load the source into the hidden slot, keep playing whatever is
 *      on screen, and swap the moment the new frame reports loadeddata/playing;
 *   4. once the visible clip really plays, fetch nextClip into the hidden slot
 *      after 360 ms, so a prewarm never steals the channel from the frame that
 *      is on screen.
 *
 * warm(clip) preloads the very first frame into #playerCurrent while the entry
 * screen is still up, so the swipe up opens a live picture, not a buffer.
 *
 * The mist handoff asks show() for fadeMs 950 / opts.fromMist and never reveals
 * a frame below readyState 2, re-checking twice at 450 ms.
 *
 * Public surface (window.SanctuaryPlayer):
 *   show(clip, nextClip, opts)  warm(clip)  setRate(rate)  setHold(on)
 *   setIdle(on)  pause()  resume()  duration()  snapshot()  destroy()
 *   sourceFor(clip)  isMobileDevice()  onLoop(clip)  init()
 */
(function () {
  'use strict';

  var LOOP_EDGE = 0.15;
  var LOOP_START = 0.04;
  var FADE_MS = 320;
  // The outgoing slot is released 40 ms after the 320 ms fade, so the next
  // frame starts warming ~300 ms earlier than it would after a long handoff.
  var HANDOFF_MS = FADE_MS + 40;
  // The mist story hands over with a silk 950 ms dissolve. Even there the new
  // frame is only promoted at readyState >= 2, re-checked at 450 and 900 ms.
  var MIST_FADE_MS = 950;
  var MIST_READY_MS = 450;
  var MIST_READY_STEPS = 2;
  var HOLD_RATE = 0.45;
  var IDLE_RATE = 0.82;

  var current = null;
  var next = null;
  var currentSrc = '';
  var nextSrc = '';
  var currentClip = null;
  var nextClip = null;
  var pending = null;
  var pendingSrc = '';
  var pendingFadeMs = FADE_MS;
  var activeFadeMs = FADE_MS;
  var currentFadeMs = FADE_MS;
  var currentShowPending = false;
  var rate = 1;
  var held = false;
  var idle = false;
  var ready = false;
  var destroyed = false;
  var warmTimer = 0;
  var handoffTimer = 0;
  var coldTimer = 0;
  var showWaiters = [];
  var mobile = detectMobile();

  var api = {
    ready: false,
    onLoop: null,
    show: show,
    warm: warm,
    setRate: setRate,
    setHold: setHold,
    setIdle: setIdle,
    pause: pause,
    resume: resume,
    duration: duration,
    snapshot: snapshot,
    destroy: destroy,
    init: init,
    sourceFor: sourceFor,
    isMobileDevice: detectMobile,
  };
  window.SanctuaryPlayer = api;

  // The device decides the level, once, for the whole session. navigator.
  // connection is deliberately not consulted: iOS Safari does not expose it,
  // and a phone that reports nothing was pulling the heavy 1080p file over 4G.
  function detectMobile() {
    try {
      var ua = navigator.userAgent || '';
      if (/iphone|ipod|ipad|android|windows phone/i.test(ua)) return true;
      // iPadOS reports itself as MacIntel, but only a touch screen has more
      // than one touch point.
      if (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) return true;
      // Any other phone or tablet that advertises a coarse, non-hovering
      // pointer gets the light stream as well. A desktop keeps the studio file.
      return (
        window.matchMedia('(pointer: coarse)').matches &&
        window.matchMedia('(hover: none)').matches
      );
    } catch (_) {
      return false;
    }
  }

  function levelOf(src) {
    // /mp4-720/, /mp4-720-4k/ and /mp4-720-px/ are all the light stream.
    return /\/mp4-720(?:-[a-z0-9]+)?\//.test(String(src || '')) ? '720' : '1080';
  }

  function sourceFor(clip) {
    if (!clip) return '';
    if (mobile) return clip.url720 || clip.url1080 || clip.url || '';
    return clip.url1080 || clip.url || clip.url720 || '';
  }

  function other(video) {
    if (!video) return null;
    return video === current ? next : current;
  }

  function prepare(video, src) {
    if (!video) return;
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.setAttribute('disablepictureinpicture', '');
    video.preload = 'auto';
    // Only a hidden slot is ever re-pointed. The active slot is never reset
    // while it is streaming: that is what used to expose a black frame.
    if (video.getAttribute('src') !== src) {
      video.setAttribute('src', src);
      try {
        video.load();
      } catch (_) {
        /* the slot still streams on its own */
      }
    }
  }

  function desiredRate() {
    if (held) return HOLD_RATE;
    if (idle) return IDLE_RATE;
    return rate;
  }

  function playVideo(video) {
    if (!video) return;
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    try {
      video.playbackRate = desiredRate();
    } catch (_) {
      /* Safari can refuse while metadata is absent; the next play fixes it. */
    }
    var promise = video.play();
    if (promise && typeof promise.catch === 'function') promise.catch(function () {});
  }

  function settleShow(value) {
    var waiters = showWaiters;
    showWaiters = [];
    waiters.forEach(function (resolve) {
      try {
        resolve(value);
      } catch (_) {
        /* a superseded caller is allowed to be gone */
      }
    });
  }

  function waitForShow(limitMs) {
    return new Promise(function (resolve) {
      var done = false;
      var timer = window.setTimeout(function () {
        if (done) return;
        done = true;
        resolve(false);
      }, limitMs);
      showWaiters.push(function (value) {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        resolve(value);
      });
    });
  }

  // Put `target` on screen: it fades in at z-index 2 while `outgoing` holds the
  // previous picture at z-index 1, and is paused only after the crossfade ends.
  // The fade length is per handoff via --player-fade-ms: 320 ms by default and
  // 950 ms for the mist story.
  function handOver(target, outgoing, fadeMs) {
    if (!target) return;
    var duration = Number(fadeMs);
    if (!isFinite(duration) || duration <= 0) duration = FADE_MS;
    activeFadeMs = duration;
    var fade = duration + 'ms';
    if (target.style) target.style.setProperty('--player-fade-ms', fade);
    if (outgoing && outgoing !== target && outgoing.style) {
      outgoing.style.setProperty('--player-fade-ms', fade);
    }
    if (outgoing && outgoing !== target) {
      var wasVisible = outgoing.classList.contains('is-current');
      outgoing.classList.remove('is-current');
      if (wasVisible && outgoing.readyState >= 2) outgoing.classList.add('is-outgoing');
      window.clearTimeout(handoffTimer);
      handoffTimer = window.setTimeout(function () {
        if (destroyed || outgoing === target) return;
        outgoing.classList.remove('is-outgoing');
        try {
          outgoing.pause();
        } catch (_) {
          /* already paused */
        }
      }, duration + 60);
    }
    target.classList.remove('is-outgoing');
    target.classList.add('is-current');
  }

  function scheduleWarmFollowing() {
    window.clearTimeout(warmTimer);
    // 360 ms after the frame on screen really plays. On a stalled link that
    // prewarm is a retry anyway; it must never compete with the visible clip.
    warmTimer = window.setTimeout(function () {
      if (!destroyed) warmFollowing();
    }, HANDOFF_MS);
  }

  // Promote a hidden slot that finished buffering into the visible position.
  function promotePending() {
    if (!pending || pending.readyState < 2 || destroyed) return;
    var target = pending;
    var outgoing = current;
    var fadeMs = pendingFadeMs;
    pending = null;
    pendingFadeMs = FADE_MS;
    current = target;
    next = outgoing;
    currentSrc = pendingSrc;
    pendingSrc = '';
    nextSrc = '';
    handOver(current, outgoing, fadeMs);
    playVideo(current);
    settleShow(true);
    scheduleWarmFollowing();
  }

  function bind(video) {
    if (!video || video.dataset.playerBound === '1') return;
    video.dataset.playerBound = '1';
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.setAttribute('disablepictureinpicture', '');

    var onReady = function () {
      if (destroyed) return;
      if (video === pending) {
        promotePending();
        return;
      }
      // The entry frame may finish buffering after the swipe up has already
      // asked for it. Reveal it the moment data is playable instead of
      // waiting for a second event and showing a black screen.
      if (video === current && currentShowPending && !video.classList.contains('is-current')) {
        currentShowPending = false;
        handOver(current, next, currentFadeMs);
        playVideo(current);
        settleShow(true);
        scheduleWarmFollowing();
      }
    };

    video.addEventListener('loadeddata', onReady);
    video.addEventListener('canplay', onReady);
    video.addEventListener('playing', function () {
      if (destroyed) return;
      if (video === pending) {
        promotePending();
        return;
      }
      if (video !== current) return;
      if (!video.classList.contains('is-current')) {
        currentShowPending = false;
        handOver(video, other(video), currentFadeMs);
        settleShow(true);
      }
      // The real start of playback resets the 360 ms prewarm clock.
      scheduleWarmFollowing();
    });
    video.addEventListener('timeupdate', function () {
      if (destroyed || video !== current || !currentClip) return;
      var total = video.duration;
      if (!isFinite(total) || total <= 0) return;
      if (video.currentTime < total - LOOP_EDGE) return;
      try {
        video.currentTime = LOOP_START;
      } catch (_) {
        return;
      }
      playVideo(video);
      if (typeof api.onLoop === 'function') {
        try {
          api.onLoop(currentClip);
        } catch (_) {
          /* analytics or a story hook must never break the loop */
        }
      }
    });
  }

  // The next frame is fetched only after the current one really plays, and only
  // into the slot that is not on screen any more.
  function warmFollowing() {
    if (pending || !nextClip || !next || next === current) return;
    if (next.classList.contains('is-outgoing')) {
      // The previous crossfade is still running; retry once it settles.
      window.clearTimeout(warmTimer);
      warmTimer = window.setTimeout(function () {
        if (!destroyed) warmFollowing();
      }, 120);
      return;
    }
    var src = sourceFor(nextClip);
    if (!src || nextSrc === src) return;
    nextSrc = src;
    next.classList.remove('is-current', 'is-outgoing');
    prepare(next, src);
  }

  function init() {
    if (ready) return api;
    var first = document.getElementById('playerCurrent');
    var second = document.getElementById('playerNext');
    if (!first || !second) return api;
    current = first;
    next = second;
    bind(current);
    bind(next);
    ready = true;
    api.ready = true;
    return api;
  }

  // Entry warm-up: the first frame is buffered in the visible slot itself,
  // before the visitor swipes up. Nothing is shown yet, so replacing src is
  // safe. The warmed file is the one the session will stream: 720p on phones
  // and tablets, 1080p on desktops.
  function warm(clip) {
    if (destroyed || !clip) return false;
    init();
    if (!current || !next) return false;
    var src = sourceFor(clip);
    if (!src) return false;
    if (currentSrc === src || nextSrc === src) return true;
    if (current.getAttribute('src') && current.readyState >= 2) return false;
    if (pending) return false;
    currentSrc = src;
    nextSrc = '';
    // The warmed frame is not on screen yet. Dropping the class here means the
    // ready handler can always reveal it later: if the entry gesture lands
    // before the first byte, the frame still fades in from opacity 0 instead of
    // sitting invisible behind an already-current class.
    current.classList.remove('is-current', 'is-outgoing');
    prepare(current, src);
    return true;
  }

  function show(clip, following, opts) {
    if (destroyed || !clip) return Promise.resolve(false);
    init();
    if (!current || !next) return Promise.resolve(false);
    if (showWaiters.length) settleShow(false);
    var options = opts || {};
    var fadeMs = Number(options.fadeMs);
    if (options.fromMist) fadeMs = MIST_FADE_MS;
    if (!isFinite(fadeMs) || fadeMs <= 0) fadeMs = FADE_MS;
    var src = sourceFor(clip);
    if (!src) return Promise.resolve(false);
    nextClip = following && following !== clip ? following : null;
    currentClip = clip;
    currentShowPending = false;

    // Already buffering or playing in the visible slot.
    if (currentSrc === src && current.getAttribute('src') === src) {
      currentFadeMs = fadeMs;
      currentShowPending = true;
      if (pending && pending !== current) {
        pending = null;
        pendingSrc = '';
        pendingFadeMs = FADE_MS;
      }
      if (current.readyState >= 2) {
        currentShowPending = false;
        handOver(current, next, fadeMs);
        playVideo(current);
        scheduleWarmFollowing();
        settleShow(true);
        return Promise.resolve(true);
      }
      // The slot is loading but not decodable yet. It must stay hidden until
      // loadeddata promotes it, otherwise a black frame could be revealed.
      current.classList.remove('is-current');
      return waitForShow(4000);
    }

    // The hidden slot already holds this frame: promote it, no second load().
    if (nextSrc === src && next.getAttribute('src') === src && next.readyState >= 2) {
      var outgoing = current;
      var target = next;
      current = target;
      next = outgoing;
      currentSrc = src;
      nextSrc = '';
      pending = null;
      pendingSrc = '';
      pendingFadeMs = FADE_MS;
      handOver(current, outgoing, fadeMs);
      playVideo(current);
      scheduleWarmFollowing();
      settleShow(true);
      return Promise.resolve(true);
    }

    // Cold frame: buffer it off screen while the outgoing one keeps playing.
    var slot = next;
    if (!slot || slot === current) return Promise.resolve(false);
    pending = slot;
    pendingSrc = src;
    pendingFadeMs = fadeMs;
    nextSrc = src;
    slot.classList.remove('is-current');
    if (slot.classList.contains('is-outgoing')) {
      // Still visible in the previous crossfade: never swap its src mid-fade.
      // The wait follows the current fade length (320 ms by default, the 950 ms
      // mist handoff otherwise), so a quick swipe during the fade cannot cut it
      // short.
      window.clearTimeout(coldTimer);
      coldTimer = window.setTimeout(function () {
        if (destroyed || pending !== slot) return;
        slot.classList.remove('is-outgoing');
        prepare(slot, src);
        if (slot.readyState >= 2) promotePending();
      }, Math.max(HANDOFF_MS, activeFadeMs + 60));
      return waitForShow(6000);
    }
    prepare(slot, src);
    if (slot.readyState >= 2) promotePending();
    if (fadeMs >= MIST_FADE_MS) {
      // The exit from the mist never uncovers a half-decoded frame: the new
      // frame is checked at 450 and 900 ms, and promotePending() itself still
      // requires readyState >= 2.
      [1, 2].forEach(function (step) {
        window.setTimeout(function () {
          if (step > MIST_READY_STEPS) return;
          if (!destroyed && pending === slot) promotePending();
        }, MIST_READY_MS * step);
      });
    }
    return waitForShow(6000);
  }

  function setRate(value) {
    var wanted = Number(value);
    if (!isFinite(wanted) || wanted <= 0) return;
    rate = wanted;
    if (current) current.playbackRate = desiredRate();
    if (next) next.playbackRate = desiredRate();
  }

  // app.js holds a frame at 45 % and rests it at 82 %; these wrappers keep the
  // same two intents on top of the single production rate.
  function setHold(on) {
    held = Boolean(on);
    if (current) current.playbackRate = desiredRate();
    if (next) next.playbackRate = desiredRate();
  }

  function setIdle(on) {
    idle = Boolean(on);
    if (current) current.playbackRate = desiredRate();
    if (next) next.playbackRate = desiredRate();
  }

  function pause() {
    if (current) {
      try {
        current.pause();
      } catch (_) {
        /* already paused */
      }
    }
    if (next) {
      try {
        next.pause();
      } catch (_) {
        /* already paused */
      }
    }
  }

  function resume() {
    if (current && !destroyed) playVideo(current);
  }

  function duration() {
    if (!current) return 0;
    var total = current.duration;
    return isFinite(total) && total > 0 ? total : 0;
  }

  function snapshot() {
    function read(video, src) {
      if (!video) return null;
      return {
        id: video.id,
        src: String(src || '').slice(-34),
        current: video.classList.contains('is-current'),
        outgoing: video.classList.contains('is-outgoing'),
        paused: video.paused,
        readyState: video.readyState,
        networkState: video.networkState,
        time: Math.round(video.currentTime * 100) / 100,
        opacity: Number(window.getComputedStyle(video).opacity),
      };
    }
    return {
      mobile: mobile,
      level: levelOf(currentSrc),
      rate: desiredRate(),
      clip: (currentClip && currentClip.id) || null,
      warmed: (nextClip && nextClip.id) || null,
      pending: pending ? pendingSrc.slice(-34) : '',
      current: read(current, currentSrc),
      next: read(next, nextSrc),
    };
  }

  function destroy() {
    destroyed = true;
    window.clearTimeout(warmTimer);
    window.clearTimeout(handoffTimer);
    window.clearTimeout(coldTimer);
    pause();
    settleShow(false);
    // No removeAttribute('src') and no load() here: even a teardown must never
    // reset a slot over an active download.
    [current, next].forEach(function (video) {
      if (!video) return;
      video.classList.remove('is-current', 'is-outgoing');
    });
    currentSrc = '';
    nextSrc = '';
    pending = null;
    pendingSrc = '';
    pendingFadeMs = FADE_MS;
    activeFadeMs = FADE_MS;
    currentFadeMs = FADE_MS;
    currentShowPending = false;
    currentClip = null;
    nextClip = null;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
