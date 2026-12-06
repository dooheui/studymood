/**
 * charts.js — 실시간 시각화
 *  - V–A 2D 지도 (Russell의 원형 모델): 현재 점 + 최근 궤적
 *  - 실시간 지표 막대 (HTML/CSS, 초당 여러 번 갱신해도 가볍게)
 * Chart.js는 index.html에서 전역(window.Chart)으로 불러온다.
 */
import { STATES } from './config.js';

// Russell 원형 모델의 사분면 이름
const QUADRANTS = [
  { x: 0.5, y: 0.92, text: '신남·흥분', align: 'center' },     // V+, A+
  { x: -0.5, y: 0.92, text: '긴장·스트레스', align: 'center' }, // V−, A+
  { x: -0.5, y: -0.92, text: '우울·지루함', align: 'center' },  // V−, A−
  { x: 0.5, y: -0.92, text: '편안·차분', align: 'center' },     // V+, A−
];

const quadrantPlugin = {
  id: 'vaQuadrants',
  beforeDatasetsDraw(chart) {
    const { ctx, scales: { x, y } } = chart;
    const css = getComputedStyle(document.documentElement);
    ctx.save();
    // 사분면 배경
    const fills = ['--q1', '--q2', '--q3', '--q4'].map((v) => css.getPropertyValue(v).trim() || 'transparent');
    const x0 = x.getPixelForValue(0), y0 = y.getPixelForValue(0);
    const L = x.left, R = x.right, T = y.top, B = y.bottom;
    [[x0, T, R - x0, y0 - T], [L, T, x0 - L, y0 - T], [L, y0, x0 - L, B - y0], [x0, y0, R - x0, B - y0]]
      .forEach(([rx, ry, rw, rh], i) => { ctx.fillStyle = fills[i]; ctx.fillRect(rx, ry, rw, rh); });
    // 축 십자선
    ctx.strokeStyle = css.getPropertyValue('--line-strong').trim() || '#999';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x0, T); ctx.lineTo(x0, B);
    ctx.moveTo(L, y0); ctx.lineTo(R, y0);
    ctx.stroke();
    // 사분면 이름
    ctx.fillStyle = css.getPropertyValue('--muted').trim() || '#777';
    ctx.font = '12px Pretendard, "Malgun Gothic", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const q of QUADRANTS) ctx.fillText(q.text, x.getPixelForValue(q.x), y.getPixelForValue(q.y));
    ctx.restore();
  },
};

export class VAMap {
  constructor(canvas) {
    const Chart = window.Chart;
    this.chart = new Chart(canvas, {
      type: 'scatter',
      data: {
        datasets: [
          { label: '궤적', data: [], showLine: true, borderWidth: 1.5, pointRadius: 2,
            borderColor: 'rgba(95,107,122,0.35)', pointBackgroundColor: [] },
          { label: '현재', data: [], pointRadius: 9, pointHoverRadius: 9, borderWidth: 3,
            borderColor: '#fff', backgroundColor: '#5f6b7a' },
        ],
      },
      options: {
        animation: false,
        responsive: true,
        maintainAspectRatio: true,
        aspectRatio: 1,
        plugins: { legend: { display: false }, tooltip: { enabled: false } },
        scales: {
          x: { min: -1, max: 1, grid: { display: false }, ticks: { stepSize: 0.5 },
               title: { display: true, text: '불쾌 ← Valence(정서가) → 쾌' } },
          y: { min: -1, max: 1, grid: { display: false }, ticks: { stepSize: 0.5 },
               title: { display: true, text: '낮음 ← Arousal(각성) → 높음' } },
        },
      },
      plugins: [quadrantPlugin],
    });
  }

  update(trail, current) {
    const [trailDs, curDs] = this.chart.data.datasets;
    trailDs.data = trail.map((h) => ({ x: h.valence, y: h.arousal }));
    const n = trail.length;
    trailDs.pointBackgroundColor = trail.map((_, i) => `rgba(95,107,122,${(0.1 + 0.6 * (i / Math.max(1, n - 1))).toFixed(2)})`);
    if (current) {
      curDs.data = [{ x: current.valence, y: current.arousal }];
      curDs.backgroundColor = STATES[current.state]?.color ?? '#5f6b7a';
    } else {
      curDs.data = [];
    }
    this.chart.update('none');
  }
}

/** 실시간 지표 막대 정의: 범위와 표시 방식 */
const BAR_DEFS = [
  { key: 'valence', label: '정서가 (V)', min: -1, max: 1, diverging: true, fmt: (v) => v.toFixed(2),
    hint: '− 불쾌 · + 쾌' },
  { key: 'arousal', label: '각성 (A)', min: -1, max: 1, diverging: true, fmt: (v) => v.toFixed(2),
    hint: '− 처짐 · + 활성' },
  { key: 'focus', label: '집중도', min: 0, max: 100, fmt: (v) => Math.round(v), hint: '시선·자세·눈 감김' },
  { key: 'stress', label: '스트레스', min: 0, max: 100, fmt: (v) => Math.round(v), hint: '찡그림·입술 누름' },
  { key: 'confusion', label: '혼란', min: 0, max: 100, fmt: (v) => Math.round(v), hint: '눈썹 내림·눈 가늘게' },
  { key: 'perclos', label: '졸림 (PERCLOS)', min: 0, max: 1, fmt: (v) => `${Math.round(v * 100)}%`,
    hint: '최근 20초 눈 감긴 비율' },
];

export class MetricBars {
  constructor(container) {
    this.rows = {};
    container.innerHTML = '';
    for (const def of BAR_DEFS) {
      const row = document.createElement('div');
      row.className = 'bar-row' + (def.diverging ? ' diverging' : '');
      row.innerHTML = `
        <div class="bar-head"><span class="bar-label">${def.label}</span>
          <span class="bar-value">–</span></div>
        <div class="bar-track" title="${def.hint}"><div class="bar-fill"></div>${def.diverging ? '<div class="bar-zero"></div>' : ''}</div>`;
      container.appendChild(row);
      this.rows[def.key] = { def, fill: row.querySelector('.bar-fill'), value: row.querySelector('.bar-value') };
    }
  }

  update(snap) {
    for (const { def, fill, value } of Object.values(this.rows)) {
      const v = snap?.[def.key];
      if (v == null || Number.isNaN(v)) { value.textContent = '–'; fill.style.width = '0'; continue; }
      value.textContent = def.fmt(v);
      if (def.diverging) {
        const half = Math.min(1, Math.abs(v) / def.max) * 50;
        fill.style.left = v >= 0 ? '50%' : `${50 - half}%`;
        fill.style.width = `${half}%`;
        fill.classList.toggle('neg', v < 0);
      } else {
        fill.style.left = '0';
        fill.style.width = `${Math.min(100, ((v - def.min) / (def.max - def.min)) * 100)}%`;
      }
    }
  }
}
