/**
 * setup.js — 퀴즈 시작 전 설정 화면
 * 공부 모드(A/B/C) → 범위(주차·자료) → 파일 첨부 → 주제·시작 난이도 → 시작
 */
import { ATTACH, LEVELS, QUIZ } from './config.js';
import { MODES } from './materials.js';
import { getApiKey, keyEvents } from './gemini.js';
import { esc } from './ui.js';

export class SetupView {
  constructor(root, materials, { onStart, onChatOnly, onOpenSettings }) {
    this.root = root;
    this.m = materials;
    this.onStart = onStart;
    this.onChatOnly = onChatOnly;
    this.onOpenSettings = onOpenSettings;
    this.openWeeks = new Set();
    this.renderShell();
    materials.addEventListener('change', () => this.update());
    keyEvents.addEventListener('change', () => this.update());
    this.update();
  }

  renderShell() {
    this.root.innerHTML = `
      <div class="setup">
        <div class="setup-notice" hidden></div>
        <fieldset class="modes"><legend>공부 모드</legend><div class="mode-cards"></div></fieldset>
        <section class="scope" hidden>
          <div class="section-head"><h4>범위 <span class="muted small scope-count"></span></h4>
            <div class="row"><button class="btn btn-small btn-ghost" data-act="all">전체 선택</button>
            <button class="btn btn-small btn-ghost" data-act="none">전체 해제</button></div></div>
          <div class="weeks"></div>
        </section>
        <section class="attach" hidden>
          <h4>파일 첨부</h4>
          <label class="dropzone">
            <input type="file" multiple accept="${ATTACH.ACCEPT}" hidden>
            <span>📎 PDF · TXT · MD · DOCX 파일을 끌어다 놓거나 <u>눌러서 고르기</u></span>
          </label>
          <p class="small muted privacy-line">🔒 첨부 파일은 이 브라우저 안에서만 읽고 저장하지 않아요.
            단, 글자를 읽을 수 없는 PDF는 내용을 Google Gemini로 보내 텍스트를 추출해요 (얼굴 영상은 여전히 전송되지 않아요).</p>
          <ul class="file-list"></ul>
        </section>
        <section class="options">
          <label class="field"><span>주제 <span class="muted small">(선택)</span></span>
            <input type="text" class="topic" placeholder="예: FACS, Russell 원형 모델, 감정 AI 윤리"></label>
          <label class="field"><span>시작 난이도</span>
            <select class="start-level">${Object.entries(LEVELS).map(([k, v]) =>
              `<option value="${k}" ${k === QUIZ.START_LEVEL ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
        </section>
        <div class="start-row">
          <button class="btn btn-primary btn-large" data-act="start">📝 퀴즈 대화 시작</button>
          <button class="btn" data-act="chat-only">💬 퀴즈 없이 질문만</button>
          <p class="start-why small muted"></p>
        </div>
      </div>`;

    const r = this.root;
    r.querySelector('[data-act=all]').onclick = () => this.m.setDocs(this.m.lecture.docs.map((d) => d.id), true);
    r.querySelector('[data-act=none]').onclick = () => this.m.setDocs(this.m.lecture.docs.map((d) => d.id), false);
    const input = r.querySelector('input[type=file]');
    input.onchange = () => { this.m.addFiles([...input.files]); input.value = ''; };
    const dz = r.querySelector('.dropzone');
    dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('over'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('over'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('over');
      this.m.addFiles([...e.dataTransfer.files]);
    });
    r.querySelector('[data-act=start]').onclick = () => {
      this.onStart?.({ topic: r.querySelector('.topic').value.trim(), level: r.querySelector('.start-level').value });
    };
    r.querySelector('[data-act=chat-only]').onclick = () => this.onChatOnly?.();
  }

  update() {
    const m = this.m;
    const r = this.root;
    const lec = m.lecture;

    // 안내 (배포판: 수업 자료 없음)
    const notice = r.querySelector('.setup-notice');
    if (lec.reason === 'deploy-public') {
      notice.hidden = false;
      notice.innerHTML = '📚 배포판에는 저작권 때문에 수업 자료 중 <strong>공개용 시험뱅크</strong>만 기본으로 들어 있어요. 다른 수업 자료는 <strong>통합 모드</strong>나 <strong>내 파일 모드</strong>에서 PDF를 첨부해 함께 쓸 수 있어요.';
    } else if (!lec.available) {
      notice.hidden = false;
      notice.innerHTML = lec.reason === 'deploy'
        ? '📚 배포판에는 저작권 때문에 수업 자료가 들어 있지 않아요. <strong>내 파일 모드</strong>에서 수업 자료 PDF를 직접 첨부해 주세요.'
        : '📚 수업 자료 데이터(data/lecture)를 찾지 못했어요. <code>analysis/preprocess.py</code>를 먼저 실행하거나, 파일을 첨부해 주세요.';
    } else notice.hidden = true;

    // 모드 카드
    r.querySelector('.mode-cards').innerHTML = Object.entries(MODES).map(([k, v]) => {
      const disabled = k !== 'files' && !lec.available;
      return `<label class="mode-card ${m.mode === k ? 'on' : ''} ${disabled ? 'disabled' : ''}">
        <input type="radio" name="study-mode" value="${k}" ${m.mode === k ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
        <strong>${esc(v.label)}</strong><span class="small">${esc(v.desc)}</span></label>`;
    }).join('');
    r.querySelectorAll('input[name=study-mode]').forEach((x) => { x.onchange = () => m.setMode(x.value); });

    // 범위 (수업 자료)
    const scope = r.querySelector('.scope');
    scope.hidden = !m.usesLecture;
    if (m.usesLecture) this.renderWeeks();

    // 첨부
    r.querySelector('.attach').hidden = !m.usesFiles;
    if (m.usesFiles) this.renderFiles();

    // 시작 버튼
    const ready = m.readiness();
    const hasKey = !!getApiKey();
    const btn = r.querySelector('[data-act=start]');
    btn.disabled = !hasKey || !ready.ok;
    r.querySelector('[data-act=chat-only]').disabled = !hasKey;   // 자료가 없어도 질문은 할 수 있다
    const why = r.querySelector('.start-why');
    if (!hasKey) {
      why.innerHTML = '🔑 API 키를 입력하면 사용할 수 있어요. <button class="link-btn" data-act="open-settings">설정 열기</button>';
      why.querySelector('[data-act=open-settings]').onclick = () => this.onOpenSettings?.();
    } else if (!ready.ok) why.textContent = ready.why;
    else why.textContent = `범위: ${m.describeScope()}${ready.busy ? ' · 아직 읽는 중인 파일은 끝나면 다음 문제부터 반영돼요' : ''}`;
  }

  renderWeeks() {
    const m = this.m;
    const byWeek = new Map();
    for (const d of m.lecture.docs) {
      const k = d.week ?? 'ref';
      if (!byWeek.has(k)) byWeek.set(k, []);
      byWeek.get(k).push(d);
    }
    const sel = m.lecture.docs.filter((d) => m.selected.has(d.id));
    this.root.querySelector('.scope-count').textContent =
      `${sel.length}/${m.lecture.docs.length}개 자료 · ${sel.reduce((a, d) => a + d.pages, 0)}쪽`;

    const weeks = this.root.querySelector('.weeks');
    weeks.innerHTML = [...byWeek.entries()].map(([wk, docs]) => {
      const n = docs.filter((d) => m.selected.has(d.id)).length;
      const state = n === 0 ? '' : n === docs.length ? 'checked' : 'data-mixed="1"';
      const label = wk === 'ref' ? '공통 참고' : `${wk}주차`;
      const open = this.openWeeks.has(String(wk));
      return `<div class="week ${n ? 'has' : ''}">
        <div class="week-head">
          <label class="week-check"><input type="checkbox" data-week="${wk}" ${state}><span>${label}</span></label>
          <button class="link-btn small" data-toggle="${wk}" aria-expanded="${open}">${n}/${docs.length} ${open ? '▲' : '▼'}</button>
        </div>
        <div class="week-docs" ${open ? '' : 'hidden'}>
          ${docs.map((d) => `<label class="doc-check"><input type="checkbox" data-doc="${d.id}" ${m.selected.has(d.id) ? 'checked' : ''}>
            <span>${esc(d.title)} <span class="muted small">${d.pages}쪽${d.ocr ? ' · OCR' : ''}</span></span></label>`).join('')}
        </div></div>`;
    }).join('');
    weeks.querySelectorAll('input[data-mixed]').forEach((x) => { x.indeterminate = true; });
    weeks.querySelectorAll('input[data-week]').forEach((x) => {
      x.onchange = () => {
        const wk = x.dataset.week;
        const ids = m.lecture.docs.filter((d) => String(d.week ?? 'ref') === wk).map((d) => d.id);
        m.setDocs(ids, x.checked);
      };
    });
    weeks.querySelectorAll('input[data-doc]').forEach((x) => { x.onchange = () => m.toggleDoc(x.dataset.doc, x.checked); });
    weeks.querySelectorAll('[data-toggle]').forEach((b) => {
      b.onclick = () => {
        const k = b.dataset.toggle;
        this.openWeeks.has(k) ? this.openWeeks.delete(k) : this.openWeeks.add(k);
        this.renderWeeks();
      };
    });
  }

  renderFiles() {
    const list = this.root.querySelector('.file-list');
    const icon = { reading: '⏳', ai: '🤖', ready: '✅', error: '⚠️', 'needs-key': '🔑' };
    list.innerHTML = this.m.files.map((f) => `
      <li class="file ${f.status}">
        <span class="file-icon">${icon[f.status] ?? '📄'}</span>
        <span class="file-main"><span class="file-name">${esc(f.name)}</span>
          <span class="file-msg small">${esc(f.message)}</span></span>
        ${f.status === 'needs-key' && getApiKey() ? `<button class="btn btn-small" data-ai="${f.id}">AI로 읽기</button>` : ''}
        <button class="btn btn-small btn-ghost" data-rm="${f.id}" aria-label="${esc(f.name)} 빼기">✕</button>
      </li>`).join('') || '<li class="muted small">아직 첨부한 파일이 없어요.</li>';
    list.querySelectorAll('[data-rm]').forEach((b) => { b.onclick = () => this.m.removeFile(b.dataset.rm); });
    list.querySelectorAll('[data-ai]').forEach((b) => { b.onclick = () => this.m.retryAi(b.dataset.ai); });
  }
}
