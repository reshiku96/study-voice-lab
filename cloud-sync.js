import { encryptLibrary, decryptLibrary } from './family-crypto.js';
import { parseCloudPairingHash, createCloudPairingURL, cloudKeyHash } from './cloud-crypto.js';

const MAX_RESPONSE = 6 * 1024 * 1024;
const COOLDOWN = 15000;
const clone = (value) => value == null ? value : structuredClone(value);
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);
const validVersion = (version) => Number.isSafeInteger(version) && version >= 1;
const generalError = () => new Error('家庭書架暫時未能連線，本機內容已保留，連網後會再試。');

export class CloudConnectionStore {
  constructor(indexedDB = globalThis.indexedDB) { this.indexedDB = indexedDB; this.opening = null; }
  open() {
    if (!this.opening) this.opening = new Promise((resolve, reject) => {
      if (!this.indexedDB) { reject(new Error('無法記住家庭連接，請使用正常瀏覽分頁。')); return; }
      const request = this.indexedDB.open('study-cloud-connection', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('connection');
      request.onsuccess = () => resolve(request.result);
      request.onerror = request.onblocked = () => reject(new Error('未能讀取家庭連接，原有課文已保留。'));
    });
    return this.opening;
  }
  async operation(write, value, remove = false) {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('connection', write ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('connection');
      const request = write ? (remove ? store.delete('current') : store.put(clone(value), 'current')) : store.get('current');
      let result;
      request.onsuccess = () => { result = request.result; };
      transaction.oncomplete = () => resolve(result ?? null);
      transaction.onerror = transaction.onabort = () => reject(new Error('未能保存家庭連接，原有課文已保留。'));
    });
  }
  get() { return this.operation(false); }
  set(value) { return this.operation(true, value); }
  clear() { return this.operation(true, undefined, true); }
}

/** One shared family, with durable per-lesson uploads and device-local reading. */
export class CloudSync {
  constructor({ environment = globalThis, store, metadata, onStatus = () => {}, onLibrary = () => {}, now = () => Date.now() }) {
    this.environment = environment; this.store = store; this.metadata = metadata || new CloudConnectionStore(environment.indexedDB);
    this.onStatus = onStatus; this.onLibrary = onLibrary; this.now = now;
    this.record = null; this.inFlight = null; this.generation = 0; this.disconnecting = false; this.lastAttempt = -Infinity;
    this.value = { mode: 'cloud', connected: false, busy: false, pending: false, conflict: false, status: '首次使用家庭連結加入書架，之後會記住連接。' };
  }
  get state() { return { ...this.value }; }
  update(partial) { Object.assign(this.value, partial); this.onStatus(this.state); }
  baseURL() { return new URL('./', this.environment.location.href).href; }
  canEdit(book) {
    if (!book) return true;
    if (book.familyId) return false;
    return !book.cloudFamilyId || (this.value.connected && book.cloudFamilyId === this.record?.id);
  }
  validRecord(record) {
    if (record?.mode !== 'cloud') return null;
    return parseCloudPairingHash(new URLSearchParams({ family: record.id, key: record.key, access: record.access }).toString());
  }
  cleanFragment() {
    const location = this.environment.location;
    if (location?.hash && /(?:^#|&)(?:family|key|access)=/.test(location.hash)) this.environment.history?.replaceState?.(null, '', location.pathname + (location.search || ''));
  }
  async request(path, record, options = {}) {
    const url = new URL(path, this.baseURL());
    if (url.origin !== this.environment.location.origin || !url.pathname.startsWith('/api/')) throw new Error('家庭書架請求來源不正確。');
    const signal = this.environment.AbortSignal?.timeout?.(20000) || globalThis.AbortSignal?.timeout?.(20000);
    let response;
    try { response = await this.environment.fetch(url.href, { credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', ...(signal ? { signal } : {}), ...options, headers: { Accept: 'application/json', Authorization: 'Bearer ' + record.access, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers } }); }
    catch { throw generalError(); }
    if (response.status === 409) { const error = new Error('其他裝置已修改這篇課文，正在保留雙方內容。'); error.conflict = true; throw error; }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new Error('家庭連接未獲授權，請重新取得家庭連結。本機內容已保留。');
      if (response.status === 413 || response.status === 507) throw new Error('家庭書架已達這個版本的儲存上限，本機修改已保留。');
      throw generalError();
    }
    let text;
    try { text = await response.text(); } catch { throw generalError(); }
    if (text.length > MAX_RESPONSE) throw new Error('家庭資料過大，原有課文已保留。');
    try { return JSON.parse(text); } catch { throw new Error('未能讀取家庭資料，原有課文已保留。'); }
  }
  async remote(record) {
    const result = await this.request('/api/family', record);
    if (!result || result.id !== record.id || typeof result.keyHash !== 'string' || result.keyHash !== await cloudKeyHash(record.key, this.environment.crypto) || !Array.isArray(result.books) || !Array.isArray(result.deleted) || result.books.length + result.deleted.length > 500) throw new Error('家庭連結與書架資料不相符，原有課文已保留。');
    const seen = new Set();
    const books = [];
    for (const row of result.books) {
      if (!row || !validId(row.id) || !validVersion(row.version) || seen.has(row.id)) throw new Error('家庭課文格式不正確，原有內容已保留。');
      seen.add(row.id);
      const decrypted = await decryptLibrary(row.envelope, record.key, this.environment.crypto);
      if (decrypted.id !== record.id || decrypted.revision !== row.version || decrypted.books.length !== 1 || decrypted.books[0].id !== row.id) throw new Error('家庭課文版本不相符，原有內容已保留。');
      books.push({ id: row.id, version: row.version, book: decrypted.books[0] });
    }
    const deleted = result.deleted.map((row) => {
      if (!row || !validId(row.id) || !validVersion(row.version) || seen.has(row.id)) throw new Error('家庭課文格式不正確，原有內容已保留。');
      seen.add(row.id); return { id: row.id, version: row.version };
    });
    return { id: record.id, books, deleted };
  }
  async refreshPending() {
    const pending = this.record ? (await this.store.getCloudOutbox(this.record.id)).length > 0 : false;
    this.update({ pending }); return pending;
  }
  async initialize() {
    const incoming = this.environment.location?.hash || '';
    const supplied = /(?:^#|&)(?:family|key|access)=/.test(incoming);
    if (supplied) this.cleanFragment();
    const saved = await this.metadata.get();
    const remembered = this.validRecord(saved);
    if (remembered) {
      this.record = { mode: 'cloud', ...remembered, lastSynced: saved.lastSynced || 0 };
      this.update({ connected: true, id: remembered.id, lastSynced: saved.lastSynced || 0, pairingURL: createCloudPairingURL(this.baseURL(), remembered), status: '已記住家庭連接，正在檢查課文…' });
      await this.refreshPending();
    }
    if (supplied) return this.connect(incoming);
    if (remembered) return this.sync({ manual: true });
    return { skipped: true };
  }
  async connect(input) {
    let hash = input;
    if (typeof input === 'string' && !input.startsWith('#')) {
      try { const url = new URL(input); if (url.origin !== this.environment.location.origin) throw new Error(); hash = url.hash; } catch { hash = ''; }
    }
    const pairing = parseCloudPairingHash(hash);
    if (!pairing) throw new Error('家庭連結不完整，請複製整條私人連結。');
    if (this.inFlight || this.disconnecting) throw new Error('請等目前同步完成後，再連接家庭書架。');
    const generation = ++this.generation;
    this.update({ busy: true, status: '正在連接家庭書架…' });
    const task = (async () => {
      try {
        const snapshot = await this.remote(pairing);
        if (generation !== this.generation) return { skipped: true };
        const result = await this.store.applyCloudSnapshot(snapshot);
        if (generation !== this.generation) return { skipped: true };
        const record = { mode: 'cloud', ...pairing, lastSynced: this.now() };
        await this.metadata.set(record);
        if (generation !== this.generation) return { skipped: true };
        this.record = record; this.lastAttempt = this.now();
        this.update({ connected: true, id: record.id, lastSynced: record.lastSynced, pairingURL: createCloudPairingURL(this.baseURL(), record), status: '已連接家庭書架。' });
        await this.refreshPending(); await this.onLibrary(result);
        return result;
      } catch (error) { this.update({ status: error.message }); throw error; }
      finally { this.inFlight = null; this.update({ busy: false }); }
    })();
    this.inFlight = task; return task;
  }
  async flush(record, generation) {
    let conflicts = 0, preserved = 0;
    const summary = () => ({ conflicts, preserved });
    for (let count = 0; count < 1000 && generation === this.generation; count += 1) {
      let entry = (await this.store.getCloudOutbox(record.id))[0];
      if (!entry) return summary();
      if (entry.kind === 'put' && !entry.envelope) {
        const envelope = await encryptLibrary({ id: record.id, revision: entry.baseVersion + 1, books: [entry.book] }, record.key, this.environment.crypto);
        if (generation !== this.generation) return summary();
        entry = await this.store.prepareCloudMutation(record.id, entry.remoteId, entry.mutationId, envelope);
        if (!entry) continue;
      }
      if (generation !== this.generation) return summary();
      try {
        const result = await this.request('/api/books/' + encodeURIComponent(entry.remoteId), record, { method: entry.kind === 'delete' ? 'DELETE' : 'PUT', body: JSON.stringify({ baseVersion: entry.baseVersion, mutationId: entry.mutationId, ...(entry.kind === 'put' ? { envelope: entry.envelope } : {}) }) });
        if (generation !== this.generation) return summary();
        if (!result || result.id !== entry.remoteId || result.mutationId !== entry.mutationId || result.version !== entry.baseVersion + 1 || Boolean(result.deleted) !== (entry.kind === 'delete')) throw new Error('家庭課文儲存回報不完整，本機修改已保留。');
        await this.store.acknowledgeCloudMutation(record.id, entry.remoteId, entry.mutationId, result.version);
      } catch (error) {
        if (!error.conflict) throw error;
        if (generation !== this.generation) return summary();
        const result = await this.store.resolveCloudConflict(record.id, entry.remoteId, entry.mutationId); conflicts += 1;
        if (result.preserved) preserved += 1;
        if (conflicts > 10) throw new Error('多部裝置同時更新，修改已保留，請稍後再試。');
      }
    }
    return summary();
  }
  async sync({ manual = false } = {}) {
    if (this.disconnecting || !this.record) return { skipped: true };
    if (this.inFlight) return this.inFlight;
    if (!manual && this.now() - this.lastAttempt < COOLDOWN) return { skipped: true };
    const record = { ...this.record }, generation = this.generation; this.lastAttempt = this.now();
    this.update({ busy: true, status: '正在更新家庭課文…' });
    const task = (async () => {
      try {
        const { conflicts, preserved } = await this.flush(record, generation);
        if (generation !== this.generation) return { skipped: true };
        const snapshot = await this.remote(record);
        if (generation !== this.generation) return { skipped: true };
        const result = await this.store.applyCloudSnapshot(snapshot);
        if (generation !== this.generation) return { skipped: true };
        record.lastSynced = this.now(); await this.metadata.set(record);
        if (generation !== this.generation) return { skipped: true };
        this.record = record; const pending = await this.refreshPending();
        this.update({ connected: true, conflict: conflicts > 0, lastSynced: record.lastSynced, status: pending ? '修改已保存在這部裝置，尚待更新家庭書架。' : conflicts ? (preserved ? '已保留其他裝置的版本，你的修改另存為「保留修改」課文。' : '另一部裝置已修改這篇課文，刪除未有套用，已保留最新內容。') : '家庭書架已更新，可離線閱讀。' });
        await this.onLibrary(result); return { ...result, pending, conflicts };
      } catch (error) { await this.refreshPending(); this.update({ status: error.message }); throw error; }
      finally { this.inFlight = null; this.update({ busy: false }); }
    })();
    this.inFlight = task; return task;
  }
  async saveBook(input, expected = {}) {
    if (this.disconnecting) throw new Error('正在解除家庭連接，請稍後再儲存。');
    if (!this.record) return this.store.saveBook(input);
    const saved = await this.store.saveCloudBook(input, this.record.id, expected);
    await this.refreshPending();
    try { await this.sync({ manual: true }); if (this.record && await this.refreshPending()) await this.sync({ manual: true }); }
    catch (error) { const pending = await this.refreshPending(); this.update({ pending, status: pending ? (error.message?.includes('上限') ? '課文已保存在這部裝置，尚未同步。家庭書架已達儲存上限，請先備份及檢查課文大小。' : '課文已保存在這部裝置，尚未同步，連網後會自動再試。') : '課文已保存到家庭書架，暫時未能取得其他裝置的最新內容。' }); }
    return await this.store.getBook(saved.id) || saved;
  }
  async deleteBook(id, expected = {}) {
    if (this.disconnecting) throw new Error('正在解除家庭連接，請稍後再試。');
    if (!this.record) return this.store.deleteBook(id);
    const result = await this.store.deleteCloudBook(id, this.record.id, expected);
    await this.refreshPending();
    try { await this.sync({ manual: true }); if (this.record && await this.refreshPending()) await this.sync({ manual: true }); }
    catch { const pending = await this.refreshPending(); this.update({ pending, status: pending ? '刪除已記錄在這部裝置，尚未同步，連網後會自動再試。' : '刪除已保存到家庭書架，暫時未能取得其他裝置的最新內容。' }); }
    return result;
  }
  async listDeleted() {
    if (!this.record) return [];
    return this.store.getCloudTrash(this.record.id);
  }
  async restoreDeleted(trashId) {
    if (!this.record || this.disconnecting) throw new Error('請先連接家庭書架，再還原課文。');
    const restored = await this.store.restoreCloudTrash(trashId, this.record.id);
    await this.refreshPending();
    try { await this.sync({ manual: true }); if (this.record && await this.refreshPending()) await this.sync({ manual: true }); }
    catch { const pending = await this.refreshPending(); this.update({ pending, status: pending ? '課文已還原到這部裝置，尚未同步，連網後會自動再試。' : '課文已還原到家庭書架，暫時未能取得其他裝置的最新內容。' }); }
    return await this.store.getBook(restored.id) || restored;
  }
  async disconnect() {
    this.disconnecting = true; ++this.generation;
    try {
      await this.inFlight?.catch(() => {}); await this.metadata.clear(); this.record = null;
      this.update({ connected: false, busy: false, pending: false, conflict: false, id: undefined, pairingURL: undefined, lastSynced: 0, status: '已解除家庭連接，已下載課文仍保留在這部裝置。' });
    } finally { this.disconnecting = false; }
  }
}
