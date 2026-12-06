/**
 * settings.js — API 키 입력칸과 설정 창
 * - 키 입력칸은 시작 화면(동의 체크 바로 아래)과 설정 창 두 곳에 같은 모양으로 들어간다.
 * - 기본은 sessionStorage(탭을 닫으면 사라짐), "이 브라우저에 기억하기"를 켜면 localStorage.
 */
import { GEMINI } from './config.js';
import {
  getApiKey, setApiKey, clearApiKey, isKeyRemembered, keyEvents,
  testConnection, getModels, setModels, resetModels, isFallbackActive, resetFallback,
} from './gemini.js';
import { esc, $ } from './ui.js';

const TIER_LABEL = { main: '퀴즈·튜터·PDF 읽기용', light: '짧은 분석용(대체 모델)' };
let panelSeq = 0;

/** API 키 입력 패널을 container 안에 만든다 */
export function mountKeyPanel(container) {
  const n = ++panelSeq;
  container.innerHTML = `
    <div class="key-panel">
      <label for="api-key-${n}" class="key-label">Gemini API 키 <span class="muted small">(선택)</span></label>
      <p class="small muted">퀴즈와 튜터에 필요해요. 웹캠 표정 인식은 키 없이도 쓸 수 있어요.
        <a href="${GEMINI.API_KEY_URL}" target="_blank" rel="noopener noreferrer">API 키 발급받기 ↗</a></p>
      <div class="key-row">
        <input id="api-key-${n}" class="key-input" type="password" autocomplete="off" spellcheck="false"
          placeholder="AIza…로 시작하는 키를 붙여 넣으세요">
        <button type="button" class="btn btn-small key-eye" aria-pressed="false" aria-controls="api-key-${n}">보기</button>
      </div>
      <div class="key-row2">
        <label class="switch small"><input type="checkbox" class="key-remember"><span>이 브라우저에 기억하기</span></label>
        <span class="small muted">공용 PC에서는 켜지 마세요</span>
      </div>
      <div class="key-actions">
        <button type="button" class="btn btn-small key-test">연결 확인</button>
        <button type="button" class="btn btn-small btn-ghost key-clear">지우기</button>
        <span class="key-status small muted" aria-live="polite"></span>
      </div>
      <ul class="key-results" aria-live="polite"></ul>
    </div>`;

  const input = container.querySelector('.key-input');
  const eye = container.querySelector('.key-eye');
  const remember = container.querySelector('.key-remember');
  const status = container.querySelector('.key-status');
  const results = container.querySelector('.key-results');

  const sync = () => {
    const k = getApiKey();
    if (document.activeElement !== input) input.value = k;
    remember.checked = isKeyRemembered();
    status.textContent = !k ? '키 없음' : isKeyRemembered() ? '저장됨 · 이 브라우저에 기억' : '저장됨 · 이 탭에서만 (닫으면 사라짐)';
  };
  const save = () => { setApiKey(input.value, remember.checked); results.innerHTML = ''; };

  eye.onclick = () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    eye.textContent = show ? '숨기기' : '보기';
    eye.setAttribute('aria-pressed', String(show));
  };
  input.addEventListener('change', save);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { save(); runTest(); } });
  remember.addEventListener('change', () => { if (getApiKey() || input.value) save(); });
  container.querySelector('.key-clear').onclick = () => { clearApiKey(); input.value = ''; results.innerHTML = ''; };
  container.querySelector('.key-test').onclick = () => { save(); runTest(); };

  async function runTest() {
    if (!getApiKey()) { results.innerHTML = '<li class="bad">API 키를 먼저 입력해 주세요.</li>'; return; }
    const models = getModels();
    results.innerHTML = ['main', 'light'].map((t) =>
      `<li class="pending">⏳ ${TIER_LABEL[t]} <code>${esc(models[t])}</code> 확인 중…</li>`).join('');
    const res = await testConnection();
    results.innerHTML = ['main', 'light'].map((t) => {
      const r = res.find((x) => x.tier === t);
      if (!r) return `<li class="skip">– ${TIER_LABEL[t]} <code>${esc(models[t])}</code>: 키 문제로 건너뜀</li>`;
      return r.ok
        ? `<li class="ok">✅ ${TIER_LABEL[t]} <code>${esc(r.model)}</code> 연결됨 (${(r.ms / 1000).toFixed(1)}초)</li>`
        : `<li class="bad">❌ ${TIER_LABEL[t]} <code>${esc(r.model)}</code>: ${esc(r.message)}</li>`;
    }).join('');
    const main = res.find((x) => x.tier === 'main');
    const light = res.find((x) => x.tier === 'light');
    if (main && !main.ok && main.kind === 'quota' && light?.ok) {
      results.insertAdjacentHTML('beforeend',
        '<li class="note">ℹ️ 기본 모델이 사용량 제한에 걸렸어요. 사용 중에 같은 일이 생기면 가벼운 모델로 자동 전환돼요.</li>');
    }
  }

  keyEvents.addEventListener('change', sync);
  sync();
}

/** 설정 창 (상단 ⚙️ 버튼) */
export function initSettingsDialog() {
  const dlg = $('#settings-dialog');
  mountKeyPanel($('#settings-key'));
  const main = $('#model-main');
  const light = $('#model-light');
  const fb = $('#fallback-status');

  const fill = () => {
    const m = getModels();
    main.value = m.main;
    light.value = m.light;
    main.placeholder = GEMINI.DEFAULT_MODELS.main;
    light.placeholder = GEMINI.DEFAULT_MODELS.light;
    fb.hidden = !isFallbackActive();
  };
  $('#btn-settings').onclick = () => { fill(); dlg.showModal(); };
  $('#btn-settings-close').onclick = () => dlg.close();
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });   // 바깥 클릭으로 닫기
  $('#btn-models-save').onclick = () => {
    setModels({ main: main.value, light: light.value });
    fill();
    $('#models-msg').textContent = '저장했어요. "연결 확인"으로 새 모델을 시험해 보세요.';
  };
  $('#btn-models-reset').onclick = () => {
    resetModels();
    fill();
    $('#models-msg').textContent = '기본 모델로 되돌렸어요.';
  };
  $('#btn-fallback-reset').onclick = () => { resetFallback(); fill(); };
}
