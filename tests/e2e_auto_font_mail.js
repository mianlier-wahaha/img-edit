const puppeteer = require('puppeteer-core');
const fs = require('fs');
const path = require('path');

(async () => {
  const browser = await puppeteer.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: 'new', args: ['--no-sandbox', '--disable-gpu'], defaultViewport: { width: 1440, height: 900 },
  });
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.goto('http://127.0.0.1:8765/', { waitUntil: 'networkidle0' });
  await (await page.$('#file')).uploadFile('/Users/mianlier/Desktop/iShot_2026-12-29_14.01.41.png');
  await page.waitForFunction(() => window.__imgEdit.state.snapIdx >= 0, { timeout: 20000 });
  await page.click('#btn-ocr');
  await page.waitForFunction(() => window.__imgEdit.state.hotspots.length > 0, { timeout: 90000 });
  const info = await page.evaluate(() => window.__imgEdit.state.words.map((w) => ({ i: w.i, text: w.text, x: w.x, y: w.y, w: w.w, h: w.h, ink: w.ink })));

  for (const target of ['确认', '杨经理你好：']) {
    const w = info.find((x) => x.text === target);
    if (!w) { console.log('not found', target); continue; }
    const pt = await page.evaluate((i) => {
      const s = window.__imgEdit.state, h = s.hotspots.find((o) => o.__word.i === i);
      const r = document.getElementById('c').getBoundingClientRect();
      return { x: r.left + (h.left + h.width / 2) * s.scale, y: r.top + (h.top + h.height / 2) * s.scale };
    }, w.i);
    await page.mouse.click(pt.x, pt.y);
    await page.waitForFunction((i) => { const a = window.__imgEdit.state.activeText; return a && a.__word && a.__word.i === i && a.fontFamily; }, { timeout: 60000 }, w.i);
    await page.waitForFunction(() => !window.__imgEdit.state.busy, { timeout: 30000 });
    await new Promise((r) => setTimeout(r, 900)); // auto font match
    const st = await page.evaluate(() => {
      const s = window.__imgEdit.state, a = s.activeText;
      return { font: a.fontFamily, weight: a.fontWeight, fs: a.fontSize, left: a.left, top: a.top,
               status: document.getElementById('status').textContent,
               cands: Array.from(document.querySelectorAll('#font-cands .cand')).slice(0, 3).map((b) => b.textContent) };
    });
    console.log(target, 'ink', JSON.stringify(w.ink), '->', JSON.stringify(st));
    if (target === '确认') {
      // 改成 确认哈哈哈
      await page.focus('#f-text');
      await page.evaluate(() => { const el = document.getElementById('f-text'); el.value = '确认哈哈哈'; el.dispatchEvent(new Event('input', { bubbles: true })); });
      await new Promise((r) => setTimeout(r, 600));
      const st2 = await page.evaluate(() => { const a = window.__imgEdit.state.activeText; return { font: a.fontFamily, weight: a.fontWeight, fs: a.fontSize, text: a.text }; });
      console.log('after edit', JSON.stringify(st2));
      // 截图
      const clip = await page.evaluate(() => {
        const s = window.__imgEdit.state, r = document.getElementById('c').getBoundingClientRect();
        return { x: r.left + 20 * s.scale, y: r.top + 450 * s.scale, width: 500 * s.scale, height: 120 * s.scale };
      });
      await page.evaluate(() => { window.__imgEdit.canvas.discardActiveObject(); window.__imgEdit.canvas.requestRenderAll(); });
      await new Promise((r) => setTimeout(r, 300));
      await page.screenshot({ path: '/tmp/img_edit_e2e/mail_after.png', clip });
      // 导出
      const dl = '/tmp/img_edit_e2e/downloads_mail';
      fs.mkdirSync(dl, { recursive: true });
      const client = await page.createCDPSession();
      await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl, eventsEnabled: true });
      await page.click('#btn-export');
      await new Promise((r) => setTimeout(r, 1500));
      console.log('downloaded', fs.readdirSync(dl).join(','));
    }
  }
  await browser.close();
})();
