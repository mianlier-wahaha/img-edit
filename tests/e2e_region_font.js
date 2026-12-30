/* 验证「同一区域字体识别一致」：依次点击签名区 8 个词，记录自动套用的字体，并导出整图。 */
const puppeteer = require('puppeteer-core');
const fs = require('fs');

const TARGETS = [
  '确认',
  '杨诚潇 Yang,Chengxiao',
  '战略规划部 Strategy & Planning Department',
  '中国重型汽车集团有限公司',
  '手机/Mob:',
  '邮箱/E-mail:',
  '地址/Address',
  'Future Technology Building',
];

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
  const info = await page.evaluate(() => window.__imgEdit.state.words.map((w) => ({ i: w.i, text: w.text, ink: w.ink })));

  const out = [];
  for (const key of TARGETS) {
    const w = info.find((x) => x.text.startsWith(key));
    if (!w) { console.log('MISSING', key); continue; }
    const pt = await page.evaluate((i) => {
      const s = window.__imgEdit.state, h = s.hotspots.find((o) => o.__word.i === i);
      const r = document.getElementById('c').getBoundingClientRect();
      return { x: r.left + (h.left + h.width / 2) * s.scale, y: r.top + (h.top + h.height / 2) * s.scale };
    }, w.i);
    const t0 = Date.now();
    await page.mouse.click(pt.x, pt.y);
    await page.waitForFunction((i) => {
      const a = window.__imgEdit.state.activeText;
      return a && a.__word && a.__word.i === i;
    }, { timeout: 60000 }, w.i);
    await page.waitForFunction(() => {
      const s = window.__imgEdit.state;
      return !s.busy && document.querySelectorAll('#font-cands .cand').length > 0;
    }, { timeout: 60000 });
    const ms = Date.now() - t0;
    const st = await page.evaluate(() => {
      const a = window.__imgEdit.state.activeText;
      return {
        font: a.fontFamily, weight: a.fontWeight, fs: Math.round(a.fontSize * 100) / 100,
        cands: Array.from(document.querySelectorAll('#font-cands .cand')).map((b) => b.textContent),
        status: document.getElementById('status').textContent,
      };
    });
    out.push({ key, ms, ...st });
    console.log(`${String(ms).padStart(5)}ms  ${key.slice(0, 18).padEnd(20)} -> ${st.font} ${st.weight} ${st.fs}px  | ${st.cands.slice(0, 3).join(' / ')}`);
  }
  const dl = '/tmp/img_edit_e2e/downloads_region';
  fs.mkdirSync(dl, { recursive: true });
  for (const f of fs.readdirSync(dl)) fs.unlinkSync(dl + '/' + f);
  const client = await page.createCDPSession();
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl, eventsEnabled: true });
  await page.click('#btn-export');
  await new Promise((r) => setTimeout(r, 1800));
  console.log('exported', fs.readdirSync(dl).join(','));
  await browser.close();
})();
