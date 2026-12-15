// Turns written text into what a person would actually say:
// "₹1,50,000" → "one lakh fifty thousand rupees", "2026" → "twenty twenty-six", "Dr." → "Doctor".
// Full English rules run only for local English voices; cloud voices (OpenAI, ElevenLabs, Gemini) read numbers
// well on their own, and wrong-language number words would be worse than digits.

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function below1000(n) {
  const out = [];
  if (n >= 100) { out.push(ONES[Math.floor(n / 100)], 'hundred'); n %= 100; }
  if (n >= 20) out.push(TENS[Math.floor(n / 10)] + (n % 10 ? '-' + ONES[n % 10] : ''));
  else if (n > 0 || !out.length) out.push(ONES[n]);
  return out.join(' ');
}
export function intWords(n, indian = false) {
  n = Math.floor(Math.abs(n));
  if (n === 0) return 'zero';
  const scales = indian
    ? [[1e7, 'crore'], [1e5, 'lakh'], [1e3, 'thousand']]
    : [[1e12, 'trillion'], [1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']];
  const out = [];
  for (const [v, w] of scales) {
    if (n >= v) {
      const q = Math.floor(n / v);
      out.push((indian && v === 1e7 && q >= 100 ? intWords(q, true) : q >= 1000 ? intWords(q, indian) : below1000(q)) + ' ' + w);
      n %= v;
    }
  }
  if (n) out.push(below1000(n));
  return out.join(' ');
}
function numWords(str, indian) {
  const clean = str.replace(/,/g, '');
  const [i, d] = clean.split('.');
  let w = intWords(Number(i || 0), indian);
  if (d) w += ' point ' + d.split('').map((c) => ONES[+c]).join(' ');
  return w;
}
export function yearWords(y) {
  if (y === 2000) return 'two thousand';
  if (y > 2000 && y < 2010) return 'two thousand ' + ONES[y - 2000];
  const hi = Math.floor(y / 100); const lo = y % 100;
  if (lo === 0) return below1000(hi) + ' hundred';
  return below1000(hi) + ' ' + (lo < 10 ? 'oh ' + ONES[lo] : below1000(lo));
}
function ordinalWords(n) {
  const w = intWords(n);
  const map = { one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth' };
  return w.replace(/(\w+)$/, (last) => map[last] || (last.endsWith('y') ? last.slice(0, -1) + 'ieth' : last + 'th'));
}
const plural = (word, amountStr) => (Number(String(amountStr).replace(/,/g, '')) === 1 ? word : word + 's');
const isIndianGrouping = (s) => /^\d{1,2}(,\d{2})+,\d{3}$/.test(s);

const CURRENCY = { '₹': ['rupee', 'paisa'], $: ['dollar', 'cent'], '€': ['euro', 'cent'], '£': ['pound', 'penny'] };
const SCALE = { k: 'thousand', thousand: 'thousand', lakh: 'lakh', lakhs: 'lakh', l: 'lakh', crore: 'crore', crores: 'crore', cr: 'crore',
  m: 'million', mn: 'million', million: 'million', b: 'billion', bn: 'billion', billion: 'billion' };
const UNITS = { km: 'kilometer', kg: 'kilogram', cm: 'centimeter', mm: 'millimeter', g: 'gram', mg: 'milligram', ml: 'milliliter',
  ft: 'foot', lbs: 'pound', lb: 'pound', mph: 'miles per hour', 'km/h': 'kilometers per hour', kmph: 'kilometers per hour',
  hrs: 'hour', hr: 'hour', mins: 'minute', min: 'minute', secs: 'second', sec: 'second', gb: 'gigabyte', mb: 'megabyte',
  tb: 'terabyte', ghz: 'gigahertz', mhz: 'megahertz', kw: 'kilowatt', w: 'watt' };
const ABBR = [[/\bDr\.(?=\s+[A-Z])/g, 'Doctor'], [/\bMr\./g, 'Mister'], [/\bMrs\./g, 'Missus'], [/\bMs\./g, 'Miz'],
  [/\bProf\.(?=\s+[A-Z])/g, 'Professor'], [/\bvs\.?(?=\s)/gi, 'versus'], [/\betc\./gi, 'et cetera'], [/\be\.g\./gi, 'for example'],
  [/\bi\.e\./gi, 'that is'], [/\bapprox\./gi, 'approximately'], [/\bNo\.(?=\s*\d)/g, 'number'], [/\bSt\.(?=\s+[A-Z])/g, 'Saint'],
  [/\bJan\./g, 'January'], [/\bFeb\./g, 'February'], [/\bAug\./g, 'August'], [/\bSept?\./g, 'September'], [/\bOct\./g, 'October'],
  [/\bNov\./g, 'November'], [/\bDec\./g, 'December']];

// Markdown, emoji and URLs are never meant to be read aloud.
export function cleanup(text) {
  return text
    .replace(/https?:\/\/(?:www\.)?([^\s/]+)\S*/gi, (_, host) => host.replace(/\./g, ' dot '))
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, '$1$2')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/`/g, '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function englishSpeech(text) {
  let t = cleanup(text);
  for (const [re, w] of ABBR) t = t.replace(re, w);
  // Currency: ₹1,50,000 · $2.5M · £3.99 · Rs. 500 · INR 2 lakh
  t = t.replace(/(?:([₹$€£])|\b(?:Rs\.?|INR)\s?)\s?(\d[\d,]*(?:\.\d+)?)(?:\s?(k|thousand|lakhs?|l|crores?|cr|mn|m|million|bn|b|billion)\b)?/gi,
    (m, sym, amt, scale) => {
      const [unit, sub] = CURRENCY[sym || '₹'];
      const indian = (sym || '₹') === '₹' || isIndianGrouping(amt);
      if (scale) return `${numWords(amt, indian)} ${SCALE[scale.toLowerCase()]} ${unit}s`;
      const [whole, frac] = amt.replace(/,/g, '').split('.');
      let s = `${intWords(+whole, indian)} ${plural(unit, whole)}`;
      if (frac && frac.length === 2 && +frac > 0) s += ` and ${intWords(+frac)} ${+frac === 1 ? sub : sub === 'penny' ? 'pence' : sub === 'paisa' ? 'paise' : sub + 's'}`;
      return s;
    });
  t = t.replace(/(\d[\d,]*(?:\.\d+)?)\s?%/g, (m, n) => `${numWords(n, isIndianGrouping(n))} percent`);
  t = t.replace(/\b(\d{1,2}):(\d{2})\s?(a\.?m\.?|p\.?m\.?)?(?=\W|$)/gi, (m, h, mi, ap) => {
    const hw = intWords(+h); const mm = +mi;
    const mw = mm === 0 ? (ap ? '' : " o'clock") : mm < 10 ? ` oh ${ONES[mm]}` : ' ' + below1000(mm);
    return hw + mw + (ap ? (/^a/i.test(ap) ? ' A M' : ' P M') : '');
  });
  t = t.replace(/\b(\d+)(st|nd|rd|th)\b/gi, (m, n) => ordinalWords(+n));
  const pluralize = (w) => (w.endsWith('y') ? w.slice(0, -1) + 'ies' : w + 's');
  t = t.replace(/\b(1[1-9]\d0|20\d0)s\b/g, (m, y) => pluralize(yearWords(+y)));
  t = t.replace(/\b'?([2-9]0)s\b/g, (m, d) => TENS[+d / 10].replace(/y$/, 'ies'));
  t = t.replace(/\b(\d{1,4})\s?[-–]\s?(\d{1,4})\b(?!\s?[-–]\d)/g, (m, a, b) => `${a} to ${b}`);
  t = t.replace(/(?<![\d,.])\b(1[1-9]\d\d|20\d\d)\b(?![\d,.]\d|\s?%)/g, (m, y) => yearWords(+y));
  t = t.replace(/(\d+(?:\.\d+)?)\s?(km\/h|kmph|km|kg|cm|mm|mg|ml|ft|lbs?|mph|hrs?|mins?|secs?|gb|mb|tb|ghz|mhz|kw)\b/gi,
    (m, n, u) => { const w = UNITS[u.toLowerCase()]; return `${numWords(n)} ${/per hour/.test(w) ? w : plural(w, n)}`; });
  t = t.replace(/\d[\d,]*(?:\.\d+)?/g, (n) => (/^\d{1,3}(,\d{3})+$|^\d+$|^\d+\.\d+$/.test(n) || isIndianGrouping(n) ? numWords(n, isIndianGrouping(n)) : n));
  t = t.replace(/\s&\s/g, ' and ').replace(/(\w)\s?\+\s?(\w)/g, '$1 plus $2').replace(/\s@\s/g, ' at ').replace(/#(?=\s?\w)/g, 'number ');
  return t.replace(/\s{2,}/g, ' ').trim();
}

// Indian scripts: keep the model's own number reading, but say symbols in the right language.
const INDIC_WORDS = { ml: { rupee: 'രൂപ', percent: 'ശതമാനം' }, hi: { rupee: 'रुपये', percent: 'प्रतिशत' } };
export function indicSpeech(text, lang) {
  let t = cleanup(text);
  const w = INDIC_WORDS[lang];
  if (w) {
    t = t.replace(/(?:₹|\bRs\.?\s?)\s?(\d[\d,]*(?:\.\d+)?)/g, (m, n) => `${n.replace(/,/g, '')} ${w.rupee}`);
    t = t.replace(/(\d[\d,]*(?:\.\d+)?)\s?%/g, (m, n) => `${n.replace(/,/g, '')} ${w.percent}`);
  }
  return t;
}

export function scriptLang(text) {
  const letters = text.match(/\p{L}/gu) || [];
  if (!letters.length) return 'en';
  const count = (re) => (text.match(re) || []).length / letters.length;
  if (count(/[ഀ-ൿ]/g) > 0.3) return 'ml';
  if (count(/[ऀ-ॿ]/g) > 0.3) return 'hi';
  if (count(/[ঀ-෿]/g) > 0.3) return 'indic';
  if (count(/[A-Za-z]/g) > 0.6) return 'en';
  return 'other';
}

// Pronunciation dictionary: whole-word replacements, case-insensitive, works for any script.
export function applyLexicon(text, entries = []) {
  let t = text;
  for (const e of entries) {
    if (!e.from?.trim() || e.to == null) continue;
    const esc = e.from.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    t = t.replace(new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${esc}(?![\\p{L}\\p{M}\\p{N}])`, e.matchCase ? 'gu' : 'giu'), e.to);
  }
  return t;
}

// Dots that don't end a sentence ("Dr.", "3.5", "e.g.") must not split it; protect them before splitting.
const DOT = '․';
export function protectDots(text) {
  return text
    .replace(/(\d)\.(\d)/g, `$1${DOT}$2`)
    .replace(/\b(Dr|Mr|Mrs|Ms|Prof|St|vs|etc|approx|No|Jan|Feb|Aug|Sept?|Oct|Nov|Dec|Rs)\./g, `$1${DOT}`)
    .replace(/\b([eE])\.([gG])\./g, `$1${DOT}$2${DOT}`).replace(/\b([iI])\.([eE])\./g, `$1${DOT}$2${DOT}`)
    .replace(/\b([ap])\.m\./gi, `$1${DOT}m${DOT}`);
}
export const restoreDots = (t) => t.replaceAll(DOT, '.');
