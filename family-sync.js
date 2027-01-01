import { decryptLibrary, parsePairingHash, validateFamilyLibrary } from './family-crypto.js';

export const FAMILY_FILE_URL = 'https://api.github.com/repos/reshiku96/study-voice-lab/contents/family-library.json?ref=main';
const COOLDOWN = 60000;
const MAX_RESPONSE = 6 * 1024 * 1024;
const clone = (value) => value == null ? value : structuredClone(value);

// Pairing data has its own database and never enters ordinary library backups.
export class ConnectionStore {
  constructor(indexedDB = globalThis.indexedDB) { this.indexedDB = indexedDB; this.opening = null; }
  async open() {
    if (!this.opening) this.opening = new Promise((resolve, reject) => {
      if (!this.indexedDB) { reject(new Error('這個開啟方式無法記住家庭配對，請使用正常瀏覽分頁。')); return; }
      const request = this.indexedDB.open('study-family-connection', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('connection');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error('未能讀取家庭連線資料，原有課文已保留。'));
      request.onblocked = () => reject(new Error('請關閉其他書架分頁後重試家庭配對。'));
    });
    return this.opening;
  }
  async operation(write, value, remove = false) {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('connection', write ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('connection');
      const request = write ? (remove ? store.delete('current') : store.put(value, 'current')) : store.get('current');
      let result;
      request.onsuccess = () => { result = request.result; };
      transaction.oncomplete = () => resolve(result ?? null);
      transaction.onabort = transaction.onerror = () => reject(new Error('未能保存家庭連線資料，請勿清除原有課文。'));
    });
  }
  get() { return this.operation(false); }
  set(value) { return this.operation(true, clone(value)); }
  clear() { return this.operation(true, undefined, true); }
}

export function isManagerLocation(location) {
  return location?.hostname === '127.0.0.1' && String(location.port) === '4174' && location.protocol === 'http:';
}

function publicBooks(books) {
  return books.map(({ id, title, text, character, createdAt, updatedAt, originalText }) => ({
    id, title, text, character, createdAt, updatedAt, ...(typeof originalText === 'string' ? { originalText } : {}),
  }));
}

export class FamilySync {
  constructor({ environment = globalThis, store, metadata, onStatus = () => {}, onLibrary = () => {}, now = () => Date.now() }) {
    this.environment = environment; this.store = store;
    this.metadata = metadata || new ConnectionStore(environment.indexedDB);
    this.onStatus = onStatus; this.onLibrary = onLibrary; this.now = now;
    this.record = null; this.session = null; this.inFlight = null; this.generation = 0;
    this.lastAttempt = -Infinity;
    this.value = { mode: isManagerLocation(environment.location) ? 'manager' : 'standalone', connected: false, pending: false, conflict: false, busy: false, status: '尚未連接家庭書架。' };
  }
  get state() { return { ...this.value }; }
  update(partial) { Object.assign(this.value, partial); this.onStatus(this.state); }
  async signature(books) {
    const bytes = new TextEncoder().encode(JSON.stringify(publicBooks(books)));
    const hash = await this.environment.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, '0')).join('');
  }
  async request(path, options = {}) {
    let response;
    const deadline = this.environment.AbortSignal?.timeout?.(20000) || globalThis.AbortSignal?.timeout?.(20000);
    try { response = await this.environment.fetch(path, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error', ...(deadline ? { signal: deadline } : {}), ...options }); }
    catch { throw new Error('暫時連不上家庭書架，已保存的課文仍可閱讀。'); }
    if (!response.ok) {
      if (path.startsWith('/api/manager/') && isManagerLocation(this.environment.location)) {
        let safe;
        try { const body = await response.json(); if (typeof body.error === 'string' && body.error.length <= 500) safe = body.error; } catch { /* Use the general status below. */ }
        if (response.status === 409) this.update({ conflict: true });
        if (safe) throw new Error(safe);
      }
      if (response.status === 409) {
        this.update({ conflict: true });
        throw new Error('雲端書架已有更新。本機草稿已保留，請先重新載入已發布課文。');
      }
      if (response.status === 403 || response.status === 429) throw new Error('暫時未能取得 GitHub 資料，可能需要重新授權或稍後再試。本機課文已保留。');
      if (response.status === 404) throw new Error('家庭課文尚未發布，請先在電腦按「發布到 iPad」。');
      throw new Error(`家庭同步未完成（${response.status}），本機課文已保留。`);
    }
    let text;
    try { text = await response.text(); } catch { throw new Error('下載家庭課文時連線中斷，已保存的課文仍可閱讀。'); }
    if (text.length > MAX_RESPONSE) throw new Error('家庭課文檔過大，本機書架未有更改。');
    try { return JSON.parse(text); }
    catch { throw new Error('未能讀取家庭課文檔，本機書架未有更改。'); }
  }
  async getRemote(pairing) {
    let envelope = await this.request(FAMILY_FILE_URL, { headers: { Accept: 'application/vnd.github.raw+json' } });
    // GitHub can also return its JSON contents wrapper. Only its fixed payload
    // is decoded. No response URL or download_url is ever followed.
    if (envelope?.encoding === 'base64' && typeof envelope.content === 'string') {
      try {
        const binary = this.environment.atob ? this.environment.atob(envelope.content.replace(/\s/g, '')) : globalThis.atob(envelope.content.replace(/\s/g, ''));
        envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
      } catch { throw new Error('未能讀取家庭課文檔，本機書架未有更改。'); }
    }
    const library = await decryptLibrary(envelope, pairing.key, this.environment.crypto);
    if (library.id !== pairing.id) throw new Error('配對連結與這個家庭書架不相符，原有課文已保留。');
    return library;
  }
  cleanFragment() {
    const location = this.environment.location;
    if (location?.hash && /(?:^#|&)family=|(?:^#|&)key=/.test(location.hash)) {
      this.environment.history?.replaceState?.(null, '', location.pathname + (location.search || ''));
    }
  }
  async initialize() {
    const incomingHash = this.environment.location?.hash || '';
    const hasPairing = /(?:^#|&)family=|(?:^#|&)key=/.test(incomingHash);
    if (!isManagerLocation(this.environment.location) && hasPairing) this.cleanFragment();
    try {
      this.record = await this.metadata.get();
      if (isManagerLocation(this.environment.location)) return await this.initializeManager();
      const rememberedReader = this.record?.mode === 'reader' && parsePairingHash(`#family=${encodeURIComponent(this.record.id)}&key=${encodeURIComponent(this.record.key)}`);
      if (rememberedReader) this.update({ mode: 'reader', connected: true, id: this.record.id, lastSynced: this.record.lastSynced || 0, status: '已記住家庭配對，正在檢查更新…' });
      if (hasPairing) {
        return await this.connect(incomingHash);
      }
      if (rememberedReader) {
        return await this.sync();
      }
      this.record = null;
      this.update({ mode: 'standalone', connected: false, status: '首次開啟電腦提供的配對連結，便可連接家庭書架。' });
      return { skipped: true };
    } catch (error) { this.update({ busy: false, status: error.message }); throw error; }
  }
  async connect(input) {
    let hash = input;
    if (typeof input === 'string' && !input.startsWith('#')) {
      try { hash = new URL(input).hash; } catch { hash = ''; }
    }
    const pairing = parsePairingHash(hash);
    if (!pairing) throw new Error('這個配對連結不完整，請從電腦重新複製整條連結。');
    if (this.inFlight || this.disconnecting) throw new Error('正在同步，請完成後再配對。');
    const generation = ++this.generation;
    this.update({ busy: true, status: '正在連接家庭書架…' });
    this.inFlight = (async () => { try {
      const library = await this.getRemote(pairing);
      if (generation !== this.generation) return { skipped: true };
      const result = await this.store.applyFamilyLibrary(library);
      if (generation !== this.generation) return { skipped: true };
      const record = { mode: 'reader', ...pairing, lastSynced: this.now() };
      await this.metadata.set(record);
      if (generation !== this.generation) return { skipped: true };
      this.record = record;
      this.lastAttempt = this.now();
      this.update({ mode: 'reader', id: pairing.id, connected: true, busy: false, lastSynced: record.lastSynced, status: '家庭書架已連接，以後開啟時會自動檢查更新。' });
      await this.onLibrary(result);
      return result;
    } catch (error) { this.update({ status: error.message }); throw error; }
    finally { this.inFlight = null; this.update({ busy: false }); } })();
    return this.inFlight;
  }
  async sync({ manual = false } = {}) {
    if (this.value.mode === 'manager') return { skipped: true };
    if (this.disconnecting) return { skipped: true };
    if (this.inFlight) return this.inFlight;
    if (!this.record || this.record.mode !== 'reader') return { skipped: true };
    if (!manual && this.now() - this.lastAttempt < COOLDOWN) return { skipped: true };
    const record = { ...this.record }, generation = this.generation;
    this.lastAttempt = this.now();
    this.update({ busy: true, status: '正在檢查家庭課文…' });
    this.inFlight = (async () => {
      try {
        const library = await this.getRemote(record);
        if (generation !== this.generation) return { skipped: true };
        const result = await this.store.applyFamilyLibrary(library);
        if (generation !== this.generation) return { skipped: true };
        record.lastSynced = this.now();
        await this.metadata.set(record);
        if (generation !== this.generation) return { skipped: true };
        this.record = record;
        this.update({ connected: true, lastSynced: record.lastSynced, status: '已取得最新家庭課文，可離線閱讀。' });
        await this.onLibrary(result);
        return result;
      } catch (error) { this.update({ status: error.message }); throw error; }
      finally { this.inFlight = null; this.update({ busy: false }); }
    })();
    return this.inFlight;
  }
  async disconnect() {
    if (this.value.mode === 'manager') throw new Error('電腦管理頁不需要解除 iPad 配對。');
    this.disconnecting = true;
    this.generation += 1;
    try {
      await this.inFlight?.catch(() => {});
      await this.metadata.clear(); this.record = null;
      this.update({ mode: 'standalone', connected: false, id: undefined, lastSynced: 0, status: '已解除連接，已下載課文仍保留在這部裝置。' });
    } finally { this.disconnecting = false; }
  }
  async managerSession(refresh = false) {
    const session = await this.request('/api/manager/session' + (refresh ? '?refresh=1' : ''));
    if (!session || typeof session.csrf !== 'string' || typeof session.id !== 'string' || !Number.isSafeInteger(session.revision) || session.revision < 0 || typeof session.pairingURL !== 'string' || !parsePairingHash(new URL(session.pairingURL).hash)) throw new Error('電腦管理服務的資料不完整，尚未更改書架。');
    this.session = session;
    this.update({ mode: 'manager', id: session.id, pairingURL: session.pairingURL, connected: true });
    return session;
  }
  async managerLibrary() {
    const library = validateFamilyLibrary(await this.request('/api/manager/library', { headers: { 'X-Study-Token': this.session.csrf } }));
    if (library.id !== this.session.id || library.revision !== this.session.revision) throw new Error('家庭書架版本已變更，本機草稿已保留，請再重新載入。');
    return library;
  }
  async adoptManagerLibrary(library, expectedBooks) {
    await this.store.replaceManagerLibrary({ books: library.books, expectedBooks });
    const record = { mode: 'manager', id: library.id, revision: library.revision, publishedSignature: await this.signature(library.books) };
    await this.metadata.set(record); this.record = record;
    this.update({ revision: record.revision, pending: false, conflict: false, status: library.revision ? '已載入已發布的家庭課文。' : '電腦管理已準備好，加入課文後便可發布。' });
    await this.onLibrary({ manager: true });
    return library;
  }
  async initializeManager() {
    this.update({ busy: true, status: '正在連接電腦的 GitHub 授權…' });
    try {
      const session = await this.managerSession();
      const books = await this.store.listBooks(), signature = await this.signature(books);
      const previous = this.record?.mode === 'manager' && this.record.id === session.id ? this.record : null;
      if (!previous) {
        const library = await this.managerLibrary();
        if (!books.length || signature === await this.signature(library.books)) return await this.adoptManagerLibrary(library, books);
        this.record = null;
        this.update({ conflict: true, pending: true, status: '這個電腦書架有未核對的草稿，請先備份，再重新載入已發布課文。' });
        return { conflict: true };
      }
      const pending = signature !== previous.publishedSignature;
      if (session.revision === previous.revision) {
        this.update({ revision: previous.revision, pending, conflict: false, status: pending ? '有本機修改，準備好後按「發布到 iPad」。' : '課文已與上次發布一致。' });
        return { pending };
      }
      if (!pending && session.revision > previous.revision) return await this.adoptManagerLibrary(await this.managerLibrary(), books);
      this.update({ revision: previous.revision, conflict: true, pending, status: '雲端版本與本機草稿不同，草稿已保留。請先備份，再重新載入已發布課文。' });
      return { conflict: true };
    } finally { this.update({ busy: false }); }
  }
  async markDraft(books) {
    if (this.value.mode !== 'manager') return;
    const pending = !this.record || await this.signature(books) !== this.record.publishedSignature;
    this.update({ pending, status: this.value.conflict ? this.value.status : (pending ? '有本機修改，準備好後按「發布到 iPad」。' : '課文已與上次發布一致。') });
  }
  async reloadManager() {
    if (this.value.mode !== 'manager' || this.value.busy) throw new Error('請等電腦管理準備完成後再試。');
    this.update({ busy: true });
    try {
      const books = await this.store.listBooks();
      await this.managerSession(true);
      return await this.adoptManagerLibrary(await this.managerLibrary(), books);
    }
    catch (error) { this.update({ status: error.message }); throw error; }
    finally { this.update({ busy: false }); }
  }
  async publish(books) {
    if (this.value.mode !== 'manager' || !this.session || !this.record) throw new Error('電腦管理尚未準備完成，本機草稿已保留。');
    if (this.value.busy) throw new Error('正在處理，請稍後再發布。');
    if (this.value.conflict) throw new Error('請先處理雲端版本差異，本機草稿已保留。');
    const clean = validateFamilyLibrary({ id: this.record.id, revision: this.record.revision, books: publicBooks(books) }).books;
    this.update({ busy: true, status: '正在加密並發布家庭課文…' });
    try {
      const result = await this.request('/api/manager/publish', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Study-Token': this.session.csrf }, body: JSON.stringify({ books: clean, expectedRevision: this.record.revision }) });
      if (result.id !== this.record.id || !Number.isSafeInteger(result.revision) || result.revision <= this.record.revision) throw new Error('發布回應未能確認，請重新開啟管理頁核對。本機草稿已保留。');
      this.record = { ...this.record, revision: result.revision, publishedSignature: await this.signature(clean) };
      await this.metadata.set(this.record);
      this.session.revision = result.revision;
      const pending = await this.signature(await this.store.listBooks()) !== this.record.publishedSignature;
      this.update({ revision: result.revision, pending, conflict: false, status: pending ? '已發布這次內容，電腦仍有較新的草稿需要再次發布。' : '已發布，iPad 開啟書架或按「立即更新課文」便可取得。' });
      return result;
    } catch (error) { this.update({ pending: true, status: error.message }); throw error; }
    finally { this.update({ busy: false }); }
  }
}
