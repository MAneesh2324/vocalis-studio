// Vocalis Studio — front end (no build step).
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem('vocalis.' + k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem('vocalis.' + k, JSON.stringify(v)),
};
const PROVIDER_NAMES = { indicf5: 'Natural Indian (free)', indic: 'Indian (free)', chatterbox: 'Expressive (free)', kokoro: 'Neural (free)', system: 'macOS basic', openai: 'OpenAI', elevenlabs: 'ElevenLabs', gemini: 'Gemini', custom: 'My voice', mix: 'Project mix' };
const LANG_NAMES = new Intl.DisplayNames(['en'], { type: 'language' });
const langName = (l) => { if (!l || l === 'multi') return 'Multilingual'; try { return LANG_NAMES.of(l); } catch { return l; } };

async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
let toastTimer;
function toast(msg, err = false) {
  const hf = /HF_ACCESS:/.test(msg); msg = msg.replace(/^.*HF_ACCESS:\s*/, '');
  const t = $('#toast'); t.textContent = msg;
  if (hf) { const b = document.createElement('button'); b.className = 'btn small'; b.style.marginLeft = '10px'; b.textContent = 'Open Settings'; b.onclick = () => go('settings'); t.append(b); } t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), hf ? 15000 : err ? 7000 : 3000);
}
async function busy(btn, label, fn) {
  const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = `<span class="spinner"></span>${label}`;
  try { return await fn(); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; btn.innerHTML = old; }
}
function avatar(v) {
  const name = v?.name || '?';
  let h = 0; for (const c of (v?.provider || '') + name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `<span class="avatar" style="background:linear-gradient(135deg,hsl(${h} 70% 55%),hsl(${(h + 40) % 360} 70% 40%))">${esc(name[0].toUpperCase())}</span>`;
}
const voiceKey = (v) => `${v.provider}:${v.id}`;
const voiceMeta = (v) => [PROVIDER_NAMES[v.provider], langName(v.lang), v.gender, v.description].filter(Boolean).join(' · ');
const stars = (r = 0) => { const n = Math.round(r); return `<span class="stars" title="Realism ${r.toFixed(1)} / 5">${'★'.repeat(n)}<i>${'★'.repeat(5 - n)}</i></span>`; };

// ------------------------------------------------------------------ state
let voices = [];
let effects = [];
let aiProviders = [];
let cbLangs = {};
let indicTokenOk = false;
let favorites = new Set(store.get('favs', []));
let currentVoice = store.get('voice', null);

// ------------------------------------------------------------------ navigation
function go(page) {
  $$('nav button').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === 'page-' + page));
  if (page === 'history') renderHistory();
  if (page === 'library') renderLibrary();
  if (page === 'settings') loadSettings();
  if (page === 'lab') { renderLab(); proLoadList(); }
  if (page === 'pron') renderLex();
  location.hash = page;
}
$$('nav button').forEach((b) => b.addEventListener('click', () => go(b.dataset.page)));

// ------------------------------------------------------------------ loading
async function loadVoices() {
  const { voices: v, errors } = await api('/api/voices');
  voices = v;
  const errs = Object.entries(errors).map(([p, e]) => `${PROVIDER_NAMES[p]}: ${e}`).join(' · ');
  $('#libNotice').textContent = errs;
  const upgrade = !store.get('neuralUpgrade', false) && currentVoice?.provider === 'system';
  if (upgrade || !currentVoice || !voices.find((x) => voiceKey(x) === voiceKey(currentVoice))) {
    currentVoice = voices.find((x) => x.category !== 'custom') || voices[0];
  }
  store.set('neuralUpgrade', true);
  const provs = [...new Set(voices.map((x) => x.provider))];
  for (const sel of ['#libProvider', '#pickProvider']) {
    $(sel).innerHTML = '<option value="">All providers</option>' + provs.map((p) => `<option value="${p}">${PROVIDER_NAMES[p]}</option>`).join('');
  }
  const langs = [...new Set(voices.map((x) => x.lang))].sort((a, b) => langName(a).localeCompare(langName(b)));
  $('#libLang').innerHTML = '<option value="">All languages</option>' + langs.map((l) => `<option value="${l}">${esc(langName(l))}</option>`).join('');
  setVoice(currentVoice);
  renderLibrary();
}
async function loadStatus() {
  const s = await api('/api/status');
  indicTokenOk = !!s.indic?.token;
  if (s.indic?.status === 'loading') setTimeout(loadStatus, 4000);
  if (s.kokoro === 'loading') setTimeout(loadStatus, 3000);
  const kState = { ready: 'ready', loading: 'loading… (first run downloads ~320 MB)', error: 'failed: ' + s.kokoroError, idle: 'starting…' }[s.kokoro];
  delete s.providers.kokoro;
  if (s.chatterbox === 'loading' || s.chatterbox === 'starting') setTimeout(loadStatus, 4000);
  const cbState = { ready: 'ready', loading: 'loading model…', starting: 'starting…', error: 'error', 'not installed': 'not installed' }[s.chatterbox] || s.chatterbox;
  delete s.providers.chatterbox;
  const inState = s.indic?.status === 'not installed' ? 'not installed' : !s.indic?.token ? 'need HF token' : s.indic?.status === 'loading' ? 'loading model…' : 'ready';
  const f5State = { ready: 'ready', idle: 'ready', loading: 'loading model…', starting: 'starting…', 'not installed': 'not installed' }[s.indicf5] || s.indicf5;
  if (s.indicf5 === 'loading' || s.indicf5 === 'starting') setTimeout(loadStatus, 4000);
  $('#providerStatus').innerHTML = `<div><span class="dot ${f5State === 'ready' ? 'on' : ''}"></span>Natural Indian ${esc(f5State || '')}</div><div><span class="dot ${inState === 'ready' ? 'on' : ''}"></span>Indian voices ${esc(inState)}</div><div><span class="dot ${s.chatterbox === 'ready' ? 'on' : ''}"></span>Expressive engine ${esc(cbState)}</div><div><span class="dot ${s.kokoro === 'ready' ? 'on' : ''}"></span>Neural voices ${esc(kState)}</div>` + Object.entries(s.providers).map(([p, on]) => `<div><span class="dot ${on ? 'on' : ''}"></span>${PROVIDER_NAMES[p]} voices</div>`).join('')
    + (s.ffmpeg ? '' : '<div style="color:var(--bad)">ffmpeg missing: brew install ffmpeg</div>');
}
async function loadAiProviders() {
  aiProviders = await api('/api/ai/providers');
  const opts = aiProviders.map((p) => `<option value="${p.id}" ${p.ready ? '' : 'data-off="1"'}>${esc(p.name)}${p.ready ? '' : ' (not set up)'}</option>`).join('');
  $('#ttsAiProvider').innerHTML = opts; $('#wProvider').innerHTML = opts;
  const first = aiProviders.find((p) => p.ready)?.id || 'claude';
  $('#ttsAiProvider').value = store.get('aiProv', first);
  $('#wProvider').value = store.get('aiProv', first);
  syncWriterModels();
}

// ------------------------------------------------------------------ voice picker
let pickCb = null;
function openPicker(cb) {
  pickCb = cb; $('#voiceModal').classList.remove('hidden'); $('#pickSearch').value = ''; renderPicker(); $('#pickSearch').focus();
}
function filterVoices({ q = '', provider = '', category = '', lang = '', gender = '' }) {
  q = q.toLowerCase();
  return voices.filter((v) => (!provider || v.provider === provider)
    && (!category || (category === 'fav' ? favorites.has(voiceKey(v)) : v.category === category))
    && (!lang || v.lang === lang) && (!gender || v.gender === gender)
    && (!q || [v.name, v.label, v.description, langName(v.lang), v.lang, ...(v.tags || []), PROVIDER_NAMES[v.provider]].join(' ').toLowerCase().includes(q)));
}
function renderPicker() {
  const list = filterVoices({ q: $('#pickSearch').value, provider: $('#pickProvider').value, category: $('#pickCategory').value });
  $('#pickList').innerHTML = list.slice(0, 400).map((v, i) => `
    <div class="pick" data-i="${voices.indexOf(v)}">${avatar(v)}
      <div class="nm"><b>${esc(v.label)}</b> ${stars(v.realism)}<small>${esc(voiceMeta(v))}</small></div>
      <button class="btn small" data-preview="${voices.indexOf(v)}">▶</button>
      ${favorites.has(voiceKey(v)) ? '★' : ''}
    </div>`).join('') || '<div class="empty">No voices match.</div>';
}
$('#pickList').addEventListener('click', (e) => {
  const pv = e.target.closest('[data-preview]');
  if (pv) { e.stopPropagation(); return preview(voices[pv.dataset.preview], pv); }
  const row = e.target.closest('.pick'); if (!row) return;
  const v = voices[row.dataset.i]; $('#voiceModal').classList.add('hidden'); pickCb?.(v);
});
['#pickSearch', '#pickProvider', '#pickCategory'].forEach((s) => $(s).addEventListener('input', renderPicker));
$('#voiceModal').addEventListener('click', (e) => { if (e.target.id === 'voiceModal' || e.target.closest('[data-close]')) $('#voiceModal').classList.add('hidden'); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#voiceModal').classList.add('hidden'); });

// ------------------------------------------------------------------ previews
const previewAudio = new Audio();
let previewBtn = null;
previewAudio.addEventListener('ended', () => previewBtn?.classList.remove('playing'));
async function preview(v, btn) {
  if (previewBtn === btn && !previewAudio.paused) { previewAudio.pause(); btn.classList.remove('playing'); return; }
  previewBtn?.classList.remove('playing');
  previewBtn = btn;
  try {
    let url = v.previewUrl;
    if (!url) {
      btn.innerHTML = '<span class="spinner"></span>';
      const text = v.provider === 'system' && v.sample ? v.sample : `Hi there! I'm ${v.name}. I can be the voice of your next YouTube video.`;
      ({ url } = await api('/api/preview', { method: 'POST', body: { provider: v.provider, voiceId: v.id, text } }));
    }
    previewAudio.src = url; await previewAudio.play(); btn.classList.add('playing');
  } catch (e) { toast(e.message, true); } finally { btn.innerHTML = btn.dataset.label || '▶'; }
}

// ------------------------------------------------------------------ library
function renderLibrary() {
  const list = filterVoices({ q: $('#libSearch').value, provider: $('#libProvider').value, category: $('#libCategory').value, lang: $('#libLang').value, gender: $('#libGender').value });
  const counts = Object.entries(voices.reduce((a, v) => ((a[v.provider] = (a[v.provider] || 0) + 1), a), {})).map(([p, n]) => `${n} ${PROVIDER_NAMES[p]}`).join(' · ');
  $('#libCount').textContent = `${voices.length} voices available (${counts}). Add API keys in Settings to unlock more human-like voices.`;
  $('#voiceGrid').innerHTML = list.slice(0, 300).map((v) => {
    const i = voices.indexOf(v); const sel = currentVoice && voiceKey(v) === voiceKey(currentVoice);
    return `<div class="vcard ${sel ? 'selected' : ''}">
      <div class="vtop">${avatar(v)}<div class="nm"><b title="${esc(v.label)}">${esc(v.label)}</b><small>${esc(langName(v.lang))}${v.gender ? ' · ' + esc(v.gender) : ''}</small></div>
        <button class="star ${favorites.has(voiceKey(v)) ? 'on' : ''}" data-fav="${i}" title="Favorite">★</button></div>
      <div class="row-inline" style="justify-content:space-between"><span class="muted small">${esc(v.description)}</span>${stars(v.realism)}</div>
      <div class="tags"><span class="tag p-${v.provider}">${PROVIDER_NAMES[v.provider]}</span>${(v.tags || []).slice(0, 4).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
      <div class="vacts"><button class="btn small" data-preview="${i}" data-label="▶ Preview">▶ Preview</button><button class="btn small ${sel ? '' : 'primary'}" data-use="${i}">${sel ? 'Selected' : 'Use voice'}</button>${v.provider === 'custom' ? `<button class="btn small" data-edit="${i}" title="Edit">✎</button>` : ''}${v.owned ? `<button class="btn small danger" data-delvoice="${i}" title="Delete voice">🗑</button>` : ''}</div>
    </div>`;
  }).join('') || '<div class="empty">No voices match these filters.</div>';
  if ($('#page-lab').classList.contains('active')) renderMyVoices();
}
function voiceGridClick(e) {
  const t = e.target.closest('button'); if (!t) return;
  if (t.dataset.edit) return editCustom(voices[t.dataset.edit]);
  if (t.dataset.delvoice) return deleteVoice(voices[t.dataset.delvoice]);
  if (t.dataset.preview) return preview(voices[t.dataset.preview], t);
  if (t.dataset.fav) {
    const k = voiceKey(voices[t.dataset.fav]);
    favorites.has(k) ? favorites.delete(k) : favorites.add(k); store.set('favs', [...favorites]); renderLibrary(); return;
  }
  if (t.dataset.use) { setVoice(voices[t.dataset.use]); renderLibrary(); toast(`Voice set to ${voices[t.dataset.use].label}`); go('tts'); }
}
$('#voiceGrid').addEventListener('click', voiceGridClick);
$('#myVoices').addEventListener('click', (e) => { voiceGridClick(e); });
['#libSearch', '#libProvider', '#libCategory', '#libLang', '#libGender'].forEach((s) => $(s).addEventListener('input', renderLibrary));

// ------------------------------------------------------------------ text to speech
const STYLE_PRESETS = ['', 'Speak like a calm, warm documentary narrator.', 'Energetic YouTuber, upbeat and excited.', 'Deep, dramatic movie-trailer voice.', 'Soft, soothing bedtime-story voice.', 'Friendly teacher explaining clearly and slowly.', 'Mysterious, suspenseful storyteller, whispering at times.', 'News anchor: confident, neutral, professional.', 'Funny and sarcastic, casual tone.'];
function setVoice(v) {
  if (!v) return;
  currentVoice = v; store.set('voice', v);
  $('#ttsVoiceAvatar').outerHTML = avatar(v).replace('class="avatar"', 'class="avatar" id="ttsVoiceAvatar"');
  $('#ttsVoiceName').textContent = v.label; $('#ttsVoiceMeta').textContent = voiceMeta(v);
  renderProviderSettings();
}
function renderProviderSettings() {
  const real = currentVoice?.provider; const s = store.get('ps.' + real, {});
  // Custom voices use their base engine's controls; settings are still saved per real provider.
  const p = real === 'custom' && ['chatterbox', 'indicf5'].includes(currentVoice.base?.provider) ? currentVoice.base.provider : real;
  let html = currentVoice?.moods?.length > 1 ? `<label class="lbl">Mood <span class="muted">(from your recordings)</span></label><select data-pss="mood">${currentVoice.moods.map((m) => `<option value="${m}" ${(s.mood || 'normal') === m ? 'selected' : ''}>${{ normal: '🙂 Normal', excited: '🤩 Excited', calm: '😌 Calm' }[m] || m}</option>`).join('')}</select>` : '';
  if (p === 'openai' || p === 'gemini') {
    html = `<label class="lbl">Speaking style <span class="muted">(prompt)</span></label>
      <select id="styleSel">${STYLE_PRESETS.map((x) => `<option value="${esc(x)}">${x ? esc(x.slice(0, 44)) : 'Custom / none'}</option>`).join('')}</select>
      <textarea id="styleTxt" rows="2" style="margin-top:6px" placeholder="Describe how it should sound…">${esc(s.instructions || '')}</textarea>`;
  } else if (p === 'elevenlabs') {
    html = ['stability:Stability:0.5', 'similarity:Similarity:0.75', 'style:Style exaggeration:0'].map((x) => {
      const [k, l, d] = x.split(':'); const val = s[k] ?? d;
      return `<label class="lbl">${l} <output>${Number(val).toFixed(2)}</output></label><input type="range" min="0" max="1" step="0.05" value="${val}" data-ps="${k}" />`;
    }).join('');
  } else if (p === 'indicf5') {
    html += `<div class="row2"><div><label class="lbl">Quality</label><select data-pss="f5Quality"><option value="best">Best</option><option value="fast" ${s.f5Quality === 'fast' ? 'selected' : ''}>Faster</option></select></div><div></div></div>`
      + '<p class="muted tiny">Natural voice cloned from a real recording (AI4Bharat IndicF5, free, on your Mac). Type in any of: Malayalam, Tamil, Telugu, Kannada, Hindi, Bengali, Marathi, Gujarati, Punjabi, Odia, Assamese. It copies the speaking style of the recording, so a chatty recording gives chatty speech. Make your own in Voice Lab → Clone my voice.</p>';
  } else if (p === 'indic' && currentVoice.id.startsWith('m:')) {
    html = '<p class="muted tiny" style="margin-top:12px">Basic Meta MMS voice. Works without any account, but its licence is <b>non-commercial</b>, so don\'t use it in monetized videos. For natural voices pick a named speaker (e.g. Anjali · Malayalam).</p>';
  } else if (p === 'indic') {
    const sel = (k, l, opts, d) => `<div><label class="lbl">${l}</label><select data-pss="${k}">${opts.map(([v, t]) => `<option value="${v}" ${(s[k] || d) === v ? 'selected' : ''}>${t}</option>`).join('')}</select></div>`;
    html = '<div class="row2">' + sel('indicStyle', 'Speaking style', [['talkative', '💬 Talkative (casual)'], ['natural', 'Natural'], ['story', 'Storyteller'], ['calm', 'Calm'], ['news', 'News / formal']], 'talkative')
      + sel('indicPace', 'Pace', [['', 'Auto (fits style)'], ['slow', 'Slow'], ['moderate', 'Moderate'], ['fast', 'Fast']], '') + '</div>'
      + '<div class="row2">' + sel('indicEmotion', 'Emotion', ['neutral', 'happy', 'excited', 'surprised', 'sad', 'angry', 'curious'].map((e) => [e, e[0].toUpperCase() + e.slice(1)]), 'neutral')
      + sel('indicPitch', 'Pitch', [['low', 'Low'], ['moderate', 'Normal'], ['high', 'High']], 'moderate') + '</div>'
      + '<p class="muted tiny">For a talkative feel, the <b>words</b> matter as much as the voice: write the way people speak (സംസാരഭാഷ), e.g. “പോവാണ്” not “പോകുന്നു”, and keep everyday English words like ഫ്രണ്ട്സ്, വീഡിയോ. The 🧑 Sound human button does this for you if an AI is connected.</p>'
      + `<p class="muted tiny">Free AI4Bharat voice, runs on your Mac. Type your script in ${esc(langName(currentVoice.lang))} script. ${indicTokenOk ? '' : '<b style="color:var(--warn)">One-time setup needed:</b> add a free Hugging Face token in Settings → Indian-language voices.'}</p>`;
  } else if (p === 'chatterbox') {
    html += '';
    const range = (k, l, min, max, step, d, hint) => { const val = s[k] ?? d; return `<label class="lbl" title="${hint}">${l} <output>${Number(val).toFixed(2)}</output></label><input type="range" min="${min}" max="${max}" step="${step}" value="${val}" data-ps="${k}" />`; };
    html += `<div class="row2"><div><label class="lbl">Language</label><select data-pss="language">${Object.entries(cbLangs).map(([c, n]) => `<option value="${c}" ${(s.language || 'en') === c ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>
      <div><label class="lbl">Engine</label><select data-pss="cbModel"><option value="turbo">Turbo · sound tags</option><option value="expressive" ${s.cbModel === 'expressive' ? 'selected' : ''}>Expressive · emotion (slow)</option></select></div></div>`
      + (s.cbModel === 'expressive'
        ? range('emotion', 'Emotion', 0.25, 1.5, 0.05, 0.5, 'Higher = more dramatic and emotional. 0.5 is natural.')
          + range('pace', 'Steadiness', 0.2, 0.8, 0.05, 0.5, 'Lower = slower, more deliberate and dramatic. Try 0.3 with emotion 0.7 for storytelling.')
          + '<p class="muted tiny">Expressive is slow on Apple Silicon (several times longer than the audio itself). Use it for short, emotional lines.</p>'
        : '<p class="muted tiny">Turbo takes about twice the length of the audio to generate, free and offline. Add human sounds with the tag buttons above the text, like <code>[laugh]</code> or <code>[sigh]</code>.</p>')
      + '<p class="muted tiny">Languages other than English use the multilingual model automatically (no sound tags).</p>';
  } else if (p === 'kokoro') {
    html = '<p class="muted tiny" style="margin-top:12px">Free neural voice running on your Mac, offline. English only. For the most human-sounding voices add an ElevenLabs key.</p>';
  } else if (p === 'system') {
    html = '<p class="muted tiny" style="margin-top:12px">Basic macOS voice, which sounds robotic. Pick a ★★★★ Neural voice for natural sound, or download Premium voices in System Settings → Accessibility → Spoken Content for much more natural sound.</p>';
  }
  $('#providerSettings').innerHTML = html;
  const save = () => {
    const o = {};
    if ($('#styleTxt')) o.instructions = $('#styleTxt').value;
    $$('[data-ps]').forEach((r) => { o[r.dataset.ps] = Number(r.value); r.previousElementSibling.querySelector('output').textContent = Number(r.value).toFixed(2); });
    $$('[data-pss]').forEach((r) => { o[r.dataset.pss] = r.value; });
    store.set('ps.' + real, o);
  };
  $('#styleSel')?.addEventListener('change', (e) => { $('#styleTxt').value = e.target.value; save(); });
  $('#providerSettings').oninput = save;
  if (!store.get('ps.' + real, null)) save();
  $('#providerSettings').onchange = (e) => { save(); if (e.target.dataset.pss) { renderProviderSettings(); } };
  updateTagBar();
}
const TAGS = [['[laugh]', '😂 laugh'], ['[chuckle]', '😄 chuckle'], ['[sigh]', '😮‍💨 sigh'], ['[gasp]', '😲 gasp'], ['[clear throat]', 'ahem'], ['[cough]', 'cough'], ['[sniff]', 'sniff'], ['[groan]', 'groan'], ['[whispering]', '🤫 whisper'], ['[sarcastic]', 'sarcastic'], ['[happy]', 'happy'], ['[surprised]', 'surprised'], ['[angry]', 'angry'], ['[dramatic]', 'dramatic']];
function updateTagBar() {
  const ps = store.get('ps.' + currentVoice?.provider, {});
  const on = currentVoice?.provider === 'chatterbox' || (currentVoice?.provider === 'custom' && currentVoice.base?.provider === 'chatterbox');
  const turbo = (ps.cbModel || 'turbo') === 'turbo' && (ps.language || 'en') === 'en';
  $('#tagBar').classList.toggle('hidden', !(on && turbo));
}
$('#tagBar').innerHTML = '<span class="muted small">Human sounds:</span>' + TAGS.map(([t, l]) => `<button class="chip" data-tag="${t}">${l}</button>`).join('');
$('#tagBar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tag]'); if (!b) return;
  const ta = $('#ttsText'); const a = ta.selectionStart; const z = ta.selectionEnd;
  const ins = (a && !/\s$/.test(ta.value.slice(0, a)) ? ' ' : '') + b.dataset.tag + ' ';
  ta.setRangeText(ins, a, z, 'end'); ta.focus(); updateCount(); store.set('text', ta.value);
});
function currentSettings() {
  return {
    ...store.get('ps.' + currentVoice.provider, {}),
    speed: Number($('#speed').value), pitch: Number($('#pitch').value), effect: $('#effect').value,
    format: $('#format').value, normalize: $('#normalize').checked,
    polish: $('#polish').checked, rhythm: $('#rhythm').checked, roomTone: $('#roomTone').checked,
    smartRead: $('#smartRead').checked, autoFix: $('#autoFix').checked, take: store.get('take.' + voiceKey(currentVoice), 0),
  };
}
for (const id of ['polish', 'rhythm', 'roomTone', 'normalize', 'smartRead', 'autoFix']) {
  const saved = store.get('opt.' + id, null); if (saved !== null) $('#' + id).checked = saved;
  $('#' + id).addEventListener('change', (e) => store.set('opt.' + id, e.target.checked));
}
$('#ttsVoiceBtn').addEventListener('click', () => openPicker(setVoice));
$('#speed').addEventListener('input', (e) => { $('#speedOut').textContent = Number(e.target.value).toFixed(2) + '×'; });
$('#pitch').addEventListener('input', (e) => { $('#pitchOut').textContent = (e.target.value > 0 ? '+' : '') + e.target.value + ' st'; });
function updateCount() {
  const t = $('#ttsText').value; const words = t.trim() ? t.trim().split(/\s+/).length : 0;
  $('#charCount').textContent = `${t.length.toLocaleString()} characters · ${words} words`;
  const secs = Math.round(words / 2.5 / (Number($('#speed').value) || 1));
  $('#estTime').textContent = words ? `≈ ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')} of audio` : '';
}
$('#ttsText').addEventListener('input', () => { updateCount(); store.set('text', $('#ttsText').value); });
$('#speed').addEventListener('change', updateCount);

$('#generateBtn').addEventListener('click', (e) => busy(e.currentTarget, 'Generating…', async () => {
  if (!currentVoice) throw new Error('Pick a voice first.');
  const text = $('#ttsText').value;
  if (!text.trim()) throw new Error('Type some text first.');
  const item = await api('/api/tts', { method: 'POST', body: { provider: currentVoice.provider, voiceId: currentVoice.id, voiceName: currentVoice.label, text, settings: currentSettings() } });
  showResult($('#lastResult'), item, true, { newTake: true });
  renderRecent();
}));
function qaNote(item) {
  const q = item.qa; if (!q) return '';
  if (q.flagged?.length) return `<span class="qa-note warn">⚠ ${q.flagged.length} sentence${q.flagged.length > 1 ? 's' : ''} may sound off (${esc(q.flagged.map((f) => '#' + (f.index + 1)).join(', '))}). Try 🎲 New take.</span>`;
  return `<span class="qa-note">✓ ${q.checked} sentences checked${q.fixed ? `, ${q.fixed} glitch${q.fixed > 1 ? 'es' : ''} auto-fixed` : ''}</span>`;
}
function showResult(el, item, autoplay, opts = {}) {
  el.classList.remove('hidden');
  el.innerHTML = `<div class="res-top"><div class="player-meta"><b>${esc(item.voiceName)}</b><span class="muted small">${PROVIDER_NAMES[item.provider] || ''} · ${item.duration ?? '?'}s · ${item.format.toUpperCase()}</span></div>
    <audio controls src="${item.url}" ${autoplay ? 'autoplay' : ''}></audio></div>
    <div class="res-actions">
      <a class="btn primary" href="${item.url}?download=${encodeURIComponent(fileName(item))}">⬇ Audio</a>
      ${item.srtUrl || item.srt ? `<a class="btn" href="${item.srtUrl || '/audio/' + item.srt}?download=${encodeURIComponent(fileName(item).replace(/\.\w+$/, '.srt'))}" title="Subtitles for YouTube">⬇ Subtitles (.srt)</a>` : ''}
      <button class="btn" data-export="${item.id}:music">🎵 Add music</button>
      <button class="btn" data-export="${item.id}:video">🎬 Make video</button>
      ${opts.newTake ? '<button class="btn" id="newTakeBtn" title="Same text and voice, a different performance">🎲 New take</button>' : ''}
      ${qaNote(item)}
    </div>`;
}
const fileName = (h) => `${(h.voiceName || 'voice').replace(/[^\w]+/g, '_')}_${h.id}.${h.format}`;

// AI chips on the TTS page
$('#ttsAiProvider').addEventListener('change', (e) => store.set('aiProv', e.target.value));
$$('[data-ai]').forEach((b) => b.addEventListener('click', () => busy(b, '…', async () => {
  const task = b.dataset.ai; const text = $('#ttsText').value.trim();
  if (!text) throw new Error('Write or paste some text first (or use the AI Script Writer).');
  const options = { text };
  if (task === 'translate') { const l = prompt('Translate into which language?', 'Malayalam'); if (!l) return; options.language = l; }
  const prov = aiProviders.find((p) => p.id === $('#ttsAiProvider').value);
  const { text: out } = await api('/api/ai', { method: 'POST', body: { provider: prov.id, model: prov.default, task, options } });
  store.set('undoText', $('#ttsText').value);
  $('#ttsText').value = out; updateCount(); store.set('text', out);
  toast(`Updated by ${prov.name}. Press ⌘Z in the box to undo.`);
})));

// ------------------------------------------------------------------ history
function histRow(h) {
  return `<div class="hist">${avatar({ name: h.voiceName, provider: h.provider })}
    <div class="txt"><b>${esc(h.voiceName)}</b> <span class="muted small">· ${PROVIDER_NAMES[h.provider] || h.provider} · ${h.duration ?? '?'}s · ${new Date(h.createdAt).toLocaleString()}</span><p title="${esc(h.text)}">${esc(h.text)}</p></div>
    <audio controls preload="none" src="${h.url}"></audio>
    <div class="acts"><a class="btn small" href="${h.url}?download=${encodeURIComponent(fileName(h))}" title="Download audio">⬇</a>
      ${h.srtUrl ? `<a class="btn small" href="${h.srtUrl}?download=${encodeURIComponent(fileName(h).replace(/\.\w+$/, '.srt'))}" title="Download subtitles (.srt)">CC</a>` : ''}
      <button class="btn small" data-export="${h.id}:music" title="Add background music">🎵</button>
      <button class="btn small" data-export="${h.id}:video" title="Make a video">🎬</button>
      ${h.videoUrl ? `<a class="btn small" href="${h.videoUrl}?download=${encodeURIComponent(fileName(h).replace(/\.\w+$/, '.mp4'))}" title="Download last video">⬇🎬</a>` : ''}
      <button class="btn small" data-reuse="${h.id}" title="Put text back in the editor">↺</button>
      <button class="btn small danger" data-del="${h.id}" title="Delete">🗑</button></div></div>`;
}
let historyCache = [];
async function renderHistory() {
  historyCache = await api('/api/history');
  $('#historyList').innerHTML = historyCache.map(histRow).join('') || '<div class="empty">Nothing generated yet.</div>';
}
async function renderRecent() {
  historyCache = await api('/api/history');
  $('#recentList').innerHTML = historyCache.slice(0, 5).map(histRow).join('') || '<div class="empty">Your generated audio will show up here.</div>';
}
document.addEventListener('click', async (e) => {
  const del = e.target.closest('[data-del]');
  if (del) {
    if (!confirm('Delete this audio file from your computer?')) return;
    await api('/api/history?id=' + del.dataset.del, { method: 'DELETE' }); renderHistory(); renderRecent();
  }
  const re = e.target.closest('[data-reuse]');
  if (re) {
    const h = historyCache.find((x) => x.id === re.dataset.reuse);
    $('#ttsText').value = h.text; updateCount(); go('tts');
  }
});

// ------------------------------------------------------------------ multi-voice studio
let project = store.get('project', null) || {
  name: 'My YouTube Project',
  cast: [], blocks: [],
};
const saveProject = () => store.set('project', project);
function defaultVoiceFor(i) {
  const good = voices.filter((v) => v.category !== 'custom' && (v.realism || 0) >= 3.4);
  // Alternate female / male so speakers are easy to tell apart.
  const f = good.filter((v) => v.gender === 'female'); const m = good.filter((v) => v.gender === 'male');
  const pool = f.length && m.length ? (i % 2 ? m : f) : good;
  return pool[Math.floor(i / 2) % Math.max(pool.length, 1)] || voices[0];
}
function ensureCast(speaker) {
  let c = project.cast.find((x) => x.speaker.toLowerCase() === speaker.toLowerCase());
  if (!c) { c = { speaker, voice: defaultVoiceFor(project.cast.length), effect: 'none' }; project.cast.push(c); }
  return c;
}
function parseScript(text) {
  const blocks = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim(); if (!line) continue;
    const m = line.match(/^\**([\p{L}\p{N} ._'-]{1,32})\**\s*:\s*(.+)$/u);
    if (m) { ensureCast(m[1].trim()); blocks.push({ id: crypto.randomUUID(), speaker: m[1].trim(), text: m[2].trim() }); }
    else { ensureCast('Narrator'); blocks.push({ id: crypto.randomUUID(), speaker: 'Narrator', text: line }); }
  }
  return blocks;
}
function renderStudio() {
  $('#projName').value = project.name;
  $('#castList').innerHTML = project.cast.map((c, i) => `<div class="cast">
      <input value="${esc(c.speaker)}" data-cast-name="${i}" />
      <button class="voice-pick" data-cast-voice="${i}">${avatar(c.voice)}<span class="vp-text"><b>${esc(c.voice?.label || 'Pick')}</b><small>${esc(PROVIDER_NAMES[c.voice?.provider] || '')}</small></span></button>
      <select data-cast-fx="${i}" title="Effect" style="width:120px">${effects.map((f) => `<option value="${f.id}" ${f.id === c.effect ? 'selected' : ''}>${esc(f.label)}</option>`).join('')}</select>
      <button class="x" data-cast-del="${i}" title="Remove">✕</button></div>`).join('')
    + '<button class="btn small" id="castAdd">+ Speaker</button>';
  $('#blocks').innerHTML = project.blocks.map((b, i) => `<div class="block" data-b="${i}">
      <select data-bspk="${i}">${project.cast.map((c) => `<option ${c.speaker === b.speaker ? 'selected' : ''}>${esc(c.speaker)}</option>`).join('')}</select>
      <textarea data-btxt="${i}" rows="2">${esc(b.text)}</textarea>
      <div class="bacts">
        ${b.url ? `<audio controls src="${b.url}" preload="none"></audio>` : '<span class="status">Not generated</span>'}
        <div class="row-inline"><button class="btn small" data-bgen="${i}">${b.url ? '↻ Regenerate' : '▶ Generate'}</button>
          <button class="btn small" data-bup="${i}" title="Move up">↑</button><button class="btn small danger" data-bdel="${i}" title="Delete">✕</button></div>
      </div></div>`).join('') || '<div class="empty">Click “Paste script…” to import a dialogue (lines like <code>Host: Welcome back!</code>), or add lines one by one.</div>';
}
async function genBlock(i) {
  const b = project.blocks[i]; const c = ensureCast(b.speaker);
  if (!b.text.trim()) return;
  const item = await api('/api/tts', { method: 'POST', body: {
    provider: c.voice.provider, voiceId: c.voice.id, voiceName: `${c.speaker} (${c.voice.label})`, text: b.text, project: project.name,
    settings: { ...store.get('ps.' + c.voice.provider, {}), effect: c.effect, format: 'wav', speed: 1, pitch: 0, normalize: false, polish: $('#polish').checked, rhythm: $('#rhythm').checked, smartRead: $('#smartRead').checked, autoFix: $('#autoFix').checked },
  } });
  b.histId = item.id; b.url = item.url; b.genText = b.text; b.genVoice = voiceKey(c.voice) + c.effect; saveProject();
}
$('#page-studio').addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.btxt) { project.blocks[t.dataset.btxt].text = t.value; saveProject(); }
  if (t.id === 'projName') { project.name = t.value; saveProject(); }
});
$('#page-studio').addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.bspk) { project.blocks[t.dataset.bspk].speaker = t.value; saveProject(); }
  if (t.dataset.castFx) { project.cast[t.dataset.castFx].effect = t.value; saveProject(); }
  if (t.dataset.castName !== undefined) {
    const c = project.cast[t.dataset.castName]; const old = c.speaker; c.speaker = t.value.trim() || old;
    project.blocks.forEach((b) => { if (b.speaker === old) b.speaker = c.speaker; }); saveProject(); renderStudio();
  }
});
$('#page-studio').addEventListener('click', async (e) => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.id === 'castAdd') { ensureCast(prompt('Speaker name?', `Speaker ${project.cast.length + 1}`) || `Speaker ${project.cast.length + 1}`); saveProject(); renderStudio(); }
  if (t.dataset.castVoice) openPicker((v) => { project.cast[t.dataset.castVoice].voice = v; saveProject(); renderStudio(); });
  if (t.dataset.castDel) { project.cast.splice(t.dataset.castDel, 1); saveProject(); renderStudio(); }
  if (t.dataset.bgen) busy(t, '', async () => { await genBlock(Number(t.dataset.bgen)); renderStudio(); });
  if (t.dataset.bdel) { project.blocks.splice(t.dataset.bdel, 1); saveProject(); renderStudio(); }
  if (t.dataset.bup && t.dataset.bup > 0) { const i = Number(t.dataset.bup); [project.blocks[i - 1], project.blocks[i]] = [project.blocks[i], project.blocks[i - 1]]; saveProject(); renderStudio(); }
});
$('#projAdd').addEventListener('click', () => {
  const speaker = project.blocks.at(-1)?.speaker || ensureCast('Narrator').speaker; ensureCast(speaker);
  project.blocks.push({ id: crypto.randomUUID(), speaker, text: '' }); saveProject(); renderStudio();
  $$('#blocks textarea').at(-1)?.focus();
});
$('#projImport').addEventListener('click', () => {
  const txt = prompt('Paste your script. Use one line per turn like:\nHost: Welcome back!\nGuest: Thanks for having me.\n(Lines without a name go to “Narrator”.)');
  if (txt) importToStudio(txt);
});
function importToStudio(txt) {
  const replace = !project.blocks.length || confirm('Replace the current lines? (Cancel = append)');
  if (replace) project.blocks = [];
  project.blocks.push(...parseScript(txt)); saveProject(); renderStudio(); go('studio');
}
const needsGen = (b) => b.text.trim() && (!b.url || b.genText !== b.text || b.genVoice !== voiceKey(ensureCast(b.speaker).voice) + ensureCast(b.speaker).effect);
async function genAll(btn) {
  const todo = project.blocks.map((b, i) => [b, i]).filter(([b]) => needsGen(b));
  let n = 0;
  for (const [, i] of todo) { btn.innerHTML = `<span class="spinner"></span>Line ${++n}/${todo.length}`; await genBlock(i); }
  renderStudio();
}
$('#projGenAll').addEventListener('click', (e) => busy(e.currentTarget, 'Generating…', () => genAll(e.currentTarget)));
$('#projExport').addEventListener('click', (e) => busy(e.currentTarget, 'Exporting…', async () => {
  const btn = e.currentTarget;
  if (project.blocks.some(needsGen)) await genAll(btn);
  const item = await api('/api/merge', { method: 'POST', body: {
    name: project.name, format: $('#projFormat').value, normalize: $('#projNormalize').checked,
    clips: project.blocks.filter((b) => b.histId).map((b) => ({ id: b.histId, pauseMs: Number($('#projPause').value) })),
  } });
  showResult($('#projResult'), item, false); toast('Project exported — also saved in History.');
}));

// ------------------------------------------------------------------ AI script writer
function syncWriterModels() {
  const p = aiProviders.find((x) => x.id === $('#wProvider').value); if (!p) return;
  $('#wModelList').innerHTML = p.models.map((m) => `<option value="${esc(m)}">`).join('');
  $('#wModel').value = store.get('wModel.' + p.id, p.default || p.models[0] || '');
}
$('#wProvider').addEventListener('change', (e) => { store.set('aiProv', e.target.value); syncWriterModels(); });
$('#wModel').addEventListener('change', (e) => store.set('wModel.' + $('#wProvider').value, e.target.value));
$('#wOut').value = store.get('wOut', '');
$('#wOut').addEventListener('input', () => store.set('wOut', $('#wOut').value));
$('#wGo').addEventListener('click', (e) => busy(e.currentTarget, 'Writing…', async () => {
  const topic = $('#wTopic').value.trim(); if (!topic) throw new Error('Enter a video topic.');
  const task = $('#wFormat').value;
  const options = { topic, words: $('#wWords').value, tone: $('#wTone').value, language: $('#wLang').value, notes: $('#wNotes').value, audience: $('#wNotes').value };
  if (task === 'dialogue') { options.text = `Topic: ${topic}. About ${options.words} words, tone: ${options.tone}, language: ${options.language}. ${options.notes}`; options.speakers = 'two hosts named Alex and Sam'; }
  const { text } = await api('/api/ai', { method: 'POST', body: { provider: $('#wProvider').value, model: $('#wModel').value, task, options } });
  $('#wOut').value = text; store.set('wOut', text);
}));
$('#wRefineBtn').addEventListener('click', (e) => busy(e.currentTarget, 'Refining…', async () => {
  const instr = $('#wRefine').value.trim(); const cur = $('#wOut').value.trim();
  if (!instr || !cur) throw new Error('Write a script first, then describe the change.');
  const { text } = await api('/api/ai', { method: 'POST', body: { provider: $('#wProvider').value, model: $('#wModel').value, task: 'custom',
    options: { prompt: `Here is my current script. Apply this change and return the full revised script only.\nChange: ${instr}`, text: cur } } });
  $('#wOut').value = text; store.set('wOut', text); $('#wRefine').value = '';
}));
$('#wRefine').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#wRefineBtn').click(); });
$('#wCopy').addEventListener('click', () => { navigator.clipboard.writeText($('#wOut').value); toast('Copied'); });
$('#wToTts').addEventListener('click', () => { $('#ttsText').value = $('#wOut').value; updateCount(); go('tts'); });
$('#wToStudio').addEventListener('click', () => { if ($('#wOut').value.trim()) importToStudio($('#wOut').value); });

// ------------------------------------------------------------------ settings
async function loadSettings() {
  const s = await api('/api/settings');
  $$('[data-key]').forEach((i) => { const k = s.keys[i.dataset.key]; i.value = ''; i.placeholder = k.set ? `Saved ${k.masked}${k.fromEnv ? ' (from environment)' : ''} — type to replace` : i.placeholder.replace(/^Saved.*$/, 'Paste API key'); });
  $$('[data-k]').forEach((p) => { const k = s.keys[p.dataset.k]; p.textContent = k.set ? 'Connected' : 'Not set'; p.classList.toggle('ok', k.set); });
  $$('[data-model]').forEach((i) => { i.value = s.models[i.dataset.model] || ''; });
  $('#compatName').value = s.compat.name; $('#compatBase').value = s.compat.baseUrl; $('#compatModel').value = s.compat.model;
  $('#ollamaBase').value = s.ollama.baseUrl;
  const o = aiProviders.find((p) => p.id === 'ollama');
  $('#ollamaPill').textContent = o?.ready ? `Running · ${o.models.length} models` : 'Not detected'; $('#ollamaPill').classList.toggle('ok', !!o?.ready);
}
$('#saveSettings').addEventListener('click', (e) => busy(e.currentTarget, 'Saving…', async () => {
  const keys = {}; $$('[data-key]').forEach((i) => { if (i.value.trim()) keys[i.dataset.key] = i.value.trim(); });
  const models = {}; $$('[data-model]').forEach((i) => { if (i.value.trim()) models[i.dataset.model] = i.value.trim(); });
  await api('/api/settings', { method: 'POST', body: { keys, models,
    compat: { name: $('#compatName').value, baseUrl: $('#compatBase').value, model: $('#compatModel').value },
    ollama: { baseUrl: $('#ollamaBase').value } } });
  $('#saveMsg').textContent = 'Saved. Reloading voices…';
  await Promise.all([loadVoices(), loadStatus(), loadAiProviders()]);
  await loadSettings();
  $('#saveMsg').textContent = `Saved ✓ — ${voices.length} voices available.`;
}));

// ------------------------------------------------------------------ voice lab
const RECIPES = [
  { name: 'Movie Trailer', d: 'Deep, epic, dramatic', pitch: -4, speed: 0.9, effect: 'hall', style: 'Epic movie-trailer narrator, deep and dramatic, with long pauses.' },
  { name: 'Robot Buddy', d: 'Friendly machine', pitch: 1, speed: 1, effect: 'robot', style: 'Cheerful helpful robot.' },
  { name: 'Monster', d: 'Huge and scary', pitch: -2, speed: 0.85, effect: 'giant', style: 'Menacing growling monster.' },
  { name: 'Cartoon Critter', d: 'Squeaky and fast', pitch: 0, speed: 1.15, effect: 'chipmunk', style: 'Hyper excited cartoon character.' },
  { name: 'Spooky Ghost', d: 'Haunting whisper', pitch: 0, speed: 0.85, effect: 'ghost', style: 'Eerie, whispery ghost telling a scary story.' },
  { name: '1940s Radio', d: 'Vintage broadcast', pitch: 0, speed: 1.05, effect: 'radio', style: 'Old-time radio announcer, fast and enthusiastic.' },
  { name: 'Calm Narrator', d: 'Slow, warm, clear', pitch: -1, speed: 0.92, effect: 'none', style: 'Calm, warm documentary narrator.' },
  { name: 'Hype YouTuber', d: 'Fast and energetic', pitch: 1, speed: 1.12, effect: 'none', style: 'Super energetic YouTuber, excited and punchy.' },
  { name: 'Alien Visitor', d: 'Wobbly, otherworldly', pitch: 0, speed: 0.95, effect: 'alien', style: 'Curious alien speaking carefully.' },
  { name: 'Phone Call', d: 'On the line', pitch: 0, speed: 1, effect: 'phone', style: 'Casual phone conversation.' },
  { name: 'Stadium Announcer', d: 'Big and booming', pitch: -2, speed: 0.95, effect: 'megaphone', style: 'Booming stadium announcer.' },
  { name: 'Kid Storyteller', d: 'Young and bright', pitch: 0, speed: 1.05, effect: 'kid', style: 'Bright, curious kid telling a story.' },
];
const DESIGN_IDEAS = ['Old wise wizard', 'Energetic female sports commentator', 'Calm Indian English male narrator', 'Raspy pirate captain', 'Soft ASMR whisper', 'Confident tech reviewer', 'Grandmother telling bedtime stories', 'Sarcastic teenage gamer'];
let cvBase = null; let cvEditId = null;
function setCvBase(v) {
  cvBase = v;
  $('#cvBaseBtn').innerHTML = `${avatar(v)}<span class="vp-text"><b>${esc(v.label)}</b><small>${esc(voiceMeta(v))}</small></span><span>▾</span>`;
  $('#cvStyleWrap').classList.toggle('hidden', !['openai', 'gemini'].includes(v.provider));
}
function cvRecipe() {
  return { pitch: Number($('#cvPitch').value), speed: Number($('#cvSpeed').value), effect: $('#cvEffect').value, instructions: $('#cvStyle').value };
}
function setCvSliders(r) {
  $('#cvPitch').value = r.pitch ?? 0; $('#cvSpeed').value = r.speed ?? 1; $('#cvEffect').value = r.effect || 'none'; $('#cvStyle').value = r.instructions || r.style || '';
  $('#cvPitch').dispatchEvent(new Event('input')); $('#cvSpeed').dispatchEvent(new Event('input'));
}
function renderLab() {
  const keepFx = $('#cvEffect').value || 'none';
  $('#cvEffect').innerHTML = effects.map((f) => `<option value="${f.id}">${esc(f.label)}</option>`).join('');
  $('#cvEffect').value = keepFx;
  if (!cvBase && currentVoice && currentVoice.provider !== 'custom') setCvBase(currentVoice);
  $('#recipes').innerHTML = RECIPES.map((r, i) => `<button class="recipe" data-recipe="${i}"><b>${esc(r.name)}</b><small>${esc(r.d)}</small></button>`).join('');
  $('#dsIdeas').innerHTML = DESIGN_IDEAS.map((d) => `<button class="recipe" data-idea="${esc(d)}">${esc(d)}</button>`).join('');
  const hasEl = voices.some((v) => v.provider === 'elevenlabs');
  $('#clKeyNote').innerHTML = hasEl ? '✅ ElevenLabs connected.' : '⚠️ Cloning needs an ElevenLabs API key (Settings). The Voice Designer tab is free and works now.';
  renderMyVoices();
}
function renderMyVoices() {
  const mine = voices.filter((v) => v.category === 'custom');
  const html = mine.map((v) => { const i = voices.indexOf(v); return `<div class="vcard">
      <div class="vtop">${avatar(v)}<div class="nm"><b>${esc(v.label)}</b><small>${esc(PROVIDER_NAMES[v.provider])}${v.base ? ' · based on ' + esc(v.base.label) : ''}</small></div></div>
      <div class="muted small">${esc(v.description)}</div>
      <div class="vacts"><button class="btn small" data-preview="${i}" data-label="▶ Preview">▶ Preview</button><button class="btn small primary" data-use="${i}">Use voice</button>${v.provider === 'custom' ? `<button class="btn small" data-edit="${i}" title="Edit">✎</button>` : ''}<button class="btn small danger" data-delvoice="${i}" title="Delete">🗑</button></div></div>`; }).join('');
  $('#myVoices').innerHTML = html || '<div class="empty">No custom voices yet. Create one above, and it will appear here, in the Voice Library and in every voice picker.</div>';
}
function editCustom(v) {
  go('lab'); tab('build');
  cvEditId = v.id; $('#cvName').value = v.name; $('#cvDesc').value = v.description.startsWith('Custom voice built on') ? '' : v.description;
  const base = voices.find((x) => x.provider === v.base.provider && x.id === v.base.id) || v.base; setCvBase(base);
  setCvSliders(v.recipe || {}); $('#cvEditing').textContent = `Editing “${v.name}”. Saving will update it.`;
}
async function deleteVoice(v) {
  const where = v.provider === 'custom' ? 'from this app' : 'from your ElevenLabs account';
  if (!confirm(`Delete the voice “${v.label}” ${where}? Audio you already generated is kept. This can't be undone.`)) return;
  try { await api('/api/custom-voices?id=' + encodeURIComponent(v.id), { method: 'DELETE' }); await loadVoices(); renderLab(); toast('Voice deleted'); }
  catch (e) { toast(e.message, true); }
}
function tab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.tab-body').forEach((b) => b.classList.toggle('hidden', b.id !== 'tab-' + name));
}
$$('.tab').forEach((t) => t.addEventListener('click', () => tab(t.dataset.tab)));
$('#cvBaseBtn').addEventListener('click', () => openPicker((v) => { if (v.provider === 'custom') return toast('Pick a regular voice as the base.', true); setCvBase(v); }));
$('#cvPitch').addEventListener('input', (e) => { $('#cvPitchOut').textContent = (e.target.value > 0 ? '+' : '') + e.target.value + ' st'; });
$('#cvSpeed').addEventListener('input', (e) => { $('#cvSpeedOut').textContent = Number(e.target.value).toFixed(2) + '×'; });
$('#recipes').addEventListener('click', (e) => {
  const b = e.target.closest('[data-recipe]'); if (!b) return; const r = RECIPES[b.dataset.recipe];
  setCvSliders(r); if (!$('#cvName').value || RECIPES.some((x) => x.name === $('#cvName').value)) $('#cvName').value = r.name;
  cvEditId = null; $('#cvEditing').textContent = '';
});
const cvPreviewAudio = new Audio();
$('#cvPreview').addEventListener('click', (e) => busy(e.currentTarget, 'Rendering…', async () => {
  if (!cvBase) throw new Error('Pick a base voice.');
  const r = cvRecipe();
  const item = await api('/api/tts', { method: 'POST', body: { provider: cvBase.provider, voiceId: cvBase.id, voiceName: 'Preview', text: $('#cvTest').value || 'Hello!', noHistory: true,
    settings: { ...store.get('ps.' + cvBase.provider, {}), ...r, format: 'mp3', normalize: true } } });
  cvPreviewAudio.src = item.url; cvPreviewAudio.play();
}));
$('#cvSave').addEventListener('click', (e) => busy(e.currentTarget, 'Saving…', async () => {
  if (!cvBase) throw new Error('Pick a base voice.');
  const v = await api('/api/custom-voices', { method: 'POST', body: { id: cvEditId, name: $('#cvName').value, description: $('#cvDesc').value, base: cvBase, settings: cvRecipe() } });
  cvEditId = v.id; $('#cvEditing').textContent = `Saved “${v.name}”. Find it under My voices in any voice picker.`;
  await loadVoices(); renderMyVoices(); toast(`“${v.name}” saved to My voices`);
}));

// clone
let samples = []; // { name, data(base64), url }
const toB64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(blob); });
async function addSample(blob, name) {
  if (blob.size > 20e6) return toast(`${name} is over 20 MB, so trim it first.`, true);
  samples.push({ name, data: await toB64(blob), url: URL.createObjectURL(blob) }); renderSamples();
}
function renderSamples() {
  $('#clList').innerHTML = samples.map((s, i) => `<div class="sample">🎧 ${esc(s.name)}<audio controls src="${s.url}"></audio><button class="x" data-rmsample="${i}">✕</button></div>`).join('');
}
$('#clList').addEventListener('click', (e) => { const b = e.target.closest('[data-rmsample]'); if (b) { samples.splice(b.dataset.rmsample, 1); renderSamples(); } });
$('#clFiles').addEventListener('change', async (e) => { for (const f of e.target.files) await addSample(f, f.name); e.target.value = ''; });
const drop = $('#clDrop');
['dragover', 'dragenter'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove('over')));
drop.addEventListener('drop', async (e) => { e.preventDefault(); for (const f of e.dataTransfer.files) await addSample(f, f.name); });
let rec = null; let recTimer = null;
$('#recBtn').addEventListener('click', async () => {
  if (rec) { rec.stop(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const chunks = []; rec = new MediaRecorder(stream);
    rec.ondataavailable = (e) => chunks.push(e.data);
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop()); clearInterval(recTimer);
      $('#recBtn').classList.remove('recording'); $('#recBtn').textContent = '⏺ Record'; rec = null;
      await addSample(new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' }), `Recording ${samples.length + 1}`);
      $('#recTime').textContent = 'Saved. Record more or upload files.';
    };
    rec.start(); const t0 = Date.now();
    $('#recBtn').classList.add('recording'); $('#recBtn').textContent = '⏹ Stop';
    recTimer = setInterval(() => { const s = Math.round((Date.now() - t0) / 1000); $('#recTime').textContent = `Recording… ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }, 500);
  } catch (e) { toast('Microphone not available: ' + e.message, true); }
});
const READ_SCRIPTS = {
  ml: 'ഹായ് ഫ്രണ്ട്സ്! എല്ലാവർക്കും സുഖമല്ലേ? ഇന്ന് ഞാൻ ഒരു കിടിലൻ കാര്യം പറയാൻ പോവാണ് കേട്ടോ. നിങ്ങൾക്ക് ഇഷ്ടപ്പെടും, ഉറപ്പാ!',
  hi: 'हाय दोस्तों! कैसे हो सब? आज मैं आपको एक बहुत ही मज़ेदार चीज़ बताने वाला हूँ, सच में, आपको ज़रूर पसंद आएगी!',
  ta: 'ஹாய் ஃப்ரெண்ட்ஸ்! எல்லாரும் எப்படி இருக்கீங்க? இன்னைக்கு ஒரு செம்ம விஷயம் சொல்லப் போறேன், கண்டிப்பா உங்களுக்கு பிடிக்கும்!',
  te: 'హాయ్ ఫ్రెండ్స్! అందరూ ఎలా ఉన్నారు? ఈరోజు మీకు ఒక సూపర్ విషయం చెప్పబోతున్నాను, మీకు తప్పకుండా నచ్చుతుంది!',
  kn: 'ಹಾಯ್ ಫ್ರೆಂಡ್ಸ್! ಎಲ್ಲರೂ ಹೇಗಿದ್ದೀರಾ? ಇವತ್ತು ನಿಮಗೆ ಒಂದು ಸೂಪರ್ ವಿಷಯ ಹೇಳ್ತೀನಿ, ಖಂಡಿತ ನಿಮಗೆ ಇಷ್ಟ ಆಗುತ್ತೆ!',
};
const CL_LANGS = [['ml', 'Malayalam'], ['ta', 'Tamil'], ['te', 'Telugu'], ['kn', 'Kannada'], ['hi', 'Hindi'], ['bn', 'Bengali'], ['mr', 'Marathi'], ['gu', 'Gujarati'], ['pa', 'Punjabi'], ['or', 'Odia'], ['as', 'Assamese']];
$('#clLang').innerHTML = CL_LANGS.map(([c, n]) => `<option value="${c}">${n}</option>`).join('');
function syncCloneEngine() {
  const indian = $('input[name=clEngine]:checked').value === 'indicf5';
  $('#clIndian').classList.toggle('hidden', !indian);
  const l = $('#clLang').value; const sc = READ_SCRIPTS[l];
  $('#clScript').textContent = sc || 'Say 2–3 casual sentences in your language, then type exactly what you said below.';
  if (indian && (!$('#clTranscript').value || Object.values(READ_SCRIPTS).includes($('#clTranscript').value))) $('#clTranscript').value = sc || '';
}
$$('input[name=clEngine]').forEach((r) => r.addEventListener('change', syncCloneEngine));
$('#clLang').addEventListener('change', syncCloneEngine);
$('#clGo').addEventListener('click', (e) => busy(e.currentTarget, 'Cloning… (this can take a minute)', async () => {
  const body = { name: $('#clName').value, description: $('#clDesc').value, denoise: $('#clDenoise').checked, consent: $('#clConsent').checked, files: samples.map((s) => ({ name: s.name, data: s.data })) };
  if ($('input[name=clEngine]:checked').value === 'indicf5') {
    const v = await api('/api/clone-free', { method: 'POST', body: { ...body, engine: 'indicf5', lang: $('#clLang').value, transcript: $('#clTranscript').value } });
    await loadVoices(); renderLab(); const nv = voices.find((x) => x.id === v.id); if (nv) setVoice(nv);
    samples = []; renderSamples(); toast(`“${v.name}” is ready and selected. Type Malayalam (or any of 11 Indian languages) and generate.`); return;
  }
  if ($('input[name=clEngine]:checked').value === 'free') {
    const v = await api('/api/clone-free', { method: 'POST', body });
    await loadVoices(); renderLab(); const nv = voices.find((x) => x.id === v.id); if (nv) setVoice(nv);
    samples = []; renderSamples(); toast(`“${v.name}” is ready (free clone) and selected in Text to Speech.`); return;
  }
  const { voiceId } = await api('/api/clone', { method: 'POST', body: { name: $('#clName').value, description: $('#clDesc').value, denoise: $('#clDenoise').checked, consent: $('#clConsent').checked, files: samples.map((s) => ({ name: s.name, data: s.data })) } });
  await loadVoices(); renderLab();
  const v = voices.find((x) => x.id === voiceId); if (v) setVoice(v);
  samples = []; renderSamples(); toast('Your cloned voice is ready and selected in Text to Speech.');
}));

// design from description
let dsChosen = null;
$('#dsIdeas').addEventListener('click', (e) => { const b = e.target.closest('[data-idea]'); if (b) $('#dsDesc').value = b.dataset.idea + ', '; $('#dsDesc').focus(); });
$('#dsGo').addEventListener('click', (e) => busy(e.currentTarget, 'Designing voices…', async () => {
  const { previews } = await api('/api/design/previews', { method: 'POST', body: { description: $('#dsDesc').value, text: $('#dsText').value } });
  dsChosen = null;
  $('#dsPreviews').innerHTML = previews.map((p, i) => `<div class="ds-prev" data-gid="${esc(p.generatedVoiceId)}"><b>#${i + 1}</b><audio controls src="${p.url}"></audio><span class="muted small">click to choose</span></div>`).join('') || '<div class="empty">No previews came back. Try a different description.</div>';
  $('#dsSaveRow').classList.toggle('hidden', !previews.length);
}));
$('#dsPreviews').addEventListener('click', (e) => {
  const row = e.target.closest('.ds-prev'); if (!row || e.target.tagName === 'AUDIO') return;
  $$('.ds-prev').forEach((r) => r.classList.toggle('sel', r === row)); dsChosen = row.dataset.gid;
  $$('.ds-prev .muted').forEach((m) => { m.textContent = m.parentElement === row ? '✓ chosen' : 'click to choose'; });
});
$('#dsSave').addEventListener('click', (e) => busy(e.currentTarget, 'Saving…', async () => {
  if (!dsChosen) throw new Error('Click the preview you like first.');
  const { voiceId } = await api('/api/design/save', { method: 'POST', body: { name: $('#dsName').value, description: $('#dsDesc').value, generatedVoiceId: dsChosen } });
  await loadVoices(); renderLab(); const v = voices.find((x) => x.id === voiceId); if (v) setVoice(v);
  toast('Designed voice saved to My voices.');
}));


// ------------------------------------------------------------------ new take
document.addEventListener('click', (e) => {
  if (e.target.id !== 'newTakeBtn') return;
  const k = 'take.' + voiceKey(currentVoice); store.set(k, store.get(k, 0) + 1);
  $('#generateBtn').click();
});

// ------------------------------------------------------------------ pronunciation
let lexEntries = [];
async function renderLex() {
  lexEntries = await api('/api/lexicon');
  if (!lexEntries.length) lexEntries = [{ from: '', to: '' }];
  drawLex(); previewLex();
}
function drawLex() {
  $('#lexList').innerHTML = lexEntries.map((e, i) => `<div class="lex-row">
    <input data-lex="${i}" data-f="from" value="${esc(e.from)}" placeholder="e.g. YouTube" />
    <input data-lex="${i}" data-f="to" value="${esc(e.to)}" placeholder="e.g. You Tube" />
    <button class="x" data-lexdel="${i}" title="Remove">✕</button></div>`).join('');
}
$('#lexList').addEventListener('input', (e) => { const t = e.target; if (t.dataset.lex) lexEntries[t.dataset.lex][t.dataset.f] = t.value; });
$('#lexList').addEventListener('click', (e) => { const b = e.target.closest('[data-lexdel]'); if (b) { lexEntries.splice(b.dataset.lexdel, 1); drawLex(); } });
$('#lexAdd').addEventListener('click', () => { lexEntries.push({ from: '', to: '' }); drawLex(); $$('#lexList input').at(-2)?.focus(); });
$('#lexSave').addEventListener('click', (e) => busy(e.currentTarget, 'Saving…', async () => {
  lexEntries = await api('/api/lexicon', { method: 'POST', body: { entries: lexEntries } });
  if (!lexEntries.length) lexEntries = [{ from: '', to: '' }];
  drawLex(); await previewLex(); toast('Pronunciation dictionary saved');
}));
async function previewLex() {
  const text = $('#ttsText').value.trim();
  if (!text || !currentVoice) { $('#lexOut').innerHTML = '<div class="empty">Write something on the Text to Speech page first.</div>'; return; }
  const r = await api('/api/normalize', { method: 'POST', body: { provider: currentVoice.provider, voiceId: currentVoice.id, text, settings: currentSettings() } });
  const note = { cloud: 'Cloud voices read numbers themselves: only your dictionary and cleanup are applied.', other: 'Number reading is only automatic for English, Malayalam and Hindi; your dictionary still applies.' }[r.lang] || '';
  $('#lexOut').innerHTML = (note ? `<p class="muted tiny">${note}</p>` : '') + r.units.map((u) => `<div class="lex-unit"><div>${esc(u.show)}</div>${u.speak === u.show ? '<div class="sp same">(read as written)</div>' : `<div class="sp">🗣 ${esc(u.speak)}</div>`}</div>`).join('');
}
$('#lexPreview').addEventListener('click', (e) => busy(e.currentTarget, '…', previewLex));

// ------------------------------------------------------------------ YouTube export (music + video)
let exItem = null; let exMusicId = store.get('musicId', null);
const BG_PRESETS = [
  ['Midnight', ['#0d0e12', '#1d1147']], ['Aurora', ['#0f2027', '#2c5364']], ['Royal', ['#2a1a6e', '#0d6e8a']],
  ['Sunset', ['#3a1c4a', '#c0553f']], ['Forest', ['#0b2b26', '#1e5631']], ['Ink', ['#000000', '#1c1c1c']],
];
let vOpts = { aspect: '16:9', bg: store.get('vBg', 0), bgImage: null };
async function findItem(id) {
  return (historyCache.find((h) => h.id === id)) || (await api('/api/history')).find((h) => h.id === id);
}
async function openExport(id, tab) {
  exItem = await findItem(id);
  if (!exItem) return toast('That audio is no longer in History.', true);
  $('#exTitle').textContent = `${exItem.voiceName} · ${exItem.duration ?? '?'}s`;
  $('#mResult').innerHTML = ''; $('#vResult').innerHTML = '';
  $('#exportModal').classList.remove('hidden');
  exTab(tab); renderMusicList(); drawBgSwatches(); drawVideoPreview();
}
function exTab(name) {
  $$('[data-extab]').forEach((t) => t.classList.toggle('active', t.dataset.extab === name));
  $('#ex-music').classList.toggle('hidden', name !== 'music'); $('#ex-video').classList.toggle('hidden', name !== 'video');
  if (name === 'video') drawVideoPreview();
}
$$('[data-extab]').forEach((t) => t.addEventListener('click', () => exTab(t.dataset.extab)));
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-export]'); if (b) { const [id, tab] = b.dataset.export.split(':'); openExport(id, tab); }
  if (e.target.id === 'exportModal' || e.target.closest('[data-close-ex]')) $('#exportModal').classList.add('hidden');
});

async function renderMusicList() {
  const list = await api('/api/music');
  if (!list.find((m) => m.id === exMusicId)) exMusicId = list[0]?.id || null;
  $('#musicList').innerHTML = list.map((m) => `<div class="music-item ${m.id === exMusicId ? 'sel' : ''}" data-mid="${m.id}">
      <input type="radio" name="mpick" ${m.id === exMusicId ? 'checked' : ''} /><b class="small">${esc(m.name)}</b><span class="muted small">${Math.round(m.duration || 0)}s</span>
      <audio controls preload="none" src="/music/${m.id}.mp3"></audio><button class="x" data-mdel="${m.id}" title="Remove">✕</button></div>`).join('')
    || '<div class="empty small">No music yet. Upload a track below.</div>';
}
$('#musicList').addEventListener('click', async (e) => {
  const del = e.target.closest('[data-mdel]');
  if (del) { e.stopPropagation(); if (confirm('Remove this music track from the app?')) { await api('/api/music?id=' + del.dataset.mdel, { method: 'DELETE' }); renderMusicList(); } return; }
  const row = e.target.closest('.music-item'); if (!row || e.target.tagName === 'AUDIO') return;
  exMusicId = row.dataset.mid; store.set('musicId', exMusicId); renderMusicList();
});
$('#musicFile').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  if (f.size > 40e6) return toast('That file is over 40 MB.', true);
  toast('Uploading music…');
  try { const m = await api('/api/music', { method: 'POST', body: { name: f.name, data: await toB64(f) } }); exMusicId = m.id; store.set('musicId', m.id); renderMusicList(); toast('Music added'); }
  catch (err) { toast(err.message, true); }
});
$('#mVol').addEventListener('input', (e) => { $('#mVolOut').textContent = `${e.target.value.replace('-', '−')} dB`; });
$('#mGo').addEventListener('click', (e) => busy(e.currentTarget, 'Mixing…', async () => {
  if (!exMusicId) throw new Error('Upload or pick a music track first.');
  const item = await api('/api/mix', { method: 'POST', body: { id: exItem.id, musicId: exMusicId, volume: Number($('#mVol').value), duck: $('#mDuck').value, intro: Number($('#mIntro').value), outro: Number($('#mOutro').value) } });
  $('#mResult').innerHTML = ''; const card = document.createElement('div'); card.className = 'card player-card'; $('#mResult').append(card);
  showResult(card, item, true); exItem = item; $('#exTitle').textContent = `${item.voiceName} · ${item.duration}s`;
  renderRecent();
}));

// ---- video: everything visual is drawn here (the browser shapes Malayalam, Hindi… perfectly), the server just composes.
function drawBgSwatches() {
  $('#vBg').innerHTML = BG_PRESETS.map(([n, [a, b]], i) => `<div class="bg-sw ${!vOpts.bgImage && vOpts.bg === i ? 'on' : ''}" data-bg="${i}" title="${n}" style="background:linear-gradient(135deg,${a},${b})"></div>`).join('');
}
$('#vBg').addEventListener('click', (e) => { const s = e.target.closest('[data-bg]'); if (!s) return; vOpts.bg = +s.dataset.bg; vOpts.bgImage = null; $('#vBgName').textContent = 'jpg / png'; store.set('vBg', vOpts.bg); drawBgSwatches(); drawVideoPreview(); });
$('#vBgFile').addEventListener('change', (e) => {
  const f = e.target.files[0]; if (!f) return; const img = new Image();
  img.onload = () => { vOpts.bgImage = img; $('#vBgName').textContent = f.name; drawBgSwatches(); drawVideoPreview(); };
  img.src = URL.createObjectURL(f);
});
$('#vAspect').addEventListener('click', (e) => { const b = e.target.closest('[data-v]'); if (!b) return; vOpts.aspect = b.dataset.v; $$('#vAspect button').forEach((x) => x.classList.toggle('on', x === b)); drawVideoPreview(); });
['#vTitle', '#vSubStyle', '#vSubSize', '#vWave'].forEach((s) => $(s).addEventListener('input', drawVideoPreview));
const FONT = '"Inter", "Noto Sans Malayalam", "Malayalam Sangam MN", "Kohinoor Devanagari", "Noto Sans", system-ui, sans-serif';
const dims = () => (vOpts.aspect === '9:16' ? { W: 1080, H: 1920, subH: 320, short: true } : { W: 1920, H: 1080, subH: 320, short: false });
function canvas(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
function drawBackground(ctx, W, H) {
  if (vOpts.bgImage) {
    const img = vOpts.bgImage; const r = Math.max(W / img.width, H / img.height);
    ctx.drawImage(img, (W - img.width * r) / 2, (H - img.height * r) / 2, img.width * r, img.height * r);
    ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(0, 0, W, H);
  } else {
    const [a, b] = BG_PRESETS[vOpts.bg][1]; const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, a); g.addColorStop(1, b); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  }
}
function wrapLines(ctx, text, maxW, maxLines) {
  const words = text.split(/\s+/); const lines = []; let cur = '';
  for (const w of words) { const t = cur ? cur + ' ' + w : w; if (ctx.measureText(t).width > maxW && cur) { lines.push(cur); cur = w; } else cur = t; }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) { const keep = lines.slice(0, maxLines); keep[maxLines - 1] += ' ' + lines.slice(maxLines).join(' '); return keep; }
  return lines;
}
function drawCaption(ctx, text, W, h, short) {
  const style = $('#vSubStyle').value; const size = Math.round((short ? 56 : 50) * Number($('#vSubSize').value));
  ctx.font = `700 ${size}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const lines = wrapLines(ctx, text, W * 0.84, 3); const lh = size * 1.3; const y0 = h / 2 - ((lines.length - 1) * lh) / 2;
  if (style === 'box') {
    const bw = Math.min(W * 0.92, Math.max(...lines.map((l) => ctx.measureText(l).width)) + size * 1.2); const bh = lines.length * lh + size * 0.6;
    ctx.fillStyle = 'rgba(0,0,0,0.62)'; ctx.beginPath(); ctx.roundRect((W - bw) / 2, h / 2 - bh / 2, bw, bh, size * 0.35); ctx.fill();
  }
  lines.forEach((l, i) => {
    const y = y0 + i * lh;
    if (style !== 'box') { ctx.lineJoin = 'round'; ctx.lineWidth = size * 0.16; ctx.strokeStyle = 'rgba(0,0,0,0.9)'; ctx.strokeText(l, W / 2, y); }
    ctx.fillStyle = style === 'yellow' ? '#ffd93b' : '#ffffff'; ctx.fillText(l, W / 2, y);
  });
}
function drawTitle(ctx, W, short) {
  const title = $('#vTitle').value.trim(); if (!title) return false;
  const size = short ? 84 : 76; ctx.font = `800 ${size}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const lines = wrapLines(ctx, title, W * 0.86, 3); const top = short ? 330 : 150;
  ctx.shadowColor = 'rgba(0,0,0,0.6)'; ctx.shadowBlur = 24; ctx.fillStyle = '#fff';
  lines.forEach((l, i) => ctx.fillText(l, W / 2, top + i * size * 1.2)); ctx.shadowBlur = 0;
  return true;
}
function drawVideoPreview() {
  if (!$('#vPreview')) return;
  const { W, H, subH, short } = dims(); const pv = $('#vPreview');
  pv.width = short ? 270 : 480; pv.height = short ? 480 : 270; pv.style.width = short ? '50%' : '100%';
  const full = canvas(W, H); const c = full.getContext('2d');
  drawBackground(c, W, H); drawTitle(c, W, short);
  // waveform placeholder at the same spot the server draws the real one
  const wy = short ? 700 : 380; const wh = short ? 360 : 260; c.strokeStyle = $('#vWave').value; c.lineWidth = 4; c.beginPath();
  for (let x = 0; x <= W; x += 8) { const y = wy + wh / 2 + Math.sin(x / 37) * Math.sin(x / 211) * wh * 0.4; x ? c.lineTo(x, y) : c.moveTo(x, y); } c.stroke();
  if ($('#vSubStyle').value !== 'none') {
    const sample = exItem?.subs?.[0]?.text || 'Your subtitles appear here';
    const sc = canvas(W, subH); drawCaption(sc.getContext('2d'), sample, W, subH, short);
    c.drawImage(sc, 0, H - subH - (short ? 450 : 40));
  }
  pv.getContext('2d').drawImage(full, 0, 0, pv.width, pv.height);
}
$('#vGo').addEventListener('click', (e) => busy(e.currentTarget, 'Rendering video…', async () => {
  const { W, H, subH, short } = dims();
  if (!exItem.subs?.length && $('#vSubStyle').value !== 'none') toast('This audio has no subtitle timing (made before this update), so the video will have no subtitles.');
  const bg = canvas(W, H); drawBackground(bg.getContext('2d'), W, H);
  const tc = canvas(W, H); const hasTitle = drawTitle(tc.getContext('2d'), W, short);
  const blank = canvas(W, subH);
  const subs = [];
  if ($('#vSubStyle').value !== 'none') {
    for (const q of exItem.subs || []) { const sc = canvas(W, subH); drawCaption(sc.getContext('2d'), q.text, W, subH, short); subs.push({ start: q.start, end: q.end, png: sc.toDataURL('image/png') }); }
  }
  const r = await api('/api/video', { method: 'POST', body: { id: exItem.id, aspect: vOpts.aspect, background: bg.toDataURL('image/png'),
    title: hasTitle ? tc.toDataURL('image/png') : null, blank: blank.toDataURL('image/png'), subs, waveColor: $('#vWave').value, subHeight: subH } });
  const name = fileName(exItem).replace(/\.\w+$/, short ? '_short.mp4' : '.mp4');
  $('#vResult').innerHTML = `<video controls src="${r.url}?t=${Date.now()}"></video><div class="res-actions" style="margin-top:8px"><a class="btn primary" href="${r.url}?download=${encodeURIComponent(name)}">⬇ Download video (.mp4)</a>
    ${exItem.srt ? `<a class="btn" href="/audio/${exItem.srt}?download=${encodeURIComponent(name.replace('.mp4', '.srt'))}">⬇ Subtitles (.srt)</a>` : ''}<span class="muted small">Tip: also upload the .srt to YouTube so viewers can turn captions on/off and search finds your words.</span></div>`;
  renderRecent();
}));


// ------------------------------------------------------------------ Pro voice studio
const PRO_PROMPTS = {
  en: [
    ['normal', "Hey everyone, welcome back to the channel. Today I've got something really interesting to show you."],
    ['normal', "So here's the thing: most people get this completely wrong, and honestly, I did too."],
    ['normal', "Let's jump right in and break it down, step by step. Ready? Okay, let's go."],
    ['normal', 'Have you ever wondered why the sky looks orange at sunset? The answer is pretty cool.'],
    ['excited', 'Wait, are you kidding me? This is absolutely amazing!'],
    ['excited', "I can't believe how well this turned out. Seriously, just look at this!"],
    ['excited', 'If you enjoyed this, smash that like button and subscribe. It really helps!'],
    ['calm', 'Once upon a time, in a quiet little village by the sea, there lived an old fisherman.'],
    ['calm', 'Take a slow, deep breath, and let your shoulders relax.'],
    ['calm', 'The rain kept falling softly through the night, and the whole city went quiet.'],
  ],
  ml: [
    ['normal', 'ഹായ് ഫ്രണ്ട്സ്! എല്ലാവർക്കും സുഖമല്ലേ? ഇന്ന് ഞാൻ നിങ്ങളോട് ഒരു കാര്യം പറയാൻ പോവാണ്.'],
    ['normal', 'സത്യം പറഞ്ഞാൽ, ഇത് ഞാൻ ആദ്യം വിശ്വസിച്ചില്ല. പക്ഷേ നോക്കിയപ്പോ ശരിക്കും കറക്റ്റ് ആയിരുന്നു.'],
    ['normal', 'അപ്പൊ നമുക്ക് നേരെ കാര്യത്തിലേക്ക് കടക്കാം, എന്താ? ഓരോന്നായി നോക്കാം.'],
    ['normal', 'നിങ്ങൾ എപ്പോഴെങ്കിലും ഇതിനെ കുറിച്ച് ആലോചിച്ചിട്ടുണ്ടോ? ഉത്തരം കേട്ടാൽ ഞെട്ടും.'],
    ['excited', 'വൗ! ഇത് കിടിലൻ ആണ് കേട്ടോ! നിങ്ങൾ ഇത് ഒന്ന് കണ്ട് നോക്ക്!'],
    ['excited', 'അയ്യോ, ഇത് ഞാൻ ഒട്ടും പ്രതീക്ഷിച്ചില്ല! സൂപ്പർ ആയിട്ടുണ്ട്!'],
    ['excited', 'ഇന്നത്തെ വീഡിയോ മിസ്സ് ആക്കല്ലേ, ലാസ്റ്റ് വരെ കാണണേ! ചാനൽ സബ്സ്ക്രൈബ് ചെയ്യാൻ മറക്കല്ലേ!'],
    ['calm', 'പണ്ട് പണ്ട്, ഒരു ചെറിയ ഗ്രാമത്തിൽ ഒരു പാവം കർഷകൻ ജീവിച്ചിരുന്നു.'],
    ['calm', 'പതുക്കെ ഒന്ന് ശ്വാസം എടുക്കൂ... എല്ലാം ശരിയാകും.'],
    ['calm', 'രാത്രി ആയപ്പോൾ, ആകാശം നിറയെ നക്ഷത്രങ്ങൾ ആയിരുന്നു. എല്ലാം നിശബ്ദം.'],
  ],
  hi: [
    ['normal', 'हाय दोस्तों! कैसे हो आप सब? आज मैं आपको एक बहुत ही इंटरेस्टिंग चीज़ बताने जा रहा हूँ।'],
    ['normal', 'सच बताऊँ तो, पहले मुझे भी इस पर यकीन नहीं हुआ था।'],
    ['normal', 'तो चलिए, सीधे काम की बात पर आते हैं। एक-एक करके देखते हैं।'],
    ['excited', 'अरे वाह! ये तो कमाल हो गया यार!'],
    ['excited', 'मुझे बिल्कुल उम्मीद नहीं थी कि ये इतना अच्छा निकलेगा!'],
    ['excited', 'वीडियो अच्छा लगा हो तो लाइक और सब्सक्राइब ज़रूर करना!'],
    ['calm', 'बहुत समय पहले, एक छोटे से गाँव में एक बूढ़ा किसान रहता था।'],
    ['calm', 'धीरे से एक गहरी साँस लीजिए, और खुद को आराम दीजिए।'],
    ['calm', 'रात भर हल्की बारिश होती रही, और पूरा शहर शांत हो गया।'],
  ],
};
const MOOD_LABEL = { normal: '🙂 Normal', excited: '🤩 Excited', calm: '😌 Calm' };
let pro = null; let proRows = []; let proRec = null;

async function proLoadList(selectId) {
  const list = await api('/api/pro/list');
  $('#proPick').innerHTML = '<option value="">＋ New voice</option>' + list.map((p) => `<option value="${p.id}">${esc(p.name)} · ${p.takes} takes${p.built ? ' · built' : ''}</option>`).join('');
  $('#proPick').value = selectId ?? (pro?.id || '');
  await proOpen($('#proPick').value);
}
async function proOpen(id) {
  pro = id ? await api('/api/pro?id=' + id) : null;
  $('#proNew').classList.toggle('hidden', !!pro);
  ['#proMic', '#proTakes', '#proBuild'].forEach((x) => $(x).classList.toggle('hidden', !pro));
  $('#proDel').classList.toggle('hidden', !pro);
  if (!pro) return proSteps();
  const prompts = PRO_PROMPTS[pro.lang] || [];
  proRows = prompts.map(([mood, text], i) => ({ prompt: i, mood, text, take: pro.takes.find((k) => k.prompt === i) || null }));
  for (const k of pro.takes.filter((k) => k.prompt == null || k.prompt >= prompts.length)) proRows.push({ prompt: null, mood: k.mood, text: k.text, take: k });
  if (!prompts.length && !proRows.length) for (const m of ['normal', 'normal', 'normal', 'excited', 'excited', 'calm', 'calm']) proRows.push({ prompt: null, mood: m, text: '', take: null });
  drawTakes(); proSteps();
  $('#proResult').innerHTML = pro.build ? proResultHtml(pro.build) : '';
}
function proSteps() {
  const good = pro ? pro.takes.filter((k) => k.score >= 55).length : 0;
  const st = !pro ? 1 : pro.build ? 4 : good >= 3 ? 4 : pro.takes.length ? 3 : 2;
  $$('.pro-steps .ps').forEach((e) => { const n = +e.dataset.step; e.classList.toggle('on', n === st); e.classList.toggle('done', n < st); });
}
const scoreCls = (n) => (n >= 80 ? 'hi' : n >= 55 ? 'mid' : 'lo');
function drawTakes() {
  $('#takeList').innerHTML = proRows.map((r, i) => {
    const k = r.take;
    return `<div class="take ${k ? (k.score >= 55 ? 'good' : 'bad') : ''}">
      <span class="mood">${MOOD_LABEL[r.mood] || r.mood}</span>
      <textarea data-ttext="${i}" rows="2" placeholder="Type a sentence, then record yourself saying it">${esc(k?.text || r.text)}</textarea>
      <div class="tacts">
        <div class="row-inline"><button class="btn small" data-trec="${i}">${k ? '↻ Redo' : '⏺ Record'}</button>
          <label class="btn small" title="Upload a recording instead">⬆<input type="file" accept="audio/*,video/*" data-tup="${i}" hidden /></label>
          ${k ? `<span class="score ${scoreCls(k.score)}">${k.score}</span><button class="x" data-tdel="${i}" title="Delete take">✕</button>` : ''}</div>
        ${k ? `<audio controls preload="none" src="/profiles/${pro.id}/takes/${k.id}.wav?v=${encodeURIComponent(k.createdAt)}"></audio>
          <span class="muted tiny" style="margin:0">clarity ${k.analysis.raw_snr_db == null ? '?' : k.analysis.raw_snr_db > 60 ? '60+' : k.analysis.raw_snr_db} dB${k.consistency ? ` · match to others ${Math.round(k.consistency * 100)}%` : ''}</span>
          ${k.issues?.length ? `<span class="issues">⚠ ${esc(k.issues.join(' · '))}</span>` : '<span class="qa-note">✓ Good take</span>'}` : ''}
      </div></div>`;
  }).join('');
  const good = pro.takes.filter((k) => k.score >= 55).length; const secs = pro.takes.filter((k) => k.score >= 55).reduce((a, k) => a + (k.analysis?.duration || 0), 0);
  $('#proProgress').textContent = `${good} good take${good === 1 ? '' : 's'} · ${Math.round(secs)} s of clean speech · need 3+ to build, 9+ (and 30 s+) recommended`;
  $('#proBuildBtn').disabled = good < 3;
}
$('#takeList').addEventListener('input', (e) => { const i = e.target.dataset.ttext; if (i !== undefined) proRows[i].text = e.target.value; });
$('#takeAdd').addEventListener('click', () => { proRows.push({ prompt: null, mood: 'normal', text: '', take: null }); drawTakes(); $$('#takeList textarea').at(-1).focus(); });
async function sendTake(i, blob) {
  const r = proRows[i]; const text = (r.text || '').trim();
  if (!text) { toast('Type the sentence you said first.', true); return; }
  toast('Analysing take…');
  try {
    const k = await api('/api/pro/take', { method: 'POST', body: { id: pro.id, takeId: r.take?.id, mood: r.mood, text, prompt: r.prompt, data: await toB64(blob) } });
    r.take = k; pro.takes = pro.takes.filter((x) => x.id !== k.id).concat(k); pro.build = null; $('#proResult').innerHTML = '';
    drawTakes(); proSteps();
    toast(k.score >= 80 ? `Great take (${k.score}/100)` : k.score >= 55 ? `Usable take (${k.score}/100): ${k.issues[0] || ''}` : `Take not usable (${k.score}/100): ${k.issues[0] || 'please redo'}`, k.score < 55);
  } catch (err) { toast(err.message, true); }
}
$('#takeList').addEventListener('change', async (e) => {
  const i = e.target.dataset.tup; if (i === undefined) return; const f = e.target.files[0]; e.target.value = ''; if (f) await sendTake(+i, f);
});
// ---- recording with a live level meter
async function startMeterRec(onStop, maxMs) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  const ctx = new AudioContext(); const an = ctx.createAnalyser(); an.fftSize = 2048; ctx.createMediaStreamSource(stream).connect(an);
  const buf = new Float32Array(an.fftSize); let raf;
  const tick = () => { an.getFloatTimeDomainData(buf); let pk = 0; for (const v of buf) pk = Math.max(pk, Math.abs(v)); const db = 20 * Math.log10(pk + 1e-9);
    $('#meterBar').style.width = `${Math.max(0, Math.min(100, (db + 60) / 60 * 100))}%`; $('#meterDb').textContent = `${db.toFixed(0)} dB`; raf = requestAnimationFrame(tick); };
  tick();
  const chunks = []; const rec = new MediaRecorder(stream);
  rec.ondataavailable = (e) => chunks.push(e.data);
  rec.onstop = () => { cancelAnimationFrame(raf); stream.getTracks().forEach((t) => t.stop()); ctx.close(); $('#meterBar').style.width = '0'; onStop(new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' })); };
  rec.start(); if (maxMs) setTimeout(() => rec.state === 'recording' && rec.stop(), maxMs);
  return rec;
}
$('#takeList').addEventListener('click', async (e) => {
  const del = e.target.closest('[data-tdel]');
  if (del) { const r = proRows[del.dataset.tdel]; await api(`/api/pro/take?id=${pro.id}&take=${r.take.id}`, { method: 'DELETE' }); pro.takes = pro.takes.filter((k) => k.id !== r.take.id); r.take = null; pro.build = null; drawTakes(); proSteps(); return; }
  const b = e.target.closest('[data-trec]'); if (!b) return;
  const i = +b.dataset.trec;
  if (proRec) { const same = proRec.i === i; proRec.rec.stop(); proRec = null; if (same) return; }
  if (!(proRows[i].text || '').trim()) return toast('Type the sentence first, then record it.', true);
  try {
    b.textContent = '⏹ Stop'; b.classList.add('recording');
    proRec = { i, rec: await startMeterRec((blob) => { b.classList.remove('recording'); sendTake(i, blob); }, 30000) };
  } catch (err) { b.textContent = '⏺ Record'; b.classList.remove('recording'); toast('Microphone not available: ' + err.message, true); }
});
$('#micTest').addEventListener('click', async (e) => {
  const btn = e.currentTarget; btn.disabled = true; $('#micResult').textContent = 'Recording… stay silent 2 s, then speak';
  try {
    await startMeterRec(async (blob) => {
      $('#micResult').textContent = 'Analysing…';
      try {
        const a = await api('/api/pro/analyze', { method: 'POST', body: { data: await toB64(blob) } });
        const tips = [];
        if (a.snr_db < 15) tips.push('❌ Room is too noisy for a good clone: try a quieter room, turn off fans/AC');
        else if (a.snr_db < 22) tips.push('⚠ Some background noise: a quieter spot would help');
        else tips.push('✓ Quiet room');
        if (a.clip_pct > 0.05 || a.peak_db > -0.3) tips.push('❌ Too loud (distorting): move back a little');
        else if (a.speech_db < -38) tips.push('⚠ Quiet: move closer to the mic');
        else tips.push('✓ Good level');
        $('#micResult').innerHTML = `Noise floor ${a.noise_db} dB · voice ${a.speech_db} dB · <b>${a.snr_db > 60 ? '60+' : a.snr_db} dB clarity</b><br>${tips.join(' · ')}`;
      } catch (err) { $('#micResult').textContent = err.message; }
      btn.disabled = false;
    }, 6000);
  } catch (err) { btn.disabled = false; $('#micResult').textContent = 'Microphone not available: ' + err.message; }
});
$('#proPick').addEventListener('change', (e) => proOpen(e.target.value));
$('#proCreate').addEventListener('click', (e) => busy(e.currentTarget, 'Creating…', async () => {
  const p = await api('/api/pro/new', { method: 'POST', body: { name: $('#proName').value, lang: $('#proLang').value, consent: $('#proConsent').checked } });
  await proLoadList(p.id);
  if (!PRO_PROMPTS[p.lang]) toast('No ready-made sentences for this language yet: type your own in each row, then record.');
}));
$('#proDel').addEventListener('click', async () => {
  if (!pro || !confirm(`Delete “${pro.name}”, all its recordings and the voices built from it? This can't be undone.`)) return;
  await api('/api/pro?id=' + pro.id, { method: 'DELETE' }); pro = null; await loadVoices(); proLoadList('');
});
function matchLabel(m) { return m >= 0.9 ? ['Excellent', 'hi'] : m >= 0.85 ? ['Very good', 'hi'] : m >= 0.78 ? ['Good', 'mid'] : ['Low: record more / cleaner takes', 'lo']; }
function proResultHtml(build) {
  return Object.entries(build).map(([engine, b]) => {
    const [lbl, cls] = matchLabel(b.match);
    return `<div class="match-card"><div class="out-head"><div><b>${engine === 'indicf5' ? '🇮🇳 Malayalam & Indian languages' : '🌍 English + 22 languages'}</b>
      <div class="muted small">Tested ${b.candidates.length} versions: ${b.candidates.map((c) => Math.round(c * 100) + '%').join(' / ')} → kept the best · moods: ${Object.keys(b.refs).map((m) => MOOD_LABEL[m] || m).join(', ')}</div></div>
      <div style="text-align:right"><div class="match-big">${Math.round(b.match * 100)}%</div><span class="score ${cls}">${lbl}</span></div></div>
      <audio controls src="/profiles/${pro.id}/${b.sample}?v=${Date.now()}" style="width:100%;margin-top:8px"></audio>
      <div class="res-actions" style="margin-top:8px"><button class="btn primary small" data-usepro="${engine}">Use this voice</button></div></div>`;
  }).join('') + '<p class="muted tiny">Voice match = how close the generated test sentence\'s voiceprint is to your recordings (same person usually 90%+).</p>';
}
$('#proBuildBtn').addEventListener('click', (e) => busy(e.currentTarget, 'Building & testing your voice (1–5 min)…', async () => {
  const r = await api('/api/pro/build', { method: 'POST', body: { id: pro.id } });
  pro.build = r.build; pro.builtAt = new Date().toISOString();
  $('#proResult').innerHTML = proResultHtml(r.build); await loadVoices(); proSteps();
  toast('Your voice is ready. It appears under My voices.');
}));
$('#proResult').addEventListener('click', (e) => {
  const b = e.target.closest('[data-usepro]'); if (!b) return;
  const v = voices.find((x) => x.pro === pro.id && x.base?.provider === b.dataset.usepro); if (v) { setVoice(v); go('tts'); toast(`Using “${v.label}”. Pick a mood in the voice settings.`); }
});

// ------------------------------------------------------------------ boot
(async function boot() {
  const saved = store.get('text', null); if (saved) $('#ttsText').value = saved;
  updateCount();
  try {
    effects = await api('/api/effects');
    cbLangs = await api('/api/languages');
    $('#effect').innerHTML = effects.map((f) => `<option value="${f.id}">${esc(f.label)}</option>`).join('');
    await Promise.all([loadVoices(), loadStatus(), loadAiProviders(), renderRecent()]);
    renderStudio();
  } catch (e) { toast('Could not reach the local server: ' + e.message, true); }
  const page = location.hash.slice(1); if (page && $('#page-' + page)) go(page);
})();
