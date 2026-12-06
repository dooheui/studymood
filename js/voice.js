/**
 * voice.js — 소리 안내 (음성 읽기 + 효과음)  [설계 결정 D7-7]
 *
 * - 음성: 휴식 안내에만 쓴다(느리고 낮은 차분한 목소리). 퀴즈는 말 없이 효과음만.
 *   브라우저 내장 Web Speech API(speechSynthesis)로 한국어 문장을 읽는다.
 *   프라이버시: 기기에 설치된 음성(localService=true, 예: Windows의 "Microsoft Heami")만 쓴다.
 *   크롬의 "Google 한국의" 같은 온라인 음성은 읽을 문장을 Google 서버로 보내므로 고르지 않는다.
 *   기기 음성이 없으면 음성은 건너뛰고 효과음만 낸다.
 * - 효과음: Web Audio로 직접 만든 짧은 소리 (정답·오답·휴식 끝). 파일을 내려받지 않는다.
 * - 켜기/끄기: 상단 🔊 버튼. 이 브라우저에 기억한다(studymood.sound).
 */
const KEY = 'studymood.sound';
const NUM_KO = ['', '하나', '둘', '셋', '넷', '다섯', '여섯', '일곱', '여덟', '아홉', '열'];

let enabled = (() => { try { return localStorage.getItem(KEY) !== '0'; } catch { return true; } })();
let koVoice = null;
const listeners = new Set();

function pickVoice() {
  if (!('speechSynthesis' in window)) return null;
  const vs = speechSynthesis.getVoices().filter((v) => /^ko/i.test(v.lang));
  koVoice = vs.find((v) => v.localService) ?? null;   // 기기 음성만
  return koVoice;
}
if ('speechSynthesis' in window) {
  pickVoice();
  speechSynthesis.addEventListener?.('voiceschanged', pickVoice);
}

/** 읽기 좋게: 이모지·마크다운·괄호 속 출처 제거 */
function clean(text) {
  return String(text ?? '')
    .replace(/\(출처:[^)]*\)/g, '')
    .replace(/[*_`#>]/g, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export const sound = {
  get enabled() { return enabled; },
  get hasVoice() { return !!(koVoice ?? pickVoice()); },

  setEnabled(on) {
    enabled = on;
    try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* 저장 못 해도 이번 탭에서는 동작 */ }
    if (!on) this.cancel();
    listeners.forEach((f) => f(on));
  },
  onChange(f) { listeners.add(f); },

  /** 문장 읽기. interrupt=true면 읽던 것을 멈추고 바로 읽는다 */
  speak(text, { interrupt = true, rate = 0.85, pitch = 0.9 } = {}) {   // 휴식용 차분한 목소리: 느리고 조금 낮게
    if (!enabled || !('speechSynthesis' in window)) return;
    const v = koVoice ?? pickVoice();
    if (!v) return;
    const t = clean(text);
    if (!t) return;
    if (interrupt) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(t);
    u.voice = v;
    u.lang = v.lang;
    u.rate = rate;
    u.pitch = pitch;
    speechSynthesis.speak(u);
  },

  /** 숫자를 우리말 수(하나, 둘…)로 */
  count(n) { return NUM_KO[n] ?? String(n); },

  cancel() { if ('speechSynthesis' in window) speechSynthesis.cancel(); },

  // ── 효과음 ──
  // 정답 '띠링!': 밝게 올라가는 종소리 세 음 (도-미-솔, 높은 옥타브)
  correct() { tones([[1047, 0, 0.35], [1319, 0.08, 0.35], [1568, 0.16, 0.7]], 0.13, 'sine'); },
  // 오답 '삐빅': 짧고 낮은 전자음 두 번
  wrong() { tones([[220, 0, 0.11], [220, 0.15, 0.11]], 0.07, 'square'); },
  chime() { tones([[660, 0, 0.6], [880, 0.25, 0.8]], 0.15); },
};

let ctx = null;
function tones(list, vol = 0.12, type = 'sine') {
  if (!enabled) return;
  try {
    ctx ??= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    for (const [f, at, dur = 0.45] of list) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = type;
      o.frequency.value = f;
      const t0 = ctx.currentTime + at;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(vol, t0 + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g).connect(ctx.destination);
      o.start(t0);
      o.stop(t0 + dur + 0.05);
    }
  } catch { /* 소리를 못 내도 앱은 그대로 동작 */ }
}

/** 상단 🔊 버튼 연결 */
export function initSoundToggle(btn) {
  const render = () => {
    btn.textContent = enabled ? '🔊 소리 켬' : '🔇 소리 끔';
    btn.setAttribute('aria-pressed', String(enabled));
    btn.title = enabled
      ? (sound.hasVoice ? '퀴즈 정답·오답 효과음과 휴식 호흡 안내 목소리가 나와요' : '이 기기에 한국어 음성이 없어 효과음만 나요')
      : '소리 안내가 꺼져 있어요';
  };
  btn.onclick = () => { sound.setEnabled(!enabled); render(); if (enabled) sound.speak('소리 안내를 켰어요.'); };
  if ('speechSynthesis' in window) speechSynthesis.addEventListener?.('voiceschanged', render);
  render();
}
