/**
 * emotion.js — 감정 엔진
 *
 * 흐름: 웹캠 프레임 → MediaPipe Face Landmarker(브라우저 안 WASM) → blendshape 52개 + 머리 자세
 *       → 개인 기준선 대비 Δ → 지표(V, A, 스트레스, 혼란, 집중도, 졸림) → 이동평균 → 학습 상태 분류
 *       + Hand Landmarker(초당 5번) → 손이 입·턱 근처인지 → 얼굴 만지기(self-adaptor) 신호, 입 가려짐 처리 (D5-3)
 *
 * 프라이버시: 영상 프레임은 이 파일 밖으로 나가지 않는다. 밖으로 내보내는 것은 숫자(지표)뿐이다.
 *
 * 이벤트 (EventTarget):
 *   'frame'  { landmarks, hands }   매 프레임 (오버레이용)
 *   'sample' { snapshot }           SMOOTHING.SAMPLE_HZ 주기 (차트·기록용)
 *   'state'  { state, prev }        학습 상태가 바뀔 때
 *   'event'  { type, ... }          하품 등 순간 이벤트
 *   'status' { message, level }     로딩·카메라 상태 메시지
 */
import {
  MEDIAPIPE_BUNDLE, MEDIAPIPE_WASM, FACE_MODEL_URL, HAND_MODEL_URL,
  CALIBRATION, SMOOTHING, WEIGHTS, EMO6, FOCUS, DROWSY, DUCHENNE, MOTION_NORM, STATE_RULES, SQUINT, HANDS, PERSONAL,
} from './config.js';
import { EmotionTracker } from './emotion6.js';

// ── blendshape → 특징 ────────────────────────────────────
// 좌우 쌍은 평균해서 하나의 특징으로 쓴다.
const PAIRS = {
  mouthSmile: ['mouthSmileLeft', 'mouthSmileRight'],
  mouthFrown: ['mouthFrownLeft', 'mouthFrownRight'],
  browDown: ['browDownLeft', 'browDownRight'],
  browOuterUp: ['browOuterUpLeft', 'browOuterUpRight'],
  eyeWide: ['eyeWideLeft', 'eyeWideRight'],
  eyeSquint: ['eyeSquintLeft', 'eyeSquintRight'],
  cheekSquint: ['cheekSquintLeft', 'cheekSquintRight'],
  eyeBlink: ['eyeBlinkLeft', 'eyeBlinkRight'],
  mouthPress: ['mouthPressLeft', 'mouthPressRight'],
  noseSneer: ['noseSneerLeft', 'noseSneerRight'],
  mouthStretch: ['mouthStretchLeft', 'mouthStretchRight'],
  gazeUp: ['eyeLookUpLeft', 'eyeLookUpRight'],
  gazeDown: ['eyeLookDownLeft', 'eyeLookDownRight'],
  mouthRoll: ['mouthRollLower', 'mouthRollUpper'],   // [D5-5] 입술 말아 넣기(깨물기) — 아직 가중치 없음, 기록용
};
const SINGLES = ['browInnerUp', 'jawOpen'];
/** [D8-1] 6종 감정 계산과 검증 패널에 쓰는 blendshape */
export const BS_KEYS = ['mouthSmile', 'mouthFrown', 'jawOpen', 'eyeWide', 'browDown', 'browInnerUp',
  'browOuterUp', 'cheekSquint', 'noseSneer', 'mouthPress', 'mouthStretch'];
export const FEATURE_NAMES = [...Object.keys(PAIRS), ...SINGLES, 'gazeSide', 'motion'];

function extractFeatures(cats) {
  const s = {};
  for (const c of cats) s[c.categoryName] = c.score;
  const f = {};
  for (const [k, [l, r]] of Object.entries(PAIRS)) f[k] = ((s[l] ?? 0) + (s[r] ?? 0)) / 2;
  for (const k of SINGLES) f[k] = s[k] ?? 0;
  // 옆 보기: 왼쪽을 보면 왼눈 lookOut + 오른눈 lookIn (반대도 마찬가지)
  f.gazeSide = Math.max(
    ((s.eyeLookOutLeft ?? 0) + (s.eyeLookInRight ?? 0)) / 2,
    ((s.eyeLookOutRight ?? 0) + (s.eyeLookInLeft ?? 0)) / 2,
  );
  return { features: f, raw: s };
}

/** 4×4 변환 행렬(열 우선) → 머리 각도(도) */
function headPose(matrix) {
  if (!matrix?.data) return null;
  const m = matrix.data;
  const r = (row, col) => m[col * 4 + row];
  const deg = 180 / Math.PI;
  return {
    yaw: Math.atan2(r(0, 2), r(2, 2)) * deg,
    pitch: Math.asin(Math.max(-1, Math.min(1, -r(1, 2)))) * deg,
    roll: Math.atan2(r(1, 0), r(1, 1)) * deg,
  };
}

const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const ramp = (x, start, full) => clamp((x - start) / (full - start));
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

function weighted(terms, delta, positiveOnly, posKeys = []) {
  let sum = 0;
  for (const [k, w] of Object.entries(terms)) {
    const d = delta[k] ?? 0;
    sum += w * (positiveOnly || posKeys.includes(k) ? Math.max(0, d) : d);
  }
  return sum;
}

// ── 손 위치 → 얼굴 영역 (D5-3) ──────────────────────────
const MOUTH_PTS = [13, 14, 61, 291];                      // 윗입술·아랫입술·양 입꼬리
const CHIN_PTS = [152, 148, 377, 176, 400, 172, 397];     // 턱 끝과 턱선

/**
 * 손 랜드마크(21점 × 손 개수)가 얼굴의 어디에 가까운지.
 * 좌표는 0~1 정규화라 가로를 화면 비율(aspect)만큼 늘려 실제 거리처럼 맞추고, 얼굴 너비로 나눈다.
 */
export function handZone(face, hands, aspect = 4 / 3) {
  if (!face || !hands?.length) return { zone: null, dMouth: null, dChin: null };
  const P = (p) => ({ x: p.x * aspect, y: p.y });
  const fw = Math.hypot((face[234].x - face[454].x) * aspect, face[234].y - face[454].y) || 1e-3;
  const mp = MOUTH_PTS.map((i) => P(face[i]));
  const mouth = { x: mean(mp.map((p) => p.x)), y: mean(mp.map((p) => p.y)) };
  const chin = CHIN_PTS.map((i) => P(face[i]));
  let dMouth = Infinity, dChin = Infinity, belowMouth = false;
  for (const hand of hands) {
    const pts = hand.map(P);
    const cy = mean(pts.map((p) => p.y));
    for (const p of pts) {
      dMouth = Math.min(dMouth, Math.hypot(p.x - mouth.x, p.y - mouth.y) / fw);
      for (const c of chin) {
        const dc = Math.hypot(p.x - c.x, p.y - c.y) / fw;
        if (dc < dChin) { dChin = dc; belowMouth = cy > mouth.y; }
      }
    }
  }
  const zone = dMouth <= HANDS.MOUTH_DIST ? 'mouth'
    : (dChin <= HANDS.CHIN_DIST && belowMouth ? 'chin' : null);
  return { zone, dMouth, dChin };
}

// ── 개인 맞춤 보정 (D6-2) ────────────────────────────────
/** 한 프레임의 Δ → 혼란·스트레스·정서가의 가중합 Σwᵢ·Δxᵢ (게인·tanh 전). processResult와 같은 규칙 */
export function scoreSums(d) {
  const dC = d.mouthSmile >= WEIGHTS.confusion.smileGate ? { ...d, headTilt: 0 } : d;
  return {
    confusion: weighted(WEIGHTS.confusion.terms, dC, true),
    stress: weighted(WEIGHTS.stress.terms, d, true),
    valence: weighted(WEIGHTS.valence.terms, d, false, WEIGHTS.valence.positiveOnly),
  };
}

/** mean(tanh(g·sᵢ)) = target 이 되는 g (sᵢ > 0 가정, 이분법) */
export function fitGain(sums, target, lo, hi) {
  const f = (g) => mean(sums.map((s) => Math.tanh(g * s)));
  if (f(hi) < target) return hi;
  if (f(lo) > target) return lo;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) < target) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

const p95 = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
};

// ── 학습 상태 분류 (순수 함수: 보고서·디버그에서 그대로 사용) ──
export function classifyState(s) {
  const R = STATE_RULES;
  if (!s.faceVisible && s.noFaceSec >= R.AWAY_SEC) return 'away';
  if (!s.faceVisible) return s.prevState ?? 'neutral';
  if (s.eyesClosedSec >= R.DROWSY_CLOSED_SEC || s.perclos >= DROWSY.PERCLOS_THRESHOLD) return 'drowsy';
  // 손으로 입·얼굴을 만지는 행동이 이어짐 → 스트레스·불안 (D5-3, 보조 신호지만 입이 가려지면 표정만으로는 못 잡는다)
  if (HANDS.STATE_MOUTH && s.selfTouch === 'mouth' && s.selfTouchSec >= HANDS.SUSTAIN_SEC) return 'stressed';
  if (s.stress >= R.STRESS_MIN && s.valence <= R.STRESS_VALENCE_MAX) return 'stressed';
  // [D7-8] 슬픔: 입꼬리가 조금이라도 내려감 (FACS AU15). 스트레스(긴장)보다는 뒤, 혼란보다는 앞
  if ((s.frownD ?? 0) >= R.SAD_FROWN_MIN && (s.smileD ?? 0) < R.SAD_SMILE_MAX) return 'sad';
  if (s.confusion >= R.CONFUSION_MIN) return 'confused';
  if ((s.focus <= R.BORED_FOCUS_MAX && s.arousal <= R.BORED_AROUSAL_MAX) ||
      s.yawnsRecent >= DROWSY.YAWN_COUNT_FATIGUE) return 'bored';
  // [D7-9] 위 규칙에 안 걸려도 V–A 지도에서 부정 쪽 사분면에 있으면 지도와 같은 뜻의 상태로
  // [D8-2] 6종 감정 표시와 같은 기준: 원점에서 EMO6.DEAD_ZONE만 벗어나 제3사분면이면 슬픔·우울
  if (s.valence <= -EMO6.AXIS_BAND && s.arousal < 0 && Math.hypot(s.valence, s.arousal) >= EMO6.DEAD_ZONE) return 'sad';   // 우울·지루함 칸
  if (s.valence <= R.QUAD_V_NEG && s.arousal >= R.QUAD_A_HIGH) return 'stressed';  // 긴장·스트레스 칸
  if (s.valence >= R.CONFIDENT_VALENCE_MIN && s.stress <= R.CONFIDENT_STRESS_MAX) return 'confident';
  if (s.focus >= R.FLOW_FOCUS_MIN && s.arousal >= R.FLOW_AROUSAL_MIN &&
      s.arousal <= R.FLOW_AROUSAL_MAX && s.stress <= R.FLOW_STRESS_MAX) return 'flow';
  return 'neutral';
}

/** 표정 기록 요약: 얼굴이 보인 프레임의 평균 */
function summarizeRecording(rec, sec) {
  const face = rec.frames.filter((f) => f.face);
  const avg = (get) => (face.length ? mean(face.map(get)) : null);
  const clean = face.filter((f) => f.d);                     // 가려지지 않은 프레임만 Δ 평균
  const keys = clean.length ? Object.keys(clean[0].d) : [];
  const share = (pred) => (face.length ? face.filter(pred).length / face.length : 0);
  const dm = face.map((f) => f.dMouth).filter((x) => x != null && Number.isFinite(x));
  const dc = face.map((f) => f.dChin).filter((x) => x != null && Number.isFinite(x));
  const p = (x) => `${Math.round(x * 100)}%`;
  const states = {};
  for (const s of rec.states) states[s] = (states[s] ?? 0) + 1;
  return {
    sec, frames: rec.frames.length, faceRatio: rec.frames.length ? face.length / rec.frames.length : 0,
    delta: Object.fromEntries(keys.map((k) => [k, mean(clean.map((f) => f.d[k]))])),
    hand: `입 근처 ${p(share((f) => f.zone === 'mouth'))} · 턱 괴기 ${p(share((f) => f.zone === 'chin'))} · 가려짐 ${p(share((f) => f.occluded))}`
      + ` · 입 근처 최장 연속 ${Math.max(0, ...face.filter((f) => f.zone === 'mouth').map((f) => f.touchSec ?? 0)).toFixed(1)}초`
      + (dm.length ? ` · 손↔입 거리 최소 ${Math.min(...dm).toFixed(2)} 평균 ${mean(dm).toFixed(2)}` : ' · 손 안 보임')
      + (dc.length ? ` · 손↔턱 거리 최소 ${Math.min(...dc).toFixed(2)}` : ''),
    valence: avg((f) => f.valence), arousal: avg((f) => f.arousal),
    stress: avg((f) => f.stress), confusion: avg((f) => f.confusion), attention: avg((f) => f.attention),
    closedRatio: avg((f) => (f.closed ? 1 : 0)), squintRatio: avg((f) => (f.squinting ? 1 : 0)),
    states: Object.fromEntries(Object.entries(states).map(([k, n]) => [k, n / rec.states.length])),
  };
}

export class EmotionEngine extends EventTarget {
  constructor(video) {
    super();
    this.video = video;
    this.landmarker = null;
    this.mp = null;                 // MediaPipe 모듈 (오버레이에서 DrawingUtils 사용)
    this.stream = null;
    this.running = false;
    this.lastVideoTime = -1;

    this.baseline = null;           // 개인 기준선 (보정 결과)
    this.calibrating = null;        // 보정 중일 때 수집 버퍼

    this.frames = [];               // 최근 프레임별 순간값 {t, face, ...}
    this.yawnTimes = [];
    this.closedSince = null;
    this.yawnSince = null;
    this.yawnCounted = false;
    this.noFaceSince = null;
    this.prevNose = null;
    this.lastRaw = null;            // 디버그 표시용 원본 blendshape

    this.history = [];              // 샘플 기록 (궤적·세션 리포트용)
    this.state = 'neutral';
    this.pending = { state: null, since: 0 };
    this.override = null;           // 디버그 강제값
    this.recording = null;          // 디버그 "표정 기록" 수집 버퍼
    this.personal = null;           // 개인 맞춤 게인 {confusion, stress, valence, info} (D6-2, 메모리에만)
    this.neutralStats = null;       // 무표정 보정 중 가중합의 상위 5% (게인 상한 계산용)

    // 손 인식 (D5-3)
    this.handLandmarker = null;
    this.hands = { landmarks: [], t: -Infinity };   // 마지막 손 인식 결과 (정규화 좌표)
    this.lastHandRun = -Infinity;
    this.touch = { zone: null, since: null, last: null };   // 지금 손이 닿아 있는 영역, 시작 시각, 마지막으로 잡힌 시각
    this.lastFace = null;                           // 마지막으로 본 얼굴 랜드마크 {lm, t}
    this.lastClean = null;                          // 입이 가려지기 직전의 표정 지표
    this.fps = 0;
    this._fpsCount = 0; this._fpsT = performance.now();
    this._sampler = null;

    // 다른 탭을 보는 동안 브라우저가 프레임 처리를 멈춘다(requestAnimationFrame 정지).
    // 이 시간을 "자리 비움"으로 잘못 세지 않도록, 분석 일시정지로 기록하고 돌아오면 새로 시작한다.
    document.addEventListener('visibilitychange', () => {
      const hidden = document.hidden;
      if (!hidden) {
        this.frames = [];
        this.noFaceSince = null;
        this.closedSince = this.yawnSince = null;
        this.prevNose = null;
        // 멈춰 있던 requestAnimationFrame은 브라우저가 알아서 다시 실행한다 (루프를 새로 만들면 2개가 돎)
      }
      this.dispatchEvent(new CustomEvent('event', { detail: { type: 'tab', hidden } }));
    });
  }

  status(message, level = 'info') {
    this.dispatchEvent(new CustomEvent('status', { detail: { message, level } }));
  }

  /** MediaPipe 모델 로드 (처음 한 번) */
  async init() {
    if (this.landmarker) return;
    this.status('얼굴 인식 모델을 불러오는 중… (처음 한 번, 몇 초 걸려요)');
    this.mp = await import(MEDIAPIPE_BUNDLE);
    const { FaceLandmarker, FilesetResolver } = this.mp;
    const fileset = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM);
    const options = (delegate) => ({
      baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate },
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
    });
    try {
      this.landmarker = await FaceLandmarker.createFromOptions(fileset, options('GPU'));
    } catch (e) {
      console.warn('GPU 초기화 실패, CPU로 전환', e);
      this.landmarker = await FaceLandmarker.createFromOptions(fileset, options('CPU'));
    }
    if (HANDS.ENABLED) {
      // 손 인식 모델 (실패해도 얼굴 분석은 계속한다)
      const { HandLandmarker } = this.mp;
      const handOpts = (delegate) => ({
        baseOptions: { modelAssetPath: HAND_MODEL_URL, delegate },
        runningMode: 'VIDEO',
        numHands: HANDS.NUM_HANDS,
      });
      try {
        this.status('손 인식 모델을 불러오는 중…');
        try { this.handLandmarker = await HandLandmarker.createFromOptions(fileset, handOpts('GPU')); }
        catch { this.handLandmarker = await HandLandmarker.createFromOptions(fileset, handOpts('CPU')); }
      } catch (e) {
        console.warn('손 인식 모델을 불러오지 못했어요 — 얼굴 분석만 합니다.', e);
      }
    }
    this.startSampler();
    this.status('모델 준비 완료');
  }

  get cameraOn() { return !!this.stream; }

  async startCamera() {
    if (this.stream) return;
    if (!window.isSecureContext) {
      throw new Error('웹캠은 https 또는 localhost(Go Live)에서만 쓸 수 있어요.');
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: false,
      });
    } catch (e) {
      const msg = {
        NotAllowedError: '카메라 권한이 거부되었어요. 주소창 왼쪽 자물쇠 아이콘에서 카메라를 허용해 주세요.',
        NotFoundError: '연결된 카메라를 찾지 못했어요.',
        NotReadableError: '다른 프로그램(줌, 팀즈 등)이 카메라를 쓰고 있는 것 같아요.',
      }[e.name] ?? `카메라를 켜지 못했어요 (${e.name})`;
      throw new Error(msg);
    }
    this.video.srcObject = this.stream;
    await this.video.play();
    this.running = true;
    this.noFaceSince = null;
    this.dispatchEvent(new CustomEvent('event', { detail: { type: 'camera', on: true } }));
    requestAnimationFrame(() => this.loop());
  }

  stopCamera() {
    this.running = false;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    this.frames = [];
    this.closedSince = this.yawnSince = null;
    this.dispatchEvent(new CustomEvent('event', { detail: { type: 'camera', on: false } }));
  }

  /** 5초 무표정 측정 → 개인 기준선 */
  calibrate(onProgress) {
    return new Promise((resolve) => {
      const start = performance.now();
      this.calibrating = { samples: [], total: 0, resolve, onProgress, start };
    });
  }

  finishCalibration() {
    const c = this.calibrating;
    this.calibrating = null;
    const ratio = c.total ? c.samples.length / c.total : 0;
    if (ratio < CALIBRATION.MIN_FACE_RATIO || c.samples.length < 10) {
      c.resolve({ ok: false, reason: '얼굴이 충분히 잡히지 않았어요. 화면 정면을 보고 다시 시도해 주세요.' });
      return;
    }
    const base = {};
    for (const k of FEATURE_NAMES) base[k] = mean(c.samples.map((s) => s.f[k] ?? 0));
    for (const k of ['yaw', 'pitch', 'roll']) base[k] = mean(c.samples.map((s) => s.pose?.[k] ?? 0));
    this.baseline = base;
    this.frames = [];
    // 무표정 5초 동안의 흔들림 크기 (개인 맞춤 게인의 상한에 쓴다, D6-2)
    const sums = c.samples.map((s) => {
      const d = {};
      for (const k of FEATURE_NAMES) d[k] = (s.f[k] ?? 0) - base[k];
      d.motion = 0;
      d.headTilt = clamp(Math.abs((s.pose?.roll ?? base.roll) - base.roll) / 20);
      d.frownSquint = Math.min(d.eyeSquint, d.browDown);
      return scoreSums(d);
    });
    this.neutralStats = {
      confusion: p95(sums.map((x) => x.confusion)),
      stress: p95(sums.map((x) => x.stress)),
      valence: p95(sums.map((x) => Math.abs(x.valence))),
    };
    this.personal = null;            // 다시 보정하면 개인 게인도 새로 잰다
    c.resolve({ ok: true, baseline: base });
  }

  /** 지금 쓰는 게인: 개인 맞춤이 있으면 그것, 없으면 config 기본값 */
  gain(kind) {
    return this.personal?.[kind] ?? WEIGHTS[kind].gain;
  }

  /**
   * 표정 하나를 sec초 동안 모은다 (개인 맞춤 보정 ②·③). signal로 중간에 건너뛸 수 있다.
   * @returns {Promise<object[]|null>} 가려지지 않은 프레임의 Δ 목록 (건너뛰면 null)
   */
  captureExpression(sec, signal) {
    if (!this.baseline) return Promise.reject(new Error('먼저 무표정 보정을 해 주세요.'));
    return new Promise((resolve) => {
      const rec = { frames: [], states: [], start: performance.now() / 1000 };
      this.recording = rec;
      const done = (val) => { clearTimeout(timer); if (this.recording === rec) this.recording = null; resolve(val); };
      const timer = setTimeout(() => done(rec.frames.filter((f) => f.d && f.t - rec.start >= PERSONAL.SKIP_HEAD_SEC).map((f) => f.d)), sec * 1000);
      signal?.addEventListener('abort', () => done(null));
    });
  }

  /**
   * 등록한 찡그림·웃음으로 개인 게인을 정한다 (D6-2)
   * @param {{frown?: object[]|null, smile?: object[]|null}} reg
   * @returns {{used: string[], notes: string[]}}
   */
  fitPersonal({ frown, smile }) {
    const P = PERSONAL;
    const n = this.neutralStats ?? { confusion: 0, stress: 0, valence: 0 };
    const out = { ...(this.personal ?? {}), info: {} };
    const used = [], notes = [];
    if (frown && !frown.length) notes.push('찡그림을 재는 동안 얼굴이 잡히지 않아 기본값을 써요.');
    if (smile && !smile.length) notes.push('웃음을 재는 동안 얼굴이 잡히지 않아 기본값을 써요.');
    const fit = (kind, sums, target, neutralMax) => {
      const base = WEIGHTS[kind].gain;
      let hi = base * P.GAIN_RANGE[1];
      const lo = base * P.GAIN_RANGE[0];
      // 무표정 흔들림(상위 5%)이 neutralMax를 넘지 않는 게인까지만 올린다 (기본값보다 낮추지는 않음)
      if (n[kind] > 1e-4) hi = Math.max(base, Math.min(hi, Math.atanh(neutralMax) / n[kind]));
      const g = fitGain(sums, target, lo, hi);
      const reached = mean(sums.map((s) => Math.tanh(g * s)));
      out[kind] = g;
      out.info[kind] = { base, gain: g, sum: mean(sums), reached, capped: g >= hi - 1e-6 && reached < target - 0.02 };
      return out.info[kind];
    };
    if (frown?.length) {
      const sums = frown.map(scoreSums);
      const sc = mean(sums.map((s) => s.confusion));
      if (sc < P.MIN_SUM.frown) notes.push('찡그림 변화가 너무 작아 혼란·스트레스는 기본값을 써요.');
      else {
        const c = fit('confusion', sums.map((s) => Math.max(0, s.confusion)), P.CONFUSION_TARGET / 100, P.NEUTRAL_MAX.confusion / 100);
        fit('stress', sums.map((s) => Math.max(0, s.stress)), P.STRESS_TARGET / 100, P.NEUTRAL_MAX.stress / 100);
        used.push('frown');
        if (c.capped) notes.push(`찡그림이 약해서 혼란이 ${Math.round(c.reached * 100)}까지만 올라가요(무표정 흔들림을 오인하지 않게 상한을 뒀어요).`);
      }
    }
    if (smile?.length) {
      const sums = smile.map(scoreSums);
      const sv = mean(sums.map((s) => s.valence));
      if (sv < P.MIN_SUM.smile) notes.push('웃음 변화가 너무 작아 정서가는 기본값을 써요.');
      else { fit('valence', sums.map((s) => Math.max(0, s.valence)), P.VALENCE_TARGET, P.NEUTRAL_MAX.valence); used.push('smile'); }
    }
    this.personal = used.length ? out : (this.personal ?? null);
    return { used, notes, info: out.info };
  }

  /** 디버그 패널 등에서 보정을 건너뛸 때 (기준선 0) */
  useDefaultBaseline() {
    this.baseline = Object.fromEntries([...FEATURE_NAMES, 'yaw', 'pitch', 'roll'].map((k) => [k, 0]));
  }

  loop() {
    if (!this.running) return;
    const v = this.video;
    if (v.readyState >= 2 && v.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = v.currentTime;
      const now = performance.now();
      const res = this.landmarker.detectForVideo(v, now);
      if (this.handLandmarker && now - this.lastHandRun >= 1000 / HANDS.HZ) {
        this.lastHandRun = now;
        const hr = this.handLandmarker.detectForVideo(v, now);
        this.hands = { landmarks: hr.landmarks ?? [], t: now };
      }
      this.processResult(res, now);
      this._fpsCount++;
      if (now - this._fpsT >= 1000) {
        this.fps = Math.round((this._fpsCount * 1000) / (now - this._fpsT));
        this._fpsCount = 0; this._fpsT = now;
      }
    }
    requestAnimationFrame(() => this.loop());
  }

  processResult(res, now) {
    const t = now / 1000;
    const landmarks = res.faceLandmarks?.[0] ?? null;
    const hands = now - this.hands.t <= HANDS.STALE_MS ? this.hands.landmarks : [];
    this.dispatchEvent(new CustomEvent('frame', { detail: { landmarks, hands } }));

    // 보정 진행
    if (this.calibrating) {
      const c = this.calibrating;
      c.total++;
      if (landmarks && res.faceBlendshapes?.[0]) {
        const { features } = extractFeatures(res.faceBlendshapes[0].categories);
        features.motion = 0;
        c.samples.push({ f: features, pose: headPose(res.facialTransformationMatrixes?.[0]) });
      }
      const elapsed = (now - c.start) / 1000;
      c.onProgress?.(Math.min(1, elapsed / CALIBRATION.DURATION_SEC), !!landmarks);
      if (elapsed >= CALIBRATION.DURATION_SEC) this.finishCalibration();
      return;
    }
    if (!this.baseline) return;

    const aspect = (this.video.videoWidth / this.video.videoHeight) || 4 / 3;
    if (!landmarks || !res.faceBlendshapes?.[0]) {
      // 손이 얼굴을 덮어 얼굴 인식이 끊긴 경우: 자리 비움이 아니라 "가려짐" (직전 값 유지)
      const recent = this.lastFace && t - this.lastFace.t < 2 ? this.lastFace.lm : null;
      const hz = handZone(recent, hands, aspect);
      if (hz.zone && this.lastClean) {
        const touch = this.updateTouch(hz.zone, t);
        this.pushHeld(t, touch, hz);
        return;
      }
      this.updateTouch(null, t);
      this.recording?.frames.push({ face: false });
      this.noFaceSince ??= t;
      this.closedSince = this.yawnSince = null;
      this.prevNose = null;
      this.pushFrame({ t, face: false, attention: 0 });
      return;
    }
    this.noFaceSince = null;
    this.lastFace = { lm: landmarks, t };

    // 손이 입·턱 근처인지 (D5-3)
    const hz = handZone(landmarks, hands, aspect);
    const touch = this.updateTouch(hz.zone, t);
    if (hz.zone === 'mouth' && this.lastClean) {           // 실제로 지금 입을 가린 프레임만 값 유지
      // 입이 손에 가려지면 입 주변 blendshape가 0 근처로 떨어져 "평온"처럼 보인다 → 직전 값을 유지
      this.pushHeld(t, touch, hz);
      return;
    }

    const { features: f, raw } = extractFeatures(res.faceBlendshapes[0].categories);
    this.lastRaw = raw;
    const pose = headPose(res.facialTransformationMatrixes?.[0]) ?? { yaw: 0, pitch: 0, roll: 0 };

    // 머리 움직임 에너지 (코끝 landmark 1번의 이동 속도)
    const nose = landmarks[1];
    let speed = 0;
    if (this.prevNose) {
      const dt = Math.max(1e-3, t - this.prevNose.t);
      speed = Math.hypot(nose.x - this.prevNose.x, nose.y - this.prevNose.y) / dt;
    }
    this.prevNose = { x: nose.x, y: nose.y, t };
    f.motion = clamp(speed / MOTION_NORM);

    // 기준선 대비 Δ
    const B = this.baseline;
    const d = {};
    for (const k of FEATURE_NAMES) d[k] = (f[k] ?? 0) - (B[k] ?? 0);
    d.headTilt = clamp(Math.abs(pose.roll - B.roll) / 20);
    d.frownSquint = Math.min(d.eyeSquint, d.browDown);   // 미간과 눈을 같이 찡그림 (D5-5)

    // 찡그려서 눈이 가늘어진 것인지 (D5-1, D5-5): 이때 오른 eyeBlink는 눈 감김이 아니다
    // 단, 눈꺼풀이 많이 내려왔으면(졸림) 아래 눈꺼풀도 같이 올라가 eyeSquint가 오르므로 미간 없이 eyeSquint만으로는 판단하지 않는다
    const squinting = d.browDown >= SQUINT.BROW_DOWN_MIN ||
      (d.eyeSquint >= SQUINT.EYE_SQUINT_MIN && d.eyeBlink < SQUINT.BLINK_MAX);

    // 눈 감김 (기준선이 원래 가는 눈인 사람도 고려)
    const closedLevel = Math.max(FOCUS.EYES_CLOSED_LEVEL, B.eyeBlink + 0.3);
    const closed = !squinting && f.eyeBlink >= closedLevel;
    if (closed) this.closedSince ??= t; else this.closedSince = null;
    const closedSec = closed ? t - this.closedSince : 0;

    // 하품 (입을 크게 벌린 상태가 지속)
    const yawning = f.jawOpen >= FOCUS.YAWN_LEVEL;
    if (yawning) {
      this.yawnSince ??= t;
      if (!this.yawnCounted && t - this.yawnSince >= FOCUS.YAWN_SEC) {
        this.yawnCounted = true;
        this.yawnTimes.push(t);
        this.dispatchEvent(new CustomEvent('event', { detail: { type: 'yawn' } }));
      }
    } else {
      this.yawnSince = null;
      this.yawnCounted = false;
    }
    const yawnSec = yawning ? t - this.yawnSince : 0;

    // 순간 지표 (하품 중에는 입 벌림을 각성으로 세지 않는다)
    // 찡그린 눈일 때는 eyeBlink를 각성 계산에서 뺀다 (가는 눈 ≠ 처진 눈꺼풀)
    const dA = { ...d };
    if (yawning) { dA.jawOpen = 0; dA.mouthStretch = 0; }
    if (squinting) dA.eyeBlink = 0;
    const valence = Math.tanh(this.gain('valence') * weighted(WEIGHTS.valence.terms, d, false, WEIGHTS.valence.positiveOnly));
    const arousal = Math.tanh(WEIGHTS.arousal.gain * weighted(WEIGHTS.arousal.terms, dA, false, WEIGHTS.arousal.positiveOnly));
    const faceStress = 100 * Math.tanh(this.gain('stress') * weighted(WEIGHTS.stress.terms, dA, true));
    const stress = Math.min(100, faceStress + this.touchStress(touch));   // 턱 괴기는 약하게 더한다
    const dC = d.mouthSmile >= WEIGHTS.confusion.smileGate ? { ...d, headTilt: 0 } : d;   // 웃으며 기운 고개는 갸웃이 아니다
    const confusion = 100 * Math.tanh(this.gain('confusion') * weighted(WEIGHTS.confusion.terms, dC, true));

    // 순간 주의도 a(t)
    const gazeDev = Math.max(d.gazeSide, d.gazeUp, d.gazeDown * FOCUS.GAZE_DOWN_WEIGHT);
    const gazePen = ramp(gazeDev, FOCUS.GAZE_START, FOCUS.GAZE_FULL);
    const headPen = Math.max(
      ramp(Math.abs(pose.yaw - B.yaw), FOCUS.YAW_START_DEG, FOCUS.YAW_FULL_DEG),
      ramp(Math.abs(pose.pitch - B.pitch), FOCUS.PITCH_START_DEG, FOCUS.PITCH_FULL_DEG),
    );
    const closedPen = closedSec >= FOCUS.EYES_CLOSED_SEC ? 1 : 0;
    const yawnPen = yawnSec >= FOCUS.YAWN_SEC ? 1 : 0;
    const attention = 1 - Math.max(gazePen, headPen, closedPen, yawnPen);

    // [D8-1] 6종 감정·검증 패널용 blendshape Δ (기준선 대비, 음수는 0)
    const bs = {};
    for (const k of BS_KEYS) bs[k] = Math.max(0, d[k] ?? 0);
    this.lastClean = { valence, arousal, stress: faceStress, confusion, attention, bs };
    const va = this.touchVA(valence, arousal, touch);   // [D7-3] 깨끗한 값은 lastClean에, 화면·기록에는 반영한 값
    this.pushFrame({
      t, face: true, valence: va.valence, arousal: va.arousal, stress, confusion, attention, closed,
      closedSec, smileD: d.mouthSmile, frownD: d.mouthFrown, eyeAreaD: (d.eyeSquint + d.cheekSquint) / 2, pose,
      touchZone: touch.zone, touchSec: touch.sec, occluded: false, bs,
    });
    this.recording?.frames.push({ face: true, t, d, valence, arousal, stress, confusion, closed, squinting, attention,
      zone: touch.zone, touchSec: touch.sec, occluded: false, dMouth: hz.dMouth, dChin: hz.dChin });
  }

  /** 손이 닿은 영역이 얼마나 이어졌는지 */
  updateTouch(zone, t) {
    // 손 인식이 잠깐 끊기거나(가려짐) 입↔턱 경계에서 흔들려도 GRACE_SEC 안이면 이어진 것으로 본다 (D5-5)
    let T = this.touch;
    const alive = T.zone && t - T.last <= HANDS.GRACE_SEC;
    if (zone && zone === T.zone) T.last = t;
    else if (zone && !(alive && T.zone === 'mouth' && zone === 'chin')) T = this.touch = { zone, since: t, last: t };
    else if (!zone && !alive) T = this.touch = { zone: null, since: null, last: null };
    return { zone: T.zone, sec: T.zone ? t - T.since : 0 };
  }

  /** [D7-3] 얼굴 만지기 → V–A를 '긴장·불안' 쪽으로 끌어당긴다 */
  touchVA(valence, arousal, touch) {
    if (!touch.zone) return { valence, arousal };
    const P = touch.zone === 'mouth' ? HANDS.VA_PULL_MOUTH : HANDS.VA_PULL_CHIN;
    const w = ramp(touch.sec, HANDS.SUSTAIN_SEC, HANDS.SUSTAIN_SEC + HANDS.RAMP_SEC) * (P?.weight ?? 0);
    if (!w) return { valence, arousal };
    return { valence: valence * (1 - w) + P.valence * w, arousal: arousal * (1 - w) + P.arousal * w };
  }

  /** 얼굴 만지기 → 스트레스 가산점 (지속 시간에 따라 0 → 최대) */
  touchStress(touch) {
    if (!touch.zone) return 0;
    const k = ramp(touch.sec, HANDS.SUSTAIN_SEC, HANDS.SUSTAIN_SEC + HANDS.RAMP_SEC);
    return (touch.zone === 'mouth' ? HANDS.STRESS_ADD_MOUTH : HANDS.STRESS_ADD_CHIN) * k;
  }

  /** 입이 가려진 프레임: 표정 값은 가려지기 직전 값을 유지하고, 얼굴 만지기 가산점만 더한다 */
  pushHeld(t, touch, hz) {
    this.noFaceSince = null;                     // 가려진 것이지 자리를 비운 게 아니다
    const c = this.lastClean;
    const stress = Math.min(100, c.stress + this.touchStress(touch));
    const va = this.touchVA(c.valence, c.arousal, touch);   // [D7-3]
    this.pushFrame({
      t, face: true, valence: va.valence, arousal: va.arousal, stress, confusion: c.confusion,
      attention: c.attention, closed: false, closedSec: 0, smileD: 0, frownD: 0, eyeAreaD: 0, pose: null, bs: c.bs ?? {},
      touchZone: touch.zone, touchSec: touch.sec, occluded: true,
    });
    this.recording?.frames.push({ face: true, d: null, valence: c.valence, arousal: c.arousal, stress, confusion: c.confusion,
      closed: false, squinting: false, attention: c.attention, zone: touch.zone, touchSec: touch.sec, occluded: true, dMouth: hz.dMouth, dChin: hz.dChin });
  }

  // ── 표정 기록 (디버그: 가중치를 내 얼굴에 맞추기 위한 측정, D5-2) ──
  /**
   * sec초 동안 프레임별 Δ(기준선 대비)와 순간 지표를 모아 평균을 돌려준다.
   * 숫자만 모으며 메모리에만 있다 (영상·이미지는 저장하지 않음).
   */
  record(sec = 5) {
    if (!this.baseline) return Promise.reject(new Error('먼저 보정(기준선 측정)을 해 주세요.'));
    if (this.recording) return Promise.reject(new Error('이미 기록 중이에요.'));
    return new Promise((resolve) => {
      const rec = { frames: [], states: [], start: Date.now() };
      const onSample = (e) => rec.states.push(e.detail.snapshot.state);
      this.addEventListener('sample', onSample);
      this.recording = rec;
      setTimeout(() => {
        this.recording = null;
        this.removeEventListener('sample', onSample);
        resolve({ ...summarizeRecording(rec, sec), gains: { confusion: this.gain('confusion'), stress: this.gain('stress'), valence: this.gain('valence'), personal: !!this.personal } });
      }, sec * 1000);
    });
  }

  pushFrame(fr) {
    this.frames.push(fr);
    const keep = Math.max(SMOOTHING.WINDOW_SEC, FOCUS.WINDOW_SEC, DROWSY.PERCLOS_WINDOW_SEC) + 1;
    while (this.frames.length && fr.t - this.frames[0].t > keep) this.frames.shift();
  }

  /** 최근 프레임으로 평활화한 현재 지표 */
  computeSnapshot() {
    const t = performance.now() / 1000;
    const within = (sec) => this.frames.filter((f) => t - f.t <= sec);
    const faceWin = within(SMOOTHING.WINDOW_SEC).filter((f) => f.face);
    const last = this.frames[this.frames.length - 1];
    const faceVisible = !!last?.face && t - last.t < 1;

    const avg = (k) => mean(faceWin.map((f) => f[k]));
    const perclosWin = within(DROWSY.PERCLOS_WINDOW_SEC).filter((f) => f.face);
    this.yawnTimes = this.yawnTimes.filter((y) => t - y <= DROWSY.YAWN_WINDOW_SEC);

    const smileD = avg('smileD');
    const eyeAreaD = avg('eyeAreaD');
    const snap = {
      t: Date.now(),
      cameraOn: this.cameraOn,
      faceVisible,
      noFaceSec: this.noFaceSince != null ? t - this.noFaceSince : 0,
      valence: faceWin.length ? avg('valence') : (this.history.at(-1)?.valence ?? 0),
      arousal: faceWin.length ? avg('arousal') : (this.history.at(-1)?.arousal ?? 0),
      stress: faceWin.length ? avg('stress') : 0,
      confusion: faceWin.length ? avg('confusion') : 0,
      focus: 100 * mean(within(FOCUS.WINDOW_SEC).map((f) => f.attention)),
      perclos: perclosWin.length ? perclosWin.filter((f) => f.closed).length / perclosWin.length : 0,
      eyesClosedSec: last?.closedSec ?? 0,
      yawnsRecent: this.yawnTimes.length,
      duchenne: smileD >= DUCHENNE.SMILE_MIN ? eyeAreaD >= DUCHENNE.EYE_MIN : null,
      smileD: faceWin.length ? smileD : 0,
      frownD: faceWin.length ? avg('frownD') : 0,   // [D7-8] 입꼬리 내려감 Δ (슬픔)
      bs: Object.fromEntries(BS_KEYS.map((k) => [k, faceWin.length ? mean(faceWin.map((f) => f.bs?.[k] ?? 0)) : 0])),   // [D8-1]
      selfTouch: last?.face ? last.touchZone ?? null : null,   // 'mouth' | 'chin' | null
      selfTouchSec: last?.face ? last.touchSec ?? 0 : 0,
      occluded: !!last?.occluded,                               // 입이 손에 가려져 표정 값을 유지 중
    };
    if (!this.frames.length) snap.focus = 0;
    return snap;
  }

  /** 디버그 강제값 적용 */
  applyOverride(snap) {
    const o = this.override;
    if (!o) return snap;
    const s = { ...snap, debug: true };
    let forced = false;
    for (const k of ['valence', 'arousal', 'focus', 'stress', 'confusion']) {
      if (o[k] != null) { s[k] = o[k]; forced = true; }
    }
    if (o.bs) { s.bs = { ...Object.fromEntries(BS_KEYS.map((k) => [k, 0])), ...o.bs }; forced = true; }   // [D8-1] 감정 프리셋
    // 값을 강제했으면 얼굴이 보이는 것으로 간주 (카메라 없이도 상태 분류를 시험할 수 있게)
    if (forced) { s.faceVisible = true; s.noFaceSec = 0; s.perclos = 0; s.eyesClosedSec = 0; s.yawnsRecent = 0; }
    if (o.noFace) { s.faceVisible = false; s.noFaceSec = STATE_RULES.AWAY_SEC + 1; }
    return s;
  }

  updateState(snap) {
    if (this.override?.state) {
      snap.state = this.override.state;
    } else {
      snap.state = classifyState({ ...snap, prevState: this.state });
    }
    const now = performance.now() / 1000;
    if (snap.state === this.state) {
      this.pending.state = null;
    } else if (this.override?.state) {
      this.setState(snap.state);
    } else if (this.pending.state == null) {
      this.pending = { state: snap.state, since: now };
    } else {
      // [D7-5] 후보가 바뀌어도 대기 시작 시각은 유지하고, 가장 최근 후보로 바꾼다
      this.pending.state = snap.state;
      if (now - this.pending.since >= SMOOTHING.STATE_HOLD_SEC) this.setState(snap.state);
    }
    snap.state = this.state;           // 표시·기록에는 확정된 상태를 쓴다
    return snap;
  }

  setState(next) {
    const prev = this.state;
    this.state = next;
    this.pending.state = null;
    this.dispatchEvent(new CustomEvent('state', { detail: { state: next, prev } }));
  }

  startSampler() {
    if (this._sampler) return;
    this._sampler = setInterval(() => {
      if (this.calibrating || !this.baseline) return;
      if (!this.cameraOn && !this.override) return;   // 카메라 꺼짐: 기록하지 않음
      if (document.hidden) return;                    // 다른 탭 보는 중: 분석 일시정지
      let snap = this.applyOverride(this.computeSnapshot());
      snap = this.updateState(snap);
      // [D11-2] 6종 감정도 엔진에서 계산해 표본에 넣는다 → 화면·퀴즈 휴식 판단·알림이 모두 같은 감정을 본다
      this.emoTracker ??= new EmotionTracker();
      if (snap.faceVisible || snap.debug) {
        snap.emo6r = this.emoTracker.next(snap);      // [D12-1] 평활 확률 (카드·막대·퀴즈·알림 공통)
        snap.emo6 = snap.emo6r.top;
      } else {
        this.emoTracker.reset();
        snap.emo6r = null;
        snap.emo6 = null;
      }
      this.history.push(snap);
      const maxLen = 60 * 60 * 3 * SMOOTHING.SAMPLE_HZ;       // 최대 3시간
      if (this.history.length > maxLen) this.history.shift();
      this.dispatchEvent(new CustomEvent('sample', { detail: { snapshot: snap } }));
    }, 1000 / SMOOTHING.SAMPLE_HZ);
  }

  /** 최근 sec초 평균 (챗봇 불일치 판단 등에 사용) */
  getAverage(sec = 3) {
    const since = Date.now() - sec * 1000;
    const recent = this.history.filter((h) => h.t >= since && (h.faceVisible || h.debug));   // 디버그 강제값도 포함 (카메라 없이 시연)
    if (!recent.length) return null;
    const keys = ['valence', 'arousal', 'focus', 'stress', 'confusion', 'perclos'];
    return Object.fromEntries(keys.map((k) => [k, mean(recent.map((h) => h[k]))]));
  }

  /** 최근 sec초 궤적 */
  getTrail(sec = SMOOTHING.TRAIL_SEC) {
    const since = Date.now() - sec * 1000;
    return this.history.filter((h) => h.t >= since && (h.faceVisible || h.debug));
  }

  clearHistory() { this.history = []; }
}
