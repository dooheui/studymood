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

/**
 * 사분면 번호 (0 = 원점 근처)
 * [D12-1] prev(직전 사분면)를 주면 경계에 히스테리시스를 둔다: 점이 축 바로 위(±QUAD_HYST)에서
 * 흔들려도 사분면이 프레임마다 바뀌지 않는다 → 감정 가족이 뒤집히며 글자·확률이 어긋나던 문제 방지
 */
export function quadrantOf(v, a, prev = null) {
  const H = prev == null ? 0 : EMO6.QUAD_HYST;
  const dz = prev === 0 ? EMO6.DEAD_ZONE + H : EMO6.DEAD_ZONE - (prev == null ? 0 : H / 2);
  if (Math.hypot(v, a) < dz) return 0;
  const vPos = prev === 1 || prev === 4 ? v >= -H : prev === 2 || prev === 3 ? v >= H : v >= 0;
  const aPos = prev === 1 || prev === 2 ? a >= -H : prev === 3 || prev === 4 ? a >= H : a >= 0;
  if (vPos && aPos) return 1;
  if (!vPos && aPos) return 2;
  if (!vPos && !aPos) return 3;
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
 * @param {object} [prev]  직전 판정 {q, onAxis, axisSurprise} — 주면 경계 히스테리시스 적용 [D12-1]
 * @returns {{ probs: Record<string, number>, top: string, topProb: number, quadrant: number, q: number, onAxis: boolean, axisSurprise: boolean }}
 */
export function computeEmotions(s, prev = null) {
  const v = s.valence ?? 0;
  const a = s.arousal ?? 0;
  const r = Math.min(1, Math.hypot(v, a));
  const H = prev ? EMO6.QUAD_HYST : 0;
  const q = quadrantOf(v, a, prev ? prev.q : null);
  // [D10-1] 정서가가 0 근처(세로축 위)면 사분면을 나누지 않는다: 각성이 아주 높으면 놀람, 아니면 평온함
  const band = prev?.onAxis ? EMO6.AXIS_BAND + H : EMO6.AXIS_BAND;
  const onAxis = q !== 0 && Math.abs(v) < band;
  const axisSurprise = a >= EMO6.AXIS_SURPRISE_A + (prev?.axisSurprise ? -H : prev ? H : 0);
  const fam = onAxis ? (axisSurprise ? ['surprise'] : ['calm']) : FAMILY[q];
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
  return { probs, top, topProb: probs[top], quadrant: onAxis ? 0 : q, q, onAxis, axisSurprise };
}

/**
 * [D12-1] 6종 감정 평활기 — 화면 카드·확률 막대·퀴즈·알림이 모두 같은 값을 보게 한다
 *   1. 사분면 경계 히스테리시스 (computeEmotions의 prev)
 *   2. 확률 벡터를 지수 이동 평균(EMO6.SMOOTH_SEC)으로 부드럽게 → 우세 감정 = 평활 확률의 최댓값
 * 예전에는 "글자만 0.4초 유지"해서, 경계에서 확률이 뒤집힐 때 글자(예: 평온함 1%)와
 * 막대(분노 61%)가 서로 다르게 보이는 순간이 있었다. 이제 글자는 항상 가장 큰 막대와 같다.
 */
export class EmotionTracker {
  constructor() { this.reset(); }
  reset() { this.prev = null; this.probs = null; this.t = null; }
  /** @returns {{probs, top, topProb, quadrant}} 평활된 결과 */
  next(snap) {
    const raw = computeEmotions(snap, this.prev);
    this.prev = { q: raw.q, onAxis: raw.onAxis, axisSurprise: raw.axisSurprise };
    const now = performance.now() / 1000;
    const dt = this.t == null ? Infinity : now - this.t;
    this.t = now;
    const k = dt > 1.5 ? 1 : 1 - Math.exp(-dt / EMO6.SMOOTH_SEC);
    this.probs = Object.fromEntries(KEYS.map((key) => [key,
      this.probs ? this.probs[key] + k * (raw.probs[key] - this.probs[key]) : raw.probs[key]]));
    const top = KEYS.reduce((best, key) => (this.probs[key] > this.probs[best] ? key : best), KEYS[0]);
    return { probs: this.probs, top, topProb: this.probs[top], quadrant: raw.quadrant };
  }
}
