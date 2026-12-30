// P1 e2e：撤销/重做、字体识别候选、系统字体、角度/描边、导出
const puppeteer = require('puppeteer-core');
const fs = require('fs');
const path = require('path');

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BASE = 'http://127.0.0.1:8765';
const OUT = '/tmp/img_edit_e2e';
const DL = path.join(OUT, 'downloads_p1');

(async () => {
  fs.mkdirSync(DL, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1440,900'],
    defaultViewport: { width: 1440, height: 900 },
  });
  const page = await browser.newPage();
  const logs = [];
  page.on('console', (m) => { if (m.type() === 'error') logs.push('[console] ' + m.text()); });
  page.on('pageerror', (e) => logs.push('[pageerror] ' + e.message));
  const client = await page.createCDPSession();
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL, eventsEnabled: true });

  const txt = (sel) => page.$eval(sel, (el) => el.textContent);
  const wait = (fn, arg, t = 30000) => page.waitForFunction(fn, { timeout: t }, arg);

  await page.goto(BASE + '/', { waitUntil: 'networkidle0' });
  await (await page.$('#file')).uploadFile('/tmp/testdoc.png');
  await wait(() => window.__imgEdit.state.sid, null, 20000);
  console.log('1 upload ok, snapIdx', await page.evaluate(() => window.__imgEdit.state.snapIdx));

  await page.click('#btn-ocr');
  await wait(() => window.__imgEdit.state.hotspots.length > 0, null, 60000);
  console.log('2 ocr ok, hotspots', await page.evaluate(() => window.__imgEdit.state.hotspots.length),
    'snapIdx', await page.evaluate(() => window.__imgEdit.state.snapIdx));

  // click hotspot 2
  const pt = await page.evaluate(() => {
    const s = window.__imgEdit.state, w = s.hotspots[2].__word;
    const r = document.getElementById('c').getBoundingClientRect();
    return { x: r.left + (w.x + w.w / 2) * s.scale, y: r.top + (w.y + w.h / 2) * s.scale };
  });
  await page.mouse.click(pt.x, pt.y);
  await wait(() => !!window.__imgEdit.state.activeText);
  console.log('3 edit created', JSON.stringify(await page.evaluate(() => {
    const t = window.__imgEdit.state.activeText;
    return { v: window.__imgEdit.state.version, text: t.text, size: t.fontSize, fill: t.fill };
  })));

  // edit text through textarea
  await page.evaluate(() => {
    const el = document.getElementById('f-text');
    el.value = '请参会嘉宾于会前完成登记。';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await wait(() => window.__imgEdit.state.activeText.text === '请参会嘉宾于会前完成登记。');
  await new Promise((r) => setTimeout(r, 900)); // let debounce snapshot
  console.log('4 text edited, snapshots', await page.evaluate(() => window.__imgEdit.state.snapshots.length));

  // undo -> should revert to before edit-added? snapshots: [0 upload, 1 ocr, 2 edit, 3 text-edit(debounce)]
  const before = await page.evaluate(() => ({ snap: window.__imgEdit.state.snapIdx, texts: window.__imgEdit.state.snapshots[window.__imgEdit.state.snapIdx].texts.length }));
  console.log('  before undo', JSON.stringify(before));
  await page.click('#btn-undo');
  await new Promise((r) => setTimeout(r, 1200));
  const afterUndo = await page.evaluate(() => ({
    snap: window.__imgEdit.state.snapIdx,
    nTexts: document.querySelectorAll('#btn-undo').length && window.__imgEdit.state.activeText,
    objs: window.__imgEdit.canvas.getObjects().filter((o) => o instanceof fabric.IText).length,
    ver: window.__imgEdit.state.version,
    text: window.__imgEdit.state.snapshots[window.__imgEdit.state.snapIdx].texts.map((t) => t.text),
  }));
  console.log('  after undo', JSON.stringify(afterUndo));

  await page.click('#btn-redo');
  await new Promise((r) => setTimeout(r, 1200));
  console.log('  after redo', JSON.stringify(await page.evaluate(() => ({
    snap: window.__imgEdit.state.snapIdx,
    objs: window.__imgEdit.canvas.getObjects().filter((o) => o instanceof fabric.IText).length,
    ver: window.__imgEdit.state.version,
    text: window.__imgEdit.state.snapshots[window.__imgEdit.state.snapIdx].texts.map((t) => t.text),
  }))));

  // select the text object to open panel
  await page.evaluate(() => {
    const c = window.__imgEdit.canvas;
    const t = c.getObjects().find((o) => o instanceof fabric.IText);
    c.setActiveObject(t);
    c.requestRenderAll();
  });
  await new Promise((r) => setTimeout(r, 500));
  const panelVisible = await page.evaluate(() => !document.getElementById('panel-edit').hidden);
  console.log('5 panel after reselect', panelVisible);

  // font match
  await page.click('#btn-fontmatch');
  await wait(() => document.querySelectorAll('#font-cands .cand').length > 0, null, 60000);
  const cands = await page.evaluate(() => Array.from(document.querySelectorAll('#font-cands .cand')).map((b) => b.textContent));
  console.log('6 font candidates', JSON.stringify(cands));

  await page.click('#font-cands .cand');
  await new Promise((r) => setTimeout(r, 600));
  console.log('  font applied ->', await page.evaluate(() => window.__imgEdit.state.activeText.fontFamily));

  // weight 700 + angle + stroke
  await page.evaluate(() => {
    const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
    set('f-weight', '700');
    set('f-stroke', '1');
    set('f-angle', '2');
  });
  await new Promise((r) => setTimeout(r, 600));
  console.log('7 props', JSON.stringify(await page.evaluate(() => {
    const t = window.__imgEdit.state.activeText;
    return { w: t.fontWeight, stroke: t.stroke, sw: t.strokeWidth, angle: t.angle };
  })));

  // select system font option count
  console.log('  font options', await page.evaluate(() => document.getElementById('f-font').options.length));

  await page.screenshot({ path: OUT + '/p1_final.png' });

  // export
  await page.click('#btn-export');
  await new Promise((r) => setTimeout(r, 2500));
  console.log('8 downloads', JSON.stringify(fs.readdirSync(DL)));

  console.log('errors:', logs.length ? logs.join('\n') : '(none)');
  await browser.close();
})().catch((e) => { console.error('E2E P1 FAIL', e); process.exit(1); });
