/**
 * gemini.js — Gemini API 호출 (REST, 브라우저에서 직접)
 *
 * - API 키는 코드에 넣지 않는다. 사용자가 입력하고 sessionStorage(기본) 또는 localStorage(기억하기)에 둔다.
 * - 작업별로 모델 등급을 나눈다: main(퀴즈·튜터·PDF·회고) / light(짧고 잦은 작업)
 * - 429(사용량 제한): 잠깐 기다린 뒤 딱 한 번 재시도한다.
 *   main 모델이 429면 재시도는 light 모델로 하고, 이번 세션 동안 light를 쓴다 (설계 결정 D2-3).
 * - 5xx(서버 혼잡·내부 오류): 2초 뒤 같은 모델로 한 번, 그래도 안 되면 이번 요청만 light 모델로 한 번 (D6-1).
 * - ?debug=1이면 Gemini 원본 오류(status·message)를 콘솔에 남긴다.
 *
 * 프라이버시: 이 파일이 보내는 것은 텍스트(프롬프트·감정 숫자)와, 사용자가 첨부한 PDF(AI로 읽기 경로)뿐이다.
 *            웹캠 영상·이미지는 보내지 않는다.
 */
import { GEMINI } from './config.js';
import { toast } from './ui.js';

const DEBUG = new URLSearchParams(location.search).get('debug') === '1';

// ── API 키 저장 ──────────────────────────────────────────
export function getApiKey() {
  return sessionStorage.getItem(GEMINI.KEY_STORAGE) || localStorage.getItem(GEMINI.KEY_STORAGE) || '';
}
export function isKeyRemembered() {
  return !!localStorage.getItem(GEMINI.KEY_STORAGE);
}
export function setApiKey(key, remember) {
  key = key.trim();
  clearApiKey();
  if (!key) return;
  (remember ? localStorage : sessionStorage).setItem(GEMINI.KEY_STORAGE, key);
  notifyKeyChange();
}
export function clearApiKey() {
  sessionStorage.removeItem(GEMINI.KEY_STORAGE);
  localStorage.removeItem(GEMINI.KEY_STORAGE);
  notifyKeyChange();
}
export const keyEvents = new EventTarget();
function notifyKeyChange() {
  keyEvents.dispatchEvent(new CustomEvent('change', { detail: { hasKey: !!getApiKey() } }));
}

// ── 모델 설정 (비밀 정보가 아니므로 localStorage) ─────────
export function getModels() {
  try {
    const saved = JSON.parse(localStorage.getItem(GEMINI.MODEL_STORAGE) || '{}');
    return { ...GEMINI.DEFAULT_MODELS, ...saved };
  } catch { return { ...GEMINI.DEFAULT_MODELS }; }
}
export function setModels({ main, light }) {
  const m = {};
  if (main?.trim()) m.main = main.trim();
  if (light?.trim()) m.light = light.trim();
  localStorage.setItem(GEMINI.MODEL_STORAGE, JSON.stringify(m));
}
export function resetModels() { localStorage.removeItem(GEMINI.MODEL_STORAGE); }

// 429 때문에 main 대신 light를 쓰는 중인지 (이번 세션만, 새로고침하면 원래대로)
let fallbackToLight = false;
export function isFallbackActive() { return fallbackToLight; }
export function resetFallback() { fallbackToLight = false; }

/** 작업에 쓸 실제 모델 이름 */
export function modelFor(task) {
  const t = GEMINI.TASKS[task] ?? GEMINI.TASKS.chat;
  const models = getModels();
  if (t.tier === 'main' && fallbackToLight) return models.light;
  return models[t.tier];
}

// ── 오류 ─────────────────────────────────────────────────
export class GeminiError extends Error {
  constructor(message, { status = 0, kind = 'unknown', detail = '', retryAfterMs = null, apiStatus = '', model = '' } = {}) {
    super(message);
    this.status = status;
    this.apiStatus = apiStatus;  // 서버가 준 상태 이름 (UNAVAILABLE, INTERNAL, RESOURCE_EXHAUSTED …)
    this.model = model;
    this.kind = kind;            // 'no-key' | 'bad-key' | 'forbidden' | 'model' | 'quota' | 'server' | 'network' | 'timeout' | 'blocked' | 'format' | 'bad-request'
    this.detail = detail;        // 서버가 준 원문 메시지 (개발자 확인용)
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryDelay(body, headers) {
  const h = headers?.get?.('retry-after');
  if (h && !Number.isNaN(Number(h))) return Number(h) * 1000;
  const details = body?.error?.details;
  if (Array.isArray(details)) {
    for (const d of details) {
      const m = /^(\d+(?:\.\d+)?)s$/.exec(d?.retryDelay ?? '');
      if (m) return Number(m[1]) * 1000;
    }
  }
  return null;
}

/** HTTP 응답 → 한국어 오류 */
function toGeminiError(status, body, headers, model) {
  const msg = body?.error?.message ?? '';
  const st = String(body?.error?.status ?? body?.error?.code ?? '');
  const retryAfterMs = parseRetryDelay(body, headers);
  if (status === 401 || /API key not valid|API_KEY_INVALID|invalid api key/i.test(msg + st)) {
    return new GeminiError('API 키가 올바르지 않아요. 키를 다시 복사해 붙여 넣어 주세요.', { status, kind: 'bad-key', detail: msg });
  }
  if (status === 403) {
    const why = /leak/i.test(msg) ? '유출된 키로 신고되어 차단됐어요. 새 키를 발급해 주세요.'
      : /verif/i.test(msg + st) ? 'Google 계정 인증이 필요해요. AI Studio에서 안내를 확인해 주세요.'
      : '이 키로는 사용할 권한이 없어요. (차단·결제·지역 제한 등)';
    return new GeminiError(why, { status, kind: 'forbidden', detail: msg });
  }
  if (status === 404) {
    return new GeminiError(`모델을 찾을 수 없어요: ${model}. 설정에서 모델 이름을 확인해 주세요.`, { status, kind: 'model', detail: msg });
  }
  if (status === 402) {
    return new GeminiError('선불 크레딧이 모두 소진됐어요. AI Studio에서 결제 상태를 확인해 주세요.', { status, kind: 'forbidden', detail: msg });
  }
  if (status === 429) {
    return new GeminiError('사용량 한도를 넘었어요 (무료 등급의 분당·일일 한도). 잠시 후 다시 시도해 주세요.',
      { status, kind: 'quota', detail: msg, retryAfterMs });
  }
  if (status >= 500) {
    const why = status === 503 ? `Gemini 서버가 지금 혼잡해요 (503 ${st || 'UNAVAILABLE'}, 모델 ${model}). 사용자가 몰릴 때 잠깐 생기는 문제라 API 키나 설정이 잘못된 것은 아니에요.`
      : status === 504 ? `서버 응답 시간이 초과됐어요 (504, 모델 ${model}). 요청이 크면 생길 수 있어요.`
      : `Gemini 서버 내부 오류예요 (${status} ${st}, 모델 ${model}). 잠시 뒤에 다시 시도하면 대부분 해결돼요.`;
    return new GeminiError(why, { status, kind: 'server', detail: msg, retryAfterMs, apiStatus: st });
  }
  return new GeminiError(`요청이 거절됐어요 (${status}). ${msg.slice(0, 120)}`, { status, kind: 'bad-request', detail: msg });
}

// ── 요청 형식 자동 맞춤 ──────────────────────────────────
// 공식 문서에서 정확한 필드 이름을 확인하지 못한 부분이 있어(D2-2), 400이 나면 한 단계씩 낮춰 다시 보낸다.
// 한 번 알게 된 사실은 기억해서 다음 요청부터 바로 맞는 형식을 쓴다.
const caps = {
  schemaField: 'responseJsonSchema',  // → 'responseSchema' → null(스키마 없이 JSON만)
  thinking: true,
};

function toOpenApiSchema(s) {
  // responseSchema(OpenAPI 부분집합)는 type을 대문자로 쓴다
  if (Array.isArray(s)) return s.map(toOpenApiSchema);
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'additionalProperties') continue;
    out[k] = k === 'type' && typeof v === 'string' ? v.toUpperCase() : toOpenApiSchema(v);
  }
  return out;
}

function buildBody({ system, parts, contents, schema, thinking, maxOutputTokens }) {
  const generationConfig = {};
  if (schema) {
    generationConfig.responseMimeType = 'application/json';
    if (caps.schemaField === 'responseJsonSchema') generationConfig.responseJsonSchema = schema;
    else if (caps.schemaField === 'responseSchema') generationConfig.responseSchema = toOpenApiSchema(schema);
  }
  if (thinking && caps.thinking) generationConfig.thinkingConfig = { thinkingLevel: thinking };
  if (maxOutputTokens) generationConfig.maxOutputTokens = maxOutputTokens;
  // temperature는 보내지 않는다: Gemini 3.6 Flash 이후에는 무시되고 앞으로 400이 된다고 공식 문서에 나와 있음
  // contents가 있으면 여러 턴 대화(튜터 챗봇), 없으면 사용자 턴 하나
  const body = { contents: contents ?? [{ role: 'user', parts }], generationConfig };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  return body;
}

/** 400 원인이 우리가 고칠 수 있는 형식 문제면 caps를 낮추고 true */
function downgradeFor(err) {
  const m = err.detail || '';
  if (/thinking/i.test(m) && caps.thinking) { caps.thinking = false; return true; }
  if (/response_?json_?schema|responseJsonSchema/i.test(m) && caps.schemaField === 'responseJsonSchema') {
    caps.schemaField = 'responseSchema'; return true;
  }
  if (/response_?schema|schema/i.test(m) && caps.schemaField) { caps.schemaField = null; return true; }
  return false;
}

// ── 응답 처리 ────────────────────────────────────────────
function extractText(data) {
  const cand = data?.candidates?.[0];
  if (!cand) {
    const reason = data?.promptFeedback?.blockReason;
    throw new GeminiError(reason ? '안전 정책 때문에 요청이 차단됐어요.' : '빈 응답을 받았어요.', { kind: 'blocked', detail: reason ?? '' });
  }
  const text = (cand.content?.parts ?? []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
  if (!text) {
    const r = cand.finishReason;
    if (r === 'SAFETY' || r === 'PROHIBITED_CONTENT') throw new GeminiError('안전 정책 때문에 답변이 차단됐어요.', { kind: 'blocked', detail: r });
    if (r === 'MAX_TOKENS') throw new GeminiError('답변이 너무 길어 중간에 잘렸어요.', { kind: 'format', detail: r });
    throw new GeminiError('빈 응답을 받았어요.', { kind: 'format', detail: r ?? '' });
  }
  return text;
}

/** ```json 울타리나 앞뒤 설명이 붙어 와도 JSON만 꺼낸다 */
export function parseJsonLoose(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const src = (fenced ? fenced[1] : text).trim();
  try { return JSON.parse(src); } catch { /* 아래에서 한 번 더 */ }
  const start = src.search(/[[{]/);
  const end = Math.max(src.lastIndexOf('}'), src.lastIndexOf(']'));
  if (start >= 0 && end > start) {
    try { return JSON.parse(src.slice(start, end + 1)); } catch { /* fallthrough */ }
  }
  throw new GeminiError('AI 응답 형식이 올바르지 않아요. 다시 시도해 주세요.', { kind: 'format', detail: text.slice(0, 200) });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 요청 한 번 (재시도 없음) */
async function callOnce(model, body, { signal } = {}) {
  const key = getApiKey();
  if (!key) throw new GeminiError('API 키를 먼저 입력해 주세요.', { kind: 'no-key' });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort('timeout'), GEMINI.TIMEOUT_MS);
  signal?.addEventListener('abort', () => ctrl.abort('cancel'));
  let res;
  try {
    res = await fetch(`${GEMINI.API_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      // 키는 URL(?key=)이 아니라 헤더로 보낸다 → 주소 기록·로그에 남지 않음
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    if (ctrl.signal.aborted) {
      throw ctrl.signal.reason === 'cancel'
        ? new GeminiError('요청을 취소했어요.', { kind: 'cancel' })
        : new GeminiError('응답이 너무 오래 걸려요. 잠시 후 다시 시도해 주세요.', { kind: 'timeout' });
    }
    throw new GeminiError('Gemini 서버에 연결하지 못했어요. 인터넷 연결이나 광고 차단 확장 프로그램을 확인해 주세요.',
      { kind: 'network', detail: String(e) });
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // 디버그: 원본 오류를 그대로 남긴다 (키·프롬프트는 남기지 않음)
    if (DEBUG) console.warn(`[Gemini] ${model} → HTTP ${res.status}`, { status: data?.error?.status, code: data?.error?.code, message: data?.error?.message, details: data?.error?.details });
    const err = toGeminiError(res.status, data, res.headers, model);
    err.model = model;
    throw err;
  }
  return data;
}

/**
 * Gemini에 요청한다.
 * @param {string} task  config.GEMINI.TASKS의 키 (quiz, chat, pdf, retro, textAffect)
 * @param {object} o     { system, prompt | parts | contents, schema, maxOutputTokens, signal, noRetry }
 *                        noRetry: 429·5xx에서 기다렸다 다시 보내지 않고 바로 실패 (퀴즈 피드백처럼 대신할 문장이 있을 때)
 *                        tier: 'light'면 작업 등급과 상관없이 가벼운 모델로 보낸다 (사용자가 "가벼운 모델로 시도"를 눌렀을 때)
 * @returns {Promise<{text, json, model, fellBack}>}
 */
export async function generate(task, o) {
  const thinking = GEMINI.TASKS[task]?.thinking;
  const parts = o.contents ? null : (o.parts ?? [{ text: o.prompt }]);
  let model = o.tier ? getModels()[o.tier] : modelFor(task);
  let fellBack = false;
  let retried = false;
  let serverTries = 0;
  let formatTries = 0;

  for (;;) {
    const body = buildBody({ system: o.system, parts, contents: o.contents, schema: o.schema, thinking, maxOutputTokens: o.maxOutputTokens });
    try {
      const data = await callOnce(model, body, o);
      const text = extractText(data);
      const json = o.schema ? parseJsonLoose(text) : null;
      return { text, json, model, fellBack, usage: data.usageMetadata };
    } catch (err) {
      if (!(err instanceof GeminiError)) throw err;
      // 형식 문제(400)는 한 단계씩 낮춰 다시 (최대 3번)
      if (err.kind === 'bad-request' && formatTries < 3 && downgradeFor(err)) { formatTries++; continue; }
      // 서버 혼잡·내부 오류(5xx): 같은 모델로 한 번 → 가벼운 모델로 한 번 (이번 요청만, 세션 전환은 안 함)
      if (err.kind === 'server' && !o.noRetry && serverTries < 2) {
        serverTries++;
        const light = getModels().light;
        if (serverTries === 2) {
          if (model === light) throw err;           // 이미 가벼운 모델이면 더 바꿀 것이 없다
          model = light;
          fellBack = true;
          toast('Gemini 서버가 혼잡해서 이번 요청은 가벼운 모델로 보낼게요.', { kind: 'warn' });
        }
        if (DEBUG) console.warn(`[Gemini] 5xx 재시도 ${serverTries}/2 → ${model}`);
        await sleep(Math.min(err.retryAfterMs ?? GEMINI.SERVER_RETRY_MS, GEMINI.RETRY_WAIT_MAX_MS));
        continue;
      }
      // 사용량 제한: 잠깐 기다렸다가 딱 한 번만 재시도
      if (err.kind === 'quota' && !retried && !o.noRetry) {
        retried = true;
        const wait = Math.min(err.retryAfterMs ?? GEMINI.RETRY_WAIT_MS, GEMINI.RETRY_WAIT_MAX_MS);
        const models = getModels();
        if (err.kind === 'quota' && model !== models.light && GEMINI.TASKS[task]?.tier === 'main') {
          // main 모델 한도 초과 → 가벼운 모델로 전환 (이번 세션 동안 유지)
          fallbackToLight = true;
          fellBack = true;
          model = models.light;
          toast('사용량 제한으로 가벼운 모델로 바꿨어요.', { kind: 'warn' });
        }
        await sleep(wait);
        continue;
      }
      throw err;
    }
  }
}

/** "연결 확인": main·light 모델을 각각 아주 짧은 요청으로 시험 (재시도·자동 전환 없음) */
export async function testConnection() {
  const models = getModels();
  const results = [];
  for (const tier of ['main', 'light']) {
    const model = models[tier];
    const t0 = performance.now();
    try {
      const data = await callOnce(model, buildBody({
        parts: [{ text: '연결 확인입니다. "OK"라고만 답하세요.' }],
        thinking: 'MINIMAL', maxOutputTokens: 64,
      }));
      extractText(data);
      results.push({ tier, model, ok: true, ms: Math.round(performance.now() - t0) });
    } catch (err) {
      // 형식 문제면 낮춰서 한 번 더
      if (err instanceof GeminiError && err.kind === 'bad-request' && downgradeFor(err)) {
        try {
          extractText(await callOnce(model, buildBody({ parts: [{ text: 'OK라고만 답하세요.' }], maxOutputTokens: 64 })));
          results.push({ tier, model, ok: true, ms: Math.round(performance.now() - t0) });
          continue;
        } catch (e2) { err = e2; }
      }
      results.push({ tier, model, ok: false, kind: err.kind, message: err.message, detail: err.detail });
      if (err.kind === 'bad-key' || err.kind === 'no-key') break;   // 키가 틀리면 두 번째는 시험할 필요 없음
    }
  }
  return results;
}
