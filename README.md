# 🎙 Vocalis Studio

**A free, local AI voice studio for YouTube creators.** Turn scripts into natural voiceovers with 300+ voices, including English, Malayalam, Tamil, Hindi and 20 more languages, then export audio, subtitles and ready-to-upload videos. It runs entirely on your own computer, and the main voices need no API keys.

## Quick start
```bash
git clone https://github.com/MAneesh2324/vocalis-studio.git
cd vocalis-studio
./setup.sh          # core app (add --all for the free Expressive + Indian-language engines)
npm start           # then open http://localhost:5173
```
On macOS you can also double-click `start.command`.

**Requirements:** Node.js 18+, ffmpeg, and for `--all`, [uv](https://docs.astral.sh/uv/). On macOS: `brew install node ffmpeg uv`.

**Tested on:** macOS on Apple Silicon (M1 Pro, 16 GB). Linux and Windows (WSL) should work for everything except the built-in macOS voices; the local engines then run on CPU or an NVIDIA GPU. That setup is untested, so issues and PRs are welcome.

**Disk space:** core app about 0.5 GB. With `--all`, the models download on first use: Chatterbox ≈ 9 GB, Indic Parler ≈ 3.7 GB, IndicF5 ≈ 1.4 GB.

### Malayalam and other Indian voices: one-time Hugging Face step
AI4Bharat's models are free, but each user has to accept their terms once:
1. Create a free account at huggingface.co.
2. Click **Agree and access repository** on [ai4bharat/indic-parler-tts](https://huggingface.co/ai4bharat/indic-parler-tts) and [ai4bharat/IndicF5](https://huggingface.co/ai4bharat/IndicF5).
3. Create a **Read** token at huggingface.co/settings/tokens and paste it in the app under **Settings → Indian-language voices**.

## Privacy
- The server only listens on `127.0.0.1`, so nothing is reachable from other devices.
- API keys, your audio, recordings, clones, music and settings stay in `data/`, which is never committed (see `.gitignore`).
- Text goes to a cloud service only when you pick that service's voice or AI model.

## What's inside
- **Text to Speech**: script editor, voice picker, speed, pitch, 12 voice effects (robot, monster, chipmunk, radio, ghost…), MP3/WAV export, YouTube loudness (−14 LUFS).
- **Voice Library**: browse, filter, preview and favorite every voice.
- **🎙 Pro voice studio** (Voice Lab): the best way to clone your own voice.
  - **Mic check:** live level meter, plus room noise and clarity measured before you start.
  - **Guided takes:** 9–10 sentences in three moods (Normal, Excited, Calm), ready-made in Malayalam, English and Hindi, or type your own in any language.
  - **Instant scoring:** every take is scored 0–100 for noise, loudness, distortion and consistency with your other takes, with plain advice ("move back from the mic").
  - **Build & test:** uses all your good takes (identity averaged across them), test-generates up to 3 candidate voices per engine and keeps the one with the highest **voice match** (a speaker-recognition voiceprint; the same person scores ≈ 90%+).
  - **Result:** a Malayalam/Indian-language voice (IndicF5) **and** an English + 22-language voice (Chatterbox) from one session, each with a **Mood** selector. While generating, sentences that drift away from your voice are re-recorded automatically.
- **Voice Lab**: create your own voices:
  - *Voice Designer* (free): base voice + pitch + speed + effect + speaking style, saved under a name. 12 quick recipes included (Movie Trailer, Robot Buddy, Monster, Ghost…).
  - *Clone my voice*: **free on this Mac** (Chatterbox, 10–30 s of audio) or via ElevenLabs (key, 1–3 min). Record in the browser or upload files. Only clone voices you have the right to use.
  - *Design from description* (ElevenLabs key): describe a voice, listen to previews, save the one you like.
  Your voices appear under **My voices** in every voice picker.
- **Pronunciation**: a dictionary for names and words, plus a preview of exactly what the voice will say.
- **Multi-voice Studio**: paste a dialogue (`Host: …` / `Guest: …`), give each speaker a voice and effect, then export one audio file.
- **AI Script Writer**: write and refine scripts with Claude, OpenAI GPT, Google Gemini, Ollama (local, free), or any OpenAI-compatible API (OpenRouter, Groq, DeepSeek…).
- **History**: every file saved in `data/audio/`.

## Making it sound human, not AI
- Pick a ★★★★ or ★★★★★ voice. The library is sorted by realism.
- Keep **Studio mic polish** and **Natural rhythm & pauses** on (Realism box on the Text to Speech page). Polish adds mic-style EQ, de-essing, gentle compression and a hint of room. Rhythm varies pace and pause length between sentences the way people do.
- Turn on **Room tone** if gaps sound too silent.
- With an **Expressive** voice on the Turbo engine, add human sounds from the tag bar: `[laugh]`, `[chuckle]`, `[sigh]`, `[gasp]`, `[clear throat]`, `[whispering]`, `[sarcastic]`… Example: `Okay, so I tried this for a week. [chuckle] And honestly? It worked.`
- Use the **🧑 Sound human** AI button so the *script* reads like a person talking. Stiff, formal writing is the biggest giveaway.
- Leave pitch at 0 and effects off for realism. Effects are for characters.

## Voice providers
| Provider | Realism | Cost | Voices |
|---|---|---|---|
| ElevenLabs | ★★★★★ | your API key | the most human-sounding voices, plus any voices in your account |
| OpenAI / Gemini | ★★★★ | your API key | natural voices you steer with a style prompt |
| **Expressive (Chatterbox)** | ★★★★½ | **free, offline** | Emotion and steadiness sliders, 23 languages (including Hindi), **free voice cloning** from 10–30 s of audio. Runs on your Mac's GPU, slower than Kokoro. Install with `scripts/setup-chatterbox.sh` (~1 GB of packages plus ~3 GB of models, downloaded once) |
| **Natural Indian (IndicF5)** | ★★★★½ | **free, offline** | Clones a real person's voice from an 8–15 s recording and speaks 11 Indian languages (Malayalam, Tamil, Telugu, Kannada, Hindi, Bengali, Marathi, Gujarati, Punjabi, Odia, Assamese) in that voice, copying its natural speaking style. Record yourself chatting casually for the most natural result. Install: `scripts/setup-indicf5.sh` |
| **Indian voices (AI4Bharat)** | ★★★★ | **free, offline** | 69 named speakers in Malayalam (Anjali, Harish, Anju), Tamil, Telugu, Kannada, Hindi, Bengali, Marathi, Gujarati, Punjabi, Odia, Assamese and more, with pace/expression/emotion/pitch controls. Needs a free Hugging Face account: click *Agree and access repository* on huggingface.co/ai4bharat/indic-parler-tts, then paste a token in Settings → Indian-language voices. Model ~3.7 GB, downloaded on first use. About 2× the audio length on an M1 Pro GPU. Install: `scripts/setup-indic.sh` |
| Indian "Basic (MMS)" | ★★½ | free, no account | One basic voice per language (Malayalam, Tamil, Telugu…). **Non-commercial licence:** not for monetized videos |
| **Neural (Kokoro)** | ★★★★ (best ones) | **free, offline** | 28 English voices running on your Mac. Best: Heart, Bella, Nicole, Emma. The model (~320 MB) downloads once to `data/models/` on first start |
| macOS system voices | ★–★★ | free, offline | ~180 robotic-sounding voices in many languages. "Premium" voices from System Settings → Accessibility → Spoken Content sound better |

Add keys under **Settings & API keys**. They're saved only in `data/config.json` on this computer. You can also set them as environment variables:
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `ELEVENLABS_API_KEY`, `GEMINI_API_KEY`.

The server only listens on 127.0.0.1, so other devices can't reach it.

Before you publish, check each provider's terms for commercial or YouTube use (ElevenLabs free plans, for example, require attribution).

## Notes on the expressive engine
- It runs as a small local helper (`engines/chatterbox/server.py`, port 5174) that the app starts automatically.
- Measured speed on an M1 Pro (16 GB): **Turbo** ≈ 2× the audio length (GPU). **Expressive** (emotion sliders) ≈ 6× (CPU). **Multilingual** (Hindi etc.) ≈ 5–6× (CPU). The first use of each model downloads it (all three ≈ 9 GB in `data/models/hf`).
- Only one of its models stays in memory at a time (English Expressive, Turbo, or Multilingual), which keeps it usable on a 16 GB Mac. Switching language or engine reloads the model, which takes a few seconds.
- Chatterbox adds an inaudible "Perth" watermark to its audio, as its authors intended. It doesn't change how the audio sounds.

## YouTube export pack
- **Subtitles:** every generation saves a `.srt` file with exact sentence timings (estimated for cloud voices). Subtitles show your original text (₹1,50,000), while the voice says the words.
- **🎵 Background music:** upload a track (for example from the YouTube Audio Library), and the music automatically dips while the voice speaks: Light ≈ 5 dB, Normal ≈ 9 dB, Strong ≈ 11 dB (measured). Adds an intro/outro, fades, and −14 LUFS loudness.
- **🎬 Video:** 16:9 or 9:16 Shorts MP4 with background, title, live waveform and burned-in subtitles. Malayalam and Hindi text is drawn by the browser, so it renders correctly. Takes seconds thanks to the Mac's hardware encoder.
- **Smart reading:** numbers, ₹/$, %, dates, times and short forms are spoken properly (English rules; ₹ and % for Malayalam/Hindi). Your **Pronunciation** dictionary fixes anything else.
- **Consistency + auto-fix:** each voice uses a fixed seed, so it sounds the same every time. Expressive and Indian voices check each sentence and re-record ones that come out silent, cut off, babbling or oddly paced. **🎲 New take** gives a different performance.

## Talkative Malayalam
- Indian voices default to the **💬 Talkative** speaking style (also: Natural, Storyteller, Calm, News).
- Write the way people *speak* (സംസാരഭാഷ): "ഹായ് ഫ്രണ്ട്സ്… പോവാണ് കേട്ടോ" rather than "പ്രിയ സുഹൃത്തുക്കളേ… പോകുന്നു". The 🧑 Sound human button and Script Writer do this automatically once an AI (for example Claude) is connected.
- Measured on Anjali: Talkative + spoken text has 20% more pitch movement and a 34% faster pace than News style + formal text. For the most natural Malayalam, clone a real casual-speaking voice with **Voice Lab → Clone my voice → Malayalam & Indian languages**.

## Licences of the models it uses
The app's own code is MIT (see `LICENSE`). The voice models download from their authors and keep their own licences:

| Model | Licence | Commercial / monetized use |
|---|---|---|
| Kokoro-82M (Neural voices) | Apache-2.0 | ✅ |
| Chatterbox (Resemble AI) | MIT | ✅ (adds an inaudible watermark) |
| Indic Parler-TTS (AI4Bharat) | Apache-2.0 | ✅ |
| IndicF5 (AI4Bharat) | MIT | ✅ |
| Meta MMS-TTS ("Basic" Indian voices) | CC-BY-NC-4.0 | ❌ non-commercial only |
| Cloud voices (ElevenLabs, OpenAI, Gemini) | provider terms | check your plan |

## Responsible use
Only clone voices you own or have the speaker's clear permission to use. Don't use this app to impersonate real people or to mislead listeners. Many platforms, YouTube included, ask creators to disclose realistic synthetic voices.

## Project layout
```
server.js              local web server: voices, effects, AI writers, export
lib/normalize.js       smart reading of numbers, currency, dates + pronunciation dictionary
public/                the web app (plain HTML/CSS/JS, no build step)
engines/qa.py          shared sentence quality checks, retakes and consistent seeds
engines/chatterbox/    Expressive engine helper (Python)
engines/indic/         Indic Parler-TTS + MMS helper (Python)
engines/indicf5/       IndicF5 helper (Python) + reference transcripts
scripts/               installers for the optional engines
data/                  created at runtime, private, never committed
```
