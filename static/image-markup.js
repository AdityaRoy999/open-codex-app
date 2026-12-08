(function () {
  'use strict';

  const MAX_EDGE = 4096;
  const COLORS = [
    ['Red', '#ef4444'], ['Amber', '#f59e0b'], ['Blue', '#3b82f6'],
    ['Green', '#22c55e'], ['White', '#ffffff'], ['Black', '#171719']
  ];
  const TOOLS = [
    ['pen', 'Pen', 'pen-linear'], ['highlighter', 'Highlight', 'pen-new-square-linear'],
    ['arrow', 'Arrow', 'arrow-up-linear'], ['rectangle', 'Rectangle', 'code-square-linear']
  ];
  let ui;
  let session = null;
  let frame = 0;

  function dimensions(width, height, maxEdge) {
    const scale = Math.min(1, maxEdge / Math.max(width, height));
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
  }

  function pngName(name) {
    const base = String(name || 'image').split(/[\\/]/).pop()
      .replace(/\.[^.]+$/, '').replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').trim();
    return (base || 'image').slice(0, 160) + '-annotated.png';
  }

  function button(action, label, icon) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'cim-button';
    el.dataset.action = action;
    el.setAttribute('aria-label', label);
    el.title = label;
    if (icon && typeof window.solarSvg === 'function') {
      const markup = window.solarSvg(icon, 20);
      if (markup) {
        const graphic = document.createElement('span');
        graphic.className = 'cim-icon';
        graphic.setAttribute('aria-hidden', 'true');
        graphic.innerHTML = markup;
        el.appendChild(graphic);
      }
    }
    const text = document.createElement('span');
    text.textContent = label;
    el.appendChild(text);
    return el;
  }

  function group(label) {
    const el = document.createElement('div');
    el.className = 'cim-group';
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', label);
    return el;
  }

  function createUI() {
    if (ui) return;
    const root = document.createElement('div');
    root.id = 'codex-image-markup';
    root.className = 'cim-overlay';
    root.hidden = true;
    root.innerHTML = '<section class="cim-dialog" role="dialog" aria-modal="true" aria-labelledby="cim-title" aria-describedby="cim-hint" tabindex="-1">' +
      '<header class="cim-header"><div class="cim-heading"><h2 id="cim-title">Mark up image</h2><p class="cim-filename"></p></div></header>' +
      '<div class="cim-stage"><div class="cim-image" hidden><canvas class="cim-canvas" tabindex="0" aria-label="Image annotation canvas. Use a pointer or touch to draw." aria-describedby="cim-hint"></canvas></div><div class="cim-stage-message"><p>Loading image…</p></div></div>' +
      '<footer class="cim-footer"><div class="cim-toolbar"></div><div class="cim-settings"></div><p id="cim-hint" class="cim-hint">Draw on the image. Cancel keeps your original.</p><p class="cim-status" role="status" aria-live="polite"></p><p class="cim-error" role="alert" hidden></p></footer></section>';
    document.body.appendChild(root);
    const dialog = root.querySelector('.cim-dialog');
    const header = root.querySelector('.cim-header');
    const cancel = button('cancel', 'Cancel');
    const save = button('save', 'Save image');
    save.classList.add('cim-primary');
    header.prepend(cancel);
    header.appendChild(save);
    const tools = group('Drawing tool');
    tools.classList.add('cim-tools');
    TOOLS.forEach(([key, label, icon]) => {
      const el = button(key, label, icon);
      el.dataset.tool = key;
      tools.appendChild(el);
    });
    const history = group('Edit history');
    history.classList.add('cim-history');
    history.append(button('undo', 'Undo', 'undo-left-linear'), button('redo', 'Redo'), button('clear', 'Clear', 'trash-bin-trash-linear'));
    root.querySelector('.cim-toolbar').append(tools, history);
    const colors = group('Ink color');
    colors.classList.add('cim-colors');
    COLORS.forEach(([name, value]) => {
      const el = button('color', name);
      el.dataset.color = value;
      el.classList.add('cim-swatch');
      el.style.setProperty('--cim-ink', value);
      colors.appendChild(el);
    });
    const width = document.createElement('label');
    width.className = 'cim-width';
    width.innerHTML = '<span>Width</span><select aria-label="Brush width"><option value="2">Fine</option><option value="4" selected>Medium</option><option value="8">Bold</option></select>';
    root.querySelector('.cim-settings').append(colors, width);
    const retry = button('retry', 'Retry loading');
    retry.hidden = true;
    root.querySelector('.cim-stage-message').appendChild(retry);
    ui = {
      root, dialog, cancel, save, retry, colors, tools, history,
      canvas: root.querySelector('canvas'), stage: root.querySelector('.cim-stage'),
      imageFrame: root.querySelector('.cim-image'), message: root.querySelector('.cim-stage-message'),
      filename: root.querySelector('.cim-filename'), status: root.querySelector('.cim-status'),
      error: root.querySelector('.cim-error'), width: width.querySelector('select'),
      cache: document.createElement('canvas'), observer: null
    };
    root.addEventListener('click', onAction);
    ui.width.addEventListener('change', () => { if (session && !session.busy) session.width = Number(ui.width.value); });
    ui.canvas.addEventListener('pointerdown', pointerDown);
    ui.canvas.addEventListener('lostpointercapture', event => finishPointer(event, true));
    window.addEventListener('pointermove', pointerMove, { passive: false });
    window.addEventListener('pointerup', event => finishPointer(event, false));
    window.addEventListener('pointercancel', event => finishPointer(event, true));
    window.addEventListener('blur', () => { if (session) discardPointer(session); });
    window.addEventListener('resize', scheduleResize);
    window.addEventListener('orientationchange', scheduleResize);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', scheduleResize);
    if (window.ResizeObserver) ui.observer = new window.ResizeObserver(scheduleResize);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('focusin', event => {
      if (session && !root.contains(event.target)) dialog.focus({ preventScroll: true });
    });
  }

  function setError(message) {
    ui.error.textContent = message;
    ui.error.hidden = !message;
  }

  function updateControls() {
    const s = session;
    if (!s) return;
    const disabled = !s.image || s.busy;
    ui.root.querySelectorAll('[data-tool], [data-color]').forEach(el => {
      el.disabled = disabled;
      el.setAttribute('aria-pressed', String(el.dataset.tool ? el.dataset.tool === s.tool : el.dataset.color === s.color));
    });
    ui.width.disabled = disabled;
    ui.cancel.disabled = s.busy;
    ui.save.disabled = disabled;
    ui.save.querySelector('span:last-child').textContent = s.busy ? 'Saving…' : 'Save image';
    ui.history.querySelector('[data-action="undo"]').disabled = disabled || !s.undo.length;
    ui.history.querySelector('[data-action="redo"]').disabled = disabled || !s.redo.length;
    ui.history.querySelector('[data-action="clear"]').disabled = disabled || !s.strokes.length;
    ui.dialog.setAttribute('aria-busy', String(s.busy || !s.image && !s.loadFailed));
    ui.canvas.setAttribute('aria-disabled', String(disabled));
  }

  function remember(s, strokes) {
    s.undo.push(s.strokes);
    if (s.undo.length > 100) s.undo.shift();
    s.strokes = strokes;
    s.redo = [];
    rebuild();
    updateControls();
  }

  function onAction(event) {
    const el = event.target.closest('button');
    const s = session;
    if (!el || el.disabled || !s || s.busy) return;
    const action = el.dataset.action;
    if (action === 'cancel') return close();
    if (action === 'retry') { void load(s); return; }
    if (!s.image) return;
    if (action === 'save') { void save(); return; }
    discardPointer(s);
    if (el.dataset.tool) s.tool = el.dataset.tool;
    else if (el.dataset.color) s.color = el.dataset.color;
    else if (action === 'clear' && s.strokes.length) remember(s, []);
    else if (action === 'undo' && s.undo.length) {
      s.redo.push(s.strokes);
      s.strokes = s.undo.pop();
      rebuild();
    } else if (action === 'redo' && s.redo.length) {
      s.undo.push(s.strokes);
      s.strokes = s.redo.pop();
      rebuild();
    }
    updateControls();
  }

  function drawStroke(ctx, stroke, width, height) {
    const points = stroke.points;
    if (!points.length) return;
    const first = { x: points[0].x * width, y: points[0].y * height };
    const last = { x: points[points.length - 1].x * width, y: points[points.length - 1].y * height };
    const lineWidth = stroke.width * Math.min(width, height) * (stroke.tool === 'highlighter' ? 4 : 1);
    ctx.save();
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = stroke.tool === 'highlighter' ? 0.28 : 1;
    ctx.beginPath();
    if (stroke.tool === 'rectangle') {
      ctx.strokeRect(Math.min(first.x, last.x), Math.min(first.y, last.y), Math.abs(last.x - first.x), Math.abs(last.y - first.y));
    } else if (stroke.tool === 'arrow') {
      const length = Math.hypot(last.x - first.x, last.y - first.y);
      if (length > 0) {
        const angle = Math.atan2(last.y - first.y, last.x - first.x);
        const head = Math.min(length * 0.45, Math.max(lineWidth * 4, Math.min(width, height) * 0.025));
        ctx.moveTo(first.x, first.y);
        ctx.lineTo(last.x, last.y);
        ctx.moveTo(last.x - head * Math.cos(angle - Math.PI / 6), last.y - head * Math.sin(angle - Math.PI / 6));
        ctx.lineTo(last.x, last.y);
        ctx.lineTo(last.x - head * Math.cos(angle + Math.PI / 6), last.y - head * Math.sin(angle + Math.PI / 6));
        ctx.stroke();
      }
    } else if (points.length === 1) {
      ctx.arc(first.x, first.y, lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x * width, points[i].y * height);
      ctx.stroke();
    }
    ctx.restore();
  }

  function paint() {
    const s = session;
    if (!s || !s.image || !s.viewWidth) return;
    const canvas = ui.canvas;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(ui.cache, 0, 0);
    if (s.active) drawStroke(ctx, s.active.stroke, canvas.width, canvas.height);
  }

  function queuePaint() {
    if (!frame) frame = window.requestAnimationFrame(() => { frame = 0; paint(); });
  }

  function rebuild() {
    const s = session;
    if (!s || !s.image || !s.viewWidth) return;
    const cache = ui.cache;
    const ctx = cache.getContext('2d');
    ctx.clearRect(0, 0, cache.width, cache.height);
    ctx.drawImage(s.image, 0, 0, cache.width, cache.height);
    s.strokes.forEach(stroke => drawStroke(ctx, stroke, cache.width, cache.height));
    paint();
  }

  function resize() {
    const s = session;
    if (!s || !s.image) return;
    const bounds = ui.stage.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const ratio = Math.min(bounds.width / s.image.naturalWidth, bounds.height / s.image.naturalHeight);
    const width = s.image.naturalWidth * ratio;
    const height = s.image.naturalHeight * ratio;
    const dpr = Math.max(1, Number(window.devicePixelRatio) || 1);
    const pixels = dimensions(width * dpr, height * dpr, MAX_EDGE);
    s.viewWidth = width;
    s.viewHeight = height;
    ui.imageFrame.style.width = width + 'px';
    ui.imageFrame.style.height = height + 'px';
    ui.canvas.width = ui.cache.width = pixels.width;
    ui.canvas.height = ui.cache.height = pixels.height;
    rebuild();
  }

  function scheduleResize() {
    if (session && !session.resizeFrame) session.resizeFrame = window.requestAnimationFrame(() => {
      if (session) { session.resizeFrame = 0; resize(); }
    });
  }

  function point(event, rect) {
    if (!rect.width || !rect.height || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return null;
    return { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) };
  }

  function pointerDown(event) {
    const s = session;
    if (!s || !s.image || s.busy || s.active || event.isPrimary === false || event.button !== 0) return;
    const rect = ui.canvas.getBoundingClientRect();
    const start = point(event, rect);
    if (!start) return;
    event.preventDefault();
    ui.canvas.focus({ preventScroll: true });
    setError('');
    s.active = { id: event.pointerId, stroke: { tool: s.tool, color: s.color, width: s.width / Math.min(rect.width, rect.height), points: [start] } };
    try { ui.canvas.setPointerCapture(event.pointerId); } catch (_) { /* Window listeners also support older WebViews. */ }
    queuePaint();
  }

  function addPoints(event) {
    const s = session;
    if (!s || !s.active || s.active.id !== event.pointerId) return;
    const stroke = s.active.stroke;
    const rect = ui.canvas.getBoundingClientRect();
    let samples = [];
    try { if (typeof event.getCoalescedEvents === 'function') samples = event.getCoalescedEvents(); } catch (_) { /* Optional API. */ }
    // Some WebViews omit the dispatch event from their coalesced samples.
    for (const sample of [...samples, event]) {
      const next = point(sample, rect);
      if (!next) continue;
      const last = stroke.points[stroke.points.length - 1];
      if (last.x === next.x && last.y === next.y) continue;
      if (stroke.tool === 'arrow' || stroke.tool === 'rectangle') stroke.points[1] = next;
      else stroke.points.push(next);
    }
  }

  function pointerMove(event) {
    if (!session || !session.active || session.active.id !== event.pointerId) return;
    event.preventDefault();
    addPoints(event);
    queuePaint();
  }

  function discardPointer(s) {
    if (!s.active) return;
    const id = s.active.id;
    s.active = null;
    try { ui.canvas.releasePointerCapture(id); } catch (_) { /* Capture can already be released. */ }
    queuePaint();
  }

  function finishPointer(event, canceled) {
    const s = session;
    if (!s || !s.active || s.active.id !== event.pointerId) return;
    if (!canceled) addPoints(event);
    const stroke = s.active.stroke;
    discardPointer(s);
    if (!canceled && (stroke.tool === 'pen' || stroke.tool === 'highlighter' || stroke.points.length > 1)) remember(s, s.strokes.concat(stroke));
  }

  function focusable() {
    return Array.from(ui.dialog.querySelectorAll('button:not(:disabled), select:not(:disabled), canvas')).filter(el => !el.hidden && !el.closest('[hidden]'));
  }

  function onKey(event) {
    const s = session;
    if (!s) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!s.busy) close();
    } else if (event.key === 'Tab') {
      const items = focusable();
      const index = items.indexOf(document.activeElement);
      if (!items.length) { event.preventDefault(); ui.dialog.focus(); }
      else if (event.shiftKey && index <= 0 || !event.shiftKey && (index < 0 || index === items.length - 1)) {
        event.preventDefault();
        items[event.shiftKey ? items.length - 1 : 0].focus();
      }
    } else if ((event.ctrlKey || event.metaKey) && !event.altKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) {
      const key = event.key.toLowerCase();
      if (key === 'z' || key === 'y') {
        event.preventDefault();
        event.stopImmediatePropagation();
        ui.history.querySelector('[data-action="' + (key === 'y' || event.shiftKey ? 'redo' : 'undo') + '"]').click();
      }
    }
  }

  function close() {
    const s = session;
    if (!s || s.busy) return;
    discardPointer(s);
    if (s.cancelLoad) s.cancelLoad();
    if (s.resizeFrame) window.cancelAnimationFrame(s.resizeFrame);
    if (frame) window.cancelAnimationFrame(frame);
    frame = 0;
    if (ui.observer) ui.observer.disconnect();
    session = null;
    ui.root.hidden = true;
    ui.canvas.width = ui.canvas.height = ui.cache.width = ui.cache.height = 1;
    s.image = null;
    s.strokes = s.undo = s.redo = [];
    document.body.style.overflow = s.overflow;
    s.background.forEach(([el, inert, ariaHidden]) => {
      if (inert === null) el.removeAttribute('inert'); else el.setAttribute('inert', inert);
      if (ariaHidden === null) el.removeAttribute('aria-hidden'); else el.setAttribute('aria-hidden', ariaHidden);
    });
    if (s.focus && s.focus.isConnected && typeof s.focus.focus === 'function') s.focus.focus({ preventScroll: true });
  }

  async function load(s) {
    if (s.cancelLoad) s.cancelLoad();
    s.loadFailed = false;
    ui.retry.hidden = true;
    ui.message.hidden = false;
    ui.message.querySelector('p').textContent = 'Loading image…';
    ui.imageFrame.hidden = true;
    ui.status.textContent = '';
    setError('');
    updateControls();
    let cancel;
    const image = await new Promise(resolve => {
      const img = new Image();
      let settled = false;
      let timer;
      function finish(value) {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        img.onload = img.onerror = null;
        if (!value) img.src = '';
        resolve(value);
      }
      cancel = () => finish(null);
      s.cancelLoad = cancel;
      img.decoding = 'async';
      if (/^https?:/.test(s.url)) img.crossOrigin = 'anonymous';
      img.onload = () => finish(img.naturalWidth > 0 && img.naturalHeight > 0 ? img : null);
      img.onerror = () => finish(null);
      timer = window.setTimeout(() => finish(null), 20000);
      img.src = s.url;
    });
    if (session !== s || s.cancelLoad !== cancel) return false;
    s.cancelLoad = null;
    if (!image) {
      s.loadFailed = true;
      ui.message.querySelector('p').textContent = 'Image unavailable';
      ui.retry.hidden = false;
      setError('Could not load this image. Retry, attach it again, or use an image from this server.');
      updateControls();
      return false;
    }
    try {
      if (!ui.canvas.getContext('2d') || !ui.cache.getContext('2d')) throw new Error('Canvas unavailable');
      s.image = image;
      ui.imageFrame.hidden = false;
      ui.message.hidden = true;
      resize();
      scheduleResize();
      const output = dimensions(image.naturalWidth, image.naturalHeight, MAX_EDGE);
      ui.status.textContent = 'PNG · ' + output.width + ' × ' + output.height;
      updateControls();
      return true;
    } catch (_) {
      s.image = null;
      s.loadFailed = true;
      ui.imageFrame.hidden = true;
      ui.message.hidden = false;
      ui.message.querySelector('p').textContent = 'Editor unavailable';
      setError('This browser could not open the drawing canvas. Try opening the image again in an updated browser.');
      updateControls();
      return false;
    }
  }

  async function save() {
    const s = session;
    if (!s || !s.image || s.busy) return;
    // Finalize a live stroke before locking the editor for the parent upload.
    if (s.active) {
      const stroke = s.active.stroke;
      discardPointer(s);
      remember(s, s.strokes.concat(stroke));
    }
    s.busy = true;
    setError('');
    ui.status.textContent = 'Saving image…';
    updateControls();
    let output;
    let exported = false;
    try {
      const size = dimensions(s.image.naturalWidth, s.image.naturalHeight, MAX_EDGE);
      output = document.createElement('canvas');
      output.width = size.width;
      output.height = size.height;
      const ctx = output.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable');
      ctx.drawImage(s.image, 0, 0, size.width, size.height);
      s.strokes.forEach(stroke => drawStroke(ctx, stroke, size.width, size.height));
      const blob = await new Promise((resolve, reject) => {
        output.toBlob(value => value ? resolve(value) : reject(new Error('PNG export failed')), 'image/png');
      });
      exported = true;
      await s.onSave({ blob, name: pngName(s.name) });
      s.busy = false;
      close();
    } catch (error) {
      s.busy = false;
      setError(error && error.name === 'SecurityError'
        ? 'This image cannot be exported. Attach it again or use an image from this server.'
        : exported ? 'Could not save your changes. Your drawing is still here; try saving again.'
          : 'Could not create the PNG. Your drawing is still here; try saving again.');
      ui.status.textContent = '';
      updateControls();
      ui.save.focus({ preventScroll: true });
    } finally {
      if (output) output.width = output.height = 1;
    }
  }

  async function open(options) {
    if (!options || typeof options.url !== 'string' || !options.url.trim() || typeof options.onSave !== 'function') {
      throw new TypeError('CodexImageMarkup.open requires an image URL and an onSave callback.');
    }
    const url = new URL(options.url, document.baseURI);
    if (!['http:', 'https:', 'blob:', 'data:'].includes(url.protocol) || url.protocol === 'data:' && !/^data:image\//i.test(options.url)) {
      throw new TypeError('Use an HTTP, blob, or image data URL.');
    }
    if (session && session.busy) throw new Error('An image is already being saved.');
    createUI();
    if (session) close();
    const s = {
      url: url.href, name: options.name || 'image', onSave: options.onSave,
      tool: 'pen', color: COLORS[0][1], width: 4,
      strokes: [], undo: [], redo: [], image: null, active: null, busy: false,
      loadFailed: false, cancelLoad: null, resizeFrame: 0,
      focus: document.activeElement, overflow: document.body.style.overflow,
      background: Array.from(document.body.children).filter(el => el !== ui.root && !/^(SCRIPT|STYLE|LINK)$/.test(el.tagName))
        .map(el => [el, el.getAttribute('inert'), el.getAttribute('aria-hidden')])
    };
    session = s;
    ui.filename.textContent = String(s.name);
    ui.filename.title = String(s.name);
    ui.width.value = '4';
    ui.root.hidden = false;
    document.body.style.overflow = 'hidden';
    ui.cancel.focus({ preventScroll: true });
    s.background.forEach(([el]) => { el.setAttribute('inert', ''); el.setAttribute('aria-hidden', 'true'); });
    if (ui.observer) ui.observer.observe(ui.stage);
    return load(s);
  }

  window.CodexImageMarkup = Object.freeze({ open });
})();
