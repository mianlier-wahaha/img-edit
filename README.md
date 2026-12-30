# 图改匠 · 本地图片改字工具（P1）

本地运行、不联网、不积分：**上传图片 → OCR 找出文字 → 点一下擦掉原字 → 输入新文字 → 按原位置/原高度/原颜色还原 → 导出原分辨率 PNG**。
对 `tugaigai.com`（图改改）核心「改字」场景的本地复刻。

## 快速开始

```bash
cd ~/WorkBuddy/img-edit
bash scripts/start.sh          # 首次自动建 .venv 并装依赖；加 --open 自动开浏览器
# 浏览器打开 http://127.0.0.1:8765/
```

- `bash scripts/fetch_models.sh`：下载 MI-GAN 模型到 `models/migan-pipeline-v2.onnx`（28 MB，走 hf-mirror；已放好则跳过）
- `PORT=9000 bash scripts/start.sh` 换端口

### macOS 原生壳（图改匠.app）

```bash
bash macos/scripts/make_app.sh                 # 编译 → 签名 → 装到 /Applications/图改匠.app（不自动打开）
bash macos/scripts/make_app.sh --open          # 额外前台打开；--restart-background 后台启动（open -g，不抢焦点）
bash macos/scripts/make_app.sh --icon          # 重新生成图标；--no-install 只出 release 产物
```

- SwiftUI + WKWebView 壳（`macos/Sources/ImgEdit/`，可执行名 `ImgEdit`，Bundle ID `com.yin.imgedit`，最低 macOS 13）
- 启动时先探测 `http://127.0.0.1:8765/api/health`：已有服务直接复用；没有则用项目 `.venv/bin/python -m uvicorn server.app:app` 在后台拉起（日志写 `data/app_server.log`），退出 App 时只停掉自己拉起的进程（含 SIGTERM/SIGINT 清理）
- 程序目录按 `IMG_EDIT_HOME` → App 内 `Resources/backend` → `~/WorkBuddy/img-edit` → `~/img-edit` 顺序查找（需含 `.venv/bin/python` 与 `server/app.py`）
- 「选择图片」走系统打开面板（限图片）；「导出 PNG」走原生保存面板（`window.webkit.messageHandlers.imgeditExport` 桥）；外链用系统浏览器打开；⌘R 刷新；已开启 Web Inspector（Safari 可附加调试）
- 产物：`macos/build/图改匠.app`、`macos/release/图改匠.app | 图改匠.zip | 图改匠.dmg`

## 用法

1. 「选择图片」或把图片拖进窗口
2. 「识别文字」→ 画布出现黄色热区框
3. 点一个热区 → 原字被抹掉 → **自动识别原字体**并套用 → 按原字**墨迹框**对齐字号与位置（不再套默认苹方/默认字号）
4. 右侧面板：新文字（可换行）/ 字体 / 字重(300–700) / 字号 / 颜色 / 字距 / 横缩放 / 角度 / 描边 / X / Y
5. 「识别原字体」可随时重跑：本机字形比对出 Top 候选，候选常显**相似度分数**并标注「块共识 / 单点 / 置信偏低」；点击候选即时换字体（保持当前墨迹高度不变）
6. 「适配原框」按原字墨迹框重新拟合字号和位置
7. **「框选替换」**（顶栏）：点按钮进入框选模式（十字光标，Esc 取消）→ 在画布上拖出矩形 → 右侧「框选统一替换」面板选**一个目标字体 + 字重 + 一个目标字号**→「应用到框内文字」：框内全部识别文字（按词框与矩形重合 ≥50% 命中）统一换成该字体字号；未点开的识别词会自动先擦原字再按新字体生成，已生成的直接改字体字号。无图 / 未识别文字 / 框内无识别文字 / 未选字体 / 未填字号 均阻止执行并给出明确提示
8. 「撤销 / 重做」（⌘Z / ⇧⌘Z）；「重置」回原图
9. 「导出 PNG」按原图尺寸导出（热区框、选中框不入图）
10. 顶部「擦除方式」：自动（均匀→纯色，复杂→Telea）/ 纯色填充 / Telea / **MI-GAN AI 修复**

## P1 新增

| 能力 | 做法 |
|---|---|
| 撤销 / 重做 | 前端快照栈（文本对象属性 + 热区状态）+ 后端版本文件 `v{n}.png`；`/api/goto` 切版本 |
| 笔画级擦除 | 区域外缘取背景色，逐像素与背景色差超阈值判为文字笔画 → 膨胀 2 次吃掉抗锯齿；只擦笔画不动背景线条 |
| MI-GAN 修复 | `migan-pipeline-v2.onnx`（CPU，整图约 0.24 s）：**mask=255 保留 / 0 修复**，需块状 mask（笔画 mask 会留残影，代码内自动切 rect） |
| 字体识别（0.2.5 重做） | 原图**墨迹框** → 0..1 灰度墨迹图（先去掉超链接下划线横带）→ 候选字体按目标墨迹高拟合**原生字号**渲染 → **按候选自己的字距（advance）切格**，逐字与目标对应格等高模板匹配取互相关峰值（两侧先做 σ=0.7 高斯模糊以容忍 ClearType/缩放抗锯齿差异），再按墨量（笔画粗细）差异校正，按字宽加权平均（长句等距抽 18 字）→ 遍历本机全部中文字面（装了 Windows 字体后 142 个）→ Top 8；**同文字块（行距≈行高、等高、左缘对齐）共识**：块内最多 3 个信息量最大的词各算一遍，家族得分按词宽平方根加权平均，整块统一用共识家族 + 共识字重（当前词明显更像别的字重、差值 ≥0.05 才用本词自己的），同一区域点哪都是同一个字体；繁/港/澳同形字体减 0.02 优先 SC；**点热区自动套 Top1** |
| 系统字体枚举 | 扫 `/System/Library/Fonts`、`/System/Library/Fonts/Supplemental`、`/Library/Fonts`、`~/Library/Fonts` + `AssetsV2` 里的 `PingFang.ttc`，fontTools 判中文字形覆盖，缓存 `data/fonts.json`（默认 804 个 / 中文 93；装 Windows 字体后 1135 个 / 中文 142） |
| 字重 / 角度 / 描边 / 多行 | 面板新增字段，直接改 Fabric IText 属性；textarea 支持 `\n` 换行 |

字号与位置仍用离屏 `StaticCanvas` 实测墨迹 bbox 反推（不猜系数）；颜色取框内最暗 5% 像素均值。

**字号拟合基准（0.2.1 修复）**：RapidOCR 的检测框对小字带最小 16px 高度，10–14px 文字框高是墨迹的 1.2–1.8 倍，直接拿框高当字高会把字放大；大字号反偏小。`/api/ocr` 现在对每个词用亮度差提取**贴合笔画的 ink 外接框**（`ink:{x,y,w,h}`），前端热点框、擦除范围、字号/位置拟合都改用 ink 框；ink 提取失败时回退 OCR 框。实测 10–48px 九个字号 × 三种字体共 27 处，点击后新字墨迹高/位置与原字偏差均为 0px。

**自动沿用原字体（0.2.5）**：点热区不再套 `PingFang SC 400` 默认值，而是用 `/api/font_match` 的共识结果自动应用 Top1 字体 + 对应字重（Light/Thin/W1–3→300、Medium/W5→500、Semibold/W6→600、Bold/Black→700），再按原字墨迹框重算字号；换字体会改变墨迹占比，`applyFontPreserve()` 会按「墨迹高不变、墨迹左上角不变」回算字号与 left/top。

**为什么之前「同一块区域认成好几个字体」（0.2.4/0.2.5 修复）**：① 旧实现用「列投影切字」，长句切出的段数和字数对不上，退化回整串按目标框拉伸比对，字距/宽度差累积偏移，68 个候选分数全是 0.4–0.6 的噪声；② 0.2.4 的按步进切格又把字格右界写成 `adv[i+1] + 半宽(adv[i+2]-adv[i+1])`，每格多吃了半个邻字，逐字比对仍被邻居污染；③ 原图是 ClearType/缩放过的截图，Pillow 灰度渲染直接比像素会被抗锯齿差异吃掉。0.2.5 修正字格为 `[adv[i], adv[i+1]]`、加 σ=0.7 模糊容忍、块共识按词宽加权。

**实机结果（1820×1524 邮件截图，装了 Windows 字体之后）**：
- 正文「杨经理你好：」「首先感谢贵公司今年在检测业务方面的支持。」→ `仿宋_GB2312 Regular`（0.865，领先 FangSong 0.84、KaiTi 0.65；此前误判成 Songti SC / FangSong）
- 签名 7 行 7 个词 → 全部 `Arial Unicode MS Regular`（块共识 0.79，同一区域点哪个词都一样）
- 「确认」→ `SimHei Regular` 0.881
- 导出后各行墨迹高与位置与原图差 0–1px
- 浏览器原生渲染的 12 条 Windows 字体样本回测：微软雅黑 Regular / 宋体 / 黑体 / 等线 / 楷体 / 仿宋 / 仿宋_GB2312 逐条 Top1 命中（11/12）；唯一未命中的是「微软雅黑粗体」——Chrome 合成粗体的墨量比字库真粗体轻，被判成 `Hiragino Sans GB W6`

**已装的 Windows 字体（`~/Library/Fonts`，服务重启后自动扫入）**：微软雅黑 Light/Regular/Bold、微软雅黑 UI、宋体、新宋体、黑体、等线 Light/Regular/Bold、楷体、仿宋、仿宋_GB2312、楷体_GB2312、方正小标宋简体、隶书、幼圆、华文行楷/新魏/琥珀/彩云，以及 `msjh`（微软正黑体）/`mingliub` 等；GBK 编码的国产字体名（`??_GB2312` 之类乱码）改为读 `name` 表拿真名。**新装字体后清 `data/fonts.json` 并重启服务即可生效**（浏览器端字体也需重启 Chrome 才会认到新装的本地字体）。

**客观边界**：字形比对能挑出「最像的本机字面」，不保证 100%；粗体（合成粗体）、小字（<12px）、艺术字、压缩/缩放严重的截图仍可能偏，识别错时点候选 chip 或下拉手动改。同一词里混色（黑字 + 蓝色下划线链接）仍整词用同一颜色，链接色/下划线不保留。

## v0.2.9：未填字号/字体的拦截更明确 + 静态资源禁缓存

- 校验拦截时对应输入框标红并自动聚焦：`#r-font` 未选 →「请先在右侧「目标字体」下拉里选择字体」；`#r-size` 为空 →「目标字号为空：请在右侧「目标字号 px」输入框填数字（例如 24），灰色「如 24」只是占位提示」。面板 `#r-msg` 同步显示红字。
- 静态资源（非 `/api/`）响应头加 `Cache-Control: no-store, max-age=0`，刷新页面必拿到最新 `app.js`，不会再出现服务升级后仍跑旧前端的情况。
- 说明：目标字号是**必填数字**（px），输入框里的「如 24」是 placeholder 不是默认值。

## v0.2.8：框选替换可诊断 + 提示强化

- **前端操作日志**：新增 `POST /api/client_log`（落盘 `data/client_log.txt`，同时打印到服务日志 `[ui] …`，文件超 512KB 自动保留末 1500 行）；`GET /api/client_log?n=200` 可取回。记录：进入/退出框选模式、拖框起止与结果（尺寸、命中数、existing/new/deleted）、清除框选、`应用到框内文字` 点击时的当前字体/字重/字号/区域、每条校验拦截原因、`apply_start / apply_ok / apply_error`、`window.onerror` 与 `unhandledrejection`。排查框选替换失败时先看 `data/client_log.txt`。
- **面板内联提示**：右侧框选面板新增 `#r-msg`，错误红字 / 成功绿字直接写在按钮上方，不再只依赖可能被工具栏截断的 `#status`。
- **拖框兜底**：`window` 级 `mousemove/mouseup` 监听，鼠标在画布外松开（右侧面板、浏览器边缘）也能完成框选，不再卡在拖框状态。
- **忙状态提示**：`state.busy` 时点「应用到框内文字」会提示「正在处理中，请稍候」，不再静默返回。
- 「应用到框内文字」各校验分支统一记日志并标红（无图 / 未识别 / 未框选 / 框内无词 / 未选字体 / 未填字号 / 字号过小 / 全已删除）。
- 修复 `/api/health` 版本号写死 0.2.7 的问题（改为读 `app.version`）。

## v0.2.7：框选统一替换（字体 + 字号自选）；一键替换暂停

- **暂停**：0.2.6「一键替换所有识别字体」按钮已从页面移除（`web/index.html` 注释保留），`replaceAllFonts()` 与 `POST /api/font_match_all` 后端代码保留，恢复时取消注释并重新绑定即可。
- **框选替换**：顶栏 `#btn-region` 进入框选模式（`canvas.skipTargetFind=true` + 十字光标 + 高亮按钮），在画布上按下拖动画出矩形（`Rect` 虚线框，`__region` 标记，不进导出图、不进快照）；松手后区域存为图像坐标 `{x,y,w,h}`，自动退出框选模式。Esc 取消拖动 / 退出框选；过小（<8×8px）提示重框。
- **命中规则**：词 `ink` 框中心落入矩形记 1，否则按交集面积/词框面积，**≥0.5 命中**；面板 `#panel-region` 实时显示 `区域 W×H：识别文字 N 处（已生成 M · 待生成 K · 已删除跳过 J）`。
- **应用逻辑**（`applyRegionFont()`）：
  - 已生成的文字对象 → `applyFixedFont()` 直接设 `fontFamily / fontWeight / fontSize`，**墨迹左缘与垂直中心保持不动**（不 fitText、不改文字/颜色/字距/角度/缩放/描边），并置 `__fontLocked=true`，避免重选时被自动字体识别改回去；
  - 未点开的识别词 → 先按当前背景取色 → 顺序 `/api/inpaint` 擦原字（同手动点热区的参数：`grow=4, mask=stroke, mode=自动/纯色/Telea/MI-GAN`）→ 背景一次切换 → `makeTextFixed()` 按所选字体字号新建文字，墨迹左缘对齐原词左缘、垂直中心对齐原词中心；热区标完成并隐藏；
  - 整次应用只 push 一个快照：撤销能把文字对象与背景版本一起退回，重做恢复（e2e 已验 v/对象数双向一致）；
  - 已删除（热区 done 但文字对象被删）的词跳过并在面板计数里单列。
- **提示（阻止执行并标红）**：无图「请先选择图片」；未识别「还没有识别文字：请先点『识别文字』，再框选替换」；未框选「还没有框选区域…」；区域内无词「框选区域内没有识别文字，请重新框选」/ 框完无词「框选区域 W×H 内没有识别文字，请重新点『框选替换』框选」；未选字体「请先在右侧选择目标字体」；未填字号「请先在右侧填写目标字号（px，大于 0）」；字号 <4「目标字号过小：至少 4px」。
- 目标字号是**绝对值 px**（不是按墨迹反推的等效字号），所以统一替换后字号一致、墨迹高度随原词框差异会变化；若框内原文字大小本来不同，可先缩小框选范围分批处理。
- 实测（`tests/e2e_region_replace.js`，Edge/Chromium headless，1820×1524 邮件截图）：框 2 个未生成签名词 → 未选字体/未填字号均被拦；选 `Microsoft YaHei 400 · 20px` 应用 → 新生成 2 处、背景版本 +2、墨迹左缘/垂直中心偏差 ≤2.5px；框外「确认」不受影响；空白处框选提示无识别文字；撤销/重做对象数与版本一致；导出 PNG 不含框选虚框。

## v0.2.6：置信度保护、手动锁定、重选重算、一键替换全部字体（其中「一键替换」已暂停，见 v0.2.7）

| 能力 | 说明 |
|---|---|
| 低置信保护 | 自动匹配 Top1 `score < 0.55`：**不套用**，保留默认 `PingFang SC` + 按墨迹框拟合的字号，候选区显示红色「低置信未套用」与提示；`0.55 ≤ score < 0.68`：套用但标黄「置信偏低」并提示核对。阈值常量 `CONF_MIN / CONF_LOW`（`web/app.js`） |
| 置信分常显 | 候选 chips 一直显示相似度分数，首选项额外标注「块共识 / 单点」；tooltip 带样式、分数、块内行数/词数 |
| 手动修改优先 | 在面板改过字体 / 字重 / 字号、点过候选 chip、或点过「适配原框」→ 该文字对象 `__fontLocked = true`，之后重选它不再自动重算；锁定与低置信标记进快照，撤销/重做保持一致 |
| 重选自动重算 | 重新选中已生成的文字：未锁定则自动再跑一次 `/api/font_match`（套用且保持当前墨迹框，不再跳回原图框）；已锁定则不动 |
| 一键替换所有识别字体（`POST /api/font_match_all`） | 按 `_blocks()` 把全部 OCR 词聚块，每块只算 ≤3 个锚点词得块共识（家族按 `sqrt(词宽)` 加权 + 共识字重），**同块所有词共用同一套结论** → 与逐词点击一致的「同类型风格统一」；前端对每个已生成文字对象调 `applyFontPreserve()`：只改 `fontFamily / fontWeight / fontSize`（及等价定位），墨迹高/左上角保持，文字内容、颜色、字距、角度、横缩放、描边、背景版本全不动；不新增/删除对象。结果写回一次快照，可整体撤销 |
| 批量提示 | 无图片 →「请先选择图片」；未 OCR →「还没有识别文字…」；OCR 后但画布上没有已生成文字 →「还没有生成可编辑文字…」；全部低于阈值 →「置信度均低于 0.55…保留原有字体」；部分失败/低置信 → 状态栏写明明细（替换 N 处 / 低置信 M 处 / 未能匹配 K 处） |
| 批量性能 | 实测 1820×1524 邮件截图（31 词 / 13 块 / 23 锚点）冷启动约 7–15s（首次），缓存命中 8ms；仅对已生成的文字对象生效，其余 OCR 词仍可在点选时按需匹配 |

测试：`tests/e2e_font_all.js` 覆盖三条无目标提示、手动改字体后再批量换回、内容/颜色/字距/角度/墨迹框保持、低置信词保留默认字体、撤销回退。

## 已知限制

- 仍是整词替换（RapidOCR 词框，无字符级选区）
- 字体识别给候选排序，Top1 不保证百分百是原字体：粗体/小字/艺术字/压缩过截图会偏；原字体本机没装时只能取最接近替代。可点候选 chip 或下拉改
- 同一词里混色（如黑色标签 + 蓝色下划线链接）会整词用同一颜色，链接色/下划线暂不保留
- 旋转/透视/弧形文字、渐变/描边/阴影原样还原未做
- 斜体、发光字未支持

## 目录

```
img-edit/
├── server/app.py            FastAPI 全部接口
├── server/requirements.txt
├── models/migan-pipeline-v2.onnx   MI-GAN（可选，fetch_models.sh 下载）
├── web/{index.html,style.css,app.js,vendor/fabric.min.js}
├── scripts/{start.sh,fetch_models.sh}
├── tests/{e2e_p0_edit_flow.js,e2e_p1.js,e2e_ink_fit.js,e2e_region_font.js,e2e_auto_font_mail.js,e2e_font_all.js,e2e_region_replace.js}   puppeteer-core 端到端（需本机 Chrome）
└── data/                     sessions（v{n}.png 版本链）、fonts.json、fonts 缓存
```

## 接口（本机 127.0.0.1，无鉴权）

| 方法 | 路径 | 入参 | 返回 |
|---|---|---|---|
| POST | `/api/upload` | multipart `file` | `{id, width, height, version}` |
| POST | `/api/ocr` | `{id}` | `{words:[{i,text,score,x,y,w,h,ink,angle,poly}]}`（`ink` 为墨迹框，可能为 `null`） |
| POST | `/api/inpaint` | `{id,x,y,w,h,grow?,mode?,mask?}` | `{version, method, mask, image}`；`mode=auto|solid|telea|ns|migan`，`mask=stroke|rect` |
| POST | `/api/goto` | `{id, v}` | 切版本，返回该版本 `image` |
| POST | `/api/reset` | `{id}` | 回 v0，删历史 |
| GET | `/api/image/{id}?v=n` | — | 版本图 PNG（不传 v 取当前） |
| GET | `/api/fonts` | — | `{count, zh, fonts:[{family,style,zh,path,index}]}` |
| POST | `/api/font_match` | `{id,text,x,y,w,h,top?,consensus?}` | `{candidates:[{family,style,score}], tested, block}` |
| POST | `/api/font_match_all` | `{id, top?}` | `{items:[{i,text,family,style,score,block_words,block_lines,consensus,reason?}], blocks, tested}`；同块词共用共识结果 |
| GET | `/api/health` | — | `{ok, version, migan}` |

## 许可与来源

Fabric.js 6.9.1（MIT）、RapidOCR + onnxruntime（Apache-2.0/MIT）、OpenCV（Apache-2.0）、FastAPI/uvicorn（MIT）、Pillow（HPND）、fontTools（MIT）。
MI-GAN 模型权重（Picsart-AI-Research/MI-GAN，MIT），ONNX 管线取自 HuggingFace `anyisalin/migan-onnx`。
未复用 `lxfater/inpaint-web`（GPL-3.0）源码。
