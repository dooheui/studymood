"""
tools/bump_version.py — 빌드 번호 올리기 (배포 전에 실행, D7-4)

index.html의 <!-- build:start --> ~ <!-- build:end --> 사이를 새로 만든다:
  - <meta name="app-build">           : 페이지의 빌드 번호
  - css/style.css?v=빌드
  - <script type="importmap">          : js/ 안의 모든 모듈 → js/모듈.js?v=빌드
  - <script type="module" src="js/main.js?v=빌드">

왜 import map인가: main.js에만 ?v=를 붙이면 main.js가 불러오는 config.js·emotion.js 같은 하위 모듈은
예전 캐시가 그대로 쓰인다. import map은 모든 모듈 주소를 한 번에 바꿔 주고, 빌드 도구 없이 GitHub Pages에서 동작한다.
새 JS 파일을 만든 뒤 이 스크립트를 깜빡해도 앱은 동작한다(그 파일만 ?v 없이 불러옴).

사용:  python tools/bump_version.py           → 지금 시각(YYYYMMDD-HHMM)
       python tools/bump_version.py 1.2.0     → 원하는 이름
"""
import datetime
import json
import pathlib
import re
import sys

root = pathlib.Path(__file__).resolve().parent.parent
index = root / "index.html"
build = sys.argv[1] if len(sys.argv) > 1 else datetime.datetime.now().strftime("%Y%m%d-%H%M")
if not re.fullmatch(r"[\w.\-]+", build):
    raise SystemExit("빌드 번호에는 영문·숫자·._- 만 쓸 수 있어요.")

modules = sorted(p.name for p in (root / "js").glob("*.js"))
imports = {f"./js/{m}": f"./js/{m}?v={build}" for m in modules}
importmap = json.dumps({"imports": imports}, ensure_ascii=False, indent=2).replace("\n", "\n    ")
block = f"""<!-- build:start (tools/bump_version.py가 만든다 — 손으로 고치지 말 것) -->
    <meta name="app-build" content="{build}" />
    <link rel="stylesheet" href="css/style.css?v={build}" />
    <script type="importmap">
    {importmap}
    </script>
    <script type="module" src="js/main.js?v={build}"></script>
    <!-- build:end -->"""

html = index.read_text(encoding="utf-8")
new, n = re.subn(r"<!-- build:start.*?<!-- build:end -->", lambda _: block, html, flags=re.S)
if n != 1:
    raise SystemExit("index.html에서 <!-- build:start --> ~ <!-- build:end --> 표시를 찾지 못했어요.")
index.write_text(new, encoding="utf-8", newline="\n")
print(f"빌드 {build}: 모듈 {len(modules)}개에 ?v={build}를 붙였어요.")
