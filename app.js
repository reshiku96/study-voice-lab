import { LibraryStore } from './storage.js';
import { ReaderController, localVoices, chooseLocalVoice, voiceKey } from './reader.js';
import { splitSentences } from './speech-utils.js';
import { FamilySync, isManagerLocation } from './family-sync.js';
import { CloudSync } from './cloud-sync.js';
import { CLOUD_ENABLED } from './cloud-config.js';
import { normalizeLessonText } from './text-normalization.js';
import { pairingQRCode } from './qr-code.js';

export const characters = Object.freeze(['pebble', 'dandy', 'astro', 'sprout', 'shelly', 'vee']);
export function shelfSlice(books, requestedPage = 0) {
  const count = Math.max(1, Math.ceil(books.length / 3));
  const page = Math.max(0, Math.min(count - 1, Math.floor(Number(requestedPage) || 0)));
  return { page, count, books: books.slice(page * 3, page * 3 + 3) };
}
export function editorChanged(original, current) {
  return ['title', 'text', 'character'].some((key) => original[key] !== current[key]);
}
export function readingPreferences(settings) {
  return { ...settings, fontSize: Math.max(23, Math.min(43, settings.fontSize)), rate: Math.max(0.5, Math.min(1.1, settings.rate)) };
}
export function decodeTextFile(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('這個 TXT 不是 UTF-8 編碼，請以 UTF-8 儲存後再匯入。現有輸入已保留。'); }
}
export function backupFilename(date = new Date()) {
  const part = (value) => String(value).padStart(2, '0');
  return `點讀書架-${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())}-${part(date.getHours())}${part(date.getMinutes())}${part(date.getSeconds())}.json`;
}

export async function startApp(document, environment = window, dependencies = {}) {
  const $ = (id) => document.getElementById(id);
  const Store = dependencies.LibraryStore || LibraryStore;
  const Reader = dependencies.ReaderController || ReaderController;
  const managerMode = isManagerLocation(environment.location);
  const cloudMode = !managerMode && Boolean(CLOUD_ENABLED || dependencies.CloudSync);
  const store = new Store({ indexedDB: environment.indexedDB, ...(managerMode ? { databaseName: 'study-reading-manager' } : {}) });
  let books = [], prefs, shelfPage = 0, editing = false, view = cloudMode ? 'login' : 'shelf';
  let editorId = null, chosenCharacter = 'dandy', originalEditor = null, currentReaderId = null;
  let editorCloudVersion, editorLocalRevision;
  let positionQueue = Promise.resolve(), settingsQueue = Promise.resolve(), messageTimer;
  let registration, updateReady = false, voiceTimer, syncTimer, destroyed = false;
  let savingEditor = false, navigationVersion = 0, editorVersion = 0;
  let normalizationOriginal = null, family, publishing = false, checkingEditor = false, familyStarting = managerMode || cloudMode;
  let trashRenderVersion = 0, restoringDeleted = false;
  let authenticating = false, changingPassword = false, authLoading = cloudMode, resumeView = null;
  const authenticationLocked = () => cloudMode && (familyStarting || authLoading || !family?.state.connected || family.state.loginRequired);
  const managementLocked = () => (managerMode && (familyStarting || publishing || family?.state.busy)) || authenticationLocked();
  const canEditBook = (book) => cloudMode ? (family?.canEdit?.(book) ?? !book.familyId) : !book.familyId;
  const message = (text, error = false) => {
    const box = $('app-message');
    environment.clearTimeout(messageTimer);
    box.textContent = text;
    box.classList.toggle('error', error);
    box.hidden = false;
    messageTimer = environment.setTimeout(() => { box.hidden = true; }, error ? 12000 : 5500);
  };
  const report = (error) => message(error?.message || '操作未能完成，原有資料已保留，請再試。', true);
  const bind = (id, type, callback) => $(id).addEventListener(type, (event) => {
    try { Promise.resolve(callback(event)).catch(report); } catch (error) { report(error); }
  });
  const confirmation = (title, description, action = '確定') => new Promise((resolve) => {
    const dialog = $('confirm-dialog');
    // A late file read must not replace a decision already on screen.
    if (dialog.open || $('normalization-dialog').open) { resolve(false); return; }
    $('confirm-title').textContent = title;
    $('confirm-description').textContent = description;
    $('confirm-accept').textContent = action;
    dialog.returnValue = 'cancel';
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true });
    dialog.showModal();
  });
  const editorValue = () => ({ title: $('book-title').value, text: $('book-text').value, character: chosenCharacter, originalText: normalizationOriginal });
  const dirty = () => (view === 'editor' || resumeView === 'editor') && originalEditor && editorChanged(originalEditor, editorValue());
  const svg = (name, className = '') => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    node.setAttribute('viewBox', '0 0 180 180');
    node.setAttribute('aria-hidden', 'true');
    if (className) node.setAttribute('class', className);
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', './characters.svg#ss-' + name);
    node.append(use);
    return node;
  };
  const reader = new Reader($('reader-view'), {
    environment,
    onPosition(anchor) {
      const id = currentReaderId;
      if (!id) return;
      const cached = books.find((book) => book.id === id);
      if (cached) { cached.anchor = anchor; cached.lastReadAt = Date.now(); }
      const expectedText = cached?.text;
      positionQueue = positionQueue.then(() => store.savePosition(id, anchor, expectedText)).catch(report);
    },
    onStatus(text, state) {
      $('reader-status').textContent = text;
      $('reader-pages').textContent = `${state.page + 1} / ${state.count}`;
      $('page-prev').disabled = state.page <= 0;
      $('page-next').disabled = state.page >= state.count - 1;
      $('stop-reading').disabled = !state.speaking;
    },
  });
  function renderLogin() {
    const loading = familyStarting || authLoading;
    $('login-loading').hidden = !loading;
    $('login-form').hidden = loading;
    $('login-password').disabled = loading || authenticating;
    $('login-submit').disabled = loading || authenticating;
    $('login-view').setAttribute('aria-busy', String(loading));
  }
  function requireLogin() {
    if (!cloudMode) return;
    if (view === 'editor') resumeView = 'editor';
    for (const id of ['confirm-dialog', 'normalization-dialog']) if ($(id).open) $(id).close('cancel');
    $('app-message').hidden = true;
    showView('login');
    renderLogin();
  }
  function showAuthenticatedView() {
    if (authenticationLocked()) { requireLogin(); return; }
    const next = resumeView === 'editor' ? 'editor' : 'shelf';
    resumeView = null;
    showView(next);
    if (next === 'editor') $('book-text').focus({ preventScroll: true });
  }
  function renderFamily(state = family?.state) {
    if (!state) return;
    const manager = state.mode === 'manager';
    const cloud = state.mode === 'cloud';
    $('manager-panel').hidden = !manager;
    $('family-settings').hidden = manager || cloud;
    $('password-settings').hidden = !cloud || !state.connected || state.loginRequired;
    $('cloud-status').textContent = state.status;
    if (cloud) $('open-settings').disabled = authenticationLocked();
    $('manager-status').textContent = state.status;
    $('family-status').textContent = state.status;
    $('cloud-trash').hidden = !cloud || !state.connected;
    if (cloud) {
      $('backup-description').textContent = '備份會保留這部裝置的課文及閱讀設定。尚未更新到家庭書架的內容請定期備份，清除網站資料可能令它們遺失。';
      if (!state.connected) {
        trashRenderVersion += 1; $('cloud-trash-list').replaceChildren();
      }
      $('logout').disabled = authenticating || changingPassword || state.busy;
      $('change-password').disabled = authenticating || changingPassword || state.busy;
      if (state.loginRequired) requireLogin();
    }
    $('publish-family').disabled = !state.connected || state.busy || state.conflict || publishing;
    $('show-pairing').disabled = !state.pairingURL;
    $('reload-family').disabled = familyStarting || state.busy || publishing;
    if (manager || cloud) {
      for (const id of ['edit-library', 'add-first', 'add-book', 'restore-backup']) $(id).disabled = managementLocked();
    }
    if (manager && state.pairingURL && $('pairing-url').value !== state.pairingURL) {
      $('pairing-url').value = state.pairingURL;
      $('pairing-qr').src = pairingQRCode(state.pairingURL);
    }
    $('connect-family-form').hidden = state.connected || cloud;
    $('connect-family').disabled = state.busy;
    $('sync-family').hidden = !state.connected || manager || cloud;
    $('sync-family').disabled = state.busy;
    $('shelf-sync').hidden = !state.connected || manager || cloud;
    $('shelf-sync').disabled = state.busy;
    $('disconnect-family').hidden = !state.connected || manager || cloud;
    $('disconnect-family').disabled = state.busy;
    $('shelf-storage-note').textContent = manager
      ? '這裏儲存的是電腦草稿。完成整理後，按「發布到 iPad」。'
      : cloud ? (state.offline || state.stale ? state.status : state.pending ? '有課文等待更新，請保持這部裝置連網。' : state.connected ? '全家共用同一個書架，已下載課文可離線閱讀。' : '登入後，便可與家人共用課文。')
        : state.connected ? '家庭課文會從電腦更新，已下載的課文可離線閱讀。' : '課文保存在這部裝置，記得定期備份。';
  }
  const Sync = cloudMode ? (dependencies.CloudSync || CloudSync) : (dependencies.FamilySync || FamilySync);
  if (dependencies.CloudSync || dependencies.FamilySync || typeof environment.fetch === 'function') family = new Sync({
    environment, store, onStatus: renderFamily,
    async onLibrary() {
      if (destroyed) return;
      await positionQueue;
      if (view === 'reader') {
        const navigation = navigationVersion, readingId = currentReaderId;
        const before = books.find((book) => book.id === currentReaderId);
        const after = await store.getBook(readingId);
        if (view === 'reader' && navigation === navigationVersion && readingId === currentReaderId && (!after || before?.text !== after.text)) {
          currentReaderId = null; reader.close(); showView('shelf');
          message('家庭課文已更新，請重新選擇課文繼續閱讀。');
        }
      }
      await reloadLibrary(); renderShelf();
      if (cloudMode && view === 'settings') await renderDeleted();
    },
  });
  async function changedDraft() { if (managerMode && family) await family.markDraft(await store.listBooks()); }
  async function renderDeleted() {
    if (!cloudMode || !family?.state.connected || !family.listDeleted) return;
    const version = ++trashRenderVersion, familyId = family.state.id;
    const entries = await family.listDeleted();
    if (version !== trashRenderVersion || !family.state.connected || familyId !== family.state.id) return;
    $('cloud-trash-empty').hidden = entries.length > 0;
    $('cloud-trash-list').replaceChildren(...entries.map((entry) => {
      const row = document.createElement('div'); row.className = 'deleted-lesson';
      const title = document.createElement('span'); title.textContent = entry.book.title;
      const restore = document.createElement('button'); restore.className = 'ctrl small'; restore.textContent = '還原';
      restore.setAttribute('aria-label', '還原 ' + entry.book.title); restore.disabled = restoringDeleted;
      restore.addEventListener('click', async () => {
        if (restoringDeleted || !family.state.connected) return;
        restoringDeleted = true; restore.disabled = true;
        try {
          await family.restoreDeleted(entry.trashId);
          await reloadLibrary(); renderShelf(); await renderDeleted();
          message(family.state.pending ? '課文已還原到這部裝置，連網後會自動更新家庭書架。' : '課文已還原到家庭書架。');
        } catch (error) { report(error); }
        finally { restoringDeleted = false; renderDeleted().catch(report); }
      });
      row.append(title, restore); return row;
    }));
  }
  async function checkText(forSave = false) {
    const version = editorVersion, text = $('book-text').value;
    const preview = normalizeLessonText(text);
    if (!preview.changes.length) { $('normalization-note').textContent = '未找到這個版本可整理的字元，原文已保留。'; return true; }
    const dialog = $('normalization-dialog');
    if (dialog.open || $('confirm-dialog').open) return false;
    $('normalization-changes').replaceChildren(...preview.changes.map((change) => {
      const item = document.createElement('li');
      item.textContent = change.kind === 'nfc' ? '統一 Unicode 等價字元' : `${change.before} → ${change.after}（${change.count} 處）`;
      return item;
    }));
    dialog.returnValue = 'cancel';
    const choice = await new Promise((resolve) => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true }); dialog.showModal();
    });
    if (view !== 'editor' || editorVersion !== version || $('book-text').value !== text) return false;
    if (choice === 'apply') {
      normalizationOriginal ??= text;
      $('book-text').value = preview.normalized;
      $('restore-original').hidden = false;
      $('normalization-note').textContent = '已採用整理。原文會隨課文保存，隨時可以還原。';
      return true;
    }
    if (choice === 'keep') $('normalization-note').textContent = '已保留原樣。';
    return forSave && choice === 'keep';
  }
  function showView(name) {
    if (name !== 'login' && authenticationLocked()) return false;
    navigationVersion += 1;
    if (view === 'reader' && name !== 'reader') { reader.close(); currentReaderId = null; }
    view = name;
    for (const key of ['login', 'shelf', 'editor', 'reader', 'settings']) $(key + '-view').hidden = name !== key;
    document.title = name === 'reader' ? $('reading-title').textContent + ' · 我的點讀書架' : '我的點讀書架';
    environment.scrollTo?.(0, 0);
    return true;
  }
  async function reloadLibrary(isCurrent = () => true) {
    const [savedBooks, savedPreferences] = await Promise.all([store.listBooks(), store.getSettings()]);
    if (!isCurrent()) return false;
    books = savedBooks; prefs = readingPreferences(savedPreferences);
    return true;
  }
  function renderShelf() {
    const slice = shelfSlice(books, shelfPage);
    shelfPage = slice.page;
    const recent = books.reduce((last, item) => item.lastReadAt > (last?.lastReadAt || 0) ? item : last, null);
    $('empty-shelf').hidden = books.length > 0;
    $('book-grid').hidden = books.length === 0;
    $('shelf-prev').hidden = books.length === 0;
    $('shelf-next').hidden = books.length === 0;
    $('shelf-prev').disabled = shelfPage === 0;
    $('shelf-next').disabled = shelfPage >= slice.count - 1;
    $('shelf-pages').textContent = books.length ? `${shelfPage + 1} / ${slice.count}` : '我的閱讀角落';
    $('add-book').hidden = !editing || !books.length;
    $('edit-library').textContent = editing ? '✓ 完成' : '✎ 編輯';
    $('edit-library').setAttribute('aria-pressed', String(editing));
    if (cloudMode) for (const id of ['edit-library', 'add-first', 'add-book', 'restore-backup']) $(id).disabled = managementLocked();
    $('shelf-hint').textContent = books.length ? (editing ? (cloudMode ? '點封面修改課文，或加入新的文章。' : '點封面修改本機課文。家庭課文請在電腦管理。') : '選一本喜歡的，開始今天的閱讀。') : '歡迎來到你的閱讀角落。';
    const nodes = slice.books.map((book) => {
      const slot = document.createElement('div');
      slot.className = 'book-slot';
      const button = document.createElement('button');
      button.className = 'book';
      button.dataset.bookId = book.id;
      button.setAttribute('aria-label', (editing && canEditBook(book) ? '編輯 ' : '閱讀 ') + book.title);
      const paper = document.createElement('span'); paper.className = 'book-pages';
      const front = document.createElement('span'); front.className = 'book-front';
      const title = document.createElement('span'); title.className = 'book-title' + (Array.from(book.title).length > 7 ? ' long' : ''); title.textContent = book.title;
      front.append(title, svg(book.character, 'book-portrait'));
      button.append(paper, front);
      if (recent?.id === book.id && recent.lastReadAt) {
        const mark = document.createElement('span'); mark.className = 'last-read'; mark.textContent = '★ 上次閱讀'; button.append(mark);
      }
      button.addEventListener('click', () => (editing && canEditBook(book) ? openEditor(book) : openBook(book.id)).catch(report));
      slot.append(button);
      if (book.familyId || book.cloudFamilyId || cloudMode) { const label = document.createElement('span'); label.className = 'family-book-label'; label.textContent = book.familyId || book.cloudFamilyId ? '家庭課文' : '只在這部裝置'; slot.append(label); }
      if (editing && canEditBook(book)) {
        const remove = document.createElement('button'); remove.className = 'delete-book'; remove.textContent = '×';
        remove.setAttribute('aria-label', '刪除 ' + book.title);
        remove.addEventListener('click', async () => {
          try {
            if (managementLocked()) return;
            const description = cloudMode && book.cloudFamilyId ? `「${book.title}」會從家庭書架移除，其他裝置也會更新。` : `「${book.title}」會從這部裝置的書架移除。`;
            if (!await confirmation('刪除這篇課文？', description, '刪除')) return;
            await positionQueue;
            if (cloudMode && family) await family.deleteBook(book.id, { expectedVersion: book.cloudVersion, expectedLocalRevision: book.cloudLocalRevision });
            else await store.deleteBook(book.id);
            await changedDraft();
            await reloadLibrary(); renderShelf(); message(cloudMode && family?.state.pending ? '已在這部裝置移除，連網後會自動更新家庭書架。' : '已刪除課文。');
          } catch (error) { report(error); }
        });
        slot.append(remove);
      }
      return slot;
    });
    $('book-grid').replaceChildren(...nodes);
  }
  async function returnToShelf() {
    if (savingEditor || authenticationLocked()) return;
    const navigation = ++navigationVersion;
    if (dirty() && !await confirmation('離開課文編輯？', '這次尚未儲存的修改會捨棄。', '捨棄修改')) return;
    if (navigation !== navigationVersion) return;
    showView('shelf');
    const shown = navigationVersion;
    await Promise.all([positionQueue, settingsQueue]);
    if (!await reloadLibrary(() => shown === navigationVersion)) return;
    renderShelf();
    $('edit-library').focus({ preventScroll: true });
    if (cloudMode) automaticSync(true);
  }
  function renderCharacters() {
    $('character-picker').replaceChildren(...characters.map((name) => {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'character-choice';
      button.setAttribute('aria-pressed', String(chosenCharacter === name));
      button.setAttribute('aria-label', '選擇 ' + name[0].toUpperCase() + name.slice(1));
      const label = document.createElement('span'); label.textContent = name[0].toUpperCase() + name.slice(1);
      button.append(svg(name), label);
      button.addEventListener('click', () => {
        chosenCharacter = name;
        for (const choice of $('character-picker').children) choice.setAttribute('aria-pressed', String(choice === button));
      });
      return button;
    }));
  }
  async function openEditor(book = null) {
    if (publishing || managementLocked() || (book && !canEditBook(book))) return;
    editorVersion += 1;
    editorId = book?.id || null;
    editorCloudVersion = book?.cloudVersion; editorLocalRevision = book?.cloudLocalRevision;
    chosenCharacter = book?.character || characters[books.length % characters.length];
    $('book-title').value = book?.title || '';
    $('book-text').value = book?.text || '';
    normalizationOriginal = book?.originalText ?? null;
    $('restore-original').hidden = !normalizationOriginal;
    $('normalization-note').textContent = normalizationOriginal ? '已保存整理前原文，可以還原。' : '整理前會顯示改動，段落及空白會保留。';
    originalEditor = editorValue();
    $('editor-heading').textContent = book ? '編輯課文' : '加入課文';
    $('editor-error').hidden = true;
    renderCharacters(); showView('editor');
    $('book-title').focus({ preventScroll: true });
  }
  async function openBook(id) {
    if (authenticationLocked()) return;
    const navigation = ++navigationVersion;
    await positionQueue;
    if (navigation !== navigationVersion) return;
    const book = await store.getBook(id);
    if (navigation !== navigationVersion) return;
    if (!book) { await reloadLibrary(); renderShelf(); throw new Error('這篇課文已被移除，書架已更新。'); }
    currentReaderId = book.id;
    $('reading-title').textContent = book.title;
    $('reader-buddy').querySelector('use').setAttribute('href', './characters.svg#ss-' + book.character);
    $('reader-buddy').hidden = !prefs.showBuddy;
    showView('reader'); renderPreferences();
    reader.open(book, prefs);
    positionQueue = positionQueue.then(() => store.savePosition(book.id, book.anchor, book.text)).catch(report);
    $('reader-back').focus({ preventScroll: true });
  }
  function renderPreferences() {
    document.querySelectorAll('[data-language]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.language === prefs.language)));
    $('font-smaller').disabled = prefs.fontSize <= 23;
    $('font-larger').disabled = prefs.fontSize >= 43;
    $('reader-buddy').hidden = !prefs.showBuddy;
    $('setting-language').value = prefs.language;
    $('setting-rate').value = prefs.rate;
    $('rate-value').value = prefs.rate.toFixed(1) + '×';
    $('setting-font').value = prefs.fontSize;
    $('font-value').value = prefs.fontSize;
    $('setting-buddy').checked = prefs.showBuddy;
  }
  function changePreferences(partial) {
    prefs = readingPreferences({ ...prefs, ...partial, preferredVoices: { ...prefs.preferredVoices, ...partial.preferredVoices } });
    renderPreferences(); reader.setPreferences(prefs);
    // Queue the exact changed fields so quick operations remain ordered.
    settingsQueue = settingsQueue.then(() => store.saveSettings(partial)).catch(report);
    return settingsQueue;
  }
  function refreshVoices(announce = true) {
    let available = [];
    try { available = environment.speechSynthesis?.getVoices() || []; } catch { /* Show a useful empty state. */ }
    let total = 0;
    for (const language of ['yue', 'cmn']) {
      const select = $('voice-' + language);
      const choices = localVoices(available, language);
      total += choices.length;
      const selected = chooseLocalVoice(available, language, prefs.preferredVoices[language]);
      const automatic = document.createElement('option');
      automatic.value = ''; automatic.textContent = selected ? '自動選擇 · ' + (choices[0] && chooseLocalVoice(available, language)?.name || '') : '未找到本機聲線';
      select.replaceChildren(automatic, ...choices.map((voice) => {
        const option = document.createElement('option'); option.value = voiceKey(voice); option.textContent = `${voice.name} · ${voice.lang}`; return option;
      }));
      select.value = choices.some((voice) => voiceKey(voice) === prefs.preferredVoices[language]) ? prefs.preferredVoices[language] : '';
      select.disabled = !choices.length;
    }
    if (announce) $('voice-status').textContent = `清單已更新，共 ${total} 個本機粵普聲線。`;
    return total;
  }
  bind('login-form', 'submit', async (event) => {
    event.preventDefault();
    if (!cloudMode || !family || authenticating || familyStarting) return;
    const password = $('login-password').value;
    $('login-error').hidden = true;
    if (!password.length || Array.from(password).length > 128) {
      $('login-error').textContent = '請輸入 1 至 128 個字元的家庭密碼。';
      $('login-error').hidden = false; return;
    }
    authenticating = true; authLoading = true; renderLogin();
    $('app').setAttribute('aria-busy', 'true');
    try {
      await family.login(password);
      if (family.state.loginRequired || !family.state.connected) throw new Error('請重新輸入家庭密碼。');
      await reloadLibrary();
      authLoading = false; renderShelf();
      $('login-password').value = '';
      showAuthenticatedView();
    } catch (error) {
      requireLogin();
      $('login-error').textContent = error.message || '暫時未能登入，請再試。';
      $('login-error').hidden = false;
    } finally {
      authenticating = false; authLoading = false; renderLogin(); renderFamily();
      $('app').setAttribute('aria-busy', 'false');
      if (view === 'login') $('login-password').focus({ preventScroll: true });
    }
  });
  bind('password-form', 'submit', async (event) => {
    event.preventDefault();
    if (!cloudMode || !family || changingPassword || authenticationLocked()) return;
    const current = $('current-password').value, next = $('new-password').value;
    $('password-error').hidden = true; $('password-success').hidden = true;
    let errorText = '';
    if (!current.length || !next.length || Array.from(current).length > 128 || Array.from(next).length > 128) errorText = '請輸入 1 至 128 個字元的目前密碼及新密碼。';
    else if (next !== $('confirm-password').value) errorText = '兩次輸入的新密碼不同，請再確認。';
    if (errorText) { $('password-error').textContent = errorText; $('password-error').hidden = false; return; }
    changingPassword = true;
    const controls = ['current-password', 'new-password', 'confirm-password', 'change-password', 'logout'];
    controls.forEach((id) => { $(id).disabled = true; });
    $('change-password').textContent = '正在修改…';
    try {
      await family.changePassword(current, next);
      for (const id of ['current-password', 'new-password', 'confirm-password']) $(id).value = '';
      $('password-success').textContent = '密碼已更新，這部裝置可繼續使用。其他裝置需要重新登入。';
      $('password-success').hidden = false;
    } catch (error) {
      $('password-error').textContent = error.message || '未能修改密碼，請再試。';
      $('password-error').hidden = false;
    } finally {
      changingPassword = false; controls.forEach((id) => { $(id).disabled = false; });
      $('change-password').textContent = '修改密碼'; renderFamily();
    }
  });
  bind('logout', 'click', async () => {
    if (!cloudMode || !family || authenticationLocked() || changingPassword) return;
    await Promise.all([positionQueue, settingsQueue]);
    let failure;
    try { await family.logout(); } catch (error) { failure = family.state.status || error.message; }
    finally {
      for (const id of ['login-password', 'current-password', 'new-password', 'confirm-password']) $(id).value = '';
      $('login-error').hidden = true; $('password-error').hidden = true; $('password-success').hidden = true;
      requireLogin();
    }
    if (failure) { $('login-error').textContent = failure; $('login-error').hidden = false; }
  });
  bind('edit-library', 'click', () => { if (!publishing && !managementLocked()) { editing = !editing; renderShelf(); } });
  bind('add-first', 'click', () => openEditor());
  bind('add-book', 'click', () => openEditor());
  bind('shelf-prev', 'click', () => { shelfPage--; renderShelf(); });
  bind('shelf-next', 'click', () => { shelfPage++; renderShelf(); });
  for (const id of ['editor-back', 'reader-back', 'settings-back']) bind(id, 'click', returnToShelf);
  bind('open-settings', 'click', async () => {
    if (authenticationLocked()) return;
    const navigation = ++navigationVersion;
    await settingsQueue;
    const savedPreferences = await store.getSettings();
    if (navigation !== navigationVersion) return;
    prefs = readingPreferences(savedPreferences);
    renderPreferences(); refreshVoices();
    if (!showView('settings')) return;
    $('settings-back').focus({ preventScroll: true }); checkOffline();
    if (cloudMode) await renderDeleted();
  });
  bind('editor-form', 'submit', async (event) => {
    event.preventDefault();
    if (savingEditor || checkingEditor || publishing || managementLocked()) return;
    $('editor-error').hidden = true;
    const version = editorVersion;
    checkingEditor = true;
    try { if (!await checkText(true)) return; } finally { checkingEditor = false; }
    if (view !== 'editor' || version !== editorVersion || savingEditor) return;
    const input = editorValue();
    if (!input.title.trim() || !splitSentences(input.text).length) {
      $('editor-error').textContent = '請填寫課文名稱，並加入可以朗讀的文字。';
      $('editor-error').hidden = false; return;
    }
    savingEditor = true;
    const controls = [...$('editor-view').querySelectorAll('button, input, textarea')];
    controls.forEach((control) => { control.disabled = true; });
    $('save-book').textContent = '儲存中…';
    let committed = false;
    try {
      const toSave = { ...input, ...(editorId ? { id: editorId } : {}) };
      const saved = cloudMode && family
        ? await family.saveBook(toSave, { expectedVersion: editorCloudVersion, expectedLocalRevision: editorLocalRevision })
        : await store.saveBook(toSave);
      // Keep the persisted ID even if refreshing the shelf subsequently fails.
      editorId = saved.id; editorCloudVersion = saved.cloudVersion; editorLocalRevision = saved.cloudLocalRevision; originalEditor = { ...input }; committed = true;
      await changedDraft();
      await reloadLibrary();
      shelfPage = Math.floor(books.findIndex((book) => book.id === saved.id) / 3);
      originalEditor = editorValue(); showView('shelf'); renderShelf();
      message(cloudMode && family?.state.pending ? '已儲存在這部裝置，連網後會自動更新家庭書架。' : cloudMode && family?.state.conflict ? family.state.status : '課文已放進書架。');
    } catch (error) {
      $('editor-error').textContent = committed ? '課文已儲存，但暫時未能重新整理書架。輸入已保留，可以再按儲存重試。' : error.message || '未能儲存，輸入已保留，請再試。'; $('editor-error').hidden = false;
    } finally { savingEditor = false; controls.forEach((control) => { control.disabled = false; }); $('save-book').textContent = '儲存'; }
  });
  bind('import-text', 'click', () => { $('text-file').value = ''; $('text-file').click(); });
  bind('text-file', 'change', async () => {
    const file = $('text-file').files?.[0]; if (!file) return;
    const editor = editorVersion;
    const text = decodeTextFile(await file.arrayBuffer());
    if (view !== 'editor' || editor !== editorVersion || savingEditor) return;
    if (!splitSentences(text).length) throw new Error('這個檔案沒有可朗讀的文字，現有輸入已保留。');
    if ($('book-text').value && !await confirmation('換入 TXT 的全文？', '目前文字欄的內容會被這個檔案取代，儲存前仍可修改。', '換入全文')) return;
    if (view !== 'editor' || editor !== editorVersion || savingEditor) return;
    $('book-text').value = text;
    normalizationOriginal = null; $('restore-original').hidden = true;
    if (!$('book-title').value.trim()) $('book-title').value = file.name.replace(/\.txt$/i, '');
    message('全文已換入，檢查後按儲存。');
  });
  bind('check-text', 'click', () => checkText());
  bind('restore-original', 'click', async () => {
    const version = editorVersion;
    if (!normalizationOriginal || !await confirmation('還原整理前原文？', '這會取代目前文字欄的內容，請先確認沒有需要保留的新修改。', '還原原文')) return;
    if (view !== 'editor' || version !== editorVersion || savingEditor) return;
    $('book-text').value = normalizationOriginal; normalizationOriginal = null;
    $('restore-original').hidden = true; $('normalization-note').textContent = '已還原整理前原文。';
  });
  async function syncFamily() {
    if (!family || cloudMode) return;
    const result = await family.sync({ manual: true });
    if (!result.skipped) message(cloudMode && family.state.pending ? family.state.status : '家庭課文已更新。');
  }
  bind('sync-family', 'click', syncFamily);
  bind('shelf-sync', 'click', syncFamily);
  bind('connect-family', 'click', async () => {
    if (!family || cloudMode) return;
    await family.connect($('family-link').value.trim());
    $('family-link').value = ''; message('已配對，這部裝置以後會自動檢查家庭課文。');
  });
  bind('disconnect-family', 'click', async () => {
    if (cloudMode) return;
    const description = cloudMode && family?.state.pending ? '這部裝置仍有等待更新的修改。解除後會保留本機內容，其他裝置暫時看不到。日後要更新，需再次開啟私人家庭連結。' : '已下載的課文會保留。日後要更新，需再次開啟私人配對連結。';
    if (!family || !await confirmation('解除這部裝置的連接？', description, '解除連接')) return;
    await family.disconnect(); await reloadLibrary(); renderShelf(); message('已解除連接，已下載課文仍可閱讀。');
  });
  bind('show-pairing', 'click', () => { $('pairing-details').hidden = !$('pairing-details').hidden; });
  bind('copy-pairing', 'click', async () => {
    if (!family?.state.pairingURL) return;
    if (environment.navigator.clipboard?.writeText) {
      try { await environment.navigator.clipboard.writeText(family.state.pairingURL); message('已複製私人配對連結，請只傳給家人。'); return; } catch { /* Manual copy remains available. */ }
    }
    $('pairing-url').focus(); $('pairing-url').select?.();
    message('請複製已選取的完整連結，只傳給家人。');
  });
  bind('publish-family', 'click', async () => {
    if (!family || publishing || view !== 'shelf') return;
    publishing = true; editing = false; renderFamily(); renderShelf();
    $('edit-library').disabled = true; $('add-first').disabled = true; $('add-book').disabled = true;
    try {
      await Promise.all([positionQueue, settingsQueue]);
      const result = await family.publish(await store.listBooks());
      message(result.warning || '已發布到家庭書架，iPad 現在可以更新課文。', Boolean(result.warning));
    } finally {
      publishing = false; $('edit-library').disabled = false; $('add-first').disabled = false; $('add-book').disabled = false; renderFamily();
    }
  });
  bind('reload-family', 'click', async () => {
    if (!family || publishing) return;
    if (!await confirmation('重新載入已發布課文？', '這會用 GitHub 上已發布的版本取代這個電腦管理頁的所有草稿。未發布的修改會捨棄，有需要請先下載完整備份。', '重新載入')) return;
    await family.reloadManager(); message('已重新載入已發布課文。');
  });
  const automaticSync = (force = false) => {
    if (!destroyed && !familyStarting && !authenticationLocked() && family && (family.state.mode === 'reader' || family.state.mode === 'cloud') && view !== 'reader' && view !== 'editor' && document.visibilityState !== 'hidden') family.sync(cloudMode && force ? { manual: true } : undefined).catch(() => {});
  };
  environment.addEventListener('pageshow', () => automaticSync(true));
  environment.addEventListener('online', () => automaticSync(true));
  document.addEventListener?.('visibilitychange', () => { if (document.visibilityState === 'visible') automaticSync(true); });
  bind('page-prev', 'click', () => reader.turnPage(-1));
  bind('page-next', 'click', () => reader.turnPage(1));
  bind('stop-reading', 'click', () => reader.stop());
  document.querySelectorAll('[data-language]').forEach((button) => button.addEventListener('click', () => changePreferences({ language: button.dataset.language })));
  bind('font-smaller', 'click', () => changePreferences({ fontSize: Math.max(23, prefs.fontSize - 2) }));
  bind('font-larger', 'click', () => changePreferences({ fontSize: Math.min(43, prefs.fontSize + 2) }));
  bind('setting-language', 'change', () => changePreferences({ language: $('setting-language').value }));
  bind('setting-rate', 'input', () => changePreferences({ rate: Number($('setting-rate').value) }));
  bind('setting-font', 'input', () => changePreferences({ fontSize: Number($('setting-font').value) }));
  bind('setting-buddy', 'change', () => changePreferences({ showBuddy: $('setting-buddy').checked }));
  for (const language of ['yue', 'cmn']) bind('voice-' + language, 'change', () => changePreferences({ preferredVoices: { [language]: $('voice-' + language).value } }));
  bind('refresh-voices', 'click', () => {
    refreshVoices(false); $('voice-status').textContent = '正在向裝置重新取得聲線…';
    environment.clearTimeout(voiceTimer);
    voiceTimer = environment.setTimeout(() => refreshVoices(), 700);
  });
  environment.speechSynthesis?.addEventListener('voiceschanged', () => { if (prefs) refreshVoices(); });
  bind('export-backup', 'click', async () => {
    await Promise.all([settingsQueue, positionQueue]);
    const backup = await store.exportBackup();
    const url = environment.URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = backupFilename();
    document.body.append(link); link.click(); link.remove();
    environment.setTimeout(() => environment.URL.revokeObjectURL(url), 60000);
    message('已準備備份檔，請在下載項目中確認保存。');
  });
  bind('restore-backup', 'click', () => { $('backup-file').value = ''; $('backup-file').click(); });
  bind('backup-file', 'change', async () => {
    if (managementLocked()) return;
    const file = $('backup-file').files?.[0]; if (!file) return;
    const navigation = navigationVersion;
    const input = await file.text();
    if (view !== 'settings' || navigation !== navigationVersion) return;
    const inspected = store.inspectBackup(input);
    if (!await confirmation('還原書架備份？', `備份含 ${inspected.count} 篇課文。會合併到現有書架，相同原文只保留一篇${inspected.settings ? '，並套用備份中的閱讀設定' : ''}。`, '合併還原')) return;
    if (view !== 'settings' || navigation !== navigationVersion) return;
    await Promise.all([settingsQueue, positionQueue]);
    if (view !== 'settings' || navigation !== navigationVersion || managementLocked()) return;
    const result = await store.importBackup(input);
    await changedDraft();
    await reloadLibrary(); renderPreferences(); reader.setPreferences(prefs); refreshVoices(); renderShelf();
    message(`還原完成，新增 ${result.added} 篇，略過 ${result.skipped} 篇相同課文。`);
  });
  environment.addEventListener('beforeunload', (event) => { if (dirty() || savingEditor || publishing) { event.preventDefault(); event.returnValue = ''; } });
  async function checkOffline() {
    const target = $('offline-status');
    if (!('serviceWorker' in environment.navigator)) { target.textContent = '目前開啟方式未提供離線安裝，請在 Safari 使用 HTTPS 網址。'; return; }
    const worker = environment.navigator.serviceWorker.controller;
    if (!worker) { target.textContent = '正在準備離線資源，完成後請重新開啟一次。'; return; }
    try {
      const status = await new Promise((resolve, reject) => {
        const channel = new MessageChannel();
        const timer = environment.setTimeout(() => { channel.port1.close(); reject(new Error('timeout')); }, 4000);
        channel.port1.onmessage = (event) => { environment.clearTimeout(timer); channel.port1.close(); resolve(event.data); };
        worker.postMessage({ type: 'OFFLINE_STATUS' }, [channel.port2]);
      });
      target.textContent = status.ready ? '離線資源已備妥。已保存課文可離線開啟，本機聲線須在裝置下載。' : '離線資源尚未齊備，請保持連網並稍後再檢查。';
    } catch { target.textContent = '暫時未能確認離線狀態，請保持連網並重新開啟一次。'; }
    if (updateReady) target.textContent += ' 新版本已備妥，可按下方按鈕重新開啟。';
  }
  async function prepareOffline() {
    if (!('serviceWorker' in environment.navigator)) return checkOffline();
    let hadController = Boolean(environment.navigator.serviceWorker.controller);
    environment.navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController) { updateReady = true; $('apply-update').hidden = false; message('新版書架已備妥，可到設定重新開啟。'); }
      hadController = true; checkOffline();
    });
    try {
      registration = await environment.navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
      await checkOffline();
    } catch { $('offline-status').textContent = '離線準備尚未成功。課文仍已保存在裝置，請連網後再檢查更新。'; }
  }
  bind('check-update', 'click', async () => {
    $('check-update').disabled = true;
    try {
      if (!environment.navigator.onLine) { await checkOffline(); message('目前離線，連網後才可檢查程式更新。'); return; }
      if (!registration) await prepareOffline();
      if (registration) { await registration.update(); await checkOffline(); if (!updateReady) message('已向網站檢查更新，下載完成後會顯示提示。'); }
    } finally { $('check-update').disabled = false; }
  });
  bind('apply-update', 'click', async () => { await Promise.all([settingsQueue, positionQueue]); environment.location.reload(); });
  try {
    await store.open(); await reloadLibrary();
    renderPreferences();
    if (!cloudMode) { renderShelf(); showView('shelf'); }
    if (family) {
      try { await family.initialize(); } catch (error) {
        if (cloudMode && (family.state.loginRequired || !family.state.connected)) { $('login-error').textContent = error.message; $('login-error').hidden = false; }
        else message(error.message, true);
      } finally { familyStarting = false; authLoading = false; }
      await reloadLibrary(); renderShelf(); renderFamily();
    }
    if (cloudMode) { renderLogin(); showAuthenticatedView(); }
    $('edit-library').disabled = managementLocked(); $('open-settings').disabled = authenticationLocked();
    $('app').setAttribute('aria-busy', 'false');
    if (!managerMode) prepareOffline();
    environment.navigator.storage?.persist?.().catch(() => {});
    if (cloudMode && environment.setInterval) syncTimer = environment.setInterval(() => automaticSync(), 30000);
  } catch (error) {
    $('app').setAttribute('aria-busy', 'false'); $('shelf-hint').textContent = '';
    showView(cloudMode ? 'login' : 'shelf');
    const fatal = document.createElement('div'); fatal.className = 'error fatal-message'; fatal.setAttribute('role', 'alert');
    const text = document.createElement('p'); text.textContent = error.message || '未能開啟課文資料庫。';
    const retry = document.createElement('button'); retry.className = 'ctrl'; retry.textContent = '重新開啟'; retry.addEventListener('click', () => environment.location.reload());
    fatal.append(text, retry); $(cloudMode ? 'login-view' : 'shelf-view').append(fatal);
    if (cloudMode) { $('login-loading').hidden = true; $('login-form').hidden = true; }
  }
  return { store, reader, family, getView: () => view, flush: () => Promise.all([positionQueue, settingsQueue]), destroy() { if (!destroyed) { reader.destroy(); destroyed = true; if (syncTimer !== undefined) environment.clearInterval?.(syncTimer); } } };
}

if (typeof document !== 'undefined') startApp(document).catch((error) => {
  document.getElementById('shelf-hint').textContent = '未能啟動書架，請重新開啟。';
  console.error(error);
});
