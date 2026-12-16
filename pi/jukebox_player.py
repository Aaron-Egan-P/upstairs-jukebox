#!/usr/bin/env python3
"""Upstairs Jukebox player for the Raspberry Pi.

Polls the Cloudflare Worker, plays whatever it says with mpv (yt-dlp does
the YouTube part), and reports back position / finished / resolved titles.
Only ever makes outbound HTTPS requests, so guest Wi-Fi isolation is fine.

Config comes from environment variables (see /etc/jukebox.env):
  JUKEBOX_URL    https://upstairs-jukebox.<you>.workers.dev
  PLAYER_TOKEN   same value as the Worker's PLAYER_TOKEN secret
  AUDIO_DEVICE   optional mpv audio device, e.g. alsa/plughw:CARD=Headphones,DEV=0
  POLL_SECONDS   optional, default 3
  YTDLP          optional path to yt-dlp, default /opt/jukebox/venv/bin/yt-dlp
"""

import json
import os
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

URL = os.environ.get("JUKEBOX_URL", "").rstrip("/")
TOKEN = os.environ.get("PLAYER_TOKEN", "")
AUDIO_DEVICE = os.environ.get("AUDIO_DEVICE", "").strip()
POLL = float(os.environ.get("POLL_SECONDS", "3"))
YTDLP = os.environ.get("YTDLP", "/opt/jukebox/venv/bin/yt-dlp")
SOCK = "/tmp/jukebox-mpv.sock"

if not URL or not TOKEN:
    sys.exit("JUKEBOX_URL and PLAYER_TOKEN must be set (see /etc/jukebox.env)")


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


# ---------------- mpv control ----------------

class Mpv:
    def __init__(self):
        self.proc = None
        self.key = ""
        self.kind = None
        self.started = 0.0
        self.volume = None
        self.paused = None
        self._rid = 0

    def running(self):
        return self.proc is not None and self.proc.poll() is None

    def start(self, key, kind, src, volume, paused):
        self.stop()
        args = [
            "mpv", "--no-video", "--no-terminal", "--really-quiet",
            f"--input-ipc-server={SOCK}",
            f"--volume={volume}",
            "--volume-max=100",
            "--ytdl-format=bestaudio/best",
            f"--script-opts=ytdl_hook-ytdl_path={YTDLP}",
            "--cache=yes", "--demuxer-max-bytes=50MiB",
            "--network-timeout=20",
        ]
        if paused:
            args.append("--pause")
        if AUDIO_DEVICE:
            args.append(f"--audio-device={AUDIO_DEVICE}")
        args.append(src)
        log("play", kind, src)
        self.proc = subprocess.Popen(args, stdin=subprocess.DEVNULL)
        self.key, self.kind = key, kind
        self.started = time.time()
        self.volume, self.paused = volume, paused

    def stop(self):
        if self.running():
            self.proc.terminate()
            try:
                self.proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.proc = None
        self.key, self.kind = "", None

    def ipc(self, *command):
        """Send one IPC command, return its data (or None)."""
        if not self.running():
            return None
        self._rid += 1
        rid = self._rid
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                s.settimeout(0.6)
                s.connect(SOCK)
                s.sendall((json.dumps({"command": list(command), "request_id": rid}) + "\n").encode())
                buf = b""
                while True:
                    chunk = s.recv(4096)
                    if not chunk:
                        return None
                    buf += chunk
                    while b"\n" in buf:
                        line, buf = buf.split(b"\n", 1)
                        try:
                            msg = json.loads(line)
                        except ValueError:
                            continue
                        if msg.get("request_id") == rid:
                            return msg.get("data") if msg.get("error") == "success" else None
        except OSError:
            return None

    def apply(self, volume, paused):
        if not self.running():
            return
        if volume != self.volume:
            self.ipc("set_property", "volume", volume)
            self.volume = volume
        if paused != self.paused:
            self.ipc("set_property", "pause", bool(paused))
            self.paused = paused


# ---------------- talking to the Worker ----------------

def poll(report):
    req = urllib.request.Request(
        URL + "/api/player/poll",
        data=json.dumps(report).encode(),
        headers={
            "content-type": "application/json",
            "authorization": f"Bearer {TOKEN}",
            "user-agent": "upstairs-jukebox-pi/1.0",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())


def resolve_search(query):
    """Turn 'ytsearch1:some song' into (url, id, title, channel) with yt-dlp."""
    try:
        out = subprocess.run(
            [YTDLP, "--no-warnings", "--flat-playlist", "--print", "%(id)s\t%(title)s\t%(channel)s", query],
            capture_output=True, text=True, timeout=40,
        ).stdout.strip().splitlines()
    except (subprocess.TimeoutExpired, OSError) as e:
        log("search failed:", e)
        return None
    if not out:
        return None
    parts = (out[0].split("\t") + ["", "", ""])[:3]
    vid, title, channel = parts
    if not vid:
        return None
    return f"https://www.youtube.com/watch?v={vid}", vid, title, channel


# ---------------- main loop ----------------

def main():
    mpv = Mpv()
    stop = {"now": False}

    def shutdown(*_):
        stop["now"] = True

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    finished_key = None       # track key that ended and needs reporting
    meta = {}                 # resolved title/artist/ytid to report for current track
    radio_retry_at = 0.0
    backoff = POLL

    while not stop["now"]:
        # Did mpv exit on its own?
        if mpv.key and not mpv.running():
            if mpv.kind == "track":
                finished_key = mpv.key
                log("finished", mpv.key)
            else:
                log("radio stream dropped, retrying shortly")
                radio_retry_at = time.time() + 5
            mpv.proc = None
            mpv.key, mpv.kind = "", None

        report = {"key": finished_key or mpv.key, "finished": bool(finished_key)}
        if mpv.running():
            pos = mpv.ipc("get_property", "time-pos")
            dur = mpv.ipc("get_property", "duration")
            if isinstance(pos, (int, float)):
                report["pos"] = round(pos, 1)
            if isinstance(dur, (int, float)):
                report["dur"] = round(dur, 1)
            if mpv.kind == "track":
                if meta:
                    report.update(meta)
                else:
                    t = mpv.ipc("get_property", "media-title")
                    if t and time.time() - mpv.started > 4:
                        report["title"] = t

        try:
            want = poll(report)
            backoff = POLL
        except (urllib.error.URLError, OSError, ValueError) as e:
            log("poll failed:", e)
            time.sleep(backoff)
            backoff = min(backoff * 2, 30)
            continue

        finished_key = None
        volume = int(want.get("volume", 60))
        paused = bool(want.get("paused"))
        key = want.get("key") or ""

        if key != mpv.key:
            if not key:
                if mpv.running():
                    log("stop")
                mpv.stop()
                meta = {}
            elif want.get("kind") == "radio" and time.time() < radio_retry_at:
                pass
            else:
                src = want["src"]
                meta = {}
                if want.get("kind") == "track" and src.startswith("ytsearch"):
                    found = resolve_search(src)
                    if not found:
                        log("no result for", src)
                        finished_key = key  # tell the server to move on
                        continue
                    src, vid, title, channel = found
                    meta = {"ytid": vid, "title": title, "artist": channel}
                mpv.start(key, want.get("kind"), src, volume, paused)
                time.sleep(1)
                continue
        else:
            mpv.apply(volume, paused)

        time.sleep(POLL)

    mpv.stop()
    log("player stopped")


if __name__ == "__main__":
    main()
