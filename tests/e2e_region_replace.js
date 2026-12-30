/* 验证 0.2.7：框选统一替换字体字号（暂停一键替换按钮）+ 提示与边界。
   用法：先启动服务，再 NODE_PATH=/tmp/img_edit_e2e/node_modules node tests/e2e_region_replace.js */
const puppeteer = require('puppeteer-core');
const fs = require('fs');

const IMG = '/Users/mianlier/Desktop/iShot_2026-12-29_14.01.41.png';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    headless: 'new', args: ['--no-sandbox', '--disable-gpu'], defaultViewport: { width: 1440, height: 900 },
  });
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.goto('http://127.0.0.1:8765/', { waitUntil: 'networkidle0' });

  const fails = [];
  const check = (name, ok, extra) => {
    if (!ok) fails.push(name);
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' — ' + extra : ''));
  };
  const status = () => page.evaluate(() => {
    const el = document.getElementById('status');
    return { text: el.textContent, cls: el.className };
  });
  const snapObjs = () => page.evaluate(() => {
    const s = window.__imgEdit.state;
    return {
      v: s.version,
      texts: window.__imgEdit.canvas.getObjects().filter((o) => o instanceof fabric.IText).map((o) => {
        const m = window.__imgEdit.measureInk(o.text, o.fontFamily, String(o.fontWeight));
        return {
          wi: o.__word ? o.__word.i : -1, text: o.text, family: o.fontFamily, weight: String(o.fontWeight),
          fs: o.fontSize, fill: o.fill, locked: !!o.__fontLocked,
          inkX: o.left + m.left * o.fontSize, inkY: o.top + m.top * o.fontSize,
          inkH: m.h * o.fontSize, inkW: m.w * o.fontSize,
        };
      }),
    };
  });
  const toClient = async (x, y) => page.evaluate((x, y) => {
    const s = window.__imgEdit.state, r = document.getElementById('c').getBoundingClientRect();
    return { x: r.left + (x / s.imgW) * r.width, y: r.top + (y / s.imgH) * r.height };
  }, x, y);
  const drag = async (x0, y0, x1, y1) => {
    const a = await toClient(x0, y0), b = await toClient(x1, y1);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
    await page.mouse.move(b.x, b.y, { steps: 4 });
    await page.mouse.up();
    await sleep(200);
  };

  // 0) 一键替换按钮已暂停
  const btns = await page.evaluate(() => ({
    fontall: !!document.getElementById('btn-fontall'),
    region: !!document.getElementById('btn-region'),
  }));
  check('「一键替换所有识别字体」按钮已隐藏', !btns.fontall);
  check('「框选替换」按钮存在', btns.region);

  // 1) 无图点框选替换 → 提示
  await page.click('#btn-region');
  let st = await status();
  check('无图时框选提示', /请先选择图片/.test(st.text), st.text);

  // 2) 上传 + OCR
  await (await page.$('#file')).uploadFile(IMG);
  await page.waitForFunction(() => window.__imgEdit.state.snapIdx >= 0, { timeout: 20000 });
  await page.click('#btn-ocr');
  await page.waitForFunction(() => window.__imgEdit.state.hotspots.length > 0, { timeout: 90000 });
  const enabled = await page.evaluate(() => !document.getElementById('btn-region').disabled);
  check('识别文字后「框选替换」可用', enabled);

  const info = await page.evaluate(() => window.__imgEdit.state.words.map((w) => ({ i: w.i, text: w.text, ink: w.ink || w })));

  // 3) 先点「确认」生成一个已有文字对象（区域外），验证不受框选替换影响
  const cw = info.find((x) => x.text.startsWith('确认'));
  {
    const pt = await toClient(cw.ink.x + cw.ink.w / 2, cw.ink.y + cw.ink.h / 2);
    await page.mouse.click(pt.x, pt.y);
    await page.waitForFunction((i) => {
      const s = window.__imgEdit.state, a = s.activeText;
      return !s.busy && a && a.__word && a.__word.i === i && document.querySelectorAll('#font-cands .cand').length > 0;
    }, { timeout: 60000 }, cw.i);
  }
  const before = await snapObjs();
  const confirmBefore = before.texts.find((t) => t.wi === cw.i);

  // 4) 进入框选模式，框住签名两行（未点开的词）
  await page.click('#btn-region');
  const mode = await page.evaluate(() => ({
    active: document.getElementById('btn-region').classList.contains('active'),
    cursor: document.getElementById('c').classList.contains('region-cursor'),
    skip: window.__imgEdit.canvas.skipTargetFind,
  }));
  check('进入框选模式（按钮激活/十字光标/屏蔽对象点选）', mode.active && mode.cursor && mode.skip, JSON.stringify(mode));

  const sig1 = info.find((x) => x.text.startsWith('杨诚潇 Yang,Chengxiao'));
  const sig2 = info.find((x) => x.text.startsWith('战略规划部'));
  const pad = 4;
  const rx0 = Math.min(sig1.ink.x, sig2.ink.x) - pad, ry0 = Math.min(sig1.ink.y, sig2.ink.y) - pad;
  const rx1 = Math.max(sig1.ink.x + sig1.ink.w, sig2.ink.x + sig2.ink.w) + pad, ry1 = Math.max(sig1.ink.y + sig1.ink.h, sig2.ink.y + sig2.ink.h) + pad;
  await drag(rx0, ry0, rx1, ry1);

  const reg = await page.evaluate(() => {
    const s = window.__imgEdit.state;
    const items = window.__imgEdit._api.regionItems();
    return {
      region: s.region, mode: s.regionMode,
      total: items.length,
      kinds: items.map((it) => it.kind),
      existing: items.filter((it) => it.kind === 'existing').length,
      fresh: items.filter((it) => it.kind === 'new').length,
      panelHidden: document.getElementById('panel-region').hidden,
      infoText: document.getElementById('r-info').textContent,
      rectCount: window.__imgEdit.canvas.getObjects().filter((o) => o.__region).length,
    };
  });
  console.log('框选结果：', JSON.stringify(reg));
  check('拖框生成区域并退出框选模式', !!reg.region && !reg.mode && reg.rectCount === 1, JSON.stringify(reg.region));
  check('框内命中识别文字（含未生成/待生成）', reg.total >= 2 && reg.fresh >= 2 && reg.total === reg.kinds.length, `total=${reg.total} fresh=${reg.fresh}`);
  check('区域面板显示且提示数量', !reg.panelHidden && /识别文字 \d+ 处/.test(reg.infoText), reg.infoText);

  // 5) 未选字体 → 阻止 + 明确提示
  await page.click('#btn-apply-region');
  st = await status();
  check('未选字体时阻止并提示', /请先在右侧「目标字体」/.test(st.text) && /error/.test(st.cls), st.text);

  // 6) 选字体但未填字号 → 阻止 + 明确提示
  await page.select('#r-font', 'Microsoft YaHei');
  await page.click('#btn-apply-region');
  st = await status();
  check('未填字号时阻止并提示', /目标字号为空/.test(st.text) && /error/.test(st.cls), st.text);

  // 7) 填字号 20，应用
  await page.$eval('#r-size', (el) => { el.value = '20'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.click('#btn-apply-region');
  await page.waitForFunction(() => {
    const s = window.__imgEdit.state;
    return !s.busy && /已统一替换框内|框选替换失败/.test(document.getElementById('status').textContent);
  }, { timeout: 180000 });
  st = await status();
  console.log('应用结果：', st.text);
  check('应用成功状态', /已统一替换框内 \d+ 处文字/.test(st.text), st.text);

  const after = await snapObjs();
  const regionWi = await page.evaluate(() => window.__imgEdit._api.regionItems().map((it) => it.w.i));
  check('背景版本按新生成词数递增', after.v === before.v + reg.fresh, `v ${before.v} -> ${after.v}（新生成 ${reg.fresh}）`);
  check('已生成文字对象数量增加', after.texts.length === before.texts.length + reg.fresh, `${before.texts.length} -> ${after.texts.length}`);
  const regSet = new Set(regionWi);
  const inside = after.texts.filter((t) => regSet.has(t.wi));
  const outside = after.texts.filter((t) => !regSet.has(t.wi));
  check('框内全部文字统一为 微软雅黑 400 · 20px',
    inside.length === reg.total && inside.every((t) => t.family === 'Microsoft YaHei' && t.weight === '400' && t.fs === 20 && t.locked),
    inside.map((t) => `${t.text.slice(0, 6)}:${t.family}/${t.weight}/${t.fs}`).join(' | '));
  check('框内文字内容保持 OCR 原文',
    inside.every((t) => { const w = info.find((x) => x.i === t.wi); return w && t.text === w.text; }));
  const posOk = inside.every((t) => {
    const w = info.find((x) => x.i === t.wi);
    const dx = Math.abs(t.inkX - w.ink.x), dyc = Math.abs((t.inkY + t.inkH / 2) - (w.ink.y + w.ink.h / 2));
    return dx <= 2.5 && dyc <= 2.5;
  });
  check('新文字墨迹左缘/垂直中心对齐原词框（±2.5px）', posOk);
  check('框外「确认」文字未受影响', !!outside.find((t) => t.wi === cw.i && t.family === confirmBefore.family && t.fs === confirmBefore.fs && t.fill === confirmBefore.fill),
    outside.length ? `${outside[0].family}/${outside[0].fs}` : '');
  check('新生成文字图形层无残留热区框', await page.evaluate((wiset) => {
    const s = window.__imgEdit.state;
    return s.hotspots.filter((h) => wiset.includes(h.__word.i)).every((h) => h.__done && !h.visible);
  }, regionWi));

  // 8) 面板计数刷新为已生成
  const infoAfter = await page.evaluate(() => ({ text: document.getElementById('r-info').textContent, kinds: window.__imgEdit._api.regionItems().map((it) => it.kind) }));
  check('面板刷新为已生成', /已生成 \d+ · 待生成 0/.test(infoAfter.text) && infoAfter.kinds.every((k) => k === 'existing'), infoAfter.text);

  // 9) 空区域：找一块没有识别文字的空白处再框
  const blank = await page.evaluate((info) => {
    const s = window.__imgEdit.state, W = s.imgW, H = s.imgH, rw = Math.min(80, W * 0.1), rh = Math.min(50, H * 0.05);
    const cands = [];
    for (let gy = 0; gy <= 9; gy++) for (let gx = 0; gx <= 9; gx++) cands.push({ x: (W - rw) * gx / 9, y: (H - rh) * gy / 9, w: rw, h: rh });
    for (const r of cands) {
      const hit = info.some((w) => !(w.ink.x + w.ink.w < r.x || w.ink.x > r.x + r.w || w.ink.y + w.ink.h < r.y || w.ink.y > r.y + r.h));
      if (!hit) return r;
    }
    return null;
  }, info);
  if (blank) {
    await page.click('#btn-clear-region');
    await page.click('#btn-region');
    await drag(blank.x, blank.y, blank.x + blank.w, blank.y + blank.h);
    st = await status();
    const cnt = await page.evaluate(() => window.__imgEdit._api.regionItems().length);
    check('空白区域框选提示无识别文字', cnt === 0 ? /内没有识别文字/.test(st.text) && /error/.test(st.cls) : true, `cnt=${cnt} ${st.text}`);
  } else {
    console.log('SKIP 找不到空白矩形');
  }

  // 10) 撤销整次框选替换
  await page.click('#btn-undo');
  await page.waitForFunction(() => !window.__imgEdit.state.busy && /已回退/.test(document.getElementById('status').textContent), { timeout: 30000 });
  const undone = await snapObjs();
  check('撤销回到应用前（对象数/版本回退）', undone.texts.length === before.texts.length && undone.v === before.v, `texts=${undone.texts.length} v=${undone.v}`);
  await page.click('#btn-redo');
  await page.waitForFunction(() => !window.__imgEdit.state.busy && /已回退/.test(document.getElementById('status').textContent), { timeout: 30000 });
  const redone = await snapObjs();
  check('重做恢复框选替换结果', redone.texts.length === after.texts.length && redone.v === after.v, `texts=${redone.texts.length} v=${redone.v}`);

  // 11) 导出（框选矩形不应入图）
  const dl = '/tmp/img_edit_e2e/downloads_regionreplace';
  fs.mkdirSync(dl, { recursive: true });
  for (const f of fs.readdirSync(dl)) fs.unlinkSync(dl + '/' + f);
  const client = await page.createCDPSession();
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl, eventsEnabled: true });
  await page.click('#btn-export');
  await sleep(1800);
  check('导出 PNG 成功', fs.readdirSync(dl).filter((f) => f.endsWith('.png')).length === 1, fs.readdirSync(dl).join(','));
  await page.screenshot({ path: '/tmp/img_edit_e2e/ui_region_replace.png' });

  console.log(fails.length ? `\nFAILED ${fails.length}: ${fails.join('; ')}` : '\nALL PASS');
  await browser.close();
  process.exit(fails.length ? 1 : 0);
})();
