// Vocalis Studio — local AI voice studio server.
// Runs on http://localhost:5173 (bound to 127.0.0.1 only). No framework; Node 18+.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { KokoroTTS } from 'kokoro-js';
import { env as hfEnv } from '@huggingface/transformers';
import { englishSpeech, indicSpeech, cleanup, scriptLang, applyLexicon, protectDots, restoreDots } from './lib/normalize.js';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5173);
const PUBLIC = path.join(here, 'public');
const DATA = path.join(here, 'data');
const AUDIO = path.join(DATA, 'audio');
const PREVIEWS = path.join(DATA, 'previews');
const TMP = path.join(DATA, 'tmp');
const CONFIG_FILE = path.join(DATA, 'config.json');
const HISTORY_FILE = path.join(DATA, 'history.json');
for (const d of [DATA, AUDIO, PREVIEWS, TMP]) fs.mkdirSync(d, { recursive: true });

// ---------------------------------------------------------------- config
const DEFAULT_CONFIG = {
  keys: { anthropic: '', openai: '', elevenlabs: '', gemini: '', compat: '', huggingface: '' },
  compat: { baseUrl: 'https://openrouter.ai/api/v1', model: 'meta-llama/llama-3.3-70b-instruct', name: 'OpenAI-compatible' },
  ollama: { baseUrl: 'http://localhost:11434' },
  models: {
    openaiTts: 'gpt-4o-mini-tts',
    elevenlabs: 'eleven_multilingual_v2',
    geminiTts: 'gemini-2.5-flash-preview-tts',
    claude: 'claude-opus-5-5',
    openai: 'gpt-5-mini',
    gemini: 'gemini-2.5-flash',
  },
};
function loadConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return {
      ...DEFAULT_CONFIG, ...c,
      keys: { ...DEFAULT_CONFIG.keys, ...c.keys },
      compat: { ...DEFAULT_CONFIG.compat, ...c.compat },
      ollama: { ...DEFAULT_CONFIG.ollama, ...c.ollama },
      models: { ...DEFAULT_CONFIG.models, ...c.models },
    };
  } catch { return structuredClone(DEFAULT_CONFIG); }
}
let config = loadConfig();
const saveConfig = () => fsp.writeFile(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
// Env vars work too, so keys never have to touch the UI.
const key = (name) => config.keys[name] || process.env[{
  anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', elevenlabs: 'ELEVENLABS_API_KEY',
  gemini: 'GEMINI_API_KEY', compat: 'COMPAT_API_KEY', huggingface: 'HF_TOKEN',
}[name]] || '';

// ---------------------------------------------------------------- history
let history = [];
try { history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch {}
const saveHistory = () => fsp.writeFile(HISTORY_FILE, JSON.stringify(history, null, 2));
const MUSIC = path.join(DATA, 'music'); fs.mkdirSync(MUSIC, { recursive: true });
async function listMusic() {
  const out = [];
  for (const f of await fsp.readdir(MUSIC)) if (f.endsWith('.json')) { try { out.push(JSON.parse(await fsp.readFile(path.join(MUSIC, f), 'utf8'))); } catch {} }
  return out;
}
const CUSTOM_FILE = path.join(DATA, 'custom-voices.json');
let customVoices = [];
try { customVoices = JSON.parse(fs.readFileSync(CUSTOM_FILE, 'utf8')); } catch {}
const saveCustom = () => fsp.writeFile(CUSTOM_FILE, JSON.stringify(customVoices, null, 2));
const LEXICON_FILE = path.join(DATA, 'lexicon.json');
let lexicon = [];
try { lexicon = JSON.parse(fs.readFileSync(LEXICON_FILE, 'utf8')); } catch {}

// ---------------------------------------------------------------- helpers
const uid = () => Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
const tmpFile = (ext) => path.join(TMP, uid() + '.' + ext);
async function ffmpeg(args) {
  try { await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 1 << 26 }); }
  catch (e) { throw new Error('ffmpeg failed: ' + (e.stderr || e.message).toString().slice(0, 400)); }
}
async function duration(file) {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
    return Math.round(parseFloat(stdout) * 10) / 10;
  } catch { return null; }
}
async function rmQuiet(...files) { for (const f of files) await fsp.rm(f, { force: true }).catch(() => {}); }

// Split long text at sentence boundaries so each chunk fits a provider's limit.
function chunkText(text, max) {
  if (text.length <= max) return [text];
  const sentences = text.match(/[^.!?。！？\n]+[.!?。！？]*[\s\n]*/g) || [text];
  const chunks = []; let cur = '';
  for (const s of sentences) {
    if ((cur + s).length > max && cur) { chunks.push(cur.trim()); cur = ''; }
    if (s.length > max) { for (let i = 0; i < s.length; i += max) chunks.push(s.slice(i, i + max)); continue; }
    cur += s;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

async function httpJson(url, opts = {}) {
  const r = await fetch(url, opts);
  const txt = await r.text();
  let body; try { body = JSON.parse(txt); } catch { body = txt; }
  if (!r.ok) {
    const msg = body?.error?.message || body?.detail?.message || body?.detail || body?.message || txt;
    throw new Error(`${new URL(url).host} ${r.status}: ${typeof msg === 'string' ? msg.slice(0, 300) : JSON.stringify(msg).slice(0, 300)}`);
  }
  return body;
}
async function httpAudio(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) {
    const txt = await r.text();
    let msg = txt; try { const j = JSON.parse(txt); msg = j?.error?.message || j?.detail?.message || j?.detail || txt; } catch {}
    throw new Error(`${new URL(url).host} ${r.status}: ${typeof msg === 'string' ? msg.slice(0, 300) : JSON.stringify(msg)}`);
  }
  return Buffer.from(await r.arrayBuffer());
}

// ---------------------------------------------------------------- Kokoro: free neural voices that run on this Mac
hfEnv.cacheDir = path.join(DATA, 'models');
const KOKORO_MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const KOKORO_VOICES = [
  // id, name, gender, accent, grade, character
  ['af_heart', 'Heart', 'female', 'en-US', 'A', 'Warm, natural storyteller'], ['af_bella', 'Bella', 'female', 'en-US', 'A-', 'Bright, expressive, friendly'],
  ['af_nicole', 'Nicole', 'female', 'en-US', 'B-', 'Soft, intimate, close-mic'], ['bf_emma', 'Emma', 'female', 'en-GB', 'B-', 'Clear British narrator'],
  ['af_aoede', 'Aoede', 'female', 'en-US', 'C+', 'Smooth, relaxed'], ['af_kore', 'Kore', 'female', 'en-US', 'C+', 'Confident, even'],
  ['af_sarah', 'Sarah', 'female', 'en-US', 'C+', 'Calm, everyday'], ['am_fenrir', 'Fenrir', 'male', 'en-US', 'C+', 'Strong, energetic'],
  ['am_michael', 'Michael', 'male', 'en-US', 'C+', 'Friendly, natural male'], ['am_puck', 'Puck', 'male', 'en-US', 'C+', 'Playful, upbeat'],
  ['bm_george', 'George', 'male', 'en-GB', 'C', 'Mature British gentleman'], ['bm_fable', 'Fable', 'male', 'en-GB', 'C', 'British storyteller'],
  ['bf_isabella', 'Isabella', 'female', 'en-GB', 'C', 'Elegant British'], ['af_alloy', 'Alloy', 'female', 'en-US', 'C', 'Neutral'],
  ['af_nova', 'Nova', 'female', 'en-US', 'C', 'Bright, youthful'], ['af_sky', 'Sky', 'female', 'en-US', 'C-', 'Light, airy'],
  ['bm_lewis', 'Lewis', 'male', 'en-GB', 'D+', 'Deep British'], ['am_echo', 'Echo', 'male', 'en-US', 'D', 'Calm male'],
  ['am_eric', 'Eric', 'male', 'en-US', 'D', 'Professional male'], ['am_liam', 'Liam', 'male', 'en-US', 'D', 'Young male'],
  ['am_onyx', 'Onyx', 'male', 'en-US', 'D', 'Deep male'], ['af_jessica', 'Jessica', 'female', 'en-US', 'D', 'Casual female'],
  ['af_river', 'River', 'female', 'en-US', 'D', 'Gentle female'], ['bf_alice', 'Alice', 'female', 'en-GB', 'D', 'Young British'],
  ['bf_lily', 'Lily', 'female', 'en-GB', 'D', 'Soft British'], ['bm_daniel', 'Daniel', 'male', 'en-GB', 'D', 'British male'],
  ['am_santa', 'Santa', 'male', 'en-US', 'D-', 'Jolly, festive'], ['am_adam', 'Adam', 'male', 'en-US', 'F+', 'Basic male'],
];
const GRADE_REALISM = { 'A': 4.5, 'A-': 4.3, 'B-': 4, 'C+': 3.7, 'C': 3.4, 'C-': 3.1, 'D+': 2.9, 'D': 2.7, 'D-': 2.4, 'F+': 2 };
const kokoro = { status: 'idle', error: null, tts: null, promise: null, queue: Promise.resolve() };
function loadKokoro() {
  if (kokoro.promise) return kokoro.promise;
  kokoro.status = 'loading';
  console.log('  Loading neural voices (first run downloads ~320 MB once)…');
  kokoro.promise = KokoroTTS.from_pretrained(KOKORO_MODEL, { dtype: 'fp32', device: 'cpu' })
    .then((tts) => { kokoro.tts = tts; kokoro.status = 'ready'; console.log('  Neural voices ready.'); return tts; })
    .catch((e) => { kokoro.status = 'error'; kokoro.error = e.message; kokoro.promise = null; throw e; });
  return kokoro.promise;
}

// Split into sentences and remember what pause should follow each, the way a person breathes between them.
function speechUnits(text, maxLen = 380) {
  const units = [];
  const paras = protectDots(text).replace(/\r/g, '').split(/\n\s*\n|\n(?=\s*[-•*\d]+[.)]?\s)/).map((p) => p.replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean);
  for (const para of paras) {
    const sents = para.match(/[^.!?…।॥]+(?:[.!?…।॥]+["'”’)\]]*|$)/g) || [para];
    let pending = '';
    for (let raw of sents) {
      raw = (pending + ' ' + raw.trim()).trim(); pending = '';
      if (!raw) continue;
      if (raw.length < 14 && units.length < 999) { pending = raw; continue; } // glue tiny fragments to the next sentence
      // Very long sentences: break at commas/semicolons so the model keeps its intonation.
      const pieces = raw.length > maxLen ? raw.match(new RegExp(`.{1,${maxLen}}(?:[,;:—–]\\s|$)|.{1,${maxLen}}\\s`, 'g')) || [raw] : [raw];
      pieces.forEach((pc, i) => units.push({ text: pc.trim(), end: i < pieces.length - 1 ? ',' : raw.trim().slice(-1) }));
    }
    if (pending) units.push({ text: pending, end: pending.slice(-1) });
    if (units.length) units[units.length - 1].para = true;
  }
  for (const u of units) u.text = restoreDots(u.text);
  return units;
}
function pauseMs(u, jitter) {
  let ms = { '.': 330, '।': 330, '॥': 420, '!': 320, '?': 380, '…': 520, ':': 280, ';': 260, ',': 140 }[u.end] ?? 230;
  if (/\.\.\.$/.test(u.text)) ms = 520;
  if (u.para) ms += 420;
  if (jitter) ms += Math.round((Math.random() - 0.5) * 120);
  return Math.max(60, ms);
}
// The model pads each sentence with ~0.3–0.5 s of silence; cut it so our own pauses set the pacing.
function trimSilence(x, rate, thr = 0.012) {
  let a = 0; let b = x.length - 1;
  while (a < b && Math.abs(x[a]) < thr) a++;
  while (b > a && Math.abs(x[b]) < thr) b--;
  const lead = Math.round(0.03 * rate); const tail = Math.round(0.06 * rate); // keep soft onsets and decays
  return x.subarray(Math.max(0, a - lead), Math.min(x.length, b + tail));
}
function writeWav(file, samples, rate) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  return fsp.writeFile(file, buf);
}
async function ttsKokoro(units, voiceId, s) {
  const tts = await loadKokoro();
  const rhythm = s.rhythm !== false;
  // One generation at a time: the model isn't built for parallel calls.
  const job = kokoro.queue.then(async () => {
    const parts = []; let rate = 24000; let total = 0; const segments = [];
    for (const u of units) {
      // Tiny speed changes per sentence mimic how real people speed up and slow down.
      const speed = (s.nativeSpeed || 1) * (rhythm ? 1 + (Math.random() - 0.5) * 0.06 : 1);
      const a = await tts.generate(u.speak, { voice: voiceId, speed });
      rate = a.sampling_rate;
      const voice = trimSilence(a.audio, rate);
      const pad = new Float32Array(Math.round((pauseMs(u, rhythm) / 1000) * rate));
      segments.push([total / rate, (total + voice.length) / rate]);
      parts.push(voice, pad); total += voice.length + pad.length;
    }
    const all = new Float32Array(total); let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    const f = tmpFile('wav'); await writeWav(f, all, rate); return { file: f, segments };
  });
  kokoro.queue = job.catch(() => {});
  return job;
}

// ---------------------------------------------------------------- voices
const NOVELTY = new Set(['Albert', 'Bad News', 'Bahh', 'Bells', 'Boing', 'Bubbles', 'Cellos', 'Wobble', 'Good News', 'Jester', 'Organ', 'Superstar', 'Trinoids', 'Whisper', 'Zarvox', 'Fred', 'Junior', 'Ralph', 'Kathy', 'Princess', 'Deranged', 'Hysterical', 'Pipe Organ']);
const CLASSIC = ['Eddy', 'Flo', 'Grandma', 'Grandpa', 'Reed', 'Rocko', 'Sandy', 'Shelley'];
let systemVoicesCache = null;
async function systemVoices() {
  if (systemVoicesCache) return systemVoicesCache;
  if (process.platform !== 'darwin') return (systemVoicesCache = []);
  const { stdout } = await run('say', ['-v', '?']);
  const seen = new Set(); const out = [];
  for (const line of stdout.split('\n')) {
    const m = line.match(/^(.+?)\s+([a-z]{2,3}_[A-Za-z0-9]{2,4})\s+#\s*(.*)$/);
    if (!m) continue;
    const [, name, locale, sample] = m;
    if (seen.has(name)) continue; seen.add(name);
    const base = name.replace(/\s*\(.*$/, '');
    const category = NOVELTY.has(base) ? 'character' : CLASSIC.includes(base) ? 'classic' : 'natural';
    const quality = /premium/i.test(name) ? 'premium' : /enhanced/i.test(name) ? 'enhanced' : 'standard';
    out.push({
      id: name, provider: 'system', name: base, label: name, lang: locale.replace('_', '-'),
      category, quality, gender: '', tags: [category, quality].filter((t) => t !== 'standard'),
      description: category === 'character' ? 'Fun character / novelty voice' : category === 'classic' ? 'Classic synthetic voice' : 'macOS natural voice',
      sample,
    });
  }
  return (systemVoicesCache = out);
}

const NATURAL_STYLE = 'Speak like a real person talking to a friend: relaxed, warm and conversational, with natural pauses and emphasis. Not like an announcer or a robot.';
const OPENAI_VOICES = [
  ['alloy', 'Neutral, balanced', 'neutral'], ['ash', 'Clear, confident', 'male'], ['ballad', 'Soft, emotive', 'male'],
  ['coral', 'Warm, friendly', 'female'], ['echo', 'Calm, resonant', 'male'], ['fable', 'Storyteller, British', 'male'],
  ['nova', 'Bright, energetic', 'female'], ['onyx', 'Deep, authoritative', 'male'], ['sage', 'Gentle, wise', 'female'],
  ['shimmer', 'Light, upbeat', 'female'], ['verse', 'Expressive, dynamic', 'male'], ['marin', 'Natural, conversational', 'female'],
  ['cedar', 'Natural, grounded', 'male'],
];
const GEMINI_VOICES = [
  ['Zephyr', 'Bright', 'female'], ['Puck', 'Upbeat', 'male'], ['Charon', 'Informative', 'male'], ['Kore', 'Firm', 'female'],
  ['Fenrir', 'Excitable', 'male'], ['Leda', 'Youthful', 'female'], ['Orus', 'Firm', 'male'], ['Aoede', 'Breezy', 'female'],
  ['Callirrhoe', 'Easy-going', 'female'], ['Autonoe', 'Bright', 'female'], ['Enceladus', 'Breathy', 'male'], ['Iapetus', 'Clear', 'male'],
  ['Umbriel', 'Easy-going', 'male'], ['Algieba', 'Smooth', 'male'], ['Despina', 'Smooth', 'female'], ['Erinome', 'Clear', 'female'],
  ['Algenib', 'Gravelly', 'male'], ['Rasalgethi', 'Informative', 'male'], ['Laomedeia', 'Upbeat', 'female'], ['Achernar', 'Soft', 'female'],
  ['Alnilam', 'Firm', 'male'], ['Schedar', 'Even', 'male'], ['Gacrux', 'Mature', 'female'], ['Pulcherrima', 'Forward', 'female'],
  ['Achird', 'Friendly', 'male'], ['Zubenelgenubi', 'Casual', 'male'], ['Vindemiatrix', 'Gentle', 'female'], ['Sadachbia', 'Lively', 'male'],
  ['Sadaltager', 'Knowledgeable', 'male'], ['Sulafat', 'Warm', 'female'],
];

let elevenCache = { at: 0, voices: [] };
async function elevenVoices() {
  if (!key('elevenlabs')) return [];
  if (Date.now() - elevenCache.at < 5 * 60e3) return elevenCache.voices;
  const j = await httpJson('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': key('elevenlabs') } });
  const voices = (j.voices || []).map((v) => ({
    id: v.voice_id, provider: 'elevenlabs', name: v.name, label: v.name,
    lang: v.labels?.language || v.fine_tuning?.language || 'multi',
    category: ['cloned', 'generated', 'professional'].includes(v.category) ? 'custom' : 'natural', quality: 'premium',
    owned: ['cloned', 'generated', 'professional'].includes(v.category),
    gender: v.labels?.gender || '', tags: [v.labels?.accent, v.labels?.age, v.labels?.use_case || v.labels?.['use case'], v.category].filter(Boolean),
    description: v.labels?.description || v.description || 'ElevenLabs voice', previewUrl: v.preview_url,
  }));
  elevenCache = { at: Date.now(), voices };
  return voices;
}

async function allVoices() {
  const errors = {};
  const out = [];
  if (kokoro.status === 'error') errors.kokoro = kokoro.error;
  out.push(...KOKORO_VOICES.map(([id, name, gender, lang, grade, desc]) => ({
    id, provider: 'kokoro', name, label: name, lang, category: 'natural', quality: 'neural', gender,
    tags: ['neural', 'free', 'offline', `grade ${grade}`], description: desc, realism: GRADE_REALISM[grade] || 3,
  })));
  out.push(...f5Voices(), ...indicVoices());
  if (cb.installed) {
    out.push({ id: 'default', provider: 'chatterbox', name: 'Aria', label: 'Aria · Expressive', lang: 'multi', category: 'natural', quality: 'expressive', gender: 'female',
      tags: ['expressive', 'free', 'emotion control', '23 languages'], description: 'Built-in Chatterbox voice: natural, emotional delivery', realism: 4.7 });
    for (const kid of CB_FROM_KOKORO) {
      const k = KOKORO_VOICES.find((x) => x[0] === kid); if (!k) continue;
      out.push({ id: 'k:' + kid, provider: 'chatterbox', name: k[1], label: `${k[1]} · Expressive`, lang: 'multi', category: 'natural', quality: 'expressive',
        gender: k[2], tags: ['expressive', 'free', 'emotion control', '23 languages'], description: `${k[5]}, with expressive, human-like delivery`, realism: 4.6 });
    }
  }
  try {
    out.push(...(await systemVoices()).map((v) => ({
      ...v, realism: v.quality === 'premium' ? 3.2 : v.quality === 'enhanced' ? 2.6 : v.category === 'natural' ? 1.6 : v.category === 'classic' ? 1 : 0.6,
    })));
  } catch (e) { errors.system = e.message; }
  if (key('openai')) out.push(...OPENAI_VOICES.map(([id, d, g]) => ({
    id, provider: 'openai', name: id[0].toUpperCase() + id.slice(1), label: id, lang: 'multi', category: 'natural',
    quality: 'premium', gender: g, tags: ['multilingual', 'style prompts'], description: d, realism: 4.4,
  })));
  if (key('gemini')) out.push(...GEMINI_VOICES.map(([id, d, g]) => ({
    id, provider: 'gemini', name: id, label: id, lang: 'multi', category: 'natural', quality: 'premium',
    gender: g, tags: ['multilingual', 'style prompts'], description: d, realism: 4.3,
  })));
  try { out.push(...(await elevenVoices()).map((v) => ({ ...v, realism: 5 }))); } catch (e) { errors.elevenlabs = e.message; }
  out.unshift(...customVoices.map((c) => ({
    id: c.id, provider: 'custom', name: c.name, label: c.name, lang: c.base.lang || 'multi', category: 'custom', quality: 'custom',
    gender: c.base.gender || '', tags: ['my voice', `based on ${c.base.label}`], description: c.description || `Custom voice built on ${c.base.label}`,
    base: c.base, recipe: c.settings, owned: true, moods: c.moods || null, pro: c.pro || null,
    realism: Math.max(0.5, (c.base.id?.startsWith('pro:') ? 4.9 : c.base.id?.startsWith('clone:') || c.base.id?.startsWith('rec:') ? 4.8 : out.find((v) => v.provider === c.base.provider && v.id === c.base.id)?.realism || 2) - (c.settings?.effect && c.settings.effect !== 'none' ? 2 : 0)),
  })));
  out.sort((a, b) => (b.category === 'custom') - (a.category === 'custom') || (b.realism || 0) - (a.realism || 0));
  return { voices: out, errors };
}

// ---------------------------------------------------------------- TTS providers → raw audio file path
// Cloud and macOS voices get the whole script at once; paragraphs keep their breaks.
const joinSpeak = (units) => units.map((u) => u.speak + (u.para ? '\n\n' : ' ')).join('').trim();
async function ttsSystem(units, voiceId, s) {
  const text = joinSpeak(units);
  const out = tmpFile('aiff');
  const rate = Math.round(180 * (s.nativeSpeed || 1));
  await run('say', ['-v', voiceId, '-r', String(rate), '-o', out, '--', text], { maxBuffer: 1 << 26, timeout: 10 * 60e3 });
  return out;
}
async function ttsOpenAI(units, voiceId, s) {
  const text = joinSpeak(units);
  if (!key('openai')) throw new Error('Add an OpenAI API key in Settings.');
  const model = s.model || config.models.openaiTts;
  const parts = [];
  for (const chunk of chunkText(text, 3500)) {
    const body = { model, voice: voiceId, input: chunk, response_format: 'mp3' };
    if (!/^tts-1/.test(model)) body.instructions = s.instructions || NATURAL_STYLE;
    if (s.nativeSpeed && s.nativeSpeed !== 1) body.speed = s.nativeSpeed;
    const buf = await httpAudio('https://api.openai.com/v1/audio/speech', {
      method: 'POST', headers: { Authorization: `Bearer ${key('openai')}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const f = tmpFile('mp3'); await fsp.writeFile(f, buf); parts.push(f);
  }
  return joinParts(parts);
}
async function ttsEleven(units, voiceId, s) {
  const text = joinSpeak(units);
  if (!key('elevenlabs')) throw new Error('Add an ElevenLabs API key in Settings.');
  const parts = [];
  for (const chunk of chunkText(text, 4500)) {
    const buf = await httpAudio(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
      method: 'POST', headers: { 'xi-api-key': key('elevenlabs'), 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify({
        text: chunk, model_id: s.model || config.models.elevenlabs,
        voice_settings: {
          stability: s.stability ?? 0.5, similarity_boost: s.similarity ?? 0.75, style: s.style ?? 0,
          use_speaker_boost: true, speed: s.nativeSpeed || 1,
        },
      }),
    });
    const f = tmpFile('mp3'); await fsp.writeFile(f, buf); parts.push(f);
  }
  return joinParts(parts);
}
async function ttsGemini(units, voiceId, s) {
  const text = joinSpeak(units);
  if (!key('gemini')) throw new Error('Add a Google Gemini API key in Settings.');
  const model = s.model || config.models.geminiTts;
  const parts = [];
  for (const chunk of chunkText(text, 3000)) {
    const prompt = `${(s.instructions || NATURAL_STYLE).trim().replace(/[.:]$/, '')}:\n${chunk}`;
    const j = await httpJson(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', headers: { 'x-goog-api-key': key('gemini'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceId } } } },
      }),
    });
    const data = j?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData?.data;
    if (!data) throw new Error('Gemini returned no audio: ' + JSON.stringify(j).slice(0, 200));
    const pcm = tmpFile('pcm'); await fsp.writeFile(pcm, Buffer.from(data, 'base64'));
    const wav = tmpFile('wav');
    await ffmpeg(['-f', 's16le', '-ar', '24000', '-ac', '1', '-i', pcm, wav]);
    await rmQuiet(pcm); parts.push(wav);
  }
  return joinParts(parts);
}
async function joinParts(parts) {
  if (parts.length === 1) return parts[0];
  const out = tmpFile('wav');
  const inputs = parts.flatMap((p) => ['-i', p]);
  await ffmpeg([...inputs, '-filter_complex', parts.map((_, i) => `[${i}:a]`).join('') + `concat=n=${parts.length}:v=0:a=1[a]`, '-map', '[a]', out]);
  await rmQuiet(...parts);
  return out;
}

// ---------------------------------------------------------------- Chatterbox: free expressive engine (emotion, cloning, 23 languages)
const CB_DIR = path.join(here, 'engines', 'chatterbox');
const CB_PY = path.join(CB_DIR, '.venv', 'bin', 'python');
const CB_PORT = Number(process.env.CHATTERBOX_PORT || 5174);
const REFS = path.join(DATA, 'refs'); const CLONES = path.join(DATA, 'clones');
for (const d of [REFS, CLONES]) fs.mkdirSync(d, { recursive: true });
const cb = { installed: fs.existsSync(CB_PY), proc: null, health: null };
const CB_LANGS = { en: 'English', hi: 'Hindi', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese', ru: 'Russian', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', ar: 'Arabic', tr: 'Turkish', nl: 'Dutch', pl: 'Polish', sv: 'Swedish', da: 'Danish', no: 'Norwegian', fi: 'Finnish', el: 'Greek', he: 'Hebrew', ms: 'Malay', sw: 'Swahili' };
// Expressive versions of the best neural voices: Chatterbox clones each from a short Kokoro sample.
const CB_FROM_KOKORO = ['af_heart', 'af_bella', 'af_nicole', 'bf_emma', 'am_michael', 'am_fenrir', 'am_puck', 'bm_george', 'bm_fable', 'af_sarah'];
const REF_TEXT = "Hey, thanks for stopping by! So here's the thing: I've been looking into this for weeks, and honestly, the results surprised me. Want to know why? Let's take a closer look, step by step, and I'll show you exactly what I found.";

// Talk to the helper with plain http: generations can run longer than fetch's default timeouts.
function cbCall(method, route, body, timeoutMs = 0) { return sideCall(CB_PORT, 'Expressive engine', method, route, body, timeoutMs); }
function sideCall(port, label, method, route, body, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({ host: '127.0.0.1', port, method, path: route, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let j = {}; try { j = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
        res.statusCode >= 400 ? reject(new Error(`${label}: ` + (j.error || res.statusCode))) : resolve(j);
      });
    });
    req.on('error', reject);
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    if (data) req.write(data);
    req.end();
  });
}
async function cbStart() {
  if (!cb.installed) return;
  try { cb.health = await cbCall('GET', '/health', null, 1500); return; } catch {} // already running
  console.log('  Starting expressive voice engine (Chatterbox)…');
  cb.proc = spawn(CB_PY, [path.join(CB_DIR, 'server.py')], {
    env: { ...process.env, HF_HOME: path.join(DATA, 'models', 'hf'), PYTORCH_ENABLE_MPS_FALLBACK: '1', CHATTERBOX_PORT: String(CB_PORT) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  cb.proc.stderr.on('data', (d) => { const t = d.toString(); if (/\[chatterbox\]|Error|error/.test(t)) process.stderr.write('  ' + t.trim().split('\n').slice(-1)[0] + '\n'); });
  cb.proc.on('exit', (code) => { cb.proc = null; cb.health = null; if (code) console.error('  Expressive engine stopped (code ' + code + ')'); });
}
async function cbReady() {
  for (let i = 0; i < 120; i++) {
    try { cb.health = await cbCall('GET', '/health', null, 1500); return cb.health; } catch {}
    if (i === 0 && !cb.proc) await cbStart();
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('The expressive engine did not start. Check the terminal for errors.');
}
for (const sig of ['exit', 'SIGINT', 'SIGTERM']) process.on(sig, () => { cb.proc?.kill(); if (sig !== 'exit') process.exit(0); });

async function cbRef(voiceId, s = {}) {
  if (voiceId === 'default') return null;
  if (voiceId.startsWith('pro:')) return proRef(voiceId.slice(4), 'chatterbox', s.mood);
  if (voiceId.startsWith('clone:')) {
    const f = path.join(CLONES, voiceId.slice(6).replace(/[^\w-]/g, '') + '.wav');
    if (!fs.existsSync(f)) throw new Error('The recording for this cloned voice is missing.');
    return f;
  }
  if (voiceId.startsWith('k:')) {
    const kid = voiceId.slice(2).replace(/[^\w]/g, '');
    const f = path.join(REFS, `kokoro_${kid}.wav`);
    if (!fs.existsSync(f)) { const r = await ttsKokoro(buildUnits('kokoro', REF_TEXT, {}), kid, { rhythm: true }); await fsp.rename(r.file, f); }
    return f;
  }
  throw new Error('Unknown expressive voice ' + voiceId);
}
async function ttsChatterbox(units, voiceId, s) {
  if (!cb.installed) throw new Error('The expressive engine is not installed. Run scripts/setup-chatterbox.sh (see README).');
  const r0 = await cbRef(voiceId, s);
  const ref = r0 && typeof r0 === 'object' ? r0.ref : r0; const refAll = r0 && typeof r0 === 'object' ? r0.ref_all : null;
  await cbReady();
  const rhythm = s.rhythm !== false;
  const out = tmpFile('wav');
  const r = await cbCall('POST', '/tts', {
    units: units.map((u) => ({ text: u.speak, pause_ms: pauseMs(u, rhythm) })), out, ref, ref_all: refAll, check_voice: !!ref && s.autoFix !== false,
    model: s.cbModel || 'turbo', language: s.language || 'en', seed: s.seed, retries: s.autoFix === false ? 0 : 2,
    exaggeration: s.emotion ?? 0.5, cfg: s.pace ?? 0.5, temperature: s.temperature ?? 0.8,
  });
  return { file: out, segments: r.segments, qa: r.qa };
}

// ---------------------------------------------------------------- Indian languages: Indic Parler-TTS (+ MMS fallback)
const IN_DIR = path.join(here, 'engines', 'indic');
const IN_PY = path.join(IN_DIR, '.venv', 'bin', 'python');
const IN_PORT = Number(process.env.INDIC_PORT || 5175);
const ind = { installed: fs.existsSync(IN_PY), proc: null };
// From AI4Bharat's model card. [language, code, mms iso-639-3, speakers (★ = recommended), female names]
const INDIC = [
  ['Malayalam', 'ml', 'mal', ['Anjali★', 'Harish★', 'Anju'], ['Anjali', 'Anju']],
  ['Tamil', 'ta', 'tam', ['Jaya★', 'Kavitha'], ['Jaya', 'Kavitha']],
  ['Telugu', 'te', 'tel', ['Prakash★', 'Lalitha★', 'Kiran'], ['Lalitha']],
  ['Kannada', 'kn', 'kan', ['Suresh★', 'Anu★', 'Chetan', 'Vidya'], ['Anu', 'Vidya']],
  ['Hindi', 'hi', 'hin', ['Rohit★', 'Divya★', 'Aman', 'Rani'], ['Divya', 'Rani']],
  ['Bengali', 'bn', 'ben', ['Arjun★', 'Aditi★', 'Tapan', 'Rashmi', 'Arnav', 'Riya'], ['Aditi', 'Rashmi', 'Riya']],
  ['Marathi', 'mr', 'mar', ['Sanjay★', 'Sunita★', 'Nikhil', 'Radha', 'Varun', 'Isha'], ['Sunita', 'Radha', 'Isha']],
  ['Gujarati', 'gu', 'guj', ['Yash★', 'Neha★'], ['Neha']],
  ['Punjabi', 'pa', 'pan', ['Divjot★', 'Gurpreet★'], ['Divjot']],
  ['Odia', 'or', 'ory', ['Manas★', 'Debjani★'], ['Debjani']],
  ['Assamese', 'as', 'asm', ['Amit★', 'Sita★', 'Poonam', 'Rakesh'], ['Sita', 'Poonam']],
  ['Nepali', 'ne', 'npi', ['Amrita★'], ['Amrita']],
  ['Sanskrit', 'sa', null, ['Aryan★'], []],
  ['Manipuri', 'mni', null, ['Laishram★', 'Ranjit★'], []],
  ['Bodo', 'brx', null, ['Bikram★', 'Maya★', 'Kalpana'], ['Maya', 'Kalpana']],
  ['Dogri', 'doi', null, ['Karan★'], []],
  ['Chhattisgarhi', 'hne', null, ['Bhanu★', 'Champa★'], ['Champa']],
  ['Indian English', 'en', null, ['Thoma★', 'Mary★', 'Swapna', 'Dinesh', 'Meera', 'Jatin', 'Aakash', 'Sneha', 'Kabir', 'Tisha', 'Priya', 'Tarun', 'Gauri', 'Nisha', 'Raghav', 'Kavya', 'Ravi', 'Vikas'], ['Mary', 'Swapna', 'Meera', 'Sneha', 'Tisha', 'Priya', 'Gauri', 'Nisha', 'Kavya']],
];
function indicVoices() {
  if (!ind.installed) return [];
  const out = [];
  for (const [lang, code, iso3, speakers, fem] of INDIC) {
    for (const sp of speakers) {
      const name = sp.replace('★', ''); const rec = sp.endsWith('★');
      out.push({ id: `p:${name}:${code}`, provider: 'indic', name, label: `${name} · ${lang}`, lang: code === 'en' ? 'en-IN' : code,
        category: 'natural', quality: 'neural', gender: fem.includes(name) ? 'female' : 'male',
        tags: ['indian', lang.toLowerCase(), 'free', rec ? 'recommended' : null].filter(Boolean),
        description: `${lang} speaker by AI4Bharat${rec ? ' (recommended)' : ''}`, realism: rec ? 4.2 : 3.9 });
    }
    if (iso3 && code !== 'en') out.push({ id: `m:${iso3}`, provider: 'indic', name: `${lang} Basic`, label: `${lang} Basic (MMS)`, lang: code,
      category: 'natural', quality: 'standard', gender: '', tags: ['indian', lang.toLowerCase(), 'no account needed', 'non-commercial'],
      description: `Meta MMS voice. Works without signup; licence is non-commercial (not for monetized videos)`, realism: 2.6 });
  }
  return out;
}
async function inStart() {
  if (!ind.installed || ind.proc) return;
  try { await sideCall(IN_PORT, 'Indian voices', 'GET', '/health', null, 1500); return; } catch {}
  console.log('  Starting Indian-language voice engine…');
  ind.proc = spawn(IN_PY, [path.join(IN_DIR, 'server.py')], {
    env: { ...process.env, HF_HOME: path.join(DATA, 'models', 'hf'), INDIC_PORT: String(IN_PORT), ...(key('huggingface') ? { HF_TOKEN: key('huggingface') } : {}) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  ind.proc.stderr.on('data', (d) => { const t = d.toString(); if (/\[indic\]/.test(t)) process.stderr.write('  ' + t.trim().split('\n').slice(-1)[0] + '\n'); });
  ind.proc.on('exit', () => { ind.proc = null; });
}
function inRestart() { if (ind.proc) { ind.proc.kill(); ind.proc = null; } }
async function inReady() {
  for (let i = 0; i < 90; i++) {
    try { return await sideCall(IN_PORT, 'Indian voices', 'GET', '/health', null, 1500); } catch {}
    if (!ind.proc) await inStart();
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('The Indian-language engine did not start.');
}
process.on('exit', () => ind.proc?.kill());
const PACE = { slow: 'slow', moderate: 'moderate', fast: 'slightly fast' };
// Speaking styles. Indic Parler-TTS is steered by a plain-English description of the delivery.
const INDIC_STYLES = {
  talkative: (n) => `${n} speaks in a lively, chatty and casual conversational way, like a friendly YouTuber talking to friends, with animated, expressive intonation and natural ups and downs in pitch`,
  natural: (n) => `${n}'s voice is slightly expressive and animated, in a natural conversational tone`,
  story: (n) => `${n} narrates like a warm, engaging storyteller, very expressive and animated, with dramatic pauses and emphasis`,
  calm: (n) => `${n}'s voice is calm, soft and soothing, gently expressive`,
  news: (n) => `${n} reads clearly and formally like a news anchor, confident and steady`,
};
async function ttsIndic(allUnits, voiceId, s) {
  if (!ind.installed) throw new Error('The Indian-language engine is not installed. Run scripts/setup-indic.sh.');
  const [kind, a, code] = voiceId.split(':');
  const units = allUnits.map((u) => ({ text: u.speak, pause_ms: pauseMs(u, s.rhythm !== false) }));
  const out = tmpFile('wav');
  const common = { units, out, seed: s.seed, retries: s.autoFix === false ? 0 : 2 };
  await inReady();
  if (kind === 'm') {
    const r = await sideCall(IN_PORT, 'Indian voices', 'POST', '/tts', { ...common, engine: 'mms', lang3: a });
    return { file: out, segments: r.segments, qa: r.qa };
  }
  if (!key('huggingface')) throw new Error('HF_ACCESS: Indic Parler-TTS needs a free Hugging Face token. See Settings → Indian-language voices.');
  const emotion = s.indicEmotion && s.indicEmotion !== 'neutral' ? `, sounding ${s.indicEmotion}` : '';
  const style = (INDIC_STYLES[s.indicStyle] || INDIC_STYLES.talkative)(a);
  const pace = s.indicPace || (s.indicStyle === 'calm' ? 'slow' : (s.indicStyle || 'talkative') === 'talkative' ? 'fast' : 'moderate');
  const description = `${style}, speaking at a ${PACE[pace]} pace${emotion}, `
    + `with a ${s.indicPitch || 'moderate'} pitch. The recording is of very high quality, with the speaker's voice sounding clear and very close up, with no background noise.`;
  const r = await sideCall(IN_PORT, 'Indian voices', 'POST', '/tts', { ...common, engine: 'parler', description });
  void code;
  return { file: out, segments: r.segments, qa: r.qa };
}

// ---------------------------------------------------------------- IndicF5: natural Indian-language speech cloned from a real recording
const F5_DIR = path.join(here, 'engines', 'indicf5');
const F5_PY = path.join(F5_DIR, '.venv', 'bin', 'python');
const F5_PORT = Number(process.env.INDICF5_PORT || 5176);
const F5_REFS = path.join(DATA, 'f5refs');
const f5 = { installed: fs.existsSync(F5_PY), proc: null };
const F5_LANGS = { ml: 'Malayalam', ta: 'Tamil', te: 'Telugu', kn: 'Kannada', hi: 'Hindi', bn: 'Bengali', mr: 'Marathi', gu: 'Gujarati', pa: 'Punjabi', or: 'Odia', as: 'Assamese' };
// Built-in reference voices: [id, display name, gender, description]
const F5_BUILTIN = [
  ['anjali_talk', 'Anjali Natural', 'female', 'Malayalam voice with a chatty, talkative delivery'],
  ['pan_f_happy', 'Simran (real voice)', 'female', 'Cloned from a real speaker’s cheerful recording (AI4Bharat sample)'],
];
fs.mkdirSync(F5_REFS, { recursive: true });
// Transcripts ship with the app; the audio is created on first use (it can't be redistributed / depends on your models).
function f5Refs() { try { return JSON.parse(fs.readFileSync(path.join(F5_DIR, 'refs.json'), 'utf8')); } catch { return {}; } }
async function ensureF5Ref(id) {
  const wav = path.join(F5_REFS, `${id}.wav`); if (fs.existsSync(wav)) return wav;
  const r = f5Refs()[id]; if (!r) throw new Error('Unknown reference voice ' + id);
  if (r.source === 'hf') {
    await f5Ready(); await sideCall(F5_PORT, 'Natural Indian voices', 'POST', '/fetchref', { repo_file: r.file, out: wav });
  } else if (r.source === 'parler') {
    const g = await runProvider('indic', buildUnits('indic', r.text, {}, r.voice), r.voice, { indicStyle: 'talkative' });
    await ffmpeg(['-i', g.file, '-ac', '1', '-ar', '24000', wav]); await rmQuiet(g.file);
  }
  return wav;
}
function f5Voices() {
  if (!f5.installed) return [];
  const refs = f5Refs();
  return F5_BUILTIN.filter(([id]) => refs[id]).map(([id, name, gender, desc]) => ({
    id: 'ref:' + id, provider: 'indicf5', name, label: `${name} · Indian languages`, lang: 'ml', category: 'natural', quality: 'neural',
    gender, tags: ['natural', 'free', 'malayalam', 'tamil', 'hindi', '11 Indian languages'], description: `${desc}. Speaks Malayalam, Tamil, Telugu, Kannada, Hindi and more`, realism: 4.5,
  }));
}
async function f5Start() {
  if (!f5.installed || f5.proc) return;
  try { await sideCall(F5_PORT, 'Natural Indian voices', 'GET', '/health', null, 1500); return; } catch {}
  console.log('  Starting natural Indian voice engine (IndicF5)…');
  f5.proc = spawn(F5_PY, [path.join(F5_DIR, 'server.py')], {
    env: { ...process.env, HF_HOME: path.join(DATA, 'models', 'hf'), INDICF5_PORT: String(F5_PORT), ...(key('huggingface') ? { HF_TOKEN: key('huggingface') } : {}) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  f5.proc.stderr.on('data', (d) => { const t = d.toString(); if (/\[indicf5\]/.test(t)) process.stderr.write('  ' + t.trim().split('\n').slice(-1)[0] + '\n'); });
  f5.proc.on('exit', () => { f5.proc = null; });
}
async function f5Ready() {
  for (let i = 0; i < 90; i++) {
    try { return await sideCall(F5_PORT, 'Natural Indian voices', 'GET', '/health', null, 1500); } catch {}
    if (!f5.proc) await f5Start();
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('The natural Indian voice engine did not start.');
}
process.on('exit', () => f5.proc?.kill());
async function f5Ref(voiceId, s = {}) {
  if (voiceId.startsWith('pro:')) return proRef(voiceId.slice(4), 'indicf5', s.mood);
  if (voiceId.startsWith('ref:')) {
    const id = voiceId.slice(4).replace(/[^\w]/g, ''); const r = f5Refs()[id];
    if (!r) throw new Error('That voice reference is missing.');
    return { ref: await ensureF5Ref(id), ref_text: r.text };
  }
  if (voiceId.startsWith('rec:')) {
    const id = voiceId.slice(4).replace(/[^\w-]/g, '');
    const ref = path.join(CLONES, `${id}.wav`); const txt = path.join(CLONES, `${id}.txt`);
    if (!fs.existsSync(ref) || !fs.existsSync(txt)) throw new Error('The recording for this voice is missing.');
    return { ref, ref_text: fs.readFileSync(txt, 'utf8') };
  }
  throw new Error('Unknown voice ' + voiceId);
}
async function ttsIndicF5(units, voiceId, s) {
  if (!f5.installed) throw new Error('The natural Indian voice engine is not installed. Run scripts/setup-indicf5.sh.');
  if (!key('huggingface')) throw new Error('HF_ACCESS: IndicF5 needs your free Hugging Face token. See Settings → Indian-language voices.');
  const { ref, ref_text, ref_all } = await f5Ref(voiceId, s);
  const check = s.autoFix !== false && cb.installed; if (check) await cbReady().catch(() => {});
  await f5Ready();
  const out = tmpFile('wav');
  const r = await sideCall(F5_PORT, 'Natural Indian voices', 'POST', '/tts', {
    units: units.map((u) => ({ text: u.speak, pause_ms: pauseMs(u, s.rhythm !== false) })), out, ref, ref_text, ref_all, check_voice: check,
    seed: s.seed, retries: s.autoFix === false ? 0 : 2, speed: s.nativeSpeed || 1, nfe: s.f5Quality === 'fast' ? 16 : 32,
  });
  return { file: out, segments: r.segments, qa: r.qa };
}

// ---------------------------------------------------------------- Pro voice profiles (own-voice studio)
// A profile = many short guided takes in different moods. Each take is cleaned and scored; building the
// voice picks the best material, test-generates several candidate references and keeps the one whose
// voiceprint matches the speaker best. Moods get their own references.
const PROFILES = path.join(DATA, 'profiles'); fs.mkdirSync(PROFILES, { recursive: true });
const INDIAN_F5 = new Set(['ml', 'ta', 'te', 'kn', 'hi', 'bn', 'mr', 'gu', 'pa', 'or', 'as']);
const MOODS = ['normal', 'excited', 'calm'];
const TEST_LINES = {
  en: 'Thanks so much for watching, and I will see you in the next one. Take care!',
  ml: 'നിങ്ങൾക്ക് ഈ വീഡിയോ ഇഷ്ടപ്പെട്ടെങ്കിൽ ഒന്ന് ഷെയർ ചെയ്യണേ, നമുക്ക് അടുത്ത വീഡിയോയിൽ കാണാം.',
  hi: 'वीडियो देखने के लिए बहुत शुक्रिया, अगले वीडियो में फिर मिलते हैं।',
  ta: 'வீடியோ பார்த்ததற்கு ரொம்ப நன்றி, அடுத்த வீடியோவில் சந்திப்போம்.',
};
const pdir = (id) => path.join(PROFILES, id.replace(/[^\w-]/g, ''));
async function loadProfile(id) {
  try { return JSON.parse(await fsp.readFile(path.join(pdir(id), 'profile.json'), 'utf8')); } catch { throw new Error('That voice profile no longer exists.'); }
}
const saveProfile = (p) => fsp.writeFile(path.join(pdir(p.id), 'profile.json'), JSON.stringify(p, null, 1));
const cos = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const unit = (v) => { const n = Math.hypot(...v); return v.map((x) => x / n); };
const centroid = (vs) => unit(vs[0].map((_, i) => vs.reduce((s, v) => s + v[i], 0) / vs.length));

// Turn the raw numbers into plain advice. Score 0–100.
function judgeTake(a, others) {
  const issues = []; let score = 100;
  if (!a.speech_sec || a.speech_sec < 1.5) { issues.push('Too short: say the whole sentence'); score -= 60; }
  if (a.snr_db < 15) { issues.push('Too much background noise: find a quieter room'); score -= 45; }
  else if (a.snr_db < 22) { issues.push('Some background noise: a quieter spot will sound cleaner'); score -= 15; }
  if (a.clip_pct > 0.05 || a.peak_db > -0.3) { issues.push('Too loud (distorted): move back from the mic a little'); score -= 35; }
  if (a.speech_db < -38) { issues.push('Too quiet: move closer to the mic'); score -= 25; }
  if (a.embed && others.length >= 2) {
    const sim = cos(a.embed, centroid(others));
    a.consistency = +sim.toFixed(3);
    if (sim < 0.72) { issues.push("Sounds different from your other takes (different mic distance, voice or room?)"); score -= 25; }
  }
  return { score: Math.max(0, score), issues };
}
async function cleanTake(src, out, snr) {
  // Gentle cleanup only: heavy denoising makes clones sound artificial.
  const af = ['highpass=f=70', ...(snr < 28 ? ['afftdn=nf=-30:tn=1'] : []),
    'silenceremove=start_periods=1:start_threshold=-45dB:stop_periods=-1:stop_duration=0.4:stop_threshold=-45dB:stop_silence=0.25',
    'loudnorm=I=-20:TP=-2:LRA=11', 'aresample=24000'];
  await ffmpeg(['-i', src, '-af', af.join(','), '-ac', '1', '-ar', '24000', out]);
}
// Join takes into one reference clip (with matching transcript), up to maxSec.
async function joinTakes(takes, dir, name, maxSec) {
  const chosen = []; let t = 0;
  for (const k of takes) { if (t >= maxSec * 0.7 && chosen.length) break; if (t + k.dur > maxSec && chosen.length) continue; chosen.push(k); t += k.dur; }
  const out = path.join(dir, `${name}.wav`);
  if (chosen.length === 1) await fsp.copyFile(chosen[0].file, out);
  else {
    const g = chosen.map((_, i) => `[${i}:a]apad=pad_dur=0.25[a${i}]`).join(';') + ';' + chosen.map((_, i) => `[a${i}]`).join('') + `concat=n=${chosen.length}:v=0:a=1[o]`;
    await ffmpeg([...chosen.flatMap((k) => ['-i', k.file]), '-filter_complex', g, '-map', '[o]', '-ac', '1', '-ar', '24000', out]);
  }
  return { file: out, text: chosen.map((k) => k.text.trim()).join(' '), takes: chosen.map((k) => k.id), sec: +t.toFixed(1) };
}
function proRef(pid, engine, mood) {
  const dir = pdir(pid); let p;
  try { p = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')); } catch { throw new Error('That voice profile no longer exists.'); }
  const b = p.build?.[engine]; if (!b) throw new Error('This voice has not been built for that engine yet. Open Voice Lab → Pro voice studio and click Build.');
  const r = b.refs[mood] || b.refs.normal;
  return { ref: path.join(dir, r.file), ref_text: r.text, ref_all: b.all.map((f) => path.join(dir, f)) };
}
async function buildProfile(p) {
  const dir = pdir(p.id);
  const good = p.takes.filter((k) => k.score >= 55 && k.embed);
  if (good.length < 3) throw new Error(`Need at least 3 good takes to build a voice (you have ${good.length}). Record a few more.`);
  const cen = centroid(good.map((k) => k.embed));
  for (const k of good) { k.consistency = +cos(k.embed, cen).toFixed(3); k.rank = k.score / 100 * 0.5 + Math.min(1, Math.max(0, (k.snr_db - 15) / 25)) * 0.2 + k.consistency * 0.3; }
  const items = (list) => list.sort((a, b) => b.rank - a.rank).map((k) => ({ id: k.id, file: path.join(dir, 'takes', `${k.id}.wav`), text: k.text, dur: k.analysis.duration }));
  const lang = p.lang;
  const engines = [];
  if (INDIAN_F5.has(lang) && f5.installed) engines.push('indicf5');
  if (cb.installed) engines.push('chatterbox');
  if (!engines.length) throw new Error('Install the Expressive or Indian voice engine first (./setup.sh --all).');
  p.build = {}; const report = [];
  for (const engine of engines) {
    const maxSec = engine === 'indicf5' ? 13 : 12;
    const all = items(good.slice());
    // Candidate references: best takes joined, best single long take, and the next-best set.
    const cands = [await joinTakes(all, dir, `${engine}_c1`, maxSec)];
    const longest = all.filter((k) => k.dur >= 5)[0]; if (longest && !cands[0].takes.every((t) => t === longest.id)) cands.push(await joinTakes([longest], dir, `${engine}_c2`, maxSec));
    const rest = all.filter((k) => !cands[0].takes.includes(k.id)); if (rest.length >= 2) cands.push(await joinTakes(rest, dir, `${engine}_c3`, maxSec));
    const testLang = engine === 'chatterbox' ? (CB_LANGS[lang] && lang !== 'ml' ? lang : 'en') : lang;
    const testText = TEST_LINES[testLang] || TEST_LINES.en;
    const allFiles = good.map((k) => path.join(dir, 'takes', `${k.id}.wav`));
    let best = null;
    for (const c of cands) {
      const units = buildUnits(engine, testText, {}, engine === 'indicf5' ? 'ref:x' : 'pro:x').map((u) => ({ text: u.speak, pause_ms: pauseMs(u, true) }));
      const out = tmpFile('wav'); let r;
      if (engine === 'indicf5') { await f5Ready(); await cbReady(); r = await sideCall(F5_PORT, 'Natural Indian voices', 'POST', '/tts', { units, out, ref: c.file, ref_text: c.text, ref_all: allFiles, check_voice: true, retries: 0, seed: 7 }); }
      else { await cbReady(); r = await cbCall('POST', '/tts', { units, out, ref: c.file, ref_all: allFiles, check_voice: true, retries: 0, seed: 7, model: 'turbo', language: testLang }); }
      c.match = r.qa?.voice_match ?? 0; c.sample = out;
      if (!best || c.match > best.match) best = c;
    }
    // Keep the winner's sample so the user can hear it; mood references built the same way.
    const sampleName = `${engine}_sample.wav`; await fsp.copyFile(best.sample, path.join(dir, sampleName));
    for (const c of cands) await rmQuiet(c.sample);
    const refs = { normal: { file: path.basename(best.file), text: best.text, sec: best.sec } };
    for (const m of MOODS.filter((x) => x !== 'normal')) {
      const mt = items(good.filter((k) => k.mood === m));
      if (mt.reduce((s, k) => s + k.dur, 0) >= 4) { const j = await joinTakes(mt, dir, `${engine}_${m}`, maxSec); refs[m] = { file: path.basename(j.file), text: j.text, sec: j.sec }; }
    }
    p.build[engine] = { refs, all: good.map((k) => `takes/${k.id}.wav`), match: +best.match.toFixed(3), candidates: cands.map((c) => +c.match.toFixed(3)), sample: sampleName, testLang };
    report.push({ engine, match: best.match, candidates: cands.map((c) => c.match) });
  }
  p.builtAt = new Date().toISOString(); await saveProfile(p);
  // Register the voices: main engine for the profile's language, plus Expressive for English (and 22 other languages).
  customVoices = customVoices.filter((v) => !v.id.startsWith(`cv_pro_${p.id}`));
  for (const engine of engines) {
    const isMain = engine === engines[0];
    customVoices.unshift({ id: `cv_pro_${p.id}${isMain ? '' : '_' + engine}`, name: isMain ? p.name : `${p.name} (English & more)`,
      description: `Pro clone · ${Math.round(p.build[engine].match * 100)}% voice match · ${engine === 'indicf5' ? 'Malayalam & Indian languages' : 'English + 22 languages'} · moods: ${Object.keys(p.build[engine].refs).join(', ')}`,
      base: { provider: engine, id: `pro:${p.id}`, label: 'your pro recordings', lang: engine === 'indicf5' ? lang : 'multi', gender: '' },
      settings: { pitch: 0, speed: 1, effect: 'none' }, pro: p.id, moods: Object.keys(p.build[engine].refs), createdAt: new Date().toISOString() });
  }
  await saveCustom();
  return report;
}

const PROVIDERS = { indicf5: ttsIndicF5, indic: ttsIndic, chatterbox: ttsChatterbox, kokoro: ttsKokoro, system: ttsSystem, openai: ttsOpenAI, elevenlabs: ttsEleven, gemini: ttsGemini };

// ---------------------------------------------------------------- effects (work on every provider)
const EFFECTS = {
  none: { label: 'None', af: [] },
  deep: { label: 'Deep / Narrator', pitch: -3, af: ['bass=g=4'] },
  giant: { label: 'Giant / Monster', pitch: -7, af: ['bass=g=6', 'aecho=0.8:0.6:40:0.3'] },
  chipmunk: { label: 'Chipmunk', pitch: 7, af: [] },
  kid: { label: 'Kid-like', pitch: 4, af: [] },
  robot: { label: 'Robot', af: ["afftfilt=real='hypot(re,im)*sin(0)':imag='hypot(re,im)*cos(0)':win_size=512:overlap=0.75", 'aecho=0.8:0.5:20:0.4'] },
  alien: { label: 'Alien', pitch: 3, af: ['vibrato=f=6:d=0.4', 'aecho=0.8:0.6:30:0.3'] },
  radio: { label: 'Old Radio', af: ['highpass=f=300', 'lowpass=f=3200', 'acompressor=threshold=0.1:ratio=6', 'volume=1.6'] },
  phone: { label: 'Telephone', af: ['highpass=f=450', 'lowpass=f=3400', 'volume=1.8'] },
  cave: { label: 'Cave / Echo', af: ['aecho=0.8:0.88:120:0.45'] },
  hall: { label: 'Big Hall', af: ['aecho=0.8:0.9:400|800:0.3|0.2'] },
  ghost: { label: 'Ghost', pitch: -2, af: ['tremolo=f=5:d=0.4', 'aecho=0.8:0.9:500:0.4'] },
  megaphone: { label: 'Megaphone', af: ['highpass=f=600', 'lowpass=f=4000', 'acrusher=bits=8:mix=0.25', 'volume=2'] },
};
function atempoChain(f) {
  const out = []; let x = f;
  while (x > 2) { out.push('atempo=2'); x /= 2; }
  while (x < 0.5) { out.push('atempo=0.5'); x /= 0.5; }
  if (Math.abs(x - 1) > 1e-3) out.push(`atempo=${x.toFixed(4)}`);
  return out;
}
function buildFilters(s) {
  const fx = EFFECTS[s.effect] || EFFECTS.none;
  const semis = (Number(s.pitch) || 0) + (fx.pitch || 0);
  const speed = Number(s.speed) || 1;
  const af = [];
  if (semis) { const p = Math.pow(2, semis / 12); af.push(`asetrate=44100*${p.toFixed(5)}`, 'aresample=44100', ...atempoChain(1 / p)); }
  af.push(...atempoChain(speed));
  // "Human polish": what a real voice recorded on a good mic in a treated room sounds like.
  if (s.polish !== false) af.push(
    'highpass=f=70', 'equalizer=f=160:t=o:w=1.2:g=1.8', 'equalizer=f=320:t=o:w=1:g=-1', 'equalizer=f=3200:t=o:w=1.6:g=1.2',
    'equalizer=f=8500:t=o:w=1.5:g=-1.5', 'deesser=i=0.35', 'acompressor=threshold=-20dB:ratio=2.5:attack=12:release=180:makeup=2',
    'aecho=0.9:0.9:14|29:0.05|0.03',
  );
  af.push(...fx.af);
  if (s.normalize) af.push('loudnorm=I=-14:TP=-1.5:LRA=11');
  return af;
}
// libmp3lame intermittently rejects frames coming out of long filter chains ("inadequate AVFrame plane padding").
// Re-framing into fresh 1152-sample frames (one MP3 frame) right before the encoder avoids it.
const MP3_REFRAME = 'aresample=44100,asetnsamples=n=1152:p=1';
async function finalize(raw, s, outPath) {
  // Resample to 44.1k first so the pitch math (asetrate=44100*p) is right for every provider.
  const af = ['aresample=44100', ...buildFilters(s), ...(outPath.endsWith('.mp3') ? [MP3_REFRAME] : [])];
  const enc = outPath.endsWith('.mp3') ? ['-c:a', 'libmp3lame', '-b:a', '192k'] : ['-c:a', 'pcm_s16le'];
  if (s.roomTone) {
    // Faint room noise under the voice: dead-silent gaps are a giveaway of synthetic audio.
    const graph = `[0:a]${af.join(',')}[v];anoisesrc=color=brown:amplitude=0.0025:sample_rate=44100,lowpass=f=2500[n];[v][n]amix=inputs=2:duration=first:normalize=0${outPath.endsWith('.mp3') ? ',' + MP3_REFRAME : ''}[out]`;
    await ffmpeg(['-i', raw, '-filter_complex', graph, '-map', '[out]', '-ac', '1', ...enc, outPath]);
  } else {
    await ffmpeg(['-i', raw, '-af', af.join(','), '-ac', '1', ...enc, outPath]);
  }
}

// A custom voice is a recipe: a base voice plus pitch/speed/effect/style. User tweaks stack on top.
function resolveVoice(provider, voiceId, settings = {}) {
  if (provider !== 'custom') return { provider, voiceId, settings };
  const c = customVoices.find((v) => v.id === voiceId);
  if (!c) throw new Error('That custom voice no longer exists.');
  const r = c.settings || {};
  return {
    provider: c.base.provider, voiceId: c.base.id,
    settings: {
      ...r, ...settings,
      instructions: settings.instructions || r.instructions,
      pitch: (Number(r.pitch) || 0) + (Number(settings.pitch) || 0),
      speed: (Number(r.speed) || 1) * (Number(settings.speed) || 1),
      effect: settings.effect && settings.effect !== 'none' ? settings.effect : r.effect || 'none',
    },
  };
}
// Sound tags like [laugh] only work on Chatterbox Turbo (and ElevenLabs v3). Strip them elsewhere so they aren't read aloud.
const SOUND_TAGS = /\[(advertisement|angry|chuckle|clear throat|cough|crying|dramatic|fear|gasp|groan|happy|laugh|laughs|narration|sarcastic|shush|sigh|sighs|sniff|surprised|whispering|whispers)\]\s*/gi;
const stripTags = (t) => t.replace(SOUND_TAGS, '').trim();

// Which language rules to read numbers with. Cloud voices read numbers well themselves, so they only get cleanup.
function speechLang(provider, voiceId, s) {
  if (provider === 'kokoro') return 'en';
  if (provider === 'chatterbox') { const l = s.language || 'en'; return l === 'en' || l === 'hi' ? l : 'other'; }
  if (provider === 'indic') {
    const [kind, a, code] = voiceId.split(':');
    const c = kind === 'm' ? INDIC.find((x) => x[2] === a)?.[1] : code;
    return c === 'en' || c === 'ml' || c === 'hi' ? c : 'other';
  }
  if (provider === 'system') return /^en/.test(systemVoicesCache?.find((v) => v.id === voiceId)?.lang || '') ? 'en' : 'other';
  if (provider === 'indicf5') return 'auto';
  return 'cloud';
}
function toSpeak(text, lang, smart) {
  const t = applyLexicon(text, lexicon);
  if (lang === 'auto') { const l = scriptLang(t); lang = l === 'ml' || l === 'hi' ? l : 'other'; } // IndicF5 reads whatever script it's given
  if (smart === false || lang === 'cloud' || lang === 'other') return cleanup(t);
  return lang === 'en' ? englishSpeech(t) : indicSpeech(t, lang);
}
const MAX_UNIT = { kokoro: 380, chatterbox: 260, indic: 180, indicf5: 200 };
function buildUnits(provider, text, s = {}, voiceId = '') {
  const lang = speechLang(provider, voiceId, s);
  return speechUnits(text, MAX_UNIT[provider] || 380)
    .map((u) => ({ ...u, show: stripTags(u.text), speak: toSpeak(u.text, lang, s.smartRead) }))
    .filter((u) => u.speak.replace(SOUND_TAGS, '').trim() || /\[/.test(u.speak));
}
// Same seed for the same voice = the same delivery every time. "New take" bumps it.
function seedFor(provider, voiceId, take = 0) {
  let h = 2166136261;
  for (const c of `${provider}:${voiceId}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return (h % 1_000_000_000) + (Number(take) || 0) * 7919;
}
async function runProvider(provider, units, voiceId, settings) {
  const fn = PROVIDERS[provider]; if (!fn) throw new Error('Unknown provider ' + provider);
  const r = await fn(units, voiceId, { ...settings, seed: seedFor(provider, voiceId, settings.take) });
  return typeof r === 'string' ? { file: r } : r;
}

// ---------------------------------------------------------------- subtitles
function splitCue(text, max = 84) {
  if (text.length <= max) return [text];
  const out = []; let cur = '';
  for (const w of text.split(/\s+/)) {
    if (cur && (cur + ' ' + w).length > max) { out.push(cur); cur = w; } else cur = cur ? cur + ' ' + w : w;
  }
  if (cur) out.push(cur);
  return out;
}
// segments: [start, end] per unit in raw-audio seconds. Missing (cloud voices) → estimated from text length.
function buildSubs(units, segments, rawDur, speed = 1) {
  let segs = segments;
  if (!segs || segs.length !== units.length) {
    const w = units.map((u) => Math.max(4, u.speak.length)); const sum = w.reduce((a, b) => a + b, 0); let t = 0;
    segs = units.map((u, i) => { const d = (rawDur * w[i]) / sum; const seg = [t, t + d * 0.93]; t += d; return seg; });
  }
  const cues = [];
  units.forEach((u, i) => {
    const show = stripTags(u.show || ''); if (!show) return;
    const parts = splitCue(show); const total = parts.reduce((a, p) => a + p.length, 0);
    let [a] = segs[i]; const span = segs[i][1] - segs[i][0];
    for (const p of parts) { const d = (span * p.length) / total; cues.push({ start: a / speed, end: (a + d) / speed, text: p }); a += d; }
  });
  return cues.map((c) => ({ start: +c.start.toFixed(3), end: +c.end.toFixed(3), text: c.text }));
}
const srtTime = (t) => { const ms = Math.round(t * 1000); const h = Math.floor(ms / 3600000); const m = Math.floor(ms / 60000) % 60; const s = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; };
const toSrt = (subs) => subs.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join('\n');
async function writeSrt(id, subs) { if (subs?.length) await fsp.writeFile(path.join(AUDIO, `${id}.srt`), toSrt(subs)); }
async function exactDuration(file) {
  try { const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]); return parseFloat(stdout) || 0; } catch { return 0; }
}

async function synthesize(req) {
  const { provider, voiceId, settings = {} } = resolveVoice(req.provider, req.voiceId, req.settings);
  const keepTags = (provider === 'chatterbox' && (settings.cbModel || 'turbo') === 'turbo' && (settings.language || 'en') === 'en')
    || (provider === 'elevenlabs' && /v3/.test(settings.model || config.models.elevenlabs));
  const text = keepTags ? req.text : req.text?.replace(SOUND_TAGS, '');
  if (!text?.trim()) throw new Error('Text is empty.');
  const units = buildUnits(provider, text.trim(), settings, voiceId);
  if (!units.length) throw new Error('Nothing to say: the text has no readable words.');
  const r = await runProvider(provider, units, voiceId, settings);
  try {
    const rawDur = await exactDuration(r.file);
    const fmt = settings.format === 'wav' ? 'wav' : 'mp3';
    const id = uid(); const file = `${id}.${fmt}`; const out = path.join(AUDIO, file);
    await finalize(r.file, settings, out);
    const subs = buildSubs(units, r.segments, rawDur, Number(settings.speed) || 1);
    return { id, file, out, fmt, subs, qa: r.qa || null, subsExact: !!r.segments };
  } finally { await rmQuiet(r.file); }
}

// ---------------------------------------------------------------- AI script assistants
const SPOKEN_REGISTER = `When writing in any language other than English, use the everyday SPOKEN form of that language as popular YouTubers from that region actually talk, never formal, literary or textbook style.
For Malayalam this means സംസാരഭാഷ, not അച്ചടിഭാഷ: e.g. "പോവാണ്" not "പോകുന്നു", "ചെയ്യാം" / "ചെയ്യണം" style endings, "അല്ലേ?", "കേട്ടോ", "അപ്പൊ", "ശരിക്കും", "കിടിലൻ" where natural; greet with "ഹായ് ഫ്രണ്ട്സ്" or "ഹലോ ഗയ്സ്" rather than "പ്രിയ സുഹൃത്തുക്കളേ".
Keep common English words people really use (video, subscribe, like, comment, friends, channel, actually, super) written in the script of that language, e.g. വീഡിയോ, സബ്സ്ക്രൈബ്, ഫ്രണ്ട്സ്. The same principle applies to Hindi, Tamil and other languages.`;
const SYSTEM_PROMPT = `You are a scriptwriter for YouTube voiceovers that will be read aloud by text-to-speech.
Write words meant to be heard: short sentences, natural rhythm, contractions, vivid but simple language.
${SPOKEN_REGISTER}
Return ONLY the spoken script text — no titles, no markdown, no stage directions, no notes, unless the user explicitly asks for a different format.`;

const TASKS = {
  write: (o) => `Write a YouTube voiceover script about: ${o.topic}
Target length: about ${o.words || 300} words. Tone: ${o.tone || 'engaging and friendly'}. Audience: ${o.audience || 'general YouTube viewers'}. Language: ${o.language || 'English'}.
${o.notes ? 'Extra notes: ' + o.notes : ''}
Open with a strong hook in the first sentence and end with a short call to action.`,
  humanize: (o) => `Rewrite this script so it sounds like a real person talking off the cuff, not like AI or an announcer. Keep it in the same language; if it isn't English, switch it to the casual spoken style of that language (see your instructions), chatty and friendly.
Use contractions, a mix of short and longer sentences, a rhetorical question or two, and casual connectors ("so", "honestly", "here's the thing").
You may add at most one or two light, natural fillers in the whole script. Avoid clichés like "delve", "in today's fast-paced world" or "unlock". Keep the meaning and the language.\n\n${o.text}`,
  improve: (o) => `Rewrite this script so it sounds natural and engaging when spoken aloud by a voice. Keep the meaning and the language.\n\n${o.text}`,
  shorten: (o) => `Shorten this script by about half while keeping the key points and a natural spoken flow.\n\n${o.text}`,
  expand: (o) => `Expand this script to about twice the length with more detail, examples and storytelling, keeping a natural spoken flow.\n\n${o.text}`,
  translate: (o) => `Translate this script into ${o.language || 'Spanish'}, adapting idioms so it sounds native when spoken.\n\n${o.text}`,
  hooks: (o) => `Write 5 different attention-grabbing opening hooks (1–2 sentences each) for a YouTube video with this script or topic. Number them 1–5, one per line.\n\n${o.text || o.topic}`,
  dialogue: (o) => `Turn this into a conversation between ${o.speakers || 'two speakers, Host and Guest'}.
Format strictly as one line per turn: "Speaker Name: what they say". No other text.\n\n${o.text || o.topic}`,
  expressive: (o) => `Rewrite this script for maximum expressiveness when spoken: add natural pauses using "..." and em dashes, vary sentence length, and emphasize key words with punctuation. Do not add stage directions.\n\n${o.text}`,
  custom: (o) => `${o.prompt}\n\n${o.text || ''}`,
};

async function aiClaude(messages, model) {
  const k = key('anthropic');
  // With no key, the SDK falls back to ANTHROPIC_API_KEY / `ant auth login` credentials.
  const client = k ? new Anthropic({ apiKey: k }) : new Anthropic();
  const m = model || config.models.claude;
  const req = {
    model: m, max_tokens: 16000, system: SYSTEM_PROMPT, messages,
  };
  if (!/haiku-4/.test(m)) req.output_config = { effort: 'medium' };
  // Server-side fallback on a policy decline, where the model supports it.
  if (/opus-5|sonnet-5-5|fable-5/.test(m)) { req.betas = ['server-side-fallback-2026-07-01']; req.fallbacks = 'default'; }
  try {
    const res = await client.beta.messages.create(req);
    if (res.stop_reason === 'refusal') throw new Error('Claude declined this request. Try rephrasing it.');
    return res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error('Claude: invalid or missing API key — add it in Settings.');
    if (e instanceof Anthropic.RateLimitError) throw new Error('Claude: rate limited, wait a moment and retry.');
    if (e instanceof Anthropic.APIError) throw new Error(`Claude ${e.status ?? ''}: ${e.message}`);
    if (/authentication method/i.test(e.message)) throw new Error('Claude is not connected yet: add your Anthropic API key in Settings (or run `ant auth login` and restart the app).');
    throw e;
  }
}
async function aiOpenAICompat(messages, model, baseUrl, apiKey, label) {
  if (!apiKey) throw new Error(`Add an API key for ${label} in Settings.`);
  const j = await httpJson(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages] }),
  });
  return (j.choices?.[0]?.message?.content || '').trim();
}
async function aiGemini(messages, model) {
  if (!key('gemini')) throw new Error('Add a Google Gemini API key in Settings.');
  const j = await httpJson(`https://generativelanguage.googleapis.com/v1beta/models/${model || config.models.gemini}:generateContent`, {
    method: 'POST', headers: { 'x-goog-api-key': key('gemini'), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    }),
  });
  return (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
}
async function aiOllama(messages, model) {
  const j = await httpJson(`${config.ollama.baseUrl.replace(/\/$/, '')}/api/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, stream: false, messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages] }),
  });
  return (j.message?.content || '').trim();
}
async function aiRun({ provider, model, task, options = {}, messages }) {
  const msgs = messages?.length ? messages : [{ role: 'user', content: (TASKS[task] || TASKS.custom)(options) }];
  switch (provider) {
    case 'claude': return aiClaude(msgs, model);
    case 'openai': return aiOpenAICompat(msgs, model || config.models.openai, 'https://api.openai.com/v1', key('openai'), 'OpenAI');
    case 'gemini': return aiGemini(msgs, model);
    case 'ollama': return aiOllama(msgs, model);
    case 'compat': return aiOpenAICompat(msgs, model || config.compat.model, config.compat.baseUrl, key('compat'), config.compat.name);
    default: throw new Error('Unknown AI provider ' + provider);
  }
}
async function aiProviders() {
  const list = [
    { id: 'claude', name: 'Claude (Anthropic)', ready: !!key('anthropic') || !!process.env.ANTHROPIC_AUTH_TOKEN, models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], default: config.models.claude },
    { id: 'openai', name: 'OpenAI', ready: !!key('openai'), models: [config.models.openai, 'gpt-5', 'gpt-5-mini', 'gpt-4.1', 'gpt-4o'].filter((v, i, a) => a.indexOf(v) === i), default: config.models.openai },
    { id: 'gemini', name: 'Google Gemini', ready: !!key('gemini'), models: [config.models.gemini, 'gemini-2.5-pro', 'gemini-2.5-flash'].filter((v, i, a) => a.indexOf(v) === i), default: config.models.gemini },
    { id: 'compat', name: config.compat.name || 'OpenAI-compatible', ready: !!key('compat'), models: [config.compat.model], default: config.compat.model },
    { id: 'ollama', name: 'Ollama (local, free)', ready: false, models: [], default: '' },
  ];
  try {
    const r = await fetch(`${config.ollama.baseUrl.replace(/\/$/, '')}/api/tags`, { signal: AbortSignal.timeout(800) });
    const j = await r.json();
    const o = list.find((p) => p.id === 'ollama');
    o.models = (j.models || []).map((m) => m.name); o.default = o.models[0] || ''; o.ready = o.models.length > 0;
  } catch {}
  return list;
}

// ---------------------------------------------------------------- HTTP plumbing
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.json': 'application/json', '.png': 'image/png', '.srt': 'application/x-subrip; charset=utf-8', '.mp4': 'video/mp4', '.m4a': 'audio/mp4' };
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body) || typeof body === 'string';
  res.writeHead(status, { 'Content-Type': isBuf ? 'text/plain' : 'application/json', ...headers });
  res.end(isBuf ? body : JSON.stringify(body));
}
async function readBody(req) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > 60e6) throw new Error('Upload too large (max ~40 MB of audio).'); chunks.push(c); }
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : {};
}
async function serveFile(req, res, file) {
  try {
    const st = await fsp.stat(file);
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    const range = req.headers.range;
    if (range && /audio|video/.test(type)) {
      const [a, b] = range.replace('bytes=', '').split('-');
      const start = Number(a); const end = b ? Number(b) : st.size - 1;
      res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    const headers = { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' };
    const dl = new URL(req.url, 'http://x').searchParams.get('download');
    if (dl) headers['Content-Disposition'] = `attachment; filename="${dl.replace(/[^\w.\- ]/g, '_')}"`;
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  } catch { send(res, 404, 'Not found'); }
}
const safeJoin = (root, p) => { const f = path.normalize(path.join(root, p)); return f.startsWith(root) ? f : null; };
const mask = (k) => (k ? k.slice(0, 4) + '…' + k.slice(-4) : '');

const routes = {
  'GET /api/status': async () => {
    let ff = true; try { await run('ffmpeg', ['-version']); } catch { ff = false; }
    return { ffmpeg: ff, platform: process.platform, kokoro: kokoro.status, kokoroError: kokoro.error,
      chatterbox: cb.installed ? await cbCall('GET', '/health', null, 1500).then((h) => h.status === 'idle' ? 'ready' : h.status).catch(() => 'starting') : 'not installed',
      indicf5: f5.installed ? await sideCall(F5_PORT, 'Natural Indian voices', 'GET', '/health', null, 1500).then((h) => h.status).catch(() => 'starting') : 'not installed',
      indic: ind.installed ? await sideCall(IN_PORT, 'Indian voices', 'GET', '/health', null, 1500).then((h) => ({ status: h.status, token: !!key('huggingface'), error: h.error })).catch(() => ({ status: 'starting', token: !!key('huggingface') })) : { status: 'not installed' },
      providers: { kokoro: kokoro.status === 'ready', system: process.platform === 'darwin', openai: !!key('openai'), elevenlabs: !!key('elevenlabs'), gemini: !!key('gemini') } };
  },
  'GET /api/voices': async () => allVoices(),
  'GET /api/languages': async () => CB_LANGS,
  'GET /api/effects': async () => Object.entries(EFFECTS).map(([id, e]) => ({ id, label: e.label })),
  'POST /api/tts': async (body) => {
    const { id, file, out, fmt, subs, qa, subsExact } = await synthesize(body);
    const item = {
      id, file, format: fmt, createdAt: new Date().toISOString(), provider: body.provider, voiceId: body.voiceId,
      voiceName: body.voiceName || body.voiceId, text: body.text.slice(0, 2000), chars: body.text.length,
      settings: body.settings || {}, duration: await duration(out), project: body.project || null,
      subs, subsExact, qa, srt: subs.length ? `${id}.srt` : null,
    };
    await writeSrt(id, subs);
    if (!body.noHistory) { history.unshift(item); await saveHistory(); }
    return { ...item, url: `/audio/${file}`, srtUrl: item.srt ? `/audio/${item.srt}` : null };
  },
  'POST /api/preview': async (body) => {
    const r = resolveVoice(body.provider, body.voiceId, body.settings || {});
    const h = crypto.createHash('sha1').update(JSON.stringify([r.provider, r.voiceId, body.text, r.settings])).digest('hex').slice(0, 16);
    const file = path.join(PREVIEWS, `${h}.mp3`);
    if (!fs.existsSync(file)) {
      const g = await runProvider(r.provider, buildUnits(r.provider, body.text, r.settings, r.voiceId), r.voiceId, r.settings);
      try { await finalize(g.file, r.settings, file); } finally { await rmQuiet(g.file); }
    }
    return { url: `/previews/${h}.mp3` };
  },
  'POST /api/merge': async (body) => {
    // body.clips: [{ id (history id), pauseMs }], body.format, body.name
    const clips = (body.clips || []).map((c) => ({ ...c, item: history.find((h) => h.id === c.id) })).filter((c) => c.item);
    if (!clips.length) throw new Error('Nothing to merge yet — generate the lines first.');
    const inputs = []; const labels = [];
    clips.forEach((c, i) => {
      inputs.push('-i', path.join(AUDIO, c.item.file));
      const pad = Math.max(0, Number(c.pauseMs ?? 400)) / 1000;
      labels.push(`[${i}:a]aresample=44100,aformat=channel_layouts=mono,apad=pad_dur=${pad}[a${i}]`);
    });
    const graph = labels.join(';') + ';' + clips.map((_, i) => `[a${i}]`).join('') + `concat=n=${clips.length}:v=0:a=1${body.normalize ? ',loudnorm=I=-14:TP=-1.5:LRA=11' : ''}${body.format === 'wav' ? '' : ',' + MP3_REFRAME}[out]`;
    const fmt = body.format === 'wav' ? 'wav' : 'mp3';
    const id = uid(); const file = `${id}.${fmt}`; const out = path.join(AUDIO, file);
    await ffmpeg([...inputs, '-filter_complex', graph, '-map', '[out]', ...(fmt === 'mp3' ? ['-c:a', 'libmp3lame', '-b:a', '192k'] : []), out]);
    // Subtitles: shift each line's cues by where that line starts in the mix.
    const subs = []; let offset = 0;
    for (const c of clips) {
      for (const q of c.item.subs || []) subs.push({ start: +(q.start + offset).toFixed(3), end: +(q.end + offset).toFixed(3), text: q.text });
      offset += (await exactDuration(path.join(AUDIO, c.item.file))) + Math.max(0, Number(c.pauseMs ?? 400)) / 1000;
    }
    await writeSrt(id, subs);
    const item = {
      id, file, format: fmt, createdAt: new Date().toISOString(), provider: 'mix', voiceId: 'multi',
      voiceName: `Project: ${body.name || 'Untitled'}`, text: clips.map((c) => `${c.item.voiceName}: ${c.item.text}`).join('\n').slice(0, 2000),
      chars: clips.reduce((n, c) => n + c.item.chars, 0), settings: {}, duration: await duration(out), project: body.name || null,
      subs, subsExact: clips.every((c) => c.item.subsExact), srt: subs.length ? `${id}.srt` : null,
    };
    history.unshift(item); await saveHistory();
    return { ...item, url: `/audio/${file}`, srtUrl: item.srt ? `/audio/${item.srt}` : null };
  },
  'GET /api/history': async () => history.filter((h) => !h.project || h.provider === 'mix' || h.music).map((h) => ({ ...h, url: `/audio/${h.file}`, srtUrl: h.srt ? `/audio/${h.srt}` : null, videoUrl: h.video ? `/audio/${h.video}` : null })),
  'DELETE /api/history': async (_b, q) => {
    const i = history.findIndex((h) => h.id === q.get('id'));
    if (i >= 0) {
      const h = history[i];
      await rmQuiet(path.join(AUDIO, h.file), ...[h.srt, h.video, ...Object.values(h.videos || {})].filter(Boolean).map((f) => path.join(AUDIO, f)));
      history.splice(i, 1); await saveHistory();
    }
    return { ok: true };
  },
  'GET /api/settings': async () => ({
    keys: Object.fromEntries(Object.keys(DEFAULT_CONFIG.keys).map((k) => [k, { set: !!key(k), masked: mask(key(k)), fromEnv: !config.keys[k] && !!key(k) }])),
    compat: config.compat, ollama: config.ollama, models: config.models,
  }),
  'POST /api/settings': async (body) => {
    const hfBefore = key('huggingface');
    for (const [k, v] of Object.entries(body.keys || {})) if (k in DEFAULT_CONFIG.keys && typeof v === 'string') config.keys[k] = v.trim();
    if (key('huggingface') !== hfBefore) { inRestart(); if (f5.proc) { f5.proc.kill(); f5.proc = null; } }
    if (body.compat) config.compat = { ...config.compat, ...body.compat };
    if (body.ollama) config.ollama = { ...config.ollama, ...body.ollama };
    if (body.models) config.models = { ...config.models, ...body.models };
    elevenCache.at = 0;
    await saveConfig();
    return { ok: true };
  },

  // ---- Pronunciation
  'GET /api/lexicon': async () => lexicon,
  'POST /api/lexicon': async (b) => {
    lexicon = (b.entries || []).filter((e) => e.from?.trim()).map((e) => ({ from: e.from.trim().slice(0, 80), to: String(e.to ?? '').slice(0, 200), matchCase: !!e.matchCase }));
    await fsp.writeFile(LEXICON_FILE, JSON.stringify(lexicon, null, 2));
    return lexicon;
  },
  'POST /api/normalize': async (b) => {
    const { provider, voiceId, settings } = resolveVoice(b.provider || 'kokoro', b.voiceId || '', b.settings || {});
    return { lang: speechLang(provider, voiceId, settings), units: buildUnits(provider, b.text || '', settings, voiceId).map((u) => ({ show: u.show, speak: u.speak })) };
  },

  // ---- Background music
  'GET /api/music': async () => (await listMusic()),
  'POST /api/music': async (b) => {
    if (!b.data) throw new Error('No file.');
    const id = 'mu_' + uid(); const src = tmpFile('bin');
    await fsp.writeFile(src, Buffer.from(b.data, 'base64'));
    try { await ffmpeg(['-i', src, '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '192k', path.join(MUSIC, `${id}.mp3`)]); }
    catch { throw new Error("That file doesn't look like audio ffmpeg can read."); }
    finally { await rmQuiet(src); }
    const meta = { id, name: (b.name || 'Track').replace(/\.[^.]+$/, '').slice(0, 60), duration: await duration(path.join(MUSIC, `${id}.mp3`)) };
    await fsp.writeFile(path.join(MUSIC, `${id}.json`), JSON.stringify(meta));
    return meta;
  },
  'DELETE /api/music': async (_b, q) => {
    const id = (q.get('id') || '').replace(/[^\w]/g, '');
    await rmQuiet(path.join(MUSIC, `${id}.mp3`), path.join(MUSIC, `${id}.json`));
    return { ok: true };
  },
  'POST /api/mix': async (b) => {
    const item = history.find((h) => h.id === b.id); if (!item) throw new Error('That audio no longer exists.');
    const mid = (b.musicId || '').replace(/[^\w]/g, ''); const music = path.join(MUSIC, `${mid}.mp3`);
    if (!fs.existsSync(music)) throw new Error('Pick or upload a music track first.');
    const voice = path.join(AUDIO, item.file);
    const intro = Math.max(0, Math.min(10, Number(b.intro ?? 1.5))); const outro = Math.max(0, Math.min(15, Number(b.outro ?? 3)));
    const vol = Math.max(-40, Math.min(0, Number(b.volume ?? -20)));
    // Measured music dip while the voice talks: light ≈ 5 dB, normal ≈ 9 dB, strong ≈ 11 dB.
    const duck = { light: [0.02, 8], normal: [0.01, 12], strong: [0.006, 20] }[b.duck] || [0.01, 12];
    const total = (await exactDuration(voice)) + intro + outro;
    const fade = Math.min(3, outro || 1.5);
    // Music plays under the voice and automatically dips while the voice is speaking (side-chain "ducking").
    const graph = [
      `[0:a]aresample=44100,aformat=channel_layouts=stereo,adelay=delays=${Math.round(intro * 1000)}:all=1,apad=whole_dur=${total.toFixed(3)},asplit=2[v][sc]`,
      `[1:a]aresample=44100,aformat=channel_layouts=stereo,volume=${vol}dB,afade=t=in:d=${Math.min(2, intro || 1)}[m]`,
      `[m][sc]sidechaincompress=threshold=${duck[0]}:ratio=${duck[1]}:attack=40:release=700:makeup=1[md]`,
      `[v][md]amix=inputs=2:duration=first:normalize=0,afade=t=out:st=${Math.max(0, total - fade).toFixed(3)}:d=${fade},loudnorm=I=-14:TP=-1.5:LRA=11,${MP3_REFRAME}[out]`,
    ].join(';');
    const id = uid(); const file = `${id}.mp3`; const out = path.join(AUDIO, file);
    await ffmpeg(['-i', voice, '-stream_loop', '-1', '-i', music, '-filter_complex', graph, '-map', '[out]', '-t', total.toFixed(3), '-c:a', 'libmp3lame', '-b:a', '192k', out]);
    const subs = (item.subs || []).map((c) => ({ start: +(c.start + intro).toFixed(3), end: +(c.end + intro).toFixed(3), text: c.text }));
    await writeSrt(id, subs);
    const mixed = { ...item, id, file, format: 'mp3', createdAt: new Date().toISOString(), voiceName: `${item.voiceName} 🎵`, duration: await duration(out),
      subs, srt: subs.length ? `${id}.srt` : null, video: null, music: { id: mid, volume: vol, intro, outro }, project: item.provider === 'mix' ? item.project : null };
    history.unshift(mixed); await saveHistory();
    return { ...mixed, url: `/audio/${file}` };
  },

  // ---- Video: background + live waveform + subtitles (subtitle/title images are drawn by the browser, which shapes every script correctly)
  'POST /api/video': async (b) => {
    const item = history.find((h) => h.id === b.id); if (!item) throw new Error('That audio no longer exists.');
    const [W, H] = b.aspect === '9:16' ? [1080, 1920] : [1920, 1080];
    const dir = path.join(TMP, 'v_' + uid()); await fsp.mkdir(dir, { recursive: true });
    try {
      const png = (name, data) => fsp.writeFile(path.join(dir, name), Buffer.from(data.replace(/^data:image\/png;base64,/, ''), 'base64'));
      await png('bg.png', b.background);
      if (b.title) await png('title.png', b.title);
      await png('blank.png', b.blank);
      // Subtitle track: an image sequence with exact durations (blank image between cues).
      const lines = ['ffconcat version 1.0']; let t = 0; let n = 0;
      for (const c of b.subs || []) {
        if (c.start > t + 0.01) lines.push('file blank.png', `duration ${(c.start - t).toFixed(3)}`);
        await png(`s${n}.png`, c.png);
        lines.push(`file s${n}.png`, `duration ${Math.max(0.05, c.end - Math.max(c.start, t)).toFixed(3)}`);
        t = Math.max(t, c.end); n++;
      }
      const audio = path.join(AUDIO, item.file); const total = await exactDuration(audio);
      lines.push('file blank.png', `duration ${Math.max(0.1, total - t + 1).toFixed(3)}`, 'file blank.png');
      await fsp.writeFile(path.join(dir, 'subs.txt'), lines.join('\n'));
      // Layout (no overlaps): title at the top, waveform in the middle, subtitles at the bottom.
      const short = b.aspect === '9:16';
      const waveH = short ? 360 : 260; const waveY = short ? 700 : 380;
      const color = /^#[0-9a-f]{6}$/i.test(b.waveColor || '') ? '0x' + b.waveColor.slice(1) : '0x7c5cff';
      const subH = Number(b.subHeight) || 320; const subY = H - subH - (short ? 450 : 40);
      const inputs = ['-loop', '1', '-framerate', '30', '-i', path.join(dir, 'bg.png'), '-i', audio, '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'subs.txt')];
      let graph = `[1:a]showwaves=s=${W}x${waveH}:mode=cline:rate=30:scale=sqrt:draw=full:colors=${color},format=rgba[w];`
        + `[0:v]scale=${W}:${H},setsar=1,format=rgba[b];[b][w]overlay=0:${waveY}[bw];`
        + `[2:v]fps=30,format=rgba[s];[bw][s]overlay=0:${subY}:eof_action=pass[bs]`;
      if (b.title) { inputs.push('-loop', '1', '-framerate', '30', '-i', path.join(dir, 'title.png')); graph += `;[3:v]format=rgba[t];[bs][t]overlay=0:0[vv]`; } else graph += ';[bs]copy[vv]';
      graph += ';[vv]format=yuv420p[v]';
      const vfile = `${item.id}_${short ? 'short' : 'wide'}.mp4`; const vout = path.join(AUDIO, vfile);
      const enc = async (codec) => ffmpeg([...inputs, '-filter_complex', graph, '-map', '[v]', '-map', '1:a', ...codec,
        '-c:a', 'aac', '-b:a', '192k', '-t', total.toFixed(3), '-movflags', '+faststart', vout]);
      try { await enc(['-c:v', 'h264_videotoolbox', '-b:v', b.aspect === '9:16' ? '8M' : '6M', '-allow_sw', '1']); }
      catch { await enc(['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20']); }
      item.video = vfile; item.videos = { ...(item.videos || {}), [short ? 'short' : 'wide']: vfile }; await saveHistory();
      return { url: `/audio/${vfile}`, file: vfile };
    } finally { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  },


  // ---- Pro voice studio
  'GET /api/pro/list': async () => {
    const out = [];
    for (const d of await fsp.readdir(PROFILES)) { try { const p = JSON.parse(await fsp.readFile(path.join(PROFILES, d, 'profile.json'), 'utf8')); out.push({ id: p.id, name: p.name, lang: p.lang, takes: p.takes.length, built: !!p.builtAt }); } catch {} }
    return out;
  },
  'POST /api/pro/new': async (b) => {
    if (!b.name?.trim()) throw new Error('Give your voice a name.');
    if (!b.consent) throw new Error('Please confirm this is your own voice, or that the speaker agreed.');
    const p = { id: 'p' + uid(), name: b.name.trim().slice(0, 40), lang: b.lang || 'en', takes: [], createdAt: new Date().toISOString(), micCheck: b.micCheck || null };
    await fsp.mkdir(path.join(pdir(p.id), 'takes'), { recursive: true }); await saveProfile(p);
    return p;
  },
  'GET /api/pro': async (_b, q) => { const p = await loadProfile(q.get('id')); return { ...p, takes: p.takes.map(({ embed, ...k }) => k) }; },
  'DELETE /api/pro': async (_b, q) => {
    const id = q.get('id'); await fsp.rm(pdir(id), { recursive: true, force: true });
    customVoices = customVoices.filter((v) => v.pro !== id); await saveCustom(); return { ok: true };
  },
  'POST /api/pro/analyze': async (b) => {
    // Mic check: analyse a short clip without saving it.
    if (!cb.installed) throw new Error('The recording analyser needs the Expressive engine (./setup.sh --all).');
    const src = tmpFile('bin'); const wav = tmpFile('wav');
    await fsp.writeFile(src, Buffer.from(b.data, 'base64'));
    try { await ffmpeg(['-i', src, '-ac', '1', '-ar', '24000', wav]); await cbReady(); const a = await cbCall('POST', '/analyze', { wav }); delete a.embed; return a; }
    finally { await rmQuiet(src, wav); }
  },
  'POST /api/pro/take': async (b) => {
    const p = await loadProfile(b.id);
    if (!cb.installed) throw new Error('The recording analyser needs the Expressive engine (./setup.sh --all).');
    if (!b.text?.trim()) throw new Error('Type exactly what you said in this take.');
    const tid = b.takeId?.replace(/[^\w]/g, '') || 't' + uid(); const dir = path.join(pdir(p.id), 'takes');
    const raw = path.join(dir, `${tid}.raw`); await fsp.writeFile(raw, Buffer.from(b.data, 'base64'));
    const rawWav = tmpFile('wav');
    try {
      await ffmpeg(['-i', raw, '-vn', '-ac', '1', '-ar', '24000', rawWav]);
      await cbReady();
      const before = await cbCall('POST', '/analyze', { wav: rawWav });
      await cleanTake(rawWav, path.join(dir, `${tid}.wav`), before.snr_db ?? 30);
      const a = await cbCall('POST', '/analyze', { wav: path.join(dir, `${tid}.wav`) });
      const take = { id: tid, mood: MOODS.includes(b.mood) ? b.mood : 'normal', text: b.text.trim(), prompt: b.prompt ?? null,
        analysis: { ...a, embed: undefined, raw_snr_db: before.snr_db, raw_peak_db: before.peak_db, raw_clip_pct: before.clip_pct }, embed: a.embed,
        snr_db: before.snr_db, createdAt: new Date().toISOString() };
      // Judge on the RAW recording (that's what the user can fix), consistency on the cleaned one.
      const others = p.takes.filter((k) => k.id !== tid && k.embed && k.score >= 55).map((k) => k.embed);
      const j = judgeTake({ ...before, embed: a.embed }, others);
      take.score = j.score; take.issues = j.issues; take.consistency = others.length >= 2 && a.embed ? +cos(a.embed, centroid(others)).toFixed(3) : null;
      p.takes = p.takes.filter((k) => k.id !== tid).concat(take); p.builtAt = null; await saveProfile(p);
      const { embed, ...pub } = take; return pub;
    } finally { await rmQuiet(rawWav); }
  },
  'DELETE /api/pro/take': async (_b, q) => {
    const p = await loadProfile(q.get('id')); const tid = (q.get('take') || '').replace(/[^\w]/g, '');
    p.takes = p.takes.filter((k) => k.id !== tid); await rmQuiet(path.join(pdir(p.id), 'takes', `${tid}.wav`), path.join(pdir(p.id), 'takes', `${tid}.raw`));
    await saveProfile(p); return { ok: true };
  },
  'POST /api/pro/build': async (b) => {
    const p = await loadProfile(b.id);
    const report = await buildProfile(p);
    return { report, build: p.build, voices: customVoices.filter((v) => v.pro === p.id).map((v) => v.id) };
  },

  // ---- Voice Lab
  'POST /api/custom-voices': async (b) => {
    if (!b.name?.trim() || !b.base?.id) throw new Error('Give the voice a name and pick a base voice.');
    if (b.base.provider === 'custom') throw new Error('Pick a regular voice as the base.');
    const v = {
      id: b.id || 'cv_' + uid(), name: b.name.trim().slice(0, 40), description: (b.description || '').slice(0, 200),
      base: { provider: b.base.provider, id: b.base.id, label: b.base.label, lang: b.base.lang, gender: b.base.gender },
      settings: {
        pitch: Number(b.settings?.pitch) || 0, speed: Number(b.settings?.speed) || 1, effect: b.settings?.effect || 'none',
        instructions: b.settings?.instructions || '', stability: b.settings?.stability, similarity: b.settings?.similarity, style: b.settings?.style,
      },
      createdAt: new Date().toISOString(),
    };
    const i = customVoices.findIndex((x) => x.id === v.id);
    if (i >= 0) customVoices[i] = v; else customVoices.unshift(v);
    await saveCustom();
    return v;
  },
  'DELETE /api/custom-voices': async (_b, q) => {
    const id = q.get('id');
    if (id.startsWith('cv_')) {
      const v = customVoices.find((x) => x.id === id);
      if (v?.base?.id?.startsWith('clone:')) await rmQuiet(path.join(CLONES, v.base.id.slice(6) + '.wav'));
      if (v?.base?.id?.startsWith('rec:')) await rmQuiet(path.join(CLONES, v.base.id.slice(4) + '.wav'), path.join(CLONES, v.base.id.slice(4) + '.txt'));
      customVoices = customVoices.filter((x) => x.id !== id); await saveCustom();
    }
    else {
      // An ElevenLabs voice the user cloned or designed.
      if (!key('elevenlabs')) throw new Error('ElevenLabs key missing.');
      await httpJson(`https://api.elevenlabs.io/v1/voices/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { 'xi-api-key': key('elevenlabs') } });
      elevenCache.at = 0;
    }
    return { ok: true };
  },
  'POST /api/clone-free': async (b) => {
    const indian = b.engine === 'indicf5';
    if (indian && !f5.installed) throw new Error('Natural Indian voices are not installed. Run scripts/setup-indicf5.sh first.');
    if (indian && !b.transcript?.trim()) throw new Error('Type exactly what is said in the recording, so the model can learn the voice.');
    if (!indian && !cb.installed) throw new Error('Free cloning needs the expressive engine. Run scripts/setup-chatterbox.sh first.');
    if (!b.consent) throw new Error('Please confirm you have the right to clone this voice.');
    if (!b.name?.trim()) throw new Error('Give the voice a name.');
    if (!b.files?.length) throw new Error('Add at least one recording: 10–30 seconds of clear speech.');
    const id = uid(); const tmp = [];
    try {
      const inputs = [];
      for (const f of b.files) { const src = tmpFile('bin'); tmp.push(src); await fsp.writeFile(src, Buffer.from(f.data, 'base64')); inputs.push('-i', src); }
      const n = b.files.length;
      // Join samples, cut long silences, cap at 30 s, mono 24 kHz.
      const graph = Array.from({ length: n }, (_, i) => `[${i}:a]aresample=24000,aformat=channel_layouts=mono[a${i}]`).join(';')
        + ';' + Array.from({ length: n }, (_, i) => `[a${i}]`).join('') + `concat=n=${n}:v=0:a=1,`
        + (b.denoise ? 'afftdn=nf=-25,' : '') + 'silenceremove=start_periods=1:start_threshold=-45dB:stop_periods=-1:stop_duration=0.6:stop_threshold=-45dB,highpass=f=70[out]';
      const out = path.join(CLONES, `${id}.wav`);
      await ffmpeg([...inputs, '-filter_complex', graph, '-map', '[out]', ...(indian ? [] : ['-t', '30']), '-ac', '1', '-ar', '24000', out]);
      const secs = await duration(out);
      if (!secs || secs < 6) { await rmQuiet(out); throw new Error(`Only ${secs || 0}s of speech found. Record at least 10 seconds of clear talking.`); }
      // IndicF5 needs the audio and its transcript to match exactly, so we can't cut a long recording; ask for a shorter one.
      if (indian && secs > 16) { await rmQuiet(out); throw new Error(`The recording is ${Math.round(secs)} s of speech. For Indian-language cloning keep it between 8 and 15 seconds (read just the short passage).`); }
      if (indian) await fsp.writeFile(path.join(CLONES, `${id}.txt`), b.transcript.trim());
      const v = {
        id: 'cv_' + id, name: b.name.trim().slice(0, 40), description: b.description || `Free clone from ${Math.round(secs)}s of audio${indian ? ' · Indian languages' : ''}`,
        base: indian ? { provider: 'indicf5', id: 'rec:' + id, label: 'your recording', lang: b.lang || 'ml', gender: '' } : { provider: 'chatterbox', id: 'clone:' + id, label: 'your recording', lang: 'multi', gender: '' },
        settings: { pitch: 0, speed: 1, effect: 'none' }, clone: true, createdAt: new Date().toISOString(),
      };
      customVoices.unshift(v); await saveCustom();
      return v;
    } finally { await rmQuiet(...tmp); }
  },
  'POST /api/clone': async (b) => {
    if (!key('elevenlabs')) throw new Error('Voice cloning uses ElevenLabs. Add your ElevenLabs API key in Settings first.');
    if (!b.consent) throw new Error('Please confirm you have the right to clone this voice.');
    if (!b.name?.trim()) throw new Error('Give the voice a name.');
    if (!b.files?.length) throw new Error('Add at least one recording (1–3 minutes of clean speech works best).');
    const form = new FormData();
    form.append('name', b.name.trim());
    if (b.description) form.append('description', b.description);
    form.append('remove_background_noise', b.denoise ? 'true' : 'false');
    const tmp = [];
    try {
      for (const [i, f] of b.files.entries()) {
        // Normalise every upload/recording (webm, m4a, wav…) to MP3 so the API always accepts it.
        const src = tmpFile('bin'); const mp3 = tmpFile('mp3'); tmp.push(src, mp3);
        await fsp.writeFile(src, Buffer.from(f.data, 'base64'));
        await ffmpeg(['-i', src, '-vn', '-ac', '1', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '192k', mp3]);
        form.append('files', new Blob([await fsp.readFile(mp3)], { type: 'audio/mpeg' }), `sample${i + 1}.mp3`);
      }
      const j = await httpJson('https://api.elevenlabs.io/v1/voices/add', { method: 'POST', headers: { 'xi-api-key': key('elevenlabs') }, body: form });
      elevenCache.at = 0;
      return { voiceId: j.voice_id };
    } finally { await rmQuiet(...tmp); }
  },
  'POST /api/design/previews': async (b) => {
    if (!key('elevenlabs')) throw new Error('Voice design uses ElevenLabs. Add your ElevenLabs API key in Settings first.');
    if ((b.description || '').trim().length < 20) throw new Error('Describe the voice in a bit more detail (at least 20 characters).');
    const text = (b.text || '').trim();
    const payload = { voice_description: b.description.trim(), ...(text.length >= 100 ? { text } : { auto_generate_text: true }) };
    const headers = { 'xi-api-key': key('elevenlabs'), 'Content-Type': 'application/json' };
    let j;
    try { j = await httpJson('https://api.elevenlabs.io/v1/text-to-voice/design', { method: 'POST', headers, body: JSON.stringify(payload) }); }
    catch (e) {
      if (!/ 404| 405/.test(e.message)) throw e;
      j = await httpJson('https://api.elevenlabs.io/v1/text-to-voice/create-previews', { method: 'POST', headers, body: JSON.stringify(payload) });
    }
    const previews = [];
    for (const p of j.previews || []) {
      const f = `design_${p.generated_voice_id}.mp3`;
      await fsp.writeFile(path.join(PREVIEWS, f), Buffer.from(p.audio_base_64, 'base64'));
      previews.push({ generatedVoiceId: p.generated_voice_id, url: `/previews/${f}` });
    }
    return { previews, text: j.text };
  },
  'POST /api/design/save': async (b) => {
    if (!key('elevenlabs')) throw new Error('ElevenLabs key missing.');
    if (!b.name?.trim() || !b.generatedVoiceId) throw new Error('Name the voice and pick a preview.');
    const headers = { 'xi-api-key': key('elevenlabs'), 'Content-Type': 'application/json' };
    const payload = { voice_name: b.name.trim(), voice_description: b.description, generated_voice_id: b.generatedVoiceId };
    let j;
    try { j = await httpJson('https://api.elevenlabs.io/v1/text-to-voice', { method: 'POST', headers, body: JSON.stringify(payload) }); }
    catch (e) {
      if (!/ 404| 405/.test(e.message)) throw e;
      j = await httpJson('https://api.elevenlabs.io/v1/text-to-voice/create-voice-from-preview', { method: 'POST', headers, body: JSON.stringify(payload) });
    }
    elevenCache.at = 0;
    return { voiceId: j.voice_id };
  },
  'GET /api/ai/providers': async () => aiProviders(),
  'POST /api/ai': async (body) => ({ text: await aiRun(body) }),
};

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host}`);
  const handler = routes[`${req.method} ${u.pathname}`];
  try {
    if (handler) {
      const body = req.method === 'POST' ? await readBody(req) : {};
      return send(res, 200, await handler(body, u.searchParams));
    }
    if (req.method !== 'GET') return send(res, 404, { error: 'Not found' });
    if (u.pathname.startsWith('/audio/')) return serveFile(req, res, safeJoin(AUDIO, decodeURIComponent(u.pathname.slice(7))));
    if (u.pathname.startsWith('/profiles/')) return serveFile(req, res, safeJoin(PROFILES, decodeURIComponent(u.pathname.slice(10))));
    if (u.pathname.startsWith('/music/')) return serveFile(req, res, safeJoin(MUSIC, decodeURIComponent(u.pathname.slice(7))));
    if (u.pathname.startsWith('/previews/')) return serveFile(req, res, safeJoin(PREVIEWS, decodeURIComponent(u.pathname.slice(10))));
    const f = safeJoin(PUBLIC, u.pathname === '/' ? 'index.html' : decodeURIComponent(u.pathname));
    return serveFile(req, res, f || path.join(PUBLIC, 'index.html'));
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message || String(e) });
  }
});
server.listen(PORT, '127.0.0.1', () => { console.log(`\n  🎙  Vocalis Studio running →  http://localhost:${PORT}\n`); loadKokoro().catch((e) => console.error('  Neural voices failed to load:', e.message)); cbStart(); inStart(); f5Start(); });
