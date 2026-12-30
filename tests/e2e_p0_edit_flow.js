// 图改匠 P0 端到端验证：Chrome headless 走完整改字流程
const puppeteer = require('puppeteer-core');
const fs = require('fs');
const path = require('path');

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BASE = 'http://127.0.0.1:8765';
const OUT = '/tmp/img_edit_e2e';
const DL = path.join(OUT, 'downloads');

(async () => {
  fs.mkdirSync(DL, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1440,900', '--font-render-hinting=none'],
    defaultViewport: { width: 1440, height: 900 },
  });
  const page = await browser.newPage();
  const logs = [];
  page.on('console', (m) => logs.push('[console] ' + m.type() + ': ' + m.text()));
  page.on('pageerror', (e) => logs.push('[pageerror] ' + e.message));
  page.on('requestfailed', (r) => logs.push('[reqfail] ' + r.url() + ' ' + r.failure().errorText));

  const client = await page.createCDPSession();
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL, eventsEnabled: true });

  await page.goto(BASE + '/', { waitUntil: 'networkidle0' });
  await page.screenshot({ path: path.join(OUT, '01-init.png') });

  // 1) 上传
  const input = await page.$('#file');
  await input.uploadFile('/tmp/testdoc.png');
  await page.waitForFunction(() => window.__imgEdit.state.sid && window.__imgEdit.state.imgW > 0, { timeout: 20000 });
  await page.screenshot({ path: path.join(OUT, '02-loaded.png') });
  const size = await page.evaluate(() => ({ w: window.__imgEdit.state.imgW, h: window.__imgEdit.state.imgH, scale: window.__imgEdit.state.scale }));
  console.log('loaded', JSON.stringify(size));

  // 2) OCR
  await page.click('#btn-ocr');
  await page.waitForFunction(() => window.__imgEdit.state.hotspots.length > 0, { timeout: 60000 });
  const n = await page.evaluate(() => window.__imgEdit.state.hotspots.length);
  console.log('hotspots', n);
  await page.screenshot({ path: path.join(OUT, '03-ocr.png') });

  // 3) 点击第 3 个热区（索引 2：请参会嘉宾于会前完成报名登记。）
  const pt = await page.evaluate(() => {
    const s = window.__imgEdit.state;
    const hs = s.hotspots[2];
    const w = hs.__word;
    const cv = document.getElementById('c');
    const r = cv.getBoundingClientRect();
    return { x: r.left + (w.x + w.w / 2) * s.scale, y: r.top + (w.y + w.h / 2) * s.scale, word: w.text };
  });
  console.log('click word', JSON.stringify(pt));
  await page.mouse.click(pt.x, pt.y);
  await page.waitForFunction(() => !!window.__imgEdit.state.activeText, { timeout: 30000 });
  await page.screenshot({ path: path.join(OUT, '04-erased.png') });

  const before = await page.evaluate(() => {
    const t = window.__imgEdit.state.activeText;
    return { text: t.text, fontSize: t.fontSize, left: t.left, top: t.top, fill: t.fill, font: t.fontFamily, box: t.__word };
  });
  console.log('created text obj', JSON.stringify(before));

  // 4) 改文字
  const newText = '请参会嘉宾于会前完成登记。';
  await page.evaluate((s) => {
    const el = document.getElementById('f-text');
    el.value = s;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, newText);
  await page.waitForFunction((s) => window.__imgEdit.state.activeText.text === s, { timeout: 10000 }, newText);
  await page.screenshot({ path: path.join(OUT, '05-edited.png') });

  const after = await page.evaluate(() => {
    const t = window.__imgEdit.state.activeText;
    return { text: t.text, fontSize: t.fontSize, left: t.left, top: t.top, fill: t.fill, width: t.width };
  });
  console.log('after edit', JSON.stringify(after));

  // 5) 导出
  await page.click('#btn-export');
  await new Promise((r) => setTimeout(r, 2500));
  const files = fs.readdirSync(DL);
  console.log('downloads', JSON.stringify(files));

  console.log('--- logs ---');
  console.log(logs.join('\n') || '(none)');
  await browser.close();
})().catch((e) => {
  console.error('E2E FAIL', e);
  process.exit(1);
});
