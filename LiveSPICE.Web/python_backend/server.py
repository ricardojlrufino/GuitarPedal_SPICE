#!/usr/bin/env python3
"""LiveSPICE Web — Python backend.

Serves the web app (the built AppBundle) and exposes the *native* .NET engine
(ProcessWav/process-wav.dll) at /api/process, so the browser can compare its own
WebAssembly solver with the native one. Standard library only.

  GET  /api/status   -> {"native": true, "dotnet": "...", "engine": "..."}
  POST /api/process  -> NDJSON stream: {"type":"progress","fraction":f} ... {"type":"done",...}
       body: {"xml": "<schx text>", "options": {...}, "input": "<base64 float32 LE mono>"}
"""
import argparse
import base64
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.dirname(HERE)
REPO = os.path.dirname(WEB)
DEFAULT_ROOT = os.path.join(WEB, "bin", "Release", "net8.0", "browser-wasm", "AppBundle")
DEFAULT_DLL = os.path.join(REPO, "ProcessWav", "bin", "Release", "net8.0", "process-wav.dll")
MAX_BODY = 512 * 1024 * 1024


def find_dotnet():
    for cand in (os.environ.get("DOTNET"), os.path.expanduser("~/dotnet/dotnet"), shutil.which("dotnet")):
        if cand and os.path.exists(cand):
            return cand
    return None


def write_wav_f32(path, samples_le, rate):
    n = len(samples_le)
    with open(path, "wb") as f:
        f.write(b"RIFF" + struct.pack("<I", 36 + n) + b"WAVE")
        f.write(b"fmt " + struct.pack("<IHHIIHH", 16, 3, 1, rate, rate * 4, 4, 32))
        f.write(b"data" + struct.pack("<I", n))
        f.write(samples_le)


def read_wav_f32_data(path):
    with open(path, "rb") as f:
        b = f.read()
    pos, fmt = 12, None
    while pos + 8 <= len(b):
        cid, size = b[pos:pos + 4], struct.unpack("<I", b[pos + 4:pos + 8])[0]
        if cid == b"fmt ":
            fmt = struct.unpack("<HHIIHH", b[pos + 8:pos + 24])
        elif cid == b"data":
            if fmt is None or fmt[0] != 3 or fmt[5] != 32:
                raise ValueError("unexpected WAV format from engine")
            return b[pos + 8:pos + 8 + size]
        pos += 8 + size + (size & 1)
    raise ValueError("no data chunk in engine output")


class Handler(SimpleHTTPRequestHandler):
    dotnet = None
    dll = None

    def log_message(self, fmt, *args):
        if "/api/" in str(args[0] if args else ""):
            sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _json(self, code, obj):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.split("?")[0] == "/api/status":
            return self._json(200, {"native": True, "dotnet": self.dotnet, "engine": self.dll})
        return super().do_GET()

    def do_POST(self):
        if self.path.split("?")[0] != "/api/process":
            return self._json(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_BODY:
                return self._json(413, {"error": "bad body size"})
            req = json.loads(self.rfile.read(length))
            xml, opt, raw = req["xml"], req["options"], base64.b64decode(req["input"])
            int(opt["sampleRate"]), int(opt["oversample"]), int(opt["iterations"])
            float(opt["gainInDb"]), float(opt["gainOutDb"])
            pots = {str(k): float(v) for k, v in opt.get("pots", {}).items()}
            switches = {str(k): int(v) for k, v in opt.get("switches", {}).items()}
        except (KeyError, ValueError, TypeError) as e:
            return self._json(400, {"error": "bad request: %s" % e})

        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()

        def emit(obj):
            self.wfile.write(json.dumps(obj).encode() + b"\n")
            self.wfile.flush()

        with tempfile.TemporaryDirectory(prefix="livespice-") as tmp:
            wav_in, schx, wav_out, stats = (os.path.join(tmp, n) for n in ("in.wav", "circuit.schx", "out.wav", "stats.json"))
            with open(schx, "w", encoding="utf-8") as f:
                f.write(xml)
            write_wav_f32(wav_in, raw, int(opt["sampleRate"]))
            cmd = [self.dotnet, self.dll, wav_in, schx, wav_out, "--float", "--progress", "--stats-json", stats,
                   "--oversample", str(int(opt["oversample"])), "--iterations", str(int(opt["iterations"])),
                   "--gain-in", repr(float(opt["gainInDb"])), "--gain-out", repr(float(opt["gainOutDb"]))]
            for k, v in pots.items():
                cmd += ["--pot", "%s=%r" % (k, v)]
            for k, v in switches.items():
                cmd += ["--switch", "%s=%d" % (k, v)]
            proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
            errors = []
            try:
                for line in proc.stderr:
                    if line.startswith("PROGRESS "):
                        emit({"type": "progress", "fraction": float(line.split()[1])})
                    elif line.strip():
                        errors.append(line.strip())
                code = proc.wait()
                if code != 0:
                    return emit({"type": "error", "message": "\n".join(errors) or "engine exited with code %d" % code})
                out = read_wav_f32_data(wav_out)
                with open(stats) as f:
                    st = json.load(f)
                emit({"type": "done", "stats": st, "output": base64.b64encode(out).decode()})
            except (BrokenPipeError, ConnectionResetError):
                proc.kill()           # client cancelled
            finally:
                if proc.poll() is None:
                    proc.kill()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8080)
    ap.add_argument("--host", default="127.0.0.1", help="bind address (default: localhost only)")
    ap.add_argument("--root", default=DEFAULT_ROOT, help="directory with the built web app (AppBundle)")
    ap.add_argument("--engine", default=DEFAULT_DLL, help="path to process-wav.dll")
    a = ap.parse_args()

    dotnet = find_dotnet()
    if not dotnet:
        sys.exit("dotnet not found (set DOTNET=/path/to/dotnet)")
    if not os.path.exists(a.engine):
        sys.exit("engine not built: %s  (run ./run.sh)" % a.engine)
    if not os.path.isdir(a.root):
        sys.exit("web app not built: %s  (run ../build.sh)" % a.root)

    Handler.dotnet, Handler.dll = dotnet, a.engine
    handler = lambda *args, **kw: Handler(*args, directory=a.root, **kw)
    srv = ThreadingHTTPServer((a.host, a.port), handler)
    print("LiveSPICE Web + native engine\n  web:    http://%s:%d/\n  dotnet: %s\n  engine: %s" % (a.host, a.port, dotnet, a.engine))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
