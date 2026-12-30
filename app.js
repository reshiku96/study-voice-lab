import { splitSentences, graphemes, classifyVoice, getBoundaryRange, summarizeBoundaries } from './speech-utils.js';

const VERSION = '0.3.0';

const METHODS = { both: 'A', lang: 'B', voice: 'C', default: '預設' };
const HEARD = { yue: '廣東話', cmn: '普通話', silent: '無聲', other: '其他' };
const lines = new Map();
const book = { open: false, page: 0, count: 1, stride: 0, anchor: 0, offsets: [], queued: false };
const runTime = new Intl.DateTimeFormat('zh-HK', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
const STORAGE_KEY = 'study-voice-lab-v1';
const MAX_RUNS = 60;
const MAX_EVENTS = 500;
// Only used to migrate the placeholder saved automatically by v1.
const LEGACY_PLACEHOLDER = [
  '早上，小晴打開窗戶，看見一隻小鳥停在樹枝上。',
  '我哋今日喺屋企睇書，遇到唔識嘅字就點一下。',
  '星期六下午3點，妹妹帶了2本書和一個Apple去公園。',
  '花園裡有𠮷字、笑臉😊，還有一朵紫色的小花！',
].join(String.fromCharCode(10));
const $ = (id) => document.getElementById(id);
const reader = $('sentences');
const synth = window.speechSynthesis;
const supported = Boolean(synth && window.SpeechSynthesisUtterance);
const languageNames = { yue: '廣東話', cmn: '普通話' };
const emptyObservation = () => ({ heardLanguage: 'unobserved', synchronization: 'unobserved', sentenceStop: 'unobserved', note: '' });
let storageError = '';
let saved = {};
try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; }
catch { storageError = '未能讀取之前的紀錄，本次仍可測試。'; }
const state = {
  language: saved.language === 'cmn' ? 'cmn' : 'yue',
  rate: [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1].includes(saved.rate) ? saved.rate : 0.8,
  fontSize: Number.isFinite(saved.fontSize) ? Math.max(23, Math.min(43, saved.fontSize)) : 29,
  preferredVoices: saved.preferredVoices || {},
  text: typeof saved.text === 'string' && (saved.appVersion || saved.text !== LEGACY_PLACEHOLDER) ? saved.text.slice(0, 2000) : '',
  device: saved.device || { model: '', osVersion: '' },
  runs: Array.isArray(saved.runs) ? saved.runs.slice(-MAX_RUNS) : [],
  voiceSnapshots: Array.isArray(saved.voiceSnapshots) ? saved.voiceSnapshots.slice(-15) : [],
  selectedId: null, method: 'both', lastPreview: null, voices: [], sentences: [], active: null, selectedRunId: null,
  offline: { ready: false, controlled: false, message: '尚未檢查' },
};
let persistTimer;
let refreshNumber = 0;
let composing = false;
let highlighted = [];
let cursor = null;
let pointer = null;
let suppressNextClick = false;

function persist() {
  clearTimeout(persistTimer);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      appVersion: VERSION, language: state.language, rate: state.rate, fontSize: state.fontSize,
      preferredVoices: state.preferredVoices, text: state.text, device: state.device,
      runs: state.runs, voiceSnapshots: state.voiceSnapshots,
    }));
    storageError = '';
  } catch { storageError = '未能在本機保存，離開前請先複製課文。'; }
  if (storageError) $('custom-message').textContent = storageError;
  $('storage-status').textContent = storageError || `紀錄保存在這個開啟方式的本機儲存，最多保留最近 ${MAX_RUNS} 次朗讀。`;
}
function schedulePersist() { clearTimeout(persistTimer); persistTimer = setTimeout(persist, 300); }
function voiceKey(voice) { return JSON.stringify([voice.voiceURI, voice.name, voice.lang, voice.localService]); }
function voiceData(voice) { return { name: voice.name, lang: voice.lang, voiceURI: voice.voiceURI, localService: voice.localService, default: voice.default }; }
function displayMode() { return window.navigator.standalone || matchMedia('(display-mode: standalone)').matches ? 'standalone' : 'browser'; }
function context() {
  return { timestamp: new Date().toISOString(), online: navigator.onLine, displayMode: displayMode(), secureContext: window.isSecureContext, serviceWorkerControlled: Boolean(navigator.serviceWorker?.controller) };
}
function environment() {
  return { ...context(), userAgent: navigator.userAgent, language: navigator.language, languages: [...navigator.languages], platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints, viewport: { width: innerWidth, height: innerHeight, devicePixelRatio }, device: { ...state.device } };
}
function chosenVoice() {
  const key = $('voice-select').value;
  return state.voices.find((voice) => voiceKey(voice) === key && voice.localService === true && classifyVoice(voice) === state.language);
}
function localChoices(language) {
  return state.voices.filter((v) => v.localService === true && classifyVoice(v) === language);
}
function refreshVoices(reason = 'manual') {
  if (!supported) return;
  const before = new Set(state.voices.map(voiceKey));
  const previous = chosenVoice();
  try { state.voices = synth.getVoices(); }
  catch { $('refresh-status').textContent = '未能取得聲線，請重開此頁再試。'; return; }
  const next = new Set(state.voices.map(voiceKey));
  const added = [...next].filter((key) => !before.has(key)).length;
  const removed = [...before].filter((key) => !next.has(key)).length;
  const totals = '本機廣東話 ' + localChoices('yue').length + ' 個，普通話 ' + localChoices('cmn').length + ' 個。';
  if (reason === 'manual') {
    const changes = added || removed ? '新增 ' + added + ' 個，移除 ' + removed + ' 個。' : '清單沒有變化。';
    $('refresh-status').textContent = '已更新第 ' + (++refreshNumber) + ' 次。' + changes + totals;
  } else if (reason === 'initial' || added || removed) {
    $('refresh-status').textContent = totals;
  }
  state.voiceSnapshots.push({ ...context(), reason, voices: state.voices.map(voiceData) });
  state.voiceSnapshots = state.voiceSnapshots.slice(-15);
  renderVoiceSelect(); renderVoiceTable(); schedulePersist();
  if (previous && voiceKey(previous) !== $('voice-select').value) {
    cancelActive('voice-unavailable'); state.lastPreview = null; renderMethods();
    status('可用的聲線已更改，請確認選擇後再試聽。');
  }
}
// Web Speech exposes no quality property. Only report explicit labels in
// the browser's name or identifier. The synthesizer may use another asset.
function voiceLabel(voice) {
  const label = [voice.name, voice.voiceURI].join(' ');
  if (/\bpremium\b|優質版|优质版|特級版|特级版/i.test(label)) return 'Premium';
  if (/\benhanced\b|增強版|增强版|加強版|加强版/i.test(label)) return '增強版';
  if (/\bcompact\b|精簡版|精简版/i.test(label)) return '精簡版';
  return '';
}
function showVoiceLabel() {
  const selected = chosenVoice();
  if (!selected) {
    $('voice-help').textContent = '請先下載聲音，再重新取得聲線。瀏覽器可能未提供已下載的聲音。';
    return;
  }
  const label = voiceLabel(selected);
  const alternatives = localChoices(state.language).some((v) => ['增強版', 'Premium'].includes(voiceLabel(v)));
  const info = label ? '瀏覽器標示為' + label + '，實際音質需試聽。' : '這把聲線的音質版本未確認。';
  $('voice-help').textContent = info + (alternatives ? '' : '清單中未見標明增強版或 Premium 的本機聲線。');
}
function renderVoiceSelect() {
  const candidates = localChoices(state.language);
  const select = $('voice-select'); select.replaceChildren();
  for (const voice of candidates) {
    const option = document.createElement('option'); option.value = voiceKey(voice);
    const label = voiceLabel(voice);
    option.textContent = (label ? '〔' + label + '〕' : '') + voice.name + ' · ' + voice.lang + (voice.default ? '（瀏覽器預設）' : '');
    select.append(option);
  }
  const preferred = candidates.find((v) => voiceKey(v) === state.preferredVoices[state.language]);
  const primary = state.language === 'cmn' && candidates.find((v) => /[-_]cn$/i.test(v.lang));
  const selected = preferred || primary || candidates.find((v) => v.default) || candidates[0];
  if (selected) select.value = voiceKey(selected);
  else {
    const option = document.createElement('option'); option.value = '';
    option.textContent = '未找到本機' + languageNames[state.language] + '聲線'; select.append(option);
  }
  select.disabled = !selected;
  showVoiceLabel();
  renderMethods();
}
function autoAllowed() { return $('allow-auto').checked === true; }
function needsConsent(method) { return method === 'lang' || method === 'default'; }
function selectedSentence() { return lines.get(state.selectedId)?.sentence; }
function renderMethods() {
  const voice = chosenVoice();
  const sentence = selectedSentence();
  const key = voice && voiceKey(voice);
  const scores = [];
  for (const method of ['both', 'lang', 'voice']) {
    const button = $('test-' + method);
    button.disabled = !voice || !sentence || (needsConsent(method) && !autoAllowed());
    button.setAttribute('aria-pressed', String(state.method === method && !button.disabled));
    const result = voice && sentence && [...state.runs].reverse().find((run) =>
      run.preview && run.method === method && run.selectionKey === key && run.text === sentence.text &&
      run.rate === state.rate && HEARD[run.observation?.heardLanguage]);
    scores.push(METHODS[method] + ' ' + (HEARD[result?.observation?.heardLanguage] || '—'));
  }
  $('test-default').disabled = !supported || !sentence || !autoAllowed();
  const latest = state.lastPreview;
  $('heard-prompt').textContent = latest ? METHODS[latest.method] + ' 聽到甚麼？' : '你聽到甚麼？';
  for (const answer of Object.keys(HEARD)) {
    const button = $('heard-' + answer);
    button.disabled = !latest;
    button.setAttribute('aria-pressed', String(latest?.observation.heardLanguage === answer));
  }
  $('quick-summary').textContent = sentence && voice ? voice.name + ' · ' + scores.join('　') : '';
  $('reading-hint').textContent = !sentence ? '' : !voice ? '可以先檢查分句，再選取本機聲線。' :
    '點任何字，只讀該小句。' + (state.method === 'lang' ? 'B · ' + voice.lang + '（可能使用網絡）' : METHODS[state.method] + ' · ' + voice.name);
}

function markHeard(value) {
  const run = state.lastPreview;
  if (!run) return;
  run.observation.heardLanguage = value;
  run.observation.savedAt = new Date().toISOString();
  if (run === selectedRun()) $('heard-language').value = value;
  renderMethods(); persist();
}
function cell(row, text) { const td = document.createElement('td'); td.textContent = text; row.append(td); }
function renderVoiceTable() {
  const body = $('voice-table'); body.replaceChildren();
  if (!state.voices.length) { const row = document.createElement('tr'); const td = document.createElement('td'); td.colSpan = 3; td.textContent = '瀏覽器尚未提供聲線；可稍候再重新取得。'; row.append(td); body.append(row); }
  for (const voice of state.voices) {
    const row = document.createElement('tr'); cell(row, voice.name); cell(row, voice.lang); cell(row, voice.localService === true ? '本機' : '遠端／未確認'); body.append(row);
  }
  const local = state.voices.filter((voice) => voice.localService === true).length;
  $('voice-count').textContent = `共 ${state.voices.length} 條聲線，${local} 條標示為本機。完整 URI 及每次清單快照會寫入匯出報告。`;
}
function renderControls() {
  for (const language of ['yue', 'cmn']) $('lang-' + language).setAttribute('aria-pressed', String(language === state.language));
  $('reader-language').textContent = languageNames[state.language];
  $('reader-language').setAttribute('aria-label', '目前用' + languageNames[state.language] + '，按下切換至' + languageNames[state.language === 'yue' ? 'cmn' : 'yue']);
  $('rate').value = state.rate; $('rate-value').textContent = `${state.rate.toFixed(1)}×`;
  document.documentElement.style.setProperty('--reader-size', `${state.fontSize}px`);
  $('font-down').disabled = state.fontSize <= 23; $('font-up').disabled = state.fontSize >= 43;
}
function registerLine(sentence, index) {
  const paragraph = document.createElement('span');
  paragraph.setAttribute('role', 'button');
  paragraph.tabIndex = 0;
  paragraph.className = 'sentence';
  paragraph.dataset.sentence = sentence.id;
  paragraph.dataset.number = index + 1;
  paragraph.setAttribute('aria-label', '朗讀第 ' + (index + 1) + ' 句，' + sentence.text);
  const letters = [];
  const byOffset = [];
  for (const character of graphemes(sentence.text)) {
    const span = document.createElement('span');
    span.className = 'character';
    span.dataset.start = character.start;
    span.textContent = character.text;
    span.setAttribute('aria-hidden', 'true');
    paragraph.append(span);
    for (let i = character.start; i < character.end; i++) byOffset[i] = letters.length;
    letters.push({ ...character, span });
  }
  paragraph.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (!event.repeat) paragraph.click();
  });
  paragraph.addEventListener('click', (event) => {
    if (suppressNextClick && event.detail !== 0) { suppressNextClick = false; return; }
    if (window.getSelection()?.toString()) return;
    if (event.target.classList.contains('character') && !event.target.textContent.trim()) return;
    selectSentence(sentence.id);
    speak(selectedSentence(), state.method, false);
  });
  return { paragraph, sentence, letters, byOffset };
}
function selectSentence(id) {
  const old = lines.get(state.selectedId);
  old?.paragraph.classList.remove('selected');
  if (old) old.paragraph.setAttribute('aria-current', 'false');
  const row = lines.get(id);
  state.selectedId = row ? id : null;
  row?.paragraph.classList.add('selected');
  if (row) row.paragraph.setAttribute('aria-current', 'true');
  $('preview-number').textContent = row ? '第 ' + row.paragraph.dataset.number + ' 句' : '試聽';
  $('preview-text').textContent = row ? row.sentence.text : '輸入後，點選想比較的短句。';
  state.lastPreview = null;
  renderMethods();
}
function renderSentences() {
  state.sentences = splitSentences(state.text);
  const previous = new Map(lines);
  lines.clear();
  // Reuse unchanged rows while typing, including their cached UTF-16 positions.
  const rows = [];
  let end = 0;
  // Split points determine speech only. Keep spaces, blank lines, indentation
  // and any other characters outside the speech ranges exactly as typed.
  function appendGap(until) {
    if (end >= until) return;
    const gap = document.createElement('span');
    gap.className = 'text-gap';
    gap.textContent = state.text.slice(end, until);
    rows.push(gap);
  }
  state.sentences.forEach((sentence, index) => {
    appendGap(sentence.start);
    let line = previous.get(sentence.id);
    if (line?.sentence.text !== sentence.text) line = registerLine(sentence, index);
    else line.sentence = sentence;
    lines.set(sentence.id, line);
    rows.push(line.paragraph);
    end = sentence.end;
  });
  appendGap(state.text.length);
  reader.replaceChildren(...rows);
  reader.scrollTop = 0;
  const count = state.sentences.length;
  $('clause-count').textContent = '共 ' + count + ' 句';
  $('text-count').textContent = state.text.length + ' / 2000';
  $('empty-reader').hidden = !!state.text.trim();
  reader.hidden = !state.text.trim();
  $('apply-text').disabled = $('legend').hidden = $('show-clauses').disabled = !count;
  updateLayout();
  selectSentence(state.sentences[0]?.id);
}

function updateLayout() {
  reader.classList.toggle('clause-list', !book.open && $('show-clauses').checked && !!state.sentences.length);
}
// The full text stays in one flow. CSS columns provide page breaks without
// splitting a speech request or renumbering its UTF-16 positions.
function showPage(index, remember = true) {
  book.page = Math.min(book.count - 1, Math.max(0, index));
  reader.scrollLeft = book.page * book.stride;
  if (remember) book.anchor = book.offsets[book.page] ?? book.anchor;
  $('page-counter').textContent = (book.page + 1) + ' / ' + book.count;
  $('page-back').disabled = book.page === 0;
  $('page-next').disabled = book.page === book.count - 1;
  for (const line of lines.values()) {
    line.paragraph.tabIndex = !book.open || (line.firstPage <= book.page && line.lastPage >= book.page) ? 0 : -1;
  }
}
function measurePages() {
  if (!book.open || book.queued) return;
  book.queued = true;
  requestAnimationFrame(() => {
    book.queued = false;
    if (!book.open || !reader.clientWidth) return;
    reader.scrollLeft = reader.scrollTop = 0;
    const box = reader.getBoundingClientRect();
    const gap = parseFloat(getComputedStyle(reader).columnGap) || 0;
    book.stride = box.width + gap;
    book.count = Math.max(1, Math.round((reader.scrollWidth + gap) / book.stride));
    book.offsets = [];
    let target = 0;
    for (const line of lines.values()) {
      for (const letter of line.letters) {
        const rect = letter.span.getBoundingClientRect();
        const page = Math.max(0, Math.floor((rect.left - box.left + gap / 2) / book.stride));
        letter.page = page;
        const offset = line.sentence.start + letter.start;
        book.offsets[page] ??= offset;
        if (offset <= book.anchor) target = page;
      }
      line.firstPage = line.letters[0].page;
      line.lastPage = line.letters.at(-1).page;
    }
    showPage(target, false);
  });
}
function turnPage(delta) {
  const next = book.page + delta;
  if (!book.open || next < 0 || next >= book.count) return;
  if (state.active) { cancelActive('page-turn'); status('已停止朗讀。'); }
  showPage(next);
}
function followCharacter(letter) {
  if (Number.isInteger(letter.page) && letter.page !== book.page) showPage(letter.page);
}
function setReaderOpen(open) {
  if (book.open === open || (open && !state.sentences.length)) return;
  cancelActive('reading-mode');
  // A child in reading mode always uses a specified local voice.
  if (open) {
    resetConsent();
    book.returnY = window.scrollY || 0;
    book.previewTop = reader.scrollTop || 0;
    state.lastPreview = null;
  }
  book.open = open;
  document.documentElement.classList.toggle('reading-mode', open);
  updateLayout();
  renderMethods();
  if (open) {
    status(chosenVoice() ? '點任何字，聽它所在的小句。' : '請返回選擇可用的本機聲線。', chosenVoice() ? '' : 'error');
    $('exit-reading').focus?.({ preventScroll: true });
    measurePages();
  } else {
    for (const line of lines.values()) line.paragraph.tabIndex = 0;
    reader.scrollLeft = 0;
    reader.scrollTop = book.previewTop;
    $('apply-text').focus?.({ preventScroll: true });
    window.scrollTo?.(0, book.returnY);
    status('可繼續編輯課文或點字試聽。');
  }
}

function status(message, kind = '') {
  $('speech-status').textContent = message; $('speech-dot').className = 'speech-dot ' + kind;
  $('reading-status').textContent = message;
  $('reading-status').classList.toggle('problem', kind === 'error');
}
function clearHighlight() {
  for (const element of highlighted) element.classList.remove('reported', 'partial');
  highlighted = []; cursor?.classList.remove('cursor'); cursor = null;
}
function showSpeaking(sentenceId) {
  clearHighlight();
  for (const [id, line] of lines) line.paragraph.classList.toggle('speaking', id === sentenceId);
  $('stop-reading').disabled = $('stop').disabled = !sentenceId;
}
function renderBoundary(sentenceId, range) {
  const line = lines.get(sentenceId);
  if (!range.valid || !line) return;
  const first = line.byOffset[range.start];
  if (book.open) followCharacter(line.letters[first]);
  clearHighlight();
  if (!range.knownLength) {
    cursor = line.letters[first].span; cursor.classList.add('cursor'); return;
  }
  const last = line.byOffset[range.end - 1];
  for (let i = first; i <= last; i++) {
    const { span, start, end } = line.letters[i];
    span.classList.add(start >= range.start && end <= range.end ? 'reported' : 'partial');
    highlighted.push(span);
  }
}
function addEvent(run, type, event = {}, extra = {}) {
  if (run.events.length >= MAX_EVENTS && type === 'boundary') { run.eventsTruncated = true; run.droppedBoundaryEvents = (run.droppedBoundaryEvents || 0) + 1; return; }
  const entry = {
    type, timestamp: new Date().toISOString(), wallElapsedMs: Math.round(performance.now() - run.clockStart),
    name: typeof event.name === 'string' ? event.name : null,
    charIndex: Number.isFinite(event.charIndex) ? event.charIndex : null,
    charLength: Number.isFinite(event.charLength) ? event.charLength : null,
    elapsedTime: Number.isFinite(event.elapsedTime) ? event.elapsedTime : null, ...extra,
  };
  if (entry.charLength === null) delete entry.charLength;
  if (type === 'boundary') {
    const range = extra.reportedRange; entry.reportedText = range.valid && range.knownLength ? run.text.slice(range.start, range.end) : null;
    const { letters, byOffset } = lines.get(run.sentenceId);
    entry.partialGrapheme = range.valid && range.knownLength && (
      letters[byOffset[range.start]].start !== range.start || letters[byOffset[range.end - 1]].end !== range.end);
  }
  run.events.push(entry);
  // Do not serialize the recording while processing individual speech boundaries.
  if (type !== 'boundary') schedulePersist();
}
function cancelActive(reason = 'manual-stop') {
  const current = state.active; if (!current) return; state.active = null; clearTimeout(current.timer);
  current.run.status = 'cancelled'; current.run.endedAt = new Date().toISOString(); addEvent(current.run, 'cancel-request', {}, { reason });
  synth.cancel(); showSpeaking(null); renderRunSelect(); renderResults();
}
function speak(sentence, method, preview) {
  if (!supported || !sentence || composing) return;
  if (needsConsent(method) && !autoAllowed()) return;
  const voice = chosenVoice();
  if (!voice && method !== 'default') {
    status('未找到可用的本機' + languageNames[state.language] + '聲線，請先下載再重新取得。', 'error');
    return;
  }
  cancelActive('switch-sentence');
  if (method !== 'default') state.method = method;
  const utterance = new SpeechSynthesisUtterance(sentence.text);
  const specifyVoice = method === 'both' || method === 'voice';
  const specifyLanguage = method === 'both' || method === 'lang';
  // Leave unspecified properties untouched so the browser can apply its defaults.
  if (specifyVoice) utterance.voice = voice;
  if (specifyLanguage) utterance.lang = voice.lang;
  utterance.rate = state.rate;
  const run = {
    id: globalThis.crypto?.randomUUID?.() || Date.now() + '-' + Math.random().toString(16).slice(2),
    ...context(), sentenceId: sentence.id, text: sentence.text, language: state.language,
    method, preview, selectionKey: voice ? voiceKey(voice) : null,
    voice: specifyVoice ? voiceData(voice) : null, requestedLang: specifyLanguage ? voice.lang : null,
    rate: state.rate, status: 'requested', clockStart: performance.now(), events: [],
    observation: emptyObservation(), environment: environment(),
  };
  state.runs.push(run);
  state.runs = state.runs.slice(-MAX_RUNS);
  state.selectedRunId = run.id;
  state.lastPreview = preview ? run : null;
  const current = { run, utterance, timer: null, summary: summarizeBoundaries(sentence.text, []) };
  state.active = current;
  const isCurrent = () => state.active === current;
  addEvent(run, 'request');
  utterance.onstart = (event) => {
    if (!isCurrent()) return;
    clearTimeout(current.timer);
    run.status = 'speaking';
    addEvent(run, 'start', event);
    status(METHODS[method] + ' · 正在朗讀第 ' + lines.get(sentence.id).paragraph.dataset.number + ' 句。', 'active');
  };
  utterance.onboundary = (event) => {
    if (!isCurrent()) return;
    const reportedRange = getBoundaryRange(sentence.text, event);
    renderBoundary(sentence.id, reportedRange);
    addEvent(run, 'boundary', event, { reportedRange });
    const update = summarizeBoundaries(sentence.text, [event]);
    for (const field of Object.keys(update)) current.summary[field] += update[field];
    if (run === selectedRun()) renderMetrics(current.summary);
  };
  function finish(event, error) {
    if (!isCurrent()) return;
    clearTimeout(current.timer);
    addEvent(run, error ? 'error' : 'end', event, error ? { error } : {});
    run.status = error ? 'error' : 'ended';
    run.endedAt = new Date().toISOString();
    state.active = null;
    showSpeaking(null);
    if (error) status('朗讀未成功（' + error + '），請再選擇聲線試聽。', 'error');
    else status(METHODS[method] + (current.summary.count ? ' · 已讀完這一句。' : ' · 朗讀結束，系統未回報高亮位置。'));
    renderRunSelect(); renderResults(); schedulePersist();
  }
  utterance.onend = (event) => finish(event);
  utterance.onerror = (event) => finish(event, event.error || 'unknown');
  if (book.open) followCharacter(lines.get(sentence.id).letters[0]);
  showSpeaking(sentence.id);
  status(METHODS[method] + ' · 等待裝置開始朗讀…', 'active');
  renderMethods();
  current.timer = setTimeout(() => {
    if (isCurrent() && run.status === 'requested') {
      addEvent(run, 'start-timeout');
      status('等了 8 秒仍未收到開始訊號，若沒有聲音，請停止再試。', 'error');
    }
  }, 8000);
  // Call speak directly inside the tap handler, before any asynchronous work.
  try { synth.speak(utterance); }
  catch (error) { finish({}, error.message || 'speak-threw'); }
  renderRunSelect(); fillObservation(); renderResults();
}

function selectedRun() { return state.runs.find((run) => run.id === state.selectedRunId) || null; }
function renderRunSelect() {
  const select = $('run-select'); select.replaceChildren();
  if (!state.runs.length) { const option = document.createElement('option'); option.value = ''; option.textContent = '尚無紀錄'; select.append(option); }
  for (const run of [...state.runs].reverse()) {
    const option = document.createElement('option'); option.value = run.id;
    const time = runTime.format(new Date(run.timestamp));
    const statuses = { requested: '等待', speaking: '朗讀中', ended: '已結束', cancelled: '已中止', error: '出錯' };
    const request = run.method === 'default' ? '瀏覽器預設' : [METHODS[run.method], languageNames[run.language], run.requestedLang || run.voice?.name].filter(Boolean).join(' · ');
    option.textContent = [time, request, run.rate + '×', statuses[run.status] || '未完成', run.text.slice(0, 12)].join(' · ');
    select.append(option);
  }
  if (state.selectedRunId) select.value = state.selectedRunId; $('save-observation').disabled = !selectedRun();
}
function fillObservation() {
  const observation = selectedRun()?.observation || emptyObservation();
  $('heard-language').value = observation.heardLanguage; $('sync-result').value = observation.synchronization; $('sentence-stop').value = observation.sentenceStop; $('observation-note').value = observation.note;
  $('observation-status').textContent = observation.savedAt ? '這次觀察已保存。' : '';
}
function renderMetrics(summary, dropped = 0) {
  $('metric-events').textContent = summary ? summary.count + dropped : '—';
  $('metric-single').textContent = summary?.singleHanRanges ?? '—';
  $('metric-multi').textContent = summary?.multiCharacterRanges ?? '—';
  $('metric-unknown').textContent = summary?.unknownLengths ?? '—';
}
function renderResults() {
  const run = selectedRun();
  const events = run?.events.filter((entry) => entry.type === 'boundary') || [];
  const summary = run ? summarizeBoundaries(run.text, events) : null;
  renderMetrics(summary, run?.droppedBoundaryEvents);
  if (run) {
    const invalid = summary.count - summary.knownRanges - summary.unknownLengths;
    const partial = events.filter((entry) => entry.partialGrapheme).length;
    $('boundary-summary').textContent = summary.count
      ? `系統回報 ${summary.count} 次位置，其中 ${summary.knownRanges} 次有明確長度、${summary.unknownLengths} 次只有起點${invalid ? `、${invalid} 次索引無效` : ''}。這是事件統計，尚不能自動判定逐字同步通過。`
      : run.status === 'ended' ? '朗讀已結束，但沒有收到 boundary 位置事件；這次無法證明逐字高亮可行。' : '等待語音位置事件；若沒有回報，不會自行模擬高亮。';
    if (partial) $('boundary-summary').textContent += ` 注意：${partial} 次範圍切開了完整字元，已用紅色框線標記，不能當作完整字高亮。`;
    if (run.eventsTruncated) $('boundary-summary').textContent += ` 紀錄已達上限，另有 ${run.droppedBoundaryEvents || 0} 次位置事件未保存，資料不完整；請縮短測試文字重試。`;
  }
  if (!$('diagnostics').open) return;
  const table = $('event-table'); table.replaceChildren();
  if (!run) { const row = document.createElement('tr'); const td = document.createElement('td'); td.colSpan = 5; td.textContent = '尚無朗讀紀錄'; row.append(td); table.append(row); return; }
  for (const event of run.events.slice(-100)) {
    const row = document.createElement('tr'); cell(row, event.type + (event.name ? ` / ${event.name}` : '')); cell(row, event.elapsedTime === null ? '—' : event.elapsedTime.toFixed(3));
    cell(row, event.charIndex ?? '—'); cell(row, event.charLength ?? '未知');
    cell(row, event.type === 'boundary' ? event.reportedRange?.valid ? event.reportedText ?? '只有起點（非文字範圍）' : '索引或長度無效' : event.error || event.reason || '—'); table.append(row);
  }
}
function saveObservation(quiet = false) {
  const run = selectedRun(); if (!run) return;
  run.observation = { heardLanguage: $('heard-language').value, synchronization: $('sync-result').value, sentenceStop: $('sentence-stop').value, note: $('observation-note').value.slice(0, 1000), savedAt: new Date().toISOString() };
  renderMethods(); persist(); if (!quiet) $('observation-status').textContent = storageError ? '已記錄於本次頁面，請匯出報告保存。' : '已保存，會包含在匯出報告。';
}
function setLanguage(language) {
  if (language === state.language) return;
  cancelActive('language-change');
  state.language = language;
  state.lastPreview = null;
  renderControls(); renderVoiceSelect(); persist();
  if (book.open && !chosenVoice()) status('未找到本機' + languageNames[language] + '聲線，請返回檢查聲線。', 'error');
  else status('已選擇' + languageNames[language] + '，' + (selectedSentence() ? '請點一句試聽。' : '請先輸入課文。'));
}
function applyText() {
  if (composing) return;
  const text = $('custom-text').value.slice(0, 2000);
  if (text === state.text) return;
  cancelActive('text-change');
  state.text = text;
  book.anchor = 0;
  if (!text.trim()) resetConsent();
  renderSentences();
  $('custom-message').textContent = storageError || (text.length === 2000 ? '已達 2000 字上限，請檢查文章結尾。' : '輸入時不會自動朗讀。');
  $('reading-status').textContent = '';
  $('speech-dot').className = 'speech-dot';
  $('speech-status').textContent = selectedSentence() ? '按 A、B 或 C 試聽，之後點字會沿用這個讀法。' : '先輸入課文，再試聽同一句。';
  schedulePersist();
}
function resetConsent() {
  $('allow-auto').checked = false;
  if (state.method === 'lang') state.method = 'both';
  if (state.active && needsConsent(state.active.run.method)) cancelActive('consent-revoked');
}

function updateNetwork() {
  $('network-status').textContent = navigator.onLine ? '裝置顯示已連線' : '離線使用中'; $('network-status').classList.toggle('offline', !navigator.onLine);
  $('display-mode').textContent = displayMode() === 'standalone' ? '主畫面 Web App' : '瀏覽器分頁';
}
function waitForActivation(worker) {
  return new Promise((resolve, reject) => {
    if (!worker) { reject(new Error('沒有可啟用的離線程式')); return; }
    const timer = setTimeout(() => finish(new Error('離線程式啟用逾時')), 20000);
    const changed = () => { if (worker.state === 'activated') finish(); else if (worker.state === 'redundant') finish(new Error('程式資源未能完整下載')); };
    const finish = (error) => { clearTimeout(timer); worker.removeEventListener('statechange', changed); error ? reject(error) : resolve(worker); };
    worker.addEventListener('statechange', changed); changed();
  });
}
function queryOffline(worker) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => { channel.port1.close(); reject(new Error('未收到離線準備結果，請連網重新載入')); }, 5000);
    channel.port1.onmessage = (event) => { clearTimeout(timer); channel.port1.close(); event.data?.ready ? resolve(event.data) : reject(new Error('離線檔案不完整')); };
    worker.postMessage({ type: 'OFFLINE_STATUS' }, [channel.port2]);
  });
}
async function setupOffline() {
  if (!window.isSecureContext || !('serviceWorker' in navigator)) { state.offline.message = '此網址不能準備離線程式；請用 HTTPS 的 GitHub Pages。'; $('offline-status').textContent = state.offline.message; return; }
  try {
    const registration = await navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' });
    const worker = await waitForActivation(registration.installing || registration.waiting || registration.active);
    const result = await queryOffline(worker); state.offline.version = result.version;
    state.offline.ready = true; state.offline.controlled = Boolean(navigator.serviceWorker.controller); state.offline.message = '網頁已儲存在本機，離線時也能打開及使用本機聲線。';
  } catch (error) { state.offline.message = `未能準備離線程式（${error.message}），請連網重新開啟。`; }
  $('offline-status').textContent = state.offline.message;
}
async function exportReport() {
  saveObservation(true); persist();
  const report = {
    schema: 'study-voice-lab-report-v1', appVersion: VERSION, exportedAt: new Date().toISOString(),
    notice: '逐漢字同步及聽感以每次 observation 的人工判斷為準。unobserved 代表未判斷。',
    environment: environment(), offlinePreparation: state.offline, voiceSnapshots: state.voiceSnapshots,
    runs: state.runs.map(({ clockStart, ...run }) => ({ ...run, boundarySummary: summarizeBoundaries(run.text, run.events.filter((event) => event.type === 'boundary')) })),
  };
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
  const filename = `ipad-voice-test-${new Date().toISOString().replaceAll(':', '-').slice(0, 19)}.json`;
  const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename; document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000);
  $('observation-status').textContent = '已產生 JSON 報告，包含測試文字及聲線資料。請在「檔案」中查看。';
}

$('lang-yue').addEventListener('click', () => setLanguage('yue'));
$('lang-cmn').addEventListener('click', () => setLanguage('cmn'));
$('refresh-voices').addEventListener('click', () => refreshVoices('manual'));
$('voice-select').addEventListener('change', () => {
  cancelActive('voice-change');
  state.lastPreview = null;
  const voice = chosenVoice();
  if (voice) state.preferredVoices[state.language] = voiceKey(voice);
  showVoiceLabel(); renderMethods(); persist(); status('已更新聲線，請點選短句試聽。');
});
$('rate').addEventListener('input', () => {
  cancelActive('rate-change');
  state.lastPreview = null;
  state.rate = Number($('rate').value);
  renderControls(); renderMethods(); schedulePersist();
  status('已調整速度，請重新點讀。');
});
for (const [id, delta] of [['font-down', -2], ['font-up', 2]]) $(id).addEventListener('click', () => {
  state.fontSize = Math.max(23, Math.min(43, state.fontSize + delta));
  renderControls(); measurePages(); schedulePersist();
});
for (const id of ['stop', 'stop-reading']) $(id).addEventListener('click', () => {
  cancelActive(); status('已停止。可點任何一句重新開始。'); persist();
});
for (const method of Object.keys(METHODS)) {
  $('test-' + method).addEventListener('click', () => speak(selectedSentence(), method, true));
}
for (const answer of Object.keys(HEARD)) {
  $('heard-' + answer).addEventListener('click', () => markHeard(answer));
}
$('allow-auto').addEventListener('change', () => {
  if (!autoAllowed()) {
    resetConsent();
    if (!state.active) status('已關閉自選聲線。點讀只會使用本機聲線。');
  }
  renderMethods();
});
const input = $('custom-text');
input.addEventListener('compositionstart', () => { composing = true; cancelActive('text-change'); });
input.addEventListener('compositionend', () => { composing = false; applyText(); });
input.addEventListener('input', (event) => {
  if (event.isComposing || composing) { cancelActive('text-change'); return; }
  applyText();
});
input.addEventListener('change', () => { applyText(); persist(); });
$('apply-text').addEventListener('click', () => {
  input.blur?.();
  applyText(); persist();
  setReaderOpen(true);
});
$('exit-reading').addEventListener('click', () => setReaderOpen(false));
$('show-clauses').addEventListener('change', updateLayout);
$('reader-language').addEventListener('click', () => setLanguage(state.language === 'yue' ? 'cmn' : 'yue'));
$('page-back').addEventListener('click', () => turnPage(-1));
$('page-next').addEventListener('click', () => turnPage(1));
window.addEventListener('keydown', (event) => {
  if (!book.open || event.altKey || event.metaKey || event.ctrlKey) return;
  if (event.key === 'Escape') setReaderOpen(false);
  else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    event.preventDefault();
    turnPage(event.key === 'ArrowRight' ? 1 : -1);
  }
});
window.addEventListener('resize', measurePages);
if (window.ResizeObserver) new ResizeObserver(measurePages).observe(reader);
document.fonts?.ready.then(measurePages);
$('diagnostics').addEventListener('toggle', renderResults);
$('details-results').addEventListener('toggle', renderResults);
$('run-select').addEventListener('change', () => { state.selectedRunId = $('run-select').value; fillObservation(); renderResults(); });
$('save-observation').addEventListener('click', () => saveObservation());
for (const id of ['heard-language', 'sync-result', 'sentence-stop']) $(id).addEventListener('change', () => saveObservation(true));
$('observation-note').addEventListener('input', () => saveObservation(true));
$('export-report').addEventListener('click', exportReport);
for (const [id, field] of [['device-model', 'model'], ['os-version', 'osVersion']]) { $(id).value = state.device[field] || ''; $(id).addEventListener('input', () => { state.device[field] = $(id).value.slice(0, 120); schedulePersist(); }); }
reader.addEventListener('pointerdown', (event) => {
  if (event.isPrimary === false) { pointer = null; suppressNextClick = true; return; }
  suppressNextClick = false;
  pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
});
reader.addEventListener('pointermove', (event) => {
  if (pointer?.id === event.pointerId && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 12) pointer.moved = true;
});
reader.addEventListener('pointerup', (event) => {
  if (!pointer || pointer.id !== event.pointerId) return;
  const dx = event.clientX - pointer.x;
  const dy = event.clientY - pointer.y;
  suppressNextClick = pointer.moved || Math.hypot(dx, dy) > 12;
  pointer = null;
  if (book.open && Math.abs(dx) > 42 && Math.abs(dx) > 1.4 * Math.abs(dy)) turnPage(dx < 0 ? 1 : -1);
});
reader.addEventListener('pointercancel', () => { pointer = null; suppressNextClick = true; });
window.addEventListener('online', updateNetwork); window.addEventListener('offline', updateNetwork);
window.addEventListener('pagehide', () => {
  cancelActive('page-hide'); resetConsent(); renderMethods(); persist();
});
navigator.serviceWorker?.addEventListener('controllerchange', () => { state.offline.controlled = Boolean(navigator.serviceWorker.controller); });

resetConsent();
$('show-clauses').checked = false;
input.value = state.text;
renderControls(); renderSentences(); updateNetwork(); state.selectedRunId = state.runs.at(-1)?.id || null; renderRunSelect(); fillObservation(); renderResults();
$('environment-info').textContent = '此頁不會用瀏覽器字串推斷完整系統版本。請手動填寫；報告另附瀏覽器、螢幕及開啟方式。';
if (!supported) {
  $('support-warning').hidden = false; $('support-warning').textContent = '這個瀏覽器沒有提供所需的語音介面，請在 iPad Safari 開啟。';
  $('voice-select').replaceChildren(new Option('沒有語音介面', '')); $('voice-select').disabled = true; $('refresh-voices').disabled = true; status('此瀏覽器不支援語音測試。', 'error');
} else { synth.addEventListener('voiceschanged', () => refreshVoices('voiceschanged')); refreshVoices('initial'); }
if (supported && selectedSentence()) status('點選短句，或按 A、B、C 比較同一句。');
if (!storageError) persist();
setupOffline();
