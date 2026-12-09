/**
 * config.js — 앱 전체의 설정 상수
 * 감정 엔진의 가중치·임계값과 피드백 타이밍 기준값을 전부 여기에 모았다.
 * 보고서에 수식과 표로 그대로 옮길 수 있게 이름을 붙여 두었다.
 */

// ── 앱 기본 정보 ─────────────────────────────────────────
export const APP_NAME = '표정 코치 (StudyMood)';
export const APP_TAGLINE = '표정으로 공부 상태를 읽고 난이도·격려·휴식을 조절해 주는 1인 학습 코치';
// 이 파일을 어떤 빌드 번호로 불러왔는지 (index.html의 import map이 ?v=빌드번호를 붙인다, D7-4)
// main.js가 index.html의 빌드 번호와 비교해 예전 JS가 캐시에서 섞였는지 알려 준다.
export const BUILD = new URL(import.meta.url).searchParams.get('v') ?? '';

// 수업 자료 추출 텍스트(data/lecture/)를 배포판에 포함하는지 여부.
// false: 저작권 때문에 공개하지 않음 → 배포판은 "수업 자료 PDF를 직접 첨부" 안내 (설계 결정 D0-1)
// 교수님 허락을 받으면 true로 바꾸고 .gitignore에서 data/lecture/ 줄을 지운다.
export const LECTURE_DATA_PUBLIC = false;

// ── 외부 라이브러리 (CDN) ────────────────────────────────
export const MEDIAPIPE_VERSION = '1.2.3';
export const MEDIAPIPE_BUNDLE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/vision_bundle.mjs`;
export const MEDIAPIPE_WASM = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm`;
export const FACE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
export const HAND_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
// Chart.js는 index.html에서 <script>로 불러온다 (4.6.2)
// 첨부 파일 텍스트 추출 (필요할 때만 불러온다)
export const PDFJS_VERSION = '6.4.299';
export const PDFJS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`;
export const PDFJS_WORKER_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;
export const PDFLIB_URL = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.esm.min.js';
export const MAMMOTH_URL = 'https://cdn.jsdelivr.net/npm/mammoth@1.13.0/mammoth.browser.min.js';

// ── Gemini API (설계 결정 D2-2, D2-3) ───────────────────
export const GEMINI = {
  API_BASE: 'https://generativelanguage.googleapis.com/v1beta',
  API_KEY_URL: 'https://aistudio.google.com/apikey',
  // gemini-2.5-flash는 2026-12-01에 종료됨 → 3.x 안정 모델 사용
  DEFAULT_MODELS: {
    main: 'gemini-3.6-flash',        // 퀴즈 생성·튜터·PDF 읽기·회고
    light: 'gemini-3.5-flash-lite',  // 사용자 글 V/A 추정 같은 짧고 잦은 작업, 429 때 대체 모델
  },
  // 작업별 모델 등급과 생각(thinking) 수준. MINIMAL이 가장 빠르다.
  TASKS: {
    quiz:       { tier: 'main',  thinking: 'LOW' },
    chat:       { tier: 'main',  thinking: 'LOW' },
    pdf:        { tier: 'main',  thinking: 'MINIMAL' },
    retro:      { tier: 'main',  thinking: 'LOW' },
    tool:       { tier: 'main',  thinking: 'MINIMAL' },   // [D8-3] 정서 전환 도구 (플레이리스트·시·일기 등)
    quizFeedback: { tier: 'light', thinking: 'MINIMAL' },   // [D5-4] 답할 때마다 부르므로 가벼운 모델
    textAffect: { tier: 'light', thinking: 'MINIMAL' },
    test:       { tier: 'main',  thinking: 'MINIMAL' },
  },
  RETRY_WAIT_MS: 5000,     // 429면 이만큼 기다렸다가 딱 한 번 재시도 (서버가 알려 준 대기 시간이 있으면 그걸 우선)
  SERVER_RETRY_MS: 2000,   // [D6-1] 5xx(혼잡·내부 오류)면 2초 뒤 같은 모델로 1번 → 그래도 실패하면 가벼운 모델로 1번
  RETRY_WAIT_MAX_MS: 20000,
  TIMEOUT_MS: 90000,       // 요청 하나 최대 대기 시간
  KEY_STORAGE: 'studymood.apiKey',
  MODEL_STORAGE: 'studymood.models',
};

// ── 학습 자료 검색 (설계 결정 D0-6) ──────────────────────
export const RETRIEVAL = {
  CHUNK_MAX_CHARS: 1200,   // 긴 페이지는 이 길이로 나눈다
  CHUNK_MIN_CHARS: 60,     // 이보다 짧은 조각(표지·목차 한 줄 등)은 퀴즈 근거에서 뺀다
  TOP_K: 6,                // 프롬프트에 넣을 청크 수
  CONTEXT_MAX_CHARS: 7000, // 프롬프트에 넣을 자료 총 길이 (이중 OCR 보조 판독 포함)
  BM25_K1: 1.2,
  BM25_B: 0.75,
};

// ── 첨부 파일 ───────────────────────────────────────────
export const ATTACH = {
  ACCEPT: '.pdf,.txt,.md,.docx',
  MAX_FILE_MB: 50,          // Gemini 공식 문서의 PDF 한도(50MB)와 맞춤
  // 브라우저에서도 Phase 0과 같은 규칙으로 글자 깨짐/이미지 PDF를 감지 (D2-1)
  GARBLED_CHAR_RATIO: 0.15,
  BAD_PAGE_RATIO: 0.3,
  MIN_AVG_CHARS_PER_PAGE: 30,
  AI_PAGES_PER_REQUEST: 8,  // AI로 읽을 때 한 번에 보낼 쪽 수 (pdf-lib으로 잘라서 보냄)
};

// ── 적응형 퀴즈 ─────────────────────────────────────────
export const QUIZ = {
  SET_SIZE: 5,              // 세트 단위 = 5문제
  FIRST_FILL: 3,            // [D6-1] 시작할 때는 시작 난이도 문제만 이만큼 먼저 받는다 (나머지 난이도는 첫 문제를 푸는 동안 뒤에서)
  POOL_PER_LEVEL: 3,        // 한 번 생성할 때 난이도별 문제 수 (3단계 × 3 = 9문제를 미리 받아 기다림 없이 조절)
  REFILL_WHEN_LEFT: 1,      // 어떤 난이도의 남은 문제가 이 이하면 뒤에서 미리 더 받아 둔다
  START_LEVEL: 'normal',
  AVOID_RECENT: 20,         // 최근 문제와 겹치지 않게 프롬프트에 넣는 문제 수
  MIN_SAMPLES_FOR_EMOTION: 4, // 문제 푸는 동안 표정 표본이 이보다 적으면 '측정 안 됨'
  REST_AFTER_FRUSTRATED: 2, // [D7-2] 정답·오답과 관계없이 스트레스·불안 상태로 답한 문제가 연속 이만큼이면 휴식 권장
  // [D5-4] AI 대화형 피드백
  FEEDBACK_TIMEOUT_MS: 10000,  // 이 안에 피드백이 안 오면 규칙표 문장으로 대신한다 (퀴즈가 멈추지 않게) [D6-3] 3~6문장이 되어 8 → 10초
};
export const LEVELS = {
  easy:   { label: '쉬움', order: 0 },
  normal: { label: '보통', order: 1 },
  hard:   { label: '심화', order: 2 },
};

// ── 보정(개인 기준선) ────────────────────────────────────
export const CALIBRATION = {
  DURATION_SEC: 5,          // 무표정 측정 시간
  MIN_FACE_RATIO: 0.6,      // 이 비율 이상 프레임에서 얼굴이 잡혀야 보정 성공
};

/**
 * [D6-2] 개인 맞춤 보정 (무표정 → 찡그림 → 웃음, 3점 보정)
 * 일반 가중치는 사람마다 표정의 크기가 달라 맞지 않는다. 그래서 내가 등록한 찡그림·웃음이
 * 목표 점수가 되도록 게인(G)만 사람마다 다시 정한다. 가중치(어떤 근육을 보느냐)는 그대로 둔다.
 *   G = 프레임별 tanh(G·Σwᵢ·Δxᵢ) 평균이 목표값이 되는 값 (이분법으로 구함)
 *   상한: 무표정 5초 동안 상위 5% 프레임이 NEUTRAL_MAX를 넘지 않게 (흔들림을 표정으로 오인하지 않게)
 *   범위: 기본 게인 × GAIN_RANGE
 * 결과는 이 탭의 메모리에만 둔다 (저장·전송하지 않음). "다시 보정"하면 새로 잰다.
 */
export const PERSONAL = {
  ENABLED: false,          // [D7-1] 실제 얼굴 테스트에서 효과가 없어 끔 (코드는 남겨 둠, true로 바꾸면 다시 켜짐)
  READY_SEC: 2,             // "찡그려 주세요" 안내 뒤 표정을 만들 시간
  EXPR_SEC: 3,              // 표정 측정 시간
  SKIP_HEAD_SEC: 0.5,       // 측정 시작 직후 표정이 바뀌는 중인 프레임은 뺀다
  CONFUSION_TARGET: 70,     // 내 찡그림 → 혼란 70 (기준 50을 넉넉히 넘게)
  STRESS_TARGET: 45,        // 내 찡그림 → 스트레스 45 (기준 55 아래: 찡그림만으로는 혼란, 입 긴장 등이 더해지면 스트레스)
  VALENCE_TARGET: 0.8,      // 내 웃음 → V +0.8
  NEUTRAL_MAX: { confusion: 25, stress: 25, valence: 0.25 },
  GAIN_RANGE: [0.5, 4],
  MIN_SUM: { frown: 0.03, smile: 0.05 },   // 등록한 표정의 Σwᵢ·Δxᵢ가 이보다 작으면 "변화가 너무 작다"로 보고 기본값 유지
};

// ── 평활화(흔들림 줄이기) ────────────────────────────────
export const SMOOTHING = {
  WINDOW_SEC: 1,            // 지표 이동평균 창 (초)  [D7-5] 2 → 1: 표정이 바뀌면 바로 따라가게
  SAMPLE_HZ: 8,             // 기록·차트·상태 갱신 주기 (초당 표본 수)  [D7-5] 4 → 8
  TRAIL_SEC: 15,            // V–A 지도에 그리는 최근 궤적 길이 (초)
  STATE_HOLD_SEC: 0.4,      // 새 상태가 이 시간 이상 유지돼야 상태를 바꾼다 (깜빡임 방지)  [D7-5] 2 → 0.4
  // [D7-5] 후보 상태가 다른 후보로 잠깐 흔들려도(예: 혼란↔스트레스) 대기 시간을 처음부터 다시 재지 않는다.
  //        "현재 상태가 아닌 상태"가 HOLD 동안 이어지면 그중 가장 최근 후보로 바꾼다.
};

/**
 * 감정 지표 가중치
 * Δx = (현재 blendshape − 개인 기준선), 좌우 쌍은 평균.
 *   Valence  V = tanh( G_V · Σ wᵢ·Δxᵢ )            ∈ [−1, 1]
 *   Arousal  A = tanh( G_A · Σ wᵢ·Δxᵢ )            ∈ [−1, 1]
 *   Stress   S = 100 · tanh( G_S · Σ wᵢ·max(0,Δxᵢ) ) ∈ [0, 100]
 *   Confusion C = 100 · tanh( G_C · Σ wᵢ·max(0,Δxᵢ) ) ∈ [0, 100]
 */
export const WEIGHTS = {
  valence: {
    gain: 2.2,
    terms: {
      mouthSmile: +1.0,
      cheekSquint: +0.3,
      mouthFrown: -0.9,
      browDown: -0.6,
      noseSneer: -0.4,
      mouthPress: -0.3,
    },
    // [D5-6] 부정 단서는 "기준선보다 늘었을 때"만 센다. 2차 기록에서 보정 때 입술을 다물고 있어
    //   모든 기록의 mouthPress가 −0.22였고, 이 '음수 Δ'가 정서가를 +로 밀어 찡그림이 V −0.11에 그쳤다.
    positiveOnly: ['mouthFrown', 'browDown', 'noseSneer', 'mouthPress'],
  },
  arousal: {
    gain: 2.0,
    terms: {
      eyeWide: +0.9,
      browInnerUp: +0.5,
      browOuterUp: +0.4,
      jawOpen: +0.4,
      mouthStretch: +0.3,
      motion: +0.5,          // 머리 움직임 에너지 (기준선 대비)
      browDown: +0.4,        // [D5-1] 미간 찡그림 = 긴장·노력 → 각성 ↑ (원래 없어서 찡그림이 '우울·지루'로 감)
      eyeBlink: -0.8,        // 눈꺼풀이 처질수록 각성 ↓ (찡그려 눈이 가늘어진 때는 빼고 계산, SQUINT 참고)
    },
    // [D5-5] 눈썹 올림(browInnerUp·browOuterUp)은 올라갈 때만 각성으로 센다.
    //   실측: 찡그리면 browInnerUp −0.31·browOuterUp −0.18로 내려가 각성을 깎았다(미간을 내리면 눈썹 안쪽도 같이 내려감).
    positiveOnly: ['browInnerUp', 'browOuterUp', 'eyeBlink', 'motion'],
    // [D10-1] eyeBlink·motion도 기준선보다 커질 때만 센다.
    //   실측: 가만히 있는데 각성 +0.31 → '불안/긴장'. 보정 5초 동안 눈을 깜빡인 프레임이 기준선에 섞여
    //   평소 눈 뜬 상태가 "기준보다 덜 감김(Δ eyeBlink < 0)"이 되고, −0.8 가중치 때문에 각성이 올라갔다.
    //   눈을 크게 뜬 건 eyeWide가 따로 세므로, eyeBlink는 처질 때(각성 ↓)만 쓴다.
  },
  stress: {
    gain: 2.5,
    terms: {
      browDown: 0.5,         // [D5-5] 0.4 → 0.5
      frownSquint: 0.25,     // [D5-5] 새 특징 = min(Δ eyeSquint, Δ browDown): 미간+눈 같이 찡그림 (AU4+AU7)
      mouthPress: 0.5,       // [D5-5] 0.3 → 0.5 (입술 깨물기 실측 Δ +0.16뿐이라 작게 잡힘)
      mouthFrown: 0.3,
      noseSneer: 0.2,
      mouthStretch: 0.2,
      browInnerUp: 0.1,
    },
  },
  confusion: {
    gain: 3.0,               // [D5-6] 2.5 → 3.0
    terms: {
      browDown: 0.8,         // [D5-5] 0.45 → 0.6, [D5-6] → 0.8 (2차 찡그림은 browDown +0.19~0.20로 약해 혼란 42~43에 그침)
      frownSquint: 0.4,      // [D5-5] eyeSquint 0.3을 대신함. 눈만 가늘어진 건(웃음·졸림·기준선 흔들림) 혼란이 아니다
      browInnerUp: 0.3,
      headTilt: 0.35,        // [D5-5] 0.2 → 0.35. 고개 갸웃(roll), 20°에서 1
    },
    smileGate: 0.25,         // [D5-5] Δ mouthSmile이 이 이상(웃는 중)이면 headTilt를 혼란에서 뺀다 (웃을 때 고개가 기울어짐)
  },
};

/**
 * 집중도
 * 순간 주의도 a(t) = 1 − max(시선 이탈, 머리 돌림, 눈 감김, 하품)   (얼굴 없으면 0)
 * 집중도 F = 100 · (최근 FOCUS.WINDOW_SEC초 동안 a(t)의 평균)
 */
export const FOCUS = {
  WINDOW_SEC: 10,
  GAZE_START: 0.25,         // 시선 blendshape Δ가 이 값을 넘으면 감점 시작
  GAZE_FULL: 0.55,          //   이 값에서 감점 100%
  GAZE_DOWN_WEIGHT: 0.5,    // 아래 보기(필기·교재)는 절반만 감점
  YAW_START_DEG: 20, YAW_FULL_DEG: 40,      // 좌우 고개 돌림
  PITCH_START_DEG: 20, PITCH_FULL_DEG: 35,  // 위아래 고개 숙임/젖힘
  EYES_CLOSED_LEVEL: 0.55,  // eyeBlink가 이 이상이면 눈 감음
  EYES_CLOSED_SEC: 1.0,     // 이 시간 이상 감고 있으면 감점 (일반 깜빡임 0.1~0.4초 제외)
  YAWN_LEVEL: 0.45,         // jawOpen이 이 이상이면 입 크게 벌림
  YAWN_SEC: 1.5,            // 이 시간 이상 지속되면 하품
};

/**
 * [D5-1] 찡그린 눈 ≠ 감은 눈
 * 찡그리면 아래 눈꺼풀이 올라와 MediaPipe의 eyeBlink도 함께 오른다.
 * 그래서 아래 조건이면 eyeBlink를 "눈 감김"(졸림·PERCLOS·집중 감점)으로 세지 않고, 각성을 낮추는 항에서도 뺀다.
 */
export const SQUINT = {
  BROW_DOWN_MIN: 0.2,       // Δ browDown이 이 이상이면 "찡그린 눈"  [D5-5] 0.25 → 0.2 (찡그림 실측 평균 +0.29)
  EYE_SQUINT_MIN: 0.15,     // 또는 Δ eyeSquint가 이 이상이면서
  BLINK_MAX: 0.4,           //   Δ eyeBlink가 이 값보다 작을 때 [D5-5 추가] — 졸림 실측: eyeSquint +0.41, eyeBlink +0.66
};

/**
 * [D5-3] 손으로 얼굴 만지기 (self-adaptor) — MediaPipe Hand Landmarker, 브라우저 안에서만
 * 거리는 얼굴 너비(귀 쪽 윤곽 234↔454)로 나눈 값이라 카메라와의 거리에 상관없이 같은 기준이다.
 *   입 근처: 손의 21개 점 중 하나라도 입 중심에서 MOUTH_DIST 안      → 얼굴 만지기 (불안 단서, 강하게)
 *   턱 괴기: 입 근처는 아니고, 손이 입보다 아래에서 턱·볼 CHIN_DIST 안 → 생각하는 자세일 수 있어 약하게
 *   SUSTAIN_SEC 이상 이어져야 신호로 본다 (지나가는 손짓 제외)
 *   스트레스 = 표정 스트레스 + 가산점 × ramp(지속 시간, SUSTAIN_SEC → SUSTAIN_SEC+RAMP_SEC)
 */
export const HANDS = {
  ENABLED: true,
  HZ: 5,                    // 손 인식은 초당 5번만 (얼굴은 매 프레임)
  NUM_HANDS: 2,
  STALE_MS: 600,            // 마지막 손 인식 결과를 이 시간까지만 믿는다
  GRACE_SEC: 0.8,           // [D5-5] 손이 이 시간 이하로 잠깐 안 잡혀도 "계속 만지는 중"으로 본다 (실측: 입 근처 73%인데 2초 연속이 안 돼 가산 0)
  MOUTH_DIST: 0.22,         // 입 중심과의 거리 / 얼굴 너비  [D5-5] 0.28 → 0.22 (손톱 뜯기 평균 0.09, 턱 괴기·갸웃 때 최소 0.07~0.15가 잠깐 잡힘)
  CHIN_DIST: 0.32,          // 턱 끝·턱선과의 거리 / 얼굴 너비
  SUSTAIN_SEC: 2,
  RAMP_SEC: 3,
  STRESS_ADD_MOUTH: 60,     // 입 근처 얼굴 만지기 → 스트레스 +최대 60점 [D5-6] 40 → 60: 상태는 스트레스·불안인데 게이지가 40에서 멈춰 어긋나 보였음
  STRESS_ADD_CHIN: 8,       // 턱 괴기 → +최대 8점 (보조 신호)
  STATE_MOUTH: true,        // 입 근처가 SUSTAIN_SEC 이상 이어지면 상태를 '스트레스·불안'으로
  // [D7-3] 얼굴 만지기는 V–A 좌표도 '긴장·불안' 사분면(V−, A+) 쪽으로 끌어당긴다.
  //   V' = V·(1−k·w) + V*·k·w,  A' = A·(1−k·w) + A*·k·w   (k: 지속 시간 램프 0→1, w: 끌어당기는 세기)
  //   이유: 손으로 입을 가리면 고개·시선이 내려가 눈꺼풀이 처져 보여 각성이 −0.7까지 떨어졌다(실측).
  //   상태는 '스트레스·불안'인데 지도는 '우울·지루'에 찍혀 서로 어긋났다.
  VA_PULL_MOUTH: { valence: -0.35, arousal: 0.45, weight: 0.8 },
  VA_PULL_CHIN: { valence: 0, arousal: 0, weight: 0 },   // 턱 괴기는 V–A를 바꾸지 않는다 (생각하는 자세일 수 있음)
};

/** 졸림·피로 */
export const DROWSY = {
  PERCLOS_WINDOW_SEC: 20,   // PERCLOS: 최근 N초 중 눈 감긴 시간 비율
  PERCLOS_THRESHOLD: 0.3,
  YAWN_WINDOW_SEC: 120,     // 최근 2분 하품 횟수
  YAWN_COUNT_FATIGUE: 2,
};

/** Duchenne(진짜) 미소 판정: 입꼬리는 올라갔는데 눈가(eyeSquint/cheekSquint)가 안 움직이면 억지 미소 */
export const DUCHENNE = {
  SMILE_MIN: 0.25,          // Δ mouthSmile
  EYE_MIN: 0.08,            // Δ (eyeSquint + cheekSquint)/2
};

/** 머리 움직임 에너지: 프레임 간 코끝 이동량(정규화 좌표/초)을 이 값으로 나눠 0~1로 */
export const MOTION_NORM = 0.25;

/**
 * 학습 상태 분류 규칙 (위에서부터 먼저 맞는 것 하나)
 * 보고서 표로 그대로 쓸 수 있게 조건을 데이터로 둔다.
 */
export const STATE_RULES = {
  AWAY_SEC: 3,              // 얼굴이 이 시간 이상 안 보이면 자리 비움
  DROWSY_CLOSED_SEC: 2,     // 눈을 이 시간 이상 감으면 졸림
  STRESS_MIN: 55, STRESS_VALENCE_MAX: -0.1,
  CONFUSION_MIN: 50,
  BORED_FOCUS_MAX: 45, BORED_AROUSAL_MAX: -0.15,
  CONFIDENT_VALENCE_MIN: 0.25, CONFIDENT_STRESS_MAX: 30,
  // [D7-8] 슬픔: 입꼬리가 기준선보다 조금이라도 내려가면(Δ mouthFrown ≥ SAD_FROWN_MIN), 웃는 중이 아닐 때
  SAD_FROWN_MIN: 0.05, SAD_SMILE_MAX: 0.1,
  // [D7-9] V–A 사분면과 상태 텍스트를 맞춘다 (지도는 '우울·지루함'인데 글자는 '보통'으로 나오던 문제)
  //   V ≤ QUAD_V_NEG 이고 A ≤ QUAD_A_LOW  → 슬픔(우울)   / V ≤ QUAD_V_NEG 이고 A ≥ QUAD_A_HIGH → 스트레스·불안
  QUAD_V_NEG: -0.1, QUAD_A_LOW: -0.15, QUAD_A_HIGH: 0.2,
  FLOW_FOCUS_MIN: 65, FLOW_AROUSAL_MIN: -0.2, FLOW_AROUSAL_MAX: 0.5, FLOW_STRESS_MAX: 40,
};

/** 상태 정의: 화면 표시용 이름·이모지·색 */
export const STATES = {
  flow:       { label: '몰입',          emoji: '🎯', color: '#2f9e6b', desc: '집중이 잘 되고 있어요' },
  confident:  { label: '자신감',        emoji: '😊', color: '#3b82c4', desc: '편안하고 긍정적인 상태' },
  stressed:   { label: '스트레스·불안', emoji: '😣', color: '#d9534f', desc: '긴장·답답함이나 불안 행동이 보여요' },
  sad:        { label: '슬픔·우울',     emoji: '😢', color: '#5b7db8', desc: '입꼬리가 내려가거나 기운이 가라앉아 보여요' },
  confused:   { label: '혼란',          emoji: '🤔', color: '#e08a1e', desc: '헷갈리는 표정이에요' },
  bored:      { label: '지루함·피로',   emoji: '🥱', color: '#8a7f72', desc: '각성과 집중이 떨어졌어요' },
  drowsy:     { label: '졸림',          emoji: '😴', color: '#7d6bb3', desc: '눈 감김이 잦아요' },
  away:       { label: '자리 비움',     emoji: '🚶', color: '#9aa0a6', desc: '얼굴이 보이지 않아요' },
  neutral:    { label: '보통',          emoji: '🙂', color: '#5f6b7a', desc: '뚜렷한 신호가 없는 평상시 상태' },
};

// ═════════════ Phase 3 ═════════════

/**
 * 피드백 타이밍 (설계 결정 D3-1)
 * 원칙: 문제를 푸는 도중에는 끼어들지 않는다. 즉시 개입은 "오래 지속된" 신호에만, 10분에 한 번까지.
 */
export const TIMING = {
  STRESS_SUSTAIN_SEC: 60,      // 스트레스·좌절이 이 시간 이상 이어지면 알림
  DROWSY_SUSTAIN_SEC: 30,      // 졸림이 이 시간 이상 이어지면 알림
  AWAY_SUSTAIN_SEC: 30,        // 자리 비움이 이 시간 이상이면, 돌아왔을 때 인사
  GRACE_SEC: 5,                // 잠깐(이 시간 이내) 다른 상태로 바뀌었다 돌아와도 "이어진 것"으로 본다
  COOLDOWN_SEC: 600,           // 즉시 개입 알림은 10분에 최대 1번
  POMODORO_MIN: 25,            // 공부 25분마다 휴식 제안 (뽀모도로)
  POMODORO_SNOOZE_MIN: 5,      // "조금 더 할게요"를 누르면 이만큼 뒤에 다시
  DISMISS_BACKOFF: 1.5,        // "지금은 괜찮아요" → 그 규칙의 기준 시간을 1.5배로 늘림
  DISMISS_BACKOFF_MAX: 2,      //   최대 2배까지
  PENDING_MAX_SEC: 90,         // 문제 푸는 중이라 미뤄 둔 알림은 이 시간 안에 못 보여 주면 버린다
  TYPING_IDLE_SEC: 3,          // 튜터 입력칸에 이 시간 안에 타자를 쳤으면 "입력 중"으로 본다
  TOAST_SEC: 20,               // 알림이 떠 있는 시간
  DEBUG_SPEEDUP: 10,           // 디버그 패널의 "타이밍 빠르게"를 켜면 시간 기준을 이 배수만큼 줄인다
};

/**
 * 휴식 도구 (설계 결정 D3-4)
 * 호흡 속도는 그 순간의 각성(arousal)에 맞춘다 — Yerkes–Dodson: 각성을 "공부하기 좋은 중간"으로 되돌린다.
 */
export const REST = {
  DURATIONS_MIN: [3, 5, 10],
  DEFAULT_MIN: 5,
  MEASURE_SEC: 10,             // 휴식 전·후 각각 이 시간 동안의 평균으로 비교
  AROUSAL_HIGH: 0.25,          // 이보다 높거나 스트레스가 STRESS_HIGH 이상 → 진정 호흡
  AROUSAL_LOW: -0.15,          // 이보다 낮으면 → 깨우기 호흡
  STRESS_HIGH: 50,
  PATTERNS: {
    calm:     { label: '진정 호흡', inhale: 4, hold: 0, exhale: 6, desc: '날숨을 길게 — 높아진 긴장과 각성을 낮춰요' },
    balance:  { label: '균형 호흡', inhale: 4, hold: 2, exhale: 4, desc: '같은 박자로 — 지금 상태를 고르게 유지해요' },
    energize: { label: '깨우기 호흡', inhale: 3, hold: 0, exhale: 3, desc: '조금 빠르게 — 처진 각성을 끌어올려요' },
    p478:     { label: '4-7-8 호흡', inhale: 4, hold: 7, exhale: 8, desc: '4초 들이마시고 7초 멈추고 8초 내쉬기 — 심박을 가라앉혀요 (Weil의 4-7-8)' },
  },
};

/**
 * 튜터 챗봇 (설계 결정 D3-2, D3-3)
 * 불일치②: 사용자 글의 정서(Gemini 추정)와 최근 3초 표정의 정서가 어긋나는지 본다.
 */
export const CHAT = {
  HISTORY_TURNS: 8,            // 프롬프트에 넣는 최근 대화 수 (질문+답 한 쌍 = 1)
  FACE_WINDOW_SEC: 3,          // 메시지를 보낼 때 이 시간 동안의 표정 평균과 비교
  CONTEXT_CHUNKS: 4,           // 질문과 관련된 학습 자료 조각 수
  CONTEXT_MAX_CHARS: 4000,
  MAX_INPUT_CHARS: 1000,
  INCONGRUENCE: {
    // 유형 A: 글은 긍정("괜찮아요")인데 표정은 부정·저각성
    TEXT_POS_MIN: 0.3,
    FACE_NEG_VALENCE_MAX: -0.1,
    FACE_STRESS_MIN: 50,
    FACE_STATES: ['stressed', 'sad', 'drowsy', 'bored'],
    MASKED_SMILE_SHARE: 0.5,   // 최근 3초 중 "입만 웃는 미소" 비율이 이 이상이면 보조 단서
    // 유형 B: 글은 부정("망했다")인데 표정은 밝음 (자조적 농담 또는 감추기)
    TEXT_NEG_MAX: -0.3,
    FACE_POS_VALENCE_MIN: 0.25,
  },
  // 위기 표현 1차 감지 (브라우저 안에서, AI에 보내기 전). "배고파 죽겠다" 같은 과장 표현은 잡지 않도록 좁게.
  CRISIS_PATTERNS: [
    '죽고\\s*싶', '자살', '자해', '극단적\\s*(인\\s*)?선택', '살기\\s*싫', '살고\\s*싶지\\s*않',
    '사라지고\\s*싶', '목숨을?\\s*끊', '손목을?\\s*긋', '뛰어내리고\\s*싶', '없어지고\\s*싶',
  ],
};

// ═════════════ Phase 4: 세션 리포트 ═════════════
export const REPORT = {
  TIMELINE_MAX_POINTS: 600,    // 타임라인 선 그래프의 최대 점 수 (길면 구간 평균으로 줄인다)
  NUDGE_BEFORE_SEC: 30,        // 알림 반응 "전" = 반응 직전 30초 평균
  NUDGE_AFTER_SEC: 120,        // 알림 반응 "후" = 반응 2분 뒤부터
  NUDGE_WINDOW_SEC: 30,        //   30초 동안의 평균 (휴식 중이면 휴식이 끝난 뒤로 민다)
  LEVEL_WINDOW: 5,             // 난이도 변경 전후 정답률: 변경 직전·직후 각 5문제
  GAP_SEC: 2,                  // 타임라인에서 표본 사이가 이보다 벌어지면 선을 끊는다
  MIN_ROWS: 8,                 // 평균을 내려면 얼굴이 보인 표본이 이만큼은 있어야 한다 (4Hz → 2초)
};

// ═════════════ Phase 8: 6종 감정 (교수님 예시 방식) ═════════════
/**
 * [D8-1] 6종 기본 감정 확률 (Ekman 기본 정서 + 평온)
 * 1) V–A 지도에서 점이 어느 사분면에 있는지로 "감정 가족"을 정한다 → 글자가 항상 지도를 따른다
 *      제1사분면(+V,+A) 기쁨/설렘·놀람 / 제2사분면(−V,+A) 분노/스트레스·불안/긴장·놀람
 *      제3사분면(−V,−A) 슬픔/우울 / 제4사분면(+V,−A) 평온함 / 원점 근처(반지름 < DEAD_ZONE) 평온함
 * 2) 같은 가족 안에서는 blendshape(FACS AU) 근거로 고른다 (예: 미간 찌푸림 → 분노, 눈썹 안쪽 올림 → 불안)
 * 3) logit을 softmax로 바꿔 6종 확률(합 100%)을 보여 준다
 */
export const EMO6 = {
  DEAD_ZONE: 0.06,        // 원점에서 이만큼만 벗어나도 사분면 감정으로 바뀐다 ("조금만 우울 쪽으로 가도")
  AXIS_BAND: 0.04,        // [D10-1] |V|가 이보다 작으면 정서가는 '중립' — 각성만 높다고 불안(제2사분면)으로 보지 않는다
  AXIS_SURPRISE_A: 0.45,  //   그때 각성이 이 이상이면 놀람(Russell 모델에서 놀람 = 중립 정서가 + 높은 각성), 아니면 평온함
  FAMILY_BASE: 1.5,       // 가족 감정에 더하는 기본 점수
  FAMILY_GAIN: 4,         //   + 원점에서 멀수록 (반지름 × 이 값)
  TEMPERATURE: 0.9,       // softmax 온도 (낮을수록 우세 감정 확률이 커짐). 원점 근처는 확률이 고르게, 멀수록 뚜렷하게
  SMOOTH_SEC: 0.3,        // [D12-1] 6종 확률 지수 이동 평균 시간 (글자·막대가 같은 값을 보며 깜빡이지 않게). 예전 HOLD_SEC 0.4 대체
  QUAD_HYST: 0.03,        // [D12-1] 사분면 경계 히스테리시스: 축에서 이만큼 넘어가야 사분면을 바꾼다
  // AU 근거 가중치 (blendshape Δ, 기준선 대비)
  AU: {
    joy:      { mouthSmile: 4, cheekSquint: 2 },
    surprise: { eyeWide: 3, jawOpen: 2.5, browOuterUp: 1.5 },
    anger:    { browDown: 3, noseSneer: 2, mouthPress: 1.5 },
    anxiety:  { browInnerUp: 2, mouthStretch: 1.5, eyeWide: 1, selfTouch: 2 },
    sad:      { mouthFrown: 4, browInnerUp: 1.5 },
    calm:     {},
  },
};
export const EMOTIONS6 = {
  joy:      { label: '기쁨/설렘',     emoji: '😊', color: '#e0a21b' },
  sad:      { label: '슬픔/우울',     emoji: '😢', color: '#5b7db8' },
  surprise: { label: '놀람',          emoji: '😲', color: '#9b6ad6' },
  anger:    { label: '분노/스트레스', emoji: '😠', color: '#d9534f' },
  anxiety:  { label: '불안/긴장',     emoji: '😰', color: '#e0782b' },
  calm:     { label: '평온함',        emoji: '😌', color: '#2f9e6b' },
};
/** 사분면 이름 (V–A 지도의 칸 이름과 같게) */
export const QUADRANT_NAMES = {
  0: { name: '중립 (원점·세로축 근처)', sign: '' },
  1: { name: '제1사분면: 신남·흥분', sign: '(+V, +A)' },
  2: { name: '제2사분면: 긴장·스트레스', sign: '(−V, +A)' },
  3: { name: '제3사분면: 우울·지루함', sign: '(−V, −A)' },
  4: { name: '제4사분면: 편안·차분', sign: '(+V, −A)' },
};
/** 6종 감정 패널에 보여 줄 blendshape (교수님 예시와 같은 6개) */
export const BS_SHOW = ['mouthSmile', 'mouthFrown', 'jawOpen', 'eyeWide', 'browDown', 'browInnerUp'];
/** 감정 프리셋 수동 테스트 (시연용): V·A·스트레스·blendshape를 강제로 넣는다 */
export const EMO_PRESETS = {
  joy:      { valence: 0.7, arousal: 0.4, stress: 0, bs: { mouthSmile: 0.6, cheekSquint: 0.4 } },
  sad:      { valence: -0.55, arousal: -0.4, stress: 10, bs: { mouthFrown: 0.4, browInnerUp: 0.3 } },
  surprise: { valence: 0.2, arousal: 0.8, stress: 10, bs: { eyeWide: 0.5, jawOpen: 0.5, browOuterUp: 0.4 } },
  anger:    { valence: -0.6, arousal: 0.6, stress: 75, bs: { browDown: 0.5, noseSneer: 0.3, mouthPress: 0.3 } },
  anxiety:  { valence: -0.35, arousal: 0.45, stress: 60, bs: { browInnerUp: 0.45, mouthStretch: 0.3 } },
  calm:     { valence: 0.25, arousal: -0.2, stress: 0, bs: {} },
};
