"""
serve.py — StudyMood 로컬 서버 (start-local.bat가 실행한다)

왜 서버가 필요한가: index.html을 더블클릭(file://)하면 브라우저가 ES 모듈과 웹캠을 막는다.
python -m http.server 대신 이 파일을 쓰는 이유:
  1. 서버가 실제로 열린 "다음에" 브라우저를 연다 (먼저 열면 '사이트에 연결할 수 없음'이 뜸)
  2. 8000번이 사용 중이면 8001, 8002 … 빈 포트를 찾는다
  3. 127.0.0.1에만 열어 방화벽 창이 뜨지 않고, 같은 네트워크의 다른 기기에서 접근할 수 없다
  4. 캐시 금지 헤더(no-store)를 보내 고친 JS가 바로 반영된다 (예전 JS가 남는 문제 방지)
  5. Windows 레지스트리 설정과 상관없이 .js를 JavaScript로 보낸다 (text/plain이면 모듈이 막힘)

사용: python serve.py [포트]      종료: 이 창을 닫거나 Ctrl+C
"""
import http.server
import os
import socket
import sys
import threading
import webbrowser

HOST = "127.0.0.1"
FIRST_PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000

MIME = {
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".wasm": "application/wasm",
    ".html": "text/html",
    ".svg": "image/svg+xml",
    ".md": "text/plain; charset=utf-8",
}


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, **MIME}

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt, *args):
        # 요청마다 줄이 쌓이면 오류가 묻히므로 4xx·5xx만 보여 준다
        if len(args) >= 2 and str(args[1])[:1] in "45":
            sys.stderr.write("  [%s] %s\n" % (args[1], args[0]))


def free_port(start):
    for port in range(start, start + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind((HOST, port))
                return port
            except OSError:
                continue
    raise SystemExit(f"빈 포트를 찾지 못했어요 ({start}~{start + 19}). 다른 서버 창을 닫고 다시 실행해 주세요.")


def main():
    root = os.path.dirname(os.path.abspath(__file__))
    os.chdir(root)
    if not os.path.exists(os.path.join(root, "index.html")):
        raise SystemExit(f"index.html이 없어요: {root}")
    port = free_port(FIRST_PORT)
    server = http.server.ThreadingHTTPServer((HOST, port), Handler)   # 여기서 이미 연결을 받을 준비가 됨
    url = f"http://{HOST}:{port}/index.html"
    print()
    print(f"  표정 코치(StudyMood) 실행 중:  {url}")
    if port != FIRST_PORT:
        print(f"  ({FIRST_PORT}번 포트가 사용 중이라 {port}번으로 열었어요)")
    print("  디버그 모드:                  " + url + "?debug=1")
    print("  끝내려면 이 창을 닫거나 Ctrl+C를 누르세요.")
    print()
    threading.Timer(0.3, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n  서버를 멈췄어요.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
