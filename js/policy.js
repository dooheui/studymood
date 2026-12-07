/**
 * policy.js — 적응형 판단 규칙 (정답 여부 × 표정)
 *
 * 문제를 푸는 동안 기록한 표정으로 "정서 범주"를 정하고, 정답 여부와 합쳐 다음 행동을 고른다.
 * 이론 근거
 *   - 몰입(Flow, Csikszentmihalyi): 난이도와 실력이 맞을 때 몰입 → 쉬우면(편안·지루) 올리고, 버거우면(좌절) 내린다
 *   - Yerkes–Dodson: 각성이 너무 높거나(좌절) 낮으면(졸림) 효율이 떨어진다 → 휴식 권장
 *   - 표정–정답 불일치(사례 ①): 맞혔는데 혼란·스트레스 표정 → 확신 없이 맞힌(찍은) 것으로 보고 난이도 유지 + 짧은 해설
 *
 * 이 파일의 RULES 표를 보고서에 그대로 넣는다.
 */
import { QUIZ, LEVELS, CHAT } from './config.js';

/** 학습 상태(emotion.js) → 퀴즈 판단용 정서 범주 */
export const AFFECT_GROUPS = {
  calm:       { label: '편안·자신감', states: ['flow', 'confident', 'neutral'] },
  sad:        { label: '슬픔·우울',   states: ['sad'] },          // [D7-8]
  confused:   { label: '혼란',        states: ['confused'] },
  frustrated: { label: '스트레스·불안', states: ['stressed'] },
  lowArousal: { label: '지루함·졸림',  states: ['bored', 'drowsy'] },
  unknown:    { label: '측정 안 됨',   states: ['away'] },
};

/**
 * 규칙 표: [정답 여부][정서 범주] → 행동
 *   level: 'up' | 'same' | 'down'          다음 문제 난이도
 *   explain: 'short' | 'full'              해설 길이
 *   hintRetry: true                        힌트를 보여 주고 같은 문제를 한 번 더 풀게 함
 *   tag: 불일치 등 보고서·리포트용 표시
 */
export const RULES = {
  correct: {
    calm:       { level: 'up',   explain: 'short', msg: '정확해요! 여유 있어 보여서 한 단계 어려운 문제로 갈게요.' },
    sad:        { level: 'same', explain: 'short', msg: '맞혔어요! 표정이 조금 가라앉아 보였는데, 이렇게 해내고 있어요. 지금 속도로 천천히 가요.' },
    confused:   { level: 'same', explain: 'short', tag: '불일치①', msg: '맞혔어요. 그런데 표정이 조금 헷갈려 보였어요. 핵심만 짧게 다시 짚고, 같은 난이도로 한 번 더 확인해요.' },
    frustrated: { level: 'same', explain: 'short', tag: '불일치①', msg: '맞혔어요! 다만 긴장돼 보였어요. 확신이 없었다면 아래 한 줄 정리를 보고 가요.' },
    lowArousal: { level: 'up',   explain: 'short', msg: '정답이에요. 조금 심심해 보여서 도전적인 문제를 내 볼게요.' },
    unknown:    { level: 'same', explain: 'short', msg: '정답이에요!' },
  },
  wrong: {
    calm:       { level: 'same', explain: 'full', hintRetry: true, msg: '아쉬워요. 편안해 보였으니 실수였을 수 있어요. 힌트를 보고 한 번 더 풀어 볼래요?' },
    sad:        { level: 'down', explain: 'full', msg: '괜찮아요, 틀려도 괜찮아요. 기운이 없어 보여서 조금 쉬운 문제로 천천히 다시 가 볼게요.' },
    confused:   { level: 'same', explain: 'full', msg: '헷갈리는 부분이었네요. 해설을 천천히 읽어 보고 같은 난이도로 다시 해 봐요.' },
    frustrated: { level: 'down', explain: 'full', msg: '괜찮아요, 어려운 문제였어요. 조금 쉬운 문제로 감을 다시 잡아 봐요.' },
    lowArousal: { level: 'same', explain: 'full', msg: '집중이 조금 떨어진 것 같아요. 해설을 보고, 필요하면 잠깐 기지개를 켜고 와요.' },
    unknown:    { level: 'same', explain: 'full', msg: '아쉬워요. 해설을 확인해 봐요.' },
  },
};

/** [D7-2] 스트레스·불안 상태로 답한 문제가 연속 QUIZ.REST_AFTER_FRUSTRATED번이면 휴식 권장 (Yerkes–Dodson)
 *  정답이어도 센다: 맞혀도 긴장이 이어지면 각성이 너무 높은 상태이기 때문. */
export const REST_RULE = `스트레스·불안 상태로 연속 ${QUIZ.REST_AFTER_FRUSTRATED}문제 (정답·오답 무관) → 휴식 권장`;

/**
 * 문제를 푸는 동안의 표정 표본 → 정서 범주
 * 가장 많이 나온 상태로 정하되, 혼란·좌절이 30% 이상이면 그쪽을 우선한다
 * (짧게 스친 부정 정서도 '확신 없음'의 신호로 보기 위해).
 */
export function summarizeAffect(samples) {
  const valid = samples.filter((s) => s.faceVisible || s.debug);
  if (valid.length < QUIZ.MIN_SAMPLES_FOR_EMOTION) {
    return { group: 'unknown', share: {}, n: valid.length, mean: null };
  }
  const byState = (state) => Object.entries(AFFECT_GROUPS).find(([, g]) => g.states.includes(state))?.[0] ?? 'calm';
  // [D11-2] 화면의 6종 감정이 분노/스트레스·불안/긴장이면 학습 상태가 '보통'이어도 스트레스·불안 범주로 센다
  //         (화면에는 불안인데 휴식 권장이 안 나오던 문제). 슬픔/우울도 같은 방식.
  const groupOf = (s) => {
    const g = byState(s.state);
    if (g === 'frustrated' || g === 'unknown') return g;
    if (s.emo6 === 'anger' || s.emo6 === 'anxiety') return 'frustrated';
    if (s.emo6 === 'sad' && g !== 'lowArousal') return 'sad';
    return g;
  };
  const count = {};
  for (const s of valid) count[groupOf(s)] = (count[groupOf(s)] ?? 0) + 1;
  const share = Object.fromEntries(Object.entries(count).map(([k, v]) => [k, v / valid.length]));
  let group = Object.entries(count).sort((a, b) => b[1] - a[1])[0][0];
  for (const g of ['frustrated', 'sad', 'confused']) if ((share[g] ?? 0) >= 0.3) { group = g; break; }
  const avg = (k) => valid.reduce((a, s) => a + s[k], 0) / valid.length;
  const stateCount = {};
  for (const s of valid) stateCount[s.state] = (stateCount[s.state] ?? 0) + 1;
  return {
    group, share, n: valid.length,
    state: Object.entries(stateCount).sort((a, b) => b[1] - a[1])[0][0],   // 가장 많이 나온 상태 (톤 선택용)
    selfTouchShare: valid.filter((s) => s.selfTouch === 'mouth').length / valid.length,   // 손으로 입 만지기 비율 (D5-3)
    mean: { valence: avg('valence'), arousal: avg('arousal'), focus: avg('focus'), stress: avg('stress') },
  };
}

/**
 * 퀴즈 피드백에 "휴식 도구 열기" 버튼을 붙여도 되는가 (AI 응답과 관계없이 코드가 정한다)
 *   [D7-2] 규칙표의 suggestRest(스트레스·불안 상태로 연속 2문제, 정답·오답 무관)일 때만 true.
 */
export function restButtonAllowed(decision) {
  // [D7-2] 휴식 권장 시점을 하나로: 스트레스·불안 상태로 연속 2문제일 때만 (첫 문제에서는 버튼 없이 짧은 안정 한마디)
  return !!decision.suggestRest;
}

/** 정서 범주 → 톤을 고를 때 쓸 대표 상태 (summarizeAffect의 state가 범주와 다를 때 범주를 따른다) */
export function toneStateFor(affect) {
  const g = AFFECT_GROUPS[affect.group];
  if (g?.states.includes(affect.state)) return affect.state;
  return { frustrated: 'stressed', sad: 'sad', confused: 'confused', lowArousal: 'bored', calm: 'neutral' }[affect.group] ?? 'neutral';
}

const ORDER = Object.keys(LEVELS);   // ['easy', 'normal', 'hard']
export function shiftLevel(level, dir) {
  const i = ORDER.indexOf(level) + (dir === 'up' ? 1 : dir === 'down' ? -1 : 0);
  return ORDER[Math.max(0, Math.min(ORDER.length - 1, i))];
}

/**
 * 다음 행동 결정
 * @param {boolean} correct
 * @param {{group:string}} affect      summarizeAffect 결과
 * @param {string} level               지금 문제 난이도
 * @param {number} frustratedStreak    직전까지 연속된 '스트레스·불안 상태로 답한 문제' 수 (정답·오답 무관)
 */
export function decide(correct, affect, level, frustratedStreak) {
  const rule = RULES[correct ? 'correct' : 'wrong'][affect.group] ?? RULES[correct ? 'correct' : 'wrong'].unknown;
  const streak = affect.group === 'frustrated' ? frustratedStreak + 1 : 0;   // [D7-2] 정답이어도 센다
  const suggestRest = streak >= QUIZ.REST_AFTER_FRUSTRATED;
  return {
    ...rule,
    nextLevel: shiftLevel(level, rule.level),
    frustratedStreak: streak,
    suggestRest,
    msg: suggestRest ? `${rule.msg} 그런데 두 문제 연속으로 긴장돼 보여요. 4초 들이마시고 6초 내쉬기를 세 번만 하고, 필요하면 잠깐 쉬었다 해요.` : rule.msg,
  };
}

// ═════════════ Phase 3: 튜터 챗봇 규칙 ═════════════

/**
 * 표정–텍스트 불일치 (사례 ②) 판정
 * 글의 정서(Gemini가 추정한 V/A)와 메시지를 보낼 때 최근 3초 표정을 비교한다.
 *
 *   유형 A  글 긍정 (textV ≥ 0.3)  AND  표정 부정 신호 하나 이상
 *           (faceV ≤ −0.1 | 스트레스 ≥ 50 | 상태 ∈ {스트레스·좌절, 졸림, 지루함·피로})
 *           예) 지친 표정으로 "괜찮아요 계속할래요"  → 위로형 + 조심스러운 확인 + 휴식 선택지
 *   유형 B  글 부정 (textV ≤ −0.3)  AND  표정 밝음 (faceV ≥ 0.25)
 *           예) 웃으면서 "망했다 하나도 모르겠어"   → 자조적 농담일 수 있으니 가볍게, 내용 설명에 집중
 *   보조 단서  유형 A에서 "입만 웃는 미소(비 Duchenne)" 비율 ≥ 50%면 근거에 추가
 *
 * 거리 d = √((textV−faceV)² + (textA−faceA)²) 는 보고서·리포트용으로 함께 남긴다 (판정에는 쓰지 않음:
 * 표정 V/A는 기준선 대비 값이라 크기가 작고, 글 V/A와 척도가 달라 거리만으로 판정하면 오탐이 많다).
 */
export function detectIncongruence(text, face) {
  const R = CHAT.INCONGRUENCE;
  if (!text || !face) return { isIncongruent: false, type: null, reasons: [], distance: null };
  const distance = Math.hypot(text.valence - face.valence, text.arousal - face.arousal);
  const reasons = [];
  if (text.valence >= R.TEXT_POS_MIN) {
    if (face.valence <= R.FACE_NEG_VALENCE_MAX) reasons.push('표정 정서가 부정 쪽');
    if (face.stress >= R.FACE_STRESS_MIN) reasons.push('스트레스 표정');
    if (R.FACE_STATES.includes(face.state)) reasons.push(`상태: ${face.stateLabel}`);
    if (reasons.length) {
      if ((face.maskedSmileShare ?? 0) >= R.MASKED_SMILE_SHARE) reasons.push('입만 웃는 미소');
      return { isIncongruent: true, type: 'A', reasons, distance,
        text: '글은 괜찮다고 하지만 표정은 지치거나 긴장돼 보임' };
    }
  }
  if (text.valence <= R.TEXT_NEG_MAX && face.valence >= R.FACE_POS_VALENCE_MIN) {
    return { isIncongruent: true, type: 'B', reasons: ['글은 부정적인데 표정은 밝음'], distance,
      text: '글은 힘들다고 하지만 표정은 밝음 (농담이거나 괜찮은 척일 수 있음)' };
  }
  return { isIncongruent: false, type: null, reasons: [], distance };
}

/**
 * 답변 톤 선택 규칙 (위에서부터 먼저 맞는 것 하나)
 *   1. 불일치 유형 A                         → 위로형 (괜찮다는 말 뒤의 지친 신호를 조심스럽게 확인)
 *   2. 상태 스트레스·좌절 또는 글 V ≤ −0.4    → 위로형
 *   3. 상태 졸림·지루함                      → 활력형 (Yerkes–Dodson: 낮은 각성 끌어올리기)
 *   4. 상태 혼란                              → 차분한 코칭형
 *   5. 상태 몰입·자신감 + 정답률 ≥ 70%(또는 기록 없음) → 도전 유도형 (Flow: 실력에 맞게 난이도 ↑)
 *   6. 그 밖                                 → 차분한 코칭형
 */
export const TONES = {
  comfort:   { label: '위로형',        emoji: '🤗' },
  energize:  { label: '활력형',        emoji: '⚡' },
  coach:     { label: '차분한 코칭형', emoji: '🧭' },
  challenge: { label: '도전 유도형',   emoji: '🚀' },
};

export function pickTone({ state, incongruence, textValence, accuracy }) {
  if (incongruence?.isIncongruent && incongruence.type === 'A') return 'comfort';
  if (state === 'stressed' || state === 'sad' || (textValence != null && textValence <= -0.4)) return 'comfort';   // [D7-8] 슬픔도 위로형
  if (state === 'drowsy' || state === 'bored') return 'energize';
  if (state === 'confused') return 'coach';
  if ((state === 'flow' || state === 'confident') && (accuracy == null || accuracy >= 0.7)) return 'challenge';
  return 'coach';
}
