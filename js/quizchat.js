/**
 * quizchat.js — AI 대화형 퀴즈 (설계 결정 D5-4)
 *
 * 튜터 대화창(chat.js의 TutorView) 하나에서 퀴즈와 자유 질문이 같이 이어진다.
 *   AI가 말풍선으로 문제를 내고, 보기는 말풍선 아래 버튼으로 보여 준다.
 *   학생은 보기를 누르거나, 입력칸에 자유롭게 묻는다("힌트 줘", "왜 3번이 답이야?") → 기존 튜터 파이프라인.
 *
 * 답을 냈을 때
 *   1. 채점 결과(✅/❌)를 바로 보여 준다 (기다리지 않게)
 *   2. 푸는 동안의 표정(summarizeAffect) × 정답 여부 → 규칙표(decide)가 난이도·해설 길이·힌트·휴식을 정한다
 *   3. 가벼운 모델이 그 결정과 감정 상태를 받아 "이 학생에게 하는 말"을 만든다 (prompts.js 7번)
 *      - 8초 안에 안 오거나, 429·오류면 규칙표 문장(RULES의 msg)으로 바로 대신한다 → 퀴즈는 멈추지 않는다
 *      - 휴식 버튼은 AI 응답과 관계없이 규칙표 suggestRest(스트레스·불안 연속 2문제)일 때만 붙인다 (policy.restButtonAllowed, D7-2)
 *      - 소리: 말은 하지 않고 정답 '띠링!'·오답 '삐빅' 효과음만 (D7-7)
 *   4. 그 뒤에 해설·출처 → 다음 문제가 대화로 이어진다. 다음 문제는 피드백을 기다리는 동안 미리 준비한다.
 *
 * 이벤트: 'feedback' { record, tone, ai, restButton }   ← main.js가 세션 기록에 덧붙인다 (메시지 내용은 남기지 않음)
 */
import { QUIZ, LEVELS } from './config.js';
import { generate } from './gemini.js';
import { QUIZ_FEEDBACK_SYSTEM, QUIZ_FEEDBACK_SCHEMA, buildQuizFeedbackPrompt } from './prompts.js';
import { AFFECT_GROUPS, TONES, pickTone, toneStateFor, restButtonAllowed } from './policy.js';
import { miniMarkdown } from './chat.js';
import { esc } from './ui.js';
import { sound } from './voice.js';

const QUICK_ANSWERING = ['힌트 줘', '이 개념을 쉽게 설명해 줘'];
const QUICK_AFTER = ['왜 이게 답이야?', '비슷한 예시 하나 알려 줘', '괜찮아요, 계속할래요'];
const QUICK_FREE = ['이 개념을 쉬운 예시로 알려 줘', '시험에 잘 나올 부분 정리해 줘'];
const typingHtml = (msg) => `<p class="typing"><span></span><span></span><span></span> ${esc(msg)}</p>`;

export class QuizChat extends EventTarget {
  /**
   * @param {object} o
   * @param {import('./quiz.js').QuizSession} o.quiz
   * @param {import('./chat.js').TutorView} o.tutorView   대화창 (문제·피드백 말풍선을 여기에 넣는다)
   * @param {HTMLElement} o.head                           위쪽 진행 표시줄
   * @param {() => void} o.onExit                          범위 바꾸기
   * @param {(o:{reason:string, pattern:string}) => void} o.onRest
   */
  constructor({ quiz, tutorView, head, onExit, onRest }) {
    super();
    this.quiz = quiz;
    this.tv = tutorView;
    this.head = head;
    this.onExit = onExit;
    this.onRest = onRest;
    this.mode = 'idle';          // 'quiz' | 'free'
    this.openQuestion = null;    // 지금 보기가 떠 있는 문제 (대화를 지우면 다시 보여 주려고)
    this.recentFeedback = [];    // 최근 AI 피드백 3개 (표현 반복 방지용, 메모리에만) — D6-3
    tutorView.onClear = () => { if (this.quiz.answering && this.openQuestion) this.postQuestion(this.openQuestion.q, this.openQuestion.opts); };
    // [D7-6] 문제를 푸는 중에 힌트 등을 물어보면 문제가 위로 밀려 올라가 다시 스크롤해야 했다.
    //        답변이 끝나면 풀던 문제 말풍선을 대화 맨 아래로 옮겨, 바로 보기를 누를 수 있게 한다. (위기 안내 뒤에는 옮기지 않음)
    tutorView.onAfterExchange = (kind) => {
      const oq = this.openQuestion;
      if (kind === 'crisis' || !this.quiz.answering || !oq?.el?.isConnected) return;
      const log = oq.el.parentElement;
      if (log.lastElementChild === oq.el) return;
      log.appendChild(oq.el);
      if (!oq.el.querySelector('.q-moved')) oq.el.insertAdjacentHTML('afterbegin', '<p class="q-moved small muted">⬇ 풀던 문제예요. 보기를 눌러 답해 주세요.</p>');
      log.scrollTop = log.scrollHeight;
    };
  }

  // ── 말풍선 도우미 ──
  add(role, html) {
    this.tv.root.querySelector('.chat-empty')?.remove();
    return this.tv.addBubble(role, html);
  }

  renderHead() {
    const q = this.quiz;
    if (this.mode === 'free') {
      this.head.innerHTML = `<span>💬 자유 질문</span><span class="muted small">퀴즈 없이 튜터에게 물어보는 중</span>
        <button class="btn btn-small btn-ghost" data-act="exit">📝 퀴즈 시작하기</button>`;
    } else {
      const acc = q.accuracy;
      const num = q.current?.attempts ? q.inSet : q.inSet + 1;
      this.head.innerHTML = `<span>세트 ${q.setIndex} · 문제 ${Math.min(Math.max(num, 1), QUIZ.SET_SIZE)}/${QUIZ.SET_SIZE}</span>
        <span class="level-badge lv-${q.level}">난이도 ${LEVELS[q.level].label}</span>
        <span class="muted">정답률 ${acc == null ? '–' : Math.round(acc * 100) + '%'}</span>
        <button class="btn btn-small btn-ghost" data-act="exit">범위 바꾸기</button>`;
    }
    this.head.querySelector('[data-act=exit]').onclick = () => this.exit();
  }

  exit() {
    this.quiz.answering = false;
    this.openQuestion = null;
    this.mode = 'idle';
    this.onExit?.();
  }

  /** 퀴즈 없이 자유 질문만 */
  startFree() {
    this.mode = 'free';
    this.renderHead();
    this.tv.setQuick(QUICK_FREE);
    this.tv.setEmpty(`<p><strong>💬 공부하다 막히면 물어보세요.</strong></p>
      <p class="small muted">지금 표정 상태를 함께 보고, 위로·활력·코칭·도전 중 알맞은 말투로 답해요. 선택한 자료가 있으면 그 내용을 근거로 설명해요.</p>`);
  }

  // ── 퀴즈 시작 ──
  async start(opts, { light = false } = {}) {
    this.mode = 'quiz';
    this.renderHead();
    this.tv.setQuick([]);
    this.add('model quiz-sys', `<p>📝 퀴즈를 시작할게요! 보기를 눌러 답하고, 막히면 아래 입력칸에 편하게 물어보세요.</p>
      <p class="small muted">문제를 푸는 동안에는 알림을 띄우지 않아요.</p>`);
    const wait = this.add('model', typingHtml('문제를 만드는 중이에요… (처음엔 10~20초 걸릴 수 있어요)'));
    try {
      await this.quiz.start(opts, { light });
      wait.remove();
      await this.askNext();
    } catch (e) {
      wait.remove();
      this.showError(e, (lt) => this.start(opts, { light: lt || light }));
    }
  }

  /**
   * 실패 원인을 한국어로 구체적으로 + [다시 시도] [가벼운 모델로 시도] [범위 바꾸기] (D6-1)
   * retry(light: boolean)
   */
  showError(e, retry) {
    const tip = {
      server: '자동으로 두 번 더 시도했어요(같은 모델 → 가벼운 모델). 1~2분 뒤 다시 하거나, 가벼운 모델로 시도해 보세요.',
      quota: '무료 등급 한도예요. 1분쯤 기다리거나, 한도가 따로인 가벼운 모델로 시도해 보세요.',
      timeout: '응답이 늦어요. 주제를 좁히거나 가벼운 모델로 시도해 보세요.',
      format: 'AI가 형식에 맞지 않는 답을 보냈어요. 다시 시도하면 대부분 해결돼요.',
      network: '인터넷 연결이나 광고 차단 확장 프로그램을 확인해 주세요.',
      'bad-key': '오른쪽 위 🔑에서 키를 다시 넣어 주세요.',
      'no-key': '오른쪽 위 🔑에서 API 키를 먼저 넣어 주세요.',
      model: '⚙️ 모델 설정에서 이름을 확인하거나 기본값으로 되돌려 주세요.',
    }[e.kind] ?? '';
    const code = e.status ? `HTTP ${e.status}${e.apiStatus ? ` ${e.apiStatus}` : ''}${e.model ? ` · ${e.model}` : ''}` : '';
    const lightOk = !['no-key', 'bad-key', 'network'].includes(e.kind) && !this.quiz.useLight;
    const el = this.add('model error', `<p>⚠️ <strong>${esc(e.message ?? e)}</strong></p>
      ${tip ? `<p class="small">${esc(tip)}</p>` : ''}
      ${code ? `<p class="small muted">오류 코드: ${esc(code)}</p>` : ''}
      <div class="row"><button class="btn btn-small btn-primary" data-act="retry">🔄 다시 시도</button>
      ${lightOk ? '<button class="btn btn-small" data-act="light">⚡ 가벼운 모델로 시도</button>' : ''}
      <button class="btn btn-small" data-act="exit">범위 바꾸기</button></div>`);
    el.querySelector('[data-act=retry]').onclick = () => { el.remove(); retry(false); };
    el.querySelector('[data-act=light]')?.addEventListener('click', () => { el.remove(); this.quiz.useLight = true; retry(true); });
    el.querySelector('[data-act=exit]').onclick = () => this.exit();
  }

  async askNext() {
    const wait = this.add('model', typingHtml('다음 문제를 준비하는 중…'));
    try {
      const q = await this.quiz.next();
      wait.remove();
      this.renderHead();
      this.postQuestion(q);
    } catch (e) {
      wait.remove();
      this.showError(e, () => this.askNext());
    }
  }

  // ── 문제 말풍선 + 보기 버튼 ──
  postQuestion(q, opts = {}) {
    const { retry = false } = opts;
    this.openQuestion = { q, opts };
    this.quiz.answering = true;          // 보기가 떠 있고 아직 답하지 않음 → coach.js가 알림을 미룬다
    const num = this.quiz.current?.attempts ? this.quiz.inSet : this.quiz.inSet + 1;
    const el = this.add('model quiz-q', `
      <p class="q-meta">${retry ? '💡 힌트를 보고 다시 풀어 봐요' : `문제 ${Math.min(num, QUIZ.SET_SIZE)}/${QUIZ.SET_SIZE} · ${esc(LEVELS[q.level]?.label ?? '')}`}</p>
      ${retry ? `<p class="hint-box">💡 ${esc(q.hint)}</p>` : ''}
      <p class="q-text">${esc(q.question)}</p>
      <div class="choices" role="group" aria-label="보기">
        ${q.choices.map((c, i) => `<button class="choice" data-i="${i}"><span class="choice-no">${i + 1}</span><span>${esc(c)}</span></button>`).join('')}
      </div>`);
    el.querySelectorAll('.choice').forEach((b) => { b.onclick = () => this.answer(q, Number(b.dataset.i), el); });
    this.openQuestion.el = el;           // [D7-6] 힌트 대화 뒤 맨 아래로 다시 옮기기 위해
    this.tv.setQuick(QUICK_ANSWERING);
  }

  // ── 답을 냈을 때 ──
  async answer(q, i, el) {
    if (!this.quiz.answering) return;
    this.quiz.answering = false;
    this.openQuestion = null;
    const res = this.quiz.submit(i);
    const d = res.record.decision;
    const hideAnswer = !res.correct && !res.retry && d.hintRetry;   // 힌트 재도전이면 정답을 아직 보여 주지 않는다
    el.querySelector('.q-moved')?.remove();
    el.querySelectorAll('.choice').forEach((b, k) => {
      b.disabled = true;
      b.classList.toggle('selected', k === i);
      b.classList.toggle('correct', k === q.answerIndex && !hideAnswer);
      b.classList.toggle('wrong', k === i && !res.correct);
    });
    this.add('user', `<p>${i + 1}번 · ${esc(q.choices[i])}</p>`);
    this.renderHead();
    this.tv.setQuick([]);

    // 1. 채점 결과는 바로
    const rec = res.record;
    sound.cancel();
    res.correct ? sound.correct() : sound.wrong();   // [D7-7] 퀴즈는 말 대신 효과음만: 정답 '띠링!', 오답 '삐빅'
    if (res.retry) {
      this.add('model quiz-result', `<p class="fb-title">${res.correct ? '✅ 이번엔 맞혔어요!' : `❌ 이번에도 아쉬워요. 정답은 ${q.answerIndex + 1}번이에요.`}</p>`);
      this.postExplanation(q, 'full');
      return;
    }
    const group = AFFECT_GROUPS[rec.affect.group];
    this.add('model quiz-result', `<p class="fb-title">${res.correct ? '✅ 정답' : '❌ 오답'}
      <span class="affect-chip score" title="문제를 푸는 동안의 표정">표정: ${esc(group?.label ?? '–')}</span>
      ${d.tag ? `<span class="tag-chip">${esc(d.tag)}</span>` : ''}</p>`);

    // 2~3. 규칙표 결정은 이미 났고, 그동안 다음 문제를 미리 준비하며 AI 피드백을 받는다
    this.quiz.prepareNext();
    const fb = await this.feedback(q, rec, res.correct);
    this.dispatchEvent(new CustomEvent('feedback', { detail: { record: rec, tone: fb.tone, ai: fb.ai, restButton: fb.restButton } }));
    const t = TONES[fb.tone];
    const bubble = this.add('model quiz-fb', `
      <div class="msg-meta"><span class="tone-chip tone-${fb.tone}" title="표정 상태·정답률로 고른 말투">${t.emoji} ${esc(t.label)}</span>
        ${fb.ai ? '' : '<span class="affect-chip" title="AI 응답이 늦거나 실패해서 규칙표 문장으로 대신했어요">규칙표 문장</span>'}</div>
      <div class="msg-body">${miniMarkdown(fb.message)}</div>
      ${fb.quickTip ? `<p class="quick-tip">💡 ${esc(fb.quickTip)}</p>` : ''}`);
    if (fb.restButton) {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = '<button class="btn btn-small btn-primary" data-act="rest">🌿 휴식 도구 열기</button><button class="btn btn-small" data-act="go">계속 풀기</button>';
      bubble.appendChild(row);
      row.querySelector('[data-act=rest]').onclick = () => { row.remove(); this.onRest?.({ reason: 'quiz', pattern: 'calm' }); };
      row.querySelector('[data-act=go]').onclick = () => row.remove();
    }

    // 4. 해설 → 다음 문제 (힌트 재도전이면 힌트부터)
    if (d.hintRetry && !res.correct) {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = '<button class="btn btn-small btn-primary" data-act="hint">💡 힌트 보고 다시 풀기</button><button class="btn btn-small" data-act="reveal">정답 보기</button>';
      bubble.appendChild(row);
      row.querySelector('[data-act=hint]').onclick = () => { row.remove(); this.postQuestion(q, { retry: true }); };
      row.querySelector('[data-act=reveal]').onclick = () => {
        row.remove();
        el.querySelectorAll('.choice')[q.answerIndex]?.classList.add('correct');
        this.add('model quiz-result', `<p>정답은 <strong>${q.answerIndex + 1}번</strong>이에요.</p>`);
        this.postExplanation(q, 'full');
      };
      this.tv.setQuick(QUICK_AFTER);
      return;
    }
    this.postExplanation(q, d.explain);
  }

  /** 규칙표 결정 + 감정 → 가벼운 모델이 말로 (실패하면 규칙표 문장) */
  async feedback(q, rec, correct) {
    const d = rec.decision;
    const a = rec.affect;
    let tone = pickTone({ state: toneStateFor(a), incongruence: null, textValence: null, accuracy: this.quiz.accuracy });
    if (!correct && tone === 'challenge') tone = 'coach';   // 방금 틀렸는데 "도전"을 부추기지 않는다
    const fallback = { ai: false, tone, message: d.msg, quickTip: '', restButton: !!d.suggestRest };
    const wait = this.add('model', typingHtml(''));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), QUIZ.FEEDBACK_TIMEOUT_MS);
    try {
      const recent = this.quiz.records.slice(-5);
      const { json } = await generate('quizFeedback', {
        system: QUIZ_FEEDBACK_SYSTEM,
        prompt: buildQuizFeedbackPrompt({
          correct, question: q.question, choices: q.choices,
          studentAnswer: `${rec.choiceIndex + 1}번 ${q.choices[rec.choiceIndex]}`,
          correctAnswer: d.hintRetry && !correct ? '(힌트 재도전이라 아직 알려 주지 않음)' : `${q.answerIndex + 1}번 ${q.choices[q.answerIndex]}`,
          explanation: d.explain === 'short' ? q.shortExplanation : q.explanation,
          level: LEVELS[rec.level]?.label, nextLevel: LEVELS[d.nextLevel]?.label,
          affectGroup: a.group, affectLabel: AFFECT_GROUPS[a.group]?.label,
          valence: a.mean?.valence, arousal: a.mean?.arousal, focus: a.mean?.focus, stress: a.mean?.stress,
          selfTouch: (a.selfTouchShare ?? 0) >= 0.2,
          decision: d, frustratedStreak: d.frustratedStreak,
          recentAccuracy: recent.length ? recent.filter((r) => r.correct).length / recent.length : null,
          tone, toneLabel: TONES[tone].label,
          progress: this.quiz.progressStats(),
          recentFeedback: this.recentFeedback.slice(-3),
        }),
        schema: QUIZ_FEEDBACK_SCHEMA,
        maxOutputTokens: 900,
        signal: ctrl.signal,
        noRetry: true,                       // 429면 기다리지 않고 바로 규칙표 문장으로
      });
      const message = String(json?.message ?? '').trim();
      if (!message) return fallback;
      // 최근 피드백 3개는 다음 프롬프트에 넣어 표현이 겹치지 않게 한다 (메모리에만, 세션 기록에는 남기지 않음)
      this.recentFeedback.push(message.slice(0, 300));
      if (this.recentFeedback.length > 3) this.recentFeedback.shift();
      return {
        ai: true, tone, message: message.slice(0, 900),
        quickTip: String(json.quickTip ?? '').trim().slice(0, 200),
        // AI가 휴식을 권해도 규칙표·스트레스 지속 조건일 때만 버튼을 붙인다
        restButton: restButtonAllowed(d),   // [D7-2] AI 응답과 관계없이 규칙표(연속 2문제 스트레스)만 따른다
      };
    } catch (e) {
      console.info('퀴즈 피드백을 규칙표 문장으로 대신했어요:', e?.kind ?? e?.message ?? e);
      return fallback;
    } finally {
      clearTimeout(timer);
      wait.remove();
    }
  }

  /** 해설·출처 말풍선 + 다음 단계 버튼 */
  postExplanation(q, explain) {
    const short = explain === 'short';
    const el = this.add('model quiz-explain', `
      <p class="fb-explain">📖 ${esc(short ? q.shortExplanation : q.explanation)}</p>
      ${short && q.explanation !== q.shortExplanation ? `<details><summary>자세한 해설</summary><p>${esc(q.explanation)}</p></details>` : ''}
      ${sourcesHtml(q)}`);
    const row = document.createElement('div');
    row.className = 'row';
    const done = this.quiz.setDone;
    row.innerHTML = `<button class="btn btn-small btn-primary" data-act="next">${done ? '세트 결과 보기' : '다음 문제 →'}</button>`;
    el.appendChild(row);
    row.querySelector('[data-act=next]').onclick = () => {
      row.remove();
      if (this.quiz.setDone) this.postSetSummary(); else this.askNext();
    };
    this.tv.setQuick(QUICK_AFTER);
  }

  postSetSummary() {
    const s = this.quiz.summarizeSet();
    const fmt = (v) => (v == null ? '–' : Math.round(v));
    const groups = Object.entries(s.groups).map(([g, n]) => `${esc(AFFECT_GROUPS[g].label)} ${n}문제`).join(' · ');
    let advice;
    if (s.suggestRest || (s.stress != null && s.stress >= 50)) advice = '긴장이 높았어요. 5분 정도 쉬고 다음 세트를 시작하면 좋겠어요.';
    else if (s.focus != null && s.focus < 50) advice = '집중이 흐트러진 순간이 많았어요. 잠깐 자세를 고치고 물 한 잔 어때요?';
    else advice = '좋은 흐름이에요. 이대로 다음 세트를 이어 가도 좋아요.';
    const el = this.add('model set-summary', `
      <h4>세트 ${s.set} 결과</h4>
      <div class="stat-row">
        <div class="stat"><span class="stat-num">${s.correct}/${s.total}</span><span class="stat-label">정답</span></div>
        <div class="stat score"><span class="stat-num">${fmt(s.focus)}</span><span class="stat-label">평균 집중도</span></div>
        <div class="stat score"><span class="stat-num">${fmt(s.stress)}</span><span class="stat-label">평균 스트레스</span></div>
        <div class="stat"><span class="stat-num">${LEVELS[s.endLevel].label}</span><span class="stat-label">다음 난이도</span></div>
      </div>
      ${groups ? `<p class="small score">푸는 동안의 표정: ${groups}</p>` : ''}
      ${s.incongruent ? `<p class="small">맞혔지만 헷갈려 보였던 문제 ${s.incongruent}개 — 해설을 한 번 더 보면 좋아요.</p>` : ''}
      <p class="advice">${esc(advice)}</p>
      <div class="row">
        <button class="btn btn-small btn-primary" data-act="next-set">다음 세트 시작</button>
        <button class="btn btn-small" data-act="rest">🌿 쉬었다 할게요</button>
        <button class="btn btn-small btn-ghost" data-act="exit">범위 바꾸기</button>
      </div>`);
    const row = el.querySelector('.row');
    el.querySelector('[data-act=next-set]').onclick = () => { row.remove(); this.quiz.nextSet(); this.renderHead(); this.askNext(); };
    el.querySelector('[data-act=rest]').onclick = () => this.onRest?.({ reason: 'quiz', pattern: 'auto' });
    el.querySelector('[data-act=exit]').onclick = () => { row.remove(); this.exit(); };
  }
}

function sourcesHtml(q) {
  if (!q.sources.length) return '<p class="sources muted small">📄 출처: 선택한 자료 범위 (정확한 쪽을 찾지 못했어요)</p>';
  return `<p class="sources">${q.sources.map((s) => `<span class="src-chip" title="${esc(s.file)}">📄 ${esc(s.label)}</span>`).join(' ')}</p>`;
}
