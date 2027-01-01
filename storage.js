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
  const { familyId, sourceBookId, cloudFamilyId, cloudBookId, cloudVersion, cloudLocalRevision, ...content } = book;
  return content;
};
const publishableContents = (books) => books.map(({ id, title, text, character, createdAt, updatedAt, originalText }) => ({
  id, title, text, character, createdAt, updatedAt, ...(typeof originalText === 'string' && originalText !== text ? { originalText } : {}),
}));
const cloudBook = (book) => typeof book.cloudFamilyId === 'string' && typeof book.cloudBookId === 'string';
const cloudId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
const cloudVersion = (value) => Number.isSafeInteger(value) && value >= 0;
const cloudContents = (book, id = book.id) => ({ ...publishableContents([book])[0], id });
const cloudQueue = (state) => state.cloudOutbox ||= [];
const sameCloudEntry = (entry, familyId, remoteId) => entry.familyId === familyId && entry.remoteId === remoteId;
const rememberCloudVersion = (state, familyId, remoteId, version, deleted) => {
  const versions = state.cloudRemoteVersions ||= [];
  const previous = versions.find((entry) => sameCloudEntry(entry, familyId, remoteId));
  if (!previous) versions.push({ familyId, remoteId, version, deleted });
  else if (version >= previous.version) { previous.version = version; previous.deleted = deleted; }
};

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
      if (old && cloudBook(old)) throw new Error('請先連接這篇課文的家庭書架，再儲存修改。');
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
      if (cloudBook(state.books[index])) throw new Error('請先連接這篇課文的家庭書架，再刪除課文。');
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

  getCloudOutbox(familyId) {
    return this.transaction(false, (state) => (state.cloudOutbox || []).filter((entry) => entry.familyId === familyId));
  }

  /** A lesson and its upload intent commit together, before any network work. */
  saveCloudBook(input, familyId, expected = {}) {
    if (!cloudId(familyId) || !object(input) || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 500 || !readable(input.text) || input.text.length > 1000000) return Promise.reject(new Error('請填寫有效的課文名稱及全文。'));
    return this.transaction(true, (state) => {
      let old = input.id ? state.books.find((book) => book.id === input.id) : null;
      if (input.id && !old) throw new Error('找不到這篇課文，請返回書架再試。');
      if (old && (sharedBook(old) || (cloudBook(old) && old.cloudFamilyId !== familyId))) throw new Error('這篇課文屬於另一個家庭來源，原有內容已保留。');
      const stale = old && cloudBook(old) && ((expected.expectedVersion !== undefined && old.cloudVersion !== expected.expectedVersion) || (expected.expectedLocalRevision !== undefined && old.cloudLocalRevision !== expected.expectedLocalRevision));
      const source = old;
      if (stale) old = null;
      const character = input.character ?? source?.character ?? CHARACTERS[state.books.length % CHARACTERS.length];
      if (!CHARACTERS.includes(character)) throw new Error('請重新選擇課文封面。');
      const id = old?.id || this.newId(state.books);
      const remoteId = old?.cloudBookId || (cloudId(id) ? id : this.newId(state.books));
      const title = input.title.trim() + (stale ? '（保留修改）' : '');
      const changedText = old?.text !== input.text;
      const book = { id, title: title.slice(0, 500), text: input.text, character, createdAt: old?.createdAt ?? this.now(), updatedAt: this.now(), anchor: changedText ? 0 : anchorFor(old?.anchor || 0, input.text), lastReadAt: old?.lastReadAt || 0, cloudFamilyId: familyId, cloudBookId: remoteId, cloudVersion: old?.cloudVersion || 0, cloudLocalRevision: (old?.cloudLocalRevision || 0) + 1 };
      const originalText = originalTextFrom(input.originalText, input.text, changedText ? undefined : old?.originalText);
      if (originalText !== undefined) { if (originalText.length > 1000000) throw new Error('課文原文過長，原有內容已保留。'); book.originalText = originalText; }
      const queue = cloudQueue(state);
      const existing = queue.find((entry) => sameCloudEntry(entry, familyId, remoteId));
      const desired = { kind: 'put', book: cloudContents(book, remoteId), localRevision: book.cloudLocalRevision };
      if (existing?.envelope || existing?.kind === 'delete') existing.next = desired;
      else {
        const entry = { familyId, remoteId, localId: id, baseVersion: book.cloudVersion, mutationId: this.newId([]), ...desired };
        if (existing) queue.splice(queue.indexOf(existing), 1, entry); else queue.push(entry);
      }
      if (old) state.books[state.books.indexOf(old)] = book; else state.books.push(book);
      return book;
    });
  }

  deleteCloudBook(id, familyId, expected = {}) {
    return this.transaction(true, (state) => {
      const book = state.books.find((item) => item.id === id);
      if (!book) return false;
      if (sharedBook(book) || (cloudBook(book) && book.cloudFamilyId !== familyId)) throw new Error('這篇課文屬於另一個家庭來源，原有內容已保留。');
      if (cloudBook(book) && ((expected.expectedVersion !== undefined && book.cloudVersion !== expected.expectedVersion) || (expected.expectedLocalRevision !== undefined && book.cloudLocalRevision !== expected.expectedLocalRevision))) throw new Error('這篇課文已有新修改，未有刪除。請更新書架後再確認。');
      if (cloudBook(book)) {
        const queue = cloudQueue(state);
        const existing = queue.find((entry) => sameCloudEntry(entry, familyId, book.cloudBookId));
        if (existing?.envelope || existing?.kind === 'delete') existing.next = { kind: 'delete', book: null, localRevision: book.cloudLocalRevision + 1 };
        else if (existing && existing.baseVersion === 0) queue.splice(queue.indexOf(existing), 1);
        else {
          const entry = { familyId, remoteId: book.cloudBookId, localId: id, baseVersion: book.cloudVersion, mutationId: this.newId([]), kind: 'delete', book: null, localRevision: book.cloudLocalRevision + 1 };
          if (existing) queue.splice(queue.indexOf(existing), 1, entry); else queue.push(entry);
        }
      }
      state.cloudTrash ||= [];
      state.cloudTrash.push({ trashId: this.newId([]), book: backupBook(book), familyId, deletedAt: this.now() });
      if (state.cloudTrash.length > 100) state.cloudTrash.splice(0, state.cloudTrash.length - 100);
      state.books.splice(state.books.indexOf(book), 1);
      return true;
    });
  }

  getCloudTrash(familyId) {
    return this.transaction(false, (state) => (state.cloudTrash || []).filter((entry) => entry.familyId === familyId).map(({ trashId, book, deletedAt }) => ({ trashId, book, deletedAt })).reverse());
  }

  restoreCloudTrash(trashId, familyId) {
    return this.transaction(true, (state) => {
      const trash = state.cloudTrash || [];
      const entry = trash.find((item) => item.trashId === trashId && item.familyId === familyId);
      if (!entry) throw new Error('找不到這篇已刪除課文，可能已在另一個分頁還原。');
      const id = this.newId([...state.books, ...(state.cloudRemoteVersions || []).map((item) => ({ id: item.remoteId }))]);
      const book = { ...entry.book, id, updatedAt: this.now(), anchor: 0, lastReadAt: 0, cloudFamilyId: familyId, cloudBookId: id, cloudVersion: 0, cloudLocalRevision: 1 };
      state.books.push(book);
      cloudQueue(state).push({ familyId, remoteId: id, localId: id, baseVersion: 0, mutationId: this.newId([]), kind: 'put', book: cloudContents(book, id), localRevision: 1 });
      trash.splice(trash.indexOf(entry), 1);
      return book;
    });
  }

  /** First prepared ciphertext wins, so retries keep the same IV and payload. */
  prepareCloudMutation(familyId, remoteId, mutationId, envelope) {
    return this.transaction(true, (state) => {
      const entry = cloudQueue(state).find((item) => sameCloudEntry(item, familyId, remoteId) && item.mutationId === mutationId);
      if (!entry) return null;
      if (entry.kind === 'put' && !entry.envelope) entry.envelope = copy(envelope);
      return entry;
    });
  }

  acknowledgeCloudMutation(familyId, remoteId, mutationId, version) {
    if (!cloudVersion(version) || version < 1) return Promise.reject(new Error('家庭課文版本格式不正確，已保留本機修改。'));
    return this.transaction(true, (state) => {
      const queue = cloudQueue(state);
      const entry = queue.find((item) => sameCloudEntry(item, familyId, remoteId) && item.mutationId === mutationId);
      if (!entry) return { ignored: true };
      if (version !== entry.baseVersion + 1) throw new Error('家庭課文版本不相符，已保留本機修改。');
      rememberCloudVersion(state, familyId, remoteId, version, entry.kind === 'delete');
      const book = state.books.find((item) => item.id === entry.localId && item.cloudFamilyId === familyId && item.cloudBookId === remoteId);
      if (book) book.cloudVersion = version;
      if (entry.next) {
        const next = { familyId, remoteId, localId: entry.localId, baseVersion: version, mutationId: this.newId([]), ...entry.next };
        queue.splice(queue.indexOf(entry), 1, next);
      } else queue.splice(queue.indexOf(entry), 1);
      return { ignored: false, pending: Boolean(entry.next) };
    });
  }

  /** A conflicting local edit becomes a separate lesson, keeping both texts. */
  resolveCloudConflict(familyId, remoteId, mutationId) {
    return this.transaction(true, (state) => {
      const queue = cloudQueue(state);
      const entry = queue.find((item) => sameCloudEntry(item, familyId, remoteId) && item.mutationId === mutationId);
      if (!entry) return { ignored: true };
      queue.splice(queue.indexOf(entry), 1);
      const book = state.books.find((item) => item.id === entry.localId && item.cloudFamilyId === familyId && item.cloudBookId === remoteId);
      if (!book) return { ignored: false, preserved: false };
      const nextRemoteId = this.newId([...state.books, ...queue.map((item) => ({ id: item.remoteId }))]);
      book.cloudBookId = nextRemoteId; book.cloudVersion = 0;
      book.title = book.title.slice(0, 490) + '（保留修改）';
      queue.push({ familyId, remoteId: nextRemoteId, localId: book.id, baseVersion: 0, mutationId: this.newId([]), kind: 'put', book: cloudContents(book, nextRemoteId), localRevision: book.cloudLocalRevision });
      return { ignored: false, preserved: true, localId: book.id };
    });
  }

  /** Remote rows never replace a lesson that still has a durable local intent. */
  applyCloudSnapshot(input) {
    let snapshot;
    try {
      if (!object(input) || !cloudId(input.id) || !Array.isArray(input.books) || !Array.isArray(input.deleted) || input.books.length + input.deleted.length > 500) throw new Error();
      const seen = new Set();
      const rows = input.books.map((row) => {
        if (!object(row) || !cloudId(row.id) || !cloudVersion(row.version) || row.version < 1 || seen.has(row.id)) throw new Error();
        seen.add(row.id);
        const book = familyLibraryFrom({ id: input.id, revision: row.version, books: [row.book] }).books[0];
        if (book.id !== row.id) throw new Error();
        return { id: row.id, version: row.version, book };
      });
      const deleted = input.deleted.map((row) => {
        if (!object(row) || !cloudId(row.id) || !cloudVersion(row.version) || row.version < 1 || seen.has(row.id)) throw new Error();
        seen.add(row.id); return { id: row.id, version: row.version };
      });
      snapshot = { id: input.id, books: rows, deleted };
    } catch { return Promise.reject(new Error('家庭課文資料格式不正確，原有內容已保留。')); }
    return this.transaction(true, (state) => {
      const queue = state.cloudOutbox || [];
      const blocked = (id) => queue.some((entry) => sameCloudEntry(entry, snapshot.id, id));
      const result = { added: 0, updated: 0, removed: 0 };
      for (const row of snapshot.books) {
        if (blocked(row.id)) continue;
        const known = (state.cloudRemoteVersions || []).find((entry) => sameCloudEntry(entry, snapshot.id, row.id));
        if (known && (known.version > row.version || (known.version === row.version && known.deleted))) continue;
        const old = state.books.find((book) => book.cloudFamilyId === snapshot.id && book.cloudBookId === row.id);
        if (old && old.cloudVersion >= row.version) continue;
        const id = old?.id || (state.books.some((book) => book.id === row.id) ? this.newId(state.books) : row.id);
        const book = { ...row.book, id, cloudFamilyId: snapshot.id, cloudBookId: row.id, cloudVersion: row.version, cloudLocalRevision: old?.cloudLocalRevision || 0, anchor: old?.text === row.book.text ? anchorFor(old.anchor, row.book.text) : 0, lastReadAt: old?.lastReadAt || 0 };
        if (old) { state.books[state.books.indexOf(old)] = book; result.updated += 1; } else { state.books.push(book); result.added += 1; }
        rememberCloudVersion(state, snapshot.id, row.id, row.version, false);
      }
      for (const row of snapshot.deleted) {
        if (blocked(row.id)) continue;
        const known = (state.cloudRemoteVersions || []).find((entry) => sameCloudEntry(entry, snapshot.id, row.id));
        if (known && known.version > row.version) continue;
        const index = state.books.findIndex((book) => book.cloudFamilyId === snapshot.id && book.cloudBookId === row.id);
        if (index >= 0 && state.books[index].cloudVersion <= row.version) {
          state.cloudTrash ||= [];
          state.cloudTrash.push({ trashId: this.newId([]), book: backupBook(state.books[index]), familyId: snapshot.id, deletedAt: this.now() });
          if (state.cloudTrash.length > 100) state.cloudTrash.splice(0, state.cloudTrash.length - 100);
          state.books.splice(index, 1); result.removed += 1;
        }
        rememberCloudVersion(state, snapshot.id, row.id, row.version, true);
      }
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
