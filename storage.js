import { splitSentences } from './speech-utils.js';

const DATABASE_NAME = 'study-reading-library';
const DATABASE_VERSION = 1;
const STORE = 'library';
const ROOT_KEY = 'current';
const BACKUP_FORMAT = 'study-reading-library';
const CHARACTERS = ['pebble', 'dandy', 'astro', 'sprout', 'shelly', 'vee'];
const DEFAULT_SETTINGS = { language: 'yue', rate: 0.8, fontSize: 29, preferredVoices: {}, showBuddy: true };
const copy = (value) => typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
const freshState = () => ({ version: 1, books: [], settings: copy(DEFAULT_SETTINGS) });
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const readable = (value) => typeof value === 'string' && splitSentences(value).length > 0;
const anchorFor = (value, text) => Math.min(Math.max(0, Number.isInteger(value) ? value : 0), Math.max(0, text.length - 1));
const validSourceId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(value);
const sharedBook = (book) => typeof book.familyId === 'string' && typeof book.sourceBookId === 'string';
const backupBook = (book) => {
  const { familyId, sourceBookId, ...content } = book;
  return content;
};
const publishableContents = (books) => books.map(({ id, title, text, character, createdAt, updatedAt, originalText }) => ({
  id, title, text, character, createdAt, updatedAt, ...(typeof originalText === 'string' && originalText !== text ? { originalText } : {}),
}));

function originalTextFrom(input, text, fallback) {
  if (input === undefined) return fallback === text ? undefined : fallback;
  if (input === null || input === text) return undefined;
  if (typeof input !== 'string') throw new Error('課文原字格式不正確，未有更改書架。');
  return input;
}

function familyLibraryFrom(source) {
  if (!object(source) || !validSourceId(source.id) || !Number.isSafeInteger(source.revision) || source.revision < 0 || !Array.isArray(source.books)) {
    throw new Error('家庭書架格式不正確，原有課文已保留。');
  }
  const seen = new Set();
  const books = source.books.map((item) => {
    if (!object(item) || !validSourceId(item.id) || seen.has(item.id) || typeof item.title !== 'string' || !item.title.trim() || !readable(item.text) || !CHARACTERS.includes(item.character) || ['createdAt', 'updatedAt'].some((field) => !Number.isFinite(item[field]) || item[field] < 0)) {
      throw new Error('家庭書架的課文格式不正確，原有課文已保留。');
    }
    seen.add(item.id);
    const book = { id: item.id, title: item.title.trim(), text: item.text, character: item.character, createdAt: item.createdAt, updatedAt: item.updatedAt };
    const originalText = originalTextFrom(item.originalText, item.text);
    if (originalText !== undefined) book.originalText = originalText;
    return book;
  });
  return { id: source.id, revision: source.revision, books };
}

function settingsFrom(source = {}, strict = false) {
  if (!object(source)) {
    if (strict) throw new Error('設定格式不正確，未有更改書架。');
    source = {};
  }
  const output = copy(DEFAULT_SETTINGS);
  const rules = {
    language: (v) => v === 'yue' || v === 'cmn',
    rate: (v) => Number.isFinite(v) && v >= 0.5 && v <= 1.5,
    fontSize: (v) => Number.isFinite(v) && v >= 20 && v <= 60,
    showBuddy: (v) => typeof v === 'boolean',
  };
  for (const [key, validate] of Object.entries(rules)) {
    if (!(key in source)) continue;
    if (validate(source[key])) output[key] = source[key];
    else if (strict) throw new Error('設定內容不正確，未有更改書架。');
  }
  if ('preferredVoices' in source) {
    if (!object(source.preferredVoices)) {
      if (strict) throw new Error('聲線設定格式不正確，未有更改書架。');
    } else {
      for (const language of ['yue', 'cmn']) {
        const value = source.preferredVoices[language];
        if (value === undefined) continue;
        if (typeof value === 'string') output.preferredVoices[language] = value;
        else if (strict) throw new Error('聲線設定內容不正確，未有更改書架。');
      }
    }
  }
  return output;
}

function validateState(state) {
  if (state === undefined) return freshState();
  if (!object(state) || state.version !== 1 || !Array.isArray(state.books) || !object(state.settings)) {
    throw new Error('未能讀取書架資料，原有資料已保留。');
  }
  return state;
}

/** All library changes run in one readwrite transaction, including imports. */
export class LibraryStore {
  constructor(options = {}) {
    this.indexedDB = options.indexedDB === undefined ? globalThis.indexedDB : options.indexedDB;
    this.notice = '';
    this.now = options.now || (() => Date.now());
    this.makeId = options.makeId || (() => globalThis.crypto?.randomUUID?.() || `book-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    this.databaseName = options.databaseName || DATABASE_NAME;
    this.database = null;
    this.opening = null;
  }

  async open() {
    if (this.database) return this;
    if (this.opening) return this.opening;
    if (!this.indexedDB) throw new Error('這個開啟方式無法保存課文，請使用 Safari 的正常分頁再試。');
    this.opening = new Promise((resolve, reject) => {
      const request = this.indexedDB.open(this.databaseName, DATABASE_VERSION);
      let settled = false;
      const fail = (message) => { settled = true; reject(new Error(message)); };
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
      };
      request.onerror = () => fail('未能開啟課文書架，請稍後再試。');
      request.onblocked = () => fail('請先關閉其他點讀書架分頁，再重新開啟。');
      request.onsuccess = () => {
        if (settled) { request.result.close(); return; }
        resolve(request.result);
      };
    }).then((database) => {
      this.database = database;
      database.onversionchange = () => {
        database.close();
        if (this.database === database) this.database = null;
        this.notice = '書架已更新，請重新開啟這個頁面。';
      };
      return this;
    }).finally(() => { this.opening = null; });
    return this.opening;
  }

  close() { this.database?.close(); this.database = null; }

  transaction(write, update) {
    if (!this.database) return Promise.reject(new Error('書架尚未開啟，請重新開啟頁面。'));
    return new Promise((resolve, reject) => {
      let value;
      let reason;
      let transaction;
      try {
        transaction = this.database.transaction(STORE, write ? 'readwrite' : 'readonly');
        const store = transaction.objectStore(STORE);
        const request = store.get(ROOT_KEY);
        transaction.oncomplete = () => resolve(copy(value));
        transaction.onerror = () => { reason ||= new Error(write ? '未能保存課文，請保留輸入內容再試。' : '未能讀取書架，請稍後再試。'); };
        transaction.onabort = () => reject(reason || new Error('書架操作未能完成，原有資料已保留。'));
        request.onsuccess = () => {
          try {
            const state = validateState(request.result);
            value = update(state);
            if (write) store.put(state, ROOT_KEY);
          } catch (error) {
            reason = error;
            transaction.abort();
          }
        };
      } catch (error) {
        try { transaction?.abort(); } catch { /* A failed transaction can already be inactive. */ }
        reject(error instanceof Error && /書架|課文|設定|聲線/.test(error.message) ? error : new Error('未能開啟書架資料，請重新開啟頁面再試。'));
      }
    });
  }

  newId(existing) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const id = String(this.makeId());
      if (id && !existing.some((book) => book.id === id)) return id;
    }
    throw new Error('未能建立新課文，請稍後再試。');
  }

  listBooks() { return this.transaction(false, (state) => state.books); }
  getBook(id) { return this.transaction(false, (state) => state.books.find((book) => book.id === id) || null); }
  getSettings() { return this.transaction(false, (state) => settingsFrom(state.settings)); }

  saveBook(input) {
    if (!object(input) || typeof input.title !== 'string' || !input.title.trim()) return Promise.reject(new Error('請先填寫課文標題。'));
    if (!readable(input.text)) return Promise.reject(new Error('請輸入可以朗讀的課文內容。'));
    return this.transaction(true, (state) => {
      const index = input.id ? state.books.findIndex((book) => book.id === input.id) : -1;
      if (input.id && index < 0) throw new Error('找不到這篇課文，請返回書架再試。');
      const old = index >= 0 ? state.books[index] : null;
      if (old && sharedBook(old)) throw new Error('這篇課文由家庭書架管理，請在電腦修改後發布。');
      const character = input.character ?? old?.character ?? CHARACTERS[state.books.length % CHARACTERS.length];
      if (!CHARACTERS.includes(character)) throw new Error('請重新選擇課文封面。');
      const now = this.now();
      const changedText = old && old.text !== input.text;
      const book = {
        id: old?.id || this.newId(state.books), title: input.title.trim(), text: input.text, character,
        createdAt: old?.createdAt ?? now, updatedAt: now, lastReadAt: old?.lastReadAt || 0,
        anchor: changedText ? 0 : anchorFor(input.anchor ?? old?.anchor ?? 0, input.text),
      };
      const originalText = originalTextFrom(input.originalText, input.text, changedText ? undefined : old?.originalText);
      if (originalText !== undefined) book.originalText = originalText;
      if (old) state.books[index] = book;
      else state.books.push(book);
      return book;
    });
  }

  deleteBook(id) {
    return this.transaction(true, (state) => {
      const index = state.books.findIndex((book) => book.id === id);
      if (index < 0) return false;
      if (sharedBook(state.books[index])) throw new Error('這篇課文由家庭書架管理，請在電腦刪除後發布。');
      state.books.splice(index, 1);
      return true;
    });
  }

  savePosition(id, anchor, expectedText) {
    return this.transaction(true, (state) => {
      const book = state.books.find((item) => item.id === id);
      if (!book) return null;
      if (typeof expectedText === 'string' && book.text !== expectedText) return null;
      book.anchor = anchorFor(anchor, book.text);
      book.lastReadAt = this.now();
      return book;
    });
  }

  getFamilyRevision(id) {
    return this.transaction(false, (state) => (state.familyLibraries || []).find((family) => family.id === id)?.revision ?? null);
  }

  /** Used only by the computer manager's separate origin and database. */
  replaceManagerLibrary(input) {
    let books, expectedContents;
    try {
      books = familyLibraryFrom({ id: 'manager-library', revision: 0, books: input?.books }).books;
      if (input.expectedBooks !== undefined) {
        if (!Array.isArray(input.expectedBooks) || input.expectedBooks.some((book) => !object(book))) throw new Error('電腦課文核對資料格式不正確，原有草稿已保留。');
        expectedContents = JSON.stringify(publishableContents(input.expectedBooks));
      }
    }
    catch (error) { return Promise.reject(error); }
    return this.transaction(true, (state) => {
      if (expectedContents !== undefined && JSON.stringify(publishableContents(state.books)) !== expectedContents) {
        throw new Error('電腦課文在載入期間已有修改，原有草稿已保留。請先備份，再重新載入。');
      }
      state.books = books.map((source) => {
        const old = state.books.find((book) => book.id === source.id);
        return { ...source, anchor: old?.text === source.text ? anchorFor(old.anchor, source.text) : 0, lastReadAt: old?.lastReadAt || 0 };
      });
      state.familyLibraries = [];
      return state.books;
    });
  }

  applyFamilyLibrary(input) {
    let library;
    try { library = familyLibraryFrom(input); } catch (error) { return Promise.reject(error); }
    return this.transaction(true, (state) => {
      const families = state.familyLibraries || [];
      const existingFamily = families.find((family) => family.id === library.id);
      if (existingFamily && library.revision < existingFamily.revision) throw new Error('家庭書架版本較舊，已保留目前課文。');
      const result = { added: 0, updated: 0, removed: 0, total: state.books.length, revision: library.revision, unchanged: false };
      if (existingFamily?.revision === library.revision) return { ...result, unchanged: true };
      const previous = state.books.filter((book) => sharedBook(book) && book.familyId === library.id);
      const incomingIds = new Set(library.books.map((book) => book.id));
      const replacement = new Map();
      const additions = [];
      for (const source of library.books) {
        const old = previous.find((book) => book.sourceBookId === source.id);
        const book = {
          ...source, id: old?.id || this.newId([...state.books, ...additions]),
          familyId: library.id, sourceBookId: source.id,
          anchor: old?.text === source.text ? anchorFor(old.anchor, source.text) : 0,
          lastReadAt: old?.lastReadAt || 0,
        };
        if (old) {
          replacement.set(old.id, book);
          if (['title', 'text', 'character', 'createdAt', 'updatedAt', 'originalText'].some((field) => old[field] !== book[field])) result.updated += 1;
        } else { additions.push(book); result.added += 1; }
      }
      state.books = state.books.flatMap((book) => {
        if (!sharedBook(book) || book.familyId !== library.id) return [book];
        if (!incomingIds.has(book.sourceBookId)) { result.removed += 1; return []; }
        return [replacement.get(book.id)];
      }).concat(additions);
      state.familyLibraries = families.filter((family) => family.id !== library.id).concat({ id: library.id, revision: library.revision });
      result.total = state.books.length;
      return result;
    });
  }

  saveSettings(partial) {
    return this.transaction(true, (state) => {
      if (!object(partial)) throw new Error('設定格式不正確，未有更改書架。');
      const preferredVoices = object(partial.preferredVoices) ? { ...state.settings.preferredVoices, ...partial.preferredVoices } : partial.preferredVoices;
      state.settings = settingsFrom({ ...state.settings, ...partial, ...('preferredVoices' in partial ? { preferredVoices } : {}) }, true);
      return state.settings;
    });
  }

  exportBackup() {
    return this.transaction(false, (state) => ({ format: BACKUP_FORMAT, version: 1, exportedAt: new Date(this.now()).toISOString(), books: state.books.map(backupBook), settings: settingsFrom(state.settings) }));
  }

  inspectBackup(input) {
    let source = input;
    try { if (typeof source === 'string') source = JSON.parse(source); }
    catch { throw new Error('無法讀取這個備份檔，未有更改書架。'); }
    if (!object(source) || source.format !== BACKUP_FORMAT || source.version !== 1 || !Array.isArray(source.books)) {
      throw new Error('這個檔案不是支援的點讀書架備份，未有更改書架。');
    }
    const books = source.books.map((item, index) => {
      if (!object(item) || typeof item.id !== 'string' || !item.id || typeof item.title !== 'string' || !item.title.trim() || !readable(item.text)) {
        throw new Error('備份中的第 ' + (index + 1) + ' 篇課文格式不正確，未有更改書架。');
      }
      if (!CHARACTERS.includes(item.character) || !Number.isInteger(item.anchor) || item.anchor < 0 || item.anchor > Math.max(0, item.text.length - 1)) {
        throw new Error('備份中的課文位置或封面格式不正確，未有更改書架。');
      }
      const times = ['createdAt', 'updatedAt', 'lastReadAt'];
      if (times.some((field) => !Number.isFinite(item[field]) || item[field] < 0)) throw new Error('備份中的課文日期格式不正確，未有更改書架。');
      const book = { id: item.id, title: item.title.trim(), text: item.text, character: item.character, anchor: item.anchor, createdAt: item.createdAt, updatedAt: item.updatedAt, lastReadAt: item.lastReadAt };
      const originalText = originalTextFrom(item.originalText, item.text);
      if (originalText !== undefined) book.originalText = originalText;
      return book;
    });
    const settings = source.settings === undefined ? null : settingsFrom(source.settings, true);
    return { books, settings, count: books.length };
  }

  importBackup(input) {
    let parsed;
    try { parsed = this.inspectBackup(input); } catch (error) { return Promise.reject(error); }
    return this.transaction(true, (state) => {
      let added = 0;
      let skipped = 0;
      for (const item of parsed.books) {
        if (state.books.some((book) => book.text === item.text)) { skipped += 1; continue; }
        const id = state.books.some((book) => book.id === item.id) ? this.newId(state.books) : item.id;
        state.books.push({ ...item, id });
        added += 1;
      }
      if (parsed.settings) state.settings = parsed.settings;
      return { added, skipped, total: state.books.length };
    });
  }
}
