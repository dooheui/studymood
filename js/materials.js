/**
 * materials.js — 학습 자료 (공부 모드 3개 + 범위 선택 + 첨부 파일 + 검색)
 *
 * 공부 모드
 *   (A) lecture: 수업 자료 (data/lecture/, 로컬 또는 공개 허락 시)
 *   (B) files:   내가 첨부한 파일만
 *   (C) both:    수업 자료 + 첨부 파일
 *
 * 첨부 파일은 브라우저 안에서 텍스트를 추출하고 메모리(이 객체)에만 둔다. 저장·업로드하지 않는다.
 * 단, 글자를 읽을 수 없는 PDF는 사용자가 안내를 본 상태에서 Gemini로 보내 텍스트를 받는다 (D2-1).
 *
 * 검색: 페이지 단위 청크 + BM25 (단어 + 한글 2글자 조각, 설계 결정 D0-6)
 */
import {
  LECTURE_DATA_PUBLIC, RETRIEVAL, ATTACH, CHAT,
  PDFJS_URL, PDFJS_WORKER_URL, PDFLIB_URL, MAMMOTH_URL,
} from './config.js';
import { generate, getApiKey } from './gemini.js';
import { PDF_READ_SYSTEM, PDF_READ_SCHEMA, buildPdfReadPrompt } from './prompts.js';

export const MODES = {
  lecture: { label: '기본 모드', desc: '감성컴퓨팅 수업 자료로 공부' },
  files: { label: '내 파일 모드', desc: '내가 첨부한 파일 내용으로만 공부' },
  both: { label: '통합 모드', desc: '수업 자료 + 첨부 파일을 함께' },
};

const isLocalHost = () => ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

// ── 텍스트 품질 판정 (analysis/preprocess.py와 같은 규칙) ──
const GARBLED = /[ -ɏ⁄]/g;
export function isGarbledPage(text) {
  if (text.length < 20) return false;
  return (text.match(GARBLED)?.length ?? 0) / text.length >= ATTACH.GARBLED_CHAR_RATIO;
}
/** 페이지별 텍스트 → { needsAi, badPages, reason } */
export function assessPdfText(pages) {
  const n = Math.max(pages.length, 1);
  const garbled = pages.map(isGarbledPage);
  const avg = pages.reduce((s, t) => s + t.length, 0) / n;
  if (avg < ATTACH.MIN_AVG_CHARS_PER_PAGE) {
    return { needsAi: true, badPages: pages.map((_, i) => i), reason: '글자 정보가 없는 이미지 PDF' };
  }
  const bad = pages.map((t, i) => (garbled[i] || t.trim().length < 5 ? i : -1)).filter((i) => i >= 0);
  if (garbled.filter(Boolean).length / n >= ATTACH.BAD_PAGE_RATIO) {
    return { needsAi: true, badPages: bad, reason: '글자가 깨진 PDF' };
  }
  return { needsAi: false, badPages: garbled.map((g, i) => (g ? i : -1)).filter((i) => i >= 0), reason: '' };
}

// ── 외부 라이브러리 (필요할 때 한 번만 불러옴) ─────────────
let pdfjsP, pdflibP, mammothP;
function loadPdfjs() {
  pdfjsP ??= import(PDFJS_URL).then((m) => {
    m.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
    return m;
  });
  return pdfjsP;
}
const loadPdfLib = () => (pdflibP ??= import(PDFLIB_URL));
function loadMammoth() {
  mammothP ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = MAMMOTH_URL;
    s.onload = () => resolve(window.mammoth);
    s.onerror = () => reject(new Error('DOCX 처리 라이브러리를 불러오지 못했어요.'));
    document.head.appendChild(s);
  });
  return mammothP;
}

// ── 텍스트 정리·나누기 ───────────────────────────────────
function cleanText(t) {
  return t.normalize('NFKC').replace(/[​﻿]/g, '').replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n').trim();
}

/** 쪽 개념이 없는 글(TXT·MD·DOCX)을 문단 기준으로 '부분'으로 나눈다 */
function splitIntoParts(text) {
  const paras = text.split(/\n+/);
  const parts = [];
  let cur = '';
  for (const p of paras) {
    if (cur && (cur.length + p.length) > RETRIEVAL.CHUNK_MAX_CHARS) { parts.push(cur); cur = ''; }
    cur += (cur ? '\n' : '') + p;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((t, i) => ({ page: i + 1, text: t }));
}

/** 긴 페이지를 CHUNK_MAX_CHARS 이하 조각으로 */
function splitLong(text) {
  if (text.length <= RETRIEVAL.CHUNK_MAX_CHARS) return [text];
  const out = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if (cur && cur.length + line.length > RETRIEVAL.CHUNK_MAX_CHARS) { out.push(cur); cur = ''; }
    cur += (cur ? '\n' : '') + line;
    while (cur.length > RETRIEVAL.CHUNK_MAX_CHARS) {      // 줄 하나가 아주 긴 경우
      out.push(cur.slice(0, RETRIEVAL.CHUNK_MAX_CHARS));
      cur = cur.slice(RETRIEVAL.CHUNK_MAX_CHARS);
    }
  }
  if (cur) out.push(cur);
  return out;
}

// ── BM25 ─────────────────────────────────────────────────
/** 영문·숫자 단어 + 한글은 2글자 조각(띄어쓰기가 사라진 OCR 텍스트·조사 대응) */
export function tokenize(s) {
  const out = [];
  for (const w of s.toLowerCase().match(/[a-z0-9]+|[가-힣]+/g) ?? []) {
    if (/^[a-z0-9]/.test(w)) { if (w.length >= 2) out.push(w); continue; }
    if (w.length === 1) continue;
    for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2));
  }
  return out;
}

class BM25 {
  constructor(chunks) {
    this.chunks = chunks;
    this.docs = chunks.map((c) => {
      const tf = new Map();
      const toks = tokenize(`${c.text}\n${c.alt ?? ''}`);
      for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
      return { tf, len: toks.length };
    });
    this.avgLen = this.docs.reduce((s, d) => s + d.len, 0) / Math.max(1, this.docs.length);
    this.df = new Map();
    for (const d of this.docs) for (const t of d.tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
  }

  search(query, k) {
    const q = [...new Set(tokenize(query))];
    const N = this.docs.length;
    const { BM25_K1: k1, BM25_B: b } = RETRIEVAL;
    const scored = this.docs.map((d, i) => {
      let s = 0;
      for (const t of q) {
        const f = d.tf.get(t);
        if (!f) continue;
        const df = this.df.get(t);
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.len / this.avgLen));
      }
      return { i, s };
    }).filter((x) => x.s > 0).sort((a, b2) => b2.s - a.s);
    return scored.slice(0, k).map((x) => ({ chunk: this.chunks[x.i], score: x.s }));
  }
}

// ── 자료 저장소 ──────────────────────────────────────────
export class MaterialStore extends EventTarget {
  constructor() {
    super();
    this.mode = 'files';
    this.lecture = { available: false, reason: '', docs: [] };   // docs: index.json의 documents
    this.lectureCache = new Map();          // id → 페이지 JSON (불러온 것만)
    this.selected = new Set();              // 선택한 수업 자료 id
    this.files = [];                        // 첨부 파일 (메모리에만)
    this.usedChunks = new Map();            // 청크 id → 마지막으로 퀴즈 근거로 쓴 시각 (다양하게 출제하려고)
    this._fileSeq = 0;
    this._bm25 = null;
    this._bm25Key = '';
  }

  changed() {
    this._bm25 = null;
    this.dispatchEvent(new Event('change'));
  }

  /** 수업 자료 목록 불러오기
   *  [D12-5] data/lecture(저작권 자료, 로컬 전용) + data/public(교수님 공개용 시험뱅크, 배포판에도 포함)
   */
  async init() {
    const full = LECTURE_DATA_PUBLIC || isLocalHost();
    const load = async (dir) => {
      try {
        const res = await fetch(`data/${dir}/index.json`, { cache: 'no-cache' });
        if (!res.ok) return [];
        const idx = await res.json();
        return (idx.documents ?? []).filter((d) => !d.status || d.status === 'ok').map((d) => ({ ...d, dir }));
      } catch { return []; }
    };
    const docs = [...(full ? await load('lecture') : []), ...(await load('public'))];
    const reason = docs.length ? (full ? '' : 'deploy-public') : (full ? 'missing' : 'deploy');
    this.lecture = { available: docs.length > 0, reason, docs };
    if (this.lecture.available) {
      this.mode = 'lecture';
      this.lecture.docs.forEach((d) => this.selected.add(d.id));
    }
    this.changed();
  }

  setMode(mode) { this.mode = mode; this.changed(); }
  get usesLecture() { return this.lecture.available && (this.mode === 'lecture' || this.mode === 'both'); }
  get usesFiles() { return this.mode === 'files' || this.mode === 'both'; }

  toggleDoc(id, on) { on ? this.selected.add(id) : this.selected.delete(id); this.changed(); }
  setDocs(ids, on) { ids.forEach((id) => (on ? this.selected.add(id) : this.selected.delete(id))); this.changed(); }

  /** 현재 범위가 퀴즈를 만들 수 있는 상태인지 */
  readiness() {
    const lectureOk = this.usesLecture && this.selected.size > 0;
    const readyFiles = this.files.filter((f) => f.pages.some((p) => p.text.trim()));
    const busy = this.files.some((f) => f.status === 'reading' || f.status === 'ai');
    if (this.mode === 'lecture') return lectureOk ? { ok: true } : { ok: false, why: '공부할 수업 자료를 하나 이상 골라 주세요.' };
    if (this.mode === 'files') {
      if (readyFiles.length) return { ok: true, busy };
      return { ok: false, why: busy ? '파일을 읽는 중이에요…' : '공부할 파일을 첨부해 주세요.' };
    }
    if (lectureOk || readyFiles.length) return { ok: true, busy };
    return { ok: false, why: '수업 자료를 고르거나 파일을 첨부해 주세요.' };
  }

  // ── 첨부 파일 ──
  async addFiles(fileList) {
    for (const file of fileList) {
      const ext = file.name.split('.').pop().toLowerCase();
      const entry = {
        id: `f${++this._fileSeq}`, name: displayName(file.name), ext, size: file.size,
        status: 'reading', message: '읽는 중…', method: 'text', pages: [], abort: new AbortController(),
      };
      if (!['pdf', 'txt', 'md', 'docx'].includes(ext)) {
        Object.assign(entry, { status: 'error', message: 'PDF, TXT, MD, DOCX 파일만 쓸 수 있어요.' });
      } else if (file.size > ATTACH.MAX_FILE_MB * 1024 * 1024) {
        Object.assign(entry, { status: 'error', message: `파일이 너무 커요 (최대 ${ATTACH.MAX_FILE_MB}MB).` });
      }
      this.files.push(entry);
      this.changed();
      if (entry.status === 'reading') this.extract(entry, file);   // 기다리지 않고 여러 파일을 동시에
    }
  }

  removeFile(id) {
    const f = this.files.find((x) => x.id === id);
    f?.abort.abort();
    this.files = this.files.filter((x) => x.id !== id);
    this.changed();
  }

  update(entry, patch) { Object.assign(entry, patch); this.changed(); }

  async extract(entry, file) {
    try {
      if (entry.ext === 'txt' || entry.ext === 'md') {
        const pages = splitIntoParts(cleanText(await file.text()));
        this.update(entry, { status: 'ready', pages, unit: '부분', message: `${pages.length}개 부분` });
      } else if (entry.ext === 'docx') {
        const mammoth = await loadMammoth();
        const { value } = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
        const pages = splitIntoParts(cleanText(value));
        this.update(entry, { status: 'ready', pages, unit: '부분', message: `${pages.length}개 부분` });
      } else {
        await this.extractPdf(entry, file);
      }
    } catch (e) {
      if (entry.abort.signal.aborted) return;
      console.error(e);
      this.update(entry, { status: 'error', message: `읽지 못했어요: ${e.message ?? e}` });
    }
  }

  async extractPdf(entry, file) {
    const pdfjs = await loadPdfjs();
    const buf = await file.arrayBuffer();
    // pdf.js는 넘긴 버퍼를 워커로 옮겨(transfer) 비워 버리므로 복사본을 준다 (원본은 AI 경로에서 다시 씀)
    const task = pdfjs.getDocument({ data: new Uint8Array(buf.slice(0)) });
    const texts = [];
    try {
      const pdf = await task.promise;
      for (let i = 1; i <= pdf.numPages; i++) {
        if (entry.abort.signal.aborted) return;
        const page = await pdf.getPage(i);
        const tc = await page.getTextContent();
        texts.push(cleanText(tc.items.map((it) => (it.str ?? '') + (it.hasEOL ? '\n' : ' ')).join('')));
        page.cleanup?.();
        if (i % 10 === 0) this.update(entry, { message: `글자 추출 중 ${i}/${pdf.numPages}쪽` });
      }
    } finally {
      await task.destroy?.();   // pdf.js 6부터는 문서가 아니라 로딩 작업(task)을 닫는다
    }

    const q = assessPdfText(texts);
    // 깨진 쪽은 일단 비워 둔다 (검색 오염 방지)
    const pages = texts.map((t, i) => ({ page: i + 1, text: q.badPages.includes(i) ? '' : t }));
    entry.unit = '쪽';
    entry.totalPages = texts.length;

    if (!q.needsAi) {
      const note = q.badPages.length ? ` (깨진 ${q.badPages.length}쪽 제외)` : '';
      this.update(entry, { status: 'ready', pages, message: `${texts.length}쪽${note}` });
      return;
    }
    entry.pages = pages;
    entry.aiReason = q.reason;
    entry.aiPages = q.badPages;
    entry.buffer = buf;   // AI로 읽을 때 필요 (메모리에만, 다 읽으면 지움)
    if (!getApiKey()) {
      this.update(entry, {
        status: 'needs-key',
        message: `${q.reason}라 바로 읽을 수 없어요. API 키를 입력하면 AI로 읽어 올 수 있어요.`,
      });
      return;
    }
    await this.readWithAi(entry);
  }

  /** 글자를 읽을 수 없는 PDF → 문제 쪽만 잘라 Gemini로 보내 페이지별 텍스트를 받는다 */
  async readWithAi(entry) {
    const { PDFDocument } = await loadPdfLib();
    const src = await PDFDocument.load(entry.buffer, { ignoreEncryption: true });
    const targets = entry.aiPages;
    const per = ATTACH.AI_PAGES_PER_REQUEST;
    let done = 0;
    this.update(entry, {
      status: 'ai', method: 'ai',
      message: `이 PDF는 글자를 바로 읽을 수 없어 AI로 읽어 올게요 (0/${targets.length}쪽)`,
    });
    try {
      for (let s = 0; s < targets.length; s += per) {
        if (entry.abort.signal.aborted) return;
        const batch = targets.slice(s, s + per);
        const out = await PDFDocument.create();
        const copied = await out.copyPages(src, batch);
        copied.forEach((p) => out.addPage(p));
        const data = await bytesToBase64(await out.save());
        const { json } = await generate('pdf', {
          system: PDF_READ_SYSTEM,
          parts: [{ inlineData: { mimeType: 'application/pdf', data } }, { text: buildPdfReadPrompt(batch.length) }],
          schema: PDF_READ_SCHEMA,
          maxOutputTokens: 16384,
          signal: entry.abort.signal,
        });
        for (const p of json.pages ?? []) {
          const idx = batch[(p.page ?? 0) - 1];
          if (idx != null) entry.pages[idx].text = cleanText(String(p.text ?? ''));
        }
        done += batch.length;
        this.update(entry, { message: `AI로 읽는 중 ${done}/${targets.length}쪽` });
      }
      this.update(entry, { status: 'ready', message: `${entry.totalPages}쪽 (AI로 ${targets.length}쪽 읽음)` });
    } catch (e) {
      if (entry.abort.signal.aborted) return;
      const got = entry.pages.filter((p) => p.text.trim()).length;
      this.update(entry, {
        status: got ? 'ready' : 'error',
        message: got ? `일부만 읽었어요 (${got}/${entry.totalPages}쪽): ${e.message}` : `AI로 읽지 못했어요: ${e.message}`,
      });
    } finally {
      delete entry.buffer;
    }
  }

  /** API 키를 나중에 넣은 경우 대기 중인 PDF를 AI로 읽기 */
  retryAi(id) {
    const f = this.files.find((x) => x.id === id);
    if (f?.buffer && getApiKey()) this.readWithAi(f);
  }

  // ── 범위 안의 청크 ──
  async loadLectureDoc(id) {
    if (this.lectureCache.has(id)) return this.lectureCache.get(id);
    const dir = this.lecture.docs.find((d) => d.id === id)?.dir ?? 'lecture';
    const res = await fetch(`data/${dir}/${id}.json`);
    if (!res.ok) throw new Error(`수업 자료 ${id}를 불러오지 못했어요.`);
    const doc = await res.json();
    this.lectureCache.set(id, doc);
    return doc;
  }

  async getChunks() {
    const chunks = [];
    if (this.usesLecture) {
      const ids = [...this.selected];
      const docs = await Promise.all(ids.map((id) => this.loadLectureDoc(id)));
      for (const d of docs) {
        const title = d.week ? `${d.week}주차 ${d.title}` : `참고 · ${d.title}`;
        for (const p of d.pages) {
          splitLong(p.text).forEach((t, j, arr) => chunks.push({
            key: `${d.id}#${p.page}#${j}`, source: 'lecture', file: d.file, title, page: p.page,
            label: `${title} · ${p.page}쪽`, text: t, alt: arr.length === 1 ? p.alt : undefined,
          }));
        }
      }
    }
    if (this.usesFiles) {
      for (const f of this.files.filter((x) => x.pages.length)) {
        for (const p of f.pages) {
          splitLong(p.text).forEach((t, j) => chunks.push({
            key: `${f.id}#${p.page}#${j}`, source: 'file', file: f.name, title: f.name, page: p.page,
            label: `${f.name} · ${p.page}${f.unit === '부분' ? '번째 부분' : '쪽'}`, text: t,
          }));
        }
      }
    }
    return chunks.filter((c) => c.text.trim().length >= RETRIEVAL.CHUNK_MIN_CHARS);
  }

  /**
   * 퀴즈 근거로 쓸 청크 고르기
   * - 주제가 있으면 BM25 상위
   * - 없으면 범위 전체에서 고르게 (자료별로 돌아가며, 최근에 쓴 조각은 뒤로)
   * 결과는 [C1], [C2]… id를 붙여 돌려준다.
   */
  async pickContext(topic = '') {
    const all = await this.getChunks();
    if (!all.length) throw new Error('범위 안에 읽을 수 있는 자료가 없어요.');
    const key = all.length + ':' + all[0].key + ':' + all.at(-1).key;
    if (!this._bm25 || this._bm25Key !== key) { this._bm25 = new BM25(all); this._bm25Key = key; }

    let ordered;
    if (topic.trim()) {
      ordered = this._bm25.search(topic, RETRIEVAL.TOP_K * 3).map((r) => r.chunk);
      if (!ordered.length) ordered = shuffle(all);   // 주제와 맞는 조각이 없으면 전체에서
    } else {
      // 자료(파일)별로 섞은 뒤 번갈아 뽑아 여러 자료가 고르게 들어가게 한다
      const byDoc = new Map();
      for (const c of shuffle(all)) {
        if (!byDoc.has(c.file)) byDoc.set(c.file, []);
        byDoc.get(c.file).push(c);
      }
      for (const list of byDoc.values()) list.sort((a, b) => (this.usedChunks.get(a.key) ?? 0) - (this.usedChunks.get(b.key) ?? 0));
      const lists = shuffle([...byDoc.values()]);
      ordered = [];
      for (let i = 0; ordered.length < all.length; i++) {
        let added = false;
        for (const l of lists) if (l[i]) { ordered.push(l[i]); added = true; }
        if (!added) break;
      }
    }
    // 최근에 쓴 조각은 뒤로 (주제 검색 순위는 크게 흔들지 않게 안정 정렬)
    ordered = ordered.map((c, i) => ({ c, i, used: this.usedChunks.has(c.key) ? 1 : 0 }))
      .sort((a, b) => a.used - b.used || a.i - b.i).map((x) => x.c);

    const picked = [];
    let budget = RETRIEVAL.CONTEXT_MAX_CHARS;
    for (const c of ordered) {
      if (picked.length >= RETRIEVAL.TOP_K) break;
      let alt = c.alt;
      let cost = c.text.length + (alt?.length ?? 0);
      if (cost > budget && alt) { alt = undefined; cost = c.text.length; }   // 예산이 모자라면 보조 판독부터 뺀다
      if (cost > budget) continue;
      budget -= cost;
      picked.push({ ...c, alt, id: `C${picked.length + 1}` });
    }
    const now = Date.now();
    picked.forEach((c) => this.usedChunks.set(c.key, now));
    return picked;
  }

  /**
   * 튜터 질문에 맞는 자료 조각 (Phase 3)
   * pickContext와 달리 "최근에 쓴 조각" 기록을 바꾸지 않는다 → 퀴즈 출제의 다양성에 영향 없음.
   * 범위가 준비되지 않았으면 빈 배열(튜터는 일반 지식으로 답하고 그렇게 밝힌다).
   */
  async searchContext(query, { k = CHAT.CONTEXT_CHUNKS, maxChars = CHAT.CONTEXT_MAX_CHARS } = {}) {
    if (!query.trim() || !this.readiness().ok) return [];
    let all;
    try { all = await this.getChunks(); } catch { return []; }
    if (!all.length) return [];
    const key = all.length + ':' + all[0].key + ':' + all.at(-1).key;
    if (!this._bm25 || this._bm25Key !== key) { this._bm25 = new BM25(all); this._bm25Key = key; }
    const picked = [];
    let budget = maxChars;
    for (const { chunk: c } of this._bm25.search(query, k * 3)) {
      if (picked.length >= k) break;
      let alt = c.alt;
      let cost = c.text.length + (alt?.length ?? 0);
      if (cost > budget && alt) { alt = undefined; cost = c.text.length; }
      if (cost > budget) continue;
      budget -= cost;
      picked.push({ ...c, alt, id: `C${picked.length + 1}` });
    }
    return picked;
  }

  /** 문제 출처 표시용 */
  describeScope() {
    const parts = [];
    if (this.usesLecture) parts.push(`수업 자료 ${this.selected.size}개`);
    if (this.usesFiles) parts.push(`첨부 파일 ${this.files.filter((f) => f.status === 'ready').length}개`);
    return parts.join(' + ');
  }
}

/** 'a+b#Uac10.pdf' 같은 깨진 파일 이름을 보기 좋게 (Phase 0의 decode_name과 같은 규칙) */
export function displayName(name) {
  return name.replace(/#U([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\+/g, ' ').normalize('NFC').replace(/\s+/g, ' ').trim();
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function bytesToBase64(bytes) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([bytes], { type: 'application/pdf' }));
  });
}
