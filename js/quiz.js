/**
 * quiz.js — 적응형 퀴즈
 *
 * 1. 선택한 자료 범위에서 근거 조각을 골라 Gemini로 문제를 만든다 (난이도별로 미리 몇 문제씩 받아 둠).
 * 2. 문제를 푸는 동안의 표정 표본을 모은다 (이 동안에는 어떤 알림도 띄우지 않는다).
 * 3. 제출하면 정답 여부 × 표정 → policy.js 규칙표로 다음 난이도·해설 길이·힌트·휴식을 정한다.
 * 4. 5문제(세트)마다 요약을 보여 준다.
 * 화면(대화형 퀴즈)은 quizchat.js가 맡는다 (D5-4).
 *
 * 이벤트: 'answer' {record}, 'level' {from, to}, 'set-end' {summary}, 'rest-suggested'
 */
import { QUIZ, LEVELS } from './config.js';
import { generate } from './gemini.js';
import { QUIZ_SYSTEM, QUIZ_SCHEMA, buildQuizPrompt } from './prompts.js';
import { decide, summarizeAffect } from './policy.js';

export class QuizSession extends EventTarget {
  constructor({ materials, engine }) {
    super();
    this.materials = materials;
    this.engine = engine;
    this.reset();
  }

  reset() {
    this.level = QUIZ.START_LEVEL;
    this.pool = { easy: [], normal: [], hard: [] };
    this.records = [];          // 푼 문제 기록
    this.asked = [];            // 출제한 문제 문장 (중복 방지)
    this.current = null;
    this.answering = false;      // 문제를 푸는 중(제출 전)이면 true → coach.js가 알림을 미룬다
    this.setIndex = 1;
    this.inSet = 0;
    this.frustratedStreak = 0;
    this.topic = '';
    this.inflight = null;
    this.lastError = null;
    this.useLight = false;       // 사용자가 "가벼운 모델로 시도"를 고르면 이 퀴즈 동안 가벼운 모델 사용 (D6-1)
  }

  start({ topic = '', level = QUIZ.START_LEVEL } = {}, { light = false } = {}) {
    this.reset();
    this.topic = topic;
    this.level = level;
    this.useLight = light;
    // [D6-1] 처음에는 시작 난이도만 조금 받는다: 요청이 작아 빨리 오고 서버 혼잡(503)·시간 초과에 덜 걸린다.
    //        다른 난이도는 첫 문제를 내면서 refillInBackground가 뒤에서 받아 둔다.
    return this.fill({ [level]: QUIZ.FIRST_FILL });
  }

  /** Gemini로 문제를 받아 풀에 넣는다 (동시에 하나만) */
  fill(counts) {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const chunks = await this.materials.pickContext(this.topic);
        const { json } = await generate('quiz', {
          system: QUIZ_SYSTEM,
          prompt: buildQuizPrompt({ chunks, counts, topic: this.topic, recent: this.asked.slice(-QUIZ.AVOID_RECENT) }),
          schema: QUIZ_SCHEMA,
          maxOutputTokens: 16384,
          ...(this.useLight ? { tier: 'light' } : {}),
        });
        let added = 0;
        const pooled = new Set(Object.values(this.pool).flat().map((x) => x.question));
        for (const raw of json?.questions ?? []) {
          const q = normalizeQuestion(raw, chunks);
          if (!q || this.asked.includes(q.question) || pooled.has(q.question)) continue;
          pooled.add(q.question);
          this.pool[q.level].push(q);
          added++;
        }
        if (!added) throw new Error('문제를 만들지 못했어요. 범위를 넓히거나 주제를 바꿔 보세요.');
        this.lastError = null;
      } catch (e) {
        this.lastError = e;
        throw e;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /** 필요한 난이도가 부족해지면 뒤에서 미리 더 받아 둔다 */
  refillInBackground() {
    const counts = {};
    for (const lv of Object.keys(LEVELS)) {
      if (this.pool[lv].length <= QUIZ.REFILL_WHEN_LEFT) counts[lv] = QUIZ.POOL_PER_LEVEL;
    }
    if (Object.keys(counts).length && !this.inflight) this.fill(counts).catch(() => { /* 다음에 다시 */ });
  }

  /** 답을 낸 직후, 피드백을 기다리는 동안 다음 문제를 미리 준비한다 (D5-4) */
  prepareNext() {
    if (!this.pool[this.level].length && !this.inflight) {
      this.fill({ [this.level]: QUIZ.POOL_PER_LEVEL }).catch(() => { /* next()에서 다시 시도 */ });
    } else {
      this.refillInBackground();
    }
  }

  /** 다음 문제 (현재 난이도에 없으면 기다리거나 새로 받는다) */
  async next() {
    if (!this.pool[this.level].length) {
      if (this.inflight) await this.inflight.catch(() => {});
      if (!this.pool[this.level].length) await this.fill({ [this.level]: QUIZ.POOL_PER_LEVEL });
    }
    const q = this.pool[this.level].shift();
    if (!q) throw new Error('이 난이도의 문제를 더 만들지 못했어요.');
    this.asked.push(q.question);
    this.current = { q, startedAt: Date.now(), attempts: 0 };
    this.refillInBackground();
    return q;
  }

  /** 제출 → 채점 + 표정 요약 + 규칙표 판단 */
  submit(choiceIndex) {
    const cur = this.current;
    cur.attempts++;
    const correct = choiceIndex === cur.q.answerIndex;

    // 힌트 재도전의 두 번째 시도는 난이도 판단에 다시 쓰지 않는다
    if (cur.attempts > 1) {
      const rec = this.records.at(-1);
      rec.retryCorrect = correct;
      return { correct, retry: true, record: rec };
    }

    const samples = this.engine.history.filter((h) => h.t >= cur.startedAt);
    const affect = summarizeAffect(samples);
    const decision = decide(correct, affect, this.level, this.frustratedStreak);
    this.frustratedStreak = decision.frustratedStreak;

    const record = {
      t: Date.now(), set: this.setIndex, level: this.level, question: cur.q.question,
      correct, choiceIndex, answerIndex: cur.q.answerIndex,
      seconds: Math.round((Date.now() - cur.startedAt) / 1000),
      affect, decision,
    };
    this.records.push(record);
    this.inSet++;
    this.dispatchEvent(new CustomEvent('answer', { detail: { record } }));
    if (decision.suggestRest) this.dispatchEvent(new CustomEvent('rest-suggested', { detail: { record } }));

    if (decision.nextLevel !== this.level) {
      this.dispatchEvent(new CustomEvent('level', { detail: { from: this.level, to: decision.nextLevel } }));
      this.level = decision.nextLevel;
    }
    return { correct, record };
  }

  get setDone() { return this.inSet >= QUIZ.SET_SIZE; }

  /** 세트 요약 (집중도·스트레스·정서 분포) */
  summarizeSet() {
    const recs = this.records.filter((r) => r.set === this.setIndex);
    const withAffect = recs.filter((r) => r.affect.mean);
    const avg = (k) => (withAffect.length ? withAffect.reduce((a, r) => a + r.affect.mean[k], 0) / withAffect.length : null);
    const groups = {};
    for (const r of recs) groups[r.affect.group] = (groups[r.affect.group] ?? 0) + 1;
    const summary = {
      set: this.setIndex,
      total: recs.length,
      correct: recs.filter((r) => r.correct).length,
      focus: avg('focus'), stress: avg('stress'),
      groups,
      startLevel: recs[0]?.level, endLevel: this.level,
      incongruent: recs.filter((r) => r.decision.tag === '불일치①').length,
      suggestRest: recs.some((r) => r.decision.suggestRest),
    };
    this.dispatchEvent(new CustomEvent('set-end', { detail: { summary } }));
    return summary;
  }

  nextSet() { this.setIndex++; this.inSet = 0; }

  /**
   * 방금 낸 답까지의 학습 흐름 (D6-3, 퀴즈 피드백 프롬프트용)
   * 숫자만 계산하며 문제·답 내용은 담지 않는다.
   */
  progressStats() {
    const R = this.records;
    const cur = R.at(-1);
    if (!cur) return {};
    let correctStreak = 0;
    for (let i = R.length - 1; i >= 0 && R[i].correct; i--) correctStreak++;
    let recoveredAfterWrong = 0;
    if (cur.correct) for (let i = R.length - 2; i >= 0 && !R[i].correct; i--) recoveredAfterWrong++;
    const set = R.filter((r) => r.set === cur.set);
    const prev = R.slice(0, -1);
    const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
    let speedChange = null, accuracyChange = null;
    if (R.length >= 6) {
      const early = R.slice(0, 3), late = R.slice(-3);
      const es = avg(early.map((r) => r.seconds)), ls = avg(late.map((r) => r.seconds));
      speedChange = ls < es * 0.8 ? '빨라짐' : ls > es * 1.25 ? '느려짐' : '비슷함';
      const ea = avg(early.map((r) => (r.correct ? 1 : 0))), la = avg(late.map((r) => (r.correct ? 1 : 0)));
      accuracyChange = la > ea ? '올랐음' : la < ea ? '내려감' : '같음';
    }
    return {
      correctStreak, recoveredAfterWrong,
      prevWrong: prev.length ? !prev.at(-1).correct : false,
      setCorrect: set.filter((r) => r.correct).length, setAnswered: set.length,
      seconds: cur.seconds,
      avgPrevSeconds: prev.length ? Math.round(avg(prev.map((r) => r.seconds))) : null,
      speedChange, accuracyChange,
    };
  }

  get accuracy() {
    if (!this.records.length) return null;
    return this.records.filter((r) => r.correct).length / this.records.length;
  }
}

/** Gemini 응답 검증 + 보기 섞기 + 출처 연결 */
function normalizeQuestion(raw, chunks) {
  if (!raw || typeof raw.question !== 'string' || !Array.isArray(raw.choices)) return null;
  const choices = raw.choices.map((c) => String(c ?? '').trim()).filter(Boolean);
  const ai = Number(raw.answerIndex);
  if (choices.length !== 4 || !(ai >= 0 && ai < 4) || new Set(choices).size !== 4) return null;
  const level = LEVELS[raw.level] ? raw.level : 'normal';
  // 모델이 정답을 특정 위치에 몰아 두는 경향이 있어 보기 순서를 섞는다
  const order = [0, 1, 2, 3].sort(() => Math.random() - 0.5);
  const sources = [...new Set(raw.sourceIds ?? [])]
    .map((id) => chunks.find((c) => c.id === String(id).replace(/[<>[\]]/g, '')))
    .filter(Boolean)
    .map((c) => ({ label: c.label, file: c.file, page: c.page, source: c.source }));
  return {
    level,
    question: raw.question.trim(),
    choices: order.map((i) => choices[i]),
    answerIndex: order.indexOf(ai),
    explanation: String(raw.explanation ?? ''),
    shortExplanation: String(raw.shortExplanation ?? raw.explanation ?? ''),
    hint: String(raw.hint ?? ''),
    sources,
  };
}
