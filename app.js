/* 預約提醒 · 全部處理只喺瀏覽器進行，冇任何網絡請求。 */
(function () {
  "use strict";

  var DEFAULT_TEMPLATE = "{姓名}你好，提提你預約咗 {時間} 嚟安豐中醫覆診。如需更改，請回覆此訊息。";
  var PREVIEW_LIMIT = 8;

  var NAME_HEADERS = ["姓名", "病人姓名", "病人名稱", "名稱", "name", "patient", "patientname", "patient name", "full name", "fullname"];
  var PHONE_HEADERS = ["電話", "電話號碼", "聯絡電話", "手機", "手機號碼", "phone", "phonenumber", "phone number", "mobile", "mobile number", "tel", "telephone", "contact"];
  var TIME_HEADERS = ["預約時間", "時間", "預約日期", "預約日期時間", "time", "appointment", "appointmenttime", "appointment time", "datetime", "date time", "date"];

  var fileInput = document.getElementById("csv-file");
  var drop = document.getElementById("drop");
  var dropTitle = document.getElementById("drop-title");
  var uploadMsg = document.getElementById("upload-msg");
  var preview = document.getElementById("preview");
  var previewTitle = document.getElementById("preview-title");
  var previewBody = document.querySelector("#preview-table tbody");
  var previewMore = document.getElementById("preview-more");
  var templateEl = document.getElementById("template");
  var generateBtn = document.getElementById("generate");
  var statusEl = document.getElementById("status");
  var results = document.getElementById("results");
  var cardsEl = document.getElementById("cards");
  var copyAllBtn = document.getElementById("copy-all");

  var patients = [];
  var generated = [];

  templateEl.value = DEFAULT_TEMPLATE;

  /* ---------- CSV parsing ---------- */

  function parseCSV(text, delimiter) {
    var rows = [], row = [], field = "", inQuotes = false, i, c;
    for (i = 0; i < text.length; i++) {
      c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }
          else { inQuotes = false; }
        } else {
          field += c;
        }
      } else if (c === '"') {
        inQuotes = true;
      } else if (c === delimiter) {
        row.push(field); field = "";
      } else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(field); rows.push(row);
        row = []; field = "";
      } else {
        field += c;
      }
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  function detectDelimiter(text) {
    var firstLine = text.split(/\r?\n/).filter(function (l) { return l.trim() !== ""; })[0] || "";
    var candidates = [",", "\t", ";", "，"];
    var best = ",", bestCount = -1;
    candidates.forEach(function (d) {
      var n = firstLine.split(d).length - 1;
      if (n > bestCount) { bestCount = n; best = d; }
    });
    return best;
  }

  function normHeader(h) {
    return String(h || "")
      .replace(/^\uFEFF/, "")
      .replace(/[\s_\-]+/g, " ")
      .replace(/[：:]/g, "")
      .trim()
      .toLowerCase();
  }

  function findColumn(headers, aliases) {
    var norm = aliases.map(normHeader);
    for (var i = 0; i < headers.length; i++) {
      if (norm.indexOf(normHeader(headers[i])) !== -1) return i;
    }
    return -1;
  }

  function decodeBytes(buf) {
    var bytes = new Uint8Array(buf);
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (e) {
      // Excel on Chinese Windows often saves CSV as Big5
      try { return new TextDecoder("big5").decode(bytes); }
      catch (e2) { return new TextDecoder("utf-8").decode(bytes); }
    }
  }

  function cleanCell(v) {
    return String(v == null ? "" : v).replace(/\u00a0/g, " ").trim();
  }

  function buildPatients(text) {
    text = text.replace(/^\uFEFF/, "");
    var rows = parseCSV(text, detectDelimiter(text)).filter(function (r) {
      return r.some(function (c) { return cleanCell(c) !== ""; });
    });
    if (!rows.length) return { error: "個檔案係空嘅，搵唔到任何資料。" };

    var headers = rows[0];
    var iName = findColumn(headers, NAME_HEADERS);
    var iPhone = findColumn(headers, PHONE_HEADERS);
    var iTime = findColumn(headers, TIME_HEADERS);
    var missing = [];
    if (iName === -1) missing.push("病人姓名（姓名／病人姓名／name）");
    if (iPhone === -1) missing.push("電話（電話／電話號碼／phone）");
    if (iTime === -1) missing.push("預約時間（預約時間／時間／time／appointment）");
    if (missing.length) {
      var found = headers.map(cleanCell).filter(Boolean).join("、") || "（冇）";
      return { error: "CSV 缺少欄位：" + missing.join("；") + "。檔案第一行搵到嘅欄位係：" + found + "。請檢查第一行係咪欄位名。" };
    }

    var list = [], skipped = [];
    for (var r = 1; r < rows.length; r++) {
      var p = {
        line: r + 1,
        name: cleanCell(rows[r][iName]),
        phone: cleanCell(rows[r][iPhone]),
        time: cleanCell(rows[r][iTime])
      };
      if (!p.name && !p.time) { skipped.push(p.line); continue; }
      list.push(p);
    }
    if (!list.length) return { error: "搵到欄位，但冇任何病人資料行。" };
    return { patients: list, skipped: skipped, headers: { name: cleanCell(headers[iName]), phone: cleanCell(headers[iPhone]), time: cleanCell(headers[iTime]) } };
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

  function renderPreview(res) {
    previewBody.textContent = "";
    res.patients.slice(0, PREVIEW_LIMIT).forEach(function (p, i) {
      var tr = document.createElement("tr");
      [String(i + 1), p.name || "（冇姓名）", p.phone || "（冇電話）", p.time || "（冇時間）"].forEach(function (v, j) {
        var td = document.createElement("td");
        td.textContent = v;
        if (j === 0) td.className = "num";
        tr.appendChild(td);
      });
      previewBody.appendChild(tr);
    });
    previewTitle.textContent = "已讀取 " + res.patients.length + " 位病人" + (res.patients.length > PREVIEW_LIMIT ? "（預覽頭 " + PREVIEW_LIMIT + " 位）" : "");
    previewMore.textContent = res.patients.length > PREVIEW_LIMIT ? "仲有 " + (res.patients.length - PREVIEW_LIMIT) + " 位未顯示，產生訊息時會全部處理。" : "";
    preview.hidden = false;
  }

  function handleFile(file) {
    if (!file) return;
    clearResults();
    preview.hidden = true;
    patients = [];
    dropTitle.textContent = "已揀：" + file.name;
    if (!/\.csv$/i.test(file.name) && !/csv|text/i.test(file.type || "")) {
      setMsg(uploadMsg, "請上載 CSV 檔（.csv）。如果係 Excel 檔（.xlsx），請先喺 Excel「另存新檔」揀 CSV 格式。", "error");
      return;
    }
    var reader = new FileReader();
    reader.onerror = function () { setMsg(uploadMsg, "讀取檔案失敗，請再試一次。", "error"); };
    reader.onload = function () {
      var res = buildPatients(decodeBytes(reader.result));
      if (res.error) {
        setMsg(uploadMsg, res.error, "error");
        return;
      }
      patients = res.patients;
      renderPreview(res);
      var notes = [];
      var noPhone = patients.filter(function (p) { return !p.phone; }).length;
      var noName = patients.filter(function (p) { return !p.name; }).length;
      var noTime = patients.filter(function (p) { return !p.time; }).length;
      if (noPhone) notes.push(noPhone + " 位冇電話");
      if (noName) notes.push(noName + " 位冇姓名");
      if (noTime) notes.push(noTime + " 位冇預約時間");
      if (res.skipped.length) notes.push("略過 " + res.skipped.length + " 行空白資料");
      setMsg(uploadMsg, "讀取成功：識別到「" + res.headers.name + "」、「" + res.headers.phone + "」、「" + res.headers.time + "」三欄，共 " + patients.length + " 位病人。" + (notes.length ? "注意：" + notes.join("，") + "。" : ""), notes.length ? "warn" : "ok");
    };
    reader.readAsArrayBuffer(file);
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
    if (!patients.length) {
      statusEl.textContent = "請先喺第一步上載預約名單 CSV。";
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

    generated = patients.map(function (p) {
      return { patient: p, text: fillTemplate(tpl, p) };
    });

    generated.forEach(function (g, i) {
      var p = g.patient;
      var card = document.createElement("article");
      card.className = "msg-card";
      card.setAttribute("data-index", String(i));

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

  fileInput.addEventListener("change", function () { handleFile(fileInput.files && fileInput.files[0]); });
  ["dragenter", "dragover"].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add("over"); });
  });
  ["dragleave", "drop"].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove("over"); });
  });
  drop.addEventListener("drop", function (e) {
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) handleFile(f);
  });
  // Prevent dropping a file elsewhere from navigating away
  ["dragover", "drop"].forEach(function (ev) {
    window.addEventListener(ev, function (e) { if (!drop.contains(e.target)) e.preventDefault(); });
  });
})();
