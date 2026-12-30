"""图改匠 本地后端 P1

接口：
- POST /api/upload            上传图片 → session（EXIF 纠正、白底合成透明）
- POST /api/ocr               RapidOCR 文字识别 → 词框
- POST /api/inpaint           擦除并新建版本（stroke/rect mask；solid/telea/ns/migan 修复）
- POST /api/reset             清空历史回原图
- POST /api/goto              切换到某个版本（撤销/重做用）
- GET  /api/image/{sid}?v=n   取指定版本图（不传 v = 当前版本）
- POST /api/font_match        字形匹配识别字体 Top-N
- GET  /api/fonts             本机字体清单（带中文覆盖标记）
- GET  /api/health

版本管理：data/sessions/<sid>/v{n}.png，meta.json 记当前版本。
"""
from __future__ import annotations

import base64
import io
import json
import math
import os
import shutil
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageDraw, ImageFont, ImageOps
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "sessions"
MODELS = ROOT / "models"
WEB = ROOT / "web"
DATA.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="图改匠 img-edit", version="0.3.0")
app.add_middleware(
    CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"]
)

_ocr = None
_migan = None
_fonts = None


# ---------------------------------------------------------------- 基础

def _engine():
    global _ocr
    if _ocr is None:
        from rapidocr_onnxruntime import RapidOCR

        _ocr = RapidOCR()
    return _ocr


def _migan_session():
    global _migan
    if _migan is None:
        import onnxruntime as ort

        p = MODELS / "migan-pipeline-v2.onnx"
        if not p.exists():
            raise HTTPException(503, "MI-GAN 模型缺失：models/migan-pipeline-v2.onnx（跑 scripts/fetch_models.sh 下载）")
        so = ort.SessionOptions()
        so.log_severity_level = 3
        _migan = ort.InferenceSession(str(p), so, providers=["CPUExecutionProvider"])
    return _migan


def _sess(sid: str) -> Path:
    if not sid or "/" in sid or ".." in sid or len(sid) > 64:
        raise HTTPException(400, "bad session id")
    d = DATA / sid
    if not d.is_dir():
        raise HTTPException(404, "session not found")
    return d


def _meta(d: Path) -> dict:
    f = d / "meta.json"
    if f.exists():
        try:
            return json.loads(f.read_text())
        except Exception:
            pass
    return {"v": 0}


def _set_meta(d: Path, m: dict) -> None:
    (d / "meta.json").write_text(json.dumps(m))


def _vpath(d: Path, v: int) -> Path:
    return d / f"v{v}.png"


def _data_url(bgr: np.ndarray) -> str:
    ok, buf = cv2.imencode(".png", bgr)
    if not ok:
        raise HTTPException(500, "encode failed")
    return "data:image/png;base64," + base64.b64encode(buf.tobytes()).decode()


@app.get("/api/health")
def health():
    return {"ok": True, "name": "图改匠", "version": app.version, "migan": (MODELS / "migan-pipeline-v2.onnx").exists()}


@app.post("/api/upload")
async def upload(file: UploadFile = File(...)):
    raw = await file.read()
    if not raw:
        raise HTTPException(400, "empty file")
    try:
        im = Image.open(io.BytesIO(raw))
        im = ImageOps.exif_transpose(im)
        if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
            im = im.convert("RGBA")
            bg = Image.new("RGB", im.size, (255, 255, 255))
            bg.paste(im, mask=im.split()[-1])
            im = bg
        else:
            im = im.convert("RGB")
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, f"无法解析图片: {e}")
    sid = uuid.uuid4().hex[:16]
    d = DATA / sid
    d.mkdir(parents=True, exist_ok=True)
    im.save(d / "original.png")
    im.save(d / "v0.png")
    _set_meta(d, {"v": 0})
    return {"id": sid, "width": im.width, "height": im.height, "version": 0}


@app.get("/api/image/{sid}")
def get_image(sid: str, v: int | None = None):
    d = _sess(sid)
    if v is None:
        v = _meta(d)["v"]
    p = _vpath(d, v)
    if not p.exists():
        raise HTTPException(404, "version not found")
    return FileResponse(p, media_type="image/png", headers={"Cache-Control": "no-store"})


# ---------------------------------------------------------------- OCR

class IdReq(BaseModel):
    id: str


def _ink_bbox(gray: np.ndarray, x: float, y: float, w: float, h: float) -> dict | None:
    """在 OCR 框附近按亮度差提取真实墨迹外接框。

    RapidOCR 的检测框对小字有最小高度（约 16px padding），直接拿框高当字高会把
    10~14px 的文字放大 1.2~1.8 倍；大字号反而略偏小。这里返回贴合笔画的外接框，
    没有把握时返回 None（前端回退到 OCR 框）。
    """
    H, W = gray.shape[:2]
    pad = 4
    x0 = max(0, int(round(x)) - pad)
    y0 = max(0, int(round(y)) - pad)
    x1 = min(W, int(round(x + w)) + pad)
    y1 = min(H, int(round(y + h)) + pad)
    reg = gray[y0:y1, x0:x1]
    if reg.size < 16:
        return None
    ring = np.concatenate([reg[0, :], reg[-1, :], reg[:, 0], reg[:, -1]])
    bg = float(np.median(ring))
    diff = np.abs(reg - bg)
    dmax = float(np.percentile(diff, 99.7))
    if dmax < 28:
        return None
    thr = max(14.0, 0.28 * dmax)
    m = (diff > thr).astype(np.uint8)
    n, lab, stats, _ = cv2.connectedComponentsWithStats(m, 8)
    if n <= 1:
        return None
    keep = np.zeros_like(m)
    for i in range(1, n):
        if stats[i, cv2.CC_STAT_AREA] >= 2:
            keep[lab == i] = 1
    ys, xs = np.where(keep > 0)
    if len(xs) < 6:
        return None
    bx0, bx1 = int(xs.min()) + x0, int(xs.max()) + x0
    by0, by1 = int(ys.min()) + y0, int(ys.max()) + y0
    # 墨迹明显超出 OCR 框（>原框 1.5 倍或面积离谱）视为把邻近内容吃进来了，放弃
    if (by1 - by0 + 1) > max(h * 1.6, h + 12) or (bx1 - bx0 + 1) > max(w * 1.3, w + 12):
        return None
    return {"x": bx0, "y": by0, "w": bx1 - bx0 + 1, "h": by1 - by0 + 1}


def _ocr_words(img: np.ndarray, gray: np.ndarray) -> list[dict]:
    res, _elapse = _engine()(img)
    words = []
    if res:
        for i, item in enumerate(res):
            box, text, score = item[0], item[1], item[2]
            pts = [(float(p[0]), float(p[1])) for p in box]
            xs = [p[0] for p in pts]
            ys = [p[1] for p in pts]
            x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
            ang = math.degrees(math.atan2(pts[1][1] - pts[0][1], pts[1][0] - pts[0][0]))
            if ang > 45:
                ang -= 90
            elif ang < -45:
                ang += 90
            ink = _ink_bbox(gray, x0, y0, x1 - x0, y1 - y0)
            words.append(
                {
                    "i": i,
                    "text": str(text),
                    "score": round(float(score), 4),
                    "x": round(x0, 1),
                    "y": round(y0, 1),
                    "w": round(x1 - x0, 1),
                    "h": round(y1 - y0, 1),
                    "ink": ink,
                    "angle": round(ang, 2),
                    "poly": [[round(p[0], 1), round(p[1], 1)] for p in pts],
                }
            )
    return words


_ocr_words_cache: dict[str, tuple[float, list[dict]]] = {}


def _session_words(sid: str) -> list[dict]:
    """会话原图的 OCR 词表（按 original.png mtime 缓存；字体识别按行取同区域词用）。"""
    d = _sess(sid)
    p = d / "original.png"
    mt = p.stat().st_mtime
    hit = _ocr_words_cache.get(sid)
    if hit and hit[0] == mt:
        return hit[1]
    img = cv2.imread(str(p))
    if img is None:
        return []
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float32)
    words = _ocr_words(img, gray)
    _ocr_words_cache[sid] = (mt, words)
    return words


@app.post("/api/ocr")
def ocr(req: IdReq):
    d = _sess(req.id)
    img = cv2.imread(str(d / "original.png"))
    if img is None:
        raise HTTPException(500, "read image failed")
    h, w = img.shape[:2]
    words = _session_words(req.id)
    return {"id": req.id, "width": w, "height": h, "words": words}


# ---------------------------------------------------------------- 擦除

def _ring_pixels(img: np.ndarray, x0: int, y0: int, x1: int, y1: int, t: int = 2) -> np.ndarray:
    H, W = img.shape[:2]
    ox0, oy0 = max(0, x0 - t), max(0, y0 - t)
    ox1, oy1 = min(W, x1 + t), min(H, y1 + t)
    parts = [
        img[oy0:oy1, ox0:x0].reshape(-1, 3) if x0 > ox0 else None,
        img[oy0:oy1, x1:ox1].reshape(-1, 3) if ox1 > x1 else None,
        img[oy0:y0, x0:x1].reshape(-1, 3) if y0 > oy0 else None,
        img[y1:oy1, x0:x1].reshape(-1, 3) if oy1 > y1 else None,
    ]
    parts = [p for p in parts if p is not None and len(p)]
    if not parts:
        return np.array([[255, 255, 255]], dtype=np.uint8)
    return np.concatenate(parts, axis=0)


def _uniform(img: np.ndarray, x0: int, y0: int, x1: int, y1: int) -> bool:
    ring = _ring_pixels(img, x0, y0, x1, y1).astype(np.float32)
    if len(ring) < 8:
        return False
    return float(ring.std(axis=0).max()) <= 6.0


def _build_mask(img: np.ndarray, x0: int, y0: int, x1: int, y1: int, mode: str) -> tuple[np.ndarray, str]:
    """返回 (mask 255=待修复, 实际用的模式)。"""
    H, W = img.shape[:2]
    region = np.zeros((H, W), np.uint8)
    region[y0:y1, x0:x1] = 255
    if mode == "rect":
        return region, "rect"
    # stroke：只取文字笔画（与背景色差大的像素），再膨胀吃掉抗锯齿
    pad = 6
    sx0, sy0 = max(0, x0 - pad), max(0, y0 - pad)
    sx1, sy1 = min(W, x1 + pad), min(H, y1 + pad)
    gray = cv2.cvtColor(img[sy0:sy1, sx0:sx1], cv2.COLOR_BGR2GRAY).astype(np.int16)
    edge = np.concatenate([gray[:2].ravel(), gray[-2:].ravel(), gray[:, :2].ravel(), gray[:, -2:].ravel()])
    bg = float(np.median(edge))
    diff = np.abs(gray - bg)
    mx = float(diff.max())
    if mx < 20:
        return region, "rect"
    thr = max(20.0, 0.32 * mx)
    m = (diff > thr).astype(np.uint8) * 255
    m = cv2.dilate(m, np.ones((3, 3), np.uint8), iterations=2)
    stroke = np.zeros((H, W), np.uint8)
    stroke[sy0:sy1, sx0:sx1] = m
    stroke = cv2.bitwise_and(stroke, region)
    if int((stroke > 0).sum()) < 8:
        return region, "rect"
    return stroke, "stroke"


def _run_migan(img: np.ndarray, mask: np.ndarray) -> np.ndarray:
    """MI-GAN pipeline：mask=255 表示保留，0 表示修复（与内部 mask 语义相反）。"""
    sess = _migan_session()
    H, W = img.shape[:2]
    rgb = img[:, :, ::-1]
    inp = np.ascontiguousarray(rgb.transpose(2, 0, 1)[None], dtype=np.uint8)
    m = np.ascontiguousarray((255 - mask)[None, None], dtype=np.uint8)
    out = sess.run(None, {"image": inp, "mask": m})[0][0]  # RGB
    return np.ascontiguousarray(out.transpose(1, 2, 0)[:, :, ::-1])


class InpaintReq(BaseModel):
    id: str
    x: float
    y: float
    w: float
    h: float
    grow: int = 4
    mode: str = "auto"  # auto | solid | telea | ns | migan
    mask: str = "stroke"  # stroke | rect


@app.post("/api/inpaint")
def inpaint(req: InpaintReq):
    d = _sess(req.id)
    meta = _meta(d)
    img = cv2.imread(str(_vpath(d, meta["v"])))
    if img is None:
        raise HTTPException(500, "read image failed")
    H, W = img.shape[:2]
    g = max(0, int(req.grow))
    x0 = max(0, int(math.floor(req.x)) - g)
    y0 = max(0, int(math.floor(req.y)) - g)
    x1 = min(W, int(math.ceil(req.x + req.w)) + g)
    y1 = min(H, int(math.ceil(req.y + req.h)) + g)
    if x1 - x0 < 2 or y1 - y0 < 2:
        raise HTTPException(400, "region too small")

    mask, mask_used = _build_mask(img, x0, y0, x1, y1, req.mask)

    method = req.mode
    if method == "auto":
        method = "solid" if _uniform(img, x0, y0, x1, y1) else "migan"

    if method == "solid":
        ring = _ring_pixels(img, x0, y0, x1, y1)
        color = np.median(ring, axis=0).astype(np.uint8)
        img[mask > 0] = color
        used = "solid"
    elif method == "migan":
        try:
            if mask_used != "rect":
                # MI-GAN 用笔画 mask 会留残影，改用块状矩形 mask
                mask, mask_used = _build_mask(img, x0, y0, x1, y1, "rect")
            img = _run_migan(img, mask)
            used = "migan"
        except HTTPException:
            raise
        except Exception:
            img = cv2.inpaint(img, mask, 3, cv2.INPAINT_TELEA)
            used = "telea"
    elif method == "ns":
        img = cv2.inpaint(img, mask, 3, cv2.INPAINT_NS)
        used = "ns"
    else:
        img = cv2.inpaint(img, mask, 3, cv2.INPAINT_TELEA)
        used = "telea"

    new_v = meta["v"] + 1
    # 截断旧分支
    for p in d.glob("v*.png"):
        try:
            if int(p.stem[1:]) >= new_v:
                p.unlink()
        except ValueError:
            pass
    cv2.imwrite(str(_vpath(d, new_v)), img)
    _set_meta(d, {"v": new_v})
    return {"id": req.id, "version": new_v, "method": used, "mask": mask_used, "image": _data_url(img), "width": W, "height": H}


class GotoReq(BaseModel):
    id: str
    v: int


@app.post("/api/goto")
def goto(req: GotoReq):
    d = _sess(req.id)
    if not _vpath(d, req.v).exists():
        raise HTTPException(404, "version not found")
    _set_meta(d, {"v": req.v})
    img = cv2.imread(str(_vpath(d, req.v)))
    return {"id": req.id, "version": req.v, "image": _data_url(img), "width": img.shape[1], "height": img.shape[0]}


@app.post("/api/reset")
def reset(req: IdReq):
    d = _sess(req.id)
    for p in d.glob("v*.png"):
        try:
            if int(p.stem[1:]) > 0:
                p.unlink()
        except ValueError:
            pass
    _set_meta(d, {"v": 0})
    img = cv2.imread(str(_vpath(d, 0)))
    return {"id": req.id, "version": 0, "image": _data_url(img), "width": img.shape[1], "height": img.shape[0]}


# ---------------------------------------------------------------- 本机字体

FONT_DIRS = [
    Path("/System/Library/Fonts"),
    Path("/System/Library/Fonts/Supplemental"),
    Path("/Library/Fonts"),
    Path.home() / "Library/Fonts",
]


def _font_has_zh(path: str, idx: int) -> bool:
    try:
        from fontTools.ttLib import TTFont

        f = TTFont(path, fontNumber=idx, lazy=True)
        cmap = f.getBestCmap() or {}
        ok = 0x4E2D in cmap  # 「中」
        f.close()
        return ok
    except Exception:
        return False


def _ft_names(path: Path, idx: int) -> tuple[str, str] | None:
    """用 fontTools 读 name 表拿真正的族名/字形名（PIL 会把 GBK 编码名弄成乱码）。"""
    try:
        from fontTools.ttLib import TTCollection, TTFont

        if path.suffix.lower() == ".ttc":
            f = TTCollection(str(path), lazy=True).fonts[idx]
        else:
            f = TTFont(str(path), lazy=True)
        recs = {}
        for rec in f["name"].names:
            if rec.nameID in (1, 2):
                try:
                    txt = rec.toUnicode()
                except Exception:
                    continue
                # 优先 Windows 平台 Unicode 记录
                score = 2 if rec.platformID == 3 else (1 if rec.platformID == 0 else 0)
                cur = recs.get(rec.nameID)
                if cur is None or score > cur[0]:
                    recs[rec.nameID] = (score, txt)
        if 1 in recs:
            return recs[1][1].strip(), (recs.get(2, (0, ""))[1] or "").strip()
    except Exception:
        return None
    return None


def _scan_one(p: Path, idx: int, out: list[dict], seen: set) -> bool:
    try:
        ft = ImageFont.truetype(str(p), 24, index=idx)
    except Exception:
        return False
    try:
        fam, style = ft.getname()
    except Exception:
        fam, style = p.stem, ""
    # GBK 编码的国产字体名会被 PIL 解成乱码（如 "??_GB2312"、"???????"），改读 name 表
    if not fam.strip() or "?" in fam or "\ufffd" in fam:
        real = _ft_names(p, idx)
        if real and real[0]:
            fam, style = real[0], (real[1] or style)
    fam = (fam or "").strip()
    style = (style or "").strip()
    if not fam:
        return True
    key = (fam.lower(), style.lower())
    if key not in seen:
        seen.add(key)
        out.append({"family": fam, "style": style, "zh": _font_has_zh(str(p), idx), "path": str(p), "index": idx})
    return True


def _scan_fonts() -> list[dict]:
    out, seen = [], set()
    cands = []
    for d in FONT_DIRS:
        if d.is_dir():
            cands += [p for p in sorted(d.iterdir()) if p.suffix.lower() in (".ttf", ".otf", ".ttc")]
    # 苹方（macOS 系统默认中文界面字体）不在常规字体目录，从 AssetV2 资产里取
    for root in sorted(Path("/System/Library/AssetsV2").glob("com_apple_MobileAsset_Font*")):
        cands += sorted(root.glob("*/AssetData/PingFang.ttc"))
    for p in cands:
        max_idx = 20 if p.suffix.lower() == ".ttc" else 1
        for idx in range(max_idx):
            if not _scan_one(p, idx, out, seen):
                break
    out.sort(key=lambda x: (not x["zh"], x["family"].lower(), x["style"].lower()))
    return out


def get_fonts() -> list[dict]:
    global _fonts
    if _fonts is not None:
        return _fonts
    cache = DATA.parent / "fonts.json"
    if cache.exists():
        try:
            _fonts = json.loads(cache.read_text())
            return _fonts
        except Exception:
            pass
    _fonts = _scan_fonts()
    try:
        cache.write_text(json.dumps(_fonts, ensure_ascii=False))
    except Exception:
        pass
    return _fonts


@app.get("/api/fonts")
def api_fonts():
    lst = get_fonts()
    return {"count": len(lst), "zh": sum(1 for f in lst if f["zh"]), "fonts": lst}


# ---------------------------------------------------------------- 字体识别

def _strip_rules(a: np.ndarray) -> np.ndarray:
    """去掉长横下划线所在的行（超链接/签名分隔线）：整行几乎全是墨迹的细带，
    留着会把墨迹框拉高、把字格比对全带偏。"""
    h, w = a.shape[:2]
    if w < 24 or h < 4:
        return a
    rows = (a > 0.45).mean(axis=1)
    bad = np.where(rows > 0.55)[0]
    if len(bad) == 0:
        return a
    out = a.copy()
    groups = []
    s0 = prev = int(bad[0])
    for r in bad[1:]:
        r = int(r)
        if r == prev + 1:
            prev = r
        else:
            groups.append((s0, prev))
            s0 = prev = r
    groups.append((s0, prev))
    limit = max(3, int(0.22 * h))
    changed = False
    for g0, g1 in groups:
        if g1 - g0 + 1 <= limit:
            out[g0 : g1 + 1] = 0.0
            changed = True
    return out if changed else a


def _target_alpha(gray: np.ndarray) -> np.ndarray | None:
    """词框灰度 → 0..1 墨迹强度图（自动适应浅字/深底），去下划线后裁到墨迹外接框。"""
    g = gray.astype(np.float32)
    edge = np.concatenate([g[:2].ravel(), g[-2:].ravel(), g[:, :2].ravel(), g[:, -2:].ravel()])
    bg = float(np.median(edge))
    flat = np.sort(g.ravel())
    k = max(1, int(len(flat) * 0.03))
    dark, bright = float(flat[:k].mean()), float(flat[-k:].mean())
    if bg - dark >= bright - bg:
        if bg - dark < 20:
            return None
        a = (bg - g) / (bg - dark)
    else:
        if bright - bg < 20:
            return None
        a = (g - bg) / (bright - bg)
    a = np.clip(a, 0.0, 1.0).astype(np.float32)
    a = _strip_rules(a)
    ys, xs = np.where(a > 0.15)
    if len(xs) < 6:
        return None
    return a[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]


def _font_score(t: np.ndarray, r: np.ndarray) -> float:
    """目标字形与候选字形（同高）的相似度 0..1：平移搜索取归一化互相关峰值。"""
    th, tw = t.shape[:2]
    rh, rw = r.shape[:2]
    if rh < 3 or rw < 2 or th < 3 or tw < 2:
        return 0.0
    pad = max(6, int(round(th * 0.3)))
    tpl = cv2.copyMakeBorder(t, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=0)
    # 轻微高斯模糊：目标多是 ClearType/亚像素渲染或缩放过的截图，候选是 Pillow 灰度渲染，
    # 直接逐像素比会被抗锯齿差异吃掉；模糊到同一带宽后形状差异（字形骨架/重心）才显出来
    tpl_b = cv2.GaussianBlur(tpl, (0, 0), 0.7) if th >= 10 else tpl
    best = 0.0
    for sc in (0.94, 1.0, 1.06):
        h = max(3, int(round(th * sc)))
        w = max(2, int(round(rw * h / rh)))
        r2 = cv2.resize(r, (w, h), interpolation=cv2.INTER_AREA)
        if h > tpl.shape[0] or w > tpl.shape[1]:
            oy = max(0, (h - tpl.shape[0]) // 2)
            ox = max(0, (w - tpl.shape[1]) // 2)
            r2 = r2[oy : oy + min(h, tpl.shape[0]), ox : ox + min(w, tpl.shape[1])]
        if th >= 10:
            r2 = cv2.GaussianBlur(r2, (0, 0), 0.7)
        try:
            res = cv2.matchTemplate(tpl_b, r2, cv2.TM_CCOEFF_NORMED)
        except Exception:
            continue
        if res.size:
            best = max(best, float(res.max()))
    return max(0.0, min(1.0, best))


# 每个线程各自持有字体对象（Pillow 字体对象跨线程共享有风险）
_tls = threading.local()


def _truetype(path: str, index: int, px: int):
    cache = getattr(_tls, "fonts", None)
    if cache is None:
        cache = _tls.fonts = {}
    k = (path, index, px)
    ft = cache.get(k)
    if ft is None:
        ft = ImageFont.truetype(path, px, index=index)
        if len(cache) > 300:
            cache.clear()
        cache[k] = ft
    return ft


def _render_at(text: str, path: str, index: int, px: int, pad: int = 16):
    """按原生像素字号渲染 text，返回 (alpha, 每个字的累计步进 adv, pad)。"""
    try:
        ft = _truetype(path, index, px)
        adv = [0.0]
        for i in range(1, len(text) + 1):
            adv.append(float(ft.getlength(text[:i])))
        asc, desc = ft.getmetrics()
        w = int(adv[-1]) + pad * 2 + 16
        h = asc + desc + pad * 2 + 8
        im = Image.new("L", (max(16, w), max(16, h)), 0)
        ImageDraw.Draw(im).text((pad, pad), text, font=ft, fill=255)
    except Exception:
        return None
    a = np.asarray(im, dtype=np.float32) / 255.0
    ys, xs = np.where(a > 0.06)
    if len(xs) < 6:
        return None
    return a, adv, pad


def _fit_px(text: str, path: str, index: int, th: int):
    """找到让候选字墨迹高≈目标墨迹高 的原生字号（±1px 取更接近者）。"""
    r = _render_at(text, path, index, 64)
    if r is None:
        return None
    ys = np.where(r[0] > 0.06)[0]
    rh = int(ys.max() - ys.min() + 1)
    px = max(6, int(round(64 * th / max(1, rh))))
    best = None
    for p in (px - 1, px, px + 1):
        if p < 5:
            continue
        r2 = _render_at(text, path, index, p)
        if r2 is None:
            continue
        ys2 = np.where(r2[0] > 0.06)[0]
        h2 = int(ys2.max() - ys2.min() + 1)
        if best is None or abs(h2 - th) < abs(best[1] - th):
            best = (r2, h2)
    return best[0] if best else None


def _score_cells(t: np.ndarray, text: str, rinfo) -> float | None:
    """按候选字体自己的字距切格，逐字与目标对应格比对，再按字宽加权平均。
    （整串拉伸遇到字距/比例差异会累积偏移；按候选步进切格后每个字各比各的。）"""
    a, adv, pad = rinfo
    ys, xs = np.where(a > 0.06)
    ix0, ix1, iy0, iy1 = int(xs.min()), int(xs.max()) + 1, int(ys.min()), int(ys.max()) + 1
    rh, rw = iy1 - iy0, ix1 - ix0
    th, tw = t.shape[:2]
    if rh < 4 or rw < 4:
        return None
    sx = tw / rw
    if not (0.5 < sx * rh / th < 2.0):
        return None
    scores, weights = [], []
    n = len(text)
    idxs = [i for i, ch in enumerate(text) if not ch.isspace()]
    if not idxs:
        return None
    # 长句抽样比对：字形判别力很快饱和，全串逐字只是白耗时间（>18 字等距抽 18 个）
    if len(idxs) > 18:
        step = (len(idxs) - 1) / 17.0
        idxs = [idxs[int(round(k * step))] for k in range(18)]
    for i in idxs:
        ch = text[i]
        # 字格 = 该字自己的步进区间 [adv[i], adv[i+1]]，不跨到相邻字（旧版误把区间扩到下一个字的半宽，格内混进邻居笔画）
        lo = adv[i]
        hi = adv[i + 1]
        rx0 = int(max(0, math.floor(pad + lo)))
        rx1 = int(min(a.shape[1], math.ceil(pad + hi)))
        if rx1 - rx0 < 2:
            continue
        rcell = a[iy0:iy1, rx0:rx1]
        rys, rxs = np.where(rcell > 0.15)
        if len(rxs) < 3:
            continue
        rg = rcell[rys.min() : rys.max() + 1, rxs.min() : rxs.max() + 1]
        u0 = pad + lo - ix0
        u1 = pad + hi - ix0
        tx0 = int(max(0, math.floor(u0 * sx)))
        tx1 = int(min(tw, math.ceil(u1 * sx)))
        if tx1 - tx0 < 2:
            continue
        tcell = t[:, tx0:tx1]
        tys, txs = np.where(tcell > 0.15)
        if len(txs) < 3:
            continue
        tg = tcell[tys.min() : tys.max() + 1, txs.min() : txs.max() + 1]
        if tg.shape[0] < 4 or tg.shape[1] < 2 or rg.shape[0] < 3:
            continue
        sc = _font_score(tg, rg)
        # 笔画粗细（平均墨量）校正：只看相关性时，偏粗的字重偶尔会因抗锯齿糊边略占便宜
        tm, rm = float(tg.mean()), float(rg.mean())
        if tm > 1e-3 and rm > 1e-3:
            sc *= 1.0 - 0.35 * min(1.0, abs(tm - rm) / max(tm, rm))
        scores.append(sc)
        weights.append(float(rg.shape[1]))
    if not scores:
        return None
    return float(np.average(scores, weights=weights))


# ---- 字体打分（带缓存 + 线程并行） ----
_FM_ROWS_CACHE: dict[tuple, list[dict]] = {}
_FM_WORKERS = min(8, (os.cpu_count() or 4))
_FM_CACHE_MAX = 600


def _word_box(w: dict) -> dict:
    b = w.get("ink") or w
    return {"x": float(b["x"]), "y": float(b["y"]), "w": float(b["w"]), "h": float(b["h"])}


def _target_of(img: np.ndarray, box: dict):
    H, W = img.shape[:2]
    x0 = max(0, int(round(box["x"])))
    y0 = max(0, int(round(box["y"])))
    x1 = min(W, int(math.ceil(box["x"] + box["w"])))
    y1 = min(H, int(math.ceil(box["y"] + box["h"])))
    if x1 - x0 < 4 or y1 - y0 < 4:
        return None
    return _target_alpha(cv2.cvtColor(img[y0:y1, x0:x1], cv2.COLOR_BGR2GRAY))


def _rows_key(sid: str, text: str, box: dict) -> tuple:
    return (sid, text, round(box["x"]), round(box["y"]), round(box["w"]), round(box["h"]))


def _compute_rows_batch(sid: str, items: list[tuple[str, dict]]) -> list[list[dict]]:
    """多个 (text, box) 一次算完：每项返回按相似度降序的 [{family, style, score}]。"""
    keys = [_rows_key(sid, t, b) for t, b in items]
    todo = [i for i, k in enumerate(keys) if k not in _FM_ROWS_CACHE]
    if todo:
        img = cv2.imread(str(_sess(sid) / "original.png"))
        fonts = [f for f in get_fonts() if f["zh"] and not str(f["family"]).startswith(".")]
        targets: dict[int, np.ndarray] = {}
        jobs = []
        for i in todo:
            text, box = items[i]
            t = _target_of(img, box) if img is not None else None
            if t is None or t.shape[0] < 6 or t.shape[1] < 6:
                continue
            targets[i] = t
            for f in fonts:
                jobs.append((i, text, int(t.shape[0]), f))

        def one(job):
            i, text, th, f = job
            try:
                rinfo = _fit_px(text, f["path"], f["index"], th)
                if rinfo is None:
                    return None
                sc = _score_cells(targets[i], text, rinfo)
                if sc is None:
                    return None
                if str(f["family"]).endswith((" TC", " HK", " MO")):
                    sc -= 0.02
                return (i, {"family": f["family"], "style": f["style"], "score": float(sc)})
            except Exception:
                return None

        acc: dict[int, list[dict]] = {i: [] for i in todo}
        if jobs:
            with ThreadPoolExecutor(max_workers=_FM_WORKERS) as ex:
                for r in ex.map(one, jobs, chunksize=4):
                    if r is not None:
                        acc[r[0]].append(r[1])
        if len(_FM_ROWS_CACHE) > _FM_CACHE_MAX:
            _FM_ROWS_CACHE.clear()
        for i in todo:
            _FM_ROWS_CACHE[keys[i]] = sorted(acc.get(i, []), key=lambda v: -v["score"])
    return [_FM_ROWS_CACHE.get(k, []) for k in keys]


def _family_rank(rows: list[dict], k: int) -> list[dict]:
    seen, out = set(), []
    for r in rows:
        fk = str(r["family"]).lower()
        if fk in seen:
            continue
        seen.add(fk)
        out.append({"family": r["family"], "style": r["style"], "score": round(float(r["score"]), 3)})
        if len(out) >= max(1, k):
            break
    return out


def _blocks(words: list[dict]) -> list[list[dict]]:
    """把 OCR 词按行聚成文字块：行间距≈行高、字高相近、左缘大致对齐。"""
    ws = [w for w in words if str(w.get("text", "")).strip()]
    ws.sort(key=lambda w: (_word_box(w)["y"], _word_box(w)["x"]))
    blocks: list[list[dict]] = []
    for w in ws:
        b = _word_box(w)
        for blk in blocks:
            rb = _word_box(blk[-1])
            lh = max(rb["h"], 1.0)
            gap = b["y"] - (rb["y"] + rb["h"])
            if -0.6 * lh <= gap <= 0.9 * lh and abs(b["h"] - rb["h"]) <= 0.35 * lh and abs(b["x"] - rb["x"]) < 6 * lh:
                blk.append(w)
                break
        else:
            blocks.append([w])
    return blocks


def _find_block(words: list[dict], req: "FontMatchReq") -> list[dict] | None:
    for blk in _blocks(words):
        for w in blk:
            b = _word_box(w)
            if (
                abs(b["x"] - req.x) <= max(4.0, 0.25 * b["w"])
                and abs(b["y"] - req.y) <= max(4.0, 0.25 * b["h"])
                and abs(b["w"] - req.w) <= max(10.0, 0.3 * b["w"])
            ):
                return blk
    return None


def _anchor_words(blk: list[dict], k: int = 3) -> list[dict]:
    """块内挑信息量最大的词做锚点：中文字数优先，其次总长、像素宽。"""
    def cjk(w):
        return sum(1 for ch in str(w["text"]) if "\u4e00" <= ch <= "\u9fff")

    scored = sorted(blk, key=lambda w: (-cjk(w), -len(str(w["text"])), -_word_box(w)["w"]))
    out = [w for w in scored[:k] if cjk(w) >= 2 or len(str(w["text"])) >= 4]
    return out or scored[:1]


def _block_consensus(anchors: list[dict], batch_rows: list[list[dict]]) -> dict | None:
    """块内锚点词的各家族得分按 sqrt(词宽) 加权平均，返回 {family, style, score, lines}。"""
    agg: dict[str, dict] = {}
    lines = 0
    for w, rows in zip(anchors, batch_rows):
        if not rows:
            continue
        lines += 1
        # 按词宽加权：长行信息量大、单字误差小，短词（3 字姓名）不该跟 30 字的机构名同权
        wt = math.sqrt(max(16.0, float(_word_box(w).get("w", 0.0))))
        seen = set()
        for r in rows:
            fk = str(r["family"]).lower()
            a = agg.setdefault(fk, {"family": r["family"], "num": 0.0, "den": 0.0, "styles": {}})
            if fk not in seen:
                seen.add(fk)
                a["num"] += r["score"] * wt
                a["den"] += wt
            st = a["styles"].setdefault(r["style"], [0.0, 0.0])
            st[0] += r["score"] * wt
            st[1] += wt
    if not agg:
        return None
    bf = max(agg.values(), key=lambda v: v["num"] / max(v["den"], 1e-6))
    bsc = bf["num"] / max(bf["den"], 1e-6)
    bstyle = max(bf["styles"].items(), key=lambda kv: kv[1][0] / max(kv[1][1], 1e-6))[0]
    return {"family": bf["family"], "style": bstyle, "score": round(float(bsc), 3), "lines": lines}


class FontMatchReq(BaseModel):
    id: str
    text: str
    x: float
    y: float
    w: float
    h: float
    top: int = 8
    consensus: bool = True


@app.post("/api/font_match")
def font_match(req: FontMatchReq):
    d = _sess(req.id)
    img = cv2.imread(str(d / "original.png"))
    if img is None:
        raise HTTPException(500, "read image failed")
    if req.w < 4 or req.h < 4:
        raise HTTPException(400, "box too small")
    box = {"x": req.x, "y": req.y, "w": req.w, "h": req.h}
    topn = max(1, min(int(req.top), 20))
    words = _session_words(req.id)
    blk = _find_block(words, req) if req.consensus else None
    if not blk or len(blk) < 2:
        rows = _compute_rows_batch(req.id, [(req.text, box)])[0]
        if not rows:
            return {"candidates": [], "reason": "框内没有可提取的字形或字形太小", "tested": 0, "block": None}
        return {"candidates": _family_rank(rows, topn), "tested": len(rows), "block": None}

    anchors = _anchor_words(blk, 3)
    items = [(req.text, box)] + [(str(w["text"]), _word_box(w)) for w in anchors]
    batch = _compute_rows_batch(req.id, items)
    clicked_rows = batch[0]
    if not clicked_rows:
        return {"candidates": [], "reason": "框内没有可提取的字形或字形太小", "tested": 0, "block": None}

    # 同一文字块内取各锚点词的家族得分（同家族只取该词最像的字面），按词长加权平均；
    # 同时按 (家族, 字面) 聚合字重得分，得到块共识字重。
    agg_done = _block_consensus(anchors, batch[1:])
    lines = agg_done["lines"] if agg_done else 0

    cands = _family_rank(clicked_rows, topn)
    block = None
    if agg_done is not None:
        bf_family = agg_done["family"]
        bstyle = agg_done["style"]
        bsc = agg_done["score"]
        block = {"family": bf_family, "style": bstyle, "score": round(float(bsc), 3), "lines": lines, "words": len(blk)}
        # 用块内共识家族替换当前词的首选：同一区域点哪都一个结论。
        # 字重默认也随块共识；当前词明显更像别的字重（差值 ≥0.05，例如姓名加粗）才用当前词自己的。
        fk = str(bf_family).lower()
        mine = [r for r in clicked_rows if str(r["family"]).lower() == fk]
        if mine:
            best = mine[0]
            base = next((r for r in mine if r["style"] == bstyle), None)
            if base is not None and base["style"] != best["style"] and best["score"] - base["score"] < 0.05:
                chosen = base
            else:
                chosen = best
            first = {"family": chosen["family"], "style": chosen["style"], "score": round(float(chosen["score"]), 3)}
        else:
            first = {"family": bf_family, "style": bstyle, "score": round(float(bsc), 3)}
        cands = [first] + [c for c in cands if str(c["family"]).lower() != fk]
        cands = cands[:topn]
    return {"candidates": cands, "tested": len(clicked_rows), "block": block}


class FontMatchAllReq(BaseModel):
    id: str
    top: int = 4


@app.post("/api/font_match_all")
def font_match_all(req: FontMatchAllReq):
    """一键批量：返回每个 OCR 词（所属文字块）的共识字体/字重/相似度，供前端统一套用。
    同一文字块共用一套结论，保证同类型文字风格一致；每块只算 ≤3 个锚点词，比逐词点击快得多。"""
    d = _sess(req.id)
    if not (d / "original.png").exists():
        raise HTTPException(404, "session not found")
    words = [w for w in _session_words(req.id) if str(w.get("text", "")).strip()]
    if not words:
        return {"items": [], "blocks": 0, "tested": 0, "reason": "还没有识别文字"}
    blocks = _blocks(words)
    anchor_sets = [_anchor_words(blk, 3) for blk in blocks]
    flat = [(str(w["text"]), _word_box(w)) for anchors in anchor_sets for w in anchors]
    rows_all = _compute_rows_batch(req.id, flat)
    out: list[dict] = []
    tested = 0
    pos = 0
    for blk, anchors in zip(blocks, anchor_sets):
        rows = rows_all[pos : pos + len(anchors)]
        pos += len(anchors)
        tested += len(anchors)
        cons = _block_consensus(anchors, rows)
        if cons is None:
            # 锚点词提不出字形（极小/退化框）时，退回用同块其它词再试
            rest = [w for w in blk if all(w is not a for a in anchors)]
            if rest:
                extra = _compute_rows_batch(req.id, [(str(w["text"]), _word_box(w)) for w in rest])
                tested += len(rest)
                cons = _block_consensus(rest, extra)
        for w in blk:
            item = {
                "i": w.get("i"),
                "text": str(w.get("text", "")),
                "family": cons["family"] if cons else None,
                "style": cons["style"] if cons else None,
                "score": cons["score"] if cons else 0.0,
                "block_words": len(blk),
                "block_lines": cons["lines"] if cons else 0,
                "consensus": bool(cons and len(blk) > 1),
            }
            if cons is None:
                item["reason"] = "所在文字块提取不到可用字形"
            out.append(item)
    return {"items": out, "blocks": len(blocks), "tested": tested}


# ---------------------------------------------------------------- 前端操作日志

CLIENT_LOG = ROOT / "data" / "client_log.txt"


class ClientLogReq(BaseModel):
    event: str
    sid: str | None = None
    data: dict | None = None


@app.post("/api/client_log")
def client_log(req: ClientLogReq):
    """前端关键动作（框选替换各步、校验拦截、JS 异常）落到 data/client_log.txt，并打印到服务日志。"""
    try:
        ts = time.strftime("%Y-%m-%d %H:%M:%S")
        payload = json.dumps(req.data or {}, ensure_ascii=False, default=str)[:2000]
        line = f"{ts} [{req.event}] sid={req.sid or '-'} {payload}"
        print("[ui] " + line, flush=True)
        with open(CLIENT_LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
        if CLIENT_LOG.stat().st_size > 512 * 1024:
            lines = CLIENT_LOG.read_text(encoding="utf-8", errors="replace").splitlines()[-1500:]
            CLIENT_LOG.write_text("\n".join(lines) + "\n", encoding="utf-8")
    except Exception:
        pass
    return {"ok": True}


@app.get("/api/client_log")
def get_client_log(n: int = 200):
    if not CLIENT_LOG.exists():
        return {"lines": []}
    lines = CLIENT_LOG.read_text(encoding="utf-8", errors="replace").splitlines()
    return {"lines": lines[-max(1, min(n, 2000)):]}


@app.middleware("http")
async def no_cache_static(request, call_next):
    """静态文件禁止浏览器缓存，避免改了前端后仍跑旧 app.js。"""
    resp = await call_next(request)
    if not request.url.path.startswith("/api/"):
        resp.headers["Cache-Control"] = "no-store, max-age=0"
    return resp


app.mount("/", StaticFiles(directory=str(WEB), html=True), name="web")

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=8765)
