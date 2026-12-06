"""
수업 자료 전처리 스크립트 (Phase 0)

lecture_file/ 의 PDF에서 페이지별 텍스트를 추출해 data/lecture/ 에 JSON으로 저장한다.
- 원본 파일 이름은 바꾸지 않는다. 복원한 이름(#Uxxxx → 문자, + → 공백)은 JSON에만 쓴다.
- PDF가 아닌 파일(개인 과제 docx, m4a, png 등)은 제외한다.
- 글자가 깨졌거나 텍스트가 없는 PDF는 Tesseract로 이중 OCR한다 (kor / eng+kor).
- 결과 요약은 analysis/report.md 에 표로 쓴다.

이어서 하기(resume):
- 파일 하나를 끝낼 때마다 바로 JSON을 저장한다.
- 다시 실행하면 data/lecture/ 에 이미 올바른 결과가 있는 파일은 건너뛰고 남은 것만 처리한다.
- Ctrl+C로 멈춰도 그때까지 끝난 파일은 남는다.

실행 (프로젝트 루트에서):
    .venv\\Scripts\\python analysis\\preprocess.py
옵션:
    --force        이미 있는 결과도 무시하고 전부 다시 처리
    --only ID,...  지정한 id만 다시 처리 (예: --only w09_02,w13_01)
    --no-ocr       Tesseract가 있어도 OCR을 하지 않음
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import time
import unicodedata
from datetime import datetime
from pathlib import Path

import pymupdf as fitz  # PyMuPDF (구 이름 fitz는 deprecated)

# Windows 콘솔에서 한글이 깨지지 않도록 출력 인코딩을 UTF-8로 고정
sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")
if os.name == "nt":
    os.system("")  # Windows 콘솔에서 진행 줄 지우기(ANSI 코드)를 켠다

ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT / "lecture_file"
OUT_DIR = ROOT / "data" / "lecture"
REPORT_PATH = ROOT / "analysis" / "report.md"

# 결과 JSON 형식 버전. 형식이 바뀌면 올려서 예전 결과를 자동으로 다시 만들게 한다.
#   2: 이중 OCR(alt) + stats 필드
SCHEMA_VERSION = 2

# ── 설정 상수 ──────────────────────────────────────────────
# 텍스트가 없는 이미지 PDF로 알려진 파일 (복원한 이름에 이 문자열이 들어 있으면 OCR 대상)
KNOWN_IMAGE_PDFS = [
    "초지능과_딥_유토피아_거시_전략",
    "Beyond_LLMs_to_World_Models",
    "Engineering_AI_Self_Improvement",
    "The_Geometry_of_Artificial_Empathy",
    "Claude_AI_Functional_Emotions",
    "The_Paradox_of_AI_Refusal",
    "The_Embodied_Mind",
]
# 위 목록에 없어도 페이지당 평균 글자 수가 이보다 적으면 이미지 PDF로 판단
MIN_AVG_CHARS_PER_PAGE = 30
# 글자 깨짐 판정: Ghostscript로 압축된 PDF는 한글이 Type3 비트맵 폰트(WinAnsi)로 바뀌어
# 'Õü3⁄4' 같은 라틴 확장 문자로 추출된다. 페이지에서 이 문자 비율이 기준 이상이면 깨진 페이지.
GARBLED_CHAR_RATIO = 0.15
# 문서의 깨진(또는 빈) 페이지 비율이 이 이상이면 문서 전체를 OCR 대상으로 본다
BAD_PAGE_RATIO_FOR_OCR = 0.3
# OCR 설정 (실험으로 정함: docs/design-notes.md D0-8, D0-9)
# - 300dpi는 오히려 레이아웃 인식이 무너져 200dpi가 가장 좋았다
# - preserve_interword_spaces=1 이 없으면 '폴 에 크 먼'처럼 글자마다 공백이 생긴다
# - kor는 굵은 한글을, eng+kor는 영어 용어를 잘 읽는다 → 두 방식으로 모두 읽어 둔다
OCR_DPI = 200
OCR_CONFIG = "-c preserve_interword_spaces=1"
OCR_LANG_KO = "kor"        # 한국어가 대부분인 문서의 주 판독
OCR_LANG_EN = "eng+kor"    # 영어가 대부분인 문서의 주 판독
LANG_PROBE_PAGES = 2       # 언어 판정용으로 먼저 OCR해 볼 페이지 수
KOREAN_DOC_RATIO = 0.4     # 글자 중 한글 비율이 이 이상이면 한국어 문서
OCR_WORKERS = 12
TESSERACT_DEFAULT_PATHS = [
    r"C:\Program Files\Tesseract-OCR\tesseract.exe",
    r"C:\Program Files (x86)\Tesseract-OCR\tesseract.exe",
]
# Tesseract는 한글이 들어간 경로에서 언어 파일을 열지 못하므로 ASCII 경로에 둔다
TESSDATA_CANDIDATES = [
    os.environ.get("TESSDATA_PREFIX", ""),
    os.path.join(os.environ.get("LOCALAPPDATA", ""), "StudyMood", "tessdata"),
    r"C:\Program Files\Tesseract-OCR\tessdata",
]

GARBLED_CHARS = re.compile("[\u00a0-\u024f\u2044]")
HANGUL = re.compile("[\uac00-\ud7a3]")
LONE_JAMO = re.compile("[\u1100-\u11ff\u3130-\u318f]")
WORD_CHAR = re.compile("[0-9A-Za-z\uac00-\ud7a3]")
NON_LETTER = re.compile("[^A-Za-z\uac00-\ud7a3]")


# ── 파일 이름 복원 ─────────────────────────────────────────
def decode_name(raw: str) -> str:
    """'#Uac10#Uc131+자료' → '감성 자료'. 원본 파일은 건드리지 않는다."""
    s = re.sub(r"#U([0-9a-fA-F]{4})", lambda m: chr(int(m.group(1), 16)), raw)
    s = s.replace("+", " ")
    s = unicodedata.normalize("NFC", s)
    return re.sub(r"\s+", " ", s).strip()


def infer_week(name: str) -> tuple[int | None, list[int]]:
    """복원한 파일 이름에서 주차를 추론한다. (대표 주차, 관련 주차 목록)"""
    m = re.match(r"^(\d+)_(\d+)\s*주차", name)          # 9_10주차
    if m:
        a, b = int(m.group(1)), int(m.group(2))
        return a, list(range(a, b + 1))
    m = re.match(r"^(\d+)\s*(?:주차|강)", name)           # 4주차, 02강
    if m:
        w = int(m.group(1))
        return w, [w]
    m = re.match(r"^(\d{1,2})(?=\D)", name)               # 13Beyond..., 13초지능...
    if m:
        w = int(m.group(1))
        return w, [w]
    return None, []                                      # 교재·참고 자료 (주차 없음)


def make_title(name: str) -> str:
    stem = re.sub(r"\.pdf$", "", name, flags=re.I)
    t = re.sub(r"^\d+(?:_\d+)?\s*(?:주차|강)?[\s_]*", "", stem)
    t = re.sub(r"^\([^)]*\)\s*", "", t)                   # '(조금 봄)' 같은 개인 메모 제거
    t = t.replace("_", " ")
    t = re.sub(r"\s+", " ", t).strip()
    return t or stem


# ── 텍스트 정리 ───────────────────────────────────────────
def clean_text(text: str) -> str:
    # NFKC: 전각 문자·합자 등을 검색하기 쉬운 형태로 통일 (한글 자모 분리도 합쳐짐)
    text = unicodedata.normalize("NFKC", text)
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\u200b\ufeff]", "", text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n", text)
    return text.strip()


def is_garbled(text: str) -> bool:
    if len(text) < 20:
        return False
    return len(GARBLED_CHARS.findall(text)) / len(text) >= GARBLED_CHAR_RATIO


# ── OCR ──────────────────────────────────────────────────
def find_tesseract() -> str | None:
    path = shutil.which("tesseract")
    if path:
        return path
    for p in TESSERACT_DEFAULT_PATHS:
        if Path(p).exists():
            return p
    return None


def find_tessdata() -> str | None:
    """kor/eng.traineddata가 있는 ASCII 경로를 찾는다."""
    for d in TESSDATA_CANDIDATES:
        if d and d.isascii() and (Path(d) / "kor.traineddata").exists() \
                and (Path(d) / "eng.traineddata").exists():
            return d
    return None


def render_page(page: "fitz.Page"):
    """페이지 → 흑백 이미지 (PyMuPDF는 스레드 안전하지 않아 메인 스레드에서 호출)"""
    from PIL import Image, ImageOps

    pix = page.get_pixmap(dpi=OCR_DPI)
    img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    return ImageOps.autocontrast(ImageOps.grayscale(img))


def is_noise_line(ln: str) -> bool:
    """OCR 잡음 줄: 글자가 없거나, 장식 문자가 숫자·기호 덩어리로 읽힌 줄"""
    if not WORD_CHAR.search(ln):
        return True
    compact = re.sub(r"\s", "", ln)
    if len(compact) >= 12 and len(NON_LETTER.findall(compact)) / len(compact) > 0.6:
        return True
    return False


def ocr_image(img, lang: str) -> str:
    import pytesseract

    text = pytesseract.image_to_string(img, lang=lang, config=OCR_CONFIG)
    text = LONE_JAMO.sub("", text)      # 홀로 떨어진 자모(ᄉ, ᅳ 등)는 거의 항상 오인식
    text = re.sub(r"[ \t]{2,}", " ", text)
    lines = [ln.strip() for ln in text.splitlines() if not is_noise_line(ln)]
    return "\n".join(lines)


def hangul_ratio(text: str) -> float:
    letters = re.findall("[A-Za-z\uac00-\ud7a3]", text)
    if not letters:
        return 0.0
    return len(HANGUL.findall("".join(letters))) / len(letters)


def ocr_document(doc: "fitz.Document", targets: list[int], progress) -> tuple[dict[int, tuple[str, str]], str]:
    """
    targets 페이지를 '이중 OCR'한다 (설계 결정 D0-9).
      - 주 판독(text): 문서 언어에 맞춘 설정 (한국어 문서 → kor)
      - 보조 판독(alt): 다른 설정 (한국어 문서 → eng+kor)
    progress(done, total) 로 진행 상황을 알린다.
    """
    from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait

    progress(0, len(targets), "언어 판정 중")
    probe = targets[:LANG_PROBE_PAGES]
    probe_text = " ".join(ocr_image(render_page(doc[i]), "kor+eng") for i in probe)
    lang = OCR_LANG_KO if hangul_ratio(probe_text) >= KOREAN_DOC_RATIO else OCR_LANG_EN
    alt_lang = OCR_LANG_EN if lang == OCR_LANG_KO else OCR_LANG_KO

    def both(img):
        return ocr_image(img, lang), ocr_image(img, alt_lang)

    results: dict[int, tuple[str, str]] = {}
    batch = OCR_WORKERS * 2  # 메모리를 아끼려고 조금씩 렌더링
    ex = ThreadPoolExecutor(max_workers=OCR_WORKERS)
    try:
        for s in range(0, len(targets), batch):
            chunk = targets[s:s + batch]
            pending = {ex.submit(both, render_page(doc[i])): i for i in chunk}
            while pending:
                # 짧게 나눠 기다려야 Windows에서도 Ctrl+C가 바로 먹힌다
                done, _ = wait(pending, timeout=0.5, return_when=FIRST_COMPLETED)
                for fut in done:
                    results[pending.pop(fut)] = fut.result()
                progress(len(results), len(targets), lang)
    finally:
        ex.shutdown(wait=False, cancel_futures=True)
    return results, lang


# ── 문서 하나 처리 ────────────────────────────────────────
def process_pdf(path: Path, rec: dict, tesseract: str | None, progress) -> dict | None:
    """rec(메타데이터)를 채우고, 성공하면 저장할 JSON 객체를 돌려준다."""
    known_image = any(k in rec["file"] for k in KNOWN_IMAGE_PDFS)
    alts: dict[int, str] = {}
    doc = fitz.open(path)
    try:
        texts = [clean_text(p.get_text("text")) for p in doc]
        n = max(len(texts), 1)
        rec["pages"] = len(texts)
        garbled = [is_garbled(t) for t in texts]
        bad = [g or len(t) < 5 for g, t in zip(garbled, texts)]
        avg = sum(len(t) for t in texts) / n
        rec["garbledPages"] = sum(garbled)

        if known_image or avg < MIN_AVG_CHARS_PER_PAGE:
            rec["reason"] = "이미지 PDF(텍스트 없음)"
            bad = [True] * len(texts)
        elif sum(garbled) / n >= BAD_PAGE_RATIO_FOR_OCR:
            rec["reason"] = "글자 깨짐(Type3 비트맵 폰트)"
        needs_ocr = bool(rec["reason"])

        if tesseract and any(bad) and (needs_ocr or any(garbled)):
            # 깨지거나 빈 페이지만 OCR (멀쩡한 페이지는 원래 텍스트 유지)
            targets = [i for i, b in enumerate(bad) if b]
            ocr_texts, lang = ocr_document(doc, targets, progress)
            texts = [clean_text(ocr_texts[i][0]) if i in ocr_texts else t for i, t in enumerate(texts)]
            alts = {i: clean_text(pair[1]) for i, pair in ocr_texts.items()}
            rec["ocr"] = True
            rec["ocrLang"] = lang
        elif needs_ocr:
            rec["status"] = "needs_ocr"
            rec["ocr"] = True
            rec["note"] = f"{rec['reason']} · Tesseract 설치 후 재실행 필요"
            return None
        else:
            # OCR 없이 진행: 일부 깨진 페이지는 검색을 오염시키지 않도록 비운다
            texts = ["" if g else t for g, t in zip(garbled, texts)]
    finally:
        doc.close()

    rec["chars"] = sum(len(t) for t in texts)
    rec["emptyPages"] = sum(1 for t in texts if len(t) < 5)
    # alt: 이중 OCR의 보조 판독 (OCR한 페이지에만 있음)
    pages = [{"page": i + 1, "text": t} | ({"alt": alts[i]} if alts.get(i) else {})
             for i, t in enumerate(texts)]
    return {
        "schema": SCHEMA_VERSION,
        "id": rec["id"], "file": rec["file"], "week": rec["week"], "weeks": rec["weeks"],
        "title": rec["title"], "ocr": rec["ocr"], "ocrLang": rec.get("ocrLang"),
        "stats": {k: rec[k] for k in STAT_KEYS if k in rec},
        "pages": pages,
    }


STAT_KEYS = ("pages", "chars", "emptyPages", "garbledPages", "ocr", "ocrLang", "reason")


def is_legacy_dual(data: dict) -> bool:
    """schema 필드가 생기기 전(이중 OCR 도입 직후) 형식: OCR 문서라면 alt가 있어야 인정"""
    return "schema" not in data and (not data.get("ocr") or any("alt" in p for p in data["pages"]))


def load_done(rec: dict, pdf_path: Path) -> bool:
    """이미 올바른 결과 JSON이 있으면 rec에 통계를 채우고 True."""
    path = OUT_DIR / f"{rec['id']}.json"
    if not path.exists():
        return False
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError):
        return False   # 저장 도중 끊긴 파일 등 → 다시 처리
    if data.get("file") != rec["file"] or not data.get("pages"):
        return False   # 다른 파일의 결과
    if data.get("schema") == SCHEMA_VERSION:
        rec.update(data.get("stats", {}))
    elif is_legacy_dual(data):
        # 예전 형식: 통계를 내용에서 다시 계산 (원래 깨진 쪽 수는 PDF에서 빠르게 다시 셈)
        texts = [p["text"] for p in data["pages"]]
        rec.update(pages=len(texts), chars=sum(map(len, texts)),
                   emptyPages=sum(1 for t in texts if len(t) < 5),
                   ocr=bool(data.get("ocr")), ocrLang=data.get("ocrLang"))
        with fitz.open(pdf_path) as doc:
            raw = [clean_text(p.get_text("text")) for p in doc]
        rec["garbledPages"] = sum(map(is_garbled, raw))
        if rec["ocr"]:
            avg = sum(map(len, raw)) / max(len(raw), 1)
            image = any(k in rec["file"] for k in KNOWN_IMAGE_PDFS) or avg < MIN_AVG_CHARS_PER_PAGE
            rec["reason"] = "이미지 PDF(텍스트 없음)" if image else "글자 깨짐(Type3 비트맵 폰트)"
    else:
        return False   # 이중 OCR 이전의 예전 결과 → 다시 처리
    rec["status"] = "ok"
    return True


def write_json_atomic(path: Path, obj, **kw) -> None:
    """임시 파일에 쓴 뒤 바꿔치기 → 저장 중에 멈춰도 반쪽짜리 JSON이 남지 않는다."""
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, **kw), encoding="utf-8")
    os.replace(tmp, path)


def write_index(records: list[dict]) -> None:
    """자료 목록 (앱이 범위 선택 화면을 그릴 때 사용). 성공한 자료만 넣는다."""
    index = {
        "generatedAt": datetime.now().isoformat(timespec="seconds"),
        "documents": [
            {k: r[k] for k in ("id", "file", "week", "weeks", "title", "pages", "chars", "ocr")}
            | ({"ocrLang": r["ocrLang"]} if r.get("ocrLang") else {})
            for r in records if r["status"] == "ok"
        ],
    }
    write_json_atomic(OUT_DIR / "index.json", index, indent=1)


# ── 진행 표시 ────────────────────────────────────────────
class Progress:
    def __init__(self, total: int):
        self.total = total
        self.k = 0
        self.name = ""
        self.t0 = time.time()
        # 진짜 터미널일 때만 한 줄을 덮어쓰며 갱신 (로그 파일로 보내면 완료 줄만 남김)
        self.live = sys.stdout.isatty()
        self.last_pages = -1

    def start(self, name: str):
        self.k += 1
        self.name = name
        self.t0 = time.time()
        self._line("텍스트 추출 중")

    def __call__(self, done: int, total: int, info: str = ""):
        if not self.live and done == self.last_pages:
            return
        self.last_pages = done
        self._line(f"{done}/{total}쪽" + (f" ({info})" if info else ""))

    def _line(self, msg: str):
        if not self.live:
            return
        el = int(time.time() - self.t0)
        print(f"\r\x1b[2K[{self.k}/{self.total}] {self.name}  {msg}  {el // 60}:{el % 60:02d}",
              end="", flush=True)

    def finish(self, rec: dict):
        el = int(time.time() - self.t0)
        mark = {"ok": "✓", "needs_ocr": "⏸ OCR 대기", "failed": "✗ 실패"}[rec["status"]]
        extra = f" — {rec['note']}" if rec["status"] == "failed" else ""
        clear = "\r\x1b[2K" if self.live else ""
        print(f"{clear}[{self.k}/{self.total}] {mark} {rec['id']} {self.name}  "
              f"{rec['pages']}쪽 {rec['chars']:,}자  {el // 60}:{el % 60:02d}{extra}", flush=True)


# ── 메인 ─────────────────────────────────────────────────
def main() -> None:
    ap = argparse.ArgumentParser(description="수업 자료 PDF → 페이지별 텍스트 JSON")
    ap.add_argument("--force", action="store_true", help="이미 있는 결과도 다시 처리")
    ap.add_argument("--only", default="", help="이 id들만 다시 처리 (쉼표로 구분)")
    ap.add_argument("--no-ocr", action="store_true", help="OCR을 하지 않음")
    ap.add_argument("--report-only", action="store_true",
                    help="아무것도 처리하지 않고 기존 결과로 index.json과 report.md만 다시 씀 (OCR 절대 안 함)")
    args = ap.parse_args()
    only = {s.strip() for s in args.only.split(",") if s.strip()}

    if not SRC_DIR.exists():
        sys.exit(f"원본 폴더가 없습니다: {SRC_DIR}")

    tesseract = None if (args.no_ocr or args.report_only) else find_tesseract()
    if args.report_only:
        print("보고서만 다시 만듭니다 (텍스트 추출·OCR 안 함)")
    elif tesseract:
        tessdata = find_tessdata()
        if tessdata:
            import pytesseract
            pytesseract.pytesseract.tesseract_cmd = tesseract
            os.environ["TESSDATA_PREFIX"] = tessdata
            os.environ["OMP_THREAD_LIMIT"] = "1"  # 병렬 실행 시 과도한 스레드 방지
            print(f"Tesseract: {tesseract}\n언어 데이터: {tessdata}")
        else:
            print("Tesseract는 있지만 kor/eng 언어 데이터(ASCII 경로)를 찾지 못함 → OCR 건너뜀")
            tesseract = None
    else:
        print("Tesseract 없음 → OCR 대상은 건너뜀")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for tmp in OUT_DIR.glob("*.tmp"):
        tmp.unlink()

    # 자료 목록 만들기 (주차 순 정렬 후 id 부여 → 같은 파일 구성이면 id가 항상 같다)
    excluded, pdfs = [], []
    for f in sorted(SRC_DIR.iterdir(), key=lambda p: p.name):
        if not f.is_file():
            continue
        name = decode_name(f.name)
        if f.suffix.lower() != ".pdf":
            excluded.append((name, f.suffix.lower() or "(확장자 없음)"))
            continue
        week, weeks = infer_week(name)
        pdfs.append((f, name, week, weeks))
    pdfs.sort(key=lambda x: (x[2] is None, x[2] or 0, x[1]))

    records, paths, counter = [], {}, {}
    for f, name, week, weeks in pdfs:
        prefix = f"w{week:02d}" if week is not None else "ref"
        counter[prefix] = counter.get(prefix, 0) + 1
        doc_id = f"{prefix}_{counter[prefix]:02d}"
        records.append({
            "id": doc_id, "file": name, "week": week, "weeks": weeks, "title": make_title(name),
            "pages": 0, "chars": 0, "emptyPages": 0, "garbledPages": 0, "ocr": False,
            "status": "pending", "reason": "", "note": "",
        })
        paths[doc_id] = f

    # 지금 자료 목록에 없는 예전 결과 파일 정리
    valid_ids = {r["id"] for r in records}
    for old in OUT_DIR.glob("*.json"):
        if old.name != "index.json" and old.stem not in valid_ids:
            print(f"예전 결과 삭제: {old.name}")
            old.unlink()

    if args.report_only:
        for r in records:
            if not load_done(r, paths[r["id"]]):
                r["status"] = "pending"
        write_index(records)
        # 보고서의 "Tesseract 사용" 여부는 OCR 결과가 실제로 있는지로 판단 (OCR은 하지 않음)
        write_report(records, excluded, any(r["ocr"] for r in records if r["status"] == "ok"))
        left = sum(1 for r in records if r["status"] == "pending")
        print(f"보고서 → {REPORT_PATH}" + (f"  (결과가 없는 파일 {left}개는 '미처리'로 표시)" if left else ""))
        return

    # 이미 끝난 파일은 건너뛴다
    todo = []
    for r in records:
        if only and r["id"] not in only:
            load_done(r, paths[r["id"]])   # 대상이 아니면 기존 결과만 읽어 둔다 (보고서용)
            continue
        if not (args.force or only) and load_done(r, paths[r["id"]]):
            continue
        todo.append(r)
    print(f"자료 {len(records)}개 중 완료 {len(records) - len(todo)}개 건너뜀 → 이번에 처리할 파일 {len(todo)}개\n")

    prog = Progress(len(todo))
    interrupted = False
    try:
        for r in todo:
            prog.start(r["file"])
            r["status"] = "ok"
            try:
                out = process_pdf(paths[r["id"]], r, tesseract, prog)
                if out is not None:
                    write_json_atomic(OUT_DIR / f"{r['id']}.json", out, separators=(",", ":"))
            except KeyboardInterrupt:
                r["status"] = "pending"
                raise
            except Exception as e:  # 손상된 PDF 등
                r["status"] = "failed"
                r["note"] = f"{type(e).__name__}: {e}"
            prog.finish(r)
            write_index(records)   # 파일 하나 끝날 때마다 목록도 갱신 → 앱에서 바로 쓸 수 있음
    except KeyboardInterrupt:
        interrupted = True
        print("\n\n⏹ 중단했어요. 끝난 파일은 저장돼 있으니, 같은 명령을 다시 실행하면 이어서 처리해요.")

    write_index(records)
    write_report(records, excluded, bool(tesseract))
    left = sum(1 for r in records if r["status"] == "pending")
    print(f"\n{'중간 저장' if interrupted else '완료'} → {OUT_DIR}"
          f"{f'  (남은 파일 {left}개)' if left else ''}\n보고서 → {REPORT_PATH}")
    if interrupted:
        sys.exit(130)


def write_report(records: list[dict], excluded: list[tuple[str, str]], had_tesseract: bool) -> None:
    ok = [r for r in records if r["status"] == "ok"]
    skipped = [r for r in records if r["status"] == "needs_ocr"]
    failed = [r for r in records if r["status"] == "failed"]
    pending = [r for r in records if r["status"] == "pending"]
    total_chars = sum(r["chars"] for r in ok)
    total_pages = sum(r["pages"] for r in ok)
    json_bytes = sum(p.stat().st_size for p in OUT_DIR.glob("*.json") if p.name != "index.json")
    biggest = max(ok, key=lambda r: r["chars"]) if ok else None
    ocr_pages = sum(r["pages"] for r in ok if r["ocr"])
    # 한국어 위주 텍스트는 대략 1토큰 ≈ 1.5~2자 (모델별로 다르므로 대략적 추정)
    tok_lo, tok_hi = int(total_chars / 2), int(total_chars / 1.5)

    L = []
    L.append("# 수업 자료 전처리 결과\n")
    L.append(f"- 생성 시각: {datetime.now():%Y-%m-%d %H:%M}")
    L.append(f"- Tesseract: {'사용함 (이중 OCR: kor / eng+kor)' if had_tesseract else '없음 (OCR 대상 건너뜀)'}")
    L.append(f"- 처리 성공 {len(ok)}개 / OCR 대기 {len(skipped)}개 / 실패 {len(failed)}개 / "
             f"미처리 {len(pending)}개 / 제외 {len(excluded)}개\n")

    L.append("## 파일별 결과\n")
    L.append("| id | 주차 | 제목 | 페이지 | 글자 수 | 빈 쪽 | 원래 깨진 쪽 | OCR | 상태 |")
    L.append("|---|---|---|---:|---:|---:|---:|---|---|")
    status_ko = {"ok": "✅ 성공", "needs_ocr": "⏸ OCR 대기", "failed": "❌ 실패", "pending": "… 미처리"}
    for r in records:
        wk = "·".join(map(str, r["weeks"])) if r["weeks"] else "공통"
        if r["status"] == "needs_ocr":
            ocr = f"필요 · {r['reason']}"
        elif r["ocr"] and r["status"] == "ok":
            ocr = f"{r.get('reason') or 'OCR'} → {r.get('ocrLang', '')}"
        else:
            ocr = "-"
        L.append(f"| {r['id']} | {wk} | {r['title']} | {r['pages']} | {r['chars']:,} | "
                 f"{r['emptyPages']} | {r['garbledPages']} | {ocr} | {status_ko[r['status']]} |")

    if skipped:
        L.append("\n## OCR 대기 목록 (이번 실행에서 건너뜀)\n")
        for reason in sorted({r["reason"] for r in skipped}):
            group = [r for r in skipped if r["reason"] == reason]
            L.append(f"**{reason}** — {len(group)}개, {sum(r['pages'] for r in group)}쪽\n")
            for r in group:
                L.append(f"- `{r['id']}` {r['file']} ({r['pages']}쪽)")
            L.append("")
    if pending:
        L.append("\n## 미처리 (중단됨 — 다시 실행하면 이어서 처리)\n")
        for r in pending:
            L.append(f"- `{r['id']}` {r['file']}")
    if failed:
        L.append("\n## 실패 목록\n")
        for r in failed:
            L.append(f"- `{r['id']}` {r['file']} — {r['note']}")
    L.append("\n> 글자 깨짐: 배포용 PDF가 Ghostscript로 압축되면서 한글이 Type3 비트맵 폰트로 바뀌어 "
             "유니코드 정보가 사라졌다. 텍스트 추출로는 복원할 수 없어 OCR이 필요하다.")
    L.append("> 이중 OCR: OCR한 페이지는 `text`(주 판독)와 `alt`(보조 판독) 두 가지를 저장한다. "
             "kor는 굵은 한글을, eng+kor는 영어 용어를 잘 읽기 때문이다. 글자 수는 주 판독 기준이다.")
    L.append("\n## 제외한 파일\n")
    for name, ext in excluded:
        # 학번처럼 긴 숫자가 든 파일 이름은 개인정보라 보고서(저장소에 올라감)에 적지 않는다
        shown = "(개인 과제 파일 — 학번·이름이 들어 있어 이름 생략)" if re.search(r"\d{6,}", name) else name
        L.append(f"- {shown} ({ext})")

    L.append("\n## 전체 텍스트 크기와 검색 방식 판단\n")
    L.append(f"- 추출된 텍스트(주 판독): **{total_chars:,}자**, {total_pages:,}쪽 (그중 OCR {ocr_pages:,}쪽), "
             f"JSON 합계 {json_bytes/1024/1024:.2f} MB (보조 판독 포함)")
    L.append(f"- 토큰 추정: 약 {tok_lo:,} ~ {tok_hi:,} 토큰 (한국어 1토큰 ≈ 1.5~2자 가정)")
    if biggest:
        L.append(f"- 가장 큰 자료: {biggest['title']} ({biggest['chars']:,}자)")
    L.append(
        "- 판단: 전체를 매 요청마다 프롬프트에 넣으면 비용·지연이 크고, 퀴즈 한 세트에 필요한 근거는 몇 페이지면 충분하다. "
        "따라서 **① 주차/자료로 범위를 좁히고 → ② 페이지 단위 청크를 BM25로 검색해 상위 몇 개(약 3~6천 자)만 보내는 방식**이 적합하다. "
        "자료 JSON은 선택된 것만 브라우저가 필요할 때 불러오므로 첫 화면 로딩도 가볍다."
    )

    L.append("\n## Tesseract 설치 방법 (Windows)\n")
    L.append("1. `winget install --id UB-Mannheim.TesseractOCR -e` — 무인 설치는 영어 데이터만 들어간다.")
    L.append("2. 한국어 데이터를 **한글이 없는 경로**에 받는다 (Tesseract는 한글 경로의 언어 파일을 못 연다, 관리자 권한 불필요):")
    L.append("   ```powershell")
    L.append("   $d = \"$env:LOCALAPPDATA\\StudyMood\\tessdata\"; New-Item -ItemType Directory -Force $d")
    L.append("   Copy-Item \"C:\\Program Files\\Tesseract-OCR\\tessdata\\eng.traineddata\" $d")
    L.append("   Invoke-WebRequest https://github.com/tesseract-ocr/tessdata/raw/main/kor.traineddata -OutFile \"$d\\kor.traineddata\"")
    L.append("   ```")
    L.append("3. 프로젝트 루트에서 `.venv\\Scripts\\python analysis\\preprocess.py`를 실행한다. "
             "(Tesseract와 언어 데이터 경로는 자동으로 찾고, 끝난 파일은 건너뛴다)")

    REPORT_PATH.write_text("\n".join(L) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
