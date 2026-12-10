/**
 * main.js — 앱 진입점
 * 화면 전환과 모듈 연결만 담당한다. 계산은 각 모듈(emotion.js 등)이 한다.
 *
 * Phase 1: 시작·동의 화면 → 웹캠 + 얼굴 인식 → 5초 보정 → 실시간 V–A 지도·지표·상태
 * Phase 2: API 키·설정 → 공부 모드·범위·첨부 → 적응형 퀴즈
 * Phase 3: 탭(퀴즈·튜터·휴식) → 튜터 챗봇(불일치②·톤) → 피드백 타이밍(coach) → 휴식·호흡 → 세션 기록
 * Phase 4: 세션 리포트(타임라인·개입 전후 변화·AI 회고) → 내 감정 기록 보기/삭제
 * Phase 5: 손 인식(얼굴 만지기) · 퀴즈와 튜터를 합친 "AI 대화형 퀴즈"
 */
import { initSoundToggle } from './voice.js';
import { APP_NAME, APP_TAGLINE, STATES, EMOTIONS6, SMOOTHING, CALIBRATION, LEVELS, TIMING, PERSONAL, BUILD } from './config.js';
import { EmotionEngine } from './emotion.js';
import { Overlay } from './overlay.js';
import { VAMap, MetricBars, EmotionPanel, LiveTimeline } from './charts.js';
import { quadrantText } from './emotion6.js';
import { ToolsView } from './tools.js';
import { SessionSummary } from './summary.js';
import { $, $$, showScreen, toast, initHideScores } from './ui.js';
import { initDebugPanel, DEBUG } from './debug.js';
import { mountKeyPanel, initSettingsDialog } from './settings.js';
import { MaterialStore } from './materials.js';
import { SetupView } from './setup.js';
import { QuizSession } from './quiz.js';
import { QuizChat } from './quizchat.js';
import { sessionLog } from './session.js';
import { Coach } from './coach.js';
import { TutorSession, TutorView } from './chat.js';
import { RestView } from './rest.js';
import { ReportView, RecordsDialog } from './report.js';

// 모든 모듈을 불러왔다는 표시 (index.html이 몇 초 뒤 확인해, 못 불러왔으면 안내를 띄운다)
window.__studymoodBoot = true;

// ── 빌드 확인 (D7-4): index.html·main.js·config.js가 같은 빌드인지 ──
const PAGE_BUILD = document.querySelector('meta[name="app-build"]')?.content ?? '';
const MAIN_BUILD = new URL(import.meta.url).searchParams.get('v') ?? '';
if (PAGE_BUILD && (MAIN_BUILD !== PAGE_BUILD || BUILD !== PAGE_BUILD)) {
  console.warn(`[StudyMood] 빌드가 섞였어요: 페이지 ${PAGE_BUILD} · main.js ${MAIN_BUILD || '없음'} · config.js ${BUILD || '없음'}. Ctrl+Shift+R로 새로고침하세요.`);
} else {
  console.info(`[StudyMood] 빌드 ${PAGE_BUILD || '(번호 없음)'} — 모든 모듈이 같은 빌드로 불러와졌어요.`);
}

const video = $('#cam-video');
const engine = new EmotionEngine(video);
let overlay = null;
let vaMap = null;
let bars = null;
let emoPanel = null;                       // [D8-1] 6종 감정 패널
let liveTl = null;                         // [D9-2] 시계열 감정 변화 추적
let liveTlAt = 0;
let lastTop = 'calm';                      // 얼굴이 안 보일 때는 마지막 감정 유지

// ── Phase 2: API 키 · 자료 · 퀴즈 ─────────────────────────
mountKeyPanel($('#api-key-slot'));
initSettingsDialog();
const materials = new MaterialStore();
materials.init();
const quiz = new QuizSession({ materials, engine });
const quizLogEvents = new WeakMap();   // 퀴즈 기록 → 세션 기록의 quiz 이벤트 (AI 피드백 결과를 나중에 덧붙이려고)
quiz.addEventListener('level', (e) => {
  const { from, to } = e.detail;
  console.info(`난이도 ${LEVELS[from].label} → ${LEVELS[to].label}`);
  sessionLog.add('level', { from, to });
});
quiz.addEventListener('answer', (e) => {
  const r = e.detail.record;
  const ev = sessionLog.add('quiz', {
    correct: r.correct, level: r.level, group: r.affect.group, tag: r.decision.tag ?? null, seconds: r.seconds,
    selfTouch: (r.affect.selfTouchShare ?? 0) >= 0.2,
  });
  quizLogEvents.set(r, ev);
});

// ── Phase 3·5: 탭 · 피드백 타이밍 · 퀴즈 대화(튜터 포함) · 휴식 ─────
const tabs = $$('.tabs .tab');
let activeTab = 'quiz';
function selectTab(name) {
  activeTab = name;
  for (const t of tabs) {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  }
  for (const n of ['quiz', 'talk', 'tools', 'rest']) $(`#panel-${n}`).hidden = n !== name;
}
tabs.forEach((t) => { t.onclick = () => selectTab(t.dataset.tab); });

// 지금 알림을 띄우면 방해가 되는지 (이유를 돌려주면 미룬다)
function busyReason() {
  if ($('#screen-report').classList.contains('active')) return '리포트 보는 중';
  if (activeTab === 'quiz' && quiz.answering) return '퀴즈 푸는 중';   // 보기가 떠 있고 아직 답하지 않음
  if (tutorView?.typing) return '튜터에 입력 중';
  if (tutorView?.sending) return '튜터 답변 기다리는 중';
  if (talkView?.typing) return '대화하기에 입력 중';
  if (talkView?.sending) return '대화하기 답변 기다리는 중';
  return null;
}
const coach = new Coach({ engine, log: sessionLog, busy: busyReason, onRest: (o) => openRest(o) });
const tutor = new TutorSession({ engine, materials, quiz, log: sessionLog });
const tutorView = new TutorView($('#chat-area'), tutor, {
  engine, coach,
  onRest: (o) => openRest(o),
  onOpenSettings: () => $('#btn-settings').click(),
});
// 💬 대화하기 (D6-4): 같은 감정 파이프라인, 대화용 프롬프트(8번), 대화 기록은 퀴즈 대화와 따로
const talk = new TutorSession({ engine, materials, quiz, log: sessionLog, mode: 'talk' });
const talkView = new TutorView($('#panel-talk'), talk, {
  engine, coach,
  onRest: (o) => openRest(o),
  onOpenSettings: () => $('#btn-settings').click(),
  onBack: () => selectTab('quiz'),
  quick: ['오늘 공부하기 싫어요', '시험이 걱정돼요', '공부 계획 같이 세워 줘', '그냥 잠깐 수다 떨래요'],
  placeholder: '편하게 이야기해 주세요 (Enter 보내기 · Shift+Enter 줄바꿈)',
  emptyHtml: `<p><strong>💬 공부 말고, 편하게 이야기해요.</strong></p>
    <p class="small muted">공부 스트레스, 시험 걱정, 계획 세우기, 오늘 기분… 무엇이든 괜찮아요. 지금 표정도 함께 보고 말투를 맞춰요.</p>
    <p class="small muted">저는 상담사가 아니에요. 힘든 마음이 오래가면 학교 학생상담센터나 믿을 수 있는 사람과도 꼭 이야기해 보세요.</p>`,
});
// 퀴즈 대화: 튜터 대화창 하나에 문제·채점·AI 피드백·자유 질문을 같이 (D5-4)
const showChat = (on) => { $('#quiz-setup').hidden = on; $('#quiz-chat').hidden = !on; };
const quizChat = new QuizChat({
  quiz, tutorView, head: $('#quiz-head'),
  onExit: () => showChat(false),
  onRest: (o) => openRest(o),
});
quizChat.addEventListener('feedback', (e) => {
  const { record, tone, ai, restButton } = e.detail;
  const ev = quizLogEvents.get(record);
  if (ev) Object.assign(ev, { feedbackTone: tone, feedbackAI: ai, restButton });   // 메시지 내용은 남기지 않는다
});
new SetupView($('#quiz-setup'), materials, {
  onOpenSettings: () => $('#btn-settings').click(),
  onStart: (opts) => { showChat(true); quizChat.start(opts); },
  onChatOnly: () => { showChat(true); quizChat.startFree(); },
});
// [D10-2] 정서 지도 아래 세션 요약 카드
const summary = new SessionSummary($('#summary-card'), { log: sessionLog, quiz, coach });

// [D8-3] ✨ 감정 맞춤형 AI 정서 전환 도구 (교수님 예시 4번)
new ToolsView($('#panel-tools'), {
  engine, log: sessionLog, quiz,
  onRest: (o) => openRest(o),
  onOpenSettings: () => $('#btn-settings').click(),
});
const restView = new RestView($('#panel-rest'), {
  engine, log: sessionLog, coach,
  onDone: () => selectTab('quiz'),
});
function openRest(o = {}) {
  restView.open(o);
  selectTab('rest');
}
// ── Phase 4: 세션 리포트 · 내 감정 기록 ─────────────────────
const records = new RecordsDialog($('#records-dialog'), {
  engine, log: sessionLog,
  onCleared: () => {
    // 퀴즈 기록에 붙어 있던 표정 요약도 지운다 (정답 여부만 남김)
    for (const r of quiz.records) r.affect = { group: 'unknown', mean: null, deleted: true };
    vaMap?.update([], null);
    if ($('#screen-report').classList.contains('active')) report.render();
  },
});
const report = new ReportView($('#screen-report'), {
  engine, log: sessionLog,
  onBack: () => showScreen('screen-study'),
  onOpenRecords: () => records.open(),
  onOpenSettings: () => $('#btn-settings').click(),
});
$('#btn-records').addEventListener('click', () => records.open());
$('#btn-report').addEventListener('click', () => {
  report.render();
  showScreen('screen-report');
});

// 디버그·콘솔에서 기록 확인용
window.studymood = { sessionLog, coach, tutor, talk, engine, report };

// ── 앱 이름 반영 ─────────────────────────────────────────
document.title = APP_NAME;
$$('[data-app-name]').forEach((el) => { el.textContent = APP_NAME; });
$$('[data-app-tagline]').forEach((el) => { el.textContent = APP_TAGLINE; });

// ── 시작 화면: 동의해야 시작 가능 ─────────────────────────
const consent = $('#consent');
const btnStart = $('#btn-start');
consent.addEventListener('change', () => { btnStart.disabled = !consent.checked; });
btnStart.addEventListener('click', startStudy);

initHideScores($('#toggle-hide-scores'));
initSoundToggle($('#btn-sound'));   // [D7-7] 소리 안내 켜기/끄기
initDebugPanel(engine, {
  onSpeedup: (on) => {
    coach.speed = on ? TIMING.DEBUG_SPEEDUP : 1;
    toast(on ? `알림 타이밍을 ${TIMING.DEBUG_SPEEDUP}배 빠르게 했어요 (시연용).` : '알림 타이밍을 원래대로 돌렸어요.');
  },
  onSkipCalibration: () => {
    engine.useDefaultBaseline();
    engine.startSampler();
    engine.calibrating = null;
    hideCamMessage();
    toast('보정을 건너뛰었어요 (기준선 0). 디버그 패널로 값을 넣어 보세요.');
  },
});

// ── 카메라 영역 메시지 ────────────────────────────────────
const camMsg = $('#cam-msg');
function showCamMessage(html, kind = 'info') {
  camMsg.innerHTML = html;
  camMsg.className = `cam-msg show ${kind}`;
}
function hideCamMessage() { camMsg.className = 'cam-msg'; }

engine.addEventListener('status', (e) => { $('#cam-status').textContent = e.detail.message; });

// ── 학습 시작 ────────────────────────────────────────────
async function startStudy() {
  showScreen('screen-study');
  document.body.classList.add('studying');
  if (!window.Chart) {
    toast('차트 라이브러리를 불러오지 못했어요. 인터넷 연결을 확인해 주세요.', { kind: 'error', timeout: 0 });
  } else {
    vaMap ??= new VAMap($('#va-map'));
    liveTl ??= new LiveTimeline($('#live-timeline'));
  }
  bars ??= new MetricBars($('#bars'));
  emoPanel ??= new EmotionPanel({ bars: $('#emo6-bars'), bsGrid: $('#bs-grid'), presets: $('#emo-preset-btns'), engine });

  try {
    showCamMessage('<div class="spinner"></div><p>얼굴 인식 모델을 불러오는 중…</p>');
    await engine.init();
    overlay ??= new Overlay($('#cam-overlay'), video, engine.mp);
    await turnCameraOn();
  } catch (e) {
    console.error(e);
    showCamMessage(`<p>⚠️ ${e.message}</p>` +
      (DEBUG ? '<p class="small">디버그 패널의 "보정 건너뛰기"로 카메라 없이 테스트할 수 있어요.</p>' : '') +
      '<button class="btn btn-small" id="btn-retry-cam">다시 시도</button>', 'error');
    $('#btn-retry-cam')?.addEventListener('click', startStudy);
  }
}

async function turnCameraOn() {
  showCamMessage('<div class="spinner"></div><p>카메라를 켜는 중… 브라우저가 권한을 물으면 "허용"을 눌러 주세요.</p>');
  await engine.startCamera();
  updateCamButton();
  if (!engine.baseline) await runCalibration();
  else hideCamMessage();
}

function turnCameraOff() {
  engine.stopCamera();
  overlay?.clear();
  updateCamButton();
  showCamMessage('<p>📷 웹캠이 꺼져 있어요.</p><p class="small">표정 분석과 기록이 멈췄어요. 언제든 다시 켤 수 있어요.</p>');
  bars?.update(null);
  vaMap?.update([], null);
  // [D12-4] 웹캠을 끄면 감정 카드·6종 확률도 비운다 (마지막 감정이 남아 '켜진 것'처럼 보이지 않게)
  emoPanel?.update(null, null);
  renderState({ state: 'neutral', valence: 0, arousal: 0 }, null, null);
  $('#state-desc').textContent = '웹캠이 꺼져 있어요';
  $('#learn-state').textContent = '📷 웹캠 꺼짐';
  $('#learn-desc').textContent = '· 다시 켜면 측정해요';
  $('#state-badge').textContent = '👤 측정 대기 · 웹캠 꺼짐';
  $('#quad-name').textContent = '–';
  $('#quad-va').textContent = '웹캠을 켜면 다시 측정해요';
}

function updateCamButton() {
  const b = $('#btn-cam');
  b.textContent = engine.cameraOn ? '📷 웹캠 끄기' : '📷 웹캠 켜기';
  b.setAttribute('aria-pressed', String(engine.cameraOn));
  $('#btn-recal').disabled = !engine.cameraOn;
}

$('#btn-cam').addEventListener('click', async () => {
  if (engine.cameraOn) { turnCameraOff(); return; }
  try { await turnCameraOn(); } catch (e) { showCamMessage(`<p>⚠️ ${e.message}</p>`, 'error'); }
});

$('#btn-recal').addEventListener('click', () => runCalibration());

$('#toggle-overlay').addEventListener('change', (e) => {
  if (!overlay) return;
  overlay.enabled = e.target.checked;
  if (!overlay.enabled) overlay.clear();
});

// ── 5초 보정 ─────────────────────────────────────────────
async function runCalibration() {
  showCamMessage(`
    <p><strong>개인 기준선 측정</strong></p>
    <p>${CALIBRATION.DURATION_SEC}초 동안 편안한 무표정으로 화면을 바라봐 주세요.</p>
    <p class="small">입술과 눈썹에 힘을 빼 주세요. 이 얼굴이 기준이 되어서, 여기서 힘을 주고 있으면 나중의 표정 변화가 작게 잡혀요.</p>
    <div class="cal-ring"><svg viewBox="0 0 36 36"><circle class="bg" cx="18" cy="18" r="16"/>
      <circle class="fg" id="cal-fg" cx="18" cy="18" r="16"/></svg><span id="cal-num">${CALIBRATION.DURATION_SEC}</span></div>
    <p class="small" id="cal-face">얼굴을 찾는 중…</p>`, 'calibrating');
  const fg = $('#cal-fg');
  const result = await engine.calibrate((p, face) => {
    fg.style.strokeDashoffset = String(100 - p * 100);
    $('#cal-num').textContent = Math.ceil(CALIBRATION.DURATION_SEC * (1 - p));
    $('#cal-face').textContent = face ? '얼굴 인식 중 ✓' : '얼굴이 보이지 않아요';
  });
  if (result.ok) {
    if (PERSONAL.ENABLED) await runExpressionCalibration();
    else {
      hideCamMessage();
      toast('보정 완료! 이제 내 평소 표정을 기준으로 변화를 읽어요.', { kind: 'success' });
    }
  } else {
    showCamMessage(`<p>⚠️ ${result.reason}</p><button class="btn btn-small" id="btn-cal-retry">다시 측정</button>`, 'error');
    $('#btn-cal-retry').addEventListener('click', runCalibration);
  }
}

// ── 개인 맞춤 보정 ②찡그림 ③웃음 (D6-2) ─────────────────
const sleep = (ms, signal) => new Promise((r) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); r(); });
});

/** 표정 하나 등록: 안내 → 준비 → 측정 (건너뛰기 가능). 건너뛰면 null */
async function captureStep(step, title, guide) {
  const ctrl = new AbortController();
  const ring = (n) => `<div class="cal-ring"><svg viewBox="0 0 36 36"><circle class="bg" cx="18" cy="18" r="16"/>
      <circle class="fg" id="cal-fg" cx="18" cy="18" r="16"/></svg><span id="cal-num">${n}</span></div>`;
  showCamMessage(`
    <p><strong>${step}/3 · ${title}</strong></p>
    <p>${guide}</p>
    <p class="small" id="cal-phase">준비하세요…</p>
    ${ring(PERSONAL.EXPR_SEC)}
    <button class="btn btn-small" id="btn-cal-skip">건너뛰기</button>`, 'calibrating');
  $('#btn-cal-skip').addEventListener('click', () => ctrl.abort());
  await sleep(PERSONAL.READY_SEC * 1000, ctrl.signal);
  if (ctrl.signal.aborted) return null;
  $('#cal-phase').textContent = '측정 중… 그 표정을 유지하세요';
  const t0 = performance.now();
  const tick = setInterval(() => {
    const p = Math.min(1, (performance.now() - t0) / (PERSONAL.EXPR_SEC * 1000));
    $('#cal-fg')?.style.setProperty('stroke-dashoffset', String(100 - p * 100));
    const num = $('#cal-num'); if (num) num.textContent = Math.ceil(PERSONAL.EXPR_SEC * (1 - p));
  }, 100);
  const frames = await engine.captureExpression(PERSONAL.EXPR_SEC, ctrl.signal);
  clearInterval(tick);
  return frames;
}

async function runExpressionCalibration() {
  const frown = await captureStep(2, '내 찡그림 등록', '문제가 <strong>헷갈릴 때처럼</strong> 미간을 찡그려 주세요.');
  const smile = await captureStep(3, '내 웃음 등록', '<strong>편하게 웃어</strong> 주세요.');
  hideCamMessage();
  const r = engine.fitPersonal({ frown, smile });
  const parts = [];
  if (r.info.confusion) parts.push(`찡그림 → 혼란 ${Math.round(r.info.confusion.reached * 100)}`);
  if (r.info.valence) parts.push(`웃음 → 정서가 +${r.info.valence.reached.toFixed(2)}`);
  if (r.used.length) toast(`보정 완료! 내 표정에 맞췄어요 (${parts.join(', ')}).`, { kind: 'success' });
  else toast('보정 완료! (표정 등록은 건너뛰어 기본 기준을 써요)', { kind: 'success' });
  for (const n of r.notes) toast(n, { kind: 'warn' });
  if (DEBUG) console.info('[개인 맞춤 보정]', JSON.stringify(r.info), '무표정 흔들림 p95', JSON.stringify(engine.neutralStats));
}

// ── 실시간 표시 ──────────────────────────────────────────
engine.addEventListener('frame', (e) => overlay?.render(e.detail.landmarks, e.detail.hands));

engine.addEventListener('sample', (e) => {
  const s = e.detail.snapshot;
  // [D8-1] 6종 감정: V–A 사분면 → 감정 가족 → AU 근거 → softmax. 글자는 지도를 따른다
  const emo = s.emo6r;                         // [D11-2] 엔진이 계산한 6종 감정
  const top = s.emo6 ?? lastTop;
  lastTop = top;
  s.emoColor = emo ? EMOTIONS6[top].color : NO_FACE.color;
  bars?.update(s);
  vaMap?.update(engine.getTrail(), emo ? s : null);   // [D12-3] 얼굴이 없으면 현재 점을 지운다 (오래된 값이 남지 않게)
  emoPanel?.update(emo, s);
  if (emo) summary.addSample(top, 1 / SMOOTHING.SAMPLE_HZ);
  if (Date.now() - liveTlAt >= 1000) {   // 1초에 한 번
    liveTlAt = Date.now();
    liveTl?.update(engine.history, sessionLog.startedAt);
    summary.render();
  }
  renderState(s, emo, top);
});

// [D12-3] 얼굴이 보이지 않을 때 감정 카드: 마지막 감정(예: 평온함)을 남기지 않고 '측정 대기'로 표시
const NO_FACE = { label: '측정 대기', emoji: '👤', color: '#8a94a3' };

function renderState(s, emo, top) {
  // 큰 글자 = 지금 감정 (V–A 지도와 같은 뜻), 작은 줄 = 학습 상태 (퀴즈·알림 판단에 쓰는 상태)
  const E = emo ? (EMOTIONS6[top] ?? EMOTIONS6.calm) : NO_FACE;
  const st = STATES[s.state] ?? STATES.neutral;
  $('#state-emoji').textContent = E.emoji;
  $('#state-label').textContent = E.label;
  $('#state-prob').textContent = emo ? `${(emo.probs[top] * 100).toFixed(1)}%` : '–';
  $('#state-desc').textContent = emo ? quadrantText(emo.quadrant) : '얼굴이 보이지 않아요';
  $('#state-card').style.setProperty('--state-color', E.color);
  $('#learn-state').textContent = `${st.emoji} ${st.label}`;
  $('#learn-desc').textContent = `· ${st.desc}`;
  if (overlay) overlay.color = E.color;
  const badge = $('#state-badge');
  badge.textContent = `${E.emoji} ${E.label} · ${st.label}`;
  badge.style.setProperty('--state-color', E.color);
  // [D8-4] 현재 사분면 상자
  $('#quad-name').textContent = emo ? quadrantText(emo.quadrant) : '–';
  $('#quad-va').textContent = emo
    ? `V ${s.valence >= 0 ? '+' : ''}${s.valence.toFixed(2)} · A ${s.arousal >= 0 ? '+' : ''}${s.arousal.toFixed(2)}`
    : '얼굴이 보이면 다시 측정해요';
  $('#quad-box').style.setProperty('--c', E.color);
  const smile = $('#state-smile');
  if (overlay) overlay.handColor = s.selfTouch === 'mouth' ? '#ff9f43' : s.selfTouch === 'chin' ? '#ffd166' : '#7fd1ff';
  if (s.occluded) smile.textContent = '✋ 손이 입을 가리고 있어요 — 표정 값은 가려지기 직전 값을 유지해요';
  else if (s.selfTouch === 'mouth') smile.textContent = '✋ 입 주변을 만지고 있어요 — 이어지면 긴장·불안 신호로 볼 수 있어요';
  else if (s.selfTouch === 'chin') smile.textContent = '🤔 턱을 괴고 있어요 (생각하는 자세일 수도 있어요)';
  else if (s.duchenne === true) smile.textContent = '😊 눈가까지 웃는 진짜 미소(Duchenne)';
  else if (s.duchenne === false) smile.textContent = '🙂 입만 웃고 있어요 — 억지 미소일 수 있어요';
  else smile.textContent = '';
}
