/* 验证 0.2.6：一键替换所有识别字体 + 低置信保护 + 手动锁定 + 重选自动重算。
   用法：先启动服务（bash scripts/start.sh），再 node tests/e2e_font_all.js */
const puppeteer = require('puppeteer-core');
const fs = require('fs');

const IMG = '/Users/mianlier/Desktop/iShot_2026-12-29_14.01.41.png';
const TARGETS = ['确认', '杨诚潇 Yang,Chengxiao', '杨经理你好：'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const browser = await puppeteer.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: 'new', args: ['--no-sandbox', '--disable-gpu'], defaultViewport: { width: 1440, height: 900 },
  });
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.goto('http://127.0.0.1:8765/', { waitUntil: 'networkidle0' });

  const status = () => page.evaluate(() => {
    const el = document.getElementById('status');
    return { text: el.textContent, cls: el.className };
  });
  const snapObjs = () => page.evaluate(() => {
    const s = window.__imgEdit.state;
    return {
      v: s.version, busy: s.busy, sid: s.sid,
      texts: window.__imgEdit.canvas.getObjects().filter((o) => !o.__hotspot).map((o) => {
        const m = window.__imgEdit.measureInk(o.text, o.fontFamily, String(o.fontWeight));
        return {
          wi: o.__word ? o.__word.i : -1, text: o.text, family: o.fontFamily, weight: String(o.fontWeight),
          fs: o.fontSize, fill: o.fill, left: o.left, top: o.top, charSpacing: o.charSpacing || 0,
          scaleX: o.scaleX, angle: o.angle, stroke: o.stroke || '', strokeWidth: o.strokeWidth || 0,
          inkX: o.left + m.left * o.fontSize, inkY: o.top + m.top * o.fontSize,
          inkW: m.w * o.fontSize, inkH: m.h * o.fontSize,
          locked: !!o.__fontLocked,
        };
      }),
    };
  });

  const fails = [];
  const check = (name, ok, extra) => {
    if (!ok) fails.push(name);
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' — ' + extra : ''));
  };

  // 1) 没图 → 提示
  await page.click('#btn-fontall');
  let st = await status();
  check('无图时提示', /请先选择图片/.test(st.text), st.text);

  // 2) 选图后、未 OCR → 提示
  await (await page.$('#file')).uploadFile(IMG);
  await page.waitForFunction(() => window.__imgEdit.state.snapIdx >= 0, { timeout: 20000 });
  await page.click('#btn-fontall');
  st = await status();
  check('未识别文字时提示', /还没有识别文字/.test(st.text) && /error/.test(st.cls), st.text);

  // 3) OCR 后、未生成文字 → 提示
  await page.click('#btn-ocr');
  await page.waitForFunction(() => window.__imgEdit.state.hotspots.length > 0, { timeout: 90000 });
  await page.click('#btn-fontall');
  st = await status();
  check('未生成可编辑文字时提示', /还没有生成可编辑文字/.test(st.text) && /error/.test(st.cls), st.text);

  const info = await page.evaluate(() => window.__imgEdit.state.words.map((w) => ({ i: w.i, text: w.text, ink: w.ink })));

  // 4) 点 3 个热区生成文字
  for (const key of TARGETS) {
    const w = info.find((x) => x.text.startsWith(key));
    if (!w) { check('找到目标词 ' + key, false); continue; }
    const pt = await page.evaluate((i) => {
      const s = window.__imgEdit.state, h = s.hotspots.find((o) => o.__word.i === i);
      const r = document.getElementById('c').getBoundingClientRect();
      return { x: r.left + (h.left + h.width / 2) * s.scale, y: r.top + (h.top + h.height / 2) * s.scale };
    }, w.i);
    await page.mouse.click(pt.x, pt.y);
    await page.waitForFunction((i) => {
      const s = window.__imgEdit.state, a = s.activeText;
      return !s.busy && a && a.__word && a.__word.i === i;
    }, { timeout: 60000 }, w.i);
    // 手动改颜色 + 改文字内容，验证批量替换不动它们
    await page.evaluate(() => {
      const t = window.__imgEdit.state.activeText;
      t.set({ fill: '#123456' });
      if (t.__word.text.startsWith('确认')) { t.set('text', '确认哈哈哈'); if (t.initDimensions) t.initDimensions(); }
    });
  }
  // 让第一处文字手动锁定字体（选一个不同字体），验证批量替换仍作用于全部对象
  await page.evaluate(() => {
    const t = window.__imgEdit.state.activeText;
    t.__fontLocked = true;
  });

  const before = await snapObjs();
  console.log('生成文字：', before.texts.map((t) => `${t.text.slice(0, 8)}@${t.family}/${t.fs.toFixed(1)}`).join(' | '));

  // 面板 chips 标注（当前选中最后一处）
  const chips = await page.evaluate(() => ({
    n: document.querySelectorAll('#font-cands .cand').length,
    tag: (document.querySelector('#font-cands .cand .tag') || {}).textContent || '',
    score: (document.querySelector('#font-cands .cand .s') || {}).textContent || '',
  }));
  check('候选常显分数与 块共识/单点 标注', chips.n > 0 && /\d\.\d\d/.test(chips.score) && /(块共识|单点)/.test(chips.tag), JSON.stringify(chips));

  // 5) 一键替换
  const t0 = Date.now();
  await page.click('#btn-fontall');
  await page.waitForFunction(() => {
    const el = document.getElementById('status');
    return !window.__imgEdit.state.busy && /已统一替换|未能替换|一键替换失败/.test(el.textContent);
  }, { timeout: 180000 });
  st = await status();
  console.log(`批量耗时 ${Date.now() - t0}ms：${st.text}`);
  check('批量替换成功提示', /已统一替换/.test(st.text), st.text);

  const after = await snapObjs();
  check('图片版本/背景未变', after.v === before.v, `v ${before.v} -> ${after.v}`);
  check('文字对象数量未变', after.texts.length === before.texts.length, `${before.texts.length} -> ${after.texts.length}`);
  for (let k = 0; k < before.texts.length; k++) {
    const a = before.texts[k], b = after.texts[k];
    const tag = `#${k} ${a.text.slice(0, 6)}`;
    check(`${tag} 文字内容不变`, a.text === b.text, `${a.text} -> ${b.text}`);
    check(`${tag} 颜色/字距/角度/横缩放/描边不变`,
      a.fill === b.fill && a.charSpacing === b.charSpacing && a.angle === b.angle && a.scaleX === b.scaleX && a.stroke === b.stroke && a.strokeWidth === b.strokeWidth);
    const dx = Math.abs(a.inkX - b.inkX), dy = Math.abs(a.inkY - b.inkY);
    const dw = Math.abs(a.inkW - b.inkW), dh = Math.abs(a.inkH - b.inkH);
    check(`${tag} 墨迹框位置/大小保持`, dx <= 1.5 && dy <= 1.5 && dh <= 1.5 && dw <= Math.max(3, a.inkW * 0.06),
      `dx=${dx.toFixed(2)} dy=${dy.toFixed(2)} dh=${dh.toFixed(2)} dw=${dw.toFixed(2)}`);
    console.log(`      ${a.family} ${a.weight} ${a.fs.toFixed(2)}px -> ${b.family} ${b.weight} ${b.fs.toFixed(2)}px`);
  }

  // 5b) 手动把一处字体换成别的字体后，再一键替换：应换回识别字体，且墨迹框保持（不是跳回原图框）
  await page.evaluate(() => {
    const t = window.__imgEdit.canvas.getObjects().filter((o) => !o.__hotspot)[0];
    t.set('fontFamily', 'Songti SC');
    t.setCoords();
    window.__imgEdit.canvas.requestRenderAll();
  });
  const mutBefore = (await snapObjs()).texts[0];
  await page.click('#btn-fontall');
  await page.waitForFunction(() => {
    const el = document.getElementById('status');
    return !window.__imgEdit.state.busy && /已统一替换|未能替换|一键替换失败/.test(el.textContent);
  }, { timeout: 180000 });
  const mutAfter = (await snapObjs()).texts[0];
  const mdx = Math.abs(mutBefore.inkX - mutAfter.inkX), mdy = Math.abs(mutBefore.inkY - mutAfter.inkY);
  const mdh = Math.abs(mutBefore.inkH - mutAfter.inkH);
  check('手动改字体后批量替换会换回识别字体',
    mutAfter.family === after.texts[0].family && mutBefore.family !== mutAfter.family,
    `${mutBefore.family} -> ${mutAfter.family}`);
  check('换回后墨迹框仍保持（dx/dy/dh ≤ 1.5px）', mdx <= 1.5 && mdy <= 1.5 && mdh <= 1.5,
    `dx=${mdx.toFixed(2)} dy=${mdy.toFixed(2)} dh=${mdh.toFixed(2)} ${mutBefore.fs.toFixed(2)}px -> ${mutAfter.fs.toFixed(2)}px`);

  // 6) 低置信保护：点一个批量里分数 < CONF_MIN 的词，应保留默认字体
  const sid = await page.evaluate(() => window.__imgEdit.state.sid);
  const all = await page.evaluate(async (sid) => {
    const r = await fetch('/api/font_match_all', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sid, top: 4 }) });
    return r.json();
  }, sid);
  const lowItem = (all.items || []).filter((it) => it.family && it.score < 0.55).sort((a, b) => a.score - b.score)[0];
  if (lowItem) {
    const w = info.find((x) => x.i === lowItem.i);
    const pt = await page.evaluate((i) => {
      const s = window.__imgEdit.state, h = s.hotspots.find((o) => o.__word.i === i);
      if (!h) return null;
      const r = document.getElementById('c').getBoundingClientRect();
      return { x: r.left + (h.left + h.width / 2) * s.scale, y: r.top + (h.top + h.height / 2) * s.scale };
    }, w.i);
    if (pt) {
      await page.mouse.click(pt.x, pt.y);
      await page.waitForFunction((i) => {
        const s = window.__imgEdit.state, a = s.activeText;
        return !s.busy && a && a.__word && a.__word.i === i && document.querySelectorAll('#font-cands .cand').length > 0;
      }, { timeout: 60000 }, w.i);
      const low = await page.evaluate(() => {
        const a = window.__imgEdit.state.activeText;
        return {
          family: a.fontFamily, text: a.text,
          bad: !!document.querySelector('#font-cands .cand.bad'),
          hint: (document.querySelector('#font-cands .cand-hint') || {}).textContent || '',
          status: document.getElementById('status').textContent,
        };
      });
      check('低置信词保留默认字体', low.family === 'PingFang SC' && low.bad && /保留默认字体/.test(low.hint),
        `${lowItem.text.slice(0, 10)} score=${lowItem.score} -> ${low.family} / ${low.hint}`);
    }
  } else {
    console.log('SKIP 本图没有 <0.55 的识别词，跳过低置信保护实测');
  }

  // 7) 撤销 / 重做可用
  await page.click('#btn-undo');
  await page.waitForFunction(() => !window.__imgEdit.state.busy && /已回退/.test(document.getElementById('status').textContent), { timeout: 30000 });
  const undone = await snapObjs();
  check('撤销回到批量前', undone.texts.length === after.texts.length, `texts=${undone.texts.length}`);
  await page.click('#btn-redo');
  await page.waitForFunction(() => !window.__imgEdit.state.busy && /已回退/.test(document.getElementById('status').textContent), { timeout: 30000 });

  // 8) 导出整图（人工核对用）
  const dl = '/tmp/img_edit_e2e/downloads_fontall';
  fs.mkdirSync(dl, { recursive: true });
  for (const f of fs.readdirSync(dl)) fs.unlinkSync(dl + '/' + f);
  const client = await page.createCDPSession();
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl, eventsEnabled: true });
  await page.click('#btn-export');
  await sleep(1800);
  console.log('exported', fs.readdirSync(dl).join(','));

  console.log(fails.length ? `\nFAILED ${fails.length}: ${fails.join('; ')}` : '\nALL PASS');
  await browser.close();
  process.exit(fails.length ? 1 : 0);
})();
