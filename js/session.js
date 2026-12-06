/**
 * session.js — 세션 기록 (Affective Loop 로그)
 *
 * 표정 지표의 시간별 기록은 emotion.js의 engine.history에 있고,
 * 여기에는 "무슨 일이 있었는지"(이벤트)만 시간순으로 남긴다.
 *   quiz     퀴즈 답 제출 {correct, level, group, tag}
 *   level    난이도 변경 {from, to}
 *   nudge    즉시 개입 알림 {rule, action: shown|accepted|dismissed|ignored|dropped}
 *   rest     휴식 {phase: start|end, minutes, pattern, reason, before, after, delta, completed}
 *   chat     튜터 대화 {tone, incongruent, incType, textV, textA, faceV, faceA, distance}  ※ 대화 내용은 남기지 않는다
 *   crisis   위기 안내 표시 (내용은 남기지 않는다)
 * Phase 4의 타임라인 그래프와 세션 리포트가 이 기록을 읽는다.
 *
 * 프라이버시: 메모리(이 객체)에만 있고 저장·전송하지 않는다. 새로고침하면 사라진다.
 */
export class SessionLog extends EventTarget {
  constructor() {
    super();
    this.clear();
  }

  add(type, data = {}) {
    const ev = { ...data, t: Date.now(), type };   // data에 같은 이름이 있어도 시각·종류는 덮어쓰지 않는다
    this.events.push(ev);
    this.dispatchEvent(new CustomEvent('event', { detail: ev }));
    return ev;
  }

  /** 특정 종류의 이벤트만 */
  of(type) { return this.events.filter((e) => e.type === type); }

  clear() {
    this.startedAt = Date.now();
    this.events = [];
    this.dispatchEvent(new Event('clear'));
  }
}

export const sessionLog = new SessionLog();
