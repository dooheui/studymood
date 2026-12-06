/**
 * report.js — 세션 타임라인 · 개입 전후 변화 · 세션 종료 리포트 · 내 감정 기록 보기/삭제
 *
 * 읽는 데이터 (둘 다 메모리에만 있음)
 *   engine.history      4Hz 표정 지표 {t, faceVisible, valence, arousal, focus, stress, state, ...}
 *   sessionLog.events   quiz · level · nudge · rest · chat · crisis 이벤트
 *
 * Affective Loop를 한 화면에: 감지(타임라인 선) → 개입(이벤트 마커·휴식 음영) → 변화(전후 비교 표)
 *
 * 개입 전후 변화량 (설계 결정 D4-2)
 *   휴식       rest 이벤트의 before/after/delta (휴식 직전 10초 vs 휴식 직후 10초)
 *   알림 반응  반응 직전 30초 평균 vs 반응 2분 뒤 30초 평균 (그 시각이 휴식 중이면 휴식이 끝난 뒤로 민다)
 *   난이도     변경 직전 5문제 정답률 vs 변경 직후 5문제 정답률
 */
import { STATES, LEVELS, REST, REPORT, SMOOTHING } from './config.js';
import { generate, getApiKey } from './gemini.js';
import { RETRO_SYSTEM, RETRO_SCHEMA, buildRetroPrompt } from './prompts.js';
import { TONES } from './policy.js';
import { METRICS, judge, arrow } from './rest.js';
import { esc } from './ui.js';

// ─────────────────────────────────────────────────────────
// 계산
// ─────────────────────────────────────────────────────────
const isFace = (h) => h.faceVisible || h.debug;
const KEYS = ['valence', 'arousal', 'focus', 'stress'];
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
const r0 = (x) => (x == null ? null : Math.round(x));

export const RULE_LABELS = { stress: '긴장 지속', drowsy: '졸림 지속', welcome: '돌아옴 인사', pomodoro: '25분 공부' };
export const ACTION_LABELS = { accepted: '수락', dismissed: '지금은 괜찮아요', ignored: '반응 없음' };
const PATTERN_LABEL = (k) => (k === 'auto' ? '자동' : REST.PATTERNS[k]?.label ?? k ?? '–');

/** 얼굴이 보인 표본이 충분할 때만 평균 (부족하면 null = "측정 안 됨") */
function avgRows(rows) {
  const face = rows.filter(isFace);
  if (face.length < REPORT.MIN_ROWS) return null;
  return Object.fromEntries(KEYS.map((k) => [k, mean(face.map((h) => h[k]))]));
}
const windowAvg = (history, from, to) => avgRows(history.filter((h) => h.t >= from && h.t < to));
const diff = (b, a) => (b && a ? Object.fromEntries(KEYS.map((k) => [k, a[k] - b[k]])) : null);

export function sessionStart(history, events) {
  const ts = [history[0]?.t, events[0]?.t].filter((t) => t != null);
  return ts.length ? Math.min(...ts) : Date.now();
}

/** 휴식 구간: [시작, 호흡 끝] + 그 뒤 10초 측정이 끝난 시각 */
export function restIntervals(events, now = Date.now()) {
  const out = [];
  let open = null;
  for (const e of events) {
    if (e.type !== 'rest') continue;
    if (e.phase === 'start') open = e;
    else if (e.phase === 'end') {
      const start = open?.t ?? e.startedAt ?? e.t;
      out.push({
        start, end: e.endedAt ?? Math.min(e.t, start + (e.minutes ?? 0) * 60000), measureEnd: e.t,
        pattern: e.pattern, reason: e.reason ?? open?.reason, completed: e.completed,
        before: e.before, after: e.after, delta: e.delta,
      });
      open = null;
    }
  }
  if (open) out.push({ start: open.t, end: now, measureEnd: now, pattern: open.pattern, reason: open.reason, ongoing: true });
  return out;
}

/** 알림에 반응한 뒤 2분 변화 */
export function nudgeEffects(history, events, rests, now = Date.now()) {
  return events
    .filter((e) => e.type === 'nudge' && e.action in ACTION_LABELS && e.rule !== 'welcome')
    .map((e) => {
      const before = windowAvg(history, e.t - REPORT.NUDGE_BEFORE_SEC * 1000, e.t);
      let a = e.t + REPORT.NUDGE_AFTER_SEC * 1000;
      for (const r of rests) if (a >= r.start && a < r.measureEnd) a = r.measureEnd;   // 휴식 중(눈 감음)은 피한다
      const pending = a + REPORT.NUDGE_WINDOW_SEC * 1000 > now;
      const after = pending ? null : windowAvg(history, a, a + REPORT.NUDGE_WINDOW_SEC * 1000);
      return { t: e.t, rule: e.rule, action: e.action, via: e.via ?? null, before, after, delta: diff(before, after), pending };
    });
}

/** 난이도 변경 전후 정답률 */
export function levelEffects(events) {
  const quizzes = events.filter((e) => e.type === 'quiz');
  const acc = (qs) => (qs.length ? qs.filter((q) => q.correct).length / qs.length : null);
  return events.filter((e) => e.type === 'level').map((lv) => {
    const before = quizzes.filter((q) => q.t <= lv.t).slice(-REPORT.LEVEL_WINDOW);   // 변경을 일으킨 답 포함
    const after = quizzes.filter((q) => q.t > lv.t).slice(0, REPORT.LEVEL_WINDOW);
    return { t: lv.t, from: lv.from, to: lv.to, beforeAcc: acc(before), beforeN: before.length, afterAcc: acc(after), afterN: after.length };
  });
}

/** 리포트·AI 회고에 쓰는 세션 요약 (숫자와 라벨만. 대화 내용·문제 문장은 없다) */
export function buildSessionStats({ history, events, now = Date.now() }) {
  const t0 = sessionStart(history, events);
  const face = history.filter(isFace);
  const rests = restIntervals(events, now);
  const quizzes = events.filter((e) => e.type === 'quiz');
  const chats = events.filter((e) => e.type === 'chat');
  const nudges = events.filter((e) => e.type === 'nudge');
  const count = (arr, f) => arr.reduce((m, x) => { const k = f(x); if (k != null) m[k] = (m[k] ?? 0) + 1; return m; }, {});
  const mid = face.length ? (face[0].t + face.at(-1).t) / 2 : 0;
  const half = (rows) => (rows.length ? { focus: r0(mean(rows.map((h) => h.focus))), stress: r0(mean(rows.map((h) => h.stress))) } : null);
  const stateCount = count(history, (h) => h.state);
  const byLevel = {};
  for (const lv of Object.keys(LEVELS)) {
    const qs = quizzes.filter((q) => q.level === lv);
    if (qs.length) byLevel[lv] = { n: qs.length, accuracy: r2(qs.filter((q) => q.correct).length / qs.length) };
  }
  return {
    t0,
    minutes: Math.round((now - t0) / 6000) / 10,
    samples: history.length,
    faceCoverage: history.length ? r2(face.length / history.length) : null,
    mean: face.length ? {
      valence: r2(mean(face.map((h) => h.valence))), arousal: r2(mean(face.map((h) => h.arousal))),
      focus: r0(mean(face.map((h) => h.focus))), stress: r0(mean(face.map((h) => h.stress))),
    } : null,
    halves: face.length >= 2 ? { first: half(face.filter((h) => h.t < mid)), second: half(face.filter((h) => h.t >= mid)) } : null,
    stateShare: Object.fromEntries(Object.entries(stateCount).sort((a, b) => b[1] - a[1])
      .map(([k, n]) => [STATES[k]?.label ?? k, r2(n / history.length)])),
    quiz: {
      answered: quizzes.length,
      correct: quizzes.filter((q) => q.correct).length,
      accuracy: quizzes.length ? r2(quizzes.filter((q) => q.correct).length / quizzes.length) : null,
      byLevel,
      levelChanges: events.filter((e) => e.type === 'level').length,
      affectGroups: count(quizzes, (q) => q.group),
    },
    incongruence1: quizzes.filter((q) => q.tag === '불일치①').length,
    incongruence2: { total: chats.filter((c) => c.incongruent).length, ...count(chats.filter((c) => c.incongruent), (c) => c.incType) },
    tutor: { messages: chats.filter((c) => c.mode !== 'talk').length, tones: count(chats.filter((c) => c.mode !== 'talk'), (c) => TONES[c.tone]?.label ?? c.tone) },
    talk: { messages: chats.filter((c) => c.mode === 'talk').length },   // 💬 대화하기 (내용 없이 횟수만)
    nudges: {
      shown: nudges.filter((n) => n.action === 'shown').length,
      reactions: count(nudges.filter((n) => n.action in ACTION_LABELS), (n) => ACTION_LABELS[n.action]),
      deferred: nudges.filter((n) => n.action === 'deferred').length,
      dropped: nudges.filter((n) => n.action === 'dropped').length,
      byRule: count(nudges.filter((n) => n.action === 'shown'), (n) => RULE_LABELS[n.rule] ?? n.rule),
    },
    rests: rests.filter((r) => !r.ongoing).map((r) => ({
      minuteFromStart: Math.round((r.start - t0) / 6000) / 10,
      minutes: Math.round((r.end - r.start) / 600) / 100,
      pattern: PATTERN_LABEL(r.pattern), reason: r.reason ?? 'self', completed: r.completed,
      delta: r.delta ? Object.fromEntries(KEYS.map((k) => [k, k === 'focus' || k === 'stress' ? r0(r.delta[k]) : r2(r.delta[k])])) : null,
    })),
    nudgeEffects: nudgeEffects(history, events, rests, now).map((n) => ({
      minuteFromStart: Math.round((n.t - t0) / 6000) / 10,
      rule: RULE_LABELS[n.rule] ?? n.rule, reaction: ACTION_LABELS[n.action],
      delta: n.delta ? { valence: r2(n.delta.valence), arousal: r2(n.delta.arousal), focus: r0(n.delta.focus), stress: r0(n.delta.stress) } : null,
      note: n.pending ? '2분이 아직 지나지 않음' : n.delta ? undefined : '얼굴이 보이지 않아 측정 못 함',
    })),
    levelEffects: levelEffects(events).map((l) => ({
      change: `${LEVELS[l.from]?.label}→${LEVELS[l.to]?.label}`,
      before: l.beforeAcc == null ? null : `${Math.round(l.beforeAcc * 100)}% (${l.beforeN}문제)`,
      after: l.afterAcc == null ? null : `${Math.round(l.afterAcc * 100)}% (${l.afterN}문제)`,
    })),
    crisisShown: events.filter((e) => e.type === 'crisis').length,
  };
}

/** AI 회고에 보낼 값: 시각(t0)과 위기 안내 횟수는 빼고 보낸다 (D4-3) */
export function retroPayload(stats) {
  const { t0, crisisShown, ...rest } = stats;   // eslint-disable-line no-unused-vars
  return rest;
}

// ─────────────────────────────────────────────────────────
// 타임라인 그래프
// ─────────────────────────────────────────────────────────
const MARKERS = [
  { key: 'quizOk',  label: '퀴즈 정답',   y: 0.95, style: 'circle',      color: '#2f9e6b' },
  { key: 'quizNo',  label: '퀴즈 오답',   y: 0.95, style: 'crossRot',    color: '#d9534f', border: 3 },
  { key: 'level',   label: '난이도 변경', y: 0.85, style: 'triangle',    color: '#6d5bd0' },
  { key: 'nudge',   label: '알림',        y: 0.75, style: 'rectRot',     color: '#e0a21b' },
  { key: 'rest',    label: '휴식 시작',   y: 0.75, style: 'star',        color: '#2f6f5e', border: 2 },
  { key: 'chat',    label: '튜터·대화하기',   y: 0.65, style: 'circle',      color: '#8a94a3' },
  { key: 'inc',     label: '불일치②',    y: 0.65, style: 'rectRounded', color: '#ef7d3c' },
  { key: 'crisis',  label: '위기 안내',   y: 0.55, style: 'triangle',    color: '#c2413b' },
];

function markerOf(e) {
  const lv = (k) => LEVELS[k]?.label ?? k;
  switch (e.type) {
    case 'quiz': return [e.correct ? 'quizOk' : 'quizNo', `퀴즈 ${e.correct ? '정답' : '오답'} (${lv(e.level)})${e.tag ? ` · ${e.tag}` : ''}`];
    case 'level': return ['level', `난이도 ${lv(e.from)} → ${lv(e.to)}`];
    case 'nudge': return e.action === 'shown' ? ['nudge', `알림: ${RULE_LABELS[e.rule] ?? e.rule}`] : null;
    case 'rest': return e.phase === 'start' ? ['rest', `휴식 시작 (${PATTERN_LABEL(e.pattern)})`] : null;
    case 'chat': {
      const who = e.mode === 'talk' ? '대화하기' : '튜터';
      return e.incongruent
        ? ['inc', `${who}: ${TONES[e.tone]?.label ?? ''} · 불일치② 유형 ${e.incType}`]
        : ['chat', `${who}: ${TONES[e.tone]?.label ?? ''}`];
    }
    case 'crisis': return ['crisis', '위기 안내 표시'];
    default: return null;
  }
}

/** 휴식 구간 배경 음영 */
const restShadePlugin = {
  id: 'restShade',
  beforeDatasetsDraw(chart, _args, opts) {
    const { ctx, chartArea: a, scales: { x } } = chart;
    ctx.save();
    for (const r of opts.ranges ?? []) {
      const x1 = Math.max(a.left, x.getPixelForValue(r.from));
      const x2 = Math.min(a.right, x.getPixelForValue(r.to));
      if (x2 <= x1) continue;
      ctx.fillStyle = 'rgba(47, 158, 107, 0.12)';
      ctx.fillRect(x1, a.top, x2 - x1, a.bottom - a.top);
      ctx.fillStyle = 'rgba(35, 119, 79, 0.8)';
      ctx.font = '11px Pretendard, "Malgun Gothic", sans-serif';
      ctx.textBaseline = 'top';
      if (x2 - x1 > 26) ctx.fillText('휴식', x1 + 4, a.top + 4);
    }
    ctx.restore();
  },
};

/**
 * 긴 기록은 구간 평균으로 줄인다. 선을 끊는 곳(null):
 *   - 얼굴이 안 보인 구간
 *   - 기록 자체가 없는 시간(다른 탭을 봄·웹캠 끔) — 표본 사이가 REPORT.GAP_SEC보다 벌어지면 끊는다
 */
function downsample(history, t0, maxPoints) {
  const size = Math.max(1, Math.ceil(history.length / maxPoints));
  const series = Object.fromEntries(KEYS.map((k) => [k, []]));
  const gapMs = Math.max(REPORT.GAP_SEC * 1000, size * (1000 / SMOOTHING.SAMPLE_HZ) * 2);   // 구간을 크게 묶었으면 그만큼 너그럽게
  let lastT = null;
  for (let i = 0; i < history.length; i += size) {
    const bucket = history.slice(i, i + size);
    if (lastT != null && bucket[0].t - lastT > gapMs) {
      for (const k of KEYS) series[k].push({ x: (lastT + 1 - t0) / 60000, y: null });
    }
    lastT = bucket.at(-1).t;
    const face = bucket.filter(isFace);
    const x = (mean(bucket.map((h) => h.t)) - t0) / 60000;
    for (const k of KEYS) series[k].push({ x, y: face.length ? mean(face.map((h) => h[k])) : null });
  }
  return series;
}

export class Timeline {
  constructor(canvas) {
    const Chart = window.Chart;
    const line = (label, data, color, axis, dash) => ({
      type: 'line', label, data, yAxisID: axis, borderColor: color, backgroundColor: color,
      borderWidth: 1.6, pointRadius: 0, tension: 0.25, spanGaps: false, borderDash: dash ?? [],
    });
    this.chart = new Chart(canvas, {
      type: 'line',
      data: {
        datasets: [
          line('정서가 V', [], '#e0a21b', 'va'),
          line('각성 A', [], '#6d5bd0', 'va', [5, 3]),
          line('집중도', [], '#2f9e6b', 'pct'),
          line('스트레스', [], '#d9534f', 'pct'),
          ...MARKERS.map((m) => ({
            type: 'scatter', label: m.label, data: [], yAxisID: 'ev', pointStyle: m.style,
            pointRadius: 6, pointHoverRadius: 8, borderColor: m.color, backgroundColor: m.color, borderWidth: m.border ?? 1,
          })),
        ],
      },
      options: {
        animation: false,
        responsive: true,
        maintainAspectRatio: false,
        parsing: false,
        interaction: { mode: 'nearest', intersect: false, axis: 'x' },
        plugins: {
          legend: {
            position: 'bottom',
            labels: { usePointStyle: true, boxWidth: 8, filter: (item, data) => data.datasets[item.datasetIndex].data.length > 0 },
          },
          tooltip: {
            callbacks: {
              title: (items) => (items.length ? `${items[0].parsed.x.toFixed(1)}분` : ''),
              label: (c) => (c.raw?.text ?? `${c.dataset.label}: ${c.dataset.yAxisID === 'va' ? c.parsed.y.toFixed(2) : Math.round(c.parsed.y)}`),
            },
          },
          restShade: { ranges: [] },
        },
        scales: {
          x: { type: 'linear', min: 0, title: { display: true, text: '시작 후 경과 시간(분)' }, ticks: { precision: 0 } },
          va: { position: 'left', min: -1, max: 1, title: { display: true, text: 'V · A (−1 ~ 1)' }, grid: { color: '#eee' } },
          pct: { position: 'right', min: 0, max: 100, title: { display: true, text: '집중도 · 스트레스' }, grid: { display: false } },
          ev: { display: false, min: 0, max: 1 },
        },
      },
      plugins: [restShadePlugin],
    });
  }

  render(history, events, t0, now = Date.now()) {
    const s = downsample(history, t0, REPORT.TIMELINE_MAX_POINTS);
    const ds = this.chart.data.datasets;
    KEYS.forEach((k, i) => { ds[i].data = s[k]; });
    const buckets = Object.fromEntries(MARKERS.map((m) => [m.key, []]));
    for (const e of events) {
      const mk = markerOf(e);
      if (!mk) continue;
      const m = MARKERS.find((x) => x.key === mk[0]);
      buckets[m.key].push({ x: (e.t - t0) / 60000, y: m.y, text: mk[1] });
    }
    MARKERS.forEach((m, i) => { ds[KEYS.length + i].data = buckets[m.key]; });
    this.chart.options.plugins.restShade.ranges = restIntervals(events, now)
      .map((r) => ({ from: (r.start - t0) / 60000, to: (r.end - t0) / 60000 }));
    this.chart.options.scales.x.max = Math.max(1, (now - t0) / 60000);
    this.chart.update('none');
  }

  destroy() { this.chart.destroy(); }
}

// ─────────────────────────────────────────────────────────
// 세션 종료 리포트 화면
// ─────────────────────────────────────────────────────────
const fmtV = (v) => (v == null ? '–' : (v > 0 ? '+' : '') + v.toFixed(2));
const fmtDur = (min) => (min < 1 ? `${Math.round(min * 60)}초` : `${Math.round(min * 10) / 10}분`);
const fmtP = (v) => (v == null ? '–' : `${Math.round(v * 100)}%`);
const clock = (t) => new Date(t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });

function deltaCells(before, after) {
  return METRICS.map((m) => {
    if (!before || !after) return '<td class="muted">–</td>';
    const d = after[m.key] - before[m.key];
    return `<td class="${judge(m, before[m.key], after[m.key])}">${arrow(d)} ${m.fmt(Math.abs(d))}</td>`;
  }).join('');
}
const metricHeads = () => METRICS.map((m) => `<th>${m.label}</th>`).join('');

export class ReportView {
  /**
   * @param {HTMLElement} root
   * @param {object} o  { engine, log, onBack, onOpenRecords, onOpenSettings }
   */
  constructor(root, { engine, log, onBack, onOpenRecords, onOpenSettings }) {
    this.root = root;
    this.engine = engine;
    this.log = log;
    this.onBack = onBack;
    this.onOpenRecords = onOpenRecords;
    this.onOpenSettings = onOpenSettings;
    this.timeline = null;
    this.retroAbort = null;
  }

  /** 지금까지의 기록으로 리포트를 새로 그린다 (열 때마다 그 시점의 스냅숏) */
  render() {
    const now = Date.now();
    const history = this.engine.history;
    const events = this.log.events;
    const st = buildSessionStats({ history, events, now });
    this.stats = st;
    const rests = restIntervals(events, now).filter((r) => !r.ongoing);
    const nudges = nudgeEffects(history, events, restIntervals(events, now), now);
    const levels = levelEffects(events);
    const empty = !history.length && !events.length;
    const hidden = document.body.classList.contains('hide-scores');

    this.retroAbort?.abort();
    this.timeline?.destroy();
    this.timeline = null;

    this.root.innerHTML = `
      <div class="report">
        <div class="report-head">
          <div>
            <h2>📊 세션 리포트</h2>
            <p class="small">${empty ? '아직 기록이 없어요.' : `${clock(st.t0)} ~ ${clock(now)} · ${st.minutes}분 · 얼굴이 보인 시간 ${fmtP(st.faceCoverage)}`}</p>
          </div>
          <div class="row">
            <button class="btn" data-act="back">← 공부로 돌아가기</button>
            <button class="btn btn-ghost" data-act="records">🗂 내 감정 기록 보기/삭제</button>
          </div>
        </div>
        ${hidden ? '<p class="note-box small">🙈 점수 숨기기 모드라 공부하는 동안에는 수치를 숨겼어요. 리포트에서만 수치를 보여 드려요.</p>' : ''}
        ${empty ? '<div class="card"><p>웹캠을 켜고 공부하거나 퀴즈를 풀면 여기에 타임라인과 요약이 나와요.</p></div>' : `
        <div class="stat-row report-stats">
          ${tile(st.quiz.answered ? fmtP(st.quiz.accuracy) : '–', `정답률${st.quiz.answered ? ` (${st.quiz.correct}/${st.quiz.answered})` : ''}`)}
          ${tile(st.mean ? st.mean.focus : '–', '평균 집중도')}
          ${tile(st.mean ? st.mean.stress : '–', '평균 스트레스')}
          ${tile(`${st.incongruence1} · ${st.incongruence2.total}`, '불일치 ① · ②', `①: 맞혔지만 혼란·긴장 표정 / ②: 글과 표정이 엇갈림${st.incongruence2.total ? ` (A ${st.incongruence2.A ?? 0} · B ${st.incongruence2.B ?? 0})` : ''}`)}
          ${tile(st.nudges.shown, '받은 알림', Object.entries(st.nudges.reactions).map(([k, n]) => `${k} ${n}`).join(' · ') || '반응 기록 없음')}
          ${tile(st.rests.length, '휴식', st.rests.length ? `모두 ${fmtDur(st.rests.reduce((a, r) => a + r.minutes, 0))}` : '')}
        </div>

        <section class="card">
          <h3 class="card-title">세션 타임라인 <small>표정 지표 · 이벤트 · 휴식 구간</small></h3>
          <div class="timeline-wrap"><canvas id="timeline" aria-label="세션 동안의 정서가, 각성, 집중도, 스트레스 변화와 이벤트"></canvas></div>
          <p class="small">선이 끊긴 곳은 얼굴이 보이지 않았거나 다른 탭을 본 시간이에요. 초록 음영은 휴식 구간이에요. 점에 마우스를 올리면 내용을 볼 수 있어요.</p>
          ${st.mean ? `<p class="small">평균 V ${fmtV(st.mean.valence)} · A ${fmtV(st.mean.arousal)}${st.halves?.first && st.halves?.second
            ? ` · 전반 → 후반 집중도 ${st.halves.first.focus} → ${st.halves.second.focus}, 스트레스 ${st.halves.first.stress} → ${st.halves.second.stress}` : ''}</p>` : ''}
          <p class="small">상태 비율: ${Object.entries(st.stateShare).map(([k, v]) => `${esc(k)} ${fmtP(v)}`).join(' · ') || '–'}</p>
        </section>

        <section class="card">
          <h3 class="card-title">개입 전후 변화 <small>개입 → 반응 → 변화</small></h3>
          <h4>🌿 휴식 <span class="small">휴식 직전 10초 vs 휴식 직후 10초</span></h4>
          ${rests.length ? `<div class="table-scroll"><table class="compare">
            <thead><tr><th>시각</th><th>호흡</th><th>이유</th>${metricHeads()}</tr></thead>
            <tbody>${rests.map((r) => `<tr><td>${clock(r.start)}</td><td>${esc(PATTERN_LABEL(r.pattern))}${r.completed ? '' : ' <span class="small">(중간 종료)</span>'}</td>
              <td>${esc(REASON_LABELS[r.reason] ?? '직접')}</td>${deltaCells(r.before, r.after)}</tr>`).join('')}</tbody></table></div>`
            : '<p class="small">휴식 기록이 없어요.</p>'}

          <h4>🔔 알림에 반응한 뒤 2분 <span class="small">반응 직전 30초 vs 2분 뒤 30초</span></h4>
          ${nudges.length ? `<div class="table-scroll"><table class="compare">
            <thead><tr><th>시각</th><th>알림</th><th>반응</th>${metricHeads()}</tr></thead>
            <tbody>${nudges.map((n) => `<tr><td>${clock(n.t)}</td><td>${esc(RULE_LABELS[n.rule] ?? n.rule)}</td>
              <td>${esc(ACTION_LABELS[n.action])}${n.via === 'tutor' ? ' <span class="small">(튜터)</span>' : ''}</td>
              ${n.pending ? `<td colspan="${METRICS.length}" class="small">2분이 아직 지나지 않았어요</td>` : deltaCells(n.before, n.after)}</tr>`).join('')}</tbody></table></div>`
            : '<p class="small">반응한 알림이 없어요.</p>'}

          <h4>📶 난이도 변경 전후 정답률 <span class="small">변경 직전 ${REPORT.LEVEL_WINDOW}문제 vs 직후 ${REPORT.LEVEL_WINDOW}문제</span></h4>
          ${levels.length ? `<div class="table-scroll"><table class="compare">
            <thead><tr><th>시각</th><th>변경</th><th>변경 전</th><th>변경 후</th></tr></thead>
            <tbody>${levels.map((l) => `<tr><td>${clock(l.t)}</td><td>${esc(LEVELS[l.from]?.label)} → ${esc(LEVELS[l.to]?.label)}</td>
              <td>${fmtP(l.beforeAcc)} <span class="small">(${l.beforeN})</span></td>
              <td>${l.afterN ? `${fmtP(l.afterAcc)} <span class="small">(${l.afterN})</span>` : '<span class="small">아직 없음</span>'}</td></tr>`).join('')}</tbody></table></div>`
            : '<p class="small">난이도가 바뀐 적이 없어요.</p>'}
          <p class="small">표본이 적어 인과를 단정할 수는 없어요. "이렇게 했더니 이렇게 달라졌다"는 흐름을 보는 참고 자료예요.</p>
        </section>

        <section class="card retro">
          <h3 class="card-title">🤖 AI 회고</h3>
          <p class="small">위 <strong>숫자 요약만</strong> Gemini에 보내 돌아보기를 받아요. 대화 내용, 문제 문장, 학습 자료, 얼굴 영상은 보내지 않아요.</p>
          <details class="prompt-peek"><summary>AI에 보낼 수치 보기</summary><pre>${esc(JSON.stringify(retroPayload(st), null, 2))}</pre></details>
          <div class="retro-body"></div>
          <div class="row"><button class="btn btn-primary" data-act="retro">회고 받기</button></div>
        </section>`}
      </div>`;

    this.root.querySelector('[data-act=back]').onclick = () => this.onBack?.();
    this.root.querySelector('[data-act=records]').onclick = () => this.onOpenRecords?.();
    if (empty) return;
    if (window.Chart) {
      this.timeline = new Timeline(this.root.querySelector('#timeline'));
      this.timeline.render(history, events, st.t0, now);
    }
    this.updateRetroButton();
    this.root.querySelector('[data-act=retro]').onclick = () => this.runRetro();
  }

  updateRetroButton() {
    const btn = this.root.querySelector('[data-act=retro]');
    if (!btn) return;
    const has = !!getApiKey();
    btn.disabled = !has;
    const body = this.root.querySelector('.retro-body');
    if (!has && !body.innerHTML) {
      body.innerHTML = '<p class="note-box small">🔑 API 키를 입력하면 사용할 수 있어요. <button class="link-btn" data-act="settings">API 키 입력하기</button></p>';
      body.querySelector('[data-act=settings]').onclick = () => this.onOpenSettings?.();
    }
  }

  async runRetro() {
    const btn = this.root.querySelector('[data-act=retro]');
    const body = this.root.querySelector('.retro-body');
    btn.disabled = true;
    body.innerHTML = '<p class="typing"><span></span><span></span><span></span> 세션을 돌아보는 중…</p>';
    this.retroAbort = new AbortController();
    try {
      const { json, model } = await generate('retro', {
        system: RETRO_SYSTEM, prompt: buildRetroPrompt(retroPayload(this.stats)), schema: RETRO_SCHEMA,
        maxOutputTokens: 1500, signal: this.retroAbort.signal,
      });
      const list = (title, xs) => (Array.isArray(xs) && xs.length ? `<h4>${title}</h4><ul>${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '');
      body.innerHTML = `
        <p class="retro-summary">${esc(json?.summary ?? '')}</p>
        ${list('👍 잘된 점', json?.wentWell)}${list('👀 살펴볼 점', json?.watchOut)}${list('🎯 다음 세션 제안', json?.nextTime)}
        <p class="small">모델: ${esc(model)} · 표정 수치는 추정치라 회고도 참고용이에요.</p>`;
      btn.textContent = '다시 받기';
    } catch (e) {
      if (e.kind === 'cancel') return;   // 리포트를 다시 그리면서 취소한 요청
      body.innerHTML = `<p class="note-box small">⚠️ ${esc(e.message ?? e)}</p>`;
    } finally {
      btn.disabled = !getApiKey();
    }
  }
}

const REASON_LABELS = { self: '직접', stress: '긴장 알림', drowsy: '졸림 알림', pomodoro: '25분 공부', quiz: '퀴즈에서 권함', tutor: '튜터에서 권함' };

function tile(num, label, sub = '') {
  return `<div class="stat"><span class="stat-num">${esc(String(num))}</span><span class="stat-label">${esc(label)}</span>${sub ? `<span class="stat-sub">${esc(sub)}</span>` : ''}</div>`;
}

// ─────────────────────────────────────────────────────────
// 내 감정 기록 보기 / 삭제 (윤리 UI)
// ─────────────────────────────────────────────────────────
const EVENT_LABELS = { quiz: '퀴즈', level: '난이도', nudge: '알림', rest: '휴식', chat: '튜터', crisis: '위기 안내' };

function describeEvent(e) {
  const mk = markerOf(e);
  if (mk) return mk[1];
  if (e.type === 'nudge') return `알림 ${RULE_LABELS[e.rule] ?? e.rule}: ${ACTION_LABELS[e.action] ?? { deferred: '미룸', dropped: '버림' }[e.action] ?? e.action}`;
  if (e.type === 'rest') return `휴식 끝 (${e.minutes}분${e.delta ? `, 스트레스 ${e.delta.stress > 0 ? '+' : ''}${Math.round(e.delta.stress)}` : ''})`;
  return e.type;
}

export class RecordsDialog {
  /**
   * @param {HTMLDialogElement} dialog
   * @param {object} o  { engine, log, onCleared }
   */
  constructor(dialog, { engine, log, onCleared }) {
    this.dialog = dialog;
    this.engine = engine;
    this.log = log;
    this.onCleared = onCleared;
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });   // 바깥 클릭으로 닫기
  }

  open() {
    this.render();
    this.dialog.showModal();
  }

  render() {
    const h = this.engine.history;
    const ev = this.log.events;
    const face = h.filter(isFace).length;
    const byType = ev.reduce((m, e) => { m[e.type] = (m[e.type] ?? 0) + 1; return m; }, {});
    const lastRows = h.slice(-8).reverse();
    this.dialog.innerHTML = `
      <div class="dialog-head">
        <h2 id="records-title">🗂 내 감정 기록</h2>
        <button class="btn btn-small btn-ghost" data-act="close" aria-label="닫기">✕</button>
      </div>
      <section>
        <p class="small">이 기록은 <strong>이 탭의 메모리에만</strong> 있어요. 서버나 브라우저 저장소에 저장하지 않고, 새로고침하거나 탭을 닫으면 사라져요.</p>
        <ul class="records-sum">
          <li>표정 지표 기록 <strong>${h.length.toLocaleString()}개</strong> (얼굴이 보인 것 ${face.toLocaleString()}개)${h.length ? ` · ${clock(h[0].t)} ~ ${clock(h.at(-1).t)}` : ''}</li>
          <li>이벤트 <strong>${ev.length}개</strong>${ev.length ? ` — ${Object.entries(byType).map(([k, n]) => `${EVENT_LABELS[k] ?? k} ${n}`).join(' · ')}` : ''}</li>
          <li class="small">튜터 대화 내용과 얼굴 영상·사진은 기록에 없어요. 튜터 기록에는 톤과 감정 숫자만 있어요.</li>
        </ul>
        ${lastRows.length ? `<h3>최근 표정 지표 (최신 ${lastRows.length}개)</h3>
        <div class="table-scroll"><table class="compare records-table">
          <thead><tr><th>시각</th><th>상태</th><th>V</th><th>A</th><th>집중</th><th>스트레스</th></tr></thead>
          <tbody>${lastRows.map((r) => `<tr><td>${new Date(r.t).toLocaleTimeString('ko-KR')}</td><td>${esc(STATES[r.state]?.label ?? r.state)}</td>
            <td>${fmtV(r.valence)}</td><td>${fmtV(r.arousal)}</td><td>${Math.round(r.focus)}</td><td>${Math.round(r.stress)}</td></tr>`).join('')}</tbody>
        </table></div>` : ''}
        ${ev.length ? `<h3>이벤트 (최신 순)</h3>
        <ol class="records-events">${ev.slice().reverse().slice(0, 50).map((e) => `<li><span class="small">${new Date(e.t).toLocaleTimeString('ko-KR')}</span> ${esc(EVENT_LABELS[e.type] ?? e.type)} · ${esc(describeEvent(e))}</li>`).join('')}</ol>` : ''}
        <div class="row danger-zone">
          <button class="btn btn-danger" data-act="delete" ${h.length || ev.length ? '' : 'disabled'}>🗑 기록 모두 삭제</button>
          <span class="small" aria-live="polite" data-msg></span>
        </div>
      </section>`;
    this.dialog.querySelector('[data-act=close]').onclick = () => this.dialog.close();
    const del = this.dialog.querySelector('[data-act=delete]');
    let armed = false;
    del.onclick = () => {
      if (!armed) {   // 실수로 지우지 않게 한 번 더 누르게 한다
        armed = true;
        del.textContent = '정말 지울까요? 한 번 더 누르세요';
        setTimeout(() => { if (armed && del.isConnected) { armed = false; del.textContent = '🗑 기록 모두 삭제'; } }, 4000);
        return;
      }
      this.engine.clearHistory();
      this.log.clear();
      this.onCleared?.();
      this.render();
      this.dialog.querySelector('[data-msg]').textContent = '✅ 표정 지표 기록과 이벤트 기록을 모두 지웠어요.';
    };
  }
}
