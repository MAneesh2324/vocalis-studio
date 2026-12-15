"""Local helper for IndicF5 (AI4Bharat, MIT licence): natural Indian-language speech cloned from a short
reference recording of a real person. 11 languages incl. Malayalam, Tamil, Telugu, Kannada, Hindi.

The model is gated on Hugging Face (one-time "Agree" click); the app passes the user's token as HF_TOKEN.
We load the weights ourselves instead of the repo's trust_remote_code wrapper (written for older transformers).

POST /tts {"units": [{"text", "pause_ms"}], "out": "/abs.wav", "ref": "/abs/ref.wav", "ref_text": "...",
           "seed": 1, "retries": 2, "speed": 1.0, "nfe": 32}
GET  /health
"""
import json
import os
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")  # must be set before torch is imported

import numpy as np
import soundfile as sf
import torch
import torchaudio


# Recent torchaudio only loads audio through the optional TorchCodec package. F5-TTS just needs WAV reading,
# so use soundfile instead: same return shape, (channels, samples) float tensor + sample rate.
def _sf_load(path, *args, **kwargs):
    data, sr = sf.read(path, dtype="float32", always_2d=True)
    return torch.from_numpy(data.T.copy()), sr


torchaudio.load = _sf_load

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import qa  # noqa: E402  shared seeds, quality checks and retakes

PORT = int(os.environ.get("INDICF5_PORT", "5176"))
REPO = "ai4bharat/IndicF5"
DEVICE = os.environ.get("INDICF5_DEVICE") or ("mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu")
LOCK = threading.Lock()
state = {"status": "idle", "error": None}
M = {}
ref_cache = {}


def log(*a):
    print("[indicf5]", *a, file=sys.stderr, flush=True)


def load():
    if M:
        return M
    state.update(status="loading")
    t = time.time()
    log(f"loading {REPO} on {DEVICE} (first time downloads ~1.4 GB)…")
    from huggingface_hub import hf_hub_download
    from safetensors.torch import load_file
    from f5_tts.infer.utils_infer import load_model, load_vocoder
    from f5_tts.model import DiT
    vocab = hf_hub_download(REPO, "checkpoints/vocab.txt")
    weights = hf_hub_download(REPO, "model.safetensors")
    model = load_model(DiT, dict(dim=1024, depth=22, heads=16, ff_mult=2, text_dim=512, conv_layers=4),
                       mel_spec_type="vocos", vocab_file=vocab, device="cpu")
    sd = load_file(weights, device="cpu")
    # The published weights were saved from a wrapper: "ema_model._orig_mod.<name>" (torch.compile) → "<name>".
    clean = {}
    for k, v in sd.items():
        if not k.startswith("ema_model."):
            continue
        k = k[len("ema_model."):]
        if k.startswith("_orig_mod."):
            k = k[len("_orig_mod."):]
        clean[k] = v
    missing, unexpected = model.load_state_dict(clean, strict=False)
    missing = [m for m in missing if "mel_spec" not in m]
    if missing:
        raise RuntimeError(f"IndicF5 weights did not match the model ({len(missing)} missing, e.g. {missing[:3]})")
    model = model.to(DEVICE).eval()
    vocoder = load_vocoder(vocoder_name="vocos", is_local=False, device=DEVICE)
    M.update(model=model, vocoder=vocoder)
    state.update(status="ready", error=None)
    log(f"ready in {time.time() - t:.0f}s ({len(clean)} tensors, {len(unexpected)} unused)")
    return M


def prep_ref(path, text):
    key = (path, os.path.getmtime(path), text)
    if key not in ref_cache:
        from f5_tts.infer.utils_infer import preprocess_ref_audio_text
        ref_cache[key] = preprocess_ref_audio_text(path, text, show_info=lambda *a: None)
    return ref_cache[key]


CB_URL = os.environ.get("CHATTERBOX_URL", "http://127.0.0.1:5174")


def cb_embed(paths):
    """Voiceprints come from the Expressive helper (it has the speaker-recognition model)."""
    import urllib.request
    req = urllib.request.Request(f"{CB_URL}/embed", data=json.dumps({"wavs": paths}).encode(), headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=120))


def make_sim_fn(ref_all, sr):
    try:
        target = np.asarray(cb_embed(ref_all)["speaker"], dtype=np.float32)
    except Exception as e:  # helper not running: skip the drift check rather than fail
        log(f"voice check unavailable: {e}")
        return None
    import tempfile

    def sim(x):
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f:
            sf.write(f.name, x, sr)
        try:
            return float(np.asarray(cb_embed([f.name])["embeds"][0]) @ target)
        finally:
            os.unlink(f.name)
    return sim


def synth(req):
    from f5_tts.infer.utils_infer import infer_process
    m = load()
    ref_audio, ref_text = prep_ref(req["ref"], req["ref_text"])
    speed = float(req.get("speed", 1.0))
    nfe = int(req.get("nfe", 32))
    sr = 24000

    def gen(text):
        wav, _, _ = infer_process(ref_audio, ref_text, text, m["model"], m["vocoder"], mel_spec_type="vocos",
                                  speed=speed, nfe_step=nfe, device=DEVICE, show_info=lambda *a: None, progress=None)
        return np.asarray(wav, dtype=np.float32)

    units = [u for u in req["units"] if u["text"].strip()]
    sim_fn = make_sim_fn(req.get("ref_all") or [req["ref"]], sr) if req.get("check_voice") else None
    audio, segs, report = qa.render(units, gen, sr, int(req.get("seed", 1234)), retries=int(req.get("retries", 2)), sim_fn=sim_fn)
    sf.write(req["out"], audio, sr, subtype="PCM_16")
    return {"ok": True, "sr": sr, "seconds": round(len(audio) / sr, 2), "segments": segs, "qa": report}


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
        self._send(200, {**state, "device": DEVICE, "token": bool(os.environ.get("HF_TOKEN"))})

    def do_POST(self):
        try:
            req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            t = time.time()
            if self.path.startswith("/fetchref"):
                # Reference prompts from the (gated) IndicF5 repo are downloaded per user, never redistributed.
                from huggingface_hub import hf_hub_download
                import shutil
                shutil.copy(hf_hub_download(REPO, req["repo_file"]), req["out"])
                return self._send(200, {"ok": True})
            with LOCK:
                res = load() and {"ok": True} if self.path.startswith("/load") else synth(req)
            res["took"] = round(time.time() - t, 1)
            if "seconds" in res:
                log(f"{res['seconds']}s audio in {res['took']}s, retakes fixed {res['qa']['fixed']}, still flagged {len(res['qa']['flagged'])}")
            self._send(200, res)
        except Exception as e:
            traceback.print_exc()
            msg = str(e)
            if "gated" in msg or "401" in msg or "403" in msg:
                msg = "HF_ACCESS: IndicF5 needs one-time access: open huggingface.co/ai4bharat/IndicF5 and click 'Agree and access repository'."
            state.update(status="ready" if M else "idle", error=msg)
            self._send(500, {"error": msg})


if __name__ == "__main__":
    log(f"listening on 127.0.0.1:{PORT} (device {DEVICE})")
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
