import { encryptLibrary, decryptLibrary } from './family-crypto.js';
import { validateCloudConnection, validateCloudSession, cloudKeyHash } from './cloud-crypto.js';

const MAX_RESPONSE = 6 * 1024 * 1024;
const COOLDOWN = 15000;
const clone = (value) => value == null ? value : structuredClone(value);
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);
const validVersion = (version) => Number.isSafeInteger(version) && version >= 1;
const generalError = (flags = {}) => Object.assign(new Error('家庭書架暫時未能連線，本機內容已保留，連網後會再試。'), flags);
const validPassword = (password) => typeof password === 'string' && password.length >= 1 && Array.from(password).length <= 128;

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
    this.record = null; this.inFlight = null; this.generation = 0; this.disconnecting = false; this.pendingLogout = false; this.lastAttempt = -Infinity;
    this.value = { mode: 'cloud', authentication: 'password', loginRequired: true, connected: false, busy: false, pending: false, conflict: false, offline: false, stale: false, lastSynced: 0, status: '請輸入家庭密碼登入書架。' };
  }
  get state() { return { ...this.value }; }
  update(partial) { Object.assign(this.value, partial); this.onStatus(this.state); }
  baseURL() { return new URL('./', this.environment.location.href).href; }
  canEdit(book) {
    if (this.value.loginRequired || !this.value.connected || !this.record) return false;
    if (!book) return true;
    if (book.familyId) return false;
    return !book.cloudFamilyId || book.cloudFamilyId === this.record.id;
  }
  cleanFragment() {
    const location = this.environment.location;
    if (location?.hash && /(?:^#|&)(?:family|key|access)=/.test(location.hash)) this.environment.history?.replaceState?.(null, '', location.pathname + (location.search || ''));
  }
  async requireLogin(error) {
    this.record = null;
    this.update({ connected: false, loginRequired: true, offline: false, stale: false, id: undefined, lastSynced: 0, status: error.message });
    await this.metadata.clear();
  }
  async request(path, record, options = {}) {
    const url = new URL(path, this.baseURL());
    if (url.origin !== this.environment.location.origin || !url.pathname.startsWith('/api/')) throw new Error('家庭書架請求來源不正確。');
    const signal = this.environment.AbortSignal?.timeout?.(20000) || globalThis.AbortSignal?.timeout?.(20000);
    let response;
    try { response = await this.environment.fetch(url.href, { cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', ...(signal ? { signal } : {}), ...options, credentials: 'same-origin', headers: { Accept: 'application/json', ...(['POST', 'PUT', 'DELETE'].includes(options.method) ? { 'Content-Type': 'application/json' } : {}) } }); }
    catch { throw generalError({ offline: true }); }
    if (response.status === 409) { const error = new Error('其他裝置已修改這篇課文，正在保留雙方內容。'); error.conflict = true; throw error; }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        const error = Object.assign(new Error(path === '/api/login' ? '家庭密碼不正確，請再試一次。' : '登入已失效，請重新輸入家庭密碼。本機內容已保留。'), { authentication: true, status: response.status });
        await this.requireLogin(error);
        throw error;
      }
      if (response.status === 400 && path === '/api/password') throw new Error('目前的家庭密碼不正確，請再試一次。');
      if (response.status === 413 || response.status === 507) throw new Error('家庭書架已達這個版本的儲存上限，本機修改已保留。');
      throw generalError({ unavailable: response.status >= 500, status: response.status });
    }
    let text;
    try { text = await response.text(); } catch { throw generalError({ offline: true }); }
    if (text.length > MAX_RESPONSE) throw new Error('家庭資料過大，原有課文已保留。');
    try { return JSON.parse(text); } catch { throw new Error('未能讀取家庭資料，原有課文已保留。'); }
  }
  async remote(record) {
    const result = await this.request('/api/family', record);
    if (!result || result.id !== record.id || typeof result.keyHash !== 'string' || result.keyHash !== await cloudKeyHash(record.key, this.environment.crypto) || !Array.isArray(result.books) || !Array.isArray(result.deleted) || result.books.length + result.deleted.length > 500) throw new Error('家庭登入資料與書架資料不相符，原有課文已保留。');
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
    const startingGeneration = this.generation;
    this.cleanFragment();
    const saved = await this.metadata.get();
    if (startingGeneration !== this.generation || this.disconnecting) return { skipped: true };
    if (saved?.mode === 'cloud' && saved.authentication === 'logout-pending') {
      this.pendingLogout = true;
      if (this.environment.navigator?.onLine !== false) {
        try { await this.finishLogout(); } catch { /* Keep the durable lock until the server can revoke its cookie. */ }
      }
      this.update({ connected: false, loginRequired: true, status: this.pendingLogout ? '這部裝置已登出，請連網後輸入家庭密碼。' : '已登出家庭書架，請輸入家庭密碼。' });
      return { loginRequired: true };
    }
    const remembered = validateCloudConnection(saved);
    if (saved && !remembered) await this.metadata.clear();
    else if (remembered) await this.metadata.set(remembered);
    if (startingGeneration !== this.generation || this.disconnecting) return { skipped: true };
    this.record = remembered;
    if (this.environment.navigator?.onLine === false) {
      if (remembered) return this.useCached(remembered, true);
      this.update({ offline: true, status: '這部裝置尚未登入家庭書架，請連網後輸入家庭密碼。' });
      return { loginRequired: true, offline: true };
    }
    const authenticating = this.authenticate('/api/session'), generation = this.generation;
    try { return await authenticating; }
    catch (error) {
      if (generation !== this.generation || this.disconnecting) return { skipped: true };
      if (remembered && !error.authentication && (error.offline || error.unavailable)) return this.useCached(remembered, Boolean(error.offline));
      if (error.authentication) return { loginRequired: true };
      if (error.offline || error.unavailable) {
        this.update({ connected: false, loginRequired: true, offline: Boolean(error.offline), stale: false, status: '暫時未能確認登入，請連網後再試。這部裝置的原有課文已保留。' });
        return { loginRequired: true, offline: Boolean(error.offline) };
      }
      throw error;
    }
  }
  async useCached(record, offline) {
    this.record = record;
    this.update({ connected: true, loginRequired: false, id: record.id, lastSynced: record.lastSynced, offline, stale: true, status: offline ? '目前離線，正在使用這部裝置已下載的課文，連網後會檢查最新內容。' : '家庭書架服務暫時未能更新，正在使用這部裝置已下載的課文，內容可能尚未更新。' });
    await this.refreshPending();
    return { cached: true, offline, stale: true };
  }
  async authenticate(path, body) {
    if (this.inFlight || this.disconnecting) throw new Error('請等目前同步完成後，再登入家庭書架。');
    const generation = ++this.generation;
    this.update({ connected: false, loginRequired: true, busy: true, offline: false, stale: false, status: path === '/api/session' ? '正在確認登入及檢查最新課文…' : '正在登入及下載最新課文…' });
    const task = (async () => {
      try {
        const session = await this.request(path, null, body ? { method: 'POST', body: JSON.stringify(body) } : {});
        const verified = await validateCloudSession(session, this.environment.crypto);
        if (generation !== this.generation) return { skipped: true };
        const snapshot = await this.remote(verified);
        if (generation !== this.generation) return { skipped: true };
        let result = await this.store.applyCloudSnapshot(snapshot);
        if (generation !== this.generation) return { skipped: true };
        const hadPending = (await this.store.getCloudOutbox(verified.id)).length > 0;
        const { conflicts, preserved } = await this.flush(verified, generation);
        if (generation !== this.generation) return { skipped: true };
        if (hadPending) {
          result = await this.store.applyCloudSnapshot(await this.remote(verified));
          if (generation !== this.generation) return { skipped: true };
        }
        const record = { ...verified, lastSynced: this.now() };
        await this.metadata.set(record);
        if (generation !== this.generation) return { skipped: true };
        this.record = record; this.lastAttempt = this.now();
        this.update({ connected: true, loginRequired: false, offline: false, stale: false, conflict: conflicts > 0, id: record.id, lastSynced: record.lastSynced, status: conflicts && preserved ? '已登入家庭書架，你的修改另存為「保留修改」課文。' : '已登入家庭書架，課文已更新，可離線閱讀。' });
        await this.refreshPending(); await this.onLibrary(result);
        return result;
      } catch (error) { if (error.invalidSession) await this.requireLogin(error); else this.update({ connected: false, loginRequired: true, status: error.message }); throw error; }
      finally { this.inFlight = null; this.update({ busy: false }); }
    })();
    this.inFlight = task; return task;
  }
  async login(password) {
    if (!validPassword(password)) throw new Error('請輸入 1 至 128 個字元的家庭密碼。');
    if (this.pendingLogout) await this.finishLogout();
    return this.authenticate('/api/login', { password });
  }
  async changePassword(currentPassword, newPassword) {
    if (!validPassword(currentPassword) || !validPassword(newPassword)) throw new Error('家庭密碼須有 1 至 128 個字元。');
    if (!this.record || this.value.loginRequired || !this.value.connected) throw new Error('請先登入家庭書架，再更改密碼。');
    if (this.inFlight || this.disconnecting) throw new Error('請等目前同步完成後，再更改密碼。');
    const generation = this.generation, current = { ...this.record };
    this.update({ busy: true, status: '正在更改家庭密碼…' });
    const task = (async () => {
      try {
        const verified = await validateCloudSession(await this.request('/api/password', current, { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }), this.environment.crypto);
        if (verified.id !== current.id || verified.key !== current.key) throw Object.assign(new Error('家庭登入資料與現有書架不相符，請重新登入。'), { invalidSession: true });
        if (generation !== this.generation) return { skipped: true };
        this.update({ status: '家庭密碼已更改，其他裝置需要使用新密碼重新登入。' });
        return { changed: true };
      } catch (error) { if (error.invalidSession) await this.requireLogin(error); else this.update({ status: error.message }); throw error; }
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
    if (this.disconnecting || !this.record || this.value.loginRequired || !this.value.connected) return { skipped: true };
    if (this.inFlight) return this.inFlight;
    if (!manual && this.now() - this.lastAttempt < COOLDOWN) return { skipped: true };
    const record = { ...this.record }, generation = this.generation; this.lastAttempt = this.now();
    this.update({ busy: true, status: '正在更新家庭課文…' });
    const task = (async () => {
      try {
        if (this.environment.navigator?.onLine === false) throw generalError({ offline: true });
        const { conflicts, preserved } = await this.flush(record, generation);
        if (generation !== this.generation) return { skipped: true };
        const snapshot = await this.remote(record);
        if (generation !== this.generation) return { skipped: true };
        const result = await this.store.applyCloudSnapshot(snapshot);
        if (generation !== this.generation) return { skipped: true };
        record.lastSynced = this.now(); await this.metadata.set(record);
        if (generation !== this.generation) return { skipped: true };
        this.record = record; const pending = await this.refreshPending();
        this.update({ connected: true, loginRequired: false, offline: false, stale: false, conflict: conflicts > 0, lastSynced: record.lastSynced, status: pending ? '修改已保存在這部裝置，尚待更新家庭書架。' : conflicts ? (preserved ? '已保留其他裝置的版本，你的修改另存為「保留修改」課文。' : '另一部裝置已修改這篇課文，刪除未有套用，已保留最新內容。') : '家庭書架已更新，可離線閱讀。' });
        await this.onLibrary(result); return { ...result, pending, conflicts };
      } catch (error) {
        await this.refreshPending();
        if (!error.authentication && (error.offline || error.unavailable) && generation === this.generation) await this.useCached(record, Boolean(error.offline));
        else this.update({ ...(!error.authentication ? { stale: true } : {}), status: error.message });
        throw error;
      }
      finally { this.inFlight = null; this.update({ busy: false }); }
    })();
    this.inFlight = task; return task;
  }
  async saveBook(input, expected = {}) {
    if (this.disconnecting) throw new Error('正在解除家庭連接，請稍後再儲存。');
    if (!this.record || this.value.loginRequired || !this.value.connected) throw new Error('請先登入家庭書架，再儲存課文。');
    const saved = await this.store.saveCloudBook(input, this.record.id, expected);
    await this.refreshPending();
    try { await this.sync({ manual: true }); if (this.record && await this.refreshPending()) await this.sync({ manual: true }); }
    catch (error) { const pending = await this.refreshPending(); if (!error.authentication) this.update({ pending, status: pending ? (error.message?.includes('上限') ? '課文已保存在這部裝置，尚未同步。家庭書架已達儲存上限，請先備份及檢查課文大小。' : '課文已保存在這部裝置，尚未同步，連網後會自動再試。') : '課文已保存到家庭書架，暫時未能取得其他裝置的最新內容。' }); }
    return await this.store.getBook(saved.id) || saved;
  }
  async deleteBook(id, expected = {}) {
    if (this.disconnecting) throw new Error('正在解除家庭連接，請稍後再試。');
    if (!this.record || this.value.loginRequired || !this.value.connected) throw new Error('請先登入家庭書架，再刪除課文。');
    const result = await this.store.deleteCloudBook(id, this.record.id, expected);
    await this.refreshPending();
    try { await this.sync({ manual: true }); if (this.record && await this.refreshPending()) await this.sync({ manual: true }); }
    catch (error) { const pending = await this.refreshPending(); if (!error.authentication) this.update({ pending, status: pending ? '刪除已記錄在這部裝置，尚未同步，連網後會自動再試。' : '刪除已保存到家庭書架，暫時未能取得其他裝置的最新內容。' }); }
    return result;
  }
  async listDeleted() {
    if (!this.record) return [];
    return this.store.getCloudTrash(this.record.id);
  }
  async restoreDeleted(trashId) {
    if (!this.record || this.disconnecting || this.value.loginRequired || !this.value.connected) throw new Error('請先登入家庭書架，再還原課文。');
    const restored = await this.store.restoreCloudTrash(trashId, this.record.id);
    await this.refreshPending();
    try { await this.sync({ manual: true }); if (this.record && await this.refreshPending()) await this.sync({ manual: true }); }
    catch (error) { const pending = await this.refreshPending(); if (!error.authentication) this.update({ pending, status: pending ? '課文已還原到這部裝置，尚未同步，連網後會自動再試。' : '課文已還原到家庭書架，暫時未能取得其他裝置的最新內容。' }); }
    return await this.store.getBook(restored.id) || restored;
  }
  async finishLogout() {
    await this.request('/api/logout', null, { method: 'POST' });
    await this.metadata.clear();
    this.pendingLogout = false;
  }
  async logout() {
    this.disconnecting = true; ++this.generation;
    this.update({ connected: false, loginRequired: true, busy: true, offline: false, stale: false, status: '正在登出家庭書架…' });
    let failure;
    try {
      await this.inFlight?.catch(() => {});
      await this.metadata.set({ mode: 'cloud', authentication: 'logout-pending' });
      this.pendingLogout = true;
      try { await this.finishLogout(); } catch (error) { failure = error; }
      this.record = null; this.lastAttempt = -Infinity;
      this.update({ connected: false, loginRequired: true, busy: false, pending: false, conflict: false, id: undefined, lastSynced: 0, status: failure ? '這部裝置已鎖定書架，暫時未能完成伺服器登出，請連網後再登出。' : '已登出家庭書架，已下載課文及尚待同步的修改仍保留在這部裝置。' });
    } finally { this.disconnecting = false; }
    if (failure) throw failure;
  }
  async disconnect() { return this.logout(); }
}
