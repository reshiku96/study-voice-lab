import { splitSentences, graphemes, classifyVoice, getBoundaryRange, summarizeBoundaries } from './speech-utils.js';

const VERSION = '0.1.0';
const STORAGE_KEY = 'study-voice-lab-v1';
const MAX_RUNS = 60;
const MAX_EVENTS = 500;
const SAMPLE_TEXT = [
  '早上，小晴打開窗戶，看見一隻小鳥停在樹枝上。',
  '我哋今日喺屋企睇書，遇到唔識嘅字就點一下。',
  '星期六下午3點，妹妹帶了2本書和一個Apple去公園。',
  '花園裡有𠮷字、笑臉😊，還有一朵紫色的小花！',
].join(String.fromCharCode(10));
const $ = (id) => document.getElementById(id);
const synth = window.speechSynthesis;
const supported = Boolean(synth && window.SpeechSynthesisUtterance);
const languageNames = { yue: '廣東話', cmn: '普通話' };
const emptyObservation = () => ({ heardLanguage: 'unobserved', synchronization: 'unobserved', sentenceStop: 'unobserved', note: '' });
let storageError = '';
let saved = {};
try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; }
catch { storageError = '未能讀取之前的紀錄，本次仍可測試；請完成後匯出。'; }
const state = {
  language: saved.language === 'cmn' ? 'cmn' : 'yue',
  rate: [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1].includes(saved.rate) ? saved.rate : 0.8,
  fontSize: Number.isFinite(saved.fontSize) ? Math.max(23, Math.min(43, saved.fontSize)) : 29,
  preferredVoices: saved.preferredVoices || {},
  text: typeof saved.text === 'string' && saved.text.trim() ? saved.text.slice(0, 2000) : SAMPLE_TEXT,
  device: saved.device || { model: '', osVersion: '' },
  runs: Array.isArray(saved.runs) ? saved.runs.slice(-MAX_RUNS) : [],
  voiceSnapshots: Array.isArray(saved.voiceSnapshots) ? saved.voiceSnapshots.slice(-15) : [],
  voices: [], sentences: [], active: null, selectedRunId: null,
  offline: { ready: false, controlled: false, message: '尚未檢查' },
};
let persistTimer;
let framePending = false;
let highlighted = [];
let cursor = null;
let pointer = null;
let suppressNextClick = false;

function persist() {
  clearTimeout(persistTimer);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      language: state.language, rate: state.rate, fontSize: state.fontSize,
      preferredVoices: state.preferredVoices, text: state.text, device: state.device,
      runs: state.runs, voiceSnapshots: state.voiceSnapshots,
    }));
    storageError = '';
  } catch { storageError = '裝置未能保存紀錄（可能空間不足或儲存被限制）。請匯出本次報告。'; }
  $('storage-status').textContent = storageError || `紀錄保存在這個開啟方式的本機儲存，最多保留最近 ${MAX_RUNS} 次朗讀；重要結果請匯出。`;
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
function refreshVoices(reason = 'manual') {
  if (!supported) return;
  state.voices = synth.getVoices();
  state.voiceSnapshots.push({ ...context(), reason, voices: state.voices.map(voiceData) });
  state.voiceSnapshots = state.voiceSnapshots.slice(-15);
  renderVoiceSelect(); renderVoiceTable(); schedulePersist();
}
function renderVoiceSelect() {
  const candidates = state.voices.filter((voice) => voice.localService === true && classifyVoice(voice) === state.language);
  const select = $('voice-select'); select.replaceChildren();
  for (const voice of candidates) {
    const option = document.createElement('option'); option.value = voiceKey(voice); option.textContent = `${voice.name} · ${voice.lang}`; select.append(option);
  }
  const preferred = state.preferredVoices[state.language];
  if (candidates.some((voice) => voiceKey(voice) === preferred)) select.value = preferred;
  if (!candidates.length) { const option = document.createElement('option'); option.value = ''; option.textContent = `未找到本機${languageNames[state.language]}聲線`; select.append(option); }
  select.disabled = !candidates.length;
  const selected = chosenVoice();
  if (selected) state.preferredVoices[state.language] = voiceKey(selected);
  $('voice-help').textContent = selected
    ? `本機聲線 · ${selected.lang}${selected.lang.toLowerCase() === 'zh' ? '（語言標記未細分，請實際聽辨）' : ''}。離線可用與否仍需斷網試讀。`
    : '請先在 iPad 設定下載聲音，再按「重新取得聲線」。系統已下載，不代表 Safari 一定會提供；本頁不會改用雲端。';
}
function cell(row, text) { const td = document.createElement('td'); td.textContent = text; row.append(td); }
function renderVoiceTable() {
  const body = $('voice-table'); body.replaceChildren();
  if (!state.voices.length) { const row = document.createElement('tr'); const td = document.createElement('td'); td.colSpan = 3; td.textContent = '瀏覽器尚未提供聲線；可稍候再重新取得。'; row.append(td); body.append(row); }
  for (const voice of state.voices) {
    const row = document.createElement('tr'); cell(row, voice.name); cell(row, voice.lang); cell(row, voice.localService === true ? '本機' : '遠端／未確認（不使用）'); body.append(row);
  }
  const local = state.voices.filter((voice) => voice.localService === true).length;
  $('voice-count').textContent = `共 ${state.voices.length} 條聲線，${local} 條標示為本機。完整 URI 及每次清單快照會寫入匯出報告。`;
}
function renderControls() {
  for (const language of ['yue', 'cmn']) $('lang-' + language).setAttribute('aria-pressed', String(language === state.language));
  $('rate').value = state.rate; $('rate-value').textContent = `${state.rate.toFixed(1)}×`;
  document.documentElement.style.setProperty('--reader-size', `${state.fontSize}px`);
  $('font-down').disabled = state.fontSize <= 23; $('font-up').disabled = state.fontSize >= 43;
}
function renderSentences() {
  state.sentences = splitSentences(state.text); const container = $('sentences'); container.replaceChildren();
  state.sentences.forEach((sentence, index) => {
    const row = document.createElement('div'); row.className = 'sentence-row';
    const number = document.createElement('span'); number.className = 'sentence-number'; number.textContent = String(index + 1).padStart(2, '0'); number.setAttribute('aria-hidden', 'true');
    const paragraph = document.createElement('p'); paragraph.className = 'sentence'; paragraph.dataset.sentence = sentence.id; paragraph.tabIndex = 0; paragraph.setAttribute('role', 'button'); paragraph.setAttribute('aria-label', `朗讀第 ${index + 1} 句：${sentence.text}`);
    for (const character of graphemes(sentence.text)) {
      const span = document.createElement('span'); span.className = 'character'; span.dataset.start = character.start; span.dataset.end = character.end; span.textContent = character.text; span.setAttribute('aria-hidden', 'true'); paragraph.append(span);
    }
    paragraph.addEventListener('click', () => { if (suppressNextClick) { suppressNextClick = false; return; } if (window.getSelection()?.toString()) return; speak(sentence); });
    paragraph.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); speak(sentence); } });
    row.append(number, paragraph); container.append(row);
  });
  $('custom-text').value = state.text;
}
function status(message, kind = '') { $('speech-status').textContent = message; $('speech-dot').className = `speech-dot ${kind}`; }
function clearHighlight() {
  for (const element of highlighted) element.classList.remove('reported', 'partial'); highlighted = []; cursor?.classList.remove('cursor'); cursor = null;
}
function removeSpeaking() { clearHighlight(); document.querySelectorAll('.sentence.speaking').forEach((element) => element.classList.remove('speaking')); }
function renderBoundary(sentenceId, text, event) {
  clearHighlight(); const range = getBoundaryRange(text, event); if (!range.valid) return;
  const paragraph = document.querySelector(`[data-sentence="${sentenceId}"]`);
  for (const element of paragraph?.querySelectorAll('.character') || []) {
    const start = Number(element.dataset.start); const end = Number(element.dataset.end);
    if (range.knownLength && start < range.end && end > range.start) { element.classList.add(start >= range.start && end <= range.end ? 'reported' : 'partial'); highlighted.push(element); }
    else if (!range.knownLength && start <= range.start && end > range.start) { element.classList.add('cursor'); cursor = element; }
  }
}
function addEvent(run, type, event = {}, extra = {}) {
  if (run.events.length >= MAX_EVENTS && type === 'boundary') { run.eventsTruncated = true; run.droppedBoundaryEvents = (run.droppedBoundaryEvents || 0) + 1; scheduleResults(); schedulePersist(); return; }
  const entry = {
    type, timestamp: new Date().toISOString(), wallElapsedMs: Math.round(performance.now() - run.clockStart),
    name: typeof event.name === 'string' ? event.name : null,
    charIndex: Number.isFinite(event.charIndex) ? event.charIndex : null,
    charLength: Number.isFinite(event.charLength) ? event.charLength : null,
    elapsedTime: Number.isFinite(event.elapsedTime) ? event.elapsedTime : null, ...extra,
  };
  if (entry.charLength === null) delete entry.charLength;
  if (type === 'boundary') {
    const range = getBoundaryRange(run.text, entry); entry.reportedRange = range; entry.reportedText = range.valid && range.knownLength ? run.text.slice(range.start, range.end) : null;
    entry.partialGrapheme = range.valid && range.knownLength && graphemes(run.text).some((character) => (character.start < range.start && character.end > range.start) || (character.start < range.end && character.end > range.end));
  }
  run.events.push(entry); scheduleResults(); schedulePersist();
}
function cancelActive(reason = 'manual-stop') {
  const current = state.active; if (!current) return; state.active = null; clearTimeout(current.timer);
  current.run.status = 'cancelled'; current.run.endedAt = new Date().toISOString(); addEvent(current.run, 'cancel-request', {}, { reason });
  synth.cancel(); removeSpeaking(); $('stop').disabled = true; renderRunSelect();
}
function speak(sentence) {
  if (!supported) return;
  const voice = chosenVoice();
  if (!voice) { status(`未找到可用的本機${languageNames[state.language]}聲線，請先設定及重新取得。`, 'error'); return; }
  cancelActive('switch-sentence');
  const run = {
    id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    ...context(), sentenceId: sentence.id, text: sentence.text, language: state.language, voice: voiceData(voice),
    rate: state.rate, status: 'requested', clockStart: performance.now(), events: [], observation: emptyObservation(), environment: environment(),
  };
  state.runs.push(run); state.runs = state.runs.slice(-MAX_RUNS); state.selectedRunId = run.id;
  const utterance = new SpeechSynthesisUtterance(sentence.text);
  utterance.voice = voice; utterance.lang = voice.lang; utterance.rate = state.rate; utterance.pitch = 1; utterance.volume = 1;
  const current = { run, utterance, timer: null }; state.active = current;
  const isCurrent = () => state.active === current; addEvent(run, 'request');
  utterance.onstart = (event) => {
    if (!isCurrent()) return; clearTimeout(current.timer); run.status = 'speaking'; addEvent(run, 'start', event); status(`正在用${languageNames[run.language]}讀這一句…`, 'active');
  };
  utterance.onboundary = (event) => { if (!isCurrent()) return; addEvent(run, 'boundary', event); renderBoundary(sentence.id, sentence.text, event); };
  utterance.onend = (event) => {
    if (!isCurrent()) return; clearTimeout(current.timer); addEvent(run, 'end', event); run.status = 'ended'; run.endedAt = new Date().toISOString(); state.active = null;
    $('stop').disabled = true; removeSpeaking(); const count = run.events.filter((entry) => entry.type === 'boundary').length;
    status(count ? '這一句讀完了。請判斷高亮是否真的跟聲，再保存觀察。' : '這一句已結束，但沒有位置回報。請記錄聽感；逐字高亮尚未通過。');
    renderRunSelect(); renderResults(); persist();
  };
  utterance.onerror = (event) => {
    if (!isCurrent()) return; clearTimeout(current.timer); addEvent(run, 'error', event, { error: event.error || 'unknown' });
    run.status = 'error'; run.endedAt = new Date().toISOString(); state.active = null; $('stop').disabled = true; removeSpeaking();
    status(`朗讀未成功：${event.error || 'unknown'}。請檢查聲線、音量及網絡狀態後再試。`, 'error'); renderRunSelect(); renderResults(); persist();
  };
  document.querySelector(`[data-sentence="${sentence.id}"]`)?.classList.add('speaking'); $('stop').disabled = false;
  status('已送出朗讀要求，等待本機聲音開始…', 'active'); renderRunSelect(); fillObservation(); renderResults();
  current.timer = setTimeout(() => {
    if (isCurrent() && run.status === 'requested') { addEvent(run, 'start-timeout'); status('8 秒內未收到開始事件。若沒有聲音，請停止後重新選擇聲線再試。', 'error'); }
  }, 8000);
  // Preserve Safari user activation: no timers or awaits before speak.
  try { synth.speak(utterance); } catch (error) { utterance.onerror({ error: error.message || 'speak-threw' }); }
}
function selectedRun() { return state.runs.find((run) => run.id === state.selectedRunId) || null; }
function renderRunSelect() {
  const select = $('run-select'); select.replaceChildren();
  if (!state.runs.length) { const option = document.createElement('option'); option.value = ''; option.textContent = '尚無紀錄'; select.append(option); }
  for (const run of [...state.runs].reverse()) {
    const option = document.createElement('option'); option.value = run.id;
    const time = new Date(run.timestamp).toLocaleTimeString('zh-HK', { hour12: false });
    const statuses = { requested: '等待', speaking: '朗讀中', ended: '已結束', cancelled: '已中止', error: '出錯' };
    option.textContent = `${time} · ${languageNames[run.language]} ${run.rate}× · ${statuses[run.status] || '未完成'} · ${run.text.slice(0, 12)}`; select.append(option);
  }
  if (state.selectedRunId) select.value = state.selectedRunId; $('save-observation').disabled = !selectedRun();
}
function fillObservation() {
  const observation = selectedRun()?.observation || emptyObservation();
  $('heard-language').value = observation.heardLanguage; $('sync-result').value = observation.synchronization; $('sentence-stop').value = observation.sentenceStop; $('observation-note').value = observation.note;
  $('observation-status').textContent = observation.savedAt ? '這次觀察已保存。' : '';
}
function scheduleResults() { if (framePending) return; framePending = true; requestAnimationFrame(() => { framePending = false; renderResults(); }); }
function renderResults() {
  const run = selectedRun(); const events = run?.events.filter((entry) => entry.type === 'boundary') || []; const summary = run ? summarizeBoundaries(run.text, events) : null;
  $('metric-events').textContent = summary ? summary.count + (run.droppedBoundaryEvents || 0) : '—'; $('metric-single').textContent = summary?.singleHanRanges ?? '—';
  $('metric-multi').textContent = summary?.multiCharacterRanges ?? '—'; $('metric-unknown').textContent = summary?.unknownLengths ?? '—';
  if (run) {
    const invalid = summary.count - summary.knownRanges - summary.unknownLengths;
    const partial = events.filter((entry) => entry.partialGrapheme).length;
    $('boundary-summary').textContent = summary.count
      ? `系統回報 ${summary.count} 次位置，其中 ${summary.knownRanges} 次有明確長度、${summary.unknownLengths} 次只有起點${invalid ? `、${invalid} 次索引無效` : ''}。這是事件統計，尚不能自動判定逐字同步通過。`
      : run.status === 'ended' ? '朗讀已結束，但沒有收到 boundary 位置事件；這次無法證明逐字高亮可行。' : '等待語音位置事件；若沒有回報，不會自行模擬高亮。';
    if (partial) $('boundary-summary').textContent += ` 注意：${partial} 次範圍切開了完整字元，已用紅色框線標記，不能當作完整字高亮。`;
    if (run.eventsTruncated) $('boundary-summary').textContent += ` 紀錄已達上限，另有 ${run.droppedBoundaryEvents || 0} 次位置事件未保存，資料不完整；請縮短測試文字重試。`;
  }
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
  persist(); if (!quiet) $('observation-status').textContent = storageError ? '已記錄於本次頁面，請匯出報告保存。' : '已保存，會包含在匯出報告。';
}
function setLanguage(language) {
  if (language === state.language) return; cancelActive('language-change'); state.language = language; renderControls(); renderVoiceSelect(); persist(); status(`已切換${languageNames[language]}，請點一句測試。`);
}
function applyText(text) {
  if (!text.trim()) { $('custom-message').textContent = '請先輸入文字。'; return; }
  cancelActive('text-change'); state.text = text.slice(0, 2000); renderSentences(); persist(); $('custom-message').textContent = '已換成這段文字，請點字試讀。'; status('課文已更新，等待點讀。');
}
function updateNetwork() {
  $('network-status').textContent = navigator.onLine ? '裝置顯示已連線' : '裝置顯示離線'; $('network-status').classList.toggle('offline', !navigator.onLine);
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
    state.offline.ready = true; state.offline.controlled = Boolean(navigator.serviceWorker.controller); state.offline.message = '離線程式已準備好；本機語音仍需斷網試讀。';
  } catch (error) { state.offline.message = `未能準備離線程式（${error.message}），請連網重新開啟。`; }
  $('offline-status').textContent = state.offline.message;
}
async function exportReport() {
  saveObservation(true); persist();
  const report = {
    schema: 'study-voice-lab-report-v1', appVersion: VERSION, exportedAt: new Date().toISOString(),
    notice: '事件統計不是同步通過證明。逐漢字同步及聽感以每次 observation 的人工判斷為準；unobserved 代表未判斷。',
    environment: environment(), offlinePreparation: state.offline, voiceSnapshots: state.voiceSnapshots,
    runs: state.runs.map(({ clockStart, ...run }) => ({ ...run, boundarySummary: summarizeBoundaries(run.text, run.events.filter((event) => event.type === 'boundary')) })),
  };
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
  const filename = `ipad-voice-test-${new Date().toISOString().replaceAll(':', '-').slice(0, 19)}.json`;
  const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename; document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000);
  $('observation-status').textContent = '已產生 JSON 報告；請在下載項目／「檔案」中保存。報告包含測試文字及聲線資料。';
}

$('lang-yue').addEventListener('click', () => setLanguage('yue'));
$('lang-cmn').addEventListener('click', () => setLanguage('cmn'));
$('refresh-voices').addEventListener('click', () => refreshVoices('manual'));
$('voice-select').addEventListener('change', () => { cancelActive('voice-change'); const voice = chosenVoice(); if (voice) state.preferredVoices[state.language] = voiceKey(voice); persist(); status('聲線已更新，請點一句測試。'); });
$('rate').addEventListener('input', () => { cancelActive('rate-change'); state.rate = Number($('rate').value); renderControls(); schedulePersist(); });
for (const [id, delta] of [['font-down', -2], ['font-up', 2]]) $(id).addEventListener('click', () => { state.fontSize = Math.max(23, Math.min(43, state.fontSize + delta)); renderControls(); schedulePersist(); });
$('stop').addEventListener('click', () => { cancelActive('manual-stop'); status('已停止。可點任何一句重新開始。'); persist(); });
$('apply-text').addEventListener('click', () => applyText($('custom-text').value));
$('restore-text').addEventListener('click', () => applyText(SAMPLE_TEXT));
$('run-select').addEventListener('change', () => { state.selectedRunId = $('run-select').value; fillObservation(); renderResults(); });
$('save-observation').addEventListener('click', () => saveObservation());
for (const id of ['heard-language', 'sync-result', 'sentence-stop']) $(id).addEventListener('change', () => saveObservation(true));
$('observation-note').addEventListener('input', () => saveObservation(true));
$('export-report').addEventListener('click', exportReport);
for (const [id, field] of [['device-model', 'model'], ['os-version', 'osVersion']]) { $(id).value = state.device[field] || ''; $(id).addEventListener('input', () => { state.device[field] = $(id).value.slice(0, 120); schedulePersist(); }); }
$('sentences').addEventListener('pointerdown', (event) => { suppressNextClick = false; pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false }; });
$('sentences').addEventListener('pointermove', (event) => { if (pointer?.id === event.pointerId && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 12) pointer.moved = true; });
$('sentences').addEventListener('pointerup', (event) => { if (pointer?.id === event.pointerId) suppressNextClick = pointer.moved || Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 12; pointer = null; });
$('sentences').addEventListener('pointercancel', () => { pointer = null; suppressNextClick = true; });
window.addEventListener('online', updateNetwork); window.addEventListener('offline', updateNetwork);
window.addEventListener('pagehide', () => { cancelActive('page-hide'); persist(); });
navigator.serviceWorker?.addEventListener('controllerchange', () => { state.offline.controlled = Boolean(navigator.serviceWorker.controller); });

renderControls(); renderSentences(); updateNetwork(); state.selectedRunId = state.runs.at(-1)?.id || null; renderRunSelect(); fillObservation(); renderResults();
$('environment-info').textContent = '此頁不會用瀏覽器字串推斷完整系統版本。請手動填寫；報告另附瀏覽器、螢幕及開啟方式。';
if (!supported) {
  $('support-warning').hidden = false; $('support-warning').textContent = '這個瀏覽器沒有提供所需的語音介面，請在 iPad Safari 開啟。';
  $('voice-select').replaceChildren(new Option('沒有語音介面', '')); $('voice-select').disabled = true; $('refresh-voices').disabled = true; status('此瀏覽器不支援語音測試。', 'error');
} else { synth.addEventListener('voiceschanged', () => refreshVoices('voiceschanged')); refreshVoices('initial'); }
persist(); setupOffline();
