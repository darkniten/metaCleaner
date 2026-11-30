"use strict";

/* No uploads, CDNs or storage. Only pixels are carried into the cleaned file.
 * TIFF dates are embedded in JPEG APP1, PNG eXIf, or WebP EXIF.
 * Container references: https://www.w3.org/TR/png-3/
 * https://developers.google.com/speed/webp/docs/riff_container
 */
const MetaCodec = (() => {
  const ascii = s => Uint8Array.from(s, c => c.charCodeAt(0));
  const text = b => String.fromCharCode(...b);
  const join = parts => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return out;
  };
  const number = (n, bytes = 4, little = false) => {
    const b = new Uint8Array(bytes), v = new DataView(b.buffer);
    if (bytes === 2) v.setUint16(0, n, little); else v.setUint32(0, n, little);
    return b;
  };
  const u32 = (b, at, little = false) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(at, little);
  function crc32(b) {
    let crc = 0xffffffff;
    for (const byte of b) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }
  function tiff(date) {
    // One IFD0 DateTime plus an Exif IFD with DateTimeOriginal and DateTimeDigitized.
    const stamp = ascii(date.replace(/-/g, ":").replace("T", " ") + ":00\0");
    if (stamp.length !== 20) throw new Error("Некоректна дата");
    const b = new Uint8Array(108), v = new DataView(b.buffer);
    b.set(ascii("II")); v.setUint16(2, 42, true); v.setUint32(4, 8, true);
    function entry(at, tag, type, count, value) {
      v.setUint16(at, tag, true); v.setUint16(at + 2, type, true);
      v.setUint32(at + 4, count, true); v.setUint32(at + 8, value, true);
    }
    v.setUint16(8, 2, true);
    entry(10, 0x0132, 2, 20, 68);
    entry(22, 0x8769, 4, 1, 38);
    v.setUint16(38, 2, true);
    entry(40, 0x9003, 2, 20, 68);
    entry(52, 0x9004, 2, 20, 88);
    // IFD ends at 68; values are intentionally shared where they agree.
    b.set(stamp, 68); b.set(stamp, 88);
    return b;
  }
  function jpeg(b, date) {
    if (b[0] !== 255 || b[1] !== 216) throw new Error("Некоректний JPEG");
    const parts = [b.slice(0, 2)];
    if (date) {
      const exif = join([ascii("Exif\0\0"), tiff(date)]);
      parts.push(new Uint8Array([255, 225]), number(exif.length + 2, 2), exif);
    }
    let pos = 2, scan = false, frames = 0, scans = 0;
    const technical = new Set([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf,0xc4,0xcc,0xda,0xdb,0xdc,0xdd,0xde,0xdf]);
    while (pos < b.length) {
      let interruptedScan = false;
      if (scan) {
        // FF00 is a stuffed byte; RST0..7 belong to the compressed scan.
        const start = pos;
        while (pos < b.length) {
          if (b[pos] !== 255) { pos++; continue; }
          const markerStart = pos;
          while (b[pos] === 255) pos++;
          if (pos >= b.length) throw new Error("JPEG обірвано всередині сканування");
          const code = b[pos];
          if (code === 0 || (code >= 208 && code <= 215) || code === 1) { pos++; continue; }
          pos = markerStart; break;
        }
        parts.push(b.slice(start, pos));
        scan = false; interruptedScan = true;
      }
      if (b[pos] !== 255) throw new Error("Пошкоджений JPEG");
      while (b[pos] === 255) pos++;
      const marker = b[pos++];
      if (marker === 217) {
        if (!frames || !scans) throw new Error("JPEG не містить зображення");
        parts.push(new Uint8Array([255, 217]));
        return join(parts); // Never retain trailing bytes or a concatenated image.
      }
      if (marker === 1) { parts.push(new Uint8Array([255, 1])); continue; }
      if (pos + 2 > b.length) throw new Error("Обірваний заголовок JPEG");
      const length = (b[pos] << 8) | b[pos + 1];
      if (length < 2 || pos + length > b.length) throw new Error("Пошкоджений JPEG");
      if (!(marker >= 224 && marker <= 239) && marker !== 254) {
        if (!technical.has(marker)) throw new Error("Непідтримуваний маркер JPEG");
        parts.push(new Uint8Array([255, marker]), b.slice(pos, pos + length));
        if (marker >= 192 && marker <= 207 && marker !== 196 && marker !== 204) frames++;
        if (marker === 218) { scans++; scan = true; }
        if (marker === 220 && interruptedScan) scan = true;
      }
      pos += length;
    }
    throw new Error("У JPEG відсутній завершальний маркер EOI");
  }
  function pngChunk(type, data) {
    const body = join([ascii(type), data]);
    return join([number(data.length), body, number(crc32(body))]);
  }
  function png(b, date) {
    const parts = [b.slice(0, 8)];
    let pos = 8;
    while (pos + 12 <= b.length) {
      const len = u32(b, pos), type = text(b.slice(pos + 4, pos + 8));
      if (pos + len + 12 > b.length) throw new Error("Пошкоджений PNG");
      // Keep only image structure and palette transparency, never source metadata.
      if (["IHDR", "PLTE", "tRNS", "IDAT", "IEND"].includes(type)) parts.push(b.slice(pos, pos + len + 12));
      if (type === "IHDR" && date) parts.push(pngChunk("eXIf", tiff(date)));
      pos += len + 12;
      if (type === "IEND") break;
    }
    return join(parts);
  }
  const riffChunk = (type, data) => join([ascii(type), number(data.length, 4, true), data, ...(data.length % 2 ? [new Uint8Array(1)] : [])]);
  function webp(b, date, width, height) {
    const chunks = []; let pos = 12, flags = 0, vp8x = null;
    while (pos + 8 <= b.length) {
      const type = text(b.slice(pos, pos + 4)), len = u32(b, pos + 4, true);
      if (pos + 8 + len > b.length) throw new Error("Пошкоджений WebP");
      const data = b.slice(pos + 8, pos + 8 + len);
      if (type === "VP8X") {
        if (data[0] & 2) throw new Error("Анімований WebP не підтримується");
        vp8x = data; flags = data[0] & 0x10;
      }
      else if (["VP8 ", "VP8L", "ALPH"].includes(type)) {
        chunks.push(riffChunk(type, data));
        if (type === "ALPH" || (type === "VP8L" && data.length > 4 && (data[4] & 16))) flags |= 16;
      }
      pos += 8 + len + (len % 2);
    }
    if (date || vp8x) {
      const ext = new Uint8Array(10); ext[0] = flags | (date ? 8 : 0);
      for (let i = 0; i < 3; i++) { ext[4 + i] = ((width - 1) >>> (i * 8)) & 255; ext[7 + i] = ((height - 1) >>> (i * 8)) & 255; }
      chunks.unshift(riffChunk("VP8X", ext));
    }
    if (date) chunks.push(riffChunk("EXIF", tiff(date)));
    const body = join([ascii("WEBP"), ...chunks]);
    return join([ascii("RIFF"), number(body.length, 4, true), body]);
  }
  async function sanitize(blob, date = "", width = 1, height = 1) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let clean;
    if (blob.type === "image/jpeg") clean = jpeg(bytes, date);
    else if (blob.type === "image/png") clean = png(bytes, date);
    else if (blob.type === "image/webp") clean = webp(bytes, date, width, height);
    else throw new Error("Браузер не підтримує цей формат експорту");
    return new Blob([clean], { type: blob.type });
  }
  return { sanitize, tiff };
})();
window.MetaCodec = MetaCodec;

const $ = id => document.getElementById(id);
const icon = name => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"), use = document.createElementNS(s.namespaceURI, "use"); use.setAttribute("href", `#i-${name}`); s.append(use); s.setAttribute("aria-hidden", "true"); return s; };
const make = (tag, cls, text) => { const el = document.createElement(tag); if (cls) el.className = cls; if (text !== undefined) el.textContent = text; return el; };
const bytes = n => n < 1024 * 1024 ? `${Math.round(n / 1024)} КБ` : `${(n / 1024 / 1024).toFixed(1)} МБ`;
const dateValue = d => `${d.getFullYear().toString().padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const validDate = s => /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(s) && Number(s.slice(0, 4)) >= 1900 && !Number.isNaN(new Date(s).getTime()) && dateValue(new Date(s)) === s;
const dateLabel = s => s ? new Intl.DateTimeFormat("uk-UA", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(s)) : "Без дати";
const loadImage = blob => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(blob), img = new Image();
  img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
  img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Не вдалося відкрити фото. Спробуйте JPEG, PNG або WebP.")); };
  img.src = url;
});
const encode = (canvas, type, quality = .95) => new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("Недостатньо пам’яті для цього фото")), type, quality));
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
async function checkStillImage(file, mime) {
  if (mime === "image/webp") {
    const b = new Uint8Array(await file.slice(12, 22).arrayBuffer());
    if (String.fromCharCode(...b.slice(0, 4)) === "VP8X" && (b[8] & 2)) throw new Error("Анімовані фото не підтримуються. Додайте статичний кадр.");
  }
  if (mime === "image/png") {
    let at = 8;
    while (at + 12 <= file.size) {
      const b = new Uint8Array(await file.slice(at, at + 8).arrayBuffer());
      const type = String.fromCharCode(...b.slice(4));
      if (type === "acTL") throw new Error("Анімовані PNG не підтримуються. Додайте статичний кадр.");
      if (type === "IDAT" || type === "IEND") break;
      at += new DataView(b.buffer).getUint32(0) + 12;
    }
  }
}

class MetaApp {
  constructor() {
    this.photos = []; this.step = 0; this.mode = "batch"; this.busy = false; this.saving = null; this.saveURL = null;
    this.toastTimer = null;
    $("batchDate").value = dateValue(new Date());
    $("uploadButton").onclick = () => $("fileInput").click();
    $("fileInput").onchange = e => { this.addFiles(e.target.files); e.target.value = ""; };
    $("clearButton").onclick = () => this.clear();
    $("cleanAllButton").onclick = () => this.cleanAll();
    $("nextButton").onclick = () => this.go(this.step + 1);
    document.querySelector(".brand").onclick = e => { e.preventDefault(); this.go(0); };
    document.querySelectorAll("[data-step]").forEach(b => b.onclick = () => this.go(Number(b.dataset.step)));
    $("batchMode").onclick = () => this.setMode("batch");
    $("manualMode").onclick = () => this.setMode("manual");
    $("applyDateButton").onclick = () => this.applyDates();
    $("batchDate").oninput = () => { $("batchDateStatus").hidden = true; };
    $("resetDatesButton").onclick = () => { this.photos.forEach(p => { p.date = ""; p.saved = false; p.audit = null; }); $("batchDateStatus").hidden = true; this.render(); this.toast("Дати прибрано з усіх фото"); };
    $("exportFormat").onchange = () => { this.photos.forEach(p => { p.saved = false; p.audit = null; }); this.render(); };
    $("metadataPolicy").onchange = () => { this.photos.forEach(p => { p.saved = false; p.audit = null; }); this.renderExport(); };
    $("quality").oninput = () => { $("qualityValue").value = `${$("quality").value}%`; this.photos.forEach(p => { p.saved = false; p.audit = null; }); this.renderExport(); };
    $("helpButton").onclick = () => $("helpDialog").showModal();
    document.querySelectorAll("[data-close]").forEach(b => b.onclick = () => $(b.dataset.close).close());
    document.querySelectorAll("dialog").forEach(d => { d.addEventListener("close", () => { document.body.style.overflow = ""; }); d.addEventListener("click", e => { if (e.target === d && e.clientY < d.getBoundingClientRect().top) d.close(); }); });
    $("saveDialog").addEventListener("close", () => { if (this.saveURL) URL.revokeObjectURL(this.saveURL); this.saveURL = null; this.saving = null; $("savePreview").removeAttribute("src"); });
    $("shareButton").onclick = () => this.share();
    $("saveLink").onclick = () => { if (this.saving) this.markSaved(this.saving.photo); };
    $("uploadButton").ondragover = e => { e.preventDefault(); $("uploadButton").classList.add("dragover"); };
    $("uploadButton").ondragleave = () => $("uploadButton").classList.remove("dragover");
    $("uploadButton").ondrop = e => { e.preventDefault(); $("uploadButton").classList.remove("dragover"); this.addFiles(e.dataTransfer.files); };
    window.addEventListener("beforeunload", e => { if (this.photos.length) { e.preventDefault(); e.returnValue = ""; } });
    this.render();
  }
  toast(message) { $("toast").textContent = message; $("toast").hidden = false; clearTimeout(this.toastTimer); this.toastTimer = setTimeout(() => $("toast").hidden = true, 4500); }
  allClean() { return this.photos.length > 0 && this.photos.every(p => p.clean); }
  allowed(step) { return !this.busy && (step === 0 || (step === 1 && this.photos.length > 0) || (step >= 2 && step <= 3 && this.allClean())); }
  go(step) {
    if (!this.allowed(step)) return;
    this.step = step; this.render(); window.scrollTo({ top: 0, behavior: "instant" });
    $(`title-${step}`).focus({ preventScroll: true });
  }
  setMode(mode) { this.mode = mode; this.renderDates(); }
  async addFiles(files) {
    if (this.busy) return;
    this.busy = true; this.render(); let added = 0, errors = [];
    try {
      for (const file of Array.from(files)) {
        let thumbnailURL;
        try {
          const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
          const mime = header[0] === 255 && header[1] === 216 ? "image/jpeg" : header[0] === 137 && header[1] === 80 && header[2] === 78 && header[3] === 71 ? "image/png" : String.fromCharCode(...header.slice(0, 4)) === "RIFF" && String.fromCharCode(...header.slice(8, 12)) === "WEBP" ? "image/webp" : "";
          if (!mime) throw new Error("Підтримуються JPEG, PNG та WebP. HEIC конвертуйте в JPEG.");
          await checkStillImage(file, mime);
          if (this.photos.some(p => p.name === file.name && p.size === file.size && p.modified === file.lastModified)) continue;
          const img = await loadImage(file);
          if (!img.naturalWidth || img.naturalWidth * img.naturalHeight > 40000000) throw new Error("Фото перевищує 40 Мп. Зменште його розмір і спробуйте ще раз.");
          const canvas = document.createElement("canvas"), ratio = Math.min(1, 240 / Math.max(img.naturalWidth, img.naturalHeight));
          canvas.width = Math.max(1, Math.round(img.naturalWidth * ratio)); canvas.height = Math.max(1, Math.round(img.naturalHeight * ratio));
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          thumbnailURL = URL.createObjectURL(await encode(canvas, "image/jpeg", .8)); canvas.width = canvas.height = 0;
          this.photos.push({ id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`, file, name: file.name, size: file.size, modified: file.lastModified, mime, width: img.naturalWidth, height: img.naturalHeight, thumbnailURL, clean: null, date: "", saved: false, error: "" });
          added++; this.renderUpload();
        } catch (error) { if (thumbnailURL) URL.revokeObjectURL(thumbnailURL); errors.push(`${file.name}: ${error.message}`); }
      }
    } finally { this.busy = false; $("batchDateStatus").hidden = true; this.render(); }
    if (errors.length) this.toast(errors[0] + (errors.length > 1 ? ` Ще помилок: ${errors.length - 1}.` : ""));
    else this.toast(added ? `Додано фото: ${added}` : "Ці фото вже є в добірці");
  }
  remove(id) {
    if (this.busy) return;
    const p = this.photos.find(p => p.id === id); if (!p) return;
    URL.revokeObjectURL(p.thumbnailURL); this.photos = this.photos.filter(p => p.id !== id);
    $("batchDateStatus").hidden = true; this.render();
  }
  clear() { if (this.busy) return; this.photos.forEach(p => URL.revokeObjectURL(p.thumbnailURL)); this.photos = []; this.step = 0; $("batchDateStatus").hidden = true; this.render(); }
  async cleanPhoto(photo) {
    photo.error = "";
    let canvas;
    try {
      const img = await loadImage(photo.file);
      canvas = document.createElement("canvas"); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d"); if (!ctx) throw new Error("Недостатньо пам’яті");
      ctx.drawImage(img, 0, 0);
      photo.clean = await MetaCodec.sanitize(await encode(canvas, "image/png"));
      photo.saved = false; photo.audit = null;
      // Rasterization bakes EXIF orientation into pixels and drops embedded thumbnails.
    } catch (error) { photo.clean = null; photo.error = error.message; }
    finally { if (canvas) canvas.width = canvas.height = 0; }
  }
  async cleanOne(id) {
    if (this.busy) return; const p = this.photos.find(p => p.id === id); if (!p) return;
    this.busy = true; this.workingId = id; this.render();
    try { await this.cleanPhoto(p); } finally { this.busy = false; this.workingId = null; this.render(); }
    this.toast(p.clean ? "Метадані фото очищено" : `Помилка: ${p.error}`);
  }
  async cleanAll() {
    if (this.busy) return; this.busy = true; this.render();
    try { for (const p of this.photos.filter(p => !p.clean)) { this.workingId = p.id; this.renderClean(); await this.cleanPhoto(p); this.renderClean(); } }
    finally { this.busy = false; this.workingId = null; this.render(); }
    this.toast(this.allClean() ? "Усю добірку очищено" : "Деякі фото не очищено. Спробуйте ще раз або зменште розмір.");
  }
  applyDates() {
    const value = $("batchDate").value;
    if (!validDate(value)) { $("batchDate").reportValidity(); this.toast("Вкажіть коректну дату й час"); return; }
    const base = new Date(value), start = new Date(base); start.setHours(0, 0, 0, 0);
    const end = new Date(base); end.setHours(23, 59, 0, 0);
    for (const p of this.photos) {
      const random = new Uint32Array(1); crypto.getRandomValues(random);
      const delta = (random[0] % 11 - 5) * 60000;
      p.date = dateValue(new Date(Math.max(start.getTime(), Math.min(end.getTime(), base.getTime() + delta)))); p.saved = false; p.audit = null;
    }
    $("batchDateStatus").textContent = `Застосовано до ${this.photos.length} фото. Час можна переглянути нижче.`;
    $("batchDateStatus").hidden = false; this.renderDates(); this.toast("Дату й випадковий час застосовано");
  }
  targetMime(photo) { return $("exportFormat").value === "original" ? photo.mime : `image/${$("exportFormat").value}`; }
  exportDate(photo) { return $("metadataPolicy").value === "none" ? "" : photo.date; }
  outputName(photo) {
    const mime = this.targetMime(photo);
    if (mime === photo.mime) return photo.name;
    const ext = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" }[mime];
    return photo.name.replace(/\.[^.]+$/, "") + ext;
  }
  async buildExport(photo) {
    if (!photo.clean) throw new Error("Спочатку очистіть метадані");
    let canvas;
    try {
      const mime = this.targetMime(photo); let blob = photo.clean;
      if (mime !== "image/png") {
        const img = await loadImage(photo.clean); canvas = document.createElement("canvas"); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
        const ctx = canvas.getContext("2d"); if (!ctx) throw new Error("Недостатньо пам’яті");
        if (mime === "image/jpeg") { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height); }
        ctx.drawImage(img, 0, 0); blob = await encode(canvas, mime, Number($("quality").value) / 100);
        if (blob.type !== mime) throw new Error("Браузер не підтримує цей формат. Оберіть JPEG або PNG.");
      }
      const exportDate = this.exportDate(photo);
      blob = await MetaCodec.sanitize(blob, exportDate, photo.width, photo.height);
      const file = new File([blob], this.outputName(photo), { type: mime, lastModified: Date.now() });
      // Inspect the exact File later passed to download/share. No fallback to
      // the original or to an unaudited encoder result is permitted.
      if (!window.MetaAudit) throw new Error("Перевірка файлу недоступна. Оновіть застосунок.");
      photo.audit = await window.MetaAudit.verify(file, exportDate);
      return file;
    } finally { if (canvas) canvas.width = canvas.height = 0; }
  }
  async verifyPhoto(id) {
    if (this.busy) return;
    const photo = this.photos.find(p => p.id === id); if (!photo) return;
    this.busy = true; this.workingId = id; photo.audit = null; this.render();
    try { await this.buildExport(photo); this.toast("Готовий файл пройшов побайтовий аудит"); }
    catch (error) { photo.audit = null; this.toast(error.message); }
    finally { this.busy = false; this.workingId = null; this.render(); }
  }
  async download(id, showOptions = false) {
    if (this.busy) return; const photo = this.photos.find(p => p.id === id); if (!photo) return;
    this.busy = true; this.workingId = id; this.render();
    try {
      const file = await this.buildExport(photo);
      if (isIOS() || showOptions) this.openSave(photo, file);
      else {
        const url = URL.createObjectURL(file), a = make("a"); a.href = url; a.download = file.name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000);
        this.markSaved(photo); this.toast("Файл передано на завантаження");
      }
    } catch (error) { photo.audit = null; this.toast(error.message); }
    finally { this.busy = false; this.workingId = null; this.render(); }
  }
  openSave(photo, file) {
    if (this.saveURL) URL.revokeObjectURL(this.saveURL);
    this.saving = { photo, file }; this.saveURL = URL.createObjectURL(file);
    $("savePreview").src = this.saveURL; $("saveName").textContent = `${file.name} · ${bytes(file.size)} · Аудит пройдено`;
    $("saveLink").href = this.saveURL; $("saveLink").download = file.name;
    $("openImageLink").href = this.saveURL;
    let canShare = false;
    try { canShare = !!navigator.canShare?.({ files: [file] }); } catch (_) { /* File sharing is optional on insecure local origins. */ }
    $("shareButton").hidden = !canShare; $("saveDialog").showModal();
    document.body.style.overflow = "hidden";
  }
  async share() {
    if (!this.saving) return;
    const { photo, file } = this.saving;
    try { await navigator.share({ files: [file] }); this.markSaved(photo); this.toast("Фото передано для збереження"); }
    catch (error) { if (error.name !== "AbortError") this.toast("Скористайтеся завантаженням або затисніть прев’ю фото"); }
  }
  markSaved(photo) { photo.saved = true; this.renderExport(); }
  card(photo) {
    const card = make("article", "photo-card");
    const img = make("img", "thumbnail"); img.src = photo.thumbnailURL; img.alt = ""; img.loading = "lazy";
    const body = make("div", "photo-body"), name = make("p", "photo-name", photo.name); name.title = photo.name;
    body.append(name); card.append(img, body); return { card, body };
  }
  renderUpload() {
    $("photoCount").textContent = this.photos.length; $("clearButton").hidden = !this.photos.length; $("clearButton").disabled = this.busy;
    $("emptyState").hidden = !!this.photos.length; $("uploadTitle").textContent = this.busy && this.step === 0 ? "Відкриваємо фото…" : this.photos.length ? "Додати ще фото" : "Додати фотографії";
    $("uploadButton").disabled = this.busy;
    const list = $("uploadList"); list.replaceChildren();
    for (const p of this.photos) {
      const { card, body } = this.card(p);
      body.append(make("p", "photo-meta", `${p.width} × ${p.height} · ${bytes(p.size)}`));
      if (p.clean) { const status = make("p", "status-clean", "Очищено"); status.prepend(icon("check")); body.append(status); }
      const remove = make("button", "remove-button"); remove.append(icon("close")); remove.setAttribute("aria-label", `Прибрати ${p.name}`); remove.disabled = this.busy; remove.onclick = () => this.remove(p.id); card.append(remove); list.append(card);
    }
  }
  renderClean() {
    $("cleanCount").textContent = `${this.photos.filter(p => p.clean).length} / ${this.photos.length}`;
    $("cleanAllButton").disabled = this.busy || this.allClean(); $("cleanAllButton").textContent = this.allClean() ? "Усе очищено" : "Очистити всі";
    const list = $("cleanList"); list.replaceChildren();
    for (const p of this.photos) {
      const { card, body } = this.card(p);
      body.append(make("p", p.clean ? "status-clean" : "photo-meta", p.clean ? "Метадані очищено" : p.error || "Очікує очищення"));
      if (p.clean) { const mark = make("span", "status-mark"); mark.append(icon("check")); card.append(mark); }
      else { const b = make("button", "small-button", this.busy && this.workingId === p.id ? "Очищення…" : "Очистити"); b.disabled = this.busy; b.setAttribute("aria-label", `Очистити ${p.name}`); b.onclick = () => this.cleanOne(p.id); card.append(b); }
      list.append(card);
    }
  }
  renderDates() {
    const manual = this.mode === "manual";
    $("batchMode").classList.toggle("selected", !manual); $("batchMode").setAttribute("aria-pressed", String(!manual));
    $("manualMode").classList.toggle("selected", manual); $("manualMode").setAttribute("aria-pressed", String(manual)); $("batchDatePanel").hidden = manual;
    const list = $("dateList"); list.replaceChildren();
    for (const p of this.photos) {
      const { card, body } = this.card(p); card.classList.add("date-card");
      body.append(make("p", "date-label", dateLabel(p.date)));
      if (manual) {
        const wrap = make("div", "date-input-wrap"), label = make("label", "manual-date-label", "Дата й час зйомки"), input = make("input");
        input.type = "datetime-local"; input.id = `date-${p.id}`; input.min = "1900-01-01T00:00"; input.max = "9999-12-31T23:59"; input.value = p.date; label.htmlFor = input.id;
        input.onchange = () => {
          if (input.value && !validDate(input.value)) { this.toast("Вкажіть коректну дату й час"); input.value = p.date; return; }
          p.date = input.value; p.saved = false; p.audit = null; body.querySelector(".date-label").textContent = dateLabel(p.date); $("batchDateStatus").hidden = true;
        };
        wrap.append(label, input); card.append(wrap);
      }
      list.append(card);
    }
  }
  renderExport() {
    const format = $("exportFormat").value;
    $("qualityGroup").hidden = format === "png" || (format === "original" && this.photos.every(p => p.mime === "image/png"));
    $("formatHint").textContent = format === "jpeg" ? "JPEG: прозорі ділянки матимуть біле тло." : format === "original" ? "Формат і назва збережуться. Файл буде створено з очищених пікселів." : "Прозорість зберігається. Назва та сама, зміниться лише розширення.";
    $("exportCount").textContent = this.photos.length; $("exportFormat").disabled = this.busy; $("quality").disabled = this.busy; $("metadataPolicy").disabled = this.busy;
    $("metadataPolicyHint").textContent = $("metadataPolicy").value === "none" ? "У готовому файлі не буде EXIF, дат, GPS, XMP чи мініатюри. Дати з попереднього кроку не експортуються." : "Якщо дату задано, додаємо лише DateTime, DateTimeOriginal та DateTimeDigitized. Без дати — без EXIF. Мініатюри й сторонні теги заборонені.";
    const list = $("exportList"); list.replaceChildren();
    for (const p of this.photos) {
      const { card, body } = this.card(p); card.classList.add("download-card"); body.querySelector(".photo-name").textContent = this.outputName(p);
      body.append(make("p", "photo-meta", dateLabel(this.exportDate(p))));
      body.append(make("p", p.audit ? "status-clean" : "photo-meta", p.audit ? `Аудит пройдено · ${p.audit.dateTags ? "лише 3 поля дати" : "без метаданих"}` : "Готовий файл ще не перевірено"));
      if (p.saved) { const status = make("p", "status-clean", "Передано на збереження"); status.prepend(icon("check")); body.append(status); }
      const b = make("button", "download-button", this.busy && this.workingId === p.id ? "Готуємо файл…" : "Завантажити");
      b.prepend(icon("save")); b.disabled = this.busy || !p.clean; b.setAttribute("aria-label", `Завантажити ${this.outputName(p)}`); b.onclick = () => this.download(p.id); card.append(b);
      const check = make("button", "text-button", "Перевірити готовий файл"); check.disabled = this.busy || !p.clean; check.setAttribute("aria-label", `Перевірити ${this.outputName(p)}`); check.onclick = () => this.verifyPhoto(p.id); card.append(check);
      const options = make("button", "text-button save-options", "Варіанти збереження"); options.disabled = this.busy || !p.clean; options.setAttribute("aria-label", `Варіанти збереження ${this.outputName(p)}`); options.onclick = () => this.download(p.id, true); card.append(options);
      if (p.audit) {
        const details = make("details", "audit-details"), summary = make("summary", "", "Побайтовий звіт"), a = p.audit;
        const report = make("pre", "audit-report", [
          `Версія перевірки: ${a.version}`, `Формат: ${a.format}`, `Розмір: ${a.size} байтів`,
          `EXIF-блоків: ${a.exifBlocks}`, `Полів дати: ${a.dateTags}`, `Мініатюр: ${a.thumbnails}`, `Байтів після кінця: ${a.trailingBytes}`,
          a.date ? `Дата: ${a.date.replace("T", " ")} (локальна, без часового поясу)` : "Дату не записано",
          a.segments ? `Сегменти: ${a.segments.map(s => s.marker).join(" ")}` : `Чанки: ${a.chunks.join(" ")}`,
          a.sha256 ? `SHA-256: ${a.sha256}` : "SHA-256 недоступний у цьому браузері",
          "Перевірено файл до передавання браузеру / iOS. Галерея, месенджер або сервіс можуть змінити його після збереження."
        ].join("\n"));
        details.append(summary, report); card.append(details);
      }
      list.append(card);
    }
  }
  render() {
    this.renderUpload(); this.renderClean(); this.renderDates(); this.renderExport();
    document.querySelectorAll(".step").forEach((p, i) => p.hidden = i !== this.step);
    $("stepEyebrow").textContent = ["ВАШ ОСОБИСТИЙ ФОТОПРОСТІР", "ПРИБИРАЄМО ЗАЙВЕ", "ОБИРАЄМО МОМЕНТ", "ФІНАЛЬНИЙ ДОТИК"][this.step];
    $("stepCount").textContent = `0${this.step + 1} / 04`;
    document.querySelectorAll("[data-step]").forEach((b, i) => { b.disabled = !this.allowed(i); b.classList.toggle("active", i === this.step); b.classList.toggle("completed", i < this.step); if (i === this.step) b.setAttribute("aria-current", "step"); else b.removeAttribute("aria-current"); });
    const b = $("nextButton"); b.hidden = this.step === 3; b.disabled = !this.allowed(this.step + 1); b.replaceChildren(document.createTextNode(["До очищення", "Додати дату", "До збереження"][this.step] || ""));
    if (this.step < 3) b.append(icon(["spark", "date", "save"][this.step]));
    $("nextHint").textContent = this.busy ? "Обробляємо на вашому пристрої…" : [this.photos.length ? `Фото в добірці: ${this.photos.length}` : "Додайте фото, щоб почати", this.allClean() ? "Усі фото очищено. Можна продовжувати." : "Очистіть кожне фото, щоб продовжити", "Дата необов’язкова. Можна продовжити без неї.", "Можна повернутися до будь-якого кроку"][this.step];
  }
}
window.app = new MetaApp();

