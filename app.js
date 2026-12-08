/* VozFénix Audiolibros — convierte texto en audiolibro.
   Voz principal: neural natural (Gemini TTS vía función serverless; la clave jamás llega al teléfono).
   Respaldo: la voz del navegador. Libros, progreso y audio generado viven en el teléfono (IndexedDB + localStorage). */
"use strict";

/* ---------- utilidades ---------- */
const $ = id => document.getElementById(id);
const esc = s => s.replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const isAndroid = /Android/i.test(navigator.userAgent);

/* ---------- almacenamiento: IndexedDB para textos, localStorage para progreso ---------- */
const idb = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open("vozfenix", 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        for (const st of ["books", "tr", "au"]) if (!d.objectStoreNames.contains(st)) d.createObjectStore(st);
      };
      r.onsuccess = () => { idb.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  put(store, key, val) {
    return new Promise((res, rej) => {
      const t = idb.db.transaction(store, "readwrite");
      t.objectStore(store).put(val, key);
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  },
  get(store, key) {
    return new Promise((res, rej) => {
      const t = idb.db.transaction(store, "readonly");
      const q = t.objectStore(store).get(key);
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    });
  },
  del(store, key) {
    return new Promise((res, rej) => {
      const t = idb.db.transaction(store, "readwrite");
      t.objectStore(store).delete(key);
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  }
};

const META_KEY = "vozfenix_biblioteca";
const loadMeta = () => { try { return JSON.parse(localStorage.getItem(META_KEY)) || []; } catch { return []; } };
const saveMeta = m => localStorage.setItem(META_KEY, JSON.stringify(m));

/* ---------- estado ---------- */
const S = {
  meta: loadMeta(),
  book: null,          // {id,title,chapters:[{title,text}]}
  chapterIdx: 0,
  sentences: [],
  sentIdx: 0,
  playing: false,
  rate: 1,
  listenLang: "es",
  timer: null,
  voice: null,
  utterEpoch: 0,
  errStreak: 0,
  trCache: new Map(),  // memoria de la sesión; lo duradero va en IDB "tr"
  chromeKeepAlive: null,
  engine: "neural",    // "neural" (Gemini TTS) o "browser" (respaldo)
  neuralVoice: localStorage.getItem("vozfenix_voz") || "Kore",
  neuralDown: false,   // true si la cuota gratuita se agotó o el servicio falla: se usa el respaldo
  audio: null,         // elemento <audio> de la voz neural
  auCache: new Map()   // audio de la sesión; lo duradero va en IDB "au"
};

/* ---------- detección de idioma (heurística simple) ---------- */
function detectLang(text) {
  const sample = text.slice(0, 4000).toLowerCase();
  const es = (sample.match(/\b(el|la|de|que|los|las|una|con|por|para|está|estaba|pero|como|más|muy|sí|añ|ció)\b/g) || []).length
           + (sample.match(/[áéíóúñ¿¡]/g) || []).length * 2;
  const en = (sample.match(/\b(the|of|and|to|in|is|was|that|with|for|his|her|they|have|not)\b/g) || []).length;
  return en > es ? "en" : "es";
}

/* ---------- capítulos y frases ---------- */
const CHAP_RE = /^\s*(cap[íi]tulo|chapter|pr[óo]logo|ep[íi]logo|parte|part|libro|book|acto|act|secci[óo]n|section)\b[\s.:ivxlcdm0-9-]*.{0,70}$|^\s*\d{1,3}\s*[.:]?\s*$/i;
function splitChapters(text) {
  const lines = text.split(/\r?\n/);
  const chapters = [];
  let cur = { title: "", buf: [] };
  const push = () => { const t = cur.buf.join("\n").trim(); if (t) chapters.push({ title: cur.title || `Parte ${chapters.length + 1}`, text: t }); };
  for (const ln of lines) {
    if (CHAP_RE.test(ln) && cur.buf.join("").trim().length > 200) {
      push();
      cur = { title: ln.trim().slice(0, 80), buf: [] };
    } else {
      if (!cur.title && CHAP_RE.test(ln)) cur.title = ln.trim().slice(0, 80);
      else cur.buf.push(ln);
    }
  }
  push();
  if (!chapters.length) {
    // sin encabezados: partir en bloques de ~20.000 caracteres por párrafos
    const paras = text.split(/\n{2,}/);
    let buf = [], len = 0, n = 1;
    for (const p of paras) {
      buf.push(p); len += p.length;
      if (len > 20000) { chapters.push({ title: `Parte ${n++}`, text: buf.join("\n\n") }); buf = []; len = 0; }
    }
    if (buf.length) chapters.push({ title: `Parte ${n}`, text: buf.join("\n\n") });
  }
  return chapters.filter(c => c.text.trim());
}

function splitSentences(text) {
  const out = [];
  for (const block of text.split(/\n+/)) {
    const parts = block.match(/[^.!?…]+[.!?…]+["'»)\]]*|[^.!?…]+$/g);
    if (!parts) continue;
    let buf = "";
    for (let p of parts) {
      p = p.trim();
      if (!p) continue;
      buf = buf ? buf + " " + p : p;
      if (buf.length > 60 || /[.!?…]["'»)\]]?$/.test(p)) { out.push(buf); buf = ""; }
    }
    if (buf) out.push(buf);
  }
  // trocea frases demasiado largas (las voces se atragantan >~300 caracteres)
  const final = [];
  for (const s of out) {
    if (s.length <= 300) { final.push(s); continue; }
    for (let i = 0; i < s.length; i += 280) final.push(s.slice(i, i + 280));
  }
  return final.filter(s => s.trim());
}

/* ---------- voces ---------- */
function pickVoice(lang) {
  const vs = speechSynthesis.getVoices();
  const pref = lang === "es"
    ? [/^es[-_]ES/i, /^es[-_]MX/i, /^es[-_]US/i, /^es/i]
    : [/^en[-_]US/i, /^en[-_]GB/i, /^en/i];
  for (const re of pref) { const v = vs.find(v => re.test(v.lang)); if (v) return v; }
  return vs[0] || null;
}
speechSynthesis.onvoiceschanged = () => { if (S.playing) return; S.voice = pickVoice(S.listenLang); };

/* ---------- voz neural (Gemini TTS a través del servidor; respaldo: voz del navegador) ---------- */
function hashKey(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return "a" + h.toString(36);
}

let audioUrl = null;
function stopAudio() {
  if (S.audio) { try { S.audio.pause(); } catch {} S.audio = null; }
  if (audioUrl) { URL.revokeObjectURL(audioUrl); audioUrl = null; }
}
function stopAllSpeech() { speechSynthesis.cancel(); stopAudio(); }

async function neuralAudio(text) {
  const key = hashKey(S.neuralVoice + "|" + text);
  if (S.auCache.has(key)) { window.__ttsDbg && window.__ttsDbg.cacheHits++; return S.auCache.get(key); }
  try {
    const hit = await idb.get("au", key);
    if (hit) { S.auCache.set(key, hit); window.__ttsDbg && window.__ttsDbg.cacheHits++; return hit; }
  } catch {}
  const r = await fetch("/api/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice: S.neuralVoice })
  });
  if (r.status === 429) { const e = new Error("quota"); e.quota = true; throw e; }
  if (!r.ok) throw new Error("tts http " + r.status);
  const buf = await r.arrayBuffer();
  if (!buf.byteLength || buf.byteLength < 100) throw new Error("tts vacio");
  S.auCache.set(key, buf);
  try { await idb.put("au", key, buf); } catch {}
  window.__ttsDbg && window.__ttsDbg.apiCalls++;
  return buf;
}

function playNeural(buf, my) {
  stopAudio();
  audioUrl = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  const a = new Audio(audioUrl);
  S.audio = a;
  window.__ttsDbg && (window.__ttsDbg.lastBytes = buf.byteLength, window.__ttsDbg.lastEngine = "neural");
  try { a.preservesPitch = true; } catch {}
  a.playbackRate = S.rate;
  a.onended = () => { if (my !== S.utterEpoch || !S.playing) return; S.errStreak = 0; step(1); };
  a.onerror = () => {
    if (my !== S.utterEpoch || !S.playing) return;
    S.errStreak++;
    if (S.errStreak >= 3) { pause(); $("trStatus").textContent = "Falló la reproducción del audio neural."; return; }
    step(1);
  };
  const pr = a.play();
  if (pr && pr.catch) pr.catch(() => { /* el usuario tocará ▶ de nuevo */ });
  saveProgress();
}

/* ---------- traducción (Chrome Translator si existe; si no, MyMemory gratuito) ---------- */
async function translateText(text, from, to) {
  const key = from + "|" + to + "|" + text;
  if (S.trCache.has(key)) return S.trCache.get(key);
  try {
    const hit = await idb.get("tr", key);
    if (hit) { S.trCache.set(key, hit); return hit; }
  } catch {}
  let out = null;
  if ("Translator" in self) {
    try {
      const t = await self.Translator.create({ sourceLanguage: from, targetLanguage: to });
      out = await t.translate(text);
    } catch { out = null; }
  }
  if (!out) {
    const chunks = [];
    for (let i = 0; i < text.length; i += 450) chunks.push(text.slice(i, i + 450));
    const parts = [];
    for (const c of chunks) {
      const r = await fetch("https://api.mymemory.translated.net/get?q=" + encodeURIComponent(c) + "&langpair=" + from + "|" + to);
      if (!r.ok) throw new Error("traductor http " + r.status);
      const j = await r.json();
      const t = j && j.responseData && j.responseData.translatedText;
      if (!t) throw new Error("traductor sin respuesta");
      parts.push(t);
    }
    out = parts.join(" ");
  }
  S.trCache.set(key, out);
  try { await idb.put("tr", key, out); } catch {}
  return out;
}

/* ---------- motor de lectura ---------- */
function currentSentenceSrc() { return S.sentences[S.sentIdx] || ""; }

async function speakCurrent() {
  if (!S.playing) return;
  const src = currentSentenceSrc();
  if (!src) { finishChapter(); return; }
  renderSentence(src);
  let text = src;
  const from = S.book.lang;
  if (S.listenLang !== from) {
    $("trStatus").textContent = "Traduciendo…";
    try {
      text = await translateText(src, from, S.listenLang);
      $("trStatus").textContent = "";
    } catch (e) {
      $("trStatus").textContent = "No se pudo traducir (sin conexión o límite del traductor gratuito). Leyendo en el idioma original.";
      text = src;
    }
    if (!S.playing) return;
  }
  renderSentence(text);
  const my = ++S.utterEpoch;
  if (S.engine === "neural" && !S.neuralDown) {
    try {
      const buf = await neuralAudio(text);
      if (my !== S.utterEpoch || !S.playing) return;
      playNeural(buf, my);
      prefetchNeural(from);
      return;
    } catch (e) {
      if (my !== S.utterEpoch || !S.playing) return;
      S.neuralDown = true;
      $("trStatus").textContent = e && e.quota
        ? "La voz bonita llegó a su límite gratuito por hoy. Uso la voz del teléfono mientras tanto."
        : "La voz bonita no está disponible ahora (sin conexión o saturada). Uso la voz del teléfono.";
    }
  }
  window.__ttsDbg && (window.__ttsDbg.lastEngine = "browser");
  const v = S.voice && S.voice.lang.toLowerCase().startsWith(S.listenLang) ? S.voice : (S.voice = pickVoice(S.listenLang));
  const u = new SpeechSynthesisUtterance(text);
  if (v) u.voice = v;
  u.lang = S.listenLang === "es" ? (v ? v.lang : "es-ES") : (v ? v.lang : "en-US");
  u.rate = S.rate;
  u.onstart = () => { S.errStreak = 0; };
  u.onend = () => { if (my !== S.utterEpoch || !S.playing) return; S.errStreak = 0; step(1); };
  u.onerror = ev => {
    if (my !== S.utterEpoch || !S.playing) return;
    if (ev && (ev.error === "interrupted" || ev.error === "canceled")) return;
    S.errStreak++;
    if (S.errStreak >= 3) { pause(); $("trStatus").textContent = "La voz del navegador no esta disponible en este dispositivo o fallo la sintesis."; return; }
    step(1);
  };
  speechSynthesis.speak(u);
  saveProgress();
  // prefetch de la traducción siguiente para que suene seguido
  if (S.listenLang !== from && S.sentences[S.sentIdx + 1]) {
    translateText(S.sentences[S.sentIdx + 1], from, S.listenLang).catch(() => {});
  }
}

// prefetch neural: traduce (si hace falta) y genera el audio de la frase siguiente
function prefetchNeural(from) {
  if (S.engine !== "neural" || S.neuralDown) return;
  const nx = S.sentences[S.sentIdx + 1];
  if (!nx) return;
  (async () => {
    try {
      let t2 = nx;
      if (S.listenLang !== from) t2 = await translateText(nx, from, S.listenLang);
      await neuralAudio(t2);
    } catch {}
  })();
}

function step(delta) {
  S.utterEpoch++;
  const ni = S.sentIdx + delta;
  if (ni < 0) { S.sentIdx = 0; speakCurrent(); return; }
  if (ni >= S.sentences.length) { finishChapter(); return; }
  S.sentIdx = ni;
  stopAllSpeech();
  if (S.playing) speakCurrent(); else renderSentence(currentSentenceSrc());
  updateProgress();
  saveProgress();
}

function finishChapter() {
  if (S.chapterIdx + 1 < S.book.chapters.length) {
    loadChapter(S.chapterIdx + 1, 0);
    if (S.playing) speakCurrent();
  } else {
    pause();
    $("trStatus").textContent = "Fin del libro. ¡Enhorabuena!";
  }
}

function play() {
  S.playing = true;
  $("btnPlay").textContent = "⏸";
  updateMediaSession();
  // Chrome de escritorio pausa voces remotas tras ~15 s; mantenerla despierta
  if (!isAndroid && !S.chromeKeepAlive) {
    S.chromeKeepAlive = setInterval(() => {
      if (speechSynthesis.speaking && !speechSynthesis.paused) { speechSynthesis.pause(); speechSynthesis.resume(); }
    }, 10000);
  }
  speakCurrent();
}

function pause() {
  S.playing = false;
  stopAllSpeech();
  if (S.chromeKeepAlive) { clearInterval(S.chromeKeepAlive); S.chromeKeepAlive = null; }
  $("btnPlay").textContent = "▶";
  updateMediaSession();
  saveProgress();
}

function loadChapter(ci, si) {
  S.chapterIdx = Math.max(0, Math.min(ci, S.book.chapters.length - 1));
  S.sentences = splitSentences(S.book.chapters[S.chapterIdx].text);
  S.sentIdx = Math.max(0, Math.min(si || 0, S.sentences.length - 1));
  $("selChapter").value = String(S.chapterIdx);
  renderSentence(currentSentenceSrc());
  updateProgress();
}

function saveProgress() {
  if (!S.book) return;
  const m = S.meta.find(b => b.id === S.book.id);
  if (!m) return;
  m.progress = { c: S.chapterIdx, s: S.sentIdx, listenLang: S.listenLang };
  saveMeta(S.meta);
}

/* ---------- render ---------- */
function renderSentence(t) { $("sentenceBox").textContent = t || "—"; }

function updateProgress() {
  const total = S.book.chapters.length;
  const fracCh = S.sentences.length ? S.sentIdx / S.sentences.length : 0;
  const pct = Math.min(100, Math.round(((S.chapterIdx + fracCh) / total) * 100));
  $("progressBar").style.width = pct + "%";
  $("progressText").textContent = `Capítulo ${S.chapterIdx + 1} de ${total} · frase ${S.sentIdx + 1} de ${S.sentences.length} · ${pct}% del libro`;
}

function renderLibrary() {
  const list = $("libraryList");
  list.innerHTML = "";
  $("libraryEmpty").style.display = S.meta.length ? "none" : "block";
  for (const b of S.meta) {
    const div = document.createElement("div");
    div.className = "book";
    const pct = b.progress && b.progress.c != null ? Math.round(((b.progress.c) / Math.max(1, b.chapters)) * 100) : 0;
    div.innerHTML = `<div class="t">${esc(b.title)}</div>
      <div class="progress"><div class="progress-fill" style="width:${pct}%"></div></div>
      <div class="row" style="margin-top:10px">
        <button class="bigbtn primary" data-open="${b.id}" type="button">▶ ${b.progress && (b.progress.c || b.progress.s) ? "Continuar" : "Escuchar"}</button>
        <button class="iconbtn" data-del="${b.id}" type="button" aria-label="Eliminar">🗑</button>
      </div>`;
    list.appendChild(div);
  }
  list.querySelectorAll("[data-open]").forEach(b => b.onclick = () => openBook(b.dataset.open));
  list.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
    pause();
    await idb.del("books", b.dataset.del);
    S.meta = S.meta.filter(x => x.id !== b.dataset.del);
    saveMeta(S.meta); renderLibrary();
  });
}

function show(view) {
  for (const v of ["viewLibrary", "viewAdd", "viewPlayer"]) $(v).classList.toggle("hidden", v !== view);
}

async function openBook(id) {
  const m = S.meta.find(b => b.id === id);
  const book = await idb.get("books", id);
  if (!m || !book) return;
  pause();
  S.book = book;
  S.listenLang = (m.progress && m.progress.listenLang) || book.lang || "es";
  $("selListenLang").value = S.listenLang;
  S.voice = pickVoice(S.listenLang);
  $("bookTitle").textContent = book.title;
  const sel = $("selChapter");
  sel.innerHTML = book.chapters.map((c, i) => `<option value="${i}">${i + 1}. ${esc(c.title)}</option>`).join("");
  const p = m.progress || { c: 0, s: 0 };
  loadChapter(p.c || 0, p.s || 0);
  $("trStatus").textContent = "";
  show("viewPlayer");
}

/* ---------- importación ---------- */
async function addTextAsBook(title, text) {
  text = (text || "").replace(/\r/g, "").trim();
  if (text.length < 50) { $("addStatus").textContent = "El texto es muy corto para ser un libro."; return; }
  const chapters = splitChapters(text);
  if (!chapters.length) { $("addStatus").textContent = "No se encontró texto legible."; return; }
  const id = "b" + Date.now();
  const book = { id, title: title || "Sin título", lang: detectLang(text), chapters };
  await idb.put("books", id, book);
  S.meta.unshift({ id, title: book.title, addedAt: Date.now(), chapters: chapters.length, progress: { c: 0, s: 0, listenLang: book.lang } });
  saveMeta(S.meta);
  $("addStatus").textContent = `Guardado: ${chapters.length} capítulo(s), ${text.length.toLocaleString("es")} caracteres.`;
  renderLibrary();
  setTimeout(() => { show("viewLibrary"); $("addStatus").textContent = ""; }, 1200);
}

async function handleFile(f) {
  $("addStatus").textContent = "Leyendo archivo…";
  try {
    const name = f.name.toLowerCase();
    if (name.endsWith(".txt")) {
      await addTextAsBook(f.name.replace(/\.txt$/i, ""), await f.text());
    } else if (name.endsWith(".docx")) {
      if (!window.mammoth) throw new Error("sin mammoth");
      const r = await window.mammoth.extractRawText({ arrayBuffer: await f.arrayBuffer() });
      await addTextAsBook(f.name.replace(/\.docx$/i, ""), r.value);
    } else if (name.endsWith(".pdf")) {
      if (!window.pdfjsLib) throw new Error("sin pdfjs");
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";
      const pdf = await window.pdfjsLib.getDocument({ data: await f.arrayBuffer() }).promise;
      let out = "";
      for (let p = 1; p <= pdf.numPages; p++) {
        const page = await pdf.getPage(p);
        const tc = await page.getTextContent();
        out += tc.items.map(i => i.str).join(" ") + "\n\n";
        $("addStatus").textContent = `Leyendo PDF… página ${p} de ${pdf.numPages}`;
      }
      await addTextAsBook(f.name.replace(/\.pdf$/i, ""), out);
    } else {
      $("addStatus").textContent = "Formato no admitido. Usa TXT, DOCX o PDF.";
    }
  } catch (e) {
    $("addStatus").textContent = "No pude leer ese archivo. Prueba pegando el texto.";
  }
}

/* ---------- temporizador ---------- */
function armTimer(min) {
  if (S.timer) { clearTimeout(S.timer); S.timer = null; }
  if (min > 0) {
    S.timer = setTimeout(() => { pause(); $("selTimer").value = "0"; $("trStatus").textContent = "Temporizador: lectura en pausa. Buenas noches."; }, min * 60000);
    $("trStatus").textContent = `Temporizador: se pausará en ${min} min.`;
  }
}

/* ---------- media session (controles en pantalla de bloqueo; ayuda a seguir con pantalla apagada) ---------- */
function updateMediaSession() {
  if (!("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: S.book ? S.book.title : "VozFénix",
      artist: S.book ? S.book.chapters[S.chapterIdx].title : "",
      album: "VozFénix Audiolibros"
    });
    navigator.mediaSession.playbackState = S.playing ? "playing" : "paused";
    navigator.mediaSession.setActionHandler("play", play);
    navigator.mediaSession.setActionHandler("pause", pause);
    navigator.mediaSession.setActionHandler("previoustrack", () => step(-1));
    navigator.mediaSession.setActionHandler("nexttrack", () => step(1));
  } catch {}
}

/* ---------- tema ---------- */
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  $("btnTheme").textContent = t === "light" ? "☀️ Claro" : "🌙 Oscuro";
  localStorage.setItem("vozfenix_tema", t);
}

/* ---------- arranque ---------- */
(async function init() {
  await idb.open();
  applyTheme(localStorage.getItem("vozfenix_tema") || "dark");
  renderLibrary();

  $("btnTheme").onclick = () => applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
  $("btnAdd").onclick = () => show("viewAdd");
  $("btnAddCancel").onclick = () => show("viewLibrary");
  $("btnBack").onclick = () => { pause(); renderLibrary(); show("viewLibrary"); };
  $("fileInput").onchange = e => { if (e.target.files[0]) handleFile(e.target.files[0]); };
  $("btnPasteAdd").onclick = () => addTextAsBook($("pasteTitle").value.trim(), $("pasteText").value);
  $("btnPlay").onclick = () => (S.playing ? pause() : play());
  $("btnPrev").onclick = () => step(-1);
  $("btnNext").onclick = () => step(1);
  $("btnRate").onclick = () => {
    const rates = [0.75, 1, 1.25, 1.5, 2];
    S.rate = rates[(rates.indexOf(S.rate) + 1) % rates.length];
    $("btnRate").textContent = String(S.rate).replace(".", ",") + "×";
    if (S.audio) S.audio.playbackRate = S.rate;
    if (S.playing) { stopAllSpeech(); speakCurrent(); }
  };
  $("selTimer").onchange = e => armTimer(Number(e.target.value));
  $("selChapter").onchange = e => { stopAllSpeech(); loadChapter(Number(e.target.value), 0); if (S.playing) speakCurrent(); };
  $("selListenLang").onchange = e => {
    S.listenLang = e.target.value;
    S.voice = pickVoice(S.listenLang);
    if (S.playing) { stopAllSpeech(); speakCurrent(); }
    saveProgress();
  };

  // selector de voz neural + prueba
  const selV = $("selVoice");
  if (selV) {
    selV.value = S.engine === "browser" ? "phone" : S.neuralVoice;
    selV.onchange = () => {
      if (selV.value === "phone") {
        S.engine = "browser";
      } else {
        S.engine = "neural";
        S.neuralDown = false;
        S.neuralVoice = selV.value;
      }
      localStorage.setItem("vozfenix_voz", selV.value);
      if (S.playing) { stopAllSpeech(); speakCurrent(); }
    };
  }
  const btnVT = $("btnVoiceTest");
  if (btnVT) btnVT.onclick = async () => {
    const sample = S.listenLang === "es"
      ? "Hola, esta es la voz que leerá tus libros en voz alta."
      : "Hi, this is the voice that will read your books aloud.";
    btnVT.disabled = true;
    $("trStatus").textContent = "Generando muestra de voz…";
    try {
      if (S.engine === "neural") {
        const buf = await neuralAudio(sample);
        stopAudio();
        audioUrl = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
        const a = new Audio(audioUrl);
        S.audio = a;
        a.onended = stopAudio;
        const pr = a.play(); if (pr && pr.catch) pr.catch(() => {});
        $("trStatus").textContent = "";
      } else {
        const u = new SpeechSynthesisUtterance(sample);
        const v = pickVoice(S.listenLang);
        if (v) u.voice = v;
        u.lang = S.listenLang === "es" ? "es-ES" : "en-US";
        speechSynthesis.speak(u);
        $("trStatus").textContent = "";
      }
    } catch (e) {
      $("trStatus").textContent = e && e.quota
        ? "La voz bonita llegó a su límite gratuito por hoy. Prueba más tarde o usa la voz del teléfono."
        : "No se pudo generar la muestra ahora. Prueba de nuevo en un momento.";
    }
    btnVT.disabled = false;
  };

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  document.addEventListener("visibilitychange", () => { if (!document.hidden) renderSentence(currentSentenceSrc()); });
  window.__ttsDbg = { apiCalls: 0, cacheHits: 0, lastBytes: 0, lastEngine: null };
})();
