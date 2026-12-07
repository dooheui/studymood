/**
 * coach.js — 피드백 타이밍 (즉시 개입 알림)
 *
 * 피드백은 네 층으로 나뉜다 (설계 결정 D3-1):
 *   ① 답 제출 직후 한두 줄       → quiz.js (규칙표)
 *   ② 세트(5문제) 요약           → quiz.js
 *   ③ 즉시 개입(예외적으로만)    → 이 파일
 *      - 스트레스·좌절이 60초 이상 이어짐 → 휴식 제안
 *      - 졸림이 30초 이상 이어짐           → 기지개·깨우기 호흡 제안
 *      - 자리 비움 30초 이상 뒤 돌아옴     → 인사 + 이어서 할지 묻기
 *      - 공부 25분(뽀모도로)               → 휴식 제안
 *   ④ 세션 종료 리포트           → Phase 4
 *
 * 지키는 규칙
 *   - 문제를 푸는 중이거나 튜터에 입력 중이면 알림을 미뤘다가, 끝나면 그때도 해당될 때만 보여 준다.
 *   - ③의 상태 알림은 10분에 최대 1번 (뽀모도로는 시간 규칙이라 따로 센다).
 *   - "지금은 괜찮아요"를 누르면 그 판단을 존중해 그 규칙의 기준 시간을 1.5배(최대 2배)로 늘린다.
 *   - 알림은 화면 구석의 작은 토스트로, 화면을 막지 않는다.
 */
import { TIMING } from './config.js';
import { toast } from './ui.js';

const RULES = {
  stress: {
    sustainKey: 'STRESS_SUSTAIN_SEC', state: 'stressed', cooldown: true,
    msg: '1분 넘게 긴장된 표정이 이어지고 있어요. 3분만 숨을 고르고 오면 머리가 더 잘 돌아갈 거예요.',
    accept: '🌿 잠깐 쉬기', pattern: 'calm',
  },
  drowsy: {
    sustainKey: 'DROWSY_SUSTAIN_SEC', state: 'drowsy', cooldown: true,
    msg: '눈이 자꾸 감기는 것 같아요. 기지개 한 번 켜고, 깨우기 호흡을 해 볼까요?',
    accept: '⚡ 깨우기 호흡', pattern: 'energize',
  },
  welcome: {
    cooldown: true,
    msg: '다시 오셨네요! 쉬고 오셨다면 하던 데서 이어서 해요.',
    accept: null,
  },
  pomodoro: {
    cooldown: false,
    msg: `${TIMING.POMODORO_MIN}분 동안 공부했어요. 5분 쉬고 다음 세트를 시작하면 집중이 더 오래가요.`,
    accept: '🌿 5분 쉬기', pattern: 'auto', snooze: '조금 더 할게요',
  },
};

export class Coach extends EventTarget {
  /**
   * @param {object} o
   * @param {EventTarget} o.engine     emotion.js (sample 이벤트)
   * @param {import('./session.js').SessionLog} o.log
   * @param {() => (string|null)} o.busy   지금 바쁜 이유('퀴즈 푸는 중' 등) 또는 null
   * @param {(o:{reason:string, pattern:string}) => void} o.onRest
   */
  constructor({ engine, log, busy, onRest }) {
    super();
    this.engine = engine;
    this.log = log;
    this.busy = busy;
    this.onRest = onRest;
    this.speed = 1;                 // 디버그: 시간 기준을 이 배수만큼 줄인다
    this.paused = false;            // 휴식 중에는 알림을 보내지 않는다
    this.factor = { stress: 1, drowsy: 1 };   // "지금은 괜찮아요" 반영 배수
    this.track = {
      stress: { since: null, last: null },
      drowsy: { since: null, last: null },
      away: { since: null, last: null, long: false },
    };
    this.lastNudgeAt = -Infinity;
    this.pending = null;            // { rule, at }
    this.studySec = 0;              // 뽀모도로용 누적 공부 시간
    this.lastSampleAt = null;
    this.closeToast = null;
    engine.addEventListener('sample', (e) => this.onSample(e.detail.snapshot));
  }

  sec(key) { return TIMING[key] / this.speed; }

  /** 휴식 시작·끝 (rest.js가 부른다) */
  setPaused(on) {
    this.paused = on;
    if (on) {
      this.pending = null;
      this.closeToast?.();
      this.studySec = 0;                          // 쉬었으면 뽀모도로 다시 시작
      for (const t of Object.values(this.track)) { t.since = null; t.last = null; t.long = false; }
    }
  }

  /** 튜터 대화에서 학생이 "괜찮아요, 계속할게요"를 고른 경우 — 같은 존중 규칙 적용 */
  respectUser(rule = 'stress') {
    this.bumpFactor(rule);
    this.lastNudgeAt = Date.now();               // 방금 물어봤으니 쿨다운 시작
    this.log.add('nudge', { rule, action: 'dismissed', via: 'tutor' });
  }

  bumpFactor(rule) {
    if (!(rule in this.factor)) return;
    this.factor[rule] = Math.min(this.factor[rule] * TIMING.DISMISS_BACKOFF, TIMING.DISMISS_BACKOFF_MAX);
  }

  onSample(s) {
    const now = Date.now();
    const dt = this.lastSampleAt ? Math.min((now - this.lastSampleAt) / 1000, 2) : 0;
    this.lastSampleAt = now;
    if (this.paused) return;

    // 뽀모도로: 카메라가 켜져 있고 탭을 보고 있는 시간만 센다 (다른 탭에서는 sample이 오지 않음)
    if (s.cameraOn || s.debug) this.studySec += dt * this.speed;

    const stressy = s.state === 'stressed' || s.emo6 === 'anger' || s.emo6 === 'anxiety';   // [D11-2] 화면 감정과 같게
    this.follow('stress', stressy, now);
    this.follow('drowsy', s.state === 'drowsy', now);
    const awayNow = s.state === 'away';
    const wasLongAway = this.track.away.long;
    this.follow('away', awayNow, now);
    if (this.duration('away', now) >= this.sec('AWAY_SUSTAIN_SEC')) this.track.away.long = true;

    // 미뤄 둔 알림 처리
    if (this.pending) {
      const p = this.pending;
      if ((now - p.at) / 1000 > TIMING.PENDING_MAX_SEC) {
        this.log.add('nudge', { rule: p.rule, action: 'dropped', why: '오래 바빴음' });
        this.pending = null;
      } else if (!this.busy()) {
        this.pending = null;
        if (this.stillRelevant(p.rule, s)) this.show(p.rule);
        else this.log.add('nudge', { rule: p.rule, action: 'dropped', why: '상태가 이미 바뀜' });
      }
      return;
    }

    // 자리 비움 → 돌아옴
    if (wasLongAway && !awayNow && s.faceVisible) {
      this.track.away.long = false;
      this.request('welcome');
      return;
    }
    if (this.duration('stress', now) >= this.sec('STRESS_SUSTAIN_SEC') * this.factor.stress) { this.request('stress'); return; }
    if (this.duration('drowsy', now) >= this.sec('DROWSY_SUSTAIN_SEC') * this.factor.drowsy) { this.request('drowsy'); return; }
    if (this.studySec >= TIMING.POMODORO_MIN * 60) this.request('pomodoro');
  }

  /** 상태가 이어지는지 추적 (GRACE_SEC 안의 짧은 끊김은 이어진 것으로 본다) */
  follow(name, active, now) {
    const t = this.track[name];
    if (active) {
      t.since ??= now;
      t.last = now;
    } else if (t.since != null && (now - t.last) / 1000 > TIMING.GRACE_SEC) {
      t.since = null;
    }
  }

  duration(name, now) {
    const t = this.track[name];
    return t.since == null ? 0 : (now - t.since) / 1000;
  }

  stillRelevant(rule, s) {
    if (rule === 'stress') return s.state === 'stressed' || s.emo6 === 'anger' || s.emo6 === 'anxiety' || s.stress >= 50;
    if (rule === 'drowsy') return s.state === 'drowsy' || s.state === 'bored';
    return true;   // welcome, pomodoro
  }

  inCooldown(now = Date.now()) {
    return (now - this.lastNudgeAt) / 1000 < this.sec('COOLDOWN_SEC');
  }

  request(rule) {
    const R = RULES[rule];
    const now = Date.now();
    if (R.cooldown && this.inCooldown(now)) {
      // 쿨다운 중: 알림 없이 추적만 다시 시작 (같은 상태가 계속되면 쿨다운 뒤에 다시 판단)
      if (this.track[rule]) this.track[rule].since = now;
      return;
    }
    if (rule === 'pomodoro') this.studySec = 0;
    if (this.track[rule]) this.track[rule].since = null;
    const why = this.busy();
    if (why) {
      this.pending = { rule, at: now };
      this.log.add('nudge', { rule, action: 'deferred', why });
      return;
    }
    this.show(rule);
  }

  show(rule) {
    const R = RULES[rule];
    if (R.cooldown) this.lastNudgeAt = Date.now();
    this.log.add('nudge', { rule, action: 'shown' });
    this.dispatchEvent(new CustomEvent('nudge', { detail: { rule } }));
    let answered = false;
    const actions = [];
    if (R.accept) {
      actions.push({
        label: R.accept, primary: true,
        onClick: () => { answered = true; this.log.add('nudge', { rule, action: 'accepted' }); this.onRest?.({ reason: rule, pattern: R.pattern }); },
      });
    }
    if (R.snooze) {
      actions.push({
        label: R.snooze,
        onClick: () => {
          answered = true;
          this.studySec = (TIMING.POMODORO_MIN - TIMING.POMODORO_SNOOZE_MIN) * 60;
          this.log.add('nudge', { rule, action: 'dismissed' });
        },
      });
    } else if (R.accept) {
      actions.push({
        label: '지금은 괜찮아요',
        onClick: () => { answered = true; this.bumpFactor(rule); this.log.add('nudge', { rule, action: 'dismissed' }); },
      });
    }
    const close = toast(R.msg, { actions, timeout: TIMING.TOAST_SEC * 1000, kind: rule === 'welcome' ? 'success' : 'info' });
    this.closeToast = () => { answered = true; close(); };
    // 답하지 않고 사라진 알림도 기록 (토스트가 닫힌 뒤 확인)
    setTimeout(() => { if (!answered) this.log.add('nudge', { rule, action: 'ignored' }); }, TIMING.TOAST_SEC * 1000 + 500);
  }
}
