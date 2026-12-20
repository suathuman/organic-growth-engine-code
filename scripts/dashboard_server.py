#!/usr/bin/env python3
"""Loopback-only static server for the OGE progress dashboard (no cache). Port 55480."""
import http.server, functools, sys
from pathlib import Path
ROOT = Path(__file__).resolve().parent.parent / 'ops' / 'dashboard'
class H(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store'); super().end_headers()
    def log_message(self, *a): pass
port = int(sys.argv[1]) if len(sys.argv) > 1 else 55480
http.server.ThreadingHTTPServer(('127.0.0.1', port), functools.partial(H, directory=str(ROOT))).serve_forever()
