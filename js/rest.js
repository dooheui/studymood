/**
 * rest.js — 휴식 도구 (휴식 타이머 + 호흡 가이드 + 휴식 전후 비교)
 *
 * 흐름: 시작 화면 → 휴식(호흡 원) → 10초 측정 → 전후 비교 결과
 *   - 휴식 전 값: 시작 직전 10초 평균 (engine.getAverage)
 *   - 휴식 후 값: 휴식이 끝난 뒤 10초 동안 화면을 편하게 바라볼 때의 평균
 *   - 호흡 패턴 "자동": 숨 한 번(들숨→멈춤→날숨)이 끝날 때마다 그 순간의 각성·스트레스로 다시 고른다
 *       각성 ≥ 0.25 또는 스트레스 ≥ 50 → 진정 호흡(4·0·6초, 날숨을 길게)
 *       각성 ≤ −0.15                    → 깨우기 호흡(3·0·3초)
 *       그 밖                           → 균형 호흡(4·2·4초)
 *   - 휴식하는 동안 coach.js의 알림은 멈춘다.
 *
 * 결과는 sessionLog에 'rest' 이벤트로 남는다 (Affective Loop: 개입 → 전후 변화).
 */
import { REST } from './config.js';
import { esc } from './ui.js';
import { sound } from './voice.js';

export const METRICS = [
  { key: 'valence', label: '정서가(V)', fmt: (v) => v.toFixed(2), better: 'up' },
  { key: 'arousal', label: '각성(A)', fmt: (v) => v.toFixed(2), better: 'mid' },
  { key: 'stress', label: '스트레스', fmt: (v) => Math.round(v), better: 'down' },
  { key: 'focus', label: '집중도', fmt: (v) => Math.round(v), better: 'up' },
];

/** 지금 각성·스트레스에 맞는 호흡 패턴 */
export function patternFor(avg) {
  if (!avg) return 'balance';
  if (avg.arousal >= REST.AROUSAL_HIGH || avg.stress >= REST.STRESS_HIGH) return 'calm';
  if (avg.arousal <= REST.AROUSAL_LOW) return 'energize';
  return 'balance';
}

export class RestView {
  /**
   * @param {HTMLElement} root
   * @param {object} o  { engine, log, coach, onDone }
   */
  constructor(root, { engine, log, coach, onDone }) {
    this.root = root;
    this.engine = engine;
    this.log = log;
    this.coach = coach;
    this.onDone = onDone;
    this.minutes = REST.DEFAULT_MIN;
    this.choice = 'auto';
    this.reason = 'self';
    this.timers = [];
    this.renderIdle();
  }

  get active() { return this.phase === 'running' || this.phase === 'measuring'; }

  /** 다른 곳(알림·퀴즈)에서 휴식을 권했을 때 */
  open({ reason = 'self', pattern = 'auto' } = {}) {
    if (this.active) return;
    this.reason = reason;
    this.choice = pattern ?? 'auto';
    if (reason === 'pomodoro') this.minutes = 5;
    if (reason === 'stress' || reason === 'quiz') this.minutes = 3;
    this.renderIdle();
  }

  clearTimers() { this.timers.forEach((t) => clearTimeout(t)); this.timers = []; clearInterval(this.tick); }

  // ── 1. 시작 화면 ──
  renderIdle() {
    this.phase = 'idle';
    this.clearTimers();
    const avg = this.engine.getAverage(REST.MEASURE_SEC);
    const rec = patternFor(avg);
    const recP = REST.PATTERNS[rec];
    const reasonText = {
      stress: '긴장된 표정이 1분 넘게 이어져서 휴식을 권했어요.',
      drowsy: '졸린 신호가 이어져서 깨우기 호흡을 권했어요.',
      pomodoro: '25분 공부했어요. 뽀모도로 휴식 시간이에요.',
      quiz: '연속으로 힘들어 보여서 휴식을 권했어요.',
      tool: '4-7-8 심박 안정 호흡: 4초 들이마시고, 7초 멈추고, 8초 동안 천천히 내쉬어요.',
    }[this.reason];
    this.root.innerHTML = `
      <div class="rest">
        ${reasonText ? `<p class="rest-reason">${esc(reasonText)}</p>` : ''}
        <h3>🌿 잠깐 쉬어 가요</h3>
        <p class="muted small">각성이 너무 높거나(긴장) 너무 낮으면(졸림) 공부 효율이 떨어져요 (Yerkes–Dodson 법칙).
          호흡으로 각성을 공부하기 좋은 중간으로 되돌려요.</p>
        <div class="rest-now score">
          지금 상태: ${avg ? `각성 <strong>${avg.arousal.toFixed(2)}</strong> · 스트레스 <strong>${Math.round(avg.stress)}</strong>
            → 추천 <strong>${esc(recP.label)}</strong>` : '최근 표정 기록이 없어 균형 호흡을 추천해요.'}
        </div>
        <fieldset class="rest-opts">
          <legend>휴식 시간</legend>
          <div class="seg">${REST.DURATIONS_MIN.map((m) => `<button class="seg-btn ${m === this.minutes ? 'on' : ''}" data-min="${m}">${m}분</button>`).join('')}</div>
        </fieldset>
        <fieldset class="rest-opts">
          <legend>호흡 방법</legend>
          <div class="pattern-list">
            ${[['auto', { label: '자동 (추천)', desc: '숨 한 번마다 지금 각성에 맞춰 속도를 바꿔요' }], ...Object.entries(REST.PATTERNS)].map(([k, p]) => `
              <label class="pattern ${k === this.choice ? 'on' : ''}"><input type="radio" name="pattern" value="${k}" ${k === this.choice ? 'checked' : ''}>
                <strong>${esc(p.label)}</strong>${p.inhale ? ` <span class="muted small">들숨 ${p.inhale}초${p.hold ? ` · 멈춤 ${p.hold}초` : ''} · 날숨 ${p.exhale}초</span>` : ''}
                <span class="small muted">${esc(p.desc)}</span></label>`).join('')}
          </div>
        </fieldset>
        <div class="row">
          <button class="btn btn-primary btn-large" data-act="start">휴식 시작</button>
          <span class="small muted">끝나면 10초 동안 휴식 전후를 비교해요.</span>
        </div>
      </div>`;
    this.root.querySelectorAll('[data-min]').forEach((b) => {
      b.onclick = () => { this.minutes = Number(b.dataset.min); this.root.querySelectorAll('[data-min]').forEach((x) => x.classList.toggle('on', x === b)); };
    });
    this.root.querySelectorAll('input[name=pattern]').forEach((r) => {
      r.onchange = () => { this.choice = r.value; this.root.querySelectorAll('.pattern').forEach((l) => l.classList.toggle('on', l.contains(r))); };
    });
    this.root.querySelector('[data-act=start]').onclick = () => this.start();
  }

  // ── 2. 휴식 (호흡 원) ──
  start() {
    this.phase = 'running';
    this.coach?.setPaused(true);
    this.before = this.engine.getAverage(REST.MEASURE_SEC);
    this.startedAt = Date.now();
    this.endAt = this.startedAt + this.minutes * 60 * 1000;
    this.cycles = { calm: 0, balance: 0, energize: 0 };
    this.log.add('rest', { phase: 'start', minutes: this.minutes, pattern: this.choice, reason: this.reason, before: this.before });

    this.root.innerHTML = `
      <div class="rest rest-running">
        <div class="breath-stage">
          <div class="breath-circle" aria-hidden="true"></div>
          <div class="breath-text" aria-live="polite"><span class="breath-phase">준비</span><span class="breath-count"></span></div>
        </div>
        <p class="breath-pattern"></p>
        <p class="breath-meta score small muted"></p>
        <p class="rest-left"></p>
        <p class="small muted">눈을 감아도 괜찮아요. 끝나면 작은 소리로 알려 드려요.</p>
        <div class="row" style="justify-content:center"><button class="btn" data-act="stop">그만 쉬기</button></div>
      </div>`;
    this.root.querySelector('[data-act=stop]').onclick = () => this.finish(false);
    sound.speak(`${this.minutes}분 동안 쉬어 갈게요. 원을 따라 천천히 숨을 쉬어 보세요. 눈을 감아도 괜찮아요.`);   // [D7-7]
    this.circle = this.root.querySelector('.breath-circle');
    this.tick = setInterval(() => this.updateLeft(), 250);
    this.updateLeft();
    // [D7-7] 시작 안내를 끝까지 들을 수 있게 첫 숨은 4.5초 뒤에 (소리가 꺼져 있으면 바로)
    this.timers.push(setTimeout(() => this.breathe(), sound.enabled && sound.hasVoice ? 4500 : 0));
  }

  updateLeft() {
    const left = Math.max(0, this.endAt - Date.now());
    const m = Math.floor(left / 60000);
    const s = Math.floor((left % 60000) / 1000);
    const el = this.root.querySelector('.rest-left');
    if (el) el.textContent = `남은 시간 ${m}:${String(s).padStart(2, '0')}`;
  }

  /** 숨 한 번 = 들숨 → (멈춤) → 날숨. 끝날 때마다 패턴을 다시 고른다. */
  breathe() {
    if (this.phase !== 'running') return;
    if (Date.now() >= this.endAt) { this.finish(true); return; }
    const avg = this.engine.getAverage(5);
    const key = this.choice === 'auto' ? patternFor(avg) : this.choice;
    const p = REST.PATTERNS[key];
    this.cycles[key]++;
    this.root.querySelector('.breath-pattern').textContent = `${p.label} · 들숨 ${p.inhale}초${p.hold ? ` · 멈춤 ${p.hold}초` : ''} · 날숨 ${p.exhale}초`;
    this.root.querySelector('.breath-meta').textContent = this.choice === 'auto'
      ? (avg ? `자동: 지금 각성 ${avg.arousal.toFixed(2)} · 스트레스 ${Math.round(avg.stress)}에 맞춘 속도` : '자동: 표정 기록이 없어 균형 호흡')
      : '';
    const steps = [['들이마셔요', p.inhale, 1], ...(p.hold ? [['잠깐 멈춰요', p.hold, 1]] : []), ['내쉬어요', p.exhale, 0.55]];
    let delay = 0;
    for (const [label, sec, scale] of steps) {
      this.timers.push(setTimeout(() => this.step(label, sec, scale), delay * 1000));
      delay += sec;
    }
    this.timers.push(setTimeout(() => this.breathe(), delay * 1000));
  }

  step(label, sec, scale) {
    if (this.phase !== 'running') return;
    this.circle.style.transition = `transform ${sec}s ease-in-out`;
    this.circle.style.transform = `scale(${scale})`;
    this.root.querySelector('.breath-phase').textContent = label;
    const cnt = this.root.querySelector('.breath-count');
    let n = sec;
    cnt.textContent = n;
    // [D7-7] 소리 안내: 시작에 "들이마셔요", 이후 1초마다 남은 숫자(셋, 둘, 하나)
    sound.speak(label);
    for (let i = 1; i < sec; i++) {
      this.timers.push(setTimeout(() => {
        if (this.phase !== 'running') return;
        cnt.textContent = --n;
        sound.speak(sound.count(n));
      }, i * 1000));
    }
  }

  // ── 3. 휴식 후 10초 측정 ──
  finish(completed) {
    if (this.phase !== 'running') return;
    this.clearTimers();
    this.completed = completed;
    this.endedAt = Date.now();
    this.actualMin = (this.endedAt - this.startedAt) / 60000;
    sound.chime();
    sound.speak(completed ? '수고했어요. 휴식 전과 비교하려고 해요. 십 초만 편하게 화면을 바라봐 주세요.' : '휴식을 마쳤어요. 십 초만 편하게 화면을 바라봐 주세요.');
    if (!this.engine.cameraOn && !this.engine.override) { this.showResult(null); return; }
    this.phase = 'measuring';
    const measureStart = Date.now();
    this.root.innerHTML = `
      <div class="rest rest-measure">
        <h3>${completed ? '수고했어요 🌱' : '휴식을 마쳤어요'}</h3>
        <p>휴식 전과 비교하려고 해요. <strong>${REST.MEASURE_SEC}초</strong>만 편하게 화면을 바라봐 주세요.</p>
        <div class="measure-bar"><div class="measure-fill"></div></div>
        <button class="btn btn-small btn-ghost" data-act="skip">비교 건너뛰기</button>
      </div>`;
    const fill = this.root.querySelector('.measure-fill');
    requestAnimationFrame(() => { fill.style.transition = `width ${REST.MEASURE_SEC}s linear`; fill.style.width = '100%'; });
    this.root.querySelector('[data-act=skip]').onclick = () => { this.clearTimers(); this.showResult(null); };
    this.timers.push(setTimeout(() => {
      // 측정 구간(휴식이 끝난 뒤)의 기록만 평균
      const recent = this.engine.history.filter((h) => h.t >= measureStart && (h.faceVisible || h.debug));
      this.showResult(recent.length ? averageOf(recent) : null);
    }, REST.MEASURE_SEC * 1000));
  }

  // ── 4. 결과 ──
  showResult(after) {
    this.phase = 'result';
    sound.speak('휴식 결과를 보여 드릴게요.');
    this.coach?.setPaused(false);
    const before = this.before;
    const delta = before && after ? Object.fromEntries(METRICS.map(({ key }) => [key, after[key] - before[key]])) : null;
    this.log.add('rest', {
      phase: 'end', reason: this.reason, startedAt: this.startedAt, endedAt: this.endedAt, completed: this.completed, minutes: Math.round(this.actualMin * 10) / 10,
      pattern: this.choice, cycles: this.cycles, before, after, delta,
    });
    this.root.innerHTML = `
      <div class="rest rest-result">
        <h3>휴식 전후 비교</h3>
        ${delta ? `
          <table class="compare score">
            <thead><tr><th></th><th>휴식 전</th><th>휴식 후</th><th>변화</th></tr></thead>
            <tbody>${METRICS.map((m) => `<tr><th>${m.label}</th><td>${m.fmt(before[m.key])}</td><td>${m.fmt(after[m.key])}</td>
              <td class="${judge(m, before[m.key], after[m.key])}">${arrow(delta[m.key])} ${m.fmt(Math.abs(delta[m.key]))}</td></tr>`).join('')}</tbody>
          </table>
          <p class="advice">${esc(interpret(before, after))}</p>`
        : `<p class="muted">${before ? '휴식 후 표정을 측정하지 못해서' : '휴식 전 표정 기록이 없어서'} 비교할 수 없었어요. 웹캠을 켜 두면 다음에는 전후를 비교해 드려요.</p>`}
        <p class="small muted">실제 숨 쉰 횟수: ${Object.entries(this.cycles).filter(([, n]) => n).map(([k, n]) => `${REST.PATTERNS[k].label} ${n}번`).join(' · ') || '–'}</p>
        <div class="row">
          <button class="btn btn-primary" data-act="back">📝 공부로 돌아가기</button>
          <button class="btn" data-act="again">한 번 더 쉬기</button>
        </div>
      </div>`;
    this.root.querySelector('[data-act=back]').onclick = () => { this.reason = 'self'; this.renderIdle(); this.onDone?.(); };
    this.root.querySelector('[data-act=again]').onclick = () => { this.reason = 'self'; this.renderIdle(); };
  }
}

function averageOf(rows) {
  const keys = ['valence', 'arousal', 'focus', 'stress', 'confusion'];
  return Object.fromEntries(keys.map((k) => [k, rows.reduce((a, r) => a + r[k], 0) / rows.length]));
}

export const arrow = (d) => (Math.abs(d) < 0.005 ? '–' : d > 0 ? '▲' : '▼');

export function judge(m, b, a) {
  if (m.better === 'up') return a > b ? 'good' : a < b ? 'bad' : '';
  if (m.better === 'down') return a < b ? 'good' : a > b ? 'bad' : '';
  // 각성: 0(중간)에 가까워지면 좋음
  return Math.abs(a) < Math.abs(b) ? 'good' : Math.abs(a) > Math.abs(b) ? 'bad' : '';
}

function interpret(b, a) {
  const parts = [];
  if (b.stress - a.stress >= 10) parts.push(`스트레스가 ${Math.round(b.stress - a.stress)}만큼 낮아졌어요`);
  if (Math.abs(b.arousal) - Math.abs(a.arousal) >= 0.1) parts.push('각성이 공부하기 좋은 중간 쪽으로 돌아왔어요');
  if (a.valence - b.valence >= 0.1) parts.push('표정이 한결 밝아졌어요');
  if (parts.length) return `${parts.join(', ')}. 이 흐름으로 다시 시작해 봐요!`;
  if (a.stress - b.stress >= 10) return '아직 긴장이 남아 있어요. 쉬운 문제부터 가볍게 시작하거나 조금 더 쉬어도 좋아요.';
  return '큰 변화는 없었어요. 컨디션이 이미 괜찮았거나, 표정 변화로는 잘 드러나지 않았을 수 있어요.';
}
