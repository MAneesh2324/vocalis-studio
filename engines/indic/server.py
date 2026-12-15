"""Local helper for Indian-language voices.

- Indic Parler-TTS (AI4Bharat, Apache 2.0): 69 named speakers in 18+ Indian languages incl. Malayalam.
  The model is gated on Hugging Face: the user accepts its terms once and gives the app a read token (HF_TOKEN).
- Meta MMS-TTS (CC-BY-NC 4.0, non-commercial): one basic voice per language, no account needed.

POST /tts {"engine": "parler"|"mms", "units": [{"text": "...", "pause_ms": 300}], "out": "/abs.wav",
           "description": "...", "lang3": "mal"}
GET  /health
"""
import gc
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

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import qa  # noqa: E402  shared seeds, quality checks and retakes

PORT = int(os.environ.get("INDIC_PORT", "5175"))
PARLER_REPO = os.environ.get("INDIC_PARLER_REPO", "ai4bharat/indic-parler-tts")
# Measured on an M1 Pro: ~2x real time on the GPU (mps) vs ~10x on CPU.
DEVICE = os.environ.get("INDIC_DEVICE") or ("mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu")
LOCK = threading.Lock()
state = {"status": "idle", "loaded": None, "error": None}
cache = {}


def log(*a):
    print("[indic]", *a, file=sys.stderr, flush=True)


def unload_except(keep):
    for k in list(cache):
        if k != keep:
            del cache[k]
    gc.collect()


def parler():
    if "parler" in cache:
        return cache["parler"]
    unload_except("parler")
    state.update(status="loading", loaded=None)
    log(f"loading {PARLER_REPO} on {DEVICE} (first time downloads ~3.7 GB)…")
    t = time.time()
    from parler_tts import ParlerTTSForConditionalGeneration
    from transformers import AutoTokenizer
    model = ParlerTTSForConditionalGeneration.from_pretrained(PARLER_REPO).to(DEVICE)
    tok = AutoTokenizer.from_pretrained(PARLER_REPO)
    dtok = AutoTokenizer.from_pretrained(model.config.text_encoder._name_or_path)
    cache["parler"] = (model, tok, dtok)
    state.update(status="ready", loaded="parler", error=None)
    log(f"parler ready in {time.time() - t:.0f}s")
    return cache["parler"]


def mms(lang3):
    key = "mms-" + lang3
    if key in cache:
        return cache[key]
    unload_except(key)
    state.update(status="loading", loaded=None)
    log(f"loading facebook/mms-tts-{lang3}…")
    from transformers import AutoTokenizer, VitsModel
    model = VitsModel.from_pretrained(f"facebook/mms-tts-{lang3}").to(DEVICE)
    tok = AutoTokenizer.from_pretrained(f"facebook/mms-tts-{lang3}")
    cache[key] = (model, tok)
    state.update(status="ready", loaded=key, error=None)
    return cache[key]


def synth(req):
    engine = req.get("engine", "parler")
    units = [u for u in req["units"] if u["text"].strip()]
    seed = int(req.get("seed", 1234))
    if engine == "mms":
        model, tok = mms(req.get("lang3", "mal"))
        sr = model.config.sampling_rate

        def gen(text):
            inputs = tok(text, return_tensors="pt").to(DEVICE)
            with torch.inference_mode():
                return model(**inputs).waveform.squeeze().cpu().numpy().astype(np.float32)
    else:
        model, tok, dtok = parler()
        sr = model.config.sampling_rate
        d = dtok(req["description"], return_tensors="pt").to(DEVICE)

        def gen(text):
            p = tok(text, return_tensors="pt").to(DEVICE)
            with torch.inference_mode():
                g = model.generate(input_ids=d.input_ids, attention_mask=d.attention_mask,
                                   prompt_input_ids=p.input_ids, prompt_attention_mask=p.attention_mask)
            return g.cpu().numpy().squeeze().astype(np.float32)
    audio, segs, report = qa.render(units, gen, sr, seed, retries=int(req.get("retries", 2)))
    sf.write(req["out"], audio, sr, subtype="PCM_16")
    return {"ok": True, "sr": sr, "seconds": round(len(audio) / sr, 2), "engine": engine, "segments": segs, "qa": report}


def friendly(e):
    s = str(e)
    if "gated repo" in s or "401" in s or "403" in s:
        return ("HF_ACCESS: Indic Parler-TTS needs one-time access. Open huggingface.co/ai4bharat/indic-parler-tts, "
                "click 'Agree and access', create a Read token at huggingface.co/settings/tokens and paste it in Settings.")
    return s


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
            with LOCK:
                res = synth(req)
            res["took"] = round(time.time() - t, 1)
            log(f"{res['engine']}: {res['seconds']}s audio in {res['took']}s, retakes fixed {res['qa']['fixed']}, still flagged {len(res['qa']['flagged'])}")
            self._send(200, res)
        except Exception as e:
            traceback.print_exc()
            msg = friendly(e)
            state.update(status="ready" if state["loaded"] else "idle", error=msg)
            self._send(500, {"error": msg})


if __name__ == "__main__":
    log(f"listening on 127.0.0.1:{PORT}")
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
