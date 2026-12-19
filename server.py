#!/usr/bin/env python3
"""Local server for Valve trainer.

Serves the web app on http://localhost:8650 and turns PDFs / photos of sheet
music into MusicXML with Audiveris (bundled in tools/Audiveris.app). Works
fully offline.
"""
import http.server
import json
import re
import shutil
import socketserver
import subprocess
import tempfile
import threading
import urllib.parse
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PORT = 8650
AUDIVERIS_CANDIDATES = [
    ROOT / "tools/Audiveris.app/Contents/MacOS/Audiveris",
    Path("/Applications/Audiveris.app/Contents/MacOS/Audiveris"),
]
MAX_UPLOAD = 80 * 1024 * 1024
VECTOR_PY = ROOT / "tools" / "venv" / "bin" / "python"
ALLOWED = {".pdf", ".png", ".jpg", ".jpeg", ".tif", ".tiff"}


def audiveris():
    for p in AUDIVERIS_CANDIDATES:
        if p.exists():
            return str(p)
    return shutil.which("audiveris")


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, fmt, *args):
        if "/api/" in (self.path or ""):
            super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/api/status"):
            return self.json(200, {"omr": bool(audiveris())})
        if m := re.fullmatch(r"/api/omr/([0-9a-f]{32})(/result)?", urllib.parse.urlparse(self.path).path):
            return self.omr_status(m.group(1), bool(m.group(2)))
        # keep the bundled tools out of the web root
        if self.path.startswith("/tools"):
            return self.send_error(404)
        return super().do_GET()

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        if url.path != "/api/omr":
            return self.send_error(404)
        exe = audiveris()
        if not exe:
            return self.json(500, {"error": "Audiveris (the PDF reader) is not installed. See README.md."})
        name = urllib.parse.parse_qs(url.query).get("name", ["score.pdf"])[0]
        ext = Path(name).suffix.lower()
        if ext not in ALLOWED:
            return self.json(400, {"error": f"Can't read {ext} files. Use PDF, PNG or JPG."})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_UPLOAD:
            return self.json(400, {"error": "The file is empty or too large."})
        data = self.rfile.read(length)
        job = OmrJob(exe, data, ext)
        JOBS[job.id] = job
        job.start()
        return self.json(200, {"job": job.id})

    def omr_status(self, job_id, result):
        job = JOBS.get(job_id)
        if not job:
            return self.json(404, {"error": "That reading job is gone. Try the upload again."})
        if not result:
            return self.json(200, job.status())
        if job.state != "done":
            return self.json(409, {"error": "Not finished yet."})
        body = job.result
        self.send_response(200)
        self.send_header("Content-Type", "application/vnd.recordare.musicxml")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Movements", str(job.movements))
        self.send_header("X-Format", job.format)
        self.send_header("X-Reader", job.reader)
        self.send_header("X-Summary", json.dumps(job.summary, ensure_ascii=True))
        self.end_headers()
        self.wfile.write(body)
        JOBS.pop(job_id, None)


JOBS = {}
RE_SHEETS = re.compile(r"(\d+) sheets? in ")
RE_LOADED = re.compile(r"Loaded image #(\d+)")
RE_MEASURES = re.compile(r"\[\w+#(\d+)\].*raw measures")
RE_STORED = re.compile(r"Stored /sheet#(\d+)/sheet#\d+\.xml")


class OmrJob(threading.Thread):
    """Runs Audiveris in the background and follows its log to report progress."""

    def __init__(self, exe, data, ext):
        super().__init__(daemon=True)
        self.id = uuid.uuid4().hex
        self.exe, self.data, self.ext = exe, data, ext
        self.state, self.error, self.result, self.movements = "running", None, None, 1
        self.format, self.reader, self.summary = "mxl", "omr", {}
        self.pages, self.page, self.progress, self.stage = 0, 0, 0.02, "Starting the PDF reader…"

    def status(self):
        return {"state": self.state, "progress": round(self.progress, 3), "page": self.page,
                "pages": self.pages, "stage": self.stage, "error": self.error}

    def set(self, progress, stage):
        self.progress = max(self.progress, min(progress, 0.99))
        self.stage = stage

    def run(self):
        try:
            with tempfile.TemporaryDirectory(prefix="valve-omr-") as tmp:
                src = Path(tmp) / ("score" + self.ext)
                src.write_bytes(self.data)
                if self.ext == ".pdf" and self.read_vector(src, Path(tmp) / "vector.musicxml"):
                    return
                out = Path(tmp) / "out"
                out.mkdir()
                cmd = [self.exe, "-batch", "-export", "-output", str(out), "--", str(src)]
                proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
                tail = []
                timer = threading.Timer(900, proc.kill)
                timer.start()
                for line in proc.stdout:
                    tail = (tail + [line])[-40:]
                    self.follow(line)
                proc.wait()
                timer.cancel()
                mxls = sorted(out.rglob("*.mxl"))
                if not mxls:
                    print("".join(tail))
                    self.state = "error"
                    self.error = ("Audiveris could not find any music in that file. Clean, printed sheet music "
                                  "works best (not handwriting or blurry photos).")
                    return
                self.result = mxls[0].read_bytes()
                self.movements = len(mxls)
                self.progress, self.stage, self.state = 1.0, "Done", "done"
        except Exception as e:  # noqa: BLE001
            self.state, self.error = "error", f"The PDF reader failed: {e}"

    def read_vector(self, src, dst):
        """PDFs exported from notation software: read the notes straight from the PDF (exact)."""
        if not VECTOR_PY.exists():
            return False
        self.set(0.1, "Reading the notes directly from the PDF…")
        try:
            proc = subprocess.run([str(VECTOR_PY), str(ROOT / "tools" / "vecread.py"), str(src), str(dst)],
                                  capture_output=True, text=True, timeout=300)
        except subprocess.TimeoutExpired:
            return False
        if proc.returncode != 0 or not dst.exists():
            if proc.returncode != 2:
                print("vector reader failed, falling back to Audiveris:\n", proc.stderr[-1500:])
            self.set(0.03, "This PDF is a scan: using the image reader…")
            return False
        try:
            self.summary = json.loads(proc.stdout.strip().splitlines()[-1])
        except Exception:  # noqa: BLE001
            self.summary = {}
        self.result = dst.read_bytes()
        self.format, self.reader = "musicxml", "vector"
        self.progress, self.stage, self.state = 1.0, "Done", "done"
        return True

    def follow(self, line):
        n = self.pages or 1
        if m := RE_SHEETS.search(line):
            self.pages = int(m.group(1))
            self.set(0.04, f"Found {self.pages} page{'s' if self.pages != 1 else ''}")
        elif m := RE_LOADED.search(line):
            k = int(m.group(1))
            self.page = k
            self.set(0.05 + 0.88 * (k - 1) / n, f"Reading page {k} of {n}…")
        elif m := RE_MEASURES.search(line):
            k = int(m.group(1))
            self.set(0.05 + 0.88 * (k - 0.5) / n, f"Reading page {k} of {n}: finding the notes…")
        elif m := RE_STORED.search(line):
            k = int(m.group(1))
            self.set(0.05 + 0.88 * k / n, f"Page {k} of {n} done")
        elif self.pages and self.page == self.pages and "export" in line.lower():
            self.set(0.95, "Putting the pages together…")


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    with Server(("127.0.0.1", PORT), Handler) as httpd:
        print(f"Valve trainer running on http://localhost:{PORT}  (Ctrl+C to stop)")
        print("PDF reading:", "ready" if audiveris() else "not installed")
        httpd.serve_forever()
