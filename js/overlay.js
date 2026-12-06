/**
 * overlay.js — 웹캠 위 얼굴 랜드마크 캔버스 오버레이
 * MediaPipe의 DrawingUtils로 그물망(tesselation)과 눈·눈썹·입·윤곽을 그린다.
 * 얼굴 윤곽선 색은 현재 학습 상태 색을 따른다.
 * 손 랜드마크(21점, 초당 5번 갱신)도 같이 그린다. 손이 입 근처면 주황색 (D5-3).
 */
export class Overlay {
  constructor(canvas, video, mp) {
    this.canvas = canvas;
    this.video = video;
    this.ctx = canvas.getContext('2d');
    this.FL = mp.FaceLandmarker;
    this.HAND = mp.HandLandmarker?.HAND_CONNECTIONS ?? [];
    this.handColor = '#7fd1ff';
    this.draw = new mp.DrawingUtils(this.ctx);
    this.enabled = true;
    this.color = '#5f6b7a';
  }

  resize() {
    const w = this.video.videoWidth, h = this.video.videoHeight;
    if (w && (this.canvas.width !== w || this.canvas.height !== h)) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  clear() { this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height); }

  render(landmarks, hands = []) {
    this.resize();
    this.clear();
    if (!this.enabled) return;
    const d = this.draw;
    const lw = Math.max(1, this.canvas.width / 400);
    for (const hand of hands) {
      d.drawConnectors(hand, this.HAND, { color: this.handColor, lineWidth: lw * 1.5 });
      d.drawLandmarks(hand, { color: '#ffffff', fillColor: this.handColor, lineWidth: 1, radius: lw * 1.6 });
    }
    if (!landmarks) return;
    const FL = this.FL;
    d.drawConnectors(landmarks, FL.FACE_LANDMARKS_TESSELATION, { color: 'rgba(255,255,255,0.18)', lineWidth: 0.5 });
    d.drawConnectors(landmarks, FL.FACE_LANDMARKS_FACE_OVAL, { color: this.color, lineWidth: lw * 2 });
    for (const part of ['LEFT_EYE', 'RIGHT_EYE', 'LEFT_EYEBROW', 'RIGHT_EYEBROW', 'LIPS']) {
      d.drawConnectors(landmarks, FL[`FACE_LANDMARKS_${part}`], { color: '#ffffff', lineWidth: lw });
    }
    for (const iris of ['LEFT_IRIS', 'RIGHT_IRIS']) {
      d.drawConnectors(landmarks, FL[`FACE_LANDMARKS_${iris}`], { color: '#7fd1ff', lineWidth: lw });
    }
  }
}
