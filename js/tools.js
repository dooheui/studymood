/**
 * tools.js — ✨ 감정 맞춤형 AI 정서 전환 도구 (교수님 예시 4번, 설계 결정 D8-3)
 *
 *   🎵 ISO 플레이리스트 · 🍵 기분 전환 푸드 · 🎨 컬러 테라피 · 💬 공감·재평가 문구
 *   ✍️ 즉석 시 · 📓 감정 일기 · 🫁 4-7-8 심박 안정 호흡(휴식 탭으로)
 *
 * 흐름: 도구 버튼 → 지금 감정(6종 확률·V–A·사분면·학습 상태)을 프롬프트에 넣어 Gemini 호출(JSON)
 *       → 카드로 보여 줌 → 1분 뒤 V–A 변화를 카드에 덧붙임 (Affective Loop: 개입 → 변화)
 * 기록: sessionLog 'tool' 이벤트 {tool, emotion, before, after} — 결과 문장은 남기지 않는다.
 */
import { EMOTIONS6, STATES } from './config.js';
import { generate, getApiKey, keyEvents } from './gemini.js';
import { TOOL_SYSTEM, TOOL_SPECS, buildToolPrompt } from './prompts.js';
import { computeEmotions, quadrantOf, quadrantText } from './emotion6.js';
import { esc } from './ui.js';

const TOOLS = [
  { key: 'playlist', icon: '🎵', name: 'ISO 플레이리스트', sub: '지금 감정에서 시작해 공부 모드로' },
  { key: 'food', icon: '🍵', name: '기분 전환 푸드', sub: '편의점에서 바로' },
  { key: 'color', icon: '🎨', name: '컬러 테라피', sub: '오늘의 색' },
  { key: 'reframe', icon: '💬', name: '공감·재평가 문구', sub: '다르게 바라보기' },
  { key: 'poem', icon: '✍️', name: '즉석 시', sub: '감정 기반 창작시' },
  { key: 'diary', icon: '📓', name: '감정 일기', sub: '오늘 공부 흐름 기록' },
  { key: 'breath', icon: '🫁', name: '4-7-8 심박 안정 호흡', sub: '휴식 탭에서 호흡 가이드', wide: true },
];
const AFTER_SEC = 60;

export class ToolsView {
  /**
   * @param {HTMLElement} root
   * @param {object} o { engine, log, quiz, onRest, onOpenSettings }
   */
  constructor(root, { engine, log, quiz, onRest, onOpenSettings }) {
    this.root = root;
    this.engine = engine;
    this.log = log;
    this.quiz = quiz;
    this.onRest = onRest;
    this.onOpenSettings = onOpenSettings;
    this.busy = false;
    this.render();
    keyEvents.addEventListener('change', () => this.updateKey());
  }

  render() {
    this.root.innerHTML = `
      <div class="tools">
        <div class="tools-head">
          <div><strong>✨ 감정 맞춤형 AI 정서 전환 도구</strong>
            <p class="small muted">지금 표정에서 읽은 감정에 맞춰 만들어요. ISO 원리: 지금 감정에서 시작해 공부하기 좋은 상태로 조금씩 옮겨 가요.</p></div>
          <span class="tools-now score"></span>
        </div>
        <p class="tools-nokey note-box small" hidden>🔑 AI 도구를 쓰려면 API 키가 필요해요. <button class="link-btn" data-act="settings">API 키 입력하기</button> (4-7-8 호흡은 키 없이도 돼요)</p>
        <div class="tool-grid">
          ${TOOLS.map((t) => `<button class="tool-btn${t.wide ? ' wide' : ''}" data-tool="${t.key}">
            <span class="tool-icon">${t.icon}</span><span><strong>${esc(t.name)}</strong><small>${esc(t.sub)}</small></span></button>`).join('')}
        </div>
        <div class="tool-out" aria-live="polite"></div>
      </div>`;
    this.out = this.root.querySelector('.tool-out');
    this.root.querySelectorAll('[data-tool]').forEach((b) => { b.onclick = () => this.run(b.dataset.tool); });
    this.root.querySelector('[data-act=settings]').onclick = () => this.onOpenSettings?.();
    this.engine.addEventListener('sample', () => this.updateNow());
    this.updateKey();
  }

  updateKey() {
    const has = !!getApiKey();
    this.root.querySelector('.tools-nokey').hidden = has;
    this.root.querySelectorAll('[data-tool]').forEach((b) => { b.disabled = this.busy || (!has && b.dataset.tool !== 'breath'); });
  }

  current() {
    const last = this.engine.history.at(-1);
    const avg = this.engine.getAverage(3);
    const s = avg ? { ...last, ...avg } : last;
    if (!s) return null;
    return { s, emo: computeEmotions(s) };
  }

  updateNow() {
    if (this.root.hidden || this.root.offsetParent === null) return;
    const el = this.root.querySelector('.tools-now');
    const c = this.current();
    if (!el || !c) return;
    const E = EMOTIONS6[c.emo.top];
    el.textContent = `지금: ${E.emoji} ${E.label} ${Math.round(c.emo.topProb * 100)}%`;
  }

  /** 세션 요약 (일기·회고용, 대화 내용 없이 수치만) */
  sessionText() {
    const min = Math.max(1, Math.round((Date.now() - this.log.startedAt) / 60000));
    const recs = this.quiz.records;
    const rests = this.log.of('rest').filter((e) => e.phase === 'end').length;
    const hist = this.engine.history.filter((h) => h.faceVisible || h.debug);
    const qCount = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
    for (const h of hist) qCount[quadrantOf(h.valence, h.arousal)]++;
    const qText = hist.length
      ? Object.entries(qCount).filter(([, n]) => n).sort((a, b) => b[1] - a[1])
        .map(([q, n]) => `${quadrantText(Number(q))} ${Math.round((n / hist.length) * 100)}%`).join(', ')
      : '표정 기록 없음';
    const states = {};
    for (const h of hist) states[h.state] = (states[h.state] ?? 0) + 1;
    const stText = Object.entries(states).sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([k, n]) => `${STATES[k]?.label ?? k} ${Math.round((n / hist.length) * 100)}%`).join(', ');
    return `공부 시간 약 ${min}분 / 퀴즈 ${recs.length}문제 중 ${recs.filter((r) => r.correct).length}문제 정답 / 휴식 ${rests}번\n` +
      `V–A 사분면 분포: ${qText}\n학습 상태 분포: ${stText || '기록 없음'}`;
  }

  async run(tool) {
    if (tool === 'breath') {
      this.log.add('tool', { tool, emotion: this.current()?.emo.top ?? null });
      this.onRest?.({ reason: 'tool', pattern: 'p478' });
      return;
    }
    if (this.busy || !getApiKey()) return;
    const c = this.current();
    const t = TOOLS.find((x) => x.key === tool);
    const emo = c?.emo ?? computeEmotions({ valence: 0, arousal: 0, bs: {} });
    const E = EMOTIONS6[emo.top];
    const probsText = Object.entries(emo.probs).sort((a, b) => b[1] - a[1])
      .map(([k, p]) => `${EMOTIONS6[k].label} ${Math.round(p * 100)}%`).join(', ');
    const before = this.engine.getAverage(10);
    this.busy = true;
    this.updateKey();
    const card = document.createElement('div');
    card.className = 'tool-card';
    card.innerHTML = `<div class="tool-card-head">${t.icon} <strong>${esc(t.name)}</strong>
      <span class="emo-chip" style="--c:${E.color}">${E.emoji} ${esc(E.label)}</span></div>
      <p class="typing"><span></span><span></span><span></span> 지금 감정에 맞춰 만드는 중…</p>`;
    this.out.prepend(card);
    try {
      const { json } = await generate('tool', {
        system: TOOL_SYSTEM,
        prompt: buildToolPrompt(tool, {
          emotionLabel: `${E.label} (${Math.round(emo.topProb * 100)}%)`, probsText,
          valence: c?.s.valence, arousal: c?.s.arousal, quadrantText: quadrantText(emo.quadrant),
          learningState: STATES[c?.s.state]?.label ?? '측정 안 됨', sessionText: this.sessionText(),
        }),
        schema: TOOL_SPECS[tool].schema,
        maxOutputTokens: 2048,
      });
      card.querySelector('.typing').outerHTML = renderResult(tool, json);
      if (tool === 'color' && /^#[0-9a-f]{6}$/i.test(json.hex ?? '')) card.style.setProperty('--tint', json.hex);
      if (tool === 'diary') bindDiary(card);
      const ev = this.log.add('tool', { tool, emotion: emo.top, before });
      // 1분 뒤 변화 (Affective Loop)
      setTimeout(() => {
        const after = this.engine.getAverage(10);
        ev.after = after;
        if (!before || !after || !card.isConnected) return;
        const dv = after.valence - before.valence;
        const da = after.arousal - before.arousal;
        const f = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;
        card.insertAdjacentHTML('beforeend', `<p class="small muted tool-after score">⏱ 1분 뒤 변화: 정서가 ${f(dv)} · 각성 ${f(da)}</p>`);
      }, AFTER_SEC * 1000);
    } catch (e) {
      card.querySelector('.typing').outerHTML = `<p class="small">⚠️ ${esc(e.message ?? e)}</p>`;
    } finally {
      this.busy = false;
      this.updateKey();
    }
  }
}

const PHASE = { match: '지금 감정에 맞추기', bridge: '옮겨 가기', target: '공부 모드로' };
const yt = (q) => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`;

function renderResult(tool, j) {
  switch (tool) {
    case 'playlist':
      return `<p>${esc(j.intro)}</p><ol class="song-list">${(j.songs ?? []).map((s) => `<li>
        <span class="phase-chip ph-${esc(s.phase)}">${esc(PHASE[s.phase] ?? s.phase)}</span>
        <a href="${yt(`${s.artist} ${s.title}`)}" target="_blank" rel="noopener noreferrer"><strong>${esc(s.title)}</strong> — ${esc(s.artist)}</a>
        <small>${esc(s.why)}</small></li>`).join('')}</ol>
        <p class="small muted">곡 이름을 누르면 유튜브 검색이 새 탭으로 열려요.</p>`;
    case 'food':
      return `<ul class="food-list">${(j.items ?? []).map((x) => `<li><strong>${esc(x.name)}</strong><br>${esc(x.why)}<br><small>💡 ${esc(x.tip)}</small></li>`).join('')}</ul>`;
    case 'color':
      return `<div class="color-row"><span class="swatch" style="background:${/^#[0-9a-f]{6}$/i.test(j.hex ?? '') ? j.hex : '#ccc'}"></span>
        <div><strong>${esc(j.name)}</strong> <code>${esc(j.hex)}</code><p>${esc(j.why)}</p><p class="small">💡 ${esc(j.howToUse)}</p></div></div>`;
    case 'reframe':
      return `<p class="empathy">🤗 ${esc(j.empathy)}</p><ul>${(j.reappraisals ?? []).map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
        <p class="small">👣 지금 해 볼 것: ${esc(j.smallStep)}</p>`;
    case 'poem':
      return `<div class="poem"><p class="poem-title">「${esc(j.title)}」</p>${(j.lines ?? []).map((l) => `<p>${esc(l)}</p>`).join('')}</div>
        <p class="small muted">AI가 지금 감정을 소재로 새로 쓴 시예요.</p>`;
    case 'diary':
      return `<p class="poem-title">${esc(j.title)}</p>
        <textarea class="diary-text" rows="6">${esc(j.body)}</textarea>
        <p class="small">✏️ ${esc(j.question)}</p>
        <div class="row"><button class="btn btn-small" data-act="copy">📋 복사</button>
        <span class="small muted">일기는 저장하지 않아요. 남기고 싶으면 복사해 두세요.</span></div>`;
    default:
      return `<pre>${esc(JSON.stringify(j, null, 2))}</pre>`;
  }
}

function bindDiary(card) {
  const btn = card.querySelector('[data-act=copy]');
  btn.onclick = async () => {
    try { await navigator.clipboard.writeText(card.querySelector('.diary-text').value); btn.textContent = '✅ 복사됨'; }
    catch { card.querySelector('.diary-text').select(); btn.textContent = 'Ctrl+C로 복사해 주세요'; }
  };
}
