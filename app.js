/* 預約提醒（圖片版）· 圖片同 OCR 只喺瀏覽器進行，唔會上傳病人資料。 */
(function () {
  "use strict";

  var DEFAULT_TEMPLATE = "{姓名}你好，提提你預約咗 {時間} 嚟安豐中醫覆診。如需更改，請回覆此訊息。";
  var ALLOWED_TYPES = { "image/jpeg": true, "image/png": true };
  var ALLOWED_EXT = /\.(jpe?g|png)$/i;

  var fileInput = document.getElementById("image-files");
  var drop = document.getElementById("drop");
  var dropTitle = document.getElementById("drop-title");
  var uploadMsg = document.getElementById("upload-msg");
  var thumbList = document.getElementById("thumb-list");
  var preview = document.getElementById("preview");
  var previewTitle = document.getElementById("preview-title");
  var previewBody = document.querySelector("#preview-table tbody");
  var previewMore = document.getElementById("preview-more");
  var addRowBtn = document.getElementById("add-row");
  var templateEl = document.getElementById("template");
  var generateBtn = document.getElementById("generate");
  var statusEl = document.getElementById("status");
  var results = document.getElementById("results");
  var cardsEl = document.getElementById("cards");
  var copyAllBtn = document.getElementById("copy-all");

  /** @type {{name:string, phone:string, time:string, source:string}[]} */
  var patients = [];
  var generated = [];
  var ocrWorker = null;
  var ocrReady = null;
  var objectUrls = [];

  templateEl.value = DEFAULT_TEMPLATE;

  /* ---------- OCR (local Tesseract.js) ---------- */

  function ensureWorker() {
    if (ocrReady) return ocrReady;
    if (typeof Tesseract === "undefined") {
      return Promise.reject(new Error("找不到本地 OCR 程式庫。"));
    }
    var ready = window.ocrServiceWorkerReady || Promise.resolve();
    ocrReady = ready.then(function () {
      return Tesseract.createWorker("chi_tra+eng", 1, {
        workerPath: "tesseract/worker.min.js",
        langPath: "tesseract/lang",
        corePath: "tesseract/tesseract-core-simd-lstm.wasm.js",
        logger: function () { /* quiet */ }
      });
    }).then(function (worker) {
      ocrWorker = worker;
      return worker;
    });
    return ocrReady;
  }

  function revokeUrls() {
    objectUrls.forEach(function (u) {
      try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ }
    });
    objectUrls = [];
  }

  /* ---------- Text parsing from OCR ---------- */

  function collapseCjkSpaces(t) {
    var s = String(t || "");
    // OCR often inserts spaces between Chinese characters — remove them.
    var prev;
    do {
      prev = s;
      s = s.replace(/([\u4e00-\u9fff])[ \t]+(?=[\u4e00-\u9fff（(])/g, "$1");
      s = s.replace(/([）)])[ \t]+(?=[\u4e00-\u9fff])/g, "$1");
      s = s.replace(/([\u4e00-\u9fff])[ \t]+(?=[0-9A-Za-z])/g, "$1");
      s = s.replace(/([0-9A-Za-z])[ \t]+(?=[\u4e00-\u9fff])/g, "$1");
    } while (s !== prev);
    return s;
  }

  function cleanText(t) {
    return collapseCjkSpaces(String(t || ""))
      .replace(/\r/g, "\n")
      .replace(/[ \t\u00a0]+/g, " ")
      .replace(/[﹕：:﹒．]/g, "：")
      .replace(/[﹙（]/g, "（")
      .replace(/[﹚）]/g, "）")
      .replace(/[‧·]/g, "·")
      .trim();
  }

  function normalizePhone(raw) {
    var s = String(raw || "").replace(/[^0-9+]/g, "");
    if (!s) return "";
    // Reject mashed date-like digit runs (e.g. OCR of 2026年12月14日)
    if (/^20\d{8,}$/.test(s)) return "";
    // Keep common HK 8-digit with optional leading +852
    if (/^(\+?852)?\d{8}$/.test(s)) {
      var d = s.replace(/^\+?852/, "");
      return d.slice(0, 4) + " " + d.slice(4);
    }
    if (s.length >= 8 && s.length <= 11) return s;
    return "";
  }

  function tidyName(s) {
    s = String(s || "")
      .replace(/^[\s\|｜\-_—–·‧.．﹒﹍﹏￣¯]+/, "")
      .replace(/[\s\|｜\-_—–·‧.．﹒]+$/, "")
      .replace(/[\(（]\s*/g, "（")
      .replace(/\s*[\)）]/g, "）")
      .trim();
    // Collapse spaces for Chinese names; keep spaces for Latin names
    if (/[\u4e00-\u9fff]/.test(s)) s = s.replace(/\s+/g, "");
    else s = s.replace(/\s+/g, " ");
    return s;
  }

  function tidyTime(s) {
    return String(s || "")
      .replace(/[：]/g, ":")
      .replace(/[年月]/g, function (ch) { return ch === "年" || ch === "月" ? ch : ch; })
      .replace(/\s+/g, " ")
      .trim();
  }

  function looksLikeName(s) {
    s = tidyName(s);
    if (!s || s.length > 40) return false;
    if (/\d{4}/.test(s)) return false;
    if (/^(姓名|電話|預約|時間|日期|病人|示例資料|EXAMPLE)/i.test(s)) return false;
    if (/^[\u4e00-\u9fff]{2,8}(（[^）]*）)?$/.test(s)) return true;
    if (/^[A-Za-z][A-Za-z .'-]{1,30}$/.test(s)) return true;
    if (/[\u4e00-\u9fff]{2,}/.test(s) && s.length <= 24) return true;
    return false;
  }

  function extractLabeled(text) {
    var name = "", phone = "", time = "";
    var nameM = text.match(/(?:病人姓名|姓名|名稱|Name)\s*[:：﹒．.]?\s*([^\n]+)/i);
    if (nameM) name = tidyName(nameM[1].replace(/[|｜].*$/, ""));

    var phoneM = text.match(/(?:電話號碼|聯絡電話|手機號碼|電話|Phone|Tel|Mobile)\s*[:：]?\s*([^\n]+)/i);
    if (phoneM) phone = normalizePhone(phoneM[1]);

    var timeM = text.match(/(?:預約日期時間|預約時間|預約日期|日期時間|時間|日期|Appointment|Date\s*\/?\s*Time|Date|Time)\s*[:：]?\s*([^\n]+)/i);
    if (timeM) time = tidyTime(timeM[1].replace(/[|｜].*$/, ""));

    return { name: name, phone: phone, time: time };
  }

  function extractPhones(text) {
    var found = [];
    var re = /(?:\+?852[\s-]?)?(?:\d{4}[\s-]?\d{4}|\d{8})/g;
    var m;
    while ((m = re.exec(text)) !== null) {
      var p = normalizePhone(m[0]);
      if (p && found.indexOf(p) === -1) found.push(p);
    }
    return found;
  }

  function extractTimes(text) {
    var found = [];
    var patterns = [
      /\d{4}[年\/-]\d{1,2}[月\/-]\d{1,2}日?(?:\s*[上下]午)?\s*\d{1,2}[:：]\d{2}/g,
      /\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}\s+\d{1,2}[:：]\d{2}/g,
      /\d{4}-\d{2}-\d{2}\s+\d{1,2}[:：]\d{2}/g
    ];
    patterns.forEach(function (re) {
      var m;
      re.lastIndex = 0;
      while ((m = re.exec(text)) !== null) {
        var t = m[0].replace(/：/g, ":").trim();
        if (found.indexOf(t) === -1) found.push(t);
      }
    });
    return found;
  }

  function parsePatientsFromOcr(rawText, sourceName) {
    var text = cleanText(rawText);
    var list = [];

    var labeled = extractLabeled(text);
    if (labeled.name) labeled.name = tidyName(labeled.name);
    if (labeled.time) labeled.time = tidyTime(labeled.time);

    var labeledOk = !!(labeled.name || labeled.phone || labeled.time);
    if (labeledOk && (looksLikeName(labeled.name) || labeled.phone || labeled.time)) {
      list.push({
        name: labeled.name || "",
        phone: labeled.phone || "",
        time: labeled.time || "",
        source: sourceName
      });
    }

    var lines = text.split("\n").map(function (l) { return l.trim(); }).filter(Boolean);
    var phones = extractPhones(text);
    var times = extractTimes(text);
    var names = [];
    var lineRows = [];

    lines.forEach(function (line) {
      if (/示例資料|EXAMPLE|預約名單|診前預約卡|非真實|EXAMPLE DATA/i.test(line)) return;
      if (/^(姓名|電話|預約時間)(\s|$)/.test(line) && !/（/.test(line)) return;

      var pInLine = extractPhones(line)[0] || "";
      var tInLine = extractTimes(line)[0] || "";
      var maybeName = line
        .replace(/(?:病人姓名|姓名|電話號碼|聯絡電話|電話|預約時間|時間|日期)\s*[:：]?\s*/gi, " ")
        .replace(/(?:\+?852[\s-]?)?(?:\d{4}[\s-]?\d{4}|\d{8})/g, " ")
        .replace(/\d{4}[年\/\-]\d{1,2}[月\/\-]\d{1,2}日?(?:\s*[上下]午)?\s*\d{1,2}[:：]\d{2}/g, " ")
        .replace(/\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}\s+\d{1,2}[:：]\d{2}/g, " ")
        .replace(/\d{4}-\d{2}-\d{2}\s+\d{1,2}[:：]\d{2}/g, " ")
        .replace(/[|｜]/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      if (looksLikeName(maybeName) && (pInLine || tInLine)) {
        lineRows.push({ name: tidyName(maybeName), phone: pInLine, time: tidyTime(tInLine), source: sourceName });
      } else if (looksLikeName(maybeName)) {
        if (names.indexOf(maybeName) === -1) names.push(maybeName);
      }
    });

    if (lineRows.length >= 2) {
      list = lineRows;
    } else if (list.length <= 1 && names.length >= 2) {
      var rebuilt = [];
      var n2 = Math.max(names.length, phones.length, times.length);
      for (var j = 0; j < n2; j++) {
        rebuilt.push({
          name: names[j] || "",
          phone: phones[j] || "",
          time: times[j] || "",
          source: sourceName
        });
      }
      list = rebuilt;
    } else if (!list.length && lineRows.length === 1) {
      list = lineRows;
    } else if (!list.length) {
      var n = Math.max(names.length, phones.length, times.length);
      for (var i = 0; i < n; i++) {
        list.push({
          name: names[i] || "",
          phone: phones[i] || "",
          time: times[i] || "",
          source: sourceName
        });
      }
    }

    list = dedupePatients(list);
    list = list.filter(function (p) {
      return (p.name && p.name.trim()) || (p.phone && p.phone.trim()) || (p.time && p.time.trim());
    });

    if (!list.length) {
      list.push({ name: "", phone: "", time: "", source: sourceName });
    }

    return { patients: list, raw: text };
  }

  function dedupePatients(list) {
    var out = [];
    list.forEach(function (p) {
      var phone = (p.phone || "").replace(/\s+/g, "");
      var timeDigits = (p.time || "").replace(/\D/g, "");
      var merged = false;
      for (var i = 0; i < out.length; i++) {
        var q = out[i];
        var qPhone = (q.phone || "").replace(/\s+/g, "");
        var qTimeDigits = (q.time || "").replace(/\D/g, "");
        var samePhone = phone && qPhone && phone === qPhone;
        var timeOverlap = timeDigits && qTimeDigits &&
          (timeDigits.indexOf(qTimeDigits) !== -1 || qTimeDigits.indexOf(timeDigits) !== -1);
        var sameName = p.name && q.name && p.name === q.name;
        if ((sameName && (samePhone || timeOverlap)) || (samePhone && timeOverlap)) {
          if ((p.name || "").length > (q.name || "").length) q.name = p.name;
          if ((p.phone || "").length > (q.phone || "").length) q.phone = p.phone;
          if ((p.time || "").length > (q.time || "").length) q.time = p.time;
          merged = true;
          break;
        }
      }
      if (merged) return;
      if (!p.name && !p.phone && p.time) {
        var frag = p.time.replace(/\D/g, "");
        var covered = out.some(function (q) {
          var qd = (q.time || "").replace(/\D/g, "");
          return qd && frag && qd.indexOf(frag) !== -1;
        });
        if (covered) return;
      }
      out.push({ name: p.name || "", phone: p.phone || "", time: p.time || "", source: p.source || "" });
    });
    return out;
  }

  /* ---------- UI helpers ---------- */

  function setMsg(el, text, kind) {
    el.textContent = text || "";
    el.className = "msg" + (kind ? " " + kind : "");
  }

  function clearResults() {
    generated = [];
    cardsEl.textContent = "";
    results.hidden = true;
    statusEl.textContent = "";
    statusEl.className = "status";
  }

  function syncPatientsFromTable() {
    var rows = previewBody.querySelectorAll("tr");
    patients = [];
    Array.prototype.forEach.call(rows, function (tr) {
      var inputs = tr.querySelectorAll("input.cell");
      if (inputs.length < 3) return;
      patients.push({
        name: inputs[0].value.trim(),
        phone: inputs[1].value.trim(),
        time: inputs[2].value.trim(),
        source: (tr.getAttribute("data-source") || "").trim()
      });
    });
  }

  function makeRow(p, index) {
    var tr = document.createElement("tr");
    tr.setAttribute("data-source", p.source || "");

    var tdNum = document.createElement("td");
    tdNum.className = "num";
    tdNum.textContent = String(index + 1);

    function cellInput(val, aria) {
      var td = document.createElement("td");
      var input = document.createElement("input");
      input.type = "text";
      input.className = "cell";
      input.value = val || "";
      input.setAttribute("aria-label", aria);
      input.addEventListener("input", function () {
        clearResults();
        syncPatientsFromTable();
        renumber();
      });
      td.appendChild(input);
      return td;
    }

    var tdSource = document.createElement("td");
    tdSource.className = "source";
    tdSource.textContent = p.source || "—";
    tdSource.title = p.source || "";

    var tdAct = document.createElement("td");
    var rm = document.createElement("button");
    rm.type = "button";
    rm.className = "row-remove";
    rm.textContent = "刪除";
    rm.setAttribute("aria-label", "刪除此行");
    rm.addEventListener("click", function () {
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
    tr.appendChild(cellInput(p.name, "病人姓名"));
    tr.appendChild(cellInput(p.phone, "電話"));
    tr.appendChild(cellInput(p.time, "預約時間"));
    tr.appendChild(tdSource);
    tr.appendChild(tdAct);
    return tr;
  }

  function renumber() {
    Array.prototype.forEach.call(previewBody.querySelectorAll("tr"), function (tr, i) {
      var num = tr.querySelector("td.num");
      if (num) num.textContent = String(i + 1);
    });
    syncPatientsFromTable();
  }

  function renderTable(list) {
    previewBody.textContent = "";
    list.forEach(function (p, i) {
      previewBody.appendChild(makeRow(p, i));
    });
    patients = list.slice();
    previewTitle.textContent = "已辨識／編輯 " + list.length + " 位病人（可改正）";
    previewMore.textContent = "OCR 可能有錯字，請對照圖片改正後先產生訊息。";
    preview.hidden = false;
  }

  function isAllowedImage(file) {
    if (ALLOWED_TYPES[file.type]) return true;
    if (!file.type && ALLOWED_EXT.test(file.name)) return true;
    return false;
  }

  function showThumbs(files) {
    revokeUrls();
    thumbList.textContent = "";
    if (!files.length) {
      thumbList.hidden = true;
      return;
    }
    files.forEach(function (file) {
      var wrap = document.createElement("div");
      wrap.className = "thumb-wrap";
      var img = document.createElement("img");
      img.className = "thumb";
      img.alt = file.name;
      var url = URL.createObjectURL(file);
      objectUrls.push(url);
      img.src = url;
      var cap = document.createElement("span");
      cap.className = "thumb-name";
      cap.textContent = file.name;
      wrap.appendChild(img);
      wrap.appendChild(cap);
      thumbList.appendChild(wrap);
    });
    thumbList.hidden = false;
  }

  async function handleFiles(fileList) {
    var incoming = Array.prototype.slice.call(fileList || []);
    if (!incoming.length) return;

    clearResults();
    preview.hidden = true;
    patients = [];

    var rejected = [];
    var accepted = [];
    incoming.forEach(function (f) {
      if (isAllowedImage(f)) accepted.push(f);
      else rejected.push(f.name || "未知檔案");
    });

    if (rejected.length) {
      setMsg(uploadMsg, "以下檔案唔係 JPEG／PNG，已略過：" + rejected.join("、") + "。請只上載 .jpg／.jpeg／.png。", "error");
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
    setMsg(uploadMsg, "正在本機辨識文字（第 1／" + accepted.length + " 張）…", "warn");

    var allPatients = [];
    var ocrNotes = [];

    try {
      await ensureWorker();
      for (var i = 0; i < accepted.length; i++) {
        setMsg(uploadMsg, "正在本機辨識文字（第 " + (i + 1) + "／" + accepted.length + " 張）：" + accepted[i].name + "…", "warn");
        var result = await ocrWorker.recognize(accepted[i]);
        var text = (result && result.data && result.data.text) || "";
        var parsed = parsePatientsFromOcr(text, accepted[i].name);
        if (!text.trim()) {
          ocrNotes.push(accepted[i].name + " 讀唔到文字");
        } else if (parsed.patients.length === 1 && !parsed.patients[0].name && !parsed.patients[0].phone) {
          ocrNotes.push(accepted[i].name + " 辨識唔完整");
        }
        parsed.patients.forEach(function (p) { allPatients.push(p); });
      }

      renderTable(allPatients);
      var msg = "辨識完成：共 " + allPatients.length + " 行。請核對表格後先產生訊息。";
      if (ocrNotes.length) msg += " 注意：" + ocrNotes.join("；") + "。";
      setMsg(uploadMsg, msg, ocrNotes.length ? "warn" : "ok");
    } catch (err) {
      console.error(err);
      setMsg(uploadMsg, "本機辨識失敗：" + (err && err.message ? err.message : String(err)) + "。你可以撳「加一行」手動輸入。", "error");
      renderTable([{ name: "", phone: "", time: "", source: "" }]);
    } finally {
      generateBtn.disabled = false;
    }
  }

  /* ---------- Template ---------- */

  var NAME_TOKEN = /\{\s*(姓名|病人姓名|name|patient)\s*\}/gi;
  var TIME_TOKEN = /\{\s*(時間|預約時間|time|appointment)\s*\}/gi;

  function fillTemplate(tpl, p) {
    return tpl.replace(NAME_TOKEN, function () { return p.name; }).replace(TIME_TOKEN, function () { return p.time; });
  }

  function insertAtCursor(text) {
    var s = templateEl.selectionStart, e = templateEl.selectionEnd;
    if (typeof s !== "number") { templateEl.value += text; return; }
    templateEl.value = templateEl.value.slice(0, s) + text + templateEl.value.slice(e);
    templateEl.focus();
    templateEl.selectionStart = templateEl.selectionEnd = s + text.length;
  }

  Array.prototype.forEach.call(document.querySelectorAll(".chip[data-insert]"), function (btn) {
    btn.addEventListener("click", function () { insertAtCursor(btn.getAttribute("data-insert")); clearResults(); });
  });
  document.getElementById("reset-template").addEventListener("click", function () {
    templateEl.value = DEFAULT_TEMPLATE;
    clearResults();
  });
  templateEl.addEventListener("input", clearResults);

  addRowBtn.addEventListener("click", function () {
    preview.hidden = false;
    previewBody.appendChild(makeRow({ name: "", phone: "", time: "", source: "手動" }, previewBody.children.length));
    syncPatientsFromTable();
    previewTitle.textContent = "已辨識／編輯 " + patients.length + " 位病人（可改正）";
    clearResults();
  });

  /* ---------- Clipboard ---------- */

  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallbackCopy(text); });
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function flashCopied(btn, ok, label) {
    btn.textContent = ok ? "已複製 ✓" : "複製失敗";
    btn.classList.toggle("done", ok);
    clearTimeout(btn._t);
    btn._t = setTimeout(function () { btn.textContent = label; btn.classList.remove("done"); }, 1800);
  }

  /* ---------- Generate ---------- */

  function generate() {
    clearResults();
    syncPatientsFromTable();
    var usable = patients.filter(function (p) { return p.name || p.time; });
    if (!usable.length) {
      statusEl.textContent = "請先喺第一步上載 JPEG／PNG，或者喺表格填寫病人資料。";
      statusEl.className = "status error";
      drop.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    var tpl = templateEl.value;
    if (!tpl.trim()) {
      statusEl.textContent = "提醒訊息範本係空嘅，請喺第二步寫返範本。";
      statusEl.className = "status error";
      return;
    }
    var warnings = [];
    NAME_TOKEN.lastIndex = 0; TIME_TOKEN.lastIndex = 0;
    if (!NAME_TOKEN.test(tpl)) warnings.push("範本冇 {姓名}");
    if (!TIME_TOKEN.test(tpl)) warnings.push("範本冇 {時間}");

    generated = usable.map(function (p) {
      return { patient: p, text: fillTemplate(tpl, p) };
    });

    generated.forEach(function (g, i) {
      var p = g.patient;
      var card = document.createElement("article");
      card.className = "msg-card";

      var meta = document.createElement("p");
      meta.className = "meta";
      var who = document.createElement("span");
      who.className = "who";
      var idx = document.createElement("span");
      idx.className = "idx";
      idx.textContent = (i + 1) + ".";
      who.appendChild(idx);
      who.appendChild(document.createTextNode(p.name || "（冇姓名）"));
      var phone = document.createElement("span");
      phone.className = "detail phone";
      phone.textContent = "電話：" + (p.phone || "（冇）");
      var time = document.createElement("span");
      time.className = "detail time";
      time.textContent = "預約時間：" + (p.time || "（冇）");
      meta.appendChild(who); meta.appendChild(phone); meta.appendChild(time);

      var text = document.createElement("p");
      text.className = "text";
      text.textContent = g.text;

      var actions = document.createElement("div");
      actions.className = "card-actions";
      if (!p.phone) {
        var w = document.createElement("span");
        w.className = "warn-inline";
        w.textContent = "呢位病人冇電話號碼";
        actions.appendChild(w);
      }
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "copy copy-one";
      btn.textContent = "複製";
      btn.setAttribute("aria-label", "複製 " + (p.name || "第 " + (i + 1) + " 位") + " 嘅提醒訊息");
      btn.addEventListener("click", function () {
        copyText(g.text).then(function (ok) { flashCopied(btn, ok, "複製"); });
      });
      actions.appendChild(btn);

      card.appendChild(meta); card.appendChild(text); card.appendChild(actions);
      cardsEl.appendChild(card);
    });

    results.hidden = false;
    statusEl.className = "status" + (warnings.length ? " error" : "");
    statusEl.textContent = "已產生 " + generated.length + " 條提醒訊息。" + (warnings.length ? "注意：" + warnings.join("，") + "，請檢查範本。" : "");
    results.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  copyAllBtn.addEventListener("click", function () {
    if (!generated.length) return;
    var all = generated.map(function (g) { return g.text; }).join("\n\n");
    copyText(all).then(function (ok) { flashCopied(copyAllBtn, ok, "複製全部"); });
  });

  generateBtn.addEventListener("click", generate);

  /* ---------- Upload wiring ---------- */

  fileInput.addEventListener("change", function () {
    handleFiles(fileInput.files);
  });
  ["dragenter", "dragover"].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add("over"); });
  });
  ["dragleave", "drop"].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove("over"); });
  });
  drop.addEventListener("drop", function (e) {
    var files = e.dataTransfer && e.dataTransfer.files;
    if (files && files.length) handleFiles(files);
  });
  ["dragover", "drop"].forEach(function (ev) {
    window.addEventListener(ev, function (e) { if (!drop.contains(e.target)) e.preventDefault(); });
  });
})();
