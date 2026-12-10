// Word book: word lists per audio track, word details and flashcards.
// Word data (vocab.json made by tools/) comes from the PC server or from this device (IndexedDB);
// it is never part of the published app.
import { $, store, norm, escapeHtml } from './util.js';
import * as db from './db.js';
import { speak } from './speech.js';
import { cardSwipe } from './swipe.js';

const vocab = new Map();   // book title -> {words, byNo, byCd, source}
// Built-in idiom deck (public/idioms.json), independent of the selected audio book.
const IDIOMS = 'イディオム';
let idioms = null;
// Words the user adds themselves, kept on this device: {no, word, meaning, exEn, exJa, note, added}.
const MINE = 'マイ単語';
let mineRecs = store.get('myWords', []);
if (!Array.isArray(mineRecs)) mineRecs = [];
mineRecs = mineRecs.filter((r) => r && typeof r.word === 'string' && r.word.trim());
let mine = null;
const VIEWS = ['audio', 'words', 'idioms', 'listen', 'drill', 'shadow'];
let hooks = null;          // {currentBook(), books(), play(book, index)}
const ui = {
  view: store.get('view', 'audio'),
  chip: 'all',             // all | fav | fav:N (favourites of RANK N) | rank:N | group:G | mine
  track: null,             // {bookId, index}: words of one audio track
  query: '',
  dir: store.get('cardDir', 'en'),     // en: English → Japanese, ja: Japanese → English
  shuffle: store.get('cardShuffle', false),
};
const favs = new Set(store.get('favs', []));
const favKey = (title, no) => `${title}#${no}`;
const isFavChip = () => ui.chip === 'fav' || ui.chip.startsWith('fav:');
const ranksOf = (words) => [...new Set(words.map((w) => w.rank).filter(Boolean))].sort((a, b) => a - b);

/* ---------------- data ---------------- */

function prepare(data, source) {
  const words = (data.words || []).filter((w) => w && w.word);
  const byNo = new Map();
  const byCd = new Map();
  for (const w of words) {
    w.senses ||= [];
    for (const k of ['synonyms', 'antonyms', 'related', 'examples']) w[k] ||= [];
    w.search = norm([
      w.word, w.no,
      ...w.senses.flatMap((s) => s.meanings),
      ...w.synonyms.map(refWord), ...w.antonyms.map(refWord),
      ...w.related.map((r) => `${r.word} ${r.meaning || ''}`),
    ].join(' '));
    if (w.no != null) byNo.set(w.no, w);
    if (w.cd) {
      if (!byCd.has(w.cd)) byCd.set(w.cd, []);
      byCd.get(w.cd).push(w);
    }
  }
  return { words, byNo, byCd, source, book: data.book };
}

const refWord = (r) => (typeof r === 'string' ? r : r.word);

/* ---------------- my words (added by the user) ---------------- */

const str = (v) => (v == null ? '' : String(v));
const mineWord = (r) => ({
  no: r.no,
  word: str(r.word),
  senses: r.meaning ? [{ pos: '', meanings: str(r.meaning).split(/\s*[、，,;；]\s*/).filter(Boolean) }] : [],
  examples: r.exEn ? [{ en: str(r.exEn), ja: str(r.exJa) }] : [],
  note: str(r.note),
});

function rebuildMine() {
  mine = prepare({ words: mineRecs.map(mineWord) }, 'mine');
}
rebuildMine();

function saveMine() {
  store.set('myWords', mineRecs);
  rebuildMine();
}

/** Spelling key for duplicates: case, width, curly quotes and trailing punctuation don't count. */
const wordKey = (s) => norm(s).replace(/[’‘]/g, "'").replace(/[\s.!?。、,]+$/, '').replace(/^[\s"'“”]+|[\s"'“”]+$/g, '');

/** Where a word already is: my words first, then each book's word list, then the idioms. */
export function findWord(word, { except } = {}) {
  const k = wordKey(word);
  if (!k) return null;
  const hit = (title, v) => {
    const w = v?.words.find((x) => wordKey(x.word) === k && !(title === MINE && x.no === except));
    return w ? { title, w } : null;
  };
  return hit(MINE, mine) || [...vocab].map(([t, v]) => hit(t, v)).find(Boolean) || hit(IDIOMS, idioms);
}

/** Like findWord, but also tries the base form of an inflected word (studies → study, made → …). */
export function lookupWord(word) {
  const w = wordKey(word);
  const tries = [w, w.replace(/'s$/, ''), w.replace(/ies$/, 'y'), w.replace(/ied$/, 'y'), w.replace(/es$/, ''),
    w.replace(/s$/, ''), w.replace(/ed$/, ''), w.replace(/d$/, ''), w.replace(/ing$/, ''), w.replace(/ing$/, 'e'),
    w.replace(/([a-z])\1(ed|ing)$/, '$1'), w.replace(/er$/, ''), w.replace(/est$/, ''), w.replace(/ly$/, '')];
  for (const t of new Set(tries)) {
    if (t.length < 2) continue;
    const hit = findWord(t);
    if (hit) return hit;
  }
  return null;
}

export const summaryOf = (w) => summary(w);
export const mineCount = () => mineRecs.length;

function addMine(rec) {
  // Numbers are never reused, so a deleted word's ★ doesn't pass to a new one.
  const no = Math.max(store.get('myWordsNext', 1), ...mineRecs.map((r) => (Number(r.no) || 0) + 1));
  store.set('myWordsNext', no + 1);
  mineRecs.unshift({ ...rec, no, added: Date.now() });
  saveMine();
  return no;
}

/** Merges words from a backup file; words already in the word book are skipped. */
export function importMine(list) {
  let added = 0;
  let skipped = 0;
  for (const r of list) {
    const word = str(r?.word).trim();
    if (!word || findWord(word)) { skipped++; continue; }
    addMine({ word, meaning: str(r.meaning).trim(), exEn: str(r.exEn).trim(), exJa: str(r.exJa).trim(), note: str(r.note).trim() });
    added++;
  }
  renderWords();
  return { added, skipped };
}

export const exportMine = () => mineRecs.map(({ word, meaning, exEn, exJa, note, added }) => ({ word, meaning, exEn, exJa, note, added }));

export async function loadVocab(books) {
  vocab.clear();
  idioms ??= await fetch('idioms.json', { cache: 'no-cache' })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => (data ? prepare(data, 'builtin') : null))
    .catch(() => null);
  for (const rec of await db.getAllVocab().catch(() => [])) vocab.set(rec.title, prepare(rec.data, 'local'));
  // A copy saved on the phone wins, like the audio does.
  await Promise.all(books.filter((b) => b.vocabUrl && !vocab.has(b.title)).map(async (b) => {
    try {
      const res = await fetch(b.vocabUrl, { cache: 'no-cache' });
      if (res.ok) vocab.set(b.title, prepare(await res.json(), 'server'));
    } catch { /* PC server gone */ }
  }));
}

export const hasVocab = (book) => !!(book && vocab.get(book.title)?.words.length);

export function wordsForTrack(book, t) {
  const v = book && vocab.get(book.title);
  if (!v || !t) return [];
  // The book prints "CD 1-4" before the words recorded on disc 1, track 4.
  const cd = t.track != null ? `${t.disc}-${t.track}` : null;
  if (cd && v.byCd.has(cd)) return v.byCd.get(cd);
  if (t.ranges?.length) return v.words.filter((w) => t.ranges.some(([a, b]) => w.no >= a && w.no <= b));
  return [];
}

function trackForWord(book, w) {
  if (!book) return -1;
  const [disc, track] = (w.cd || '').split('-').map(Number);
  let i = book.tracks.findIndex((t) => t.disc === disc && t.track === track);
  if (i < 0) i = book.tracks.findIndex((t) => t.ranges?.some(([a, b]) => w.no >= a && w.no <= b));
  return i;
}

export async function importVocabFile(file, fallbackTitle) {
  const data = JSON.parse(await file.text());
  if (!Array.isArray(data.words)) throw new Error('vocab.json の形式ではありません');
  const titles = hooks.books().map((b) => b.title);
  const title = titles.includes(data.book) ? data.book : fallbackTitle || data.book || '単語帳';
  await db.putVocab(title, data);
  vocab.set(title, prepare(data, 'local'));
  return { title, count: vocab.get(title).words.length };
}

export async function deleteLocalVocab(title) {
  await db.deleteVocab(title);
}

export const localVocabList = () => [...vocab.entries()]
  .filter(([, v]) => v.source === 'local').map(([title, v]) => ({ title, count: v.words.length }));

/* ---------------- views ---------------- */

const isIdioms = () => ui.view === 'idioms';
const unit = () => (isIdioms() ? '件' : '語');
const bookDeck = () => {
  const book = hooks?.currentBook();
  const v = book ? vocab.get(book.title) : null;
  return v?.words.length ? { title: book.title, v, book } : null;
};
// マイ単語 is shown when picked, and always when the book has no word data (e.g. on the hosted app).
const isMine = () => ui.view === 'words' && (ui.chip === 'mine' || !bookDeck());

/** The word list shown now: the idiom deck, my words, or the current book's words. */
function deck() {
  if (isIdioms()) return { title: IDIOMS, v: idioms, book: null };
  if (isMine()) return { title: MINE, v: mine, book: null };
  return bookDeck() || { title: null, v: null, book: null };
}

export function init(h) {
  hooks = h;
  document.querySelector('.views').addEventListener('click', (e) => {
    const b = e.target.closest('[data-view]');
    if (b) setView(b.dataset.view);
  });
  $('wordSearch').addEventListener('input', (e) => {
    ui.query = e.target.value;
    $('clearWordSearch').hidden = !ui.query;
    renderWordList();
  });
  $('clearWordSearch').addEventListener('click', () => {
    $('wordSearch').value = '';
    ui.query = '';
    $('clearWordSearch').hidden = true;
    renderWordList();
  });
  $('wordChips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-chip]');
    if (!chip) return;
    if (chip.dataset.chip === 'track') ui.track = null;
    else ui.chip = chip.dataset.chip;
    renderWords();
  });
  $('wordList').addEventListener('click', (e) => {
    const fav = e.target.closest('[data-fav]');
    const row = e.target.closest('[data-no]');
    if (fav) { toggleFav(Number(fav.dataset.fav)); renderWords(); return; }
    if (row) openDetail(Number(row.dataset.no));
  });
  $('studyBtn').addEventListener('click', () => startCards(visibleWords()));
  $('addWordBtn').addEventListener('click', () => openAddWord());
  initAddWord();
  $('dirBtn').addEventListener('click', () => { setDir(ui.dir === 'en' ? 'ja' : 'en'); renderStudyBar(); });

  $('wordSheet').addEventListener('click', (e) => {
    if (e.target === $('wordSheet')) $('wordSheet').close();
    const fav = e.target.closest('[data-fav]');
    if (fav) { toggleFav(Number(fav.dataset.fav)); refreshFavButtons(); renderWords(); }
    const play = e.target.closest('[data-play]');
    if (play) { $('wordSheet').close(); hooks.play(hooks.currentBook(), Number(play.dataset.play)); }
    const study = e.target.closest('[data-study]');
    if (study) { $('wordSheet').close(); startCardsFrom(Number(study.dataset.study)); }
    const study2 = e.target.closest('[data-study-fav]');
    if (study2) { $('wordSheet').close(); startCardsFrom(Number(study2.dataset.no), study2.dataset.studyFav); }
    const say = e.target.closest('[data-say]');
    if (say) { hooks.pauseAudio?.(); speak(say.dataset.say); }
    const edit = e.target.closest('[data-edit]');
    if (edit) { $('wordSheet').close(); openAddWord({ edit: Number(edit.dataset.edit) }); }
    const del = e.target.closest('[data-del-mine]');
    if (del) {
      const no = Number(del.dataset.delMine);
      const r = mineRecs.find((x) => x.no === no);
      if (r && confirm(`「${r.word}」をマイ単語から削除しますか？`)) {
        mineRecs = mineRecs.filter((x) => x.no !== no);
        saveMine();
        $('wordSheet').close();
        renderWords();
      }
    }
  });

  initCards();
  setView(ui.view);
}

let viewShown = false;

export function setView(view) {
  const prev = ui.view;
  ui.view = VIEWS.includes(view) ? view : 'audio';
  store.set('view', ui.view);
  const words = ui.view === 'words' || ui.view === 'idioms';
  if (words && prev !== ui.view) {
    // 単語帳 and イディオム share the search box and chips; start each fresh.
    ui.chip = 'all';
    ui.query = '';
    $('wordSearch').value = '';
    $('clearWordSearch').hidden = true;
  }
  $('wordSearch').placeholder = isIdioms() ? 'イディオム・訳語・番号で検索' : '単語・訳語・番号で検索';
  const listen = ui.view === 'listen';
  const practice = ui.view === 'drill' || ui.view === 'shadow';
  for (const b of document.querySelectorAll('.views [data-view]')) {
    const on = b.dataset.view === ui.view;
    b.setAttribute('aria-selected', on);
    if (on) b.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }
  const audio = ui.view === 'audio';
  $('audioBar').hidden = !audio;
  $('audioView').hidden = !audio;
  $('wordsBar').hidden = !words;
  $('wordsView').hidden = !words;
  $('listenBar').hidden = !listen;
  $('listenView').hidden = !listen;
  $('drillView').hidden = ui.view !== 'drill';
  $('shadowView').hidden = ui.view !== 'shadow';
  document.body.classList.toggle('view-listen', listen);
  document.body.classList.toggle('view-practice', practice);
  if (words) renderWords();
  if (listen) hooks.showListening?.();
  const first = !viewShown;
  viewShown = true;
  if (first || prev !== ui.view) hooks.onView?.(ui.view, first ? null : prev);
  window.scrollTo(0, 0);
  window.dispatchEvent(new Event('scroll'));  // refresh the "now playing" jump button
}

export function showTrackWords(book, index) {
  ui.track = { bookId: book.id, index };
  ui.chip = 'all';
  ui.query = '';
  $('wordSearch').value = '';
  $('clearWordSearch').hidden = true;
  setView('words');
}

function currentTrack() {
  const book = hooks.currentBook();
  if (!ui.track || !book || ui.track.bookId !== book.id) return null;
  return book.tracks[ui.track.index] || null;
}

function visibleWords() {
  const { title, v, book } = deck();
  if (!v) return [];
  const t = isIdioms() || isMine() ? null : currentTrack();
  let list = t ? wordsForTrack(book, t) : v.words;
  if (isMine()) { /* no chip filters inside my words */ } else if (isFavChip()) {
    list = list.filter((w) => favs.has(favKey(title, w.no)));
    if (ui.chip !== 'fav') list = list.filter((w) => String(w.rank) === ui.chip.slice(4));
  }
  else if (ui.chip.startsWith('rank:')) list = list.filter((w) => String(w.rank) === ui.chip.slice(5));
  else if (ui.chip.startsWith('group:')) list = list.filter((w) => w.group === ui.chip.slice(6));
  const tokens = norm(ui.query).split(' ').filter(Boolean);
  if (tokens.length) list = list.filter((w) => tokens.every((tok) => w.search.includes(tok)));
  return list;
}

export function renderWords() {
  if (!hooks || !['words', 'idioms'].includes(ui.view)) return;
  const { v } = deck();
  const chips = $('wordChips');
  $('addWordBtn').hidden = isIdioms();
  if (!v) {
    chips.innerHTML = '';
    $('studyBar').hidden = true;
    $('wordStatus').textContent = '';
    $('wordList').innerHTML = isIdioms()
      ? '<li class="empty">イディオムのデータを読み込めませんでした。<br>インターネットにつながる状態でアプリを開き直してください。</li>'
      : `<li class="empty">この教材の単語データがまだありません。<br>
      PC で tools/ のスクリプトを使って vocab.json を作り、教材フォルダに置くか、<br>右上のメニューの「単語データを取り込む」から読み込んでください。</li>`;
    return;
  }
  // Chips come from the book (or idiom) deck even while マイ単語 is shown, so you can switch back.
  const base = isIdioms() ? { title: IDIOMS, v: idioms } : bookDeck();
  const t = isIdioms() || isMine() ? null : currentTrack();
  const chip = (value, label, on = !isMine() && ui.chip === value, cls = '') => `<button class="chip${cls}" role="tab" data-chip="${value}" aria-selected="${value === 'mine' ? isMine() : on}">${escapeHtml(label)}</button>`;
  const parts = [];
  if (base) {
    const ranks = ranksOf(base.v.words);
    const groups = [...new Set(base.v.words.map((w) => w.group).filter(Boolean))];
    const favWords = base.v.words.filter((w) => favs.has(favKey(base.title, w.no)));
    // While favourites are shown, they can be narrowed to one RANK (全体 = every favourite).
    const favRanks = !isMine() && isFavChip() && ranks.length > 1
      ? [chip('fav', `★全体 ${favWords.length}`, ui.chip === 'fav', ' sub'),
        ...ranks.map((r) => chip(`fav:${r}`, `★RANK${r} ${favWords.filter((w) => w.rank === r).length}`, undefined, ' sub'))]
      : [];
    parts.push(
      t ? `<button class="chip track" data-chip="track" aria-selected="true" aria-label="トラックの絞り込みを解除">▶ ${escapeHtml(t.title)} ×</button>` : '',
      chip('all', 'すべて'),
      chip('fav', `★ お気に入り ${favWords.length}`, !isMine() && isFavChip()),
      ...favRanks,
      ...(isIdioms() ? [] : [chip('mine', `✎ マイ単語 ${mineRecs.length}`)]),
      ...(ranks.length > 1 ? ranks.map((r) => chip(`rank:${r}`, `RANK${r}`)) : []),
      ...(groups.length > 1 ? groups.map((g) => chip(`group:${g}`, g)) : []),
    );
  } else if (!isIdioms()) {
    parts.push(chip('mine', `✎ マイ単語 ${mineRecs.length}`));
  }
  chips.innerHTML = parts.join('');
  renderWordList();
}

function renderWordList() {
  const { title, v } = deck();
  const list = visibleWords();
  const total = v?.words.length || 0;
  const u = unit();
  $('wordStatus').textContent = list.length === total ? `全 ${total} ${u}` : `${list.length} ${u} / 全 ${total} ${u}`;
  renderStudyBar(list.length);
  if (!list.length) {
    const msg = isMine() && !ui.query
      ? 'マイ単語はまだありません。<br>「＋ 追加」から登録するか、瞬間英作文・シャドーイングの英文の単語をタップして追加できます。'
      : isFavChip() && !ui.query ? (ui.chip === 'fav' ? 'お気に入りはまだありません。単語の ☆ をタップして登録できます。' : `RANK${escapeHtml(ui.chip.slice(4))} のお気に入りはまだありません。`)
        : '見つかりませんでした';
    $('wordList').innerHTML = `<li class="empty">${msg}</li>`;
    return;
  }
  $('wordList').innerHTML = list.map((w) => {
    const fav = favs.has(favKey(title, w.no));
    return `<li class="item word" data-no="${w.no}">
      <span class="num">${title === MINE ? '' : w.no ?? ''}</span>
      <span class="txt"><div class="title">${escapeHtml(w.word)}</div><div class="sub">${escapeHtml(summary(w))}</div></span>
      <button class="star" data-fav="${w.no}" aria-pressed="${fav}" aria-label="お気に入り">${fav ? '★' : '☆'}</button>
    </li>`;
  }).join('');
}

function renderStudyBar(count = visibleWords().length) {
  $('studyBar').hidden = false;
  $('studyBtn').textContent = `カードで学習（${count} ${unit()}）`;
  $('studyBtn').disabled = !count;
  $('dirBtn').textContent = ui.dir === 'en' ? '英 → 日' : '日 → 英';
}

const summary = (w) => w.senses.map((s) => `${s.pos ? `${s.pos} ` : ''}${s.meanings.join('，')}`).join('　') || '（訳語なし）';

function toggleFav(no) {
  const { title } = deck();
  if (!title) return;
  const key = favKey(title, no);
  if (favs.has(key)) favs.delete(key); else favs.add(key);
  store.set('favs', [...favs]);
}

function refreshFavButtons() {
  const { title } = deck();
  for (const b of document.querySelectorAll('dialog [data-fav]')) {
    const on = favs.has(favKey(title, Number(b.dataset.fav)));
    b.setAttribute('aria-pressed', on);
    b.textContent = on ? '★' : '☆';
  }
}

/* ---------------- word details ---------------- */

function highlightWord(sentence, word) {
  const stem = word.length > 4 ? word.slice(0, -2) : word;
  const re = new RegExp(`\\b(${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[a-z]*)`, 'gi');
  return escapeHtml(sentence).replace(re, '<b>$1</b>');
}

const posBox = (pos) => (pos ? `<span class="pos">${escapeHtml(pos)}</span>` : '');
const refHtml = (r) => (typeof r === 'string'
  ? `<li>${escapeHtml(r)}</li>`
  : `<li><b>${escapeHtml(r.word)}</b>${r.meaning ? ` <span>${escapeHtml(r.meaning)}</span>` : ''}</li>`);

function detailHtml(w, { head = true, own = false } = {}) {
  const parts = [];
  if (head) {
    parts.push(`<div class="d-head">
      <div class="d-no">${own ? MINE : w.no != null ? String(w.no).padStart(4, '0') : ''}</div>
      <div class="d-word">${escapeHtml(w.word)}</div>
      ${w.pron ? `<div class="d-pron">[${escapeHtml(w.pron)}]</div>` : ''}
    </div>`);
  }
  if (w.senses.length) {
    parts.push(`<ul class="d-senses">${w.senses.map((s) => `<li>${posBox(s.pos)}<span class="m">${escapeHtml(s.meanings.join('，'))}</span>${s.pron ? ` <span class="d-pron">[${escapeHtml(s.pron)}]</span>` : ''}</li>`).join('')}</ul>`);
  }
  if (w.related.length) {
    parts.push(`<h4>派生語・関連語</h4><ul class="d-rel">${w.related.map((r) => `<li>${posBox(r.pos)}<b>${escapeHtml(r.word)}</b>${r.meaning ? ` <span>${escapeHtml(r.meaning)}</span>` : ''}</li>`).join('')}</ul>`);
  }
  if (w.synonyms.length) parts.push(`<h4>同義語</h4><ul class="d-refs">${w.synonyms.map(refHtml).join('')}</ul>`);
  if (w.antonyms.length) parts.push(`<h4>反意語</h4><ul class="d-refs">${w.antonyms.map(refHtml).join('')}</ul>`);
  if (w.examples.length) {
    parts.push(`<h4>例文</h4><ul class="d-ex">${w.examples.map((x) => `<li><div class="en"><button class="say" data-say="${escapeHtml(x.en)}" aria-label="例文を読み上げ">🔊</button>${highlightWord(x.en, w.word)}</div>${x.ja ? `<div class="ja">${escapeHtml(x.ja)}</div>` : ''}</li>`).join('')}</ul>`);
  }
  if (w.note) parts.push(`<h4>補足</h4><p class="d-note">${escapeHtml(w.note)}</p>`);
  return parts.join('');
}

function openDetail(no) {
  const { title, v, book } = deck();
  const w = v?.byNo.get(no);
  if (!w) return;
  const fav = favs.has(favKey(title, w.no));
  const ti = book ? trackForWord(book, w) : -1;
  const own = title === MINE;
  // Cards "from this word" can run through every word, every favourite, or the favourites of its RANK.
  const ranks = ranksOf(v.words);
  const favStudy = fav ? [
    `<button class="pill" data-study-fav="fav" data-no="${w.no}">★ お気に入り全体でここから学習</button>`,
    w.rank && ranks.length > 1 ? `<button class="pill" data-study-fav="favRank" data-no="${w.no}">★ RANK${escapeHtml(w.rank)} のお気に入りでここから学習</button>` : '',
  ] : [];
  const allStudy = `<button class="pill" data-study="${w.no}">${fav ? '全単語でここから学習' : 'ここからカードで学習'}</button>`;
  $('wordSheetBody').innerHTML = `
    <div class="d-actions">
      <button class="star big" data-fav="${w.no}" aria-pressed="${fav}" aria-label="お気に入り">${fav ? '★' : '☆'}</button>
      <button class="pill" data-say="${escapeHtml(w.word)}">🔊 読み上げ</button>
      ${ti >= 0 ? `<button class="pill" data-play="${ti}">▶ 収録音声を再生${w.cd ? `（CD${escapeHtml(w.cd)}）` : ''}</button>` : ''}
      ${isFavChip() && !own ? [...favStudy, allStudy].join('') : [allStudy, ...favStudy].join('')}
      ${own ? `<button class="pill" data-edit="${w.no}">編集</button><button class="pill danger" data-del-mine="${w.no}">削除</button>` : ''}
    </div>
    ${detailHtml(w, { own })}`;
  $('wordSheet').showModal();
  $('wordSheet').scrollTop = 0;
}

/* ---------------- adding my words ---------------- */

let editing = null;  // no of the word being edited

/** Opens the add form. prefill: {word, exEn, exJa} (e.g. a word tapped in a practice sentence) or {edit: no}. */
export function openAddWord(prefill = {}) {
  const f = $('addWordForm');
  f.reset();
  editing = null;
  if (prefill.edit != null) {
    const r = mineRecs.find((x) => x.no === prefill.edit);
    if (!r) return;
    editing = r.no;
    for (const k of ['word', 'meaning', 'exEn', 'exJa', 'note']) f.elements[k].value = r[k] || '';
  } else {
    for (const k of ['word', 'meaning', 'exEn', 'exJa']) if (prefill[k]) f.elements[k].value = prefill[k];
  }
  $('addWordTitle').textContent = editing != null ? 'マイ単語を編集' : 'マイ単語に追加';
  $('addWordSave').textContent = editing != null ? '保存' : '追加';
  checkDuplicate();
  $('addWordSheet').showModal();
  (f.elements.word.value ? f.elements.meaning : f.elements.word).focus();
}

function checkDuplicate() {
  const f = $('addWordForm');
  const word = f.elements.word.value.trim();
  const hit = word ? findWord(word, { except: editing }) : null;
  const msg = $('addWordMsg');
  msg.classList.toggle('ng', !!hit);
  if (hit) {
    const where = hit.title === MINE ? 'マイ単語' : `${hit.title}（No.${hit.w.no}）`;
    msg.textContent = `「${hit.w.word}」はすでに${where}にあります：${summary(hit.w)}`;
  } else {
    msg.textContent = '';
  }
  $('addWordSave').disabled = !word || !!hit;
  return !hit;
}

function initAddWord() {
  const f = $('addWordForm');
  f.elements.word.addEventListener('input', checkDuplicate);
  $('addWordSheet').addEventListener('click', (e) => { if (e.target === $('addWordSheet')) $('addWordSheet').close(); });
  $('addWordCancel').addEventListener('click', () => $('addWordSheet').close());
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!checkDuplicate()) return;
    const rec = Object.fromEntries(['word', 'meaning', 'exEn', 'exJa', 'note'].map((k) => [k, f.elements[k].value.trim()]));
    if (!rec.word) return;
    const wasEdit = editing != null;
    if (wasEdit) Object.assign(mineRecs.find((x) => x.no === editing), rec);
    else addMine(rec);
    saveMine();
    $('addWordSheet').close();
    hooks.toast?.(wasEdit ? `「${rec.word}」を保存しました` : `「${rec.word}」をマイ単語に追加しました`);
    renderWords();
    hooks.onMineChanged?.();
  });
}

/* ---------------- flashcards ---------------- */

const cards = { deck: [], order: [], i: 0, flipped: false, sequential: false };

function setDir(dir) {
  ui.dir = dir;
  store.set('cardDir', dir);
}

function startCards(words) {
  if (!words.length) return;
  cards.deck = words;
  cards.sequential = false;
  makeOrder();
  $('cards').showModal();
  renderCard();
}

/**
 * Words of the book in order, starting at word `no` (前へ goes back before it). scope: all = every word
 * (runs on across RANKs), fav = every favourite, favRank = the favourites of the word's RANK.
 */
function startCardsFrom(no, scope = 'all') {
  const { title, v } = deck();
  if (!v) return;
  let list = v.words;
  if (scope !== 'all') {
    const rank = v.byNo.get(no)?.rank;
    list = list.filter((w) => w.no === no || favs.has(favKey(title, w.no)));
    if (scope === 'favRank') list = list.filter((w) => w.rank === rank);
  }
  const start = list.findIndex((w) => w.no === no);
  if (start < 0) return;
  cards.deck = list;
  cards.sequential = true;
  makeOrder();
  cards.i = start;
  $('cards').showModal();
  renderCard();
}

function makeOrder() {
  cards.order = cards.deck.map((_, i) => i);
  if (ui.shuffle && !cards.sequential) {
    for (let i = cards.order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [cards.order[i], cards.order[j]] = [cards.order[j], cards.order[i]];
    }
  }
  cards.i = 0;
  cards.flipped = false;
}

const cardWord = () => cards.deck[cards.order[cards.i]];

function renderCard() {
  const w = cardWord();
  if (!w) return;
  const { title } = deck();
  const front = ui.dir === 'en'
    ? `<div class="c-word">${escapeHtml(w.word)}</div><button class="say big" data-say="${escapeHtml(w.word)}" aria-label="読み上げ">🔊</button>${w.pron ? `<div class="d-pron">[${escapeHtml(w.pron)}]</div>` : ''}`
    : `<ul class="c-ja">${w.senses.map((s) => `<li>${posBox(s.pos)}<span>${escapeHtml(s.meanings.join('，'))}</span></li>`).join('') || '<li>（訳語なし）</li>'}</ul>`;
  const back = ui.dir === 'en' ? detailHtml(w, { head: false }) : detailHtml(w);
  $('cardFront').innerHTML = `<div class="c-no">${w.no ?? ''}</div><div class="c-center">${front}</div><div class="c-hint">タップで裏返す</div>`;
  $('cardBack').innerHTML = `${ui.dir === 'en' ? `<div class="c-backword">${escapeHtml(w.word)} <button class="say" data-say="${escapeHtml(w.word)}" aria-label="読み上げ">🔊</button></div>` : ''}${back}`;
  $('cardBack').scrollTop = 0;
  $('cards').classList.toggle('idiom', isIdioms());
  $('card').classList.toggle('flipped', cards.flipped);
  $('cardProgress').textContent = `${cards.i + 1} / ${cards.order.length}`;
  const fav = favs.has(favKey(title, w.no));
  $('cardFav').textContent = fav ? '★' : '☆';
  $('cardFav').setAttribute('aria-pressed', fav);
  $('cardPrev').disabled = cards.i === 0;
  $('cardNext').textContent = cards.i === cards.order.length - 1 ? '最初から' : '次へ';
  $('cardDir').textContent = ui.dir === 'en' ? '英 → 日' : '日 → 英';
  $('cardShuffle').classList.toggle('on', ui.shuffle);
}

function sayCard() {
  const w = cardWord();
  if (!w) return;
  hooks.pauseAudio?.();
  speak(w.word);
}

function flip() {
  cards.flipped = !cards.flipped;
  $('card').classList.toggle('flipped', cards.flipped);
}

function move(delta) {
  const next = cards.i + delta;
  if (next < 0) return false;
  cards.i = next >= cards.order.length ? 0 : next;
  cards.flipped = false;
  $('card').classList.add('instant');
  renderCard();
  requestAnimationFrame(() => $('card').classList.remove('instant'));
}

function initCards() {
  const stage = $('cardStage');
  // Tap flips; swipe left = next card, right = previous.
  cardSwipe(stage, $('cardSlide'), { next: () => move(1), prev: () => move(-1) });
  stage.addEventListener('click', (e) => {
    const say = e.target.closest('[data-say]');
    if (say) { e.preventDefault(); hooks.pauseAudio?.(); speak(say.dataset.say); return; }
    // Taps on the back face's scrollable details still flip, unless text is being selected.
    if (!window.getSelection()?.toString()) flip();
    e.preventDefault();
  });
  $('cardPrev').addEventListener('click', () => move(-1));
  $('cardNext').addEventListener('click', () => move(1));
  $('cardFlip').addEventListener('click', flip);
  $('cardSay').addEventListener('click', () => sayCard());
  $('cardFav').addEventListener('click', () => {
    toggleFav(cardWord().no);
    renderCard();
    renderWords();
  });
  $('cardDir').addEventListener('click', () => {
    setDir(ui.dir === 'en' ? 'ja' : 'en');
    cards.flipped = false;
    renderCard();
    renderStudyBar();
  });
  $('cardShuffle').addEventListener('click', () => {
    ui.shuffle = !ui.shuffle;
    store.set('cardShuffle', ui.shuffle);
    cards.sequential = false;  // shuffling a "from this word" deck shuffles the whole book
    makeOrder();
    renderCard();
  });
  $('cardClose').addEventListener('click', () => $('cards').close());
  $('cards').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); move(-1); }
    else if (e.key === 's' || e.key === 'S') { e.preventDefault(); sayCard(); }
    else if (e.key === ' ' || e.key === 'Enter' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (e.target.closest('button') && e.key === 'Enter') return;
      e.preventDefault();
      flip();
    }
  });
}
