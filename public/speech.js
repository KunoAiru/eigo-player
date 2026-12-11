// Free speech features built into the browser: text-to-speech (Web Speech API),
// speech recognition (where supported) and microphone recording (MediaRecorder).
import { store } from './util.js';

/* ---------------- text-to-speech ---------------- */

export const ttsSupported = 'speechSynthesis' in window;
let voices = [];
let voiceURI = store.get('ttsVoice', '');
// Fish Audio voices were removed: forget a saved one, its API key and the speech cached for it.
if (String(voiceURI).startsWith('fish:')) { voiceURI = ''; store.set('ttsVoice', ''); }
try { localStorage.removeItem('fishKey'); } catch { /* storage unavailable */ }
globalThis.caches?.delete('fish-tts-v1').catch(() => {});
const voiceListeners = new Set();

function loadVoices() {
  voices = speechSynthesis.getVoices().filter((v) => /^en([-_]|$)/i.test(v.lang));
  voiceListeners.forEach((fn) => fn());
}
if (ttsSupported) {
  loadVoices();
  speechSynthesis.addEventListener?.('voiceschanged', loadVoices);
}

export const englishVoices = () => voices;
export const onVoicesChanged = (fn) => voiceListeners.add(fn);

// Natural / neural voices (Edge "Online (Natural)", Chrome "Google", iOS "Enhanced") sound far better.
function voiceScore(v) {
  let s = 0;
  if (/natural|neural|online|enhanced|premium/i.test(v.name)) s += 4;
  if (/google/i.test(v.name)) s += 3;
  if (/en[-_]US/i.test(v.lang)) s += 2;
  else if (/en[-_]GB/i.test(v.lang)) s += 1;
  return s;
}

// Browsers don't say whether a voice is male or female, so it is guessed from the voice's name
// (Edge / Windows, Chrome "Google UK English Male", macOS / iOS, Android's en-us-x-… voices).
const FEMALE = /\b(female|woman|aria|jenny|michelle|ana|emma|ava|sonia|libby|natasha|clara|jane|nancy|sara|amber|ashley|cora|elizabeth|monica|zira|hazel|susan|heera|catherine|linda|samantha|karen|moira|tessa|victoria|allison|serena|fiona|kate|nicky|zoe|veena|martha|shelley|sandy|flo|kathy|isha|aurora|neerja|molly|maisie|hollie|abbi|bella|olivia|kimberly|joanna|salli|ivy|kendra|amy|emily|aditi|raveena|nora|ellie|kylie|natalie|freya|ruth|leah|luna|yan|rosa|jessa|ada|evelyn|iob|iog|tpc|tpf|sfg)\b/i;
const MALE = /\b(male|man|guy|andrew|brian|christopher|eric|davis|roger|steffan|ryan|thomas|william|liam|connor|mitchell|prabhat|james|daniel|alex|fred|aaron|arthur|tom|rishi|oliver|gordon|lee|reed|rocko|ralph|junior|albert|bruce|david|mark|george|richard|sean|ravi|tony|evan|nathan|noah|jacob|kenny|joey|justin|matthew|russell|geraint|brandon|steve|jason|ken|elliot|wayne|duncan|neil|ethan|iol|iom|tpd)\b/i;
export function genderOf(v) {
  const name = `${v.name} ${v.voiceURI}`.replace(/[-_]/g, ' ');
  if (FEMALE.test(name)) return 'female';
  if (MALE.test(name)) return 'male';
  if (/^Google US English$/i.test(v.name)) return 'female';
  return null;
}

const best = (list) => [...list].sort((a, b) => voiceScore(b) - voiceScore(a))[0] || null;
const freeGender = () => (voiceURI === 'free:male' ? 'male' : voiceURI === 'free:female' ? 'female' : null);

/** The best free (browser) voice of a gender; null when this device has none. */
export const freeVoice = (gender) => best(voices.filter((v) => genderOf(v) === gender));

export function currentVoice() {
  const g = freeGender();
  if (g) return freeVoice(g) || best(voices);
  return voices.find((v) => v.voiceURI === voiceURI) || best(voices);
}

/** The voice picked in the menu: "free:male" / "free:female", "pc:<id>" or a browser voice's URI. */
export const selectedVoice = () => (pcVoiceId() || freeGender() ? voiceURI : currentVoice()?.voiceURI || '');

export function setVoice(uri) {
  voiceURI = uri;
  store.set('ttsVoice', uri);
}

/* ---------------- PC voices (GPT-SoVITS on the PC server) ---------------- */

// Voices trained on the PC (server.mjs /api/voices). Their speech is kept on this device, so a word
// heard once also plays away from the PC; anything new there falls back to a browser voice.
let pcList = store.get('pcVoices', []);
const pcVoiceId = () => (voiceURI.startsWith('pc:') ? voiceURI.slice(3) : null);
export const pcVoices = () => pcList;

export async function loadPcVoices() {
  try {
    const res = await fetch('api/voices', { cache: 'no-store' });
    if (!res.ok) return;
    const server = (await res.json()).voices || [];
    pcList = [...server, ...pcList.filter((x) => !server.some((s) => s.id === x.id))];
    store.set('pcVoices', pcList);
    voiceListeners.forEach((fn) => fn());
  } catch { /* not on the PC server (GitHub Pages, offline) */ }
}
loadPcVoices();

const PC_CACHE = 'pc-tts-v1';
const pcMemo = new Map();  // `${voice}|${rev}|${text}` -> Promise<Blob>
const pcKey = (v, text) => `${location.origin}/__pctts/${v.id}/${v.rev}/${encodeURIComponent(text)}`;

/**
 * Stores a speech pack made on the PC (tools/build_speech_pack.mjs): speech-pack.json plus one mp3 per
 * text. Afterwards the voice is in the menu and its texts play without the PC.
 */
export async function importSpeechPack(manifestFile, files, onProgress) {
  const m = JSON.parse(await manifestFile.text());
  const v = m.voice;
  if (m.type !== 'speech-pack' || !v?.id || !v.rev) throw new Error('音声パックではありません');
  const cache = await caches.open(PC_CACHE);
  // Speech from an older training of the same voice is no longer used.
  for (const req of await cache.keys()) {
    const [, id, rev] = new URL(req.url).pathname.match(/^\/__pctts\/([^/]+)\/([^/]+)\//) || [];
    if (id === v.id && rev !== v.rev) await cache.delete(req);
  }
  const byName = new Map(files.map((f) => [f.name, f]));
  const names = Object.keys(m.files);
  let done = 0;
  for (let i = 0; i < names.length; i += 50) {
    await Promise.all(names.slice(i, i + 50).map(async (name) => {
      const f = byName.get(name);
      if (!f) return;
      await cache.put(pcKey(v, m.files[name]), new Response(f, { headers: { 'Content-Type': 'audio/mpeg' } }));
      done++;
    }));
    onProgress?.(Math.min(i + 50, names.length), names.length);
  }
  pcList = [...pcList.filter((x) => x.id !== v.id), { id: v.id, name: v.name, rev: v.rev }];
  store.set('pcVoices', pcList);
  voiceListeners.forEach((fn) => fn());
  return { voice: v, count: done };
}

function pcAudio(text, v) {
  const k = `${v.id}|${v.rev}|${text}`;
  if (!pcMemo.has(k)) {
    const key = pcKey(v, text);
    const p = (async () => {
      const cache = await globalThis.caches?.open(PC_CACHE).catch(() => null);
      const hit = await cache?.match(key);
      if (hit) return hit.blob();
      const res = await fetch(`api/tts?voice=${encodeURIComponent(v.id)}&text=${encodeURIComponent(text)}`);
      if (!res.ok) throw new Error(res.status === 404 ? 'PC のサーバーにつながっていません' : (await res.text().catch(() => '')) || `エラー ${res.status}`);
      const blob = await res.blob();
      cache?.put(key, new Response(blob, { headers: { 'Content-Type': blob.type || 'audio/wav' } })).catch(() => {});
      return blob;
    })();
    p.catch(() => pcMemo.delete(k));
    pcMemo.set(k, p);
  }
  return pcMemo.get(k);
}

let player = null;  // <audio> playing PC speech
let onPcError = null;
/** fn(message) is told when PC speech fails (a browser voice is used instead). */
export const onSpeechError = (fn) => { onPcError = fn; };

function playBlob(id, blob, { rate = 1, onStart, onEnd }) {
  const a = new Audio(URL.createObjectURL(blob));
  player = a;
  a.preservesPitch = true;
  a.playbackRate = rate;
  let started = 0;
  const done = (ok) => {
    if (player === a) player = null;
    URL.revokeObjectURL(a.src);
    if (id !== session) return;
    session++;
    onEnd?.(ok, started ? performance.now() - started : 0);
  };
  a.onplaying = () => { if (!started) { started = performance.now(); if (id === session) onStart?.(); } };
  a.onended = () => done(true);
  a.onerror = () => done(false);
  a.play().catch(() => done(false));
}

function stopPlayer() {
  if (!player) return;
  const a = player;
  player = null;
  a.onended = a.onerror = null;
  a.pause();
  URL.revokeObjectURL(a.src);
}

let session = 0;

/**
 * Speaks English text. onBoundary(charIndex) fires per word where the voice supports it.
 * onEnd(ok, ms) gets how long the speech took (used to size the pause for repeating).
 * A newer speak() or stopSpeaking() silences the callbacks of the older one.
 */
export function speak(text, opts = {}) {
  const id = ++session;
  stopPlayer();
  const v = pcList.find((x) => x.id === pcVoiceId());
  if (v && text) {
    if (ttsSupported) speechSynthesis.cancel();
    pcAudio(text, v).then((blob) => {
      if (id === session) playBlob(id, blob, opts);
    }).catch((err) => {
      if (id !== session) return;
      onPcError?.(err?.message || String(err));
      speakBrowser(id, text, opts);
    });
    return id;
  }
  speakBrowser(id, text, opts);
  return id;
}

function speakBrowser(id, text, { rate = 1, onStart, onBoundary, onEnd } = {}) {
  if (!ttsSupported || !text) { setTimeout(() => onEnd?.(false, 0)); return; }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const v = currentVoice();
  if (v) u.voice = v;
  u.lang = v?.lang || 'en-US';
  u.rate = rate;
  // No male (or female) voice on this device (some Android phones): change the pitch of the voice there is.
  const g = freeGender();
  if (g && !freeVoice(g)) u.pitch = g === 'male' ? 0.6 : 1.3;
  let started = 0;
  u.onstart = () => { started = performance.now(); if (id === session) onStart?.(); };
  u.onboundary = (e) => {
    if (id === session && (!e.name || e.name === 'word')) onBoundary?.(e.charIndex, e.charLength);
  };
  const done = (ok) => {
    if (id !== session) return;
    session++;
    onEnd?.(ok, started ? performance.now() - started : 0);
  };
  u.onend = () => done(true);
  u.onerror = () => done(false);
  // Chrome can drop an utterance queued in the same tick as cancel().
  setTimeout(() => { if (id === session) speechSynthesis.speak(u); }, 60);
}

export function stopSpeaking() {
  session++;
  stopPlayer();
  if (ttsSupported) speechSynthesis.cancel();
}

/* ---------------- speech recognition ---------------- */

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const recognitionSupported = !!SR;

/** Listens for English speech. Returns {stop()}; onDone(text) fires once at the end. */
export function recognize({ onText, onDone, onError, continuous = false } = {}) {
  const r = new SR();
  r.lang = 'en-US';
  r.interimResults = true;
  r.continuous = continuous;  // false: stops by itself when you pause
  r.maxAlternatives = 1;
  let text = '';
  let finished = false;
  r.onresult = (e) => {
    text = [...e.results].map((res) => res[0].transcript).join(' ').replace(/\s+/g, ' ').trim();
    onText?.(text);
  };
  r.onerror = (e) => { if (e.error !== 'no-speech' && e.error !== 'aborted') onError?.(e.error); };
  r.onend = () => { if (!finished) { finished = true; onDone?.(text); } };
  try {
    r.start();
  } catch (err) {
    finished = true;
    setTimeout(() => { onError?.(err.message); onDone?.(''); });
  }
  return { stop: () => { try { r.stop(); } catch { /* already stopped */ } } };
}

/* ---------------- recording ---------------- */

export const recordingSupported = !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

/** Starts recording the microphone. Resolves to {stop(): Promise<Blob>}. */
export async function startRecording() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const rec = new MediaRecorder(stream);
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  rec.start();
  return {
    stop: () => new Promise((resolve) => {
      rec.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        resolve(new Blob(chunks, { type: rec.mimeType || 'audio/webm' }));
      };
      if (rec.state !== 'inactive') rec.stop(); else rec.onstop();
    }),
  };
}

/* ---------------- comparing what was said ---------------- */

const NUMS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
function numberWords(n) {
  if (n < 20) return NUMS[n];
  if (n < 100) return `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${NUMS[n % 10]}` : ''}`;
  return String(n);
}

/** Lower-cases and splits into comparable words: contractions expanded, small numbers spelled out. */
export function compareWords(text) {
  return (text || '').toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\b(\d{1,2})\b/g, (_, d) => numberWords(Number(d)))
    .replace(/\bcan't\b|\bcannot\b/g, 'can not')
    .replace(/\bwon't\b/g, 'will not')
    .replace(/n't\b/g, ' not')
    .replace(/'re\b/g, ' are').replace(/'m\b/g, ' am').replace(/'ll\b/g, ' will')
    .replace(/'ve\b/g, ' have').replace(/'d\b/g, ' would')
    .replace(/\b(it|he|she|that|what|there|here|who|where|how)'s\b/g, '$1 is')
    .replace(/[^a-z0-9' ]+/g, ' ')
    .split(/\s+/).filter(Boolean);
}

/**
 * Matches the spoken words against the target words (longest common subsequence).
 * Returns a boolean per target word.
 */
export function matchWords(target, spoken) {
  const n = target.length;
  const m = spoken.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = target[i] === spoken[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const hit = new Array(n).fill(false);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (target[i] === spoken[j]) { hit[i] = true; i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return hit;
}
