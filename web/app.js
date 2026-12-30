/* 图改匠 P1 · 本地改图前端
 * 选图 → OCR → 点热区（擦原字 + 建文字）→ 右侧调参（含识别原字体）→ 导出
 * P1：撤销/重做（含后端版本）、笔画级擦除、MI-GAN、字体识别、系统字体枚举、多行/角度/描边
 */
(function () {
  'use strict';
  const { Canvas, FabricImage, IText, Rect, StaticCanvas } = fabric;

  const $ = (id) => document.getElementById(id);
  const DEFAULT_FONT = 'PingFang SC';
  /* 置信度阈值：< CONF_MIN 不自动套用（保留默认字体）；[CONF_MIN, CONF_LOW) 套用但提示偏低 */
  const CONF_MIN = 0.55;
  const CONF_LOW = 0.68;

  const COMMON_FONTS = [
    ['PingFang SC', '苹方 PingFang SC'],
    ['Hiragino Sans GB', '冬青黑体 Hiragino Sans GB'],
    ['Heiti SC', '黑体-简 Heiti SC'],
    ['STHeiti', '华文黑体 STHeiti'],
    ['Songti SC', '宋体-简 Songti SC'],
    ['Kaiti SC', '楷体-简 Kaiti SC'],
    ['Noto Sans SC', '思源黑体 Noto Sans SC'],
    ['Arial', 'Arial'],
    ['Helvetica Neue', 'Helvetica Neue'],
  ];

  const state = {
    sid: null,
    imgW: 0,
    imgH: 0,
    scale: 1,
    words: [],
    hotspots: [],
    activeText: null,
    metrics: new Map(),
    busy: false,
    version: 0,
    snapshots: [],
    snapIdx: -1,
    fontsLoaded: false,
    pushTimer: 0,
    regionMode: false,
    region: null,
    regionRect: null,
    drag: null,
  };

  /* ---------------- 基础 ---------------- */

  const uiLog = (event, data) => {
    try {
      fetch('/api/client_log', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: String(event), sid: state.sid || null, data: data || {} }),
        keepalive: true,
      }).catch(() => {});
    } catch (e) { /* 忽略 */ }
  };

  function setStatus(msg, kind) {
    const el = $('status');
    el.textContent = msg;
    el.title = msg || '';
    el.className = 'status' + (kind ? ' ' + kind : '');
  }

  /* 框选面板内联提示（不依赖可能被截断的顶部状态栏） */
  function regionMsg(msg, kind) {
    const el = $('r-msg');
    if (!el) return;
    if (!msg) { el.hidden = true; el.textContent = ''; el.className = 'r-msg'; return; }
    el.hidden = false;
    el.textContent = msg;
    el.className = 'r-msg' + (kind ? ' ' + kind : '');
  }
  function regionErr(msg, ev) {
    setStatus(msg, 'error');
    regionMsg(msg, 'error');
    uiLog(ev || 'region_block', { msg: msg, region: state.region || null });
  }
  function markField(id) {
    const el = $(id);
    if (!el) return;
    el.classList.remove('invalid');
    void el.offsetWidth;
    el.classList.add('invalid');
    try { el.scrollIntoView({ block: 'nearest' }); el.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
  }
  function clearMark() {
    ['r-font', 'r-size'].forEach((id) => { const el = $(id); if (el) el.classList.remove('invalid'); });
  }
  const round2 = (v) => Math.round(v * 100) / 100;

  function toHex6(v) {
    if (typeof v !== 'string') return '#000000';
    const m = v.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(m)) return m.toLowerCase();
    if (/^#[0-9a-fA-F]{3}$/.test(m)) return ('#' + m[1] + m[1] + m[2] + m[2] + m[3] + m[3]).toLowerCase();
    const mm = m.match(/rgba?\(([^)]+)\)/);
    if (mm) {
      const p = mm[1].split(',').map((s) => parseInt(s, 10));
      return '#' + p.slice(0, 3).map((n) => Math.max(0, Math.min(255, n || 0)).toString(16).padStart(2, '0')).join('');
    }
    return '#000000';
  }

  function normWeight(w) {
    const s = String(w == null ? '' : w).toLowerCase();
    if (s === 'normal') return '400';
    if (s === 'bold') return '700';
    return s || '400';
  }

  /* 字体风格名 → CSS 字重（候选字体来自本机 fontTools 扫描，style 如 Light/Medium/Bold/W3/W6） */
  function styleWeight(style) {
    const s = String(style || '').toLowerCase();
    if (/thin|extralight|ultralight|light|w[1-3]\b/.test(s)) return '300';
    if (/semibold|demibold|w6\b/.test(s)) return '600';
    if (/medium|w5\b/.test(s)) return '500';
    if (/black|heavy|bold|w[7-9]\b/.test(s)) return '700';
    if (/regular|normal|roman|book|w0\b|w2\b|w4\b/.test(s)) return '400';
    return null;
  }

  /* 当前文字渲染后的墨迹框（图坐标） */
  function inkNow(t) {
    const m = measureInk(t.text, t.fontFamily, String(t.fontWeight));
    const fs = t.fontSize;
    return { x: t.left + m.left * fs, y: t.top + m.top * fs, h: m.h * fs };
  }

  /* 只换字体/字重，保持当前墨迹高度与左上角不变（换字体会改变墨迹占比，必须回算字号） */
  function applyFontPreserve(t, family, weight) {
    if (!family && !weight) return;
    const before = inkNow(t);
    if (family) t.set('fontFamily', family);
    if (weight) t.set('fontWeight', weight);
    const m2 = measureInk(t.text, t.fontFamily, String(t.fontWeight));
    const fs = before.h / m2.h;
    t.set({ fontSize: fs, left: before.x - m2.left * fs, top: before.y - m2.top * fs });
    t.setCoords();
    canvas.requestRenderAll();
    if (state.activeText === t) fillPanel(t);
  }

  /* OCR 框对小字有最小 16px 的高度，拿框高当字高会放大 1.2~1.8 倍。
     后端 /api/ocr 会附带贴合笔画的 ink 外接框；有就优先用 ink，没有回退 OCR 框。 */
  function boxOf(word) {
    const k = word && word.ink;
    if (k && k.w >= 4 && k.h >= 4) return k;
    return word;
  }

  /* ---------------- 框选统一替换：几何与字体套用 ---------------- */

  /* 词框与框选矩形的重合度：中心在框内记 1，否则按交集面积占比 */
  function rectOverlapRatio(box, rect) {
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
    if (cx >= rect.x && cx <= rect.x + rect.w && cy >= rect.y && cy <= rect.y + rect.h) return 1;
    const x0 = Math.max(box.x, rect.x), y0 = Math.max(box.y, rect.y);
    const x1 = Math.min(box.x + box.w, rect.x + rect.w), y1 = Math.min(box.y + box.h, rect.y + rect.h);
    if (x1 <= x0 || y1 <= y0) return 0;
    return ((x1 - x0) * (y1 - y0)) / Math.max(1, box.w * box.h);
  }

  /* 按指定字体/字重/字号改一个已有文字对象：墨迹左缘 + 垂直中心保持不动（不改文字、颜色、角度等） */
  function applyFixedFont(t, family, weight, fs) {
    const m0 = measureInk(t.text, t.fontFamily, String(t.fontWeight));
    const before = { x: t.left + m0.left * t.fontSize, y: t.top + m0.top * t.fontSize, h: m0.h * t.fontSize };
    t.set({ fontFamily: family, fontWeight: String(weight), fontSize: fs });
    const m2 = measureInk(t.text, family, String(weight));
    t.set({
      left: before.x - m2.left * fs,
      top: before.y + before.h / 2 - (m2.h * fs) / 2 - m2.top * fs,
    });
    t.setCoords();
    canvas.requestRenderAll();
  }

  /* 新建文字对象：用指定字体/字重/字号，墨迹左缘对齐原词墨迹左缘、垂直中心对齐原词墨迹中心 */
  function makeTextFixed(word, text, color, family, weight, fs) {
    const b = boxOf(word);
    const m = measureInk(text, family, String(weight));
    const obj = new IText(text, {
      left: b.x - m.left * fs,
      top: b.y + b.h / 2 - (m.h * fs) / 2 - m.top * fs,
      fontSize: fs, fontFamily: family, fontWeight: String(weight),
      fill: color,
      selectable: true, evented: true, editable: true, objectCaching: false, padding: 2,
    });
    obj.__word = word;
    return obj;
  }

  /* ---------------- Canvas ---------------- */

  const canvas = new Canvas('c', {
    selection: false,
    preserveObjectStacking: true,
    backgroundColor: '#ffffff',
  });

  function applyZoom() {
    if (!state.imgW) return;
    const stage = $('stage');
    const availW = Math.max(120, stage.clientWidth - 32);
    const availH = Math.max(120, stage.clientHeight - 32);
    const s = Math.min(1, availW / state.imgW, availH / state.imgH);
    state.scale = s;
    canvas.setDimensions({ width: Math.round(state.imgW * s), height: Math.round(state.imgH * s) });
    canvas.setZoom(s);
    canvas.renderAll();
  }

  async function loadBackground(url) {
    const img = await FabricImage.fromURL(url);
    img.set({ left: 0, top: 0, selectable: false, evented: false });
    canvas.backgroundImage = img;
    canvas.backgroundColor = '#ffffff';
    canvas.renderAll();
  }

  /* ---------------- 墨迹测量（StaticCanvas 实测，不猜字体度量） ---------------- */

  let probe = null;

  function getProbe() {
    if (!probe) {
      probe = new StaticCanvas(undefined, { width: 4400, height: 800, enableRetinaScaling: false, renderOnAddRemove: false });
    }
    return probe;
  }

  function measureInk(text, fontFamily, fontWeight) {
    const key = fontFamily + '|' + fontWeight + '|' + text;
    if (state.metrics.has(key)) return state.metrics.get(key);
    const p = getProbe();
    const FS = 100;
    const TOP = 60;
    const t = new IText(text, { left: 0, top: TOP, fontSize: FS, fontFamily, fontWeight, fill: '#000000' });
    p.add(t);
    p.renderAll();
    const el = p.lowerCanvasEl;
    const ctx = el.getContext('2d', { willReadFrequently: true });
    const lines = text.split('\n');
    const maxLen = Math.max(...lines.map((s) => s.length), 1);
    const scanW = Math.min(el.width, Math.max(600, Math.min(4400, Math.ceil(maxLen * 150 + 300))));
    const scanH = Math.min(el.height, Math.max(300, 160 * lines.length));
    const data = ctx.getImageData(0, 0, scanW, scanH).data;
    let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1;
    for (let y = 0; y < scanH; y++) {
      const row = y * scanW * 4;
      for (let x = 0; x < scanW; x++) {
        if (data[row + x * 4 + 3] > 8) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    p.remove(t);
    p.clear();
    if (maxX < 0) {
      minX = 0; maxX = FS * 0.8; minY = TOP + FS * 0.2; maxY = TOP + FS * 0.9;
    }
    const m = { left: minX / FS, top: (minY - TOP) / FS, w: (maxX - minX + 1) / FS, h: (maxY - minY + 1) / FS };
    state.metrics.set(key, m);
    return m;
  }

  /* ---------------- 文字拟合 ---------------- */

  function fitText(t, word) {
    const b = boxOf(word);
    const m = measureInk(t.text, t.fontFamily, String(t.fontWeight));
    const fs = b.h / m.h;
    t.set({ fontSize: fs, scaleX: 1, left: b.x - m.left * fs, top: b.y - m.top * fs });
    t.setCoords();
    canvas.requestRenderAll();
    return fs;
  }

  function makeText(word, text, color) {
    const b = boxOf(word);
    const obj = new IText(text, {
      left: b.x, top: b.y,
      fontSize: Math.max(8, b.h),
      fontFamily: DEFAULT_FONT, fontWeight: '400',
      fill: color,
      selectable: true, evented: true, editable: true, objectCaching: false, padding: 2,
    });
    obj.__word = word;
    fitText(obj, word);
    return obj;
  }

  /* ---------------- 取原文字颜色 ---------------- */

  function sampleColor(word) {
    const bg = canvas.backgroundImage;
    const el = bg && (bg.getElement ? bg.getElement() : bg._element);
    if (!el || !el.naturalWidth) return '#111111';
    const padX = Math.min(4, word.w * 0.08);
    const padY = Math.min(4, word.h * 0.12);
    const x0 = Math.max(0, Math.floor(word.x + padX));
    const y0 = Math.max(0, Math.floor(word.y + padY));
    const x1 = Math.max(x0 + 1, Math.min(state.imgW, Math.ceil(word.x + word.w - padX)));
    const y1 = Math.max(y0 + 1, Math.min(state.imgH, Math.ceil(word.y + word.h - padY)));
    const w = x1 - x0, h = y1 - y0;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(el, x0, y0, w, h, 0, 0, w, h);
    let data;
    try { data = ctx.getImageData(0, 0, w, h).data; } catch (e) { return '#111111'; }
    const n = w * h;
    const lums = new Float32Array(n);
    for (let i = 0; i < n; i++) lums[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
    const sorted = Array.from(lums).sort((a, b) => a - b);
    const f = sorted[Math.floor(n * 0.05)];
    const b = sorted[Math.floor(n * 0.95)];
    if (b - f < 25) return '#111111';
    const th = f + 1.5; // 最暗 5% 像素均值 = 笔画核心色
    let r = 0, g = 0, bl = 0, cnt = 0;
    for (let i = 0; i < n; i++) {
      if (lums[i] <= th) { r += data[i * 4]; g += data[i * 4 + 1]; bl += data[i * 4 + 2]; cnt++; }
    }
    if (!cnt) return '#111111';
    return '#' + [r, g, bl].map((v) => Math.max(0, Math.min(255, Math.round(v / cnt))).toString(16).padStart(2, '0')).join('');
  }

  /* ---------------- 快照 / 撤销重做 ---------------- */

  function snapshotNow() {
    return {
      v: state.version,
      done: state.hotspots.map((h) => !!h.__done),
      texts: canvas.getObjects().filter((o) => o instanceof IText).map((t) => ({
        wi: t.__word ? t.__word.i : -1,
        text: t.text,
        fontFamily: t.fontFamily,
        fontWeight: normWeight(t.fontWeight),
        fontSize: t.fontSize,
        fill: typeof t.fill === 'string' ? t.fill : '#000000',
        left: t.left, top: t.top,
        charSpacing: t.charSpacing || 0,
        scaleX: t.scaleX || 1,
        angle: t.angle || 0,
        stroke: t.stroke || '',
        strokeWidth: t.strokeWidth || 0,
        locked: !!t.__fontLocked,
        lowConf: t.__lowConf || 0,
      })),
    };
  }

  function updateHistory() {
    $('btn-undo').disabled = state.snapIdx <= 0;
    $('btn-redo').disabled = state.snapIdx < 0 || state.snapIdx >= state.snapshots.length - 1;
  }

  function pushSnapshot() {
    const s = snapshotNow();
    const js = JSON.stringify(s);
    if (state.snapIdx >= 0 && JSON.stringify(state.snapshots[state.snapIdx]) === js) return;
    state.snapshots = state.snapshots.slice(0, state.snapIdx + 1);
    state.snapshots.push(s);
    state.snapIdx = state.snapshots.length - 1;
    updateHistory();
  }

  function schedulePush(ms) {
    clearTimeout(state.pushTimer);
    state.pushTimer = setTimeout(() => pushSnapshot(), ms == null ? 600 : ms);
  }

  async function restoreSnapshot(s) {
    state.busy = true;
    try {
      const r = await fetch('/api/goto', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: state.sid, v: s.v }),
      });
      if (!r.ok) throw new Error(await r.text());
      const d = await r.json();
      state.version = s.v;
      await loadBackground(d.image);
      state.hotspots.forEach((h, i) => {
        const done = !!s.done[i];
        h.__done = done;
        h.set({ visible: !done, evented: !done, selectable: !done });
      });
      canvas.getObjects().filter((o) => o instanceof IText).forEach((o) => canvas.remove(o));
      for (const x of s.texts) {
        const w = state.words[x.wi];
        const o = new IText(x.text, {
          left: x.left, top: x.top, fontSize: x.fontSize, fontFamily: x.fontFamily,
          fontWeight: x.fontWeight, fill: x.fill, charSpacing: x.charSpacing,
          scaleX: x.scaleX, angle: x.angle, stroke: x.stroke || null, strokeWidth: x.strokeWidth || 0,
          selectable: true, evented: true, editable: true, objectCaching: false, padding: 2,
        });
        o.__word = w || null;
        o.__fontLocked = !!x.locked;
        o.__lowConf = x.lowConf || 0;
        canvas.add(o);
      }
      canvas.discardActiveObject();
      canvas.requestRenderAll();
      showPanelEmpty();
      updateHistory();
      setStatus('已回退到第 ' + state.snapIdx + ' 步');
    } catch (e) {
      setStatus('回退失败：' + e.message, 'error');
    } finally {
      state.busy = false;
      updateHistory();
    }
  }

  async function undo() {
    if (state.snapIdx <= 0 || state.busy) return;
    state.snapIdx--;
    await restoreSnapshot(state.snapshots[state.snapIdx]);
  }

  async function redo() {
    if (state.busy || state.snapIdx >= state.snapshots.length - 1) return;
    state.snapIdx++;
    await restoreSnapshot(state.snapshots[state.snapIdx]);
  }

  /* ---------------- 上传 / OCR ---------------- */

  async function uploadFile(file) {
    if (!file) return;
    setStatus('载入中…', 'busy');
    const fd = new FormData();
    fd.append('file', file);
    let r;
    try {
      r = await fetch('/api/upload', { method: 'POST', body: fd });
    } catch (e) {
      setStatus('上传失败：' + e.message, 'error');
      return;
    }
    if (!r.ok) { setStatus('上传失败：' + (await r.text()), 'error'); return; }
    const d = await r.json();
    state.sid = d.id;
    state.imgW = d.width;
    state.imgH = d.height;
    state.version = d.version || 0;
    state.words = [];
    state.hotspots = [];
    state.activeText = null;
    state.snapshots = [];
    state.snapIdx = -1;
    state.region = null;
    state.regionRect = null;
    state.drag = null;
    state.regionMode = false;
    canvas.skipTargetFind = false;
    canvas.clear();
    canvas.backgroundColor = '#ffffff';
    $('btn-region').classList.remove('active');
    $('c').classList.remove('region-cursor');
    updateRegionPanel();
    await loadBackground('/api/image/' + d.id + '?v=0&t=' + Date.now());
    applyZoom();
    $('empty-tip').classList.add('hidden');
    $('btn-ocr').disabled = false;
    $('btn-reset').disabled = false;
    $('btn-export').disabled = false;
    showPanelEmpty();
    pushSnapshot();
    loadFonts();
    setStatus('已载入 ' + d.width + '×' + d.height + '，点「识别文字」');
  }

  function addHotspot(w) {
    const b = boxOf(w);
    const r = new Rect({
      left: b.x, top: b.y, width: b.w, height: b.h,
      fill: 'rgba(255,193,7,0.14)', stroke: 'rgba(245,158,11,0.95)',
      strokeWidth: 1.5, strokeUniform: true,
      selectable: true, evented: true, hasControls: false, hasBorders: false,
      lockRotation: true, hoverCursor: 'pointer', objectCaching: false,
    });
    r.__hotspot = true;
    r.__word = w;
    canvas.add(r);
    state.hotspots.push(r);
  }

  async function runOcr() {
    if (!state.sid || state.busy) return;
    state.busy = true;
    setStatus('识别文字中…', 'busy');
    try {
      const r = await fetch('/api/ocr', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: state.sid }),
      });
      if (!r.ok) throw new Error(await r.text());
      const d = await r.json();
      for (const h of state.hotspots) canvas.remove(h);
      state.hotspots = [];
      if (state.regionRect) canvas.remove(state.regionRect);
      if (state.drag && state.drag.rect) canvas.remove(state.drag.rect);
      state.region = null;
      state.regionRect = null;
      state.drag = null;
      state.regionMode = false;
      canvas.skipTargetFind = false;
      $('btn-region').classList.remove('active');
      $('c').classList.remove('region-cursor');
      state.words = d.words || [];
      state.words.forEach(addHotspot);
      canvas.requestRenderAll();
      pushSnapshot();
      updateRegionPanel();
      setStatus('识别到 ' + state.words.length + ' 处文字，点黄色框开始改；或点「框选替换」统一换字体字号');
    } catch (e) {
      setStatus('识别失败：' + e.message, 'error');
    } finally {
      state.busy = false;
    }
  }

  /* ---------------- 点热区 → 擦除 + 建文字 ---------------- */

  async function startEdit(hs) {
    if (state.busy || hs.__done || !state.sid) return;
    const word = hs.__word;
    canvas.discardActiveObject();
    state.busy = true;
    setStatus('擦除原文字…', 'busy');
    try {
      const color = sampleColor(word);
      const eb = boxOf(word);
      const r = await fetch('/api/inpaint', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: state.sid, x: eb.x, y: eb.y, w: eb.w, h: eb.h,
          grow: 4, mask: 'stroke', mode: $('opt-method').value || 'auto',
        }),
      });
      if (!r.ok) throw new Error(await r.text());
      const d = await r.json();
      state.version = d.version;
      await loadBackground(d.image);
      hs.__done = true;
      hs.set({ visible: false, evented: false, selectable: false });
      const obj = makeText(word, word.text, color);
      canvas.add(obj);
      canvas.setActiveObject(obj);
      canvas.requestRenderAll();
      showPanelEdit(obj);
      // 自动认字体：套用最像原字的字体与字重，再按墨迹框重新拟合字号（保持原墨迹大小/位置）
      const best = await matchFont(obj, { auto: true });
      if (best && best.applied) fitText(obj, word);
      fillPanel(obj);
      pushSnapshot();
      let fontName;
      if (best && best.applied) {
        fontName = ' · ' + obj.fontFamily + (best.top && best.top.style ? ' ' + best.top.style : '') + (best.low ? '（置信偏低 ' + best.top.score.toFixed(2) + '，请核对）' : '');
      } else if (best && best.reason) {
        fontName = '（' + best.reason + '，保留默认 ' + DEFAULT_FONT + '）';
      } else {
        fontName = '（置信度低 ' + (best && best.top ? best.top.score.toFixed(2) : '-') + '，保留默认 ' + DEFAULT_FONT + '，可从候选里手动选）';
      }
      setStatus('已擦除「' + word.text + '」（' + d.method + '/' + d.mask + '）→ ' + round2(obj.fontSize) + 'px' + fontName);
    } catch (e) {
      setStatus('改字失败：' + e.message, 'error');
    } finally {
      state.busy = false;
    }
  }

  /* ---------------- 面板 ---------------- */

  function showPanelEmpty() {
    state.activeText = null;
    $('panel-empty').hidden = !!state.region;
    $('panel-edit').hidden = true;
  }

  function showPanelEdit(obj) {
    state.activeText = obj;
    $('panel-empty').hidden = true;
    $('panel-edit').hidden = false;
    $('font-cands').hidden = true;
    $('font-cands').innerHTML = '';
    $('f-old').textContent = obj.__word ? obj.__word.text : '';
    fillPanel(obj);
  }

  function ensureFontOption(sel, family) {
    const has = Array.from(sel.options).some((o) => o.value === family);
    if (!has && family) {
      const o = document.createElement('option');
      o.value = family;
      o.textContent = family;
      sel.appendChild(o);
    }
  }

  function fillPanel(t) {
    $('f-text').value = t.text;
    ensureFontOption($('f-font'), t.fontFamily);
    $('f-font').value = t.fontFamily;
    $('f-weight').value = normWeight(t.fontWeight);
    $('f-size').value = round2(t.fontSize);
    $('f-color').value = toHex6(t.fill);
    $('f-spacing').value = round2(((t.charSpacing || 0) / 1000) * t.fontSize);
    $('f-scalex').value = round2(t.scaleX || 1);
    $('f-angle').value = round2(t.angle || 0);
    $('f-stroke').value = round2(t.strokeWidth || 0);
    $('f-x').value = round2(t.left);
    $('f-y').value = round2(t.top);
  }

  function applyPanel() {
    const t = state.activeText;
    if (!t) return;
    const beforeFont = t.fontFamily, beforeWeight = normWeight(t.fontWeight), beforeSize = t.fontSize;
    const size = Math.max(4, parseFloat($('f-size').value) || t.fontSize);
    const spacingPx = parseFloat($('f-spacing').value) || 0;
    const sx = parseFloat($('f-scalex').value);
    const x = parseFloat($('f-x').value);
    const y = parseFloat($('f-y').value);
    const ang = parseFloat($('f-angle').value) || 0;
    const sw = Math.max(0, parseFloat($('f-stroke').value) || 0);
    const fill = $('f-color').value;
    t.set({
      fontSize: size,
      fontFamily: $('f-font').value,
      fontWeight: $('f-weight').value,
      fill: fill,
      stroke: sw > 0 ? fill : null,
      strokeWidth: sw,
      charSpacing: (spacingPx / size) * 1000,
      scaleX: isFinite(sx) && sx > 0 ? sx : 1,
      angle: ang,
      left: isFinite(x) ? x : t.left,
      top: isFinite(y) ? y : t.top,
    });
    const txt = $('f-text').value;
    if (t.text !== txt) {
      t.set('text', txt);
      if (t.initDimensions) t.initDimensions();
    }
    t.setCoords();
    // 手动改过字体/字重/字号 → 锁定，重选该文字时不再自动重算字体
    if (
      $('f-font').value !== beforeFont ||
      $('f-weight').value !== beforeWeight ||
      Math.abs(size - beforeSize) > 0.02
    ) {
      t.__fontLocked = true;
      t.__lowConf = 0;
    }
    canvas.requestRenderAll();
    schedulePush(700);
  }

  function applyFontCandidate(t, c, quiet) {
    applyFontPreserve(t, c.family, styleWeight(c.style) || null);
    t.__fontLocked = true;
    t.__lowConf = 0;
    ensureFontOption($('f-font'), c.family);
    $('f-font').value = c.family;
    pushSnapshot();
    if (!quiet) setStatus('已应用字体：' + c.family + ' ' + (c.style || ''));
  }

  /* 渲染候选 chips：常显相似度分数，首选项标注「块共识 / 单点」及置信状态 */
  function renderCandidates(t, cands, block) {
    const box = $('font-cands');
    box.hidden = false;
    box.innerHTML = '';
    const blk = block && String(block.family).toLowerCase() === String(cands[0].family).toLowerCase() ? block : null;
    cands.forEach((c, ci) => {
      const b = document.createElement('button');
      b.type = 'button';
      const sc = ci === 0 && blk ? blk.score : c.score;
      const isTop = ci === 0;
      const bad = isTop && sc < CONF_MIN;
      const low = isTop && sc < CONF_LOW;
      b.className = 'cand' + (isTop && blk ? ' consensus' : '') + (bad ? ' bad' : low ? ' low' : '');
      b.appendChild(document.createTextNode(c.family));
      const s = document.createElement('span');
      s.className = 's';
      s.textContent = Number(sc).toFixed(2);
      b.appendChild(s);
      if (isTop) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = (blk ? '块共识' : '单点') + (bad ? ' · 低置信未套用' : low ? ' · 置信偏低' : '');
        b.appendChild(tag);
      }
      b.title = c.family + ' · ' + (c.style || '') + ' · 相似度 ' + Number(sc).toFixed(3) +
        (isTop ? (blk ? ' · 同区域（' + blk.lines + ' 行 ' + blk.words + ' 词）共识字体' : ' · 单点匹配（无同区参照）') : '') +
        ' · 点击手动应用（保留当前墨迹大小）';
      b.addEventListener('click', () => {
        if (t) applyFontCandidate(t, c);
      });
      box.appendChild(b);
    });
    const top = cands[0];
    if (top && top.score < CONF_MIN) {
      const hint = document.createElement('div');
      hint.className = 'cand-hint warn';
      hint.textContent = '最高相似度 ' + Number(top.score).toFixed(2) + ' 低于阈值 ' + CONF_MIN + '，已保留默认字体 ' + DEFAULT_FONT + '；可点上方候选手动套用。';
      box.appendChild(hint);
    } else if (top && top.score < CONF_LOW) {
      const hint = document.createElement('div');
      hint.className = 'cand-hint low';
      hint.textContent = '置信度偏低（' + Number(top.score).toFixed(2) + '），已套用首选，请核对字形；可点上方候选手动替换。';
      box.appendChild(hint);
    }
  }

  async function matchFont(t, opts) {
    opts = opts || {};
    t = t || state.activeText;
    if (!t || !t.__word) return null;
    const w = t.__word;
    const box = $('font-cands');
    if (!opts.auto) {
      box.hidden = false;
      box.textContent = '匹配中…';
      setStatus('字体匹配中（本地字形比对，约 0.2 秒）…', 'busy');
    }
    const fail = (reason, extra) => Object.assign({ top: null, applied: false, low: true, reason: reason }, extra || {});
    try {
      const r = await fetch('/api/font_match', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: state.sid, text: w.text, x: boxOf(w).x, y: boxOf(w).y, w: boxOf(w).w, h: boxOf(w).h, top: opts.auto ? 4 : 8, consensus: true }),
      });
      if (!r.ok) throw new Error(await r.text());
      const d = await r.json();
      const cands = (d.candidates || []).filter((c) => !String(c.family).startsWith('.'));
      if (!cands.length) {
        const reason = d.reason || '没有匹配到字体';
        if (!opts.auto) {
          box.hidden = false;
          box.textContent = reason;
          setStatus('没有匹配到字体，保留当前字体');
        }
        return fail('未匹配到可用字体（' + reason + '）');
      }
      const top = cands[0];
      const low = top.score < CONF_LOW;
      let applied = false;
      if (opts.auto) {
        if (top.score < CONF_MIN) {
          // 低置信保护：不套用，保留默认/当前字体与字号
          t.__lowConf = top.score;
        } else {
          // 自动套用最像的原字体（并保持原墨迹大小），候选仍可手动换
          applyFontPreserve(t, top.family, styleWeight(top.style) || null);
          ensureFontOption($('f-font'), top.family);
          $('f-font').value = top.family;
          t.__lowConf = low ? top.score : 0;
          applied = true;
        }
      }
      renderCandidates(t, cands, d.block);
      if (!opts.auto) setStatus('字体候选 ' + cands.length + ' 个（首选项为同区域共识字体，点其它可手动换）');
      return { top: top, applied: applied, low: low, block: d.block || null };
    } catch (e) {
      if (!opts.auto) {
        box.hidden = false;
        box.textContent = '识别失败：' + e.message;
        setStatus('字体识别失败：' + e.message, 'error');
      }
      return fail('字体识别失败：' + e.message, { error: e.message });
    }
  }

  /* 重选已生成的文字：用户没手动改过字体就自动重算一次；手动改过（__fontLocked）则不动 */
  async function autoMatchOnReselect(t) {
    if (!t || !(t instanceof IText) || !t.__word) return;
    if (t.__fontLocked || state.busy || t.__autoPending) return;
    t.__autoPending = true;
    setStatus('重选文字：正在按原字重算字体…', 'busy');
    try {
      const res = await matchFont(t, { auto: true });
      if (!res) return;
      if (res.applied) {
        fillPanel(t);
        setStatus('已按原字重算字体：' + t.fontFamily + (res.low ? '（置信偏低 ' + res.top.score.toFixed(2) + '，请核对）' : ''));
      } else if (res.reason) {
        setStatus('未能重算字体（' + res.reason + '），保留当前字体 ' + t.fontFamily);
      } else {
        setStatus('置信度低（' + (res.top ? res.top.score.toFixed(2) : '-') + '），保留当前字体 ' + t.fontFamily + '，可从候选里手动选');
      }
    } finally {
      t.__autoPending = false;
    }
  }

  /* 一键替换所有已生成文字：按各自文字块的共识字体/字重统一替换，字号随各自墨迹框重算；
     只改 fontFamily / fontWeight / fontSize（及等价定位），不动文字内容、颜色、角度、字距与背景。 */
  async function replaceAllFonts() {
    if (state.busy) return;
    if (!state.sid) { setStatus('请先选择图片', 'error'); return; }
    if (!state.words || !state.words.length) { setStatus('还没有识别文字：请先点「识别文字」，再一键替换', 'error'); return; }
    const objs = canvas.getObjects().filter((o) => o instanceof IText && o.__word);
    if (!objs.length) { setStatus('还没有生成可编辑文字：请先点黄色文字框（至少一处），再一键替换', 'error'); return; }
    state.busy = true;
    setStatus('批量匹配字体：' + objs.length + ' 处文字…（首次较慢，请稍候）', 'busy');
    try {
      const r = await fetch('/api/font_match_all', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: state.sid, top: 4 }),
      });
      if (!r.ok) throw new Error(await r.text());
      const d = await r.json();
      const items = d.items || [];
      if (!items.length) {
        setStatus('未能替换：' + (d.reason || '没有识别文字'), 'error');
        return;
      }
      const byI = new Map(items.map((it) => [it.i, it]));
      let applied = 0, lowSkipped = 0, lowWarn = 0, failed = 0;
      const fams = new Map();
      for (const o of objs) {
        const wi = o.__word ? o.__word.i : -1;
        const it = byI.get(wi);
        if (!it || !it.family) { failed++; continue; }
        if (typeof it.score === 'number' && it.score < CONF_MIN) {
          o.__lowConf = it.score;
          lowSkipped++;
          continue;
        }
        applyFontPreserve(o, it.family, styleWeight(it.style) || null);
        o.__lowConf = it.score < CONF_LOW ? it.score : 0;
        if (it.score < CONF_LOW) lowWarn++;
        applied++;
        fams.set(it.family, (fams.get(it.family) || 0) + 1);
      }
      canvas.requestRenderAll();
      if (state.activeText) fillPanel(state.activeText);
      if (!applied) {
        if (lowSkipped) setStatus('未能替换：' + lowSkipped + ' 处文字置信度均低于 ' + CONF_MIN + '（最高未过阈值），保留原有字体；请逐个点选或手动指定字体', 'error');
        else setStatus('未能替换：批量匹配没有返回可用的目标字体/字号（' + failed + ' 处无法匹配），保留原有设置', 'error');
        return;
      }
      pushSnapshot();
      let msg = '已统一替换 ' + applied + ' 处字体（' + items.length + ' 个识别词 / ' + (d.blocks || 0) + ' 个文字块，' + fams.size + ' 种字体）';
      if (lowWarn) msg += '；' + lowWarn + ' 处置信偏低 ' + CONF_MIN + '~' + CONF_LOW + '，建议核对';
      if (lowSkipped) msg += '；' + lowSkipped + ' 处置信低于 ' + CONF_MIN + ' 未替换，保留默认字体';
      if (failed) msg += '；' + failed + ' 处未能匹配，保留原设置';
      setStatus(msg, (lowSkipped || failed) ? 'busy' : undefined);
    } catch (e) {
      setStatus('一键替换失败：' + e.message, 'error');
    } finally {
      state.busy = false;
    }
  }

  /* ---------------- 框选统一替换（0.2.7） ---------------- */

  function regionItems() {
    const rect = state.region;
    if (!rect) return [];
    const words = (state.words || []).filter((w) => rectOverlapRatio(boxOf(w), rect) >= 0.5);
    const objs = canvas.getObjects().filter((o) => o instanceof IText && o.__word);
    const objByWi = new Map(objs.map((o) => [o.__word.i, o]));
    const hotByWi = new Map(state.hotspots.map((h) => [h.__word.i, h]));
    return words.map((w) => {
      const obj = objByWi.get(w.i) || null;
      const hotspot = hotByWi.get(w.i) || null;
      let kind;
      if (obj) kind = 'existing';                 // 已生成的文字对象：直接改字体字号
      else if (hotspot && hotspot.__done) kind = 'deleted'; // 已擦除但文字对象被删掉：跳过
      else kind = 'new';                          // 未点开：擦原字 + 新建文字
      return { w, obj, hotspot, kind };
    });
  }

  function updateRegionPanel() {
    const panel = $('panel-region');
    const has = !!state.region;
    panel.hidden = !has;
    if (!has) regionMsg('');
    if (has) {
      const items = regionItems();
      const ne = items.filter((i) => i.kind === 'existing').length;
      const nn = items.filter((i) => i.kind === 'new').length;
      const nd = items.filter((i) => i.kind === 'deleted').length;
      $('r-info').textContent = '区域 ' + state.region.w + '×' + state.region.h + '：识别文字 ' + items.length + ' 处（已生成 ' + ne + ' · 待生成 ' + nn + ' · 已删除跳过 ' + nd + '）';
      $('panel-empty').hidden = true;
    } else if (!state.activeText) {
      $('panel-empty').hidden = false;
    }
  }

  function setRegionMode(on) {
    state.regionMode = !!on;
    uiLog('region_mode', { on: state.regionMode });
    canvas.skipTargetFind = state.regionMode;
    const b = $('btn-region');
    if (b) b.classList.toggle('active', state.regionMode);
    $('c').classList.toggle('region-cursor', state.regionMode);
    if (state.regionMode) {
      canvas.discardActiveObject();
      canvas.requestRenderAll();
      setStatus('框选模式：在画布上按住拖出矩形区域（Esc 取消）', 'busy');
    }
  }

  function imgPoint(e) {
    const r = $('c').getBoundingClientRect();
    const x = ((e.clientX - r.left) / Math.max(1, r.width)) * state.imgW;
    const y = ((e.clientY - r.top) / Math.max(1, r.height)) * state.imgH;
    return { x: Math.max(0, Math.min(state.imgW, x)), y: Math.max(0, Math.min(state.imgH, y)) };
  }

  function dropRegion() {
    if (state.drag && state.drag.rect) canvas.remove(state.drag.rect);
    state.drag = null;
    if (state.regionRect) canvas.remove(state.regionRect);
    state.regionRect = null;
    state.region = null;
    updateRegionPanel();
  }

  function beginRegionDrag(e) {
    const p = imgPoint(e);
    if (state.regionRect) { canvas.remove(state.regionRect); state.regionRect = null; }
    state.region = null;
    regionMsg('');
    updateRegionPanel();
    const r = new Rect({
      left: p.x, top: p.y, width: 0, height: 0,
      fill: 'rgba(26,115,232,0.08)', stroke: '#1a73e8', strokeWidth: 1.5, strokeDashArray: [6, 4],
      strokeUniform: true, selectable: false, evented: false, objectCaching: false, excludeFromExport: true,
    });
    r.__region = true;
    canvas.add(r);
    state.drag = { x0: p.x, y0: p.y, rect: r };
    canvas.requestRenderAll();
  }

  function updateRegionDrag(e) {
    const p = imgPoint(e);
    const d = state.drag;
    d.lastP = p;
    d.rect.set({
      left: Math.min(d.x0, p.x), top: Math.min(d.y0, p.y),
      width: Math.abs(p.x - d.x0), height: Math.abs(p.y - d.y0),
    });
    canvas.requestRenderAll();
  }

  function cancelDrag() {
    if (!state.drag) return;
    uiLog('region_drag_cancel', { x0: state.drag.x0, y0: state.drag.y0 });
    canvas.remove(state.drag.rect);
    state.drag = null;
    setRegionMode(false);
    updateRegionPanel();
    canvas.requestRenderAll();
    setStatus('已取消框选');
  }

  function finishRegionDrag(lastP) {
    const d = state.drag;
    if (!d) return;
    state.drag = null;
    if (lastP) {
      d.rect.set({
        left: Math.min(d.x0, lastP.x), top: Math.min(d.y0, lastP.y),
        width: Math.abs(lastP.x - d.x0), height: Math.abs(lastP.y - d.y0),
      });
    }
    const w = Math.round(d.rect.width), h = Math.round(d.rect.height);
    if (w < 8 || h < 8) {
      uiLog('region_drag_too_small', { w: w, h: h });
      canvas.remove(d.rect);
      state.region = null;
      state.regionRect = null;
      setRegionMode(false);
      updateRegionPanel();
      canvas.requestRenderAll();
      regionErr('框选太小（' + w + '×' + h + '，至少 8×8 像素），请重新点「框选替换」拖框');
      return;
    }
    state.region = { x: Math.round(d.rect.left), y: Math.round(d.rect.top), w, h };
    state.regionRect = d.rect;
    setRegionMode(false);
    updateRegionPanel();
    canvas.requestRenderAll();
    const items = regionItems();
    if (!items.length) {
      uiLog('region_drag_empty', { region: state.region, words: (state.words || []).length });
      regionErr('框选区域 ' + w + '×' + h + ' 内没有识别文字，请重新点「框选替换」框选');
    } else {
      const ne = items.filter((i) => i.kind === 'existing').length;
      const nn = items.filter((i) => i.kind === 'new').length;
      const nd = items.filter((i) => i.kind === 'deleted').length;
      uiLog('region_drag_ok', { region: state.region, total: items.length, existing: ne, fresh: nn, deleted: nd });
      setStatus('已框选 ' + w + '×' + h + '：识别文字 ' + items.length + ' 处（已生成 ' + ne + ' · 待生成 ' + nn + ' · 已删除 ' + nd + '）→ 右侧选字体、填字号后点「应用到框内文字」');
    }
  }

  /* 把框内全部识别文字统一改成所选字体 / 字重 / 字号；未生成的识别词先擦原字再按新字体生成 */
  async function applyRegionFont() {
    uiLog('apply_click', { busy: !!state.busy, sid: state.sid || null, region: state.region || null, font: $('r-font').value || '', weight: $('r-weight').value || '', size: $('r-size').value || '' });
    if (state.busy) { setStatus('正在处理中，请稍候再点「应用到框内文字」', 'busy'); uiLog('apply_block_busy', {}); return; }
    if (!state.sid) { regionErr('请先选择图片', 'apply_block_noimg'); return; }
    if (!state.words || !state.words.length) { regionErr('还没有识别文字：请先点「识别文字」并框选区域', 'apply_block_noocr'); return; }
    if (!state.region) { regionErr('还没有框选区域：请先点「框选替换」，在画布上拖出矩形', 'apply_block_noregion'); return; }
    let items = [];
    try { items = regionItems(); } catch (e) { regionErr('框选内容解析失败：' + e.message, 'apply_block_items'); return; }
    if (!items.length) { regionErr('框选区域内没有识别文字，请重新框选', 'apply_block_noitem'); return; }
    const family = $('r-font').value;
    if (!family) { markField('r-font'); regionErr('请先在右侧「目标字体」下拉里选择字体', 'apply_block_nofont'); return; }
    const weight = $('r-weight').value || '400';
    const sizeRaw = $('r-size').value;
    const fs = parseFloat(sizeRaw);
    if (String(sizeRaw).trim() === '' || !isFinite(fs) || fs <= 0) { markField('r-size'); regionErr('目标字号为空：请在右侧「目标字号 px」输入框填数字（例如 24），灰色「如 24」只是占位提示', 'apply_block_nosize'); return; }
    if (fs < 4) { markField('r-size'); regionErr('目标字号过小：至少 4px', 'apply_block_small'); return; }
    const todo = items.filter((it) => it.kind !== 'deleted');
    if (!todo.length) { regionErr('框内识别文字均已删除，没有可替换的文字对象', 'apply_block_alldeleted'); return; }
    const news = todo.filter((it) => it.kind === 'new');
    clearMark();
    uiLog('apply_start', { family: family, weight: weight, fs: fs, existing: todo.length - news.length, fresh: news.length, items: todo.map((it) => it.kind + ':' + it.w.text.slice(0, 12)) });
    regionMsg('');
    state.busy = true;
    try {
      // 先取原字颜色（在任何擦除之前）
      const colors = new Map();
      for (const it of news) colors.set(it.w.i, sampleColor(it.w));
      let bg = null;
      for (let k = 0; k < news.length; k++) {
        const it = news[k];
        const b = boxOf(it.w);
        setStatus('框选替换：擦除原字 ' + (k + 1) + '/' + news.length + '…', 'busy');
        const r = await fetch('/api/inpaint', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: state.sid, x: b.x, y: b.y, w: b.w, h: b.h, grow: 4, mask: 'stroke', mode: $('opt-method').value || 'auto' }),
        });
        if (!r.ok) throw new Error(await r.text());
        const d = await r.json();
        state.version = d.version;
        bg = d.image;
        if (it.hotspot) {
          it.hotspot.__done = true;
          it.hotspot.set({ visible: false, evented: false, selectable: false });
        }
      }
      if (bg) await loadBackground(bg);
      let nExist = 0, nNew = 0;
      for (const it of todo) {
        if (it.kind === 'existing') {
          applyFixedFont(it.obj, family, weight, fs);
          it.obj.__fontLocked = true;
          it.obj.__lowConf = 0;
          nExist++;
        } else {
          const obj = makeTextFixed(it.w, it.w.text, colors.get(it.w.i), family, weight, fs);
          obj.__fontLocked = true;
          canvas.add(obj);
          nNew++;
        }
      }
      canvas.requestRenderAll();
      if (state.activeText) fillPanel(state.activeText);
      pushSnapshot();
      updateRegionPanel();
      const okMsg = '已统一替换框内 ' + (nExist + nNew) + ' 处文字（新生成 ' + nNew + ' 处）为 ' + family + ' ' + weight + ' · ' + round2(fs) + 'px';
      uiLog('apply_ok', { replaced: nExist + nNew, existing: nExist, fresh: nNew, family: family, weight: weight, fs: fs, version: state.version });
      setStatus(okMsg);
      regionMsg(okMsg, 'ok');
    } catch (e) {
      uiLog('apply_error', { msg: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 500) });
      regionErr('框选替换失败：' + (e && e.message ? e.message : e));
      updateRegionPanel();
      regionMsg('框选替换失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      state.busy = false;
    }
  }

  function clearRegion() {
    if (!state.region && !state.regionRect && !state.drag) return;
    uiLog('region_clear', { region: state.region || null });
    dropRegion();
    if (state.drag) state.drag = null;
    setRegionMode(false);
    canvas.requestRenderAll();
    if (!state.activeText) $('panel-empty').hidden = false;
    setStatus('已清除框选');
  }

  /* 把系统字体填进目标字体下拉（首次填充） */
  function populateRegionFonts(fonts) {
    const sel = $('r-font');
    if (!sel || sel.dataset.filled) return;
    sel.dataset.filled = '1';
    const gZh = document.createElement('optgroup');
    gZh.label = '系统中文字体';
    const gOther = document.createElement('optgroup');
    gOther.label = '其它字体';
    let nOther = 0;
    const seen = new Set(Array.from(sel.options).map((o) => o.value));
    for (const f of fonts || []) {
      const fam = f.family;
      if (!fam || fam.startsWith('.') || seen.has(fam)) continue;
      seen.add(fam);
      const o = document.createElement('option');
      o.value = fam;
      o.textContent = fam + (f.style ? ' · ' + f.style : '');
      if (f.zh) gZh.appendChild(o);
      else if (nOther++ < 40) gOther.appendChild(o);
    }
    if (gZh.children.length) sel.appendChild(gZh);
    if (gOther.children.length) sel.appendChild(gOther);
    sel.value = '';
  }

  async function loadFonts() {
    if (state.fontsLoaded) return;
    try {
      const r = await fetch('/api/fonts');
      if (!r.ok) return;
      const d = await r.json();
      const sel = $('f-font');
      const have = new Set(Array.from(sel.options).map((o) => o.value));
      const gZh = document.createElement('optgroup');
      gZh.label = '系统中文字体';
      const gOther = document.createElement('optgroup');
      gOther.label = '其它字体';
      let nOther = 0;
      for (const f of d.fonts || []) {
        const fam = f.family;
        if (!fam || fam.startsWith('.') || have.has(fam)) continue;
        have.add(fam);
        const o = document.createElement('option');
        o.value = fam;
        o.textContent = fam + (f.style ? ' · ' + f.style : '');
        if (f.zh) gZh.appendChild(o);
        else if (nOther++ < 40) gOther.appendChild(o);
      }
      if (gZh.children.length) sel.appendChild(gZh);
      if (gOther.children.length) sel.appendChild(gOther);
      populateRegionFonts(d.fonts || []);
      state.fontsLoaded = true;
    } catch (e) { /* 忽略：保留常用字体列表即可 */ }
  }

  function bindPanel() {
    ['f-text', 'f-font', 'f-weight', 'f-size', 'f-color', 'f-spacing', 'f-scalex', 'f-angle', 'f-stroke', 'f-x', 'f-y'].forEach((id) => {
      const el = $(id);
      el.addEventListener('input', applyPanel);
      el.addEventListener('change', applyPanel);
    });
    $('btn-fit').addEventListener('click', () => {
      const t = state.activeText;
      if (!t || !t.__word) return;
      fitText(t, t.__word);
      t.__fontLocked = true;
      fillPanel(t);
      pushSnapshot();
      setStatus('已按原框重新适配（字号 ' + round2(t.fontSize) + 'px）');
    });
    $('btn-del').addEventListener('click', () => {
      const t = state.activeText;
      if (!t) return;
      canvas.remove(t);
      canvas.discardActiveObject();
      canvas.requestRenderAll();
      showPanelEmpty();
      pushSnapshot();
      setStatus('已删除该文字对象');
    });
    $('btn-fontmatch').addEventListener('click', () => matchFont());
    // 0.2.6「一键替换所有识别字体」已暂停：按钮已从页面移除，函数与 /api/font_match_all 保留待恢复
    const bfa = $('btn-fontall');
    if (bfa) bfa.addEventListener('click', replaceAllFonts);
    const rsel = $('r-font');
    COMMON_FONTS.forEach(([v, label]) => {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      rsel.appendChild(o);
    });
    $('btn-region').addEventListener('click', () => {
      if (!state.sid) { setStatus('请先选择图片', 'error'); return; }
      if (!state.words || !state.words.length) { setStatus('还没有识别文字：请先点「识别文字」，再框选替换', 'error'); return; }
      setRegionMode(!state.regionMode);
      if (!state.regionMode) setStatus('已退出框选模式');
    });
    ['r-font', 'r-size'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', () => el.classList.remove('invalid'));
      el.addEventListener('change', () => el.classList.remove('invalid'));
    });
    $('btn-apply-region').addEventListener('click', applyRegionFont);
    $('btn-clear-region').addEventListener('click', clearRegion);
    const sel = $('f-font');
    COMMON_FONTS.forEach(([v, label]) => {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      sel.appendChild(o);
    });
  }

  /* ---------------- 导出 / 重置 ---------------- */

  async function exportPng() {
    if (!state.sid || state.busy) return;
    canvas.discardActiveObject();
    const hidden = [];
    canvas.getObjects().forEach((o) => {
      if ((o.__hotspot || o.__region) && o.visible) { o.visible = false; hidden.push(o); }
    });
    const z = canvas.getZoom();
    const cw = canvas.getWidth();
    const ch = canvas.getHeight();
    canvas.setDimensions({ width: state.imgW, height: state.imgH });
    canvas.setZoom(1);
    canvas.renderAll();
    let dataUrl;
    try {
      dataUrl = canvas.toDataURL({ format: 'png', multiplier: 1, enableRetinaScaling: false });
    } finally {
      canvas.setDimensions({ width: cw, height: ch });
      canvas.setZoom(z);
      hidden.forEach((o) => (o.visible = true));
      canvas.renderAll();
    }
    const fname = 'tugaigai_' + state.sid + '.png';
    // 原生壳（图改匠.app）：交给原生保存面板写盘；浏览器里仍走 <a download>
    const bridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.imgeditExport;
    if (bridge) {
      bridge.postMessage({ name: fname, dataUrl: dataUrl });
      setStatus('已导出 PNG（' + state.imgW + '×' + state.imgH + '）');
      return;
    }
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = fname;
    a.click();
    setStatus('已导出 PNG（' + state.imgW + '×' + state.imgH + '）');
  }

  async function resetAll() {
    if (!state.sid || state.busy) return;
    state.busy = true;
    try {
      const r = await fetch('/api/reset', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: state.sid }),
      });
      if (!r.ok) throw new Error(await r.text());
      const d = await r.json();
      state.version = 0;
      canvas.getObjects().slice().forEach((o) => canvas.remove(o));
      state.hotspots = [];
      state.words = [];
      state.snapshots = [];
      state.snapIdx = -1;
      state.region = null;
      state.regionRect = null;
      state.drag = null;
      state.regionMode = false;
      canvas.skipTargetFind = false;
      $('btn-region').classList.remove('active');
      $('c').classList.remove('region-cursor');
      updateRegionPanel();
      await loadBackground(d.image);
      applyZoom();
      showPanelEmpty();
      pushSnapshot();
      setStatus('已重置为原图');
    } catch (e) {
      setStatus('重置失败：' + e.message, 'error');
    } finally {
      state.busy = false;
    }
  }

  /* ---------------- 事件 ---------------- */

  function bindEvents() {
    $('btn-open').addEventListener('click', () => $('file').click());
    $('file').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) uploadFile(f);
      e.target.value = '';
    });
    $('btn-ocr').addEventListener('click', runOcr);
    $('btn-export').addEventListener('click', exportPng);
    $('btn-reset').addEventListener('click', resetAll);
    $('btn-undo').addEventListener('click', undo);
    $('btn-redo').addEventListener('click', redo);

    const stage = $('stage');
    stage.addEventListener('dragover', (e) => e.preventDefault());
    stage.addEventListener('drop', (e) => {
      e.preventDefault();
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) uploadFile(f);
    });

    canvas.on('mouse:down', (opt) => {
      if (state.regionMode) { beginRegionDrag(opt.e); return; }
      const t = opt.target;
      if (t && t.__hotspot && !t.__done) startEdit(t);
    });
    canvas.on('mouse:move', (opt) => { if (state.drag) updateRegionDrag(opt.e); });
    canvas.on('mouse:up', () => { if (state.drag) finishRegionDrag(); });
    canvas.on('selection:created', () => onSelection(true));
    canvas.on('selection:updated', () => onSelection(false));
    canvas.on('selection:cleared', () => { if (state.activeText) showPanelEmpty(); });
    canvas.on('object:modified', () => { onSelection(); schedulePush(200); });
    canvas.on('text:changed', () => { onSelection(); schedulePush(400); });

    // 拖框兜底：鼠标在画布外松开（右侧面板 / 浏览器边缘）也能完成框选
    window.addEventListener('mousemove', (e) => {
      if (state.drag) updateRegionDrag(e);
    });
    window.addEventListener('mouseup', (e) => {
      if (!state.drag) return;
      const r = $('c').getBoundingClientRect();
      const p = {
        x: Math.max(0, Math.min(state.imgW, ((e.clientX - r.left) / Math.max(1, r.width)) * state.imgW)),
        y: Math.max(0, Math.min(state.imgH, ((e.clientY - r.top) / Math.max(1, r.height)) * state.imgH)),
      };
      finishRegionDrag(p);
    });
    window.addEventListener('error', (e) => {
      uiLog('js_error', { msg: e.message || '', src: (e.filename || '').split('/').pop(), line: e.lineno || 0, col: e.colno || 0 });
    });
    window.addEventListener('unhandledrejection', (e) => {
      uiLog('js_rejection', { msg: String(e.reason && e.reason.message || e.reason || '').slice(0, 300) });
    });
    window.addEventListener('resize', () => { if (state.imgW) applyZoom(); });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (state.drag) { cancelDrag(); return; }
        if (state.regionMode) { setRegionMode(false); setStatus('已退出框选模式'); return; }
        return;
      }
      const meta = e.metaKey || e.ctrlKey;
      if (!meta) return;
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return;
      const k = (e.key || '').toLowerCase();
      if (k === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
      }
    });
  }

  function onSelection(reselect) {
    const t = canvas.getActiveObject();
    if (t instanceof IText) {
      const changed = state.activeText !== t;
      state.activeText = t;
      showPanelEdit(t);
      if (reselect && changed) autoMatchOnReselect(t);
    } else if (t && t.__hotspot) {
      canvas.discardActiveObject();
      canvas.requestRenderAll();
      if (state.activeText) showPanelEmpty();
    } else if (!t) {
      if (state.activeText) showPanelEmpty();
    }
  }

  /* ---------------- 启动 ---------------- */

  bindPanel();
  bindEvents();
  updateHistory();
  setStatus('选一张图片开始');

  window.__imgEdit = { state, canvas, measureInk, _api: { uploadFile, runOcr, exportPng, resetAll, undo, redo, matchFont, replaceAllFonts, applyRegionFont, setRegionMode, clearRegion, regionItems, uiLog, CONF_MIN, CONF_LOW } };
})();
