import React, { useEffect, useState } from 'react';
import { Download, Trash2, WifiOff } from 'lucide-react';
import toast from 'react-hot-toast';
import { cacheRules, cachedRulesUpdatedAt, clearCachedRules, getCachedRules } from '../../utils/offlineRules';
import { useRuleStore } from '../../store/rules';

export default function OfflineStatus() {
  const [online, setOnline] = useState(navigator.onLine);
  const [cachedCount, setCachedCount] = useState(0);
  const [updatedAt, setUpdatedAt] = useState(null);
  const { fetchRules } = useRuleStore();

  const refreshCacheInfo = async () => {
    const rules = await getCachedRules();
    setCachedCount(rules.length);
    setUpdatedAt(cachedRulesUpdatedAt());
  };

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    refreshCacheInfo();
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  const saveForOffline = async () => {
    if (!navigator.onLine) return toast.error('Hubungkan ke internet untuk menyimpan data.');
    try {
      const response = await fetchRules({ is_active: true, limit: 100 });
      if (Array.isArray(response) && response.length) await cacheRules(response);
      await refreshCacheInfo();
      toast.success('Data yang dimuat tersimpan untuk akses offline.');
    } catch {
      toast.error('Gagal menyimpan data offline.');
    }
  };

  const clearOffline = async () => {
    await clearCachedRules();
    await refreshCacheInfo();
    toast.success('Cache peraturan offline dihapus.');
  };

  return (
    <div className="flex items-center gap-2">
      {!online && <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-1 text-xs font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"><WifiOff size={14} /> Offline · {cachedCount} data tersimpan</span>}
      {online && updatedAt && <span className="hidden text-xs text-gray-500 sm:inline">Offline: {cachedCount} peraturan tersimpan</span>}
      <button type="button" onClick={saveForOffline} disabled={!online} title="Simpan peraturan yang tersedia di daftar untuk offline" className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-blue-700 hover:bg-blue-50 disabled:opacity-50 dark:text-blue-300 dark:hover:bg-gray-700"><Download size={14} /> Simpan offline</button>
      {cachedCount > 0 && <button type="button" onClick={clearOffline} title="Hapus data peraturan dari perangkat ini" className="rounded p-1 text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700"><Trash2 size={14} /></button>}
    </div>
  );
}
