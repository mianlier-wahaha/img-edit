# ImgEdit (图改匠) · Local Image Text Editor (P1 / v0.3.0)

Local-only, offline, no credits: upload an image → OCR locates text → click a box to erase the old text → type new text → auto-fitted to the original position/height/color → export at original resolution. A local clone of the core "edit text" feature of tugaigai.com.

## Quick start

```bash
cd ~/WorkBuddy/img-edit
bash scripts/start.sh          # runs in foreground, creates .venv + installs deps on first run
# open http://127.0.0.1:8765/
```

Add `--open` to open a browser automatically; `PORT=9000` changes the port.

### macOS native shell (图改匠.app)

```bash
bash macos/scripts/make_app.sh                 # build → sign → install /Applications/图改匠.app (does not launch)
bash macos/scripts/make_app.sh --open          # also launch in foreground; --restart-background launches with open -g
bash macos/scripts/make_app.sh --icon          # rebuild icon; --no-install skips installation
```

- SwiftUI + WKWebView shell (`macos/Sources/ImgEdit/`, executable `ImgEdit`, bundle id `com.yin.imgedit`, macOS 13+)
- On launch it probes `http://127.0.0.1:8765/api/health`: an existing service is reused; otherwise it spawns `.venv/bin/python -m uvicorn server.app:app` in the background (log: `data/app_server.log`). On quit only the process it spawned is terminated (SIGTERM/SIGINT handled too).
- Project root lookup order: `IMG_EDIT_HOME` → `Resources/backend` inside the app → `~/WorkBuddy/img-edit` → `~/img-edit` (must contain `.venv/bin/python` and `server/app.py`).
- "选择图片" uses a native open panel (images only); "导出 PNG" uses a native save panel via the `imgeditExport` script-message bridge; external links open in the system browser; ⌘R reloads; Web Inspector is enabled.
- Outputs: `macos/build/图改匠.app`, `macos/release/图改匠.app | 图改匠.zip | 图改匠.dmg`.

## v0.3.0: native macOS shell (图改匠.app)

- New `macos/` Swift package (SwiftUI + WKWebView + `BackendManager`) wrapped as `/Applications/图改匠.app` with its own icon, ad-hoc signature, zip and dmg.
- `exportPng()` now prefers `window.webkit.messageHandlers.imgeditExport` when running inside the shell (native save panel), falling back to `<a download>` in plain browsers.

## Usage

1. "选择图片" or drag an image into the window
2. "识别文字" → yellow hotspot boxes appear
3. Click a box → old text is erased, an editable text object is created and fitted to the box
4. Adjust in the right panel: text / font / weight / size / color / letter spacing / scaleX / X / Y
5. "识别原字体" re-runs matching: candidate chips always show the similarity score and a `块共识 / 单点 / 置信偏低` tag
6. "适配原框" re-fits size and position to the OCR box
7. "框选替换" (top bar): enter region mode (crosshair, Esc cancels) → drag a rectangle → in the right panel pick one target font + weight + one target font size → "应用到框内文字" applies them to every recognized word matched in the region (word ink box overlap ≥50%). Words not opened yet are erased and regenerated with the chosen font/size; existing text objects are restyled in place. Clear red hints block execution when there is no image, no OCR text, no word in the region, no font selected, or no size entered
8. "导出 PNG" exports at the original resolution (hotspots and selection boxes are excluded)

## How "same font / same size" is done

- **Size**: render the text in a hidden Fabric canvas at 100px, measure the ink bbox, then `fontSize = inkBoxHeight / inkHeightRatio`. No magic coefficients. (v0.2.1: RapidOCR detection boxes have a 16px minimum height for small text, so `/api/ocr` now returns a per-word tight ink bbox `ink:{x,y,w,h}` derived from luminance difference; hotspots, erase region and fitting all use it, falling back to the OCR box when extraction fails. Verified 27 cases across 10–48px and 3 fonts: 0px deviation after click.)
- **Position**: use the same ink bbox to derive `left/top`, so the ink top-left corner matches the OCR box.
- **Color**: mean of the darkest 5% pixels inside the box.
- **Erase**: uniform surroundings → median-color fill; otherwise OpenCV `inpaint` (TELEA, grow 3px).

## v0.2.5: Windows fonts + matching fixes

- Installed Windows fonts in `~/Library/Fonts` are picked up after clearing `data/fonts.json` and restarting (1,135 faces / 142 Chinese: Microsoft YaHei Light/Regular/Bold, YaHei UI, SimSun, NSimSun, SimHei, DengXian, KaiTi, FangSong, 仿宋_GB2312, 楷体_GB2312, 方正小标宋简体 …). Chrome also renders them (restart Chrome after installing).
- Fixed GBK-encoded family names (`??_GB2312`) by reading the OpenType `name` table with fontTools.
- Fixed the per-character cell boundary: it used to overshoot by half of the next character's advance, leaking neighbour strokes into every cell.
- Added σ=0.7 Gaussian tolerance before template matching (ClearType / rescaled screenshots vs Pillow grayscale rendering) and weighted block consensus by sqrt(word width).
- Verified: 12 Chrome-rendered Windows-font samples → 11/12 Top-1 hits; mail screenshot body → `仿宋_GB2312 Regular` (0.865), 7 signature lines → `Arial Unicode MS Regular` (0.79 consensus), `确认` → `SimHei Regular` (0.881). Remaining miss: synthetic bold "Microsoft YaHei Bold" is judged as `Hiragino Sans GB W6` because Chrome's synthetic bold inks lighter than the real Bold face.

## v0.2.9: clearer blocking hints + no-store static assets

- When validation blocks, the offending control gets a red ring and focus: missing font → "请先在右侧「目标字体」下拉里选择字体"; empty size → "目标字号为空：请在右侧「目标字号 px」输入框填数字（例如 24），灰色「如 24」只是占位提示". The same text appears inline in `#r-msg`.
- All non-`/api/` responses now carry `Cache-Control: no-store, max-age=0`, so a refresh always loads the latest `app.js`.
- Note: target size is a required numeric px value; "如 24" is only a placeholder.

## v0.2.8: diagnostics for region replace

- **Frontend action log**: new `POST /api/client_log` (appends to `data/client_log.txt`, also printed to the server log as `[ui] …`, auto-trimmed to the last 1500 lines above 512 KB); `GET /api/client_log?n=200` reads it back. Logged events: region mode on/off, drag start/end with size and hit counts (existing/new/deleted), clear, every `应用到框内文字` click with current font/weight/size/region, every validation block, `apply_start / apply_ok / apply_error`, plus `window.onerror` and `unhandledrejection`.
- **Inline message**: the region panel now has `#r-msg` (red error / green success) right above the buttons, instead of relying only on the `#status` bar that the toolbar can clip.
- **Drag fallback**: window-level `mousemove/mouseup` listeners finish the rectangle even when the mouse is released outside the canvas/Panel, so the drag state can no longer get stuck.
- **Busy hint**: clicking apply while `state.busy` now reports "正在处理中，请稍候" instead of silently returning.
- Fixed `/api/health` reporting a hard-coded 0.2.7 (now uses `app.version`).

## v0.2.7: region select + chosen font/size replace; one-click replace paused

- **Paused**: the v0.2.6 "一键替换所有识别字体" button is removed from `web/index.html` (kept in a comment); `replaceAllFonts()` and `POST /api/font_match_all` stay in the code for later restoration.
- **Region select**: `#btn-region` toggles region mode (`canvas.skipTargetFind=true`, crosshair cursor, highlighted button). Drag to draw a dashed rectangle (`__region`, excluded from export and snapshots); on mouse-up the region is stored in image coordinates `{x,y,w,h}` and the mode exits. Esc cancels dragging / leaves the mode; rectangles smaller than 8×8 px are rejected with a prompt.
- **Hit rule**: a word matches when its ink-box centre is inside the rectangle or the intersection covers ≥50% of its ink box. The right panel (`#panel-region`) reports `region W×H: N recognized words (M generated · K pending · J deleted/skipped)`.
- **Apply** (`applyRegionFont()`): generated text objects get `fontFamily / fontWeight / fontSize` via `applyFixedFont()` while keeping the **ink left edge and vertical centre fixed** (no fitText; text, colour, spacing, angle, scale, stroke untouched) and are marked `__fontLocked=true` so re-selecting never re-runs auto matching; unopened OCR words are sampled for colour, erased sequentially with `/api/inpaint` (same parameters as a manual click: `grow=4, mask=stroke, mode=auto/solid/telea/migan`), background is switched once, then `makeTextFixed()` creates the text with the chosen font/size anchored to the original word's ink left edge and vertical centre. One snapshot per apply, so undo reverts both text objects and background version; redo restores them.
- **Blocking hints (red)**: no image, no OCR yet, no region, no word in region, no font selected, no size entered, size <4 px.
- Target size is an **absolute px value** (not ink-fitted), so all matched words share exactly the same font size; ink height therefore varies with each word's original box. Frame smaller regions if sizes differ.
- Test: `tests/e2e_region_replace.js` (Edge/Chromium headless, 1820×1524 mail screenshot): blocked prompts without font/size, 2 new words → background version +2, ink left edge / vertical centre deviation ≤2.5 px, words outside the region untouched, empty-region prompt, undo/redo object counts and versions consistent, exported PNG has no selection frame.

## v0.2.6: confidence guard, manual lock, re-select rematch, one-click replace all (one-click paused, see v0.2.7)

- **Low-confidence guard** (`CONF_MIN = 0.55`, `CONF_LOW = 0.68` in `web/app.js`): auto mode does NOT apply a Top-1 with `score < 0.55` (keeps the default `PingFang SC` at the ink-fitted size, candidate chip turns red "低置信未套用" with a hint); `0.55 ≤ score < 0.68` is applied but marked amber "置信偏低" and asks for review.
- **Always-visible scores**: candidate chips always show the score; the top chip is tagged "块共识 / 单点"; tooltip carries style, score and block line/word counts.
- **Manual edits win**: changing font / weight / size in the panel, clicking a candidate chip, or "适配原框" sets `__fontLocked = true` on that text object; the lock and low-confidence marker are stored in snapshots so undo/redo stays consistent.
- **Re-select rematch**: selecting an already-generated text object runs matching once more if it is not locked (applied while keeping the current ink box, never snapping back to the original OCR box); locked objects are left untouched.
- **One-click replace all** (`POST /api/font_match_all`): all OCR words are grouped by `_blocks()`, each block is scored from at most 3 anchor words to get a block consensus (family weighted by `sqrt(word width)` plus consensus weight); every word in the block shares the same result, so any word of the same region ends up with one font. The frontend then calls `applyFontPreserve()` on every generated text object: only `fontFamily / fontWeight / fontSize` (plus equivalent positioning) change, ink height and ink top-left stay, while text content, colour, char spacing, angle, scaleX, stroke and background version are untouched; no objects are added or removed; one snapshot is pushed so the whole batch can be undone.
- **Batch hints**: no image → "请先选择图片"; no OCR yet → "还没有识别文字…"; OCR done but no generated text objects → "还没有生成可编辑文字…"; all below threshold → "置信度均低于 0.55…保留原有字体"; partial results are summarised in the status bar (replaced N / low-confidence M / unmatched K).
- **Performance**: 1820×1524 mail screenshot (31 words / 13 blocks / 23 anchors) takes ~7–15 s cold, 8 ms cached; only generated text objects are touched, remaining OCR words are matched on demand when clicked.
- Test: `tests/e2e_font_all.js`.

## v0.2.4: region-consistent font matching

Clicking a word now auto-applies a font that is consistent across the whole text block:

1. `/api/font_match` strips underline rows, renders every local Chinese face (93) at the **native pixel size** that fits the target ink height, splits the candidate by its own **advance width** per character, and compares each character cell to the matching target cell (equal-height template matching plus an ink-coverage / stroke-weight correction; long strings sample 18 chars) — scores rise from the old 0.4–0.6 noise band to 0.65–0.85;
2. words are grouped into **text blocks** (line gap ≈ line height, similar height, aligned left edge); up to 3 longest words per block are scored and family scores are averaged (weighted by word length), and every word in the block gets that consensus family and weight (a word only overrides the weight when it clearly prefers another one, margin ≥ 0.05);
3. verified on the 1820×1524 mail screenshot: the 8 words of a 7-line signature all resolve to `Arial Unicode MS Regular`, a serif body line to `Songti SC Regular`, `确认` to `Noto Sans SC Regular`; exported line ink heights differ from the original by 0–1 px.

**Known boundary**: business e-mails are usually rendered with Windows fonts (Microsoft YaHei, SimSun, DengXian) that macOS does not ship; matching then picks the closest local substitute. Drop the original fonts into `~/Library/Fonts` (or `/Library/Fonts`) and restart to get exact matches. Underlined blue links inside a mixed word are not re-coloured (whole word uses one colour).

## v0.2.3: auto font & size on click

Clicking a hotspot no longer applies the default PingFang 400. Instead:

1. `/api/font_match` takes the tight ink box, splits it into single characters by column projection, renders each character in every local Chinese font (93 faces incl. 20 PingFang faces from AssetV2), equal-height scales the candidate and takes the normalized cross-correlation peak via template matching (shape, centroid and stroke weight all count), averages weighted by character width (~0.1 s);
2. the top candidate family and weight (Thin/Light/W1–3→300, Medium/W5→500, Semibold/W6→600, Bold/Black→700, SC preferred over TC/HK/MO) is applied automatically;
3. `fitText` / `applyFontPreserve` recompute `fontSize` and `left/top` from the original ink bbox, so swapping a font keeps the ink height and ink top-left unchanged;
4. candidates remain available as chips / dropdown for manual override.

Historical result (0.2.3, superseded): `确认` → Heiti SC Light 35.48px; `杨经理你好：` → Songti SC Regular.

## P1 additions

- **Undo / Redo** (Cmd+Z / Shift+Cmd+Z): snapshot stack + backend version files `v{n}.png` + `/api/goto`
- **Stroke-level erase**: background color from region edge, pixel diff threshold → text strokes only, dilated 2×; keeps underlying lines/rules intact
- **MI-GAN inpainting** (`models/migan-pipeline-v2.onnx`, ~0.24 s/image on CPU): mask=255 keep / mask=0 repair; uses rect mask automatically (stroke mask leaves ghosts)
- **Font identification**: word crop → glyph mask → render with all 71 local Chinese fonts → normalized Dice → Top-8 candidates (~2.5 s)
- **System font enumeration**: `/System/Library/Fonts`, `/Library/Fonts`, `~/Library/Fonts` → 780 faces / 71 zh, cached in `data/fonts.json`
- Weight (300–700), angle, stroke width, multi-line text (textarea), erase mode selector (auto/solid/telea/migan)

## Known limits

- Whole-word replacement only (no per-character editing)
- Font matching gives ranked candidates (manual pick)
- No rotated/perspective/curved text, no stroke/shadow/gradient

## License

Fabric.js 6 (MIT), RapidOCR/onnxruntime (Apache-2.0/MIT), OpenCV (Apache-2.0), FastAPI (MIT), Pillow (HPND).
No source code copied from `lxfater/inpaint-web` (GPL-3.0).
