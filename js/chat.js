/**
 * chat.js — 감정 반응형 튜터 챗봇
 *
 * 메시지 하나를 보낼 때의 흐름 (설계 결정 D3-2, D3-3)
 *   1. 위기 표현 1차 확인 (브라우저 안 정규식) → 걸리면 AI를 부르지 않고 위기 안내 카드
 *   2. 최근 3초 표정 평균 (V, A, 스트레스, 상태, 입만 웃는 미소 비율)
 *   3. 글의 정서 추정 (가벼운 모델, JSON) → crisis=true면 위기 안내 카드
 *   4. 불일치② 판정 (policy.detectIncongruence) → 답변 톤 선택 (policy.pickTone)
 *   5. 질문과 관련된 학습 자료 조각 검색 (BM25)
 *   6. 실시간 변수를 System Prompt에 주입(prompts.buildTutorSystem) → 기본 모델로 답변
 *   7. 세션 기록에는 톤·불일치 여부·수치만 남기고 대화 내용은 남기지 않는다
 *
 * 대화 내용은 이 탭의 메모리에만 있고 저장하지 않는다. "대화 지우기"나 새로고침으로 사라진다.
 */
import { CHAT, STATES, LEVELS, TIMING, QUIZ } from './config.js';
import { generate, getApiKey, keyEvents } from './gemini.js';
import {
  TEXT_AFFECT_SYSTEM, TEXT_AFFECT_SCHEMA, buildTextAffectPrompt,
  buildTutorSystem, buildTutorUserTurn, CRISIS_MESSAGE, buildTalkSystem,
} from './prompts.js';
import { detectIncongruence, pickTone, TONES } from './policy.js';
import { esc } from './ui.js';

const CRISIS_RE = new RegExp(CHAT.CRISIS_PATTERNS.join('|'));
const RESPECT_MS = 10 * 60 * 1000;   // "괜찮아요, 계속할게요"를 고른 뒤 이 시간 동안은 불일치를 다시 묻지 않는다

const clamp = (x) => Math.max(-1, Math.min(1, Number(x) || 0));

export class TutorSession {
  /** mode: 'study'(튜터, 기본) | 'talk'(💬 대화하기 — 같은 파이프라인, 다른 System Prompt, 자료 없음) */
  constructor({ engine, materials, quiz, log, mode = 'study' }) {
    this.mode = mode;
    this.engine = engine;
    this.materials = materials;
    this.quiz = quiz;
    this.log = log;
    this.history = [];            // [{ role: 'user'|'model', text }]
    this.respectedAt = 0;
  }

  clear() { this.history = []; }

  /** 최근 N초 표정 요약 (불일치 판단·프롬프트용) */
  faceSnapshot(sec = CHAT.FACE_WINDOW_SEC) {
    const since = Date.now() - sec * 1000;
    const rows = this.engine.history.filter((h) => h.t >= since && (h.faceVisible || h.debug));
    if (!rows.length) return null;
    const mean = (k) => rows.reduce((a, r) => a + r[k], 0) / rows.length;
    const count = {};
    for (const r of rows) count[r.state] = (count[r.state] ?? 0) + 1;
    const state = Object.entries(count).sort((a, b) => b[1] - a[1])[0][0];
    return {
      valence: mean('valence'), arousal: mean('arousal'), stress: mean('stress'), focus: mean('focus'),
      state, stateLabel: STATES[state]?.label ?? state,
      maskedSmileShare: rows.filter((r) => r.duchenne === false).length / rows.length,
    };
  }

  recentAccuracy(n = 5) {
    const recs = this.quiz.records.slice(-n);
    return recs.length ? recs.filter((r) => r.correct).length / recs.length : null;
  }

  /** 방금 푼 퀴즈 문제 (튜터가 "방금 틀린 문제"를 설명할 수 있게) */
  lastQuizText() {
    const rec = this.quiz.records.at(-1);
    if (!rec) return null;
    const q = this.quiz.current?.q?.question === rec.question ? this.quiz.current.q : null;
    const pick = q ? `학생 답 "${q.choices[rec.choiceIndex]}", 정답 "${q.choices[rec.answerIndex]}"` : '';
    return `"${rec.question}" → ${rec.correct ? '정답' : '오답'}${pick ? ` (${pick})` : ''}`;
  }

  /** 지금 푸는 중인(아직 답하지 않은) 문제 — 튜터가 정답을 말하지 않고 힌트만 주게 (D5-4) */
  /** 대화하기 프롬프트용 퀴즈 진행 상황 한 줄 (문제 내용은 넣지 않음) */
  quizStatusText() {
    const q = this.quiz;
    if (!q.records.length && !q.current) return '아직 퀴즈를 풀지 않음';
    const acc = q.accuracy == null ? '' : `, 지금까지 정답률 ${Math.round(q.accuracy * 100)}%`;
    return q.current && !q.setDone ? `퀴즈 세트 ${q.setIndex} 진행 중 (${q.inSet}/${QUIZ.SET_SIZE}문제 답함${acc})` : `퀴즈 쉬는 중${acc}`;
  }

  currentQuestionText() {
    const cur = this.quiz.current;
    if (!this.quiz.answering || !cur) return null;
    return `"${cur.q.question}" 보기: ${cur.q.choices.map((c, i) => `${i + 1}) ${c}`).join(' / ')}`;
  }

  async estimateTextAffect(message) {
    try {
      const { json } = await generate('textAffect', {
        system: TEXT_AFFECT_SYSTEM, prompt: buildTextAffectPrompt(message), schema: TEXT_AFFECT_SCHEMA, maxOutputTokens: 256,
      });
      return {
        valence: clamp(json.valence), arousal: clamp(json.arousal),
        selfReport: json.selfReport ?? 'none', crisis: json.crisis === true, label: String(json.label ?? '').slice(0, 12),
      };
    } catch (e) {
      console.warn('글 정서 추정 실패 — 불일치 판단 없이 답변합니다.', e);
      return null;
    }
  }

  /**
   * @returns {Promise<{kind:'crisis'} | {kind:'reply', text, meta}>}
   */
  async send(message) {
    message = message.trim().slice(0, CHAT.MAX_INPUT_CHARS);

    // 1. 위기 표현: AI에 보내기 전에 브라우저 안에서 먼저 확인
    if (CRISIS_RE.test(message)) {
      this.log.add('crisis', { source: 'local' });
      return { kind: 'crisis' };
    }

    // 2~3. 표정 요약 + 글 정서 (글 정서 추정은 가벼운 모델)
    const face = this.faceSnapshot();
    const text = await this.estimateTextAffect(message);
    if (text?.crisis) {
      this.log.add('crisis', { source: 'ai' });
      return { kind: 'crisis' };
    }

    // 4. 불일치② + 톤
    const detected = detectIncongruence(text, face);
    // "괜찮아요, 계속할게요"를 고른 뒤에는 유형 A(지쳐 보이는데 괜찮다고 함)만 다시 묻지 않는다.
    // 유형 B(웃으면서 힘들다고 함)는 컨디션을 묻는 게 아니라 말투만 가볍게 하는 것이라 그대로 판정한다.
    const respected = Date.now() - this.respectedAt < RESPECT_MS;
    const inc = respected && detected.type === 'A'
      ? { ...detected, isIncongruent: false, type: null, suppressed: 'A' }
      : detected;
    const accuracy = this.recentAccuracy();
    const tone = pickTone({ state: face?.state ?? this.engine.state, incongruence: inc, textValence: text?.valence, accuracy });

    // 5. 관련 학습 자료 (대화하기 모드는 자료를 쓰지 않는다)
    const talk = this.mode === 'talk';
    const chunks = talk ? [] : await this.materials.searchContext(message);

    // 6. 실시간 변수 → System Prompt
    const vars = {
      currentState: face?.state ?? 'unknown',
      stateLabel: face?.stateLabel ?? '측정 안 됨',
      faceAvailable: !!face,
      valence: face?.valence, arousal: face?.arousal, focus: face?.focus, stress: face?.stress,
      textValence: text?.valence, textArousal: text?.arousal, textLabel: text?.label,
      isIncongruent: inc.isIncongruent,
      incongruenceType: inc.type,
      incongruenceText: inc.text,
      userChoseContinue: respected,
      recentAccuracy: accuracy,
      currentLevel: LEVELS[this.quiz.level]?.label ?? '보통',
      studyMode: this.materials.readiness().ok ? this.materials.describeScope() : '선택한 자료 없음',
      tone, toneLabel: TONES[tone].label,
      lastQuiz: this.lastQuizText(),
      currentQuestion: this.currentQuestionText(),
      quizStatus: this.quizStatusText(),
    };
    const system = talk ? buildTalkSystem(vars) : buildTutorSystem(vars);
    const past = this.history.slice(-CHAT.HISTORY_TURNS * 2).map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
    const contents = [...past, { role: 'user', parts: [{ text: talk ? message : buildTutorUserTurn(message, chunks) }] }];

    const res = await generate('chat', { system, contents, maxOutputTokens: talk ? 1024 : 2048 });
    let reply = res.text.trim();
    // [D12-2] 푸는 중인 문제의 정답 번호·정답 보기 문장이 답변에 들어가면 코드가 한 번 더 거른다
    //   (프롬프트 규칙 8만으로는 LLM이 가끔 "보기(4번)를 보세요"처럼 정답을 말한 일이 있었음)
    const cur = !talk && this.quiz.answering ? this.quiz.current : null;
    let hintGuarded = false;
    if (cur) {
      const g = guardHint(reply, cur.q);
      reply = g.text;
      hintGuarded = g.changed;
      if (g.changed) this.log.add('hint-guard', { removed: g.removed });
    }

    this.history.push({ role: 'user', text: message }, { role: 'model', text: reply });
    const meta = {
      tone, incongruence: inc, face, text, hintGuarded,
      sources: [...new Set(chunks.map((c) => c.label))], model: res.model, system,
    };
    // 7. 기록 (내용 없이 수치만). 대화하기는 모드·톤·불일치 여부만 남긴다 (D6-4)
    if (talk) {
      this.log.add('chat', { mode: 'talk', tone, incongruent: inc.isIncongruent, incType: inc.type });
      return { kind: 'reply', text: reply, meta };
    }
    this.log.add('chat', {
      mode: 'study',
      tone, incongruent: inc.isIncongruent, incType: inc.type, suppressed: inc.suppressed ?? null,
      textV: text?.valence ?? null, textA: text?.arousal ?? null,
      faceV: face?.valence ?? null, faceA: face?.arousal ?? null, distance: inc.distance,
    });
    return { kind: 'reply', text: reply, meta };
  }
}

// ─────────────────────────────────────────────────────────
// 화면
// ─────────────────────────────────────────────────────────
const QUICK = [
  '방금 푼 문제를 다시 설명해 줘',
  '이 개념을 쉬운 예시로 알려 줘',
  '괜찮아요, 계속할래요',
];

export class TutorView {
  /**
   * @param {HTMLElement} root
   * @param {TutorSession} session
   * @param {object} o  { engine, coach, onRest, onOpenSettings, quick, emptyHtml, placeholder, onBack }
   *   onBack이 있으면 머리에 [📝 퀴즈로 돌아가기] 버튼 (💬 대화하기 탭, D6-4)
   *   퀴즈 대화(quizchat.js)가 이 대화창을 그대로 쓴다: 문제·채점·피드백 말풍선을 같은 대화 기록(.chat-log)에 넣는다.
   */
  constructor(root, session, { engine, coach, onRest, onOpenSettings, quick = QUICK, emptyHtml = null, placeholder = null, onBack = null }) {
    this.emptyHtml = emptyHtml;
    this.placeholder = placeholder;
    this.onBack = onBack;
    this.root = root;
    this.s = session;
    this.engine = engine;
    this.coach = coach;
    this.onRest = onRest;
    this.onOpenSettings = onOpenSettings;
    this.quick = quick;
    this.lastTypedAt = 0;
    this.sending = false;
    this.render();
    keyEvents.addEventListener('change', () => this.updateKeyState());
    engine.addEventListener('state', () => this.updateLive());
    engine.addEventListener('sample', () => { if (!this._liveT || Date.now() - this._liveT > 1000) { this._liveT = Date.now(); this.updateLive(); } });
  }

  /** coach.js가 묻는 "입력 중인가" */
  get typing() {
    const ta = this.root.querySelector('textarea');
    return !!ta?.value.trim() && Date.now() - this.lastTypedAt < TIMING.TYPING_IDLE_SEC * 1000;
  }

  render() {
    this.root.innerHTML = `
      <div class="tutor">
        <div class="tutor-head">
          <span class="tutor-live score" aria-live="off"></span>
          ${this.onBack ? '<button class="btn btn-small" data-act="back">📝 퀴즈로 돌아가기</button>' : ''}
          <button class="btn btn-small btn-ghost" data-act="clear">대화 지우기</button>
        </div>
        <div class="tutor-nokey note-box small" hidden>
          🔑 튜터를 쓰려면 Gemini API 키가 필요해요. <button class="link-btn" data-act="settings">API 키 입력하기</button>
        </div>
        <div class="chat-log" role="log" aria-live="polite">
          <div class="chat-empty">${this.emptyHtml ?? `
            <p><strong>💬 공부하다 막히면 물어보세요.</strong></p>
            <p class="small muted">지금 표정 상태와 퀴즈 기록을 함께 보고, 위로·활력·코칭·도전 중 알맞은 말투로 답해요.
              선택한 공부 자료가 있으면 그 내용을 근거로 설명해요.</p>`}
          </div>
        </div>
        <div class="quick-row"></div>
        <form class="chat-form">
          <textarea rows="2" maxlength="${CHAT.MAX_INPUT_CHARS}" placeholder="${esc(this.placeholder ?? '질문을 입력하세요 (Enter 보내기 · Shift+Enter 줄바꿈)')}"></textarea>
          <button class="btn btn-primary" type="submit">보내기</button>
        </form>
        <p class="small muted chat-privacy">🔒 대화는 이 탭에만 있고 저장하지 않아요. AI에는 글과 감정 숫자만 보내고 얼굴 영상은 보내지 않아요.</p>
      </div>`;
    this.log = this.root.querySelector('.chat-log');
    const form = this.root.querySelector('.chat-form');
    const ta = form.querySelector('textarea');
    ta.addEventListener('input', () => { this.lastTypedAt = Date.now(); });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
    });
    form.addEventListener('submit', (e) => { e.preventDefault(); this.submit(ta.value); });
    this.setQuick(this.quick);
    this.root.querySelector('[data-act=clear]').onclick = () => {
      this.s.clear();
      this.log.innerHTML = '<div class="chat-empty"><p class="small muted">대화를 지웠어요.</p></div>';
      this.onClear?.();   // 퀴즈 대화: 풀던 문제가 있으면 다시 보여 준다
    };
    this.root.querySelector('[data-act=settings]').onclick = () => this.onOpenSettings?.();
    this.root.querySelector('[data-act=back]')?.addEventListener('click', () => this.onBack());
    this.updateKeyState();
    this.updateLive();
  }

  /** 빠른 질문 버튼 바꾸기 (퀴즈 진행 상황에 맞게) */
  setQuick(list) {
    this.quick = list;
    const row = this.root.querySelector('.quick-row');
    row.innerHTML = list.map((q) => `<button class="chip-btn" data-quick="${esc(q)}">${esc(q)}</button>`).join('');
    row.querySelectorAll('[data-quick]').forEach((b) => { b.onclick = () => this.submit(b.dataset.quick); });
    this.updateKeyState();
  }

  /** 빈 대화 안내 바꾸기 */
  setEmpty(html) {
    const e = this.root.querySelector('.chat-empty');
    if (e) e.innerHTML = html;
  }

  updateKeyState() {
    const has = !!getApiKey();
    this.root.querySelector('.tutor-nokey').hidden = has;
    this.root.querySelectorAll('.chat-form textarea, .chat-form button, [data-quick]').forEach((el) => { el.disabled = !has || this.sending; });
  }

  updateLive() {
    const el = this.root.querySelector('.tutor-live');
    if (!el) return;
    const st = STATES[this.engine.state] ?? STATES.neutral;
    el.textContent = `지금 반영 중인 상태: ${st.emoji} ${st.label}`;
  }

  async submit(raw) {
    const message = raw.trim();
    if (!message || this.sending) return;
    if (!getApiKey()) { this.updateKeyState(); return; }
    const ta = this.root.querySelector('textarea');
    ta.value = '';
    this.root.querySelector('.chat-empty')?.remove();
    this.addBubble('user', `<p>${esc(message)}</p>`);
    this.sending = true;
    this.updateKeyState();
    const wait = this.addBubble('model', '<p class="typing"><span></span><span></span><span></span> 상태를 읽고 답을 준비하는 중…</p>');
    let kind = 'error';
    try {
      const res = await this.s.send(message);
      kind = res.kind;
      wait.remove();
      if (res.kind === 'crisis') this.addCrisis();
      else this.addReply(res);
    } catch (e) {
      wait.remove();
      this.addBubble('model error', `<p>⚠️ ${esc(e.message ?? e)}</p>`);
    } finally {
      this.sending = false;
      this.updateKeyState();
      this.onAfterExchange?.(kind);   // [D7-6] 퀴즈 대화: 풀던 문제를 대화 맨 아래로 다시 내린다
      ta.focus();
    }
  }

  addBubble(role, html) {
    const el = document.createElement('div');
    el.className = `msg ${role}`;
    el.innerHTML = html;
    this.log.appendChild(el);
    this.log.scrollTop = this.log.scrollHeight;
    return el;
  }

  addReply({ text, meta }) {
    const t = TONES[meta.tone];
    const inc = meta.incongruence;
    const chips = [
      `<span class="tone-chip tone-${meta.tone}" title="표정 상태·불일치·정답률로 고른 답변 톤">${t.emoji} ${esc(t.label)}</span>`,
      inc.isIncongruent ? `<span class="tag-chip" title="${esc(inc.reasons.join(', '))}">불일치② 유형 ${inc.type}</span>` : '',
      meta.text ? `<span class="affect-chip score" title="글에서 추정한 정서">글: ${esc(meta.text.label || '–')}</span>` : '',
      meta.face ? `<span class="affect-chip score" title="최근 3초 표정">표정: ${esc(meta.face.stateLabel)}</span>` : '',
    ].join(' ');
    const el = this.addBubble('model', `
      <div class="msg-meta">${chips}</div>
      <div class="msg-body">${miniMarkdown(text)}</div>
      ${meta.sources.length ? `<p class="sources">${meta.sources.map((s) => `<span class="src-chip">📄 ${esc(s)}</span>`).join(' ')}</p>` : ''}
      <details class="prompt-peek"><summary>이번 답변에 넣은 감정 변수 보기</summary><pre>${esc(extractVars(meta.system))}</pre></details>`);
    // 불일치 유형 A: 쉬기 / 계속하기 중 학생이 고르게 한다
    if (inc.isIncongruent && inc.type === 'A') {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = '<button class="btn btn-small btn-primary" data-act="rest">🌿 잠깐 쉬기</button><button class="btn btn-small" data-act="go">괜찮아요, 계속할게요</button>';
      el.appendChild(row);
      row.querySelector('[data-act=rest]').onclick = () => { row.remove(); this.onRest?.({ reason: 'tutor', pattern: 'auto' }); };
      row.querySelector('[data-act=go]').onclick = () => {
        row.outerHTML = '<p class="small muted">알겠어요, 그 판단을 믿을게요. 한동안은 다시 묻지 않을게요. 💪</p>';
        this.s.respectedAt = Date.now();
        this.coach?.respectUser('stress');
      };
    } else if (this.s.mode === 'talk' && CHAT.INCONGRUENCE.FACE_STATES.includes(meta.face?.state)) {
      // 대화하기: 표정이 지쳐 보이면 쉬기를 고를 수 있게 (강요하지 않음)
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = '<button class="btn btn-small" data-act="rest">🌿 휴식 도구 열기</button>';
      el.appendChild(row);
      row.querySelector('[data-act=rest]').onclick = () => { row.remove(); this.onRest?.({ reason: 'talk', pattern: 'auto' }); };
    }
  }

  addCrisis() {
    const c = CRISIS_MESSAGE;
    const el = this.addBubble('model crisis', `
      <p class="crisis-title">💛 ${esc(c.title)}</p>
      <p>${esc(c.body)}</p>
      <ul>${c.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
      <p class="small">${esc(c.note)}</p>
      <div class="row"><button class="btn btn-small" data-act="ok">확인했어요</button></div>`);
    el.querySelector('[data-act=ok]').onclick = (e) => e.target.closest('.row').remove();
  }
}

/** System Prompt에서 [실시간 학습자 상태] 블록만 꺼내 보여 준다 (시연·보고서용) */
/**
 * [D12-2] 힌트 정답 노출 거르기 — 문제를 푸는 중에 AI 답변이 정답 번호나 정답 보기 문장을 말하면
 * 그 문장을 빼고, 남는 내용이 없으면 일반 힌트로 바꾼다. (오답 보기 번호를 말하는 건 그대로 둔다)
 * @returns {{ text: string, changed: boolean, removed: number }}
 */
export function guardHint(reply, q) {
  const n = (q?.answerIndex ?? -1) + 1;
  if (n < 1) return { text: reply, changed: false, removed: 0 };
  const circled = '①②③④⑤⑥'[n - 1];
  const answerText = String(q.choices?.[n - 1] ?? '').replace(/\s+/g, ' ').trim();
  const num = `(?<![0-9])${n}(?![0-9])`;
  const leakRe = new RegExp([
    `${num}\\s*번`,                                  // 4번, 4 번
    `보기\\s*[(\\[]?\\s*${num}`,                       // 보기 4, 보기(4
    `${num}\\s*\\)`,                                  // 4)
    `정답\\s*(은|는|이|:|=)?\\s*[(\\[]?\\s*${num}`,          // 정답은 4
    circled,
  ].join('|'));
  const norm = (t) => t.replace(/\s+/g, ' ');
  const leaks = (t) => leakRe.test(t) || (answerText.length >= 4 && norm(t).includes(answerText));
  if (!leaks(reply)) return { text: reply, changed: false, removed: 0 };
  // 문장 단위로 나눠 정답이 들어간 문장만 뺀다 (줄바꿈·마침표·물음표·느낌표 기준)
  const parts = reply.split(/(?<=[.!?。]|요\.|다\.)\s+|\n+/).filter((x) => x.trim());
  const kept = parts.filter((x) => !leaks(x));
  const removed = parts.length - kept.length;
  const fallback = '정답은 직접 골라 보면 바로 해설해 드릴게요. 문제의 핵심 단어에 밑줄을 긋고, 보기마다 그 단어와 맞는지 하나씩 비교해 보세요.';
  const text = kept.length && kept.join(' ').length >= 20 ? `${kept.join('\n')}\n\n${fallback}` : fallback;
  return { text, changed: true, removed };
}

function extractVars(system) {
  const m = /\[실시간 학습자 상태[^\]]*\]\n([\s\S]*?)\n\n/.exec(system ?? '');
  return m ? m[1] : '';
}

/** 아주 작은 마크다운: **굵게**, "- " 목록, 줄바꿈 (항상 먼저 이스케이프) */
export function miniMarkdown(text) {
  const lines = esc(text).split('\n');
  let html = '';
  let inList = false;
  for (const line of lines) {
    const li = /^\s*[-•*]\s+(.*)$/.exec(line);
    if (li) {
      if (!inList) { html += '<ul>'; inList = true; }
      html += `<li>${li[1]}</li>`;
      continue;
    }
    if (inList) { html += '</ul>'; inList = false; }
    if (line.trim()) html += `<p>${line}</p>`;
  }
  if (inList) html += '</ul>';
  return html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}
