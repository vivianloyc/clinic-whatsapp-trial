/* 預約提醒 OCR2 · PP-OCR 繁體（瀏覽器 ONNX）· 圖片唔會上傳 */
import * as ESearchOCR from "./vendor/esearch-ocr.js";

const DEFAULT_TEMPLATE = "{姓名}你好，提提你預約咗 {時間} 嚟安豐中醫覆診。如需更改，請回覆此訊息。";
const MODEL_DET = "ocr-models/ppocr_det.onnx";
const MODEL_REC = "ocr-models/rec_chinese_cht.onnx";
const MODEL_DIC = "ocr-models/dict_chinese_cht.txt";

const ALLOWED_EXT = /\.(jpe?g|png|webp|heic|heif)$/i;
const KNOWN_OK_TYPES = {
  "image/jpeg": true,
  "image/png": true,
  "image/webp": true,
  "image/gif": true,
  "image/bmp": true,
};

const fileInput = document.getElementById("image-files");
const drop = document.getElementById("drop");
const dropTitle = document.getElementById("drop-title");
const uploadMsg = document.getElementById("upload-msg");
const engineNote = document.getElementById("engine-note");
const thumbList = document.getElementById("thumb-list");
const preview = document.getElementById("preview");
const previewTitle = document.getElementById("preview-title");
const previewBody = document.querySelector("#preview-table tbody");
const previewMore = document.getElementById("preview-more");
const addRowBtn = document.getElementById("add-row");
const templateEl = document.getElementById("template");
const generateBtn = document.getElementById("generate");
const statusEl = document.getElementById("status");
const results = document.getElementById("results");
const cardsEl = document.getElementById("cards");
const copyAllBtn = document.getElementById("copy-all");

let patients = [];
let generated = [];
let objectUrls = [];
let ocrReady = null;
let ocrApi = null;

templateEl.value = DEFAULT_TEMPLATE;

const SIMP_TO_TRAD = {
  "广": "廣", "吴": "吳", "铭": "銘", "删": "刪", "约": "約", "预": "預",
  "时": "時", "间": "間", "电": "電", "话": "話", "张": "張", "陈": "陳",
  "邓": "鄧", "晓": "曉", "叶": "葉", "苏": "蘇", "刘": "劉", "卢": "盧",
  "韵": "韻", "机": "機", "刚": "剛", "虚": "虛", "颜": "顏", "铺": "鋪"
};

function toTrad(s) {
  return String(s || "").replace(/[\u4e00-\u9fff]/g, (ch) => SIMP_TO_TRAD[ch] || ch);
}

function setMsg(el, text, kind) {
  el.textContent = text || "";
  el.className = "msg" + (kind ? " " + kind : "");
}

function revokeUrls() {
  objectUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) {} });
  objectUrls = [];
}

/* ---------- Image decode / HEIC ---------- */

function isProbablyImageFile(file) {
  if (KNOWN_OK_TYPES[file.type]) return true;
  if (file.type === "image/heic" || file.type === "image/heif") return true;
  if (!file.type && ALLOWED_EXT.test(file.name)) return true;
  // iOS sometimes sends empty or application/octet-stream with .jpg
  if ((file.type === "" || file.type === "application/octet-stream") && ALLOWED_EXT.test(file.name)) return true;
  return false;
}

async function decodeImageFile(file) {
  // Try createImageBitmap first (jpeg/png/webp usually OK; HEIC often fails)
  try {
    const bmp = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    return canvas;
  } catch (e1) {
    // Fallback: HTMLImageElement + object URL
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error("瀏覽器解唔開呢張圖"));
        im.src = url;
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      canvas.getContext("2d").drawImage(img, 0, 0);
      return canvas;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

function preprocessCanvas(srcCanvas) {
  const scale = srcCanvas.width < 900 ? 3 : srcCanvas.width < 1400 ? 2 : 1.5;
  const w = Math.round(srcCanvas.width * scale);
  const h = Math.round(srcCanvas.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(srcCanvas, 0, 0, w, h);

  // Contrast boost + red-bar invert (white-on-red → dark-on-light)
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    let r = d[i], g = d[i + 1], b = d[i + 2];
    // detect reddish pixels (time bars)
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const isRed = r > 140 && r - g > 40 && r - b > 40 && (max - min) > 40;
    if (isRed) {
      // invert luminance so white glyphs become dark
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      const inv = 255 - y;
      d[i] = d[i + 1] = d[i + 2] = inv;
    } else {
      // mild contrast
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      const c = (y - 128) * 1.35 + 128;
      const v = Math.max(0, Math.min(255, c));
      d[i] = d[i + 1] = d[i + 2] = v;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/* ---------- OCR engine (PP-OCR CHT via esearch-ocr) ---------- */

function waitForOpenCv(timeoutMs) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    (function tick() {
      // Wrap cv: OpenCV exposes a then() that resolves with itself, and awaiting it recurses forever.
      if (typeof cv !== "undefined" && cv.Mat) return resolve({ cv });
      if (Date.now() - t0 > timeoutMs) return reject(new Error("OpenCV 載入逾時"));
      setTimeout(tick, 50);
    })();
  });
}

async function ensureOcr() {
  if (ocrReady) return ocrReady;
  ocrReady = (async () => {
    engineNote.textContent = "正在載入本機 PP-OCR 繁體模型…";
    if (typeof ort === "undefined") throw new Error("找不到 ONNX Runtime");
    // Point wasm files to CDN matching ort.min.js version
    ort.env.wasm.wasmPaths = "vendor/ort/";
    // Single thread: GitHub Pages / iPhone Safari send no cross-origin isolation headers,
    // and only the non-threaded vendor/ort/ort-wasm-simd.wasm is bundled.
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    const cvReady = await waitForOpenCv(60000);
    const dicResp = await fetch(MODEL_DIC);
    if (!dicResp.ok) throw new Error("讀唔到繁體字典檔");
    const dic = await dicResp.text();
    ocrApi = await ESearchOCR.init({
      detPath: MODEL_DET,
      recPath: MODEL_REC,
      dic,
      ort,
      cv: cvReady.cv,
      node: false,
      detShape: [960, 960],
    });
    engineNote.textContent = "引擎：PP-OCR 繁體（ONNX · 瀏覽器本機）";
    return ocrApi;
  })();
  return ocrReady;
}

async function runOcrOnCanvas(canvas) {
  const prepared = preprocessCanvas(canvas);
  const ctx = prepared.getContext("2d");
  const imageData = ctx.getImageData(0, 0, prepared.width, prepared.height);
  const raw = await ocrApi.ocr(imageData);
  const lines = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.src) ? raw.src : []);
  return (lines || []).map((l) => ({
    text: toTrad(String(l.text || "").replace(/\s+/g, "")),
    score: l.mean || 0,
    box: l.box,
  }));
}

/* ---------- Parsers ---------- */

const DATE_RE = /(\d{2})[-/.](\d{2})[-/.](\d{4})|(\d{4})[-/.](\d{2})[-/.](\d{2})/;
// Accept 16:20-16:40, 16.20-16.40, 18:40-1900, 1840-1900
const TIME_RANGE_RE = /(\d{1,2})[:：.．]?(\d{2})\s*[-–—~～到至]\s*(\d{1,2})[:：.．]?(\d{2})/;
const TIME_AXIS_RE = /^(\d{1,2})[:：.．](\d{2})$/;
const DELETED_RE = /已[刪删剛刚]除/;
const PN_RE = /PN[\dOoIl\.…]+/gi;

function normalizeHhmm(h, m) {
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}

function stripPn(s) {
  return String(s || "")
    .replace(PN_RE, "")
    .replace(/P[\.…\.]+/g, "")
    .replace(/[\.…\.]+$/g, "")
    .trim();
}

function onlyCjk(s) {
  return String(s || "").replace(/[^\u4e00-\u9fff]/g, "");
}

function looksLikeName(s) {
  s = onlyCjk(s);
  if (s.length < 2 || s.length > 8) return false;
  if (/^(姓名|電話|預約|時間|日期|病人|示例|資料|名單|診前)/.test(s)) return false;
  if (/已刪除|已删除/.test(s)) return false;
  return true;
}

function normalizePhone(raw) {
  let s = String(raw || "").replace(/[^0-9+]/g, "");
  if (!s) return "";
  if (/^20\d{8,}$/.test(s)) return ""; // date mash
  // Reject PN-like long digit runs (9+ digits typical of PN codes)
  if (/^\d{9,}$/.test(s)) return "";
  if (/^(\+?852)?\d{8}$/.test(s)) {
    const d = s.replace(/^\+?852/, "");
    // HK mobiles often start 4-9; still accept 8-digit for clinic cards
    return d.slice(0, 4) + " " + d.slice(4);
  }
  return "";
}

function extractPhonesCareful(text) {
  // Never treat PN######## as phone
  const cleaned = String(text || "").replace(PN_RE, " ");
  const found = [];
  const re = /(?:\+?852[\s-]?)?(?:\d{4}[\s-]?\d{4}|\d{8})/g;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    // skip if immediately after letters PN remnant
    const start = m.index;
    const before = cleaned.slice(Math.max(0, start - 3), start).toUpperCase();
    if (/PN\d*$/.test(before.replace(/\s/g, ""))) continue;
    const p = normalizePhone(m[0]);
    if (p && found.indexOf(p) === -1) found.push(p);
  }
  return found;
}

function parseCalendar(items, sourceName) {
  const texts = items.map((it) => ({ text: toTrad(it.text).replace(/\s+/g, ""), score: it.score, box: it.box }));
  let dateIso = "";
  let weekday = "";
  for (const it of texts) {
    const m = it.text.match(DATE_RE);
    if (m) {
      if (m[1]) dateIso = m[3] + "-" + m[2] + "-" + m[1];
      else dateIso = m[4] + "-" + m[5] + "-" + m[6];
    }
    const wm = it.text.match(/星期[一二三四五六日天]/);
    if (wm) weekday = wm[0];
  }

  const appointments = [];
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i].text;
    if (DELETED_RE.test(t)) continue;
    const rm = t.match(TIME_RANGE_RE);
    if (!rm) continue;
    // Ignore pure axis if somehow matched poorly: require separator was present
    const start = normalizeHhmm(rm[1], rm[2]);
    const end = normalizeHhmm(rm[3], rm[4]);
    let rest = stripPn(t.slice(rm.index + rm[0].length));
    rest = rest.replace(/[\d:：.．\-–—~～]+/g, "");
    let name = "";
    let truncated = false;
    const restCjk = onlyCjk(rest);
    if (looksLikeName(restCjk)) {
      name = restCjk;
    } else {
      for (let j = i + 1; j < Math.min(i + 3, texts.length); j++) {
        let nt = texts[j].text;
        if (DELETED_RE.test(nt) || TIME_RANGE_RE.test(nt)) break;
        if (TIME_AXIS_RE.test(nt)) continue;
        if (/[…\.]{2,}/.test(nt) || /P\.\.\./i.test(nt)) truncated = true;
        nt = onlyCjk(stripPn(nt));
        if (looksLikeName(nt)) {
          name = nt;
          if (name.length <= 2) truncated = true;
          break;
        }
      }
    }
    if (!name) continue;
    appointments.push({
      name,
      phone: "",
      time: dateIso ? dateIso + " " + start : start,
      phoneMissing: true,
      truncated,
      note: truncated ? "姓名可能被遮住" : "",
      source: sourceName,
    });
  }

  // Dedupe
  const out = [];
  const seen = new Set();
  for (const a of appointments) {
    const key = a.time + "|" + a.name;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return { kind: "calendar", date: dateIso, weekday, patients: out };
}

function parseLabeledOrList(rawText, sourceName) {
  const text = toTrad(String(rawText || ""))
    .replace(/\r/g, "\n")
    .replace(/[ \t\u00a0]+/g, " ")
    .trim();
  const list = [];

  // Single labeled card
  const nameM = text.match(/(?:病人姓名|姓名|名稱)\s*[:：·﹒．.]?\s*([^\n]+)/i);
  const phoneM = text.match(/(?:電話號碼|聯絡電話|電話|Phone|Tel)\s*[:：]?\s*([^\n]+)/i);
  const timeM = text.match(/(?:預約日期時間|預約時間|時間|日期)\s*[:：]?\s*([^\n]+)/i);
  let name = nameM ? onlyCjk(nameM[1].replace(/[|｜].*$/, "").replace(/\(.*?\)/g, "")) : "";
  // Also try prominent CJK name near top for example cards
  if (!name || name.length < 2) {
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const c = onlyCjk(line);
      if (looksLikeName(c) && !/示例|資料|預約|名單|診前/.test(c)) {
        name = c;
        break;
      }
    }
  }
  let phone = phoneM ? normalizePhone(phoneM[1]) : "";
  if (!phone) {
    const ph = extractPhonesCareful(text);
    if (ph.length === 1) phone = ph[0];
  }
  let time = "";
  if (timeM) time = timeM[1].replace(/[|｜].*$/, "").trim();
  const tm = text.match(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\s*\d{1,2}[:：]\d{2}/);
  if (tm) time = tm[0].replace(/[年月日]/g, (ch) => (ch === "年" || ch === "月" ? "-" : "")).replace(/：/g, ":").replace(/-+/g, "-").replace(/-$/,"");
  // normalize 2026-12-1410:00 → 2026-12-14 10:00
  time = time.replace(/(\d{4}-\d{2}-\d{2})(\d{2}:\d{2})/, "$1 $2").replace(/：/g, ":").trim();

  if (name || phone || time) {
    list.push({
      name: name || "",
      phone: phone || "",
      time: time || "",
      phoneMissing: !phone,
      truncated: false,
      note: !phone ? "未見電話" : "",
      source: sourceName,
    });
  }

  // Multi-row list: name / phone / time triplets
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const names = [];
  const phones = [];
  const times = [];
  for (const line of lines) {
    if (/示例資料|EXAMPLE|非真實|虛構/.test(line)) continue;
    if (/^(姓名|電話|預約時間)(\s|$)/.test(line)) continue;
    const cjk = onlyCjk(line);
    const ph = extractPhonesCareful(line)[0] || "";
    const ti = (line.match(/\d{4}[-/]\d{1,2}[-/]\d{1,2}\s*\d{1,2}[:：]\d{2}/) || [])[0];
    if (ti) times.push(ti.replace(/：/g, ":").replace(/(\d{4}-\d{2}-\d{2})(\d)/, "$1 $2"));
    else if (ph) phones.push(ph);
    else if (looksLikeName(cjk) && !/\d{4}/.test(line)) names.push(cjk);
  }
  if (names.length >= 2 && (phones.length >= 1 || times.length >= 1)) {
    const n = Math.max(names.length, phones.length, times.length);
    const multi = [];
    for (let i = 0; i < n; i++) {
      multi.push({
        name: names[i] || "",
        phone: phones[i] || "",
        time: (times[i] || "").replace(/(\d{4}-\d{2}-\d{2})(\d{2}:\d{2})/, "$1 $2"),
        phoneMissing: !(phones[i] || ""),
        truncated: false,
        note: !(phones[i] || "") ? "未見電話" : "",
        source: sourceName,
      });
    }
    return { kind: "list", patients: multi };
  }

  return { kind: "labeled", patients: list };
}

function boxOf(box) {
  if (!box || !box.length) return { x1: 0, y1: 0, x2: 0, y2: 0, cx: 0, cy: 0 };
  const xs = box.map((pt) => pt[0]);
  const ys = box.map((pt) => pt[1]);
  const x1 = Math.min.apply(null, xs), x2 = Math.max.apply(null, xs);
  const y1 = Math.min.apply(null, ys), y2 = Math.max.apply(null, ys);
  return { x1, y1, x2, y2, cx: (x1 + x2) / 2, cy: (y1 + y2) / 2 };
}

function withBoxes(items) {
  return items.map((it) => Object.assign({ text: toTrad(String(it.text || "")).replace(/\s+/g, "") }, boxOf(it.box)));
}

function minutesOf(h, m) {
  h = Number(h); m = Number(m);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h > 23 || m > 59) return null;
  return h * 60 + m;
}

function formatMinutes(mins) {
  mins = Math.round(mins);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}

function parseStartMinutes(text) {
  const s = String(text || "").replace(/\s+/g, "");
  let m = s.match(/^(\d{1,2})[:：.．](\d{2})/);
  if (m) return minutesOf(m[1], m[2]);
  m = s.match(/^(\d{2})(\d{2})(?:\D|$)/);
  if (m) return minutesOf(m[1], m[2]);
  return null;
}

function isAxisTime(text) {
  return /^(\d{1,2})[:：.．](\d{2})$/.test(String(text || "").replace(/\s+/g, ""));
}

function isTimeBarText(text) {
  const s = String(text || "").replace(/\s+/g, "");
  if (isAxisTime(s)) return false;
  if (!/^\d{1,2}[:：.．]?\d{0,2}/.test(s)) return false;
  return /[-–—~～·•]/.test(s.slice(2)) || /\d{1,2}[:：.．]\d{2}.+\d{1,2}/.test(s);
}

function isDeletedText(text) {
  return /已.?除/.test(text || "");
}

function calendarName(text) {
  let t = String(text || "");
  t = t.replace(/PN.*$/i, "").replace(/P[\.…\.].*$/, "");
  t = t.replace(/^[JTjt](?=[\u4e00-\u9fff])/, "丁");
  return onlyCjk(t);
}

function hasPnMark(text) {
  return /PN|P[\.…]|P$/i.test(text || "");
}

function dateFromItems(items) {
  for (const it of items) {
    const m = String(it.text || "").match(DATE_RE);
    if (m) {
      if (m[1]) return m[3] + "-" + m[2] + "-" + m[1];
      return m[4] + "-" + m[5] + "-" + m[6];
    }
  }
  return "";
}

function cleanPersonName(text) {
  let t = String(text || "");
  t = t.replace(/[（(]\s*示例\s*[)）]/g, "");
  t = t.replace(/示例/g, "");
  t = t.replace(/^(?:病人姓名|姓名|名稱)\s*[:：·﹒．.]?/, "");
  return onlyCjk(t);
}

function normalizeClockDate(text) {
  let s = String(text || "").replace(/：/g, ":").replace(/\s+/g, " ").trim();
  let m = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s*(\d{1,2}):(\d{2})/);
  if (m) return m[1] + "-" + String(m[2]).padStart(2, "0") + "-" + String(m[3]).padStart(2, "0") + " " + String(m[4]).padStart(2, "0") + ":" + m[5];
  m = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(\d{2}):(\d{2})/);
  if (m) return m[1] + "-" + String(m[2]).padStart(2, "0") + "-" + String(m[3]).padStart(2, "0") + " " + m[4] + ":" + m[5];
  m = s.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\s*(\d{1,2}):(\d{2})/);
  if (m) return m[3] + "-" + String(m[2]).padStart(2, "0") + "-" + String(m[1]).padStart(2, "0") + " " + String(m[4]).padStart(2, "0") + ":" + m[5];
  m = s.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(\d{2}):(\d{2})/);
  if (m) return m[3] + "-" + String(m[2]).padStart(2, "0") + "-" + String(m[1]).padStart(2, "0") + " " + m[4] + ":" + m[5];
  return "";
}

function phoneFromText(text) {
  const found = extractPhonesCareful(String(text || "").replace(PN_RE, " "));
  return found[0] || "";
}

function sameRow(a, b) {
  const tol = Math.max(18, ((a.y2 - a.y1) + (b.y2 - b.y1)) * 0.45);
  return Math.abs(a.cy - b.cy) <= tol;
}

function parseCalendarLayout(items, sourceName) {
  const boxed = withBoxes(items);
  const dateIso = dateFromItems(boxed);
  const axis = [];
  boxed.forEach((it) => {
    const s = it.text.replace(/\s+/g, "");
    const m = s.match(/^(\d{1,2})[:：.．](\d{2})$/);
    if (m && it.x1 < 280) {
      const mins = minutesOf(m[1], m[2]);
      if (mins != null) axis.push(Object.assign({}, it, { mins }));
    }
  });
  axis.sort((a, b) => a.cy - b.cy);

  const bars = boxed.filter((it) => isTimeBarText(it.text)).map((it) => Object.assign({}, it, { start: parseStartMinutes(it.text) }));

  const names = [];
  boxed.forEach((it) => {
    if (isDeletedText(it.text)) return;
    if (!/[\u4e00-\u9fff]/.test(it.text)) return;
    const nm = calendarName(it.text);
    if (nm.length < 2 || nm.length > 6) return;
    if (/^(王嘉|張秉|盧盈)/.test(nm)) return;
    if (/示例|資料|預約|名單|診前|姓名|電話|時間|星期/.test(nm)) return;
    const pn = hasPnMark(it.text);
    if (!pn) {
      const under = bars.some((b) => b.y2 <= it.y1 + 8 && (it.y1 - b.y2) < Math.max(90, (it.y2 - it.y1) * 2.4) && (Math.min(b.x2, it.x2) - Math.max(b.x1, it.x1) > 8 || Math.abs(b.x1 - it.x1) < 50));
      if (!under) return;
    }
    names.push(Object.assign({}, it, { name: nm }));
  });

  const appts = names.map((nm) => {
    let best = null;
    let bestGap = 1e9;
    bars.forEach((b) => {
      if (b.y2 > nm.y1 + 8) return;
      const gap = nm.y1 - b.y2;
      if (gap > Math.max(80, (nm.y2 - nm.y1) * 2.2)) return;
      const overlap = Math.min(b.x2, nm.x2) - Math.max(b.x1, nm.x1);
      if (overlap < 10 && Math.abs(b.x1 - nm.x1) > 40) return;
      if (gap < bestGap) { bestGap = gap; best = b; }
    });
    return { name: nm.name, nameIt: nm, bar: best, truncated: /…|\.\.\./.test(nm.text) };
  });

  if (axis.length >= 3) {
    const ratios = [];
    for (let i = 1; i < axis.length; i++) {
      const dt = axis[i].mins - axis[i - 1].mins;
      if (dt > 0) ratios.push((axis[i].cy - axis[i - 1].cy) / dt);
    }
    ratios.sort((a, b) => a - b);
    const pxPerMin = ratios.length ? ratios[Math.floor(ratios.length / 2)] : 3;
    const slotPx = pxPerMin * 20;
    appts.forEach((ap) => {
      const ref = ap.bar || ap.nameIt;
      let nearest = axis[0];
      axis.forEach((a) => { if (Math.abs(a.cy - ref.cy) < Math.abs(nearest.cy - ref.cy)) nearest = a; });
      const dist = Math.abs(nearest.cy - ref.cy);
      const ocrStart = ap.bar ? ap.bar.start : null;
      if (dist <= 0.32 * slotPx) {
        ap.mins = nearest.mins;
      } else {
        const pred = nearest.mins + (ref.cy - nearest.cy) / pxPerMin;
        if (ocrStart != null && Math.abs(ocrStart - pred) <= 6 && ocrStart % 10 === 0) ap.mins = ocrStart;
        else ap.mins = Math.round(pred / 10) * 10;
      }
    });
  } else {
    const pts = [];
    appts.forEach((ap) => {
      if (ap.bar && ap.bar.start != null) pts.push({ y: ap.bar.cy, t: ap.bar.start });
    });
    let best = null;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const dy = pts[j].y - pts[i].y;
        if (Math.abs(dy) < 5) continue;
        const slope = (pts[j].t - pts[i].t) / dy;
        if (slope <= 0) continue;
        const intercept = pts[i].t - slope * pts[i].y;
        const inliers = pts.filter((p) => Math.abs(slope * p.y + intercept - p.t) <= 6);
        if (!best || inliers.length > best.inliers.length) best = { inliers, slope, intercept };
      }
    }
    if (best && best.inliers.length >= 2) {
      const ins = best.inliers;
      const my = ins.reduce((s, p) => s + p.y, 0) / ins.length;
      const mt = ins.reduce((s, p) => s + p.t, 0) / ins.length;
      const den = ins.reduce((s, p) => s + (p.y - my) * (p.y - my), 0) || 1;
      const slope = ins.reduce((s, p) => s + (p.y - my) * (p.t - mt), 0) / den;
      const intercept = mt - slope * my;
      appts.forEach((ap) => {
        const ref = ap.bar || ap.nameIt;
        const pred = slope * ref.cy + intercept;
        const ocr = ap.bar ? ap.bar.start : null;
        if (ocr != null && Math.abs(ocr - pred) <= 4 && ocr % 10 === 0) ap.mins = ocr;
        else ap.mins = Math.round(pred / 10) * 10;
      });
    } else {
      appts.forEach((ap) => { ap.mins = ap.bar ? ap.bar.start : null; });
    }
  }

  const patients = appts.map((ap) => {
    const clock = ap.mins == null ? "" : formatMinutes(ap.mins);
    const time = dateIso && clock ? dateIso + " " + clock : clock;
    return {
      name: ap.name,
      phone: "",
      time,
      phoneMissing: true,
      truncated: !!ap.truncated,
      note: ap.truncated ? "姓名可能被遮住" : "未見電話",
      source: sourceName,
      kind: "calendar",
    };
  }).sort((a, b) => String(a.time).localeCompare(String(b.time)) || a.name.localeCompare(b.name, "zh-Hant"));

  const seen = new Set();
  const out = [];
  patients.forEach((p) => {
    const key = p.time + "|" + p.name;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  });
  return { kind: "calendar", date: dateIso, patients: out, calendarLike: bars.length >= 2 || axis.length >= 3 || names.some((n) => hasPnMark(n.text)) };
}

function rightOf(label, items, pred) {
  let best = null;
  let bestDx = 1e9;
  items.forEach((it) => {
    if (it === label) return;
    if (!sameRow(label, it)) return;
    if (it.x1 < label.x2 - 8) return;
    if (pred && !pred(it)) return;
    const dx = it.x1 - label.x2;
    if (dx < bestDx) { bestDx = dx; best = it; }
  });
  return best;
}

function parseLabeledLayout(items, sourceName) {
  const boxed = withBoxes(items);
  const joined = boxed.map((it) => it.text).join("\n");
  const isList = boxed.some((it) => it.text === "姓名") && boxed.some((it) => /電話/.test(it.text)) && boxed.some((it) => /預約時間/.test(it.text));
  if (isList) {
    const headerY = Math.max.apply(null, boxed.filter((it) => it.text === "姓名" || it.text === "電話" || /預約時間/.test(it.text)).map((it) => it.cy));
    const rows = [];
    boxed.forEach((it) => {
      if (it.cy <= headerY + 8) return;
      if (/示例資料|EXAMPLE|虛構|非真實/.test(it.text)) return;
      let row = rows.find((r) => Math.abs(r.cy - it.cy) < 28);
      if (!row) { row = { cy: it.cy, cells: [] }; rows.push(row); }
      row.cells.push(it);
    });
    const patients = [];
    rows.sort((a, b) => a.cy - b.cy).forEach((row) => {
      row.cells.sort((a, b) => a.x1 - b.x1);
      let name = "", phone = "", time = "";
      row.cells.forEach((c) => {
        const ph = phoneFromText(c.text);
        const tm = normalizeClockDate(c.text);
        const nm = cleanPersonName(c.text);
        if (tm) time = tm;
        else if (ph) phone = ph;
        else if (nm.length >= 2 && !/虛構|示例資料/.test(nm)) name = nm;
      });
      if (name || phone || time) {
        patients.push({ name, phone, time, phoneMissing: !phone, truncated: false, note: phone ? "" : "未見電話", source: sourceName });
      }
    });
    if (patients.length) return { kind: "list", patients };
  }

  const nameLabel = boxed.find((it) => /病人姓名|姓名/.test(it.text) && !/電話/.test(it.text));
  let name = "";
  if (nameLabel) {
    const inline = cleanPersonName(nameLabel.text.replace(/^.*?[:：]/, ""));
    if (inline.length >= 2 && !/^\d+$/.test(inline)) name = inline;
    if (!name) {
      const right = rightOf(nameLabel, boxed, (it) => cleanPersonName(it.text).length >= 2 && !phoneFromText(it.text));
      if (right) name = cleanPersonName(right.text);
    }
  }
  if (!name) {
    for (const it of boxed) {
      if (/示例資料|虛構|診前|預約卡|EXAMPLE/.test(it.text)) continue;
      const nm = cleanPersonName(it.text);
      if (nm.length >= 2 && nm.length <= 6 && !/姓名|電話|時間/.test(nm)) { name = nm; break; }
    }
  }

  let phone = "";
  const phoneLabel = boxed.find((it) => /電話/.test(it.text));
  if (phoneLabel) {
    phone = phoneFromText(phoneLabel.text);
    if (!phone) {
      const right = rightOf(phoneLabel, boxed, (it) => !!phoneFromText(it.text));
      if (right) phone = phoneFromText(right.text);
    }
  }
  if (!phone) {
    const phones = [];
    boxed.forEach((it) => {
      const ph = phoneFromText(it.text);
      if (ph && phones.indexOf(ph) < 0) phones.push(ph);
    });
    if (phones.length === 1) phone = phones[0];
  }

  let time = "";
  boxed.forEach((it) => {
    if (time) return;
    const tm = normalizeClockDate(it.text);
    if (tm) time = tm;
  });

  if (!name && !phone && !time) return parseLabeledOrList(joined, sourceName);
  return {
    kind: "labeled",
    patients: [{
      name, phone, time,
      phoneMissing: !phone,
      truncated: false,
      note: phone ? "" : "未見電話",
      source: sourceName,
    }],
  };
}

function isJunkName(name) {
  const n = String(name || "");
  if (!n) return false;
  if (/^星期[一二三四五六日天]$/.test(n)) return true;
  if (/已.?除/.test(n)) return true;
  if (/^(王嘉|張秉|盧盈)/.test(n)) return true;
  if (/虛構|示例資料|非真實/.test(n)) return true;
  return false;
}

function parseItems(items, sourceName) {
  const cal = parseCalendarLayout(items, sourceName);
  const date = cal.date || dateFromItems(withBoxes(items));
  cal.date = date;
  cal.patients = (cal.patients || []).filter((p) => !isJunkName(p.name));
  if (cal.calendarLike && cal.patients.length) return cal;
  const labeled = parseLabeledLayout(items, sourceName);
  labeled.date = date;
  labeled.patients = (labeled.patients || []).filter((p) => !isJunkName(p.name) && (p.name || p.phone || p.time));
  if (labeled.patients.length) return labeled;
  if (cal.calendarLike) return cal;
  return labeled;
}

/* ---------- UI ---------- */

function clearResults() {
  generated = [];
  cardsEl.textContent = "";
  results.hidden = true;
  statusEl.textContent = "";
  statusEl.className = "status";
}

function syncPatientsFromTable() {
  const rows = previewBody.querySelectorAll("tr");
  patients = [];
  Array.prototype.forEach.call(rows, (tr) => {
    const inputs = tr.querySelectorAll("input.cell");
    if (inputs.length < 3) return;
    patients.push({
      name: inputs[0].value.trim(),
      phone: inputs[1].value.trim(),
      time: inputs[2].value.trim(),
      phoneMissing: tr.classList.contains("phone-missing") && !inputs[1].value.trim(),
      source: (tr.getAttribute("data-source") || "").trim(),
      note: tr.getAttribute("data-note") || "",
    });
  });
}

function makeRow(p, index) {
  const tr = document.createElement("tr");
  tr.setAttribute("data-source", p.source || "");
  tr.setAttribute("data-note", p.note || "");
  if (p.phoneMissing && !p.phone) tr.classList.add("phone-missing");

  const tdNum = document.createElement("td");
  tdNum.className = "num";
  tdNum.textContent = String(index + 1);

  function cellInput(val, aria, field) {
    const td = document.createElement("td");
    const input = document.createElement("input");
    input.type = "text";
    input.className = "cell";
    input.value = val || "";
    input.setAttribute("aria-label", aria);
    if (field === "phone" && p.phoneMissing && !val) {
      input.placeholder = "請填電話";
    }
    if (field === "name" && p.truncated) {
      input.title = "姓名可能被遮住或不完整";
    }
    input.addEventListener("input", () => {
      clearResults();
      if (field === "phone" && input.value.trim()) tr.classList.remove("phone-missing");
      syncPatientsFromTable();
      renumber();
    });
    td.appendChild(input);
    if (field === "name" && p.truncated) {
      const flag = document.createElement("span");
      flag.className = "flag";
      flag.textContent = "可能被遮";
      td.appendChild(flag);
    }
    return td;
  }

  const tdSource = document.createElement("td");
  tdSource.className = "source";
  tdSource.textContent = p.source || "—";
  tdSource.title = (p.note ? p.note + " · " : "") + (p.source || "");

  const tdAct = document.createElement("td");
  const rm = document.createElement("button");
  rm.type = "button";
  rm.className = "row-remove";
  rm.textContent = "刪除";
  rm.addEventListener("click", () => {
    tr.remove();
    clearResults();
    syncPatientsFromTable();
    renumber();
    previewTitle.textContent = "已辨識／編輯 " + patients.length + " 位病人（可改正）";
    if (!patients.length) {
      preview.hidden = true;
      setMsg(uploadMsg, "表格已清空。請再上載圖片，或者撳「加一行」手動輸入。", "warn");
    }
  });
  tdAct.appendChild(rm);

  tr.appendChild(tdNum);
  tr.appendChild(cellInput(p.name, "病人姓名", "name"));
  tr.appendChild(cellInput(p.phone, "電話", "phone"));
  tr.appendChild(cellInput(p.time, "預約時間", "time"));
  tr.appendChild(tdSource);
  tr.appendChild(tdAct);
  return tr;
}

function renumber() {
  Array.prototype.forEach.call(previewBody.querySelectorAll("tr"), (tr, i) => {
    const num = tr.querySelector("td.num");
    if (num) num.textContent = String(i + 1);
  });
  syncPatientsFromTable();
}

function renderTable(list) {
  previewBody.textContent = "";
  list.forEach((p, i) => previewBody.appendChild(makeRow(p, i)));
  patients = list.slice();
  const missingPhones = list.filter((p) => !p.phone).length;
  previewTitle.textContent = "已辨識／編輯 " + list.length + " 位病人（可改正）";
  let more = "請對照圖片改正後先產生訊息。日曆截圖通常冇電話，黃色格請手填。";
  if (missingPhones) more += " 目前有 " + missingPhones + " 行未有電話。";
  previewMore.textContent = more;
  preview.hidden = false;
}

function showThumbs(files) {
  revokeUrls();
  thumbList.textContent = "";
  if (!files.length) {
    thumbList.hidden = true;
    return;
  }
  files.forEach((file) => {
    const wrap = document.createElement("div");
    wrap.className = "thumb-wrap";
    const img = document.createElement("img");
    img.className = "thumb";
    img.alt = file.name;
    const url = URL.createObjectURL(file);
    objectUrls.push(url);
    img.src = url;
    img.onerror = () => { img.alt = file.name + "（預覽失敗）"; };
    const cap = document.createElement("span");
    cap.className = "thumb-name";
    cap.textContent = file.name;
    wrap.appendChild(img);
    wrap.appendChild(cap);
    thumbList.appendChild(wrap);
  });
  thumbList.hidden = false;
}

async function handleFiles(fileList) {
  const incoming = Array.prototype.slice.call(fileList || []);
  if (!incoming.length) return;

  clearResults();
  preview.hidden = true;
  patients = [];

  const rejected = [];
  const accepted = [];
  for (const f of incoming) {
    if (isProbablyImageFile(f)) accepted.push(f);
    else rejected.push(f.name || "未知檔案");
  }

  if (rejected.length) {
    setMsg(uploadMsg, "以下檔案類型唔支援，已略過：" + rejected.join("、"), "error");
  }
  if (!accepted.length) {
    dropTitle.textContent = "撳呢度揀一張或多張圖片，或者拖入嚟";
    showThumbs([]);
    if (!rejected.length) setMsg(uploadMsg, "冇揀到圖片。", "error");
    return;
  }

  dropTitle.textContent = "已揀 " + accepted.length + " 張圖片";
  showThumbs(accepted);
  generateBtn.disabled = true;
  setMsg(uploadMsg, "準備本機辨識…", "warn");

  const allPatients = [];
  const ocrNotes = [];
  const foundDates = [];

  try {
    await ensureOcr();
    for (let i = 0; i < accepted.length; i++) {
      const file = accepted[i];
      setMsg(uploadMsg, "正在本機辨識（第 " + (i + 1) + "／" + accepted.length + " 張）：" + file.name + "…", "warn");
      let canvas;
      try {
        canvas = await decodeImageFile(file);
      } catch (err) {
        ocrNotes.push(file.name + " 解唔開（若係 HEIC，請先用相簿匯出 JPEG／PNG）");
        continue;
      }
      const items = await runOcrOnCanvas(canvas);
      const parsed = parseItems(items, file.name);
      if (parsed.date) foundDates.push(parsed.date);
      if (!items.length) ocrNotes.push(file.name + " 讀唔到文字");
      else if (!parsed.patients.length) ocrNotes.push(file.name + " 冇病人資料");
      parsed.patients.forEach((p) => allPatients.push(p));
    }

    const uniqueDates = Array.from(new Set(foundDates.filter(Boolean)));
    if (uniqueDates.length === 1) {
      allPatients.forEach((p) => {
        if (/^\d{1,2}:\d{2}$/.test(p.time || "")) p.time = uniqueDates[0] + " " + p.time;
      });
    }
    if (!allPatients.length) {
      allPatients.push({ name: "", phone: "", time: "", phoneMissing: true, source: "", note: "" });
    }
    renderTable(allPatients);
    let msg = "辨識完成：共 " + allPatients.length + " 行。請核對表格（尤其電話）後先產生訊息。";
    if (ocrNotes.length) msg += " 注意：" + ocrNotes.join("；") + "。";
    setMsg(uploadMsg, msg, ocrNotes.length ? "warn" : "ok");
  } catch (err) {
    console.error(err);
    setMsg(uploadMsg, "本機辨識失敗：" + (err && err.message ? err.message : String(err)) + "。你可以撳「加一行」手動輸入。", "error");
    renderTable([{ name: "", phone: "", time: "", phoneMissing: true, source: "" }]);
  } finally {
    generateBtn.disabled = false;
  }
}

/* ---------- Template / generate ---------- */

function fillTemplate(tpl, p) {
  return String(tpl || "")
    .replace(/\{姓名\}/g, p.name || "")
    .replace(/\{時間\}/g, p.time || "")
    .replace(/\{电话\}/g, p.phone || "")
    .replace(/\{電話\}/g, p.phone || "");
}

function renderCards(list) {
  cardsEl.textContent = "";
  list.forEach((g, i) => {
    const card = document.createElement("article");
    card.className = "card";
    const head = document.createElement("div");
    head.className = "card-head";
    const title = document.createElement("h3");
    title.textContent = (g.name || "（未填姓名）") + (g.phone ? " · " + g.phone : " · 未填電話");
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "copy";
    copy.textContent = "複製";
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(g.message);
        copy.textContent = "已複製";
        setTimeout(() => { copy.textContent = "複製"; }, 1200);
      } catch (e) {
        copy.textContent = "複製失敗";
      }
    });
    head.appendChild(title);
    head.appendChild(copy);
    const pre = document.createElement("pre");
    pre.className = "msg-body";
    pre.textContent = g.message;
    card.appendChild(head);
    card.appendChild(pre);
    cardsEl.appendChild(card);
  });
  results.hidden = false;
}

generateBtn.addEventListener("click", () => {
  syncPatientsFromTable();
  const tpl = templateEl.value || DEFAULT_TEMPLATE;
  const usable = patients.filter((p) => p.name || p.time);
  if (!usable.length) {
    statusEl.textContent = "表格未有可用資料。請先上載圖片或手動輸入。";
    statusEl.className = "status err";
    return;
  }
  const missing = usable.filter((p) => !p.phone).length;
  generated = usable.map((p) => ({
    name: p.name,
    phone: p.phone,
    time: p.time,
    message: fillTemplate(tpl, p),
  }));
  renderCards(generated);
  statusEl.textContent = "已產生 " + generated.length + " 則訊息。" + (missing ? " 其中 " + missing + " 則未有電話（日曆截圖常見）。" : "");
  statusEl.className = "status ok";
});

copyAllBtn.addEventListener("click", async () => {
  const all = generated.map((g) => g.message).join("\n\n");
  try {
    await navigator.clipboard.writeText(all);
    copyAllBtn.textContent = "已複製全部";
    setTimeout(() => { copyAllBtn.textContent = "複製全部"; }, 1200);
  } catch (e) {
    copyAllBtn.textContent = "複製失敗";
  }
});

addRowBtn.addEventListener("click", () => {
  syncPatientsFromTable();
  patients.push({ name: "", phone: "", time: "", phoneMissing: true, source: "手動" });
  renderTable(patients);
  clearResults();
});

document.querySelectorAll("[data-insert]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const ins = btn.getAttribute("data-insert");
    const el = templateEl;
    const start = el.selectionStart || el.value.length;
    const end = el.selectionEnd || el.value.length;
    el.value = el.value.slice(0, start) + ins + el.value.slice(end);
    el.focus();
    el.selectionStart = el.selectionEnd = start + ins.length;
  });
});

document.getElementById("reset-template").addEventListener("click", () => {
  templateEl.value = DEFAULT_TEMPLATE;
});

fileInput.addEventListener("change", () => handleFiles(fileInput.files));

["dragenter", "dragover"].forEach((ev) => {
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.add("drag");
  });
});
["dragleave", "drop"].forEach((ev) => {
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.remove("drag");
  });
});
drop.addEventListener("drop", (e) => {
  const dt = e.dataTransfer;
  if (dt && dt.files && dt.files.length) handleFiles(dt.files);
});

engineNote.textContent = "引擎：PP-OCR 繁體（首次上載圖片先載入模型）";

/* Fixture mode for private UI screenshots (no real patient names) */
(async function loadFixtureIfAny() {
  const m = /(?:\?|&)fixture=(calendar|example)/.exec(location.search || "");
  if (!m) return;
  try {
    const url = m[1] === "calendar" ? "fixtures/fictional-calendar.json" : "fixtures/fictional-example.json";
    const data = await (await fetch(url)).json();
    renderTable(data.patients || []);
    setMsg(uploadMsg, "已載入虛構示例（fixture=" + m[1] + "），只供預覽介面。", "ok");
    dropTitle.textContent = "虛構示例已載入";
    generateBtn.disabled = false;
  } catch (e) {
    setMsg(uploadMsg, "載入 fixture 失敗：" + e.message, "error");
  }
})();
