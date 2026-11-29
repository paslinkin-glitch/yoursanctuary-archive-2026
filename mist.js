/**
 * Yoursanctuary — the volumetric mist scene.
 *
 * Three drifting fog layers (14 + 15 + 12 soft puffs) live on one canvas above
 * the live video. The fog is light and translucent pure white: the threshold
 * frame opens already inside it, painted synchronously before the next
 * requestAnimationFrame, and the trees stay readable through it from the first
 * second. A wide 80–95 px brush erases it through destination-out, and a soft
 * 180 ms hold expands the clearing so even a still finger reaches the 65 %
 * threshold. The scene never touches player.js: app.js receives progress, a
 * gesture unlock hook and a single onCleared callback.
 */
(() => {
  'use strict';

  const LAYER_SPECS = [
    { count: 14, period: 19, drift: 12, alpha: 0.11, tint: [255, 255, 255], seed: 0x1a2b3c },
    { count: 15, period: 25, drift: 20, alpha: 0.09, tint: [255, 255, 255], seed: 0x4d5e6f },
    { count: 12, period: 33, drift: 28, alpha: 0.06, tint: [255, 255, 255], seed: 0x7a8b9c },
  ];
  const CLEAR_TARGET = 65;
  const HOLD_STEP_MS = 180;
  const HOLD_STEP_RATIO = 0.045;
  const HOLD_CAP_RATIO = 1.05;
  const BRUSH_MIN = 80;
  const BRUSH_MAX = 95;
  const MELT_MS = 850;
  const HINT_DELAY_MS = 2600;
  const GRID_COLS = 44;
  const GRID_ROWS = 80;

  let canvas = null;
  let stage = null;
  let ctx = null;
  let hintEl = null;
  let callbacks = {};

  let active = false;
  let melting = false;
  let sceneStartedAt = 0;
  let rafId = 0;
  let hintTimer = 0;
  let holdTimer = 0;
  let dpr = 1;
  let width = 0;
  let height = 0;
  let maxSide = 0;
  let layers = [];
  let maskCanvas = null;
  let maskCtx = null;
  let gridCleared = null;
  let gridCount = 0;
  let brushRadius = 88;
  let holdRadius = 88;
  let drawing = false;
  let lastPoint = null;
  let currentPoint = null;
  let lastPercent = 0;
  let reducedMotion = false;
  let frameSkip = 0;

  const boundHandlers = {
    pointerdown: null,
    pointermove: null,
    pointerup: null,
    pointercancel: null,
    touchstart: null,
    touchend: null,
    touchmove: null,
    wheel: null,
    dblclick: null,
  };

  function mulberry32(seed) {
    let value = seed >>> 0;
    return function random() {
      value += 0x6d2b79f5;
      let t = value;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function buildLayers() {
    layers = LAYER_SPECS.map((spec) => {
      const layerCanvas = document.createElement('canvas');
      layerCanvas.width = width;
      layerCanvas.height = height;
      const layerCtx = layerCanvas.getContext('2d');
      const random = mulberry32(spec.seed);
      const [r, g, b] = spec.tint;
      const reach = Math.max(width, height);

      for (let index = 0; index < spec.count; index += 1) {
        const x = random() * width;
        const y = random() * height;
        const radius = (0.14 + random() * 0.2) * reach;
        const gradient = layerCtx.createRadialGradient(x, y, 0, x, y, radius);
        gradient.addColorStop(0, `rgba(${r},${g},${b},${spec.alpha})`);
        gradient.addColorStop(0.46, `rgba(${r},${g},${b},${spec.alpha * 0.88})`);
        gradient.addColorStop(0.76, `rgba(${r},${g},${b},${spec.alpha * 0.54})`);
        gradient.addColorStop(1, `rgba(${r},${g},${b},0)`);
        layerCtx.fillStyle = gradient;
        layerCtx.beginPath();
        layerCtx.arc(x, y, radius, 0, Math.PI * 2);
        layerCtx.fill();
      }
      return { canvas: layerCanvas, spec };
    });
  }

  function resetMask() {
    maskCanvas = document.createElement('canvas');
    maskCanvas.width = width;
    maskCanvas.height = height;
    maskCtx = maskCanvas.getContext('2d');
    maskCtx.clearRect(0, 0, width, height);
    gridCleared = new Uint8Array(GRID_COLS * GRID_ROWS);
    gridCount = 0;
    lastPercent = 0;
  }

  function resize() {
    const cssWidth = Math.max(1, window.innerWidth);
    const cssHeight = Math.max(1, window.innerHeight);
    dpr = Math.min(window.devicePixelRatio || 1, 1.75);
    width = Math.round(cssWidth * dpr);
    height = Math.round(cssHeight * dpr);
    maxSide = Math.max(width, height);
    canvas.width = width;
    canvas.height = height;
    brushRadius = Math.min(BRUSH_MAX, Math.max(BRUSH_MIN, Math.min(cssWidth, cssHeight) * 0.22)) * dpr;
    holdRadius = brushRadius;
    buildLayers();
    resetMask();
  }

  function markCircle(x, y, radius) {
    if (!gridCleared) return;
    const cellWidth = width / GRID_COLS;
    const cellHeight = height / GRID_ROWS;
    const minCol = Math.max(0, Math.floor((x - radius) / cellWidth));
    const maxCol = Math.min(GRID_COLS - 1, Math.floor((x + radius) / cellWidth));
    const minRow = Math.max(0, Math.floor((y - radius) / cellHeight));
    const maxRow = Math.min(GRID_ROWS - 1, Math.floor((y + radius) / cellHeight));
    const radiusSq = radius * radius;

    for (let row = minRow; row <= maxRow; row += 1) {
      const centerY = (row + 0.5) * cellHeight;
      for (let col = minCol; col <= maxCol; col += 1) {
        const key = row * GRID_COLS + col;
        if (gridCleared[key]) continue;
        const centerX = (col + 0.5) * cellWidth;
        const dx = centerX - x;
        const dy = centerY - y;
        if (dx * dx + dy * dy <= radiusSq) {
          gridCleared[key] = 1;
          gridCount += 1;
        }
      }
    }
  }

  function percentCleared() {
    return (gridCount / (GRID_COLS * GRID_ROWS)) * 100;
  }

  function paintAt(x, y, radius) {
    if (!maskCtx || radius <= 0) return;
    const gradient = maskCtx.createRadialGradient(x, y, Math.max(1, radius * 0.12), x, y, radius);
    gradient.addColorStop(0, 'rgba(255,255,255,0.45)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    maskCtx.fillStyle = gradient;
    maskCtx.beginPath();
    maskCtx.arc(x, y, radius, 0, Math.PI * 2);
    maskCtx.fill();
  }

  function afterPaint() {
    const percent = percentCleared();
    if (percent - lastPercent >= 0.4) {
      lastPercent = percent;
      if (typeof callbacks.onProgress === 'function') callbacks.onProgress(percent);
    }
    if (percent >= CLEAR_TARGET && active) finishScene();
  }

  function strokeTo(x, y) {
    if (!lastPoint) {
      paintAt(x, y, brushRadius);
      markCircle(x, y, brushRadius * 0.9);
      currentPoint = { x, y };
      lastPoint = { x, y };
      afterPaint();
      return;
    }
    const dx = x - lastPoint.x;
    const dy = y - lastPoint.y;
    const distance = Math.hypot(dx, dy);
    const step = Math.max(1, brushRadius * 0.34);
    const steps = Math.max(1, Math.ceil(distance / step));
    for (let index = 1; index <= steps; index += 1) {
      const px = lastPoint.x + (dx * index) / steps;
      const py = lastPoint.y + (dy * index) / steps;
      paintAt(px, py, brushRadius);
      markCircle(px, py, brushRadius * 0.9);
    }
    currentPoint = { x, y };
    lastPoint = { x, y };
    afterPaint();
  }

  function beginHold() {
    clearInterval(holdTimer);
    holdRadius = brushRadius;
    holdTimer = setInterval(() => {
      if (!active || !drawing || !currentPoint) return;
      holdRadius = Math.min(holdRadius + maxSide * HOLD_STEP_RATIO, maxSide * HOLD_CAP_RATIO);
      paintAt(currentPoint.x, currentPoint.y, holdRadius);
      markCircle(currentPoint.x, currentPoint.y, holdRadius * 0.88);
      afterPaint();
    }, HOLD_STEP_MS);
  }

  function endHold() {
    clearInterval(holdTimer);
    holdTimer = 0;
    holdRadius = brushRadius;
  }

  function ensureGesturePrime() {
    if (typeof callbacks.onPrime === 'function') callbacks.onPrime();
  }

  function pointFromEvent(event) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = width / Math.max(1, rect.width);
    const scaleY = height / Math.max(1, rect.height);
    return {
      x: (event.clientX - rect.left) * scaleX,
      y: (event.clientY - rect.top) * scaleY,
    };
  }

  function hideHint() {
    if (!hintEl) return;
    hintEl.classList.remove('is-visible');
    hintEl.hidden = true;
  }

  function showHint() {
    if (!hintEl || !active) return;
    hintEl.hidden = false;
    requestAnimationFrame(() => hintEl.classList.add('is-visible'));
  }

  function onPointerDown(event) {
    if (!active) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    ensureGesturePrime();
    hideHint();
    drawing = true;
    const point = pointFromEvent(event);
    lastPoint = null;
    currentPoint = point;
    if (canvas.setPointerCapture) {
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch (_) {
        /* pointer may already be gone */
      }
    }
    strokeTo(point.x, point.y);
    beginHold();
  }

  function onPointerMove(event) {
    if (!active || !drawing) return;
    event.preventDefault();
    event.stopPropagation();
    const point = pointFromEvent(event);
    currentPoint = point;
    strokeTo(point.x, point.y);
  }

  function onPointerUp(event) {
    if (!active) return;
    event.preventDefault();
    event.stopPropagation();
    if (drawing) {
      const point = pointFromEvent(event);
      currentPoint = point;
      strokeTo(point.x, point.y);
    }
    drawing = false;
    lastPoint = null;
    endHold();
  }

  function onTouchStart(event) {
    if (!active) return;
    event.preventDefault();
    event.stopPropagation();
    ensureGesturePrime();
  }

  function onTouchEnd(event) {
    if (!active) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function onTouchMove(event) {
    if (!active) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function onWheel(event) {
    if (!active) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function onDoubleClick(event) {
    if (!active) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function paint(now) {
    if (!ctx) return;
    const elapsed = (now - sceneStartedAt) / 1000;
    ctx.clearRect(0, 0, width, height);
    const driftScale = reducedMotion ? 0 : 1;
    layers.forEach((layer, index) => {
      const spec = layer.spec;
      const phase = ((elapsed % spec.period) / spec.period) * Math.PI * 2 + index * 1.7;
      const x = Math.sin(phase) * spec.drift * dpr * driftScale;
      const y = Math.cos(phase * 0.7) * spec.drift * 0.45 * dpr * driftScale;
      const bleed = index * width * 0.012;
      ctx.drawImage(
        layer.canvas,
        x - bleed - width * 0.02,
        y - height * 0.015,
        width * 1.06,
        height * 1.06
      );
    });
    ctx.globalCompositeOperation = 'destination-out';
    ctx.drawImage(maskCanvas, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
  }

  function drawFrame(now) {
    if (!ctx) return;
    frameSkip += 1;
    if (frameSkip % 2 === 0) paint(now);
    rafId = requestAnimationFrame(drawFrame);
  }

  function attachListeners() {
    boundHandlers.pointerdown = onPointerDown;
    boundHandlers.pointermove = onPointerMove;
    boundHandlers.pointerup = onPointerUp;
    boundHandlers.pointercancel = onPointerUp;
    boundHandlers.touchstart = onTouchStart;
    boundHandlers.touchend = onTouchEnd;
    boundHandlers.touchmove = onTouchMove;
    boundHandlers.wheel = onWheel;
    boundHandlers.dblclick = onDoubleClick;

    canvas.addEventListener('pointerdown', boundHandlers.pointerdown);
    canvas.addEventListener('pointermove', boundHandlers.pointermove);
    canvas.addEventListener('pointerup', boundHandlers.pointerup);
    canvas.addEventListener('pointercancel', boundHandlers.pointercancel);
    canvas.addEventListener('touchstart', boundHandlers.touchstart, { passive: false });
    canvas.addEventListener('touchend', boundHandlers.touchend, { passive: false });
    canvas.addEventListener('touchmove', boundHandlers.touchmove, { passive: false });
    canvas.addEventListener('wheel', boundHandlers.wheel, { passive: false });
    canvas.addEventListener('dblclick', boundHandlers.dblclick);
    window.addEventListener('resize', resize, { passive: true });
    window.addEventListener('orientationchange', resize, { passive: true });
  }

  function detachListeners() {
    if (!canvas) return;
    canvas.removeEventListener('pointerdown', boundHandlers.pointerdown);
    canvas.removeEventListener('pointermove', boundHandlers.pointermove);
    canvas.removeEventListener('pointerup', boundHandlers.pointerup);
    canvas.removeEventListener('pointercancel', boundHandlers.pointercancel);
    canvas.removeEventListener('touchstart', boundHandlers.touchstart);
    canvas.removeEventListener('touchend', boundHandlers.touchend);
    canvas.removeEventListener('touchmove', boundHandlers.touchmove);
    canvas.removeEventListener('wheel', boundHandlers.wheel);
    canvas.removeEventListener('dblclick', boundHandlers.dblclick);
    window.removeEventListener('resize', resize);
    window.removeEventListener('orientationchange', resize);
  }

  function finishScene() {
    if (!active) return;
    active = false;
    drawing = false;
    endHold();
    hideHint();
    canvas.classList.remove('is-visible');
    canvas.classList.add('is-melting');
    setTimeout(() => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      canvas.hidden = true;
      canvas.classList.remove('is-melting');
      if (stage) stage.classList.remove('is-story-active');
      detachListeners();
      melting = false;
      if (typeof callbacks.onCleared === 'function') callbacks.onCleared();
    }, MELT_MS);
  }

  function stop() {
    if (!active && !melting) return;
    active = false;
    melting = false;
    drawing = false;
    endHold();
    clearTimeout(hintTimer);
    hideHint();
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    detachListeners();
    if (canvas) {
      canvas.hidden = true;
      canvas.classList.remove('is-visible');
      canvas.classList.remove('is-melting');
    }
    if (stage) stage.classList.remove('is-story-active');
  }

  function start(options = {}) {
    if (active) return;
    callbacks = options;
    if (!canvas || !ctx) return;
    active = true;
    melting = false;
    drawing = false;
    lastPoint = null;
    currentPoint = null;
    lastPercent = 0;
    gridCount = 0;
    reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    sceneStartedAt = performance.now();
    resize();
    canvas.hidden = false;
    canvas.classList.remove('is-melting');
    canvas.classList.add('is-visible');
    // Paint the full fog now, before the browser leaves this task: the frame is
    // already white when it becomes visible and never flashes the bare video.
    frameSkip = 0;
    paint(performance.now());
    if (stage) stage.classList.add('is-story-active');
    if (hintEl) {
      hintEl.hidden = true;
      hintEl.classList.remove('is-visible');
      clearTimeout(hintTimer);
      hintTimer = setTimeout(showHint, HINT_DELAY_MS);
    }
    attachListeners();
    rafId = requestAnimationFrame(drawFrame);
  }

  function init(canvasEl, stageEl, options = {}) {
    canvas = canvasEl;
    stage = stageEl;
    hintEl = options.hintEl || null;
    if (!canvas) return;
    ctx = canvas.getContext('2d', { alpha: true });
    canvas.hidden = true;
    canvas.classList.remove('is-visible');
  }

  window.SanctuaryMist = {
    init,
    start,
    stop,
    isActive: () => active,
    isBusy: () => active || melting,
    get progress() {
      return percentCleared();
    },
  };
})();
