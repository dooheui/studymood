/**
 * ui.js — 공통 화면 도우미
 * 화면 전환, 비차단 알림(토스트), 점수 숨기기 같은 여러 모듈이 같이 쓰는 기능.
 */
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function showScreen(id) {
  $$('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  window.scrollTo(0, 0);
}

/** HTML 특수문자 이스케이프 (사용자·AI 텍스트를 화면에 넣을 때 항상 사용) */
export function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/**
 * 화면 구석의 작은 비차단 알림
 * actions: [{ label, onClick, primary }]
 */
export function toast(message, { actions = [], timeout = 6000, kind = 'info' } = {}) {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.setAttribute('role', 'status');
  el.innerHTML = `<div class="toast-msg">${esc(message)}</div>`;
  if (actions.length) {
    const row = document.createElement('div');
    row.className = 'toast-actions';
    for (const a of actions) {
      const b = document.createElement('button');
      b.className = a.primary ? 'btn btn-small btn-primary' : 'btn btn-small';
      b.textContent = a.label;
      b.onclick = () => { a.onClick?.(); close(); };
      row.appendChild(b);
    }
    el.appendChild(row);
  }
  const x = document.createElement('button');
  x.className = 'toast-close';
  x.setAttribute('aria-label', '닫기');
  x.textContent = '×';
  x.onclick = () => close();
  el.appendChild(x);
  box.appendChild(el);
  let timer = timeout ? setTimeout(close, timeout) : null;
  function close() {
    clearTimeout(timer);
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 200);
  }
  return close;
}

/** 점수 숨기기 모드: 실시간 수치를 숨기고 리포트에서만 보여 준다 */
const HIDE_KEY = 'studymood.hideScores';
export function initHideScores(toggle) {
  const apply = (on) => {
    document.body.classList.toggle('hide-scores', on);
    toggle.checked = on;
  };
  apply(localStorage.getItem(HIDE_KEY) === '1');
  toggle.addEventListener('change', () => {
    localStorage.setItem(HIDE_KEY, toggle.checked ? '1' : '0');
    apply(toggle.checked);
  });
}
