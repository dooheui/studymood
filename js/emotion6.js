/**
 * emotion6.js — 6종 기본 감정 확률 (교수님 예시 방식, 설계 결정 D8-1)
 *
 *   기쁨/설렘 · 슬픔/우울 · 놀람 · 분노/스트레스 · 불안/긴장 · 평온함
 *
 * 핵심 원칙: "글자는 V–A 지도를 따른다"
 *   1. 지도 위 점의 사분면으로 감정 가족을 정한다 (원점에서 조금만 벗어나도 바뀜, EMO6.DEAD_ZONE)
 *        Q1(+V,+A) 기쁨·놀람 / Q2(−V,+A) 분노·불안·놀람 / Q3(−V,−A) 슬픔 / Q4(+V,−A)·원점 평온
 *   2. 가족 안에서는 blendshape(FACS AU) 근거와 각도로 고른다
 *        Q1: 입꼬리↑·볼↑ → 기쁨, 눈 크게·입 벌림 → 놀람 (근거가 없으면 각도: 60° 이상이면 놀람)
 *        Q2: 미간↓·코 찡그림·입술 누름 → 분노/스트레스, 눈썹 안쪽↑·입 옆으로·얼굴 만지기 → 불안/긴장
 *            (근거가 없으면 각도: 135° 이상, 즉 정서가가 더 부정이면 분노)
 *   3. logit → softmax → 6종 확률 (합 100%)
 * 숫자만 다루며 영상은 쓰지 않는다.
 */
import { EMO6, EMOTIONS6, QUADRANT_NAMES } from './config.js';

const KEYS = Object.keys(EMOTIONS6);
const FAMILY = { 0: ['calm'], 1: ['joy', 'surprise'], 2: ['anger', 'anxiety', 'surprise'], 3: ['sad'], 4: ['calm'] };

/** 사분면 번호 (0 = 원점 근처) */
export function quadrantOf(v, a) {
  if (Math.hypot(v, a) < EMO6.DEAD_ZONE) return 0;
  if (v >= 0 && a >= 0) return 1;
  if (v < 0 && a >= 0) return 2;
  if (v < 0 && a < 0) return 3;
  return 4;
}

export function quadrantText(q) {
  const Q = QUADRANT_NAMES[q];
  return `${Q.name} ${Q.sign}`.trim();
}

function auScore(key, bs, s) {
  let sum = 0;
  for (const [k, w] of Object.entries(EMO6.AU[key] ?? {})) {
    const x = k === 'selfTouch' ? (s.selfTouch === 'mouth' ? 1 : 0) : (bs?.[k] ?? 0);
    sum += w * x;
  }
  return sum;
}

/**
 * @param {object} s  emotion.js 스냅숏 (valence, arousal, bs, stress, selfTouch)
 * @returns {{ probs: Record<string, number>, top: string, topProb: number, quadrant: number }}
 */
export function computeEmotions(s) {
  const v = s.valence ?? 0;
  const a = s.arousal ?? 0;
  const r = Math.min(1, Math.hypot(v, a));
  const q = quadrantOf(v, a);
  // [D10-1] 정서가가 0 근처(세로축 위)면 사분면을 나누지 않는다: 각성이 아주 높으면 놀람, 아니면 평온함
  const onAxis = q !== 0 && Math.abs(v) < EMO6.AXIS_BAND;
  const fam = onAxis ? (a >= EMO6.AXIS_SURPRISE_A ? ['surprise'] : ['calm']) : FAMILY[q];
  const angle = (Math.atan2(a, v) * 180) / Math.PI;   // 0°=+V, 90°=+A
  const logits = {};
  for (const k of KEYS) {
    let L = fam.includes(k) ? EMO6.FAMILY_BASE + EMO6.FAMILY_GAIN * r : -1;
    L += fam.includes(k) ? auScore(k, s.bs, s) : 0.3 * auScore(k, s.bs, s);
    logits[k] = L;
  }
  // 가족 안 기본 순서 (AU 근거가 비슷할 때 각도로)
  if (q === 1 && !onAxis) logits[angle >= 60 ? 'surprise' : 'joy'] += 0.6;
  if (q === 2 && !onAxis) {
    logits[angle >= 135 ? 'anger' : 'anxiety'] += 0.6;
    logits.anger += (s.stress ?? 0) / 100;          // 스트레스 지표는 분노/스트레스 쪽 근거
    logits.surprise -= 0.8;                         // 부정 정서에서는 놀람을 덜 고른다 (눈을 크게 뜬 근거가 강할 때만)
  }
  if (q === 0 || (onAxis && fam[0] === 'calm')) logits.calm += 1;
  // softmax
  const max = Math.max(...Object.values(logits));
  const ex = Object.fromEntries(KEYS.map((k) => [k, Math.exp((logits[k] - max) / EMO6.TEMPERATURE)]));
  const Z = Object.values(ex).reduce((x, y) => x + y, 0);
  const probs = Object.fromEntries(KEYS.map((k) => [k, ex[k] / Z]));
  const top = KEYS.reduce((best, k) => (probs[k] > probs[best] ? k : best), KEYS[0]);
  return { probs, top, topProb: probs[top], quadrant: onAxis ? 0 : q };
}

/** 우세 감정 글자가 깜빡이지 않게: 새 감정이 HOLD_SEC 이어져야 바꾼다 */
export class EmotionTracker {
  constructor() { this.top = 'calm'; this.pending = null; }
  update(result) {
    const now = performance.now() / 1000;
    if (result.top === this.top) this.pending = null;
    else if (!this.pending) this.pending = { since: now };
    else if (now - this.pending.since >= EMO6.HOLD_SEC) { this.top = result.top; this.pending = null; }
    return this.top;
  }
}
