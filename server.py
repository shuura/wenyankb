# -*- coding: utf-8 -*-
"""Awesome Deploy 静态托管服务（只读、非 root、零外部依赖，提供 /healthz 与 WASM MIME 支持）。"""
from __future__ import annotations

import mimetypes
import os
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

APP_DIR = Path(__file__).resolve().parent
PORT = int(os.getenv("PORT", "8080"))

ALLOWED_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
    "/local-db.js": ("local-db.js", "application/javascript; charset=utf-8"),
    "/vendor/sql-wasm.js": ("vendor/sql-wasm.js", "application/javascript; charset=utf-8"),
    "/vendor/sql-wasm.wasm": ("vendor/sql-wasm.wasm", "application/wasm"),
}

mimetypes.add_type("application/wasm", ".wasm")


class StaticHandler(BaseHTTPRequestHandler):
    def _serve(self, head_only: bool) -> None:
        path = urlsplit(self.path).path or "/"
        if path == "/healthz":
            payload = b"ok"
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if not head_only:
                self.wfile.write(payload)
            return

        spec = ALLOWED_FILES.get(path)
        if not spec:
            self.send_error(HTTPStatus.NOT_FOUND)
            return

        rel, ctype = spec
        target = APP_DIR / rel
        if not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND)
            return

        data = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        cache_hdr = "public, max-age=86400" if path.startswith("/vendor/") else "no-cache"
        self.send_header("Cache-Control", cache_hdr)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if not head_only:
            self.wfile.write(data)

    def do_GET(self) -> None:
        self._serve(head_only=False)

    def do_HEAD(self) -> None:
        self._serve(head_only=True)


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", PORT), StaticHandler)
    print(f"[wenyan-static] listening on 0.0.0.0:{PORT}")
    server.serve_forever()
