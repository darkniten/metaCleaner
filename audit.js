"use strict";

/* Independent, read-only OUTPUT validator. It does not call MetaCodec or reuse
 * its parser. Fail closed: a failed audit must never be offered as a clean file.
 * This checks containers and the allowed EXIF schema, not pixel watermarks.
 */
window.MetaAudit = (() => {
  const fail = message => { throw new Error(`Аудит файлу: ${message}`); };
  const ascii = b => String.fromCharCode(...b);
  function readDateProfile(data, expected) {
    if (!expected) fail("знайдено неочікуваний EXIF");
    // The writer's complete minimal profile is 108 bytes, with no IFD1,
    // thumbnail, padding, private data, or space for extra fields.
    if (data.length !== 108) fail("зайві дані в EXIF");
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const word = at => view.getUint16(at, true);
    const long = at => view.getUint32(at, true);
    if (ascii(data.slice(0, 2)) !== "II" || word(2) !== 42 || long(4) !== 8) fail("неприпустимий TIFF");
    if (word(8) !== 2 || long(34) !== 0 || word(38) !== 2 || long(64) !== 0) fail("зайвий каталог або мініатюра в EXIF");
    const check = (at, tag, type, count, value) => {
      if (word(at) !== tag || word(at + 2) !== type || long(at + 4) !== count || long(at + 8) !== value) fail("неприпустимий EXIF-тег або вказівник");
    };
    check(10, 0x0132, 2, 20, 68);
    check(22, 0x8769, 4, 1, 38);
    check(40, 0x9003, 2, 20, 68);
    check(52, 0x9004, 2, 20, 88);
    const stamp = expected.replace(/-/g, ":").replace("T", " ") + ":00\0";
    if (ascii(data.slice(68, 88)) !== stamp || ascii(data.slice(88, 108)) !== stamp) fail("дата не відповідає заданій");
  }
  function inspectJPEG(b, date) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (b.length < 4 || v.getUint16(0) !== 0xffd8) fail("некоректний SOI");
    let cursor = 2, inScan = false, frame = null, scans = 0, exif = 0;
    const segments = [];
    while (cursor < b.length) {
      let scanInterrupted = false;
      if (inScan) {
        while (cursor < b.length) {
          const next = b.indexOf(255, cursor);
          if (next === -1) fail("немає EOI");
          let codeAt = next + 1;
          while (b[codeAt] === 255) codeAt++;
          if (codeAt >= b.length) fail("обірваний скан");
          const code = b[codeAt];
          if (code === 0 || code === 1 || (code >= 0xd0 && code <= 0xd7)) { cursor = codeAt + 1; continue; }
          cursor = next; break;
        }
        inScan = false; scanInterrupted = true;
      }
      const offset = cursor;
      if (b[cursor++] !== 255) fail("дані поза JPEG-сегментом");
      while (b[cursor] === 255) cursor++;
      const marker = b[cursor++];
      if (marker === 0xd9) {
        if (cursor !== b.length) fail("зайві байти після EOI");
        if (!frame || !scans || !frame.width || !frame.height) fail("немає кадру або сканування");
        if (exif !== (date ? 1 : 0)) fail("неправильна кількість EXIF-блоків");
        return { format: "JPEG", ...frame, scans, segments, exifBlocks: exif, dateTags: date ? 3 : 0, thumbnails: 0, trailingBytes: 0 };
      }
      if (marker === 1) continue;
      if (cursor + 2 > b.length) fail("обірваний сегмент");
      const length = v.getUint16(cursor), end = cursor + length;
      if (length < 2 || end > b.length) fail("неправильна довжина сегмента");
      const start = cursor + 2;
      segments.push({ marker: `FF${marker.toString(16).padStart(2, "0").toUpperCase()}`, offset, bytes: end - offset });
      if (marker >= 0xe0 && marker <= 0xef) {
        if (marker !== 0xe1 || ascii(b.slice(start, start + 6)) !== "Exif\0\0") fail("знайдено сторонній APP-блок");
        if (++exif > 1) fail("дубльований EXIF");
        readDateProfile(b.slice(start + 6, end), date);
      } else if (marker === 0xfe) fail("знайдено JPEG-коментар");
      else if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
        if (frame || length < 8) fail("некоректний кадр JPEG");
        const components = b[start + 5];
        if (length !== 8 + components * 3) fail("некоректний SOF");
        frame = { width: v.getUint16(start + 3), height: v.getUint16(start + 1), components };
      } else if (marker === 0xda) {
        if (!frame || length < 6 || length !== 6 + 2 * b[start]) fail("некоректний SOS");
        inScan = true; scans++;
      } else if (![0xc4,0xcc,0xdb,0xdc,0xdd,0xde,0xdf].includes(marker)) fail("невідомий маркер JPEG");
      if (marker === 0xdc && scanInterrupted) inScan = true;
      cursor = end;
    }
    fail("немає завершального EOI");
  }
  function inspectPNG(b, date) {
    if (b.length < 45 || ascii(b.slice(0, 8)) !== "\x89PNG\r\n\x1a\n") fail("некоректна сигнатура PNG");
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let offset = 8, width = 0, height = 0, exif = 0, idat = false, endedIDAT = false, plte = false;
    const chunks = [];
    while (offset + 12 <= b.length) {
      const size = v.getUint32(offset), start = offset + 8, end = start + size;
      const type = ascii(b.slice(offset + 4, start));
      if (end + 4 > b.length) fail("обірваний PNG-чанк");
      let crc = -1;
      for (let i = offset + 4; i < end; i++) {
        crc ^= b[i];
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
      }
      if (((crc ^ -1) >>> 0) !== v.getUint32(end)) fail("неправильний CRC PNG");
      if (!["IHDR", "PLTE", "tRNS", "IDAT", "IEND", "eXIf"].includes(type)) fail(`сторонній PNG-чанк ${type}`);
      if (type !== "IDAT" && idat) endedIDAT = true;
      if (type === "IHDR") {
        if (chunks.length || size !== 13) fail("неправильний IHDR");
        width = v.getUint32(start); height = v.getUint32(start + 4);
      } else if (!width || !height) fail("відсутній IHDR");
      if (type === "PLTE") { if (idat || plte) fail("неправильна палітра PNG"); plte = true; }
      if (type === "tRNS" && idat) fail("неправильний порядок PNG");
      if (type === "eXIf") { if (++exif > 1 || idat) fail("зайвий EXIF PNG"); readDateProfile(b.slice(start, end), date); }
      if (type === "IDAT") { if (endedIDAT) fail("розірваний потік PNG"); idat = true; }
      chunks.push(type); offset = end + 4;
      if (type === "IEND") {
        if (size || offset !== b.length || !idat || exif !== (date ? 1 : 0)) fail("зайві дані або неправильне завершення PNG");
        return { format: "PNG", width, height, chunks, exifBlocks: exif, dateTags: date ? 3 : 0, thumbnails: 0, trailingBytes: 0 };
      }
    }
    fail("немає завершального IEND");
  }
  function inspectWebP(b, date) {
    if (b.length < 20 || ascii(b.slice(0, 4)) !== "RIFF" || ascii(b.slice(8, 12)) !== "WEBP") fail("некоректний RIFF WebP");
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (v.getUint32(4, true) !== b.length - 8) fail("зайві дані після RIFF");
    let pos = 12, exif = 0, image = 0, flags = null;
    const chunks = [];
    while (pos + 8 <= b.length) {
      const type = ascii(b.slice(pos, pos + 4)), length = v.getUint32(pos + 4, true), start = pos + 8;
      const end = start + length, paddedEnd = end + (length & 1);
      if (paddedEnd > b.length || (paddedEnd > end && b[end] !== 0)) fail("неправильна довжина або padding WebP");
      if (!["VP8X", "VP8 ", "VP8L", "ALPH", "EXIF"].includes(type)) fail(`сторонній WebP-чанк ${type}`);
      if (type === "VP8X") {
        if (chunks.length || length !== 10 || flags !== null) fail("неправильний VP8X");
        flags = b[start];
        if (flags & ~0x18 || b[start + 1] || b[start + 2] || b[start + 3]) fail("зайві прапорці WebP");
      }
      if (type === "EXIF") { if (++exif > 1 || !image) fail("зайвий EXIF WebP"); readDateProfile(b.slice(start, end), date); }
      if (type === "VP8 " || type === "VP8L") { if (++image > 1) fail("додаткове зображення WebP"); }
      chunks.push(type); pos = paddedEnd;
    }
    if (pos !== b.length || image !== 1 || exif !== (date ? 1 : 0) || Boolean(flags & 8) !== Boolean(exif)) fail("неправильна структура WebP");
    return { format: "WebP", chunks, exifBlocks: exif, dateTags: date ? 3 : 0, thumbnails: 0, trailingBytes: 0 };
  }
  async function verify(file, expectedDate = "") {
    const b = new Uint8Array(await file.arrayBuffer());
    let result;
    if (file.type === "image/jpeg") result = inspectJPEG(b, expectedDate);
    else if (file.type === "image/png") result = inspectPNG(b, expectedDate);
    else if (file.type === "image/webp") result = inspectWebP(b, expectedDate);
    else fail("непідтримуваний формат");
    let sha256 = null;
    if (globalThis.crypto?.subtle) {
      sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b)), byte => byte.toString(16).padStart(2, "0")).join("");
    }
    return { ...result, size: b.length, date: expectedDate || null, sha256, version: "2026-11-30.1" };
  }
  return { verify };
})();
