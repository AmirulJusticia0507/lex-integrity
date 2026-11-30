const DB_NAME = 'lex-integrity-offline';
const STORE_NAME = 'rules';
const LEGACY_KEY = 'lex_offline_rules';
const MAX_CACHED_RULES = 3000;

function openDatabase() {
  if (!('indexedDB' in window)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const request = window.indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'rule_code' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
}

async function withStore(mode, action) {
  const db = await openDatabase();
  if (!db) return null;
  return new Promise((resolve) => {
    const transaction = db.transaction(STORE_NAME, mode);
    const result = action(transaction.objectStore(STORE_NAME));
    transaction.oncomplete = () => { db.close(); resolve(result?.result ?? null); };
    transaction.onerror = transaction.onabort = () => { db.close(); resolve(null); };
  });
}

function readLegacy() {
  try {
    const rules = JSON.parse(localStorage.getItem(LEGACY_KEY) || '[]');
    return Array.isArray(rules) ? rules : [];
  } catch {
    return [];
  }
}

export async function cacheRules(rules) {
  if (!Array.isArray(rules) || !rules.length) return;
  const db = await openDatabase();
  if (!db) {
    try {
      const merged = new Map(readLegacy().map((rule) => [rule.rule_code, rule]));
      rules.forEach((rule) => rule?.rule_code && merged.set(rule.rule_code, rule));
      localStorage.setItem(LEGACY_KEY, JSON.stringify([...merged.values()].slice(-MAX_CACHED_RULES)));
      localStorage.setItem(`${LEGACY_KEY}_updated`, new Date().toISOString());
    } catch { /* Cache bersifat tambahan; kuota browser dapat penuh. */ }
    return;
  }
  await new Promise((resolve) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    rules.forEach((rule) => rule?.rule_code && store.put(rule));
    transaction.oncomplete = () => { db.close(); resolve(); };
    transaction.onerror = transaction.onabort = () => { db.close(); resolve(); };
  });
  localStorage.setItem(`${LEGACY_KEY}_updated`, new Date().toISOString());
}

export async function getCachedRules() {
  const result = await withStore('readonly', (store) => store.getAll());
  return Array.isArray(result) ? result : readLegacy();
}

export async function getCachedRule(ruleCode) {
  const db = await openDatabase();
  if (!db) return readLegacy().find((rule) => rule.rule_code === ruleCode) || null;
  const result = await new Promise((resolve) => {
    const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(ruleCode);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => resolve(null);
    db.close();
  });
  return result || readLegacy().find((rule) => rule.rule_code === ruleCode) || null;
}

export async function clearCachedRules() {
  localStorage.removeItem(LEGACY_KEY);
  localStorage.removeItem(`${LEGACY_KEY}_updated`);
  await withStore('readwrite', (store) => store.clear());
}

export function cachedRulesUpdatedAt() {
  return localStorage.getItem(`${LEGACY_KEY}_updated`);
}
