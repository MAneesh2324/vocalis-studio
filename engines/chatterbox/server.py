"""Local helper for the Chatterbox voice engine (Resemble AI, MIT licence).

Runs on 127.0.0.1 only. The Node app starts it and talks to it over HTTP.
Requests are handled one at a time (the models are not thread-safe and share the GPU).

POST /tts   {"units": [{"text": "...", "pause_ms": 300}], "out": "/abs/path.wav",
             "model": "expressive|turbo|multilingual", "language": "en", "ref": "/abs/ref.wav" | null,
             "exaggeration": 0.5, "cfg": 0.5, "temperature": 0.8}
GET  /health
"""
import gc
import json
import os
import sys
import time
import traceback
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")  # must be set before torch is imported

import numpy as np
import soundfile as sf
import torch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import qa  # noqa: E402  shared seeds, quality checks and retakes

PORT = int(os.environ.get("CHATTERBOX_PORT", "5174"))
DEVICE = "mps" if torch.backends.mps.is_available() else ("cuda" if torch.cuda.is_available() else "cpu")


state = {"status": "idle", "loaded": None, "error": None, "loading": None}
models = {}       # name -> model (only one kept in memory at a time, 16 GB Macs can't hold all three)
cond_cache = {}   # (model, ref, mtime) -> Conditionals
LOCK = threading.Lock()  # health checks run in parallel; model work runs one at a time
default_conds = {}  # model -> built-in voice


def log(*a):
    print("[chatterbox]", *a, file=sys.stderr, flush=True)


def get_model(name):
    if name in models:
        return models[name]
    # Free the previous model first.
    for k in list(models):
        del models[k]
    cond_cache.clear()
    default_conds.clear()
    gc.collect()
    if DEVICE == "mps":
        torch.mps.empty_cache()
    state.update(status="loading", loading=name)
    log(f"loading {name} model (first time downloads the weights)…")
    t = time.time()
    if name == "turbo":
        from chatterbox.tts_turbo import ChatterboxTurboTTS as M
    elif name == "multilingual":
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS as M
    else:
        from chatterbox.tts import ChatterboxTTS as M
    # Measured on an M1 Pro: Turbo is fastest on the GPU (~2x real time); the original
    # Expressive/Multilingual models run ~2.5x faster on CPU than on MPS.
    dev = os.environ.get("CHATTERBOX_DEVICE") or (DEVICE if name == "turbo" or DEVICE == "cuda" else "cpu")
    m = M.from_pretrained(device=dev)
    models[name] = m
    default_conds[name] = m.conds
    state.update(status="ready", loaded=name, loading=None, error=None)
    log(f"{name} ready in {time.time() - t:.0f}s")
    return m


def trim(x, sr, thr=0.01):
    idx = np.where(np.abs(x) > thr)[0]
    if not len(idx):
        return x
    a = max(0, idx[0] - int(0.03 * sr))
    b = min(len(x), idx[-1] + int(0.08 * sr))
    return x[a:b]


# ---- Voiceprints: a small speaker-recognition network (shipped with Chatterbox) turns any clip into a
# 256-number fingerprint. Same voice → high cosine similarity. Used to score takes, average identity
# across all of a user's recordings, and catch generated sentences that drift away from the voice.
_ve = {}


def voice_encoder():
    if "ve" not in _ve:
        from huggingface_hub import hf_hub_download
        from safetensors.torch import load_file
        from chatterbox.models.voice_encoder import VoiceEncoder
        ve = VoiceEncoder()
        ve.load_state_dict(load_file(hf_hub_download("ResembleAI/chatterbox", "ve.safetensors")))
        _ve["ve"] = ve.to("cpu").eval()
    return _ve["ve"]


def load16k(path_or_wav, sr=None):
    import librosa
    if isinstance(path_or_wav, str):
        y, _ = librosa.load(path_or_wav, sr=16000, mono=True)
        return y
    return librosa.resample(np.asarray(path_or_wav, dtype=np.float32), orig_sr=sr, target_sr=16000) if sr != 16000 else path_or_wav


def embed(wavs, sr=None):
    """L2-normalised voiceprints for a list of file paths or arrays (arrays need sr)."""
    ys = [load16k(w, sr) for w in wavs]
    ys = [y if len(y) > 8000 else np.pad(y, (0, 8000 - len(y))) for y in ys]
    return voice_encoder().embeds_from_wavs(ys, 16000)


def speaker_embed(paths):
    e = embed(paths).mean(axis=0)
    return e / np.linalg.norm(e)


def analyze(path):
    """Recording quality for a take: how loud, how noisy, clipped or not, how much actual speech."""
    import librosa
    y, sr = librosa.load(path, sr=16000, mono=True)
    if not len(y):
        return {"duration": 0}
    f = 320  # 20 ms frames
    fr = y[: len(y) // f * f].reshape(-1, f)
    rms = 20 * np.log10(np.sqrt(np.mean(fr ** 2, axis=1)) + 1e-9)
    noise = float(np.percentile(rms, 10))
    speech_frames = rms > max(noise + 12, -45)
    speech_lvl = float(np.percentile(rms[speech_frames], 70)) if speech_frames.any() else noise
    peak = float(20 * np.log10(np.max(np.abs(y)) + 1e-9))
    clip = float(np.mean(np.abs(y) > 0.985) * 100)
    out = {"duration": round(len(y) / sr, 2), "speech_sec": round(float(speech_frames.mean() * len(y) / sr), 2),
           "noise_db": round(noise, 1), "speech_db": round(speech_lvl, 1), "snr_db": round(speech_lvl - noise, 1),
           "peak_db": round(peak, 1), "clip_pct": round(clip, 3)}
    out["embed"] = embed([y], 16000)[0].round(5).tolist() if out["speech_sec"] > 1.0 else None
    return out


def set_conds(m, name, ref, exaggeration, ref_all=None):
    """Point the model at a voice. Built-in voice when ref is None; otherwise a cached clone of ref."""
    if not ref:
        m.conds = default_conds[name]
        return
    key = (name, ref, os.path.getmtime(ref), tuple(ref_all or ()))
    if key not in cond_cache:
        if name == "turbo":
            m.prepare_conditionals(ref, exaggeration=exaggeration, norm_loudness=True)
        else:
            m.prepare_conditionals(ref, exaggeration=exaggeration)
        if ref_all and len(ref_all) > 1:
            # Identity from ALL the user's takes, not just the one reference clip: more stable voice.
            spk = torch.from_numpy(speaker_embed(ref_all)).float().view(1, -1)
            m.conds.t3.speaker_emb = spk.to(m.conds.t3.speaker_emb.device, m.conds.t3.speaker_emb.dtype)
        cond_cache[key] = m.conds
    m.conds = cond_cache[key]


def synth(req):
    name = req.get("model") or "expressive"
    lang = (req.get("language") or "en").lower()
    if lang != "en" and name != "multilingual":
        name = "multilingual"
    m = get_model(name)
    ex = float(req.get("exaggeration", 0.5))
    cfg = float(req.get("cfg", 0.5))
    temp = float(req.get("temperature", 0.8))
    ref = req.get("ref") or None
    ref_all = req.get("ref_all") or None
    set_conds(m, name, ref, ex, ref_all)
    sr = m.sr

    def gen(text):
        with torch.inference_mode():
            if name == "turbo":
                wav = m.generate(text, temperature=temp)
            elif name == "multilingual":
                wav = m.generate(text, language_id=lang, exaggeration=ex, cfg_weight=cfg, temperature=temp)
            else:
                wav = m.generate(text, exaggeration=ex, cfg_weight=cfg, temperature=temp)
        return wav.squeeze(0).cpu().numpy().astype(np.float32)

    units = [u for u in req["units"] if u["text"].strip()]
    target = speaker_embed(ref_all or [ref]) if ref and req.get("check_voice", True) else None
    sim_fn = (lambda x: float(embed([x], sr)[0] @ target)) if target is not None else None
    audio, segs, report = qa.render(units, gen, sr, int(req.get("seed", 1234)), retries=int(req.get("retries", 2)), sim_fn=sim_fn)
    sf.write(req["out"], audio, sr, subtype="PCM_16")
    return {"ok": True, "sr": sr, "seconds": round(len(audio) / sr, 2), "model": name, "segments": segs, "qa": report}


class H(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path.startswith("/health"):
            return self._send(200, {**state, "device": DEVICE})
        self._send(404, {"error": "not found"})

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(n) or b"{}")
            if self.path.startswith("/embed"):
                e = embed(req["wavs"])
                return self._send(200, {"embeds": e.round(5).tolist(), "speaker": (e.mean(0) / np.linalg.norm(e.mean(0))).round(5).tolist()})
            if self.path.startswith("/analyze"):
                return self._send(200, analyze(req["wav"]))
            if self.path.startswith("/tts"):
                t = time.time()
                with LOCK:
                    res = synth(req)
                res["took"] = round(time.time() - t, 1)
                log(f"{res['model']}: {res['seconds']}s audio in {res['took']}s, retakes fixed {res['qa']['fixed']}, still flagged {len(res['qa']['flagged'])}")
                return self._send(200, res)
            if self.path.startswith("/load"):
                with LOCK:
                    get_model(req.get("model") or "expressive")
                return self._send(200, {"ok": True})
            self._send(404, {"error": "not found"})
        except Exception as e:
            traceback.print_exc()
            state.update(status="error" if state["status"] == "loading" else state["status"], error=str(e))
            self._send(500, {"error": str(e)})


if __name__ == "__main__":
    log(f"listening on 127.0.0.1:{PORT} (device: {DEVICE})")
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
