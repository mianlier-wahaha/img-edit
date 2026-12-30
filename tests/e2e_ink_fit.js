const puppeteer = require('puppeteer-core');
(async () => {
  const browser = await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless:'new', args:['--no-sandbox','--disable-gpu'], defaultViewport:{width:1440,height:900}});
  const page = await browser.newPage();
  page.on('pageerror', e => console.log('[pageerror]', e.message));
  await page.goto('http://127.0.0.1:8765/', {waitUntil:'networkidle0'});
  await (await page.$('#file')).uploadFile('/tmp/sizes.png');
  await page.waitForFunction(() => window.__imgEdit.state.snapIdx >= 0, {timeout:20000});
  const ocr = await page.evaluate(async () => {
    const s = window.__imgEdit.state;
    const r = await fetch('/api/ocr', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:s.sid})});
    return await r.json();
  });
  await page.evaluate(async () => { await window.__imgEdit._api.runOcr(); });
  await page.waitForFunction(() => window.__imgEdit.state.hotspots.length > 0, {timeout:90000});
  const words = await page.evaluate(() => window.__imgEdit.state.words.map(w => ({i:w.i,text:w.text,x:w.x,y:w.y,w:w.w,h:w.h,ink:w.ink})));
  console.log('OCR words', words.length, 'with ink', words.filter(w => w.ink).length);
  const sizes=[10,12,14,16,18,20,24,32,48];
  let bad=0;
  for (const w of words) {
    const row = Math.round((w.y-40)/90);
    const fs0 = sizes[row % sizes.length];
    const r = w.ink || {x:w.x,y:w.y,w:w.w,h:w.h};
    // click hotspot center (rect is ink box)
    const pt = await page.evaluate((i) => { const s = window.__imgEdit.state, h = s.hotspots.find(o => o.__word.i === i), rect = document.getElementById('c').getBoundingClientRect(); const cx = h.left + h.width/2, cy = h.top + h.height/2; return {x: rect.left + cx*s.scale, y: rect.top + cy*s.scale}; }, w.i);
    await page.mouse.click(pt.x, pt.y);
    await page.waitForFunction((i) => { const a = window.__imgEdit.state.activeText; return a && a.__word && a.__word.i === i; }, {timeout:60000}, w.i);
    const t = await page.evaluate(() => { const a = window.__imgEdit.state.activeText; const m = window.__imgEdit.measureInk(a.text, a.fontFamily, String(a.fontWeight)); return {fs:a.fontSize, left:a.left, top:a.top, m}; });
    const newInkH = t.fs * t.m.h, newInkY = t.top + t.m.top * t.fs, newInkX = t.left + t.m.left * t.fs;
    const dh = newInkH - r.h, dy = newInkY - r.y, dx = newInkX - r.x;
    const flag = (Math.abs(dh) > 1.2 || Math.abs(dy) > 1.2 || Math.abs(dx) > 1.2) ? ' <== BAD' : '';
    if (flag) bad++;
    console.log(`#${w.i} ${fs0}px orig box ${w.w}x${w.h} ink ${r.w}x${r.h} -> fs ${t.fs.toFixed(2)} newInk ${newInkX.toFixed(1)},${newInkY.toFixed(1)} h ${newInkH.toFixed(2)}  Δh ${dh.toFixed(2)} Δy ${dy.toFixed(2)} Δx ${dx.toFixed(2)}${flag}`);
    await page.click('#btn-undo');
    await page.waitForFunction(() => !window.__imgEdit.state.busy, {timeout:20000});
    await new Promise(res => setTimeout(res, 350));
  }
  console.log('bad', bad);
  await page.screenshot({path:'/tmp/img_edit_e2e/after_fix.png'});
  await browser.close();
})();
