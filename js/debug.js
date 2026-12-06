/**
 * debug.js — 시연·테스트용 디버그 패널
 * 주소 끝에 ?debug=1 을 붙였을 때만 나타난다.
 * 학습 상태를 강제로 바꾸거나 V/A·집중도·스트레스 값을 직접 넣어 볼 수 있다.
 */
import { STATES } from './config.js';
import { esc } from './ui.js';

export const DEBUG = new URLSearchParams(location.search).get('debug') === '1';

const SLIDERS = [
  { key: 'valence', label: 'V', min: -1, max: 1, step: 0.05, value: 0 },
  { key: 'arousal', label: 'A', min: -1, max: 1, step: 0.05, value: 0 },
  { key: 'focus', label: '집중', min: 0, max: 100, step: 1, value: 70 },
  { key: 'stress', label: '스트레스', min: 0, max: 100, step: 1, value: 0 },
  { key: 'confusion', label: '혼란', min: 0, max: 100, step: 1, value: 0 },
];

const REC_LABELS = ['무표정', '찡그림', '웃음', '억지 미소', '졸림(눈 감기)', '하품', '놀람', '고개 갸웃', '입술 깨물기', '손톱 뜯기', '턱 괴기', '아래 보기(필기)'];
const sign = (v, d = 2) => (v == null ? '–' : (v >= 0 ? '+' : '') + v.toFixed(d));
const pct = (v) => (v == null ? '–' : `${Math.round(v * 100)}%`);

/** 표정 기록 한 건 → 붙여 넣기 좋은 텍스트 */
export function formatRecording(label, r) {
  const states = Object.entries(r.states).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${STATES[k]?.label ?? k} ${pct(v)}`).join(', ') || '–';
  const deltas = Object.entries(r.delta).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .map(([k, v]) => `${k} ${sign(v)}`).join(', ');
  return [
    `## ${label} — ${r.sec}초, 프레임 ${r.frames}, 얼굴 ${pct(r.faceRatio)}`,
    `지표: V ${sign(r.valence)} · A ${sign(r.arousal)} · 스트레스 ${r.stress == null ? '–' : Math.round(r.stress)} · 혼란 ${r.confusion == null ? '–' : Math.round(r.confusion)} · 주의 ${sign(r.attention)}`,
    `판정: 눈감김 ${pct(r.closedRatio)} · 찡그린눈 ${pct(r.squintRatio)} · 상태 ${states}`,
    ...(r.hand ? [`손: ${r.hand}`] : []),
    ...(r.gains ? [`게인(${r.gains.personal ? '개인 맞춤' : '기본'}): 혼란 ${r.gains.confusion.toFixed(2)} · 스트레스 ${r.gains.stress.toFixed(2)} · V ${r.gains.valence.toFixed(2)}`] : []),
    `Δ: ${deltas}`,
  ].join('\n');
}

export function initDebugPanel(engine, { onSkipCalibration, onSpeedup } = {}) {
  if (!DEBUG) return;
  const panel = document.createElement('aside');
  panel.id = 'debug-panel';
  panel.innerHTML = `
    <header><strong>🛠 디버그</strong> <span class="small" title="index.html의 빌드 번호 (D7-4)">빌드 ${esc(document.querySelector('meta[name="app-build"]')?.content ?? '–')}</span><button class="dbg-fold" aria-label="접기">–</button></header>
    <div class="dbg-body">
      <div class="dbg-section">상태 강제 지정</div>
      <div class="dbg-states">
        ${Object.entries(STATES).map(([k, s]) => `<button data-state="${k}">${s.emoji} ${esc(s.label)}</button>`).join('')}
        <button data-state="" class="dbg-off">자동(해제)</button>
      </div>
      <div class="dbg-section"><label><input type="checkbox" id="dbg-values-on"> 지표 값 강제</label></div>
      <div class="dbg-sliders">
        ${SLIDERS.map((s) => `<label>${s.label}<input type="range" data-key="${s.key}" min="${s.min}" max="${s.max}"
          step="${s.step}" value="${s.value}"><output>${s.value}</output></label>`).join('')}
      </div>
      <div class="dbg-section"><label><input type="checkbox" id="dbg-noface"> 얼굴 없음(자리 비움) 흉내</label></div>
      <button id="dbg-skip-cal" class="btn btn-small">보정 건너뛰기 (카메라 없이 테스트)</button>
      <div class="dbg-section"><label><input type="checkbox" id="dbg-speed"> 알림 타이밍 10배 빠르게</label></div>
      <div class="small" style="color:#b9c0c8">스트레스 60초→6초, 졸림·자리 비움 30초→3초, 쿨다운 10분→1분 (시연 영상용)</div>
      <div class="dbg-section">표정 기록 <span class="dbg-hint">가중치를 내 얼굴에 맞추기</span></div>
      <div class="dbg-rec">
        <input id="dbg-rec-label" list="dbg-rec-labels" placeholder="라벨 (예: 찡그림)" value="무표정">
        <datalist id="dbg-rec-labels">${REC_LABELS.map((l) => `<option value="${esc(l)}">`).join('')}</datalist>
        <select id="dbg-rec-sec" aria-label="기록 시간"><option value="5">5초</option><option value="10">10초</option></select>
        <button id="dbg-rec-go" class="btn btn-small">● 기록</button>
      </div>
      <div id="dbg-rec-msg" class="small" style="color:#b9c0c8">버튼을 누르면 3초 뒤 시작해요. 그 표정을 끝까지 유지하세요. 손톱 뜯기처럼 이어지는 행동은 10초를 권해요(2초 지속 + 상태 확정 2초).</div>
      <textarea id="dbg-rec-out" rows="5" readonly placeholder="기록이 여기에 쌓여요"></textarea>
      <div class="dbg-rec">
        <button id="dbg-rec-copy" class="btn btn-small">📋 전체 복사</button>
        <button id="dbg-rec-clear" class="btn btn-small">지우기</button>
      </div>
      <div class="dbg-section">실시간 정보</div>
      <pre id="dbg-info">–</pre>
    </div>`;
  document.body.appendChild(panel);

  const ov = () => (engine.override ??= {});
  const cleanup = () => {
    const o = engine.override;
    if (o && !o.state && !o.noFace && o.valence == null) engine.override = null;
  };

  panel.querySelector('.dbg-fold').onclick = () => panel.classList.toggle('folded');

  panel.querySelectorAll('[data-state]').forEach((b) => {
    b.onclick = () => {
      ov().state = b.dataset.state || null;
      panel.querySelectorAll('[data-state]').forEach((x) => x.classList.toggle('on', x === b && !!b.dataset.state));
      cleanup();
    };
  });

  const valuesOn = panel.querySelector('#dbg-values-on');
  const sliders = [...panel.querySelectorAll('input[type=range]')];
  const applyValues = () => {
    for (const s of sliders) {
      s.nextElementSibling.textContent = s.value;
      if (valuesOn.checked) ov()[s.dataset.key] = Number(s.value);
      else if (engine.override) delete engine.override[s.dataset.key];
    }
    cleanup();
  };
  sliders.forEach((s) => s.addEventListener('input', applyValues));
  valuesOn.addEventListener('change', applyValues);

  panel.querySelector('#dbg-noface').addEventListener('change', (e) => {
    ov().noFace = e.target.checked;
    cleanup();
  });

  panel.querySelector('#dbg-skip-cal').onclick = () => onSkipCalibration?.();
  panel.querySelector('#dbg-speed').addEventListener('change', (e) => onSpeedup?.(e.target.checked));

  // 표정 기록
  const recBtn = panel.querySelector('#dbg-rec-go');
  const recMsg = panel.querySelector('#dbg-rec-msg');
  const recOut = panel.querySelector('#dbg-rec-out');
  recBtn.onclick = async () => {
    const label = panel.querySelector('#dbg-rec-label').value.trim() || '이름 없음';
    if (engine.override) { recMsg.textContent = '⚠️ 강제값·상태 강제를 끄고(자동) 기록하세요.'; return; }
    recBtn.disabled = true;
    try {
      for (let n = 3; n > 0; n--) { recMsg.textContent = `${n}초 뒤 시작… "${label}" 표정을 준비하세요`; await new Promise((r) => setTimeout(r, 1000)); }
      const sec = Number(panel.querySelector('#dbg-rec-sec').value) || 5;
      recMsg.textContent = `기록 중… ${sec}초 동안 "${label}" 유지`;
      const r = await engine.record(sec);
      recOut.value += (recOut.value ? '\n\n' : '') + formatRecording(label, r);
      recOut.scrollTop = recOut.scrollHeight;
      recMsg.textContent = r.faceRatio < 0.6 ? `⚠️ 얼굴이 ${pct(r.faceRatio)}만 잡혔어요. 다시 기록해 보세요.` : `✅ "${label}" 기록 완료. 다른 표정도 기록해 보세요.`;
    } catch (e) {
      recMsg.textContent = `⚠️ ${e.message}`;
    } finally {
      recBtn.disabled = false;
    }
  };
  panel.querySelector('#dbg-rec-copy').onclick = async () => {
    if (!recOut.value) return;
    const head = `# StudyMood 표정 기록 (${new Date().toLocaleString('ko-KR')}) — Δ는 개인 기준선 대비 blendshape 변화\n\n`;
    try { await navigator.clipboard.writeText(head + recOut.value); recMsg.textContent = '📋 복사했어요. Claude에게 붙여 넣으세요.'; }
    catch { recOut.select(); recMsg.textContent = '복사 권한이 없어요. 칸을 선택했으니 Ctrl+C로 복사하세요.'; }
  };
  panel.querySelector('#dbg-rec-clear').onclick = () => { recOut.value = ''; recMsg.textContent = '지웠어요.'; };

  const info = panel.querySelector('#dbg-info');
  engine.addEventListener('sample', (e) => {
    const s = e.detail.snapshot;
    const top = engine.lastRaw
      ? Object.entries(engine.lastRaw).filter(([k]) => k !== '_neutral')
          .sort((a, b) => b[1] - a[1]).slice(0, 6)
          .map(([k, v]) => `  ${k.padEnd(18)} ${v.toFixed(2)}`).join('\n')
      : '  (없음)';
    info.textContent =
      `FPS ${engine.fps}  얼굴 ${s.faceVisible ? 'O' : 'X'}  상태 ${s.state}${s.debug ? ' (강제)' : ''}\n` +
      `손 ${engine.handLandmarker ? ({ mouth: '입 근처', chin: '턱 괴기' }[s.selfTouch] ?? '없음') + (s.selfTouch ? ` ${s.selfTouchSec.toFixed(1)}s` : '') + (s.occluded ? ' (가려짐)' : '') : '모델 없음'}
` +
      `Duchenne ${s.duchenne == null ? '-' : s.duchenne ? '진짜 미소' : '억지 미소'}  ` +
      `하품(2분) ${s.yawnsRecent}  눈감김 ${s.eyesClosedSec.toFixed(1)}s\n` +
      `blendshape 상위:\n${top}`;
  });
}
