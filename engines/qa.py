"""Shared by the local voice helpers: consistent seeds, per-sentence quality checks and automatic retakes.

Neural TTS occasionally garbles one sentence (babbling, cut-offs, long silences, wrong pace). We can't
listen, but those failures show up in numbers: a sentence's length doesn't fit its text, or it is
silent, or it contains a long gap. Flagged sentences are re-generated with a different seed and the
best take is kept.
"""
import math
import random
import re
import unicodedata

import numpy as np
import torch

TAG = re.compile(r"\[[^\]]{1,20}\]")


def seed_all(s):
    s = int(s) % (2 ** 31)
    random.seed(s)
    np.random.seed(s)
    torch.manual_seed(s)


def letters(text):
    t = TAG.sub("", text)
    return sum(1 for c in t if unicodedata.category(c)[0] in "LMN")


def trim(x, sr, thr=0.01):
    idx = np.where(np.abs(x) > thr)[0]
    if not len(idx):
        return x[:0]
    return x[max(0, idx[0] - int(0.03 * sr)): min(len(x), idx[-1] + int(0.08 * sr))]


def longest_gap(x, sr):
    f = int(0.05 * sr)
    if len(x) < f * 3:
        return 0.0
    e = np.sqrt(np.mean(x[: len(x) // f * f].reshape(-1, f) ** 2, axis=1))
    best = run = 0
    for q in e < 0.004:
        run = run + 1 if q else 0
        best = max(best, run)
    return best * 0.05


def problems(x, sr, text, med, sim=None, sim_floor=None):
    dur = len(x) / sr
    n = letters(text)
    has_tag = bool(TAG.search(text))
    p = []
    if dur < 0.2:
        return ["empty"]
    if float(np.sqrt(np.mean(x ** 2))) < 0.003:
        p.append("silent")
    if n >= 4 and dur > n * 0.25 + 3.0 and not has_tag:
        p.append("too long")
    if n >= 4 and dur < n * 0.018:
        p.append("cut off")
    if longest_gap(x, sr) > 1.5:
        p.append("long gap")
    if med and n >= 12 and not has_tag:
        r = dur / n
        if r > med * 1.9 or r < med * 0.5:
            p.append("odd pace")
    if sim is not None and sim_floor is not None and dur > 0.8 and sim < sim_floor:
        p.append("voice drift")
    return p


def score(p, x, sr, text, med, sim=None):
    s = len(p) * 10.0 + ((1 - sim) * 6 if sim is not None else 0)
    n = letters(text)
    if med and n >= 12 and len(x):
        s += abs(math.log((len(x) / sr / n) / med))
    return s


def render(units, gen, sr, seed, retries=2, sim_fn=None):
    """units: [{text, pause_ms}]; gen(text) -> float32 audio. Returns (audio, segments, report).
    sim_fn(clip) -> voiceprint similarity to the target voice (0..1); enables "voice drift" retakes."""
    clips = []
    for u in units:
        seed_all(seed)  # same seed for every sentence = same delivery style throughout
        clips.append(trim(gen(u["text"]), sr))
    rates = [len(c) / sr / letters(u["text"]) for c, u in zip(clips, units)
             if letters(u["text"]) >= 12 and not TAG.search(u["text"]) and len(c)]
    med = float(np.median(rates)) if len(rates) >= 3 else None
    sims = [sim_fn(c) if sim_fn and len(c) / sr > 0.8 else None for c in clips]
    known = [x for x in sims if x is not None]
    # A sentence "drifts" if it sounds clearly less like the target than the rest of the clip does.
    floor = max(0.55, float(np.median(known)) - 0.10) if known else None
    fixed, flagged = 0, []
    for i, u in enumerate(units):
        p = problems(clips[i], sr, u["text"], med, sims[i], floor)
        if not p:
            continue
        best, best_p, best_sim = clips[i], p, sims[i]
        best_s = score(p, best, sr, u["text"], med, best_sim)
        for a in range(1, retries + 1):
            seed_all(seed + 1000 * a + i)
            y = trim(gen(u["text"]), sr)
            ysim = sim_fn(y) if sim_fn and len(y) / sr > 0.8 else None
            yp = problems(y, sr, u["text"], med, ysim, floor)
            ys = score(yp, y, sr, u["text"], med, ysim)
            if ys < best_s:
                best, best_p, best_s, best_sim = y, yp, ys, ysim
            if not yp:
                break
        clips[i] = best
        sims[i] = best_sim
        if best_p:
            flagged.append({"index": i, "issues": best_p})
        else:
            fixed += 1
    out, segs, t = [], [], 0.0
    for c, u in zip(clips, units):
        segs.append([round(t, 3), round(t + len(c) / sr, 3)])
        pad = np.zeros(int(sr * max(0, u.get("pause_ms", 300)) / 1000), dtype=np.float32)
        out += [c.astype(np.float32), pad]
        t += (len(c) + len(pad)) / sr
    audio = np.concatenate(out) if out else np.zeros(1, dtype=np.float32)
    final = [x for x in sims if x is not None]
    report = {"fixed": fixed, "flagged": flagged, "checked": len(units)}
    if final:
        report["voice_match"] = round(float(np.mean(final)), 3)
    return audio, segs, report
