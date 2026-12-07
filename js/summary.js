/**
 * summary.js — 📈 세션 요약 · Affective Loop 카드 (정서 지도 아래, 설계 결정 D10-2)
 *
 * 한눈에 보는 네 가지
 *   1. 공부 시간과 다음 휴식 제안까지 남은 시간 (뽀모도로 25분, coach.js와 같은 시계)
 *   2. 퀴즈 진행: 푼 문제 수 · 정답률 · 지금 난이도
 *   3. 이번 세션 감정 비율: 6종 감정이 우세했던 시간 비율 (띠 그래프)
 *   4. 최근 개입 효과: 마지막 휴식·정서 전환 도구 전후의 V·A 변화 (개입 → 측정 → 다음 판단)
 * 숫자만 다루며 메모리에만 있다. "내 감정 기록 삭제"나 새로고침하면 사라진다.
 */
import { EMOTIONS6, TIMING, LEVELS } from './config.js';
import { esc } from './ui.js';

const TOOL_NAMES = {
  playlist: '🎵 ISO 플레이리스트', food: '🍵 기분 전환 푸드', color: '🎨 컬러 테라피',
  reframe: '💬 공감·재평가', poem: '✍️ 즉석 시', diary: '📓 감정 일기', breath: '🫁 4-7-8 호흡',
};

export class SessionSummary {
  constructor(root, { log, quiz, coach }) {
    this.root = root;
    this.log = log;
    this.quiz = quiz;
    this.coach = coach;
    this.emoSec = {};            // 감정별 우세 시간(초)
    log.addEventListener('clear', () => { this.emoSec = {}; this.render(); });
    root.innerHTML = `
      <h3 class="card-title">세션 요약 <small>Affective Loop</small></h3>
      <div class="sum-grid">
        <div class="sum-item"><small>🕒 공부 시간</small><strong data-k="time">0:00</strong></div>
        <div class="sum-item"><small>📝 퀴즈</small><strong data-k="quiz">–</strong></div>
      </div>
      <div class="sum-pomo"><div class="sum-pomo-head"><small>🌿 다음 휴식 제안까지</small><span data-k="pomo">25:00</span></div>
        <div class="sum-track"><div class="sum-fill" data-k="pomoBar"></div></div></div>
      <div class="sum-emo"><small>😊 이번 세션 감정 비율</small>
        <div class="emo-stack" data-k="stack"></div>
        <div class="emo-legend" data-k="legend"><span class="muted small">표정 기록이 쌓이면 보여 드려요</span></div></div>
      <div class="sum-loop"><small>🔁 최근 개입 효과</small><p data-k="loop" class="small muted">휴식이나 정서 전환 도구를 쓰면 전후 변화를 보여 드려요.</p></div>`;
    this.el = Object.fromEntries([...root.querySelectorAll('[data-k]')].map((e) => [e.dataset.k, e]));
  }

  /** 매 표본마다: 우세 감정 시간 누적 */
  addSample(top, dtSec) {
    if (!top) return;
    this.emoSec[top] = (this.emoSec[top] ?? 0) + dtSec;
  }

  render() {
    const mmss = (sec) => { const s = Math.max(0, Math.round(sec)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
    this.el.time.textContent = mmss((Date.now() - this.log.startedAt) / 1000);

    const recs = this.quiz.records;
    this.el.quiz.textContent = recs.length
      ? `${recs.length}문제 · ${Math.round((recs.filter((r) => r.correct).length / recs.length) * 100)}% · ${LEVELS[this.quiz.level]?.label ?? ''}`
      : '아직 없음';

    const total = TIMING.POMODORO_MIN * 60;
    const done = Math.min(total, this.coach?.studySec ?? 0);
    this.el.pomo.textContent = mmss(total - done);
    this.el.pomoBar.style.width = `${(done / total) * 100}%`;

    const sum = Object.values(this.emoSec).reduce((a, b) => a + b, 0);
    if (sum >= 1) {
      const parts = Object.entries(this.emoSec).filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]);
      this.el.stack.innerHTML = parts.map(([k, s]) =>
        `<span style="width:${(s / sum) * 100}%;background:${EMOTIONS6[k].color}" title="${esc(EMOTIONS6[k].label)} ${Math.round((s / sum) * 100)}%"></span>`).join('');
      this.el.legend.innerHTML = parts.slice(0, 3).map(([k, s]) =>
        `<span><i style="background:${EMOTIONS6[k].color}"></i>${EMOTIONS6[k].emoji} ${esc(EMOTIONS6[k].label)} ${Math.round((s / sum) * 100)}%</span>`).join('');
    } else {
      this.el.stack.innerHTML = '';
    }

    this.el.loop.innerHTML = this.lastLoop();
  }

  /** 마지막 개입(휴식 끝 / 측정이 끝난 도구)의 전후 변화 */
  lastLoop() {
    const f = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;
    const cands = this.log.events.filter((e) =>
      (e.type === 'rest' && e.phase === 'end' && e.delta) || (e.type === 'tool' && e.before && e.after));
    const e = cands.at(-1);
    if (!e) return '<span class="muted">휴식이나 정서 전환 도구를 쓰면 전후 변화를 보여 드려요.</span>';
    if (e.type === 'rest') {
      const d = e.delta;
      const good = d.stress < -5 || d.valence > 0.05;
      return `${good ? '✅' : '➖'} <strong>🌿 휴식 ${e.minutes}분</strong> → 정서가 ${f(d.valence)} · 각성 ${f(d.arousal)} · 스트레스 ${d.stress >= 0 ? '+' : ''}${Math.round(d.stress)}`;
    }
    const dv = e.after.valence - e.before.valence;
    const da = e.after.arousal - e.before.arousal;
    return `${dv > 0.05 ? '✅' : '➖'} <strong>${esc(TOOL_NAMES[e.tool] ?? e.tool)}</strong> → 1분 뒤 정서가 ${f(dv)} · 각성 ${f(da)}`;
  }
}
