/**
 * May Harvest Corporation - HR Forms Management System
 * Hybrid Dual-Cloud Engine: Render Backend + Supabase Cloud DB + Cloudflare Edge CDN (v2.0)
 * 
 * Features:
 * - 24/7 Availability even when Render spins down (Cloudflare + Supabase instant access)
 * - Real-time 2-way cloud database synchronization (Undertime, Gatepass, Leave, Admission)
 * - Non-destructive conflict resolution
 * - Automatic offline fallback to localStorage
 */

(function () {
  'use strict';

  const STORAGE_KEY = 'mhc_hr_forms_v1';
  const RENDER_SYNC_ENDPOINT = '/api/sync';
  const SUPABASE_URL = 'https://lcysyhklmwqgvnmxvfnn.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_ZH4P5PJw2bIt4ilD5uup6w_S6WBMjmM';
  const SUPABASE_ROOM = 'hr_forms';
  const SYNC_INTERVAL_MS = 60000;
  const DEBOUNCE_MS = 600;

  let supabaseClient = null;
  let isSyncing = false;
  let isApplyingCloudData = false;
  let syncTimeout = null;
  let lastServerUpdatedAt = '';

  // Initialize Supabase Client + Realtime
  function initSupabase() {
    try {
      if (window.supabase && window.supabase.createClient) {
        supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
        console.log('[MHC HR] Supabase Cloud Database Client Initialized.');
        if (supabaseClient.channel) {
          supabaseClient
            .channel('hr_forms_realtime')
            .on('postgres_changes', {
              event: '*',
              schema: 'public',
              table: 'party_sync',
              filter: 'room=eq.' + SUPABASE_ROOM
            }, () => {
              pullDataFromClouds(true);
            })
            .subscribe();
        }
      }
    } catch (e) {
      console.warn('[MHC HR] Supabase init skipped:', e.message);
    }
  }

  // Preserve native storage methods
  const origSetItem = localStorage.setItem.bind(localStorage);
  localStorage.setItem = function (key, value) {
    origSetItem(key, value);
    if (isApplyingCloudData) return;
    if (key === STORAGE_KEY) {
      schedulePushSync();
    }
  };

  function schedulePushSync() {
    if (syncTimeout) clearTimeout(syncTimeout);
    syncTimeout = setTimeout(pushDataToClouds, DEBOUNCE_MS);
  }

  async function pushDataToClouds() {
    if (isSyncing) return;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      data.lastUpdated = new Date().toISOString();

      isSyncing = true;
      let supaOk = false;
      let renderOk = false;

      // 1. Push to Supabase Cloud DB (Always online on Cloudflare)
      if (supabaseClient) {
        try {
          const { error } = await supabaseClient.from('party_sync').upsert({
            room: SUPABASE_ROOM,
            data: data,
            updated_at: data.lastUpdated
          });
          if (!error) {
            supaOk = true;
            lastServerUpdatedAt = data.lastUpdated;
          }
        } catch (supaErr) {
          console.warn('[MHC HR] Supabase push error:', supaErr);
        }
      }

      // 2. Push to Render Backend (if running / reachable)
      try {
        const res = await fetch(RENDER_SYNC_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data)
        });
        if (res.ok) renderOk = true;
      } catch (_) {}

      if (supaOk && renderOk) {
        setCloudStatus(true, 'Render + Supabase Synced');
      } else if (supaOk) {
        setCloudStatus(true, 'Supabase Cloud Synced');
      } else if (renderOk) {
        setCloudStatus(true, 'Render Synced');
      } else {
        setCloudStatus(true, 'Saved Locally');
      }
    } catch (e) {
      setCloudStatus(false, 'Local / Offline Mode');
    } finally {
      isSyncing = false;
    }
  }

  // Pull data from Supabase first (check ~50-byte updated_at before downloading full JSON), fallback to Render
  async function pullDataFromClouds(forceFull) {
    if (isSyncing) return;
    isSyncing = true;
    let cloudData = null;
    let source = '';

    // 1. Try Supabase
    if (supabaseClient) {
      try {
        if (!forceFull && lastServerUpdatedAt) {
          const { data: meta, error: metaErr } = await supabaseClient
            .from('party_sync')
            .select('updated_at')
            .eq('room', SUPABASE_ROOM)
            .maybeSingle();
          if (!metaErr && meta && meta.updated_at && meta.updated_at === lastServerUpdatedAt) {
            setCloudStatus(true, 'Supabase Cloud Connected');
            isSyncing = false;
            return;
          }
        }

        const { data, error } = await supabaseClient
          .from('party_sync')
          .select('data, updated_at')
          .eq('room', SUPABASE_ROOM)
          .maybeSingle();

        if (!error && data && data.data) {
          if (data.updated_at) lastServerUpdatedAt = data.updated_at;
          cloudData = data.data;
          source = 'Supabase';
        }
      } catch (e) {
        console.warn('[MHC HR] Supabase pull error:', e.message);
      }
    }

    // 2. If Supabase has no data or failed, try Render backend
    if (!cloudData) {
      try {
        const res = await fetch(RENDER_SYNC_ENDPOINT);
        if (res.ok) {
          const body = await res.json();
          if (body && body.data) {
            cloudData = body.data;
            source = 'Render';
          }
        }
      } catch (_) {}
    }

    if (cloudData) {
      isApplyingCloudData = true;
      try {
        const localRaw = localStorage.getItem(STORAGE_KEY);
        const localData = localRaw ? JSON.parse(localRaw) : { requests: {}, accounts: {}, audit: [], settings: {} };

        // Timestamp-aware non-destructive merge
        const merged = mergeHrDatasets(localData, cloudData);
        origSetItem(STORAGE_KEY, JSON.stringify(merged));

        if (window.LOCAL_DB) {
          Object.assign(window.LOCAL_DB, merged);
          if (typeof window._notifyCol === 'function') {
            window._notifyCol('requests');
            window._notifyCol('accounts');
            window._notifyCol('audit');
            window._notifyCol('settings');
          }
          if (typeof window.draw === 'function') {
            window.draw();
          }
        }

        setCloudStatus(true, source + ' Cloud Connected');
        console.log('[MHC HR] Synced with ' + source);
      } catch (err) {
        console.error('[MHC HR] Merge error:', err);
      } finally {
        setTimeout(() => { isApplyingCloudData = false; }, 150);
      }
    }

    isSyncing = false;
  }

  function parseTs(v) {
    if (!v) return 0;
    const t = new Date(v).getTime();
    return isNaN(t) ? 0 : t;
  }

  function reqLatestTs(r) {
    if (!r || typeof r !== 'object') return 0;
    let max = Math.max(parseTs(r.updatedAt), parseTs(r.filed));
    if (Array.isArray(r.history)) {
      for (let i = 0; i < r.history.length; i++) {
        const ht = parseTs(r.history[i] && r.history[i].ts);
        if (ht > max) max = ht;
      }
    }
    return max;
  }

  function hasNonEmptyProps(obj) {
    if (!obj || typeof obj !== 'object') return false;
    return Object.keys(obj).some(k => {
      if (k === '_updatedAt') return false;
      const v = obj[k];
      if (Array.isArray(v)) return v.length > 0;
      if (v && typeof v === 'object') return Object.keys(v).length > 0;
      return v !== '' && v != null;
    });
  }

  function mergeFormsMap(localForms, cloudForms) {
    const out = {};
    const keys = new Set([...Object.keys(cloudForms || {}), ...Object.keys(localForms || {})]);
    keys.forEach(k => {
      if (k === '_updatedAt') return;
      const lf = localForms && localForms[k];
      const cf = cloudForms && cloudForms[k];
      if (lf && !cf) { out[k] = lf; return; }
      if (cf && !lf) { out[k] = cf; return; }
      if (!lf && !cf) return;
      const lt = parseTs(lf._updatedAt);
      const ct = parseTs(cf._updatedAt);
      if (lt > ct) { out[k] = Object.assign({}, cf, lf); return; }
      if (ct > lt) { out[k] = Object.assign({}, lf, cf); return; }
      const mergedForm = Object.assign({}, lf, cf);
      ['code', 'rev', 'eff'].forEach(f => {
        if (!String(mergedForm[f] || '').trim() && String((lf || {})[f] || '').trim()) {
          mergedForm[f] = lf[f];
        }
      });
      out[k] = mergedForm;
    });
    const maxTs = Math.max(parseTs(localForms && localForms._updatedAt), parseTs(cloudForms && cloudForms._updatedAt));
    if (maxTs > 0) out._updatedAt = new Date(maxTs).toISOString();
    return out;
  }

  function mergeHrDatasets(local, cloud) {
    const lSet = (local && local.settings && typeof local.settings === 'object') ? local.settings : {};
    const cSet = (cloud && cloud.settings && typeof cloud.settings === 'object') ? cloud.settings : {};
    const resetAt = Math.max(
      parseTs(lSet && lSet.reset && lSet.reset.at),
      parseTs(cSet && cSet.reset && cSet.reset.at)
    );

    const lReq = (local && local.requests && typeof local.requests === 'object') ? local.requests : {};
    const cReq = (cloud && cloud.requests && typeof cloud.requests === 'object') ? cloud.requests : {};
    const requests = {};
    new Set([...Object.keys(cReq), ...Object.keys(lReq)]).forEach(id => {
      const lr = lReq[id];
      const cr = cReq[id];
      let chosen = null;
      if (lr && !cr) chosen = lr;
      else if (cr && !lr) chosen = cr;
      else if (lr && cr) {
        const lt = reqLatestTs(lr);
        const ct = reqLatestTs(cr);
        if (ct > lt) {
          chosen = cr;
        } else if (lt > ct) {
          chosen = lr;
        } else {
          const lh = Array.isArray(lr.history) ? lr.history.length : 0;
          const ch = Array.isArray(cr.history) ? cr.history.length : 0;
          chosen = ch >= lh ? cr : lr;
        }
      }
      if (!chosen) return;
      if (resetAt > 0 && reqLatestTs(chosen) <= resetAt) return;
      requests[id] = chosen;
    });

    const lAcc = (local && local.accounts && typeof local.accounts === 'object') ? local.accounts : {};
    const cAcc = (cloud && cloud.accounts && typeof cloud.accounts === 'object') ? cloud.accounts : {};
    const accounts = {};
    new Set([...Object.keys(cAcc), ...Object.keys(lAcc)]).forEach(id => {
      const la = lAcc[id];
      const ca = cAcc[id];
      if (la && !ca) { accounts[id] = la; return; }
      if (ca && !la) { accounts[id] = ca; return; }
      const lt = parseTs(la.updatedAt);
      const ct = parseTs(ca.updatedAt);
      if (lt > ct) accounts[id] = la;
      else accounts[id] = ca;
    });

    const settings = {};
    new Set(['app', 'forms', 'rev', 'reset', ...Object.keys(cSet), ...Object.keys(lSet)]).forEach(k => {
      const ls = lSet[k];
      const cs = cSet[k];
      if (!ls && !cs) return;
      if (ls && !cs) { settings[k] = ls; return; }
      if (cs && !ls) { settings[k] = cs; return; }
      const lHas = hasNonEmptyProps(ls);
      const cHas = hasNonEmptyProps(cs);
      const lt = parseTs(ls._updatedAt);
      const ct = parseTs(cs._updatedAt);
      if (lt > ct) {
        settings[k] = (k === 'forms') ? Object.assign({}, cs, ls) : ls;
      } else if (ct > lt) {
        settings[k] = (k === 'forms') ? Object.assign({}, ls, cs) : cs;
      } else if (lHas && !cHas) {
        settings[k] = ls;
      } else if (cHas && !lHas) {
        settings[k] = cs;
      } else if (k === 'forms') {
        settings[k] = mergeFormsMap(ls, cs);
      } else {
        settings[k] = cs;
      }
    });

    const audMap = new Map();
    const audList = []
      .concat(Array.isArray(cloud && cloud.audit) ? cloud.audit : [])
      .concat(Array.isArray(local && local.audit) ? local.audit : []);
    audList.forEach(item => {
      if (!item || typeof item !== 'object') return;
      const key = item.id || ((item.ts || '') + '|' + (item.by || '') + '|' + (item.act || ''));
      if (!audMap.has(key)) audMap.set(key, item);
    });
    const audit = Array.from(audMap.values())
      .sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')))
      .slice(0, 500);

    return {
      requests,
      accounts,
      audit,
      settings,
      lastUpdated: new Date().toISOString()
    };
  }

  function setCloudStatus(online, text) {
    let el = document.getElementById('cloud-sync-pill');
    if (!el) {
      el = document.createElement('div');
      el.id = 'cloud-sync-pill';
      el.style.cssText = 'position:fixed;bottom:14px;right:14px;background:#1b211c;border:1px solid #2f3a31;color:#9aa89d;font-size:11px;font-family:system-ui,sans-serif;padding:6px 12px;border-radius:20px;display:flex;align-items:center;gap:6px;z-index:99999;box-shadow:0 4px 12px rgba(0,0,0,0.15);transition:all .3s ease;pointer-events:none;';
      document.body.appendChild(el);
    }
    const dotColor = online ? '#4ade80' : '#f59e0b';
    el.innerHTML = '<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:' + dotColor + ';"></span><span>' + text + '</span>';
  }

  // Setup Supabase script tag dynamically
  function loadSupabaseScript() {
    if (window.supabase) {
      initSupabase();
      pullDataFromClouds(true);
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
    script.onload = () => {
      initSupabase();
      pullDataFromClouds(true);
    };
    script.onerror = () => {
      console.warn('[MHC HR] Could not load Supabase CDN, falling back to local/Render.');
      pullDataFromClouds(true);
    };
    document.head.appendChild(script);
  }

  window.MhcCloudSync = {
    push: schedulePushSync,
    pull: function () { return pullDataFromClouds(true); },
    forceSync: function () {
      if (syncTimeout) clearTimeout(syncTimeout);
      return pushDataToClouds();
    },
    status: setCloudStatus,
    _mergeHrDatasets: mergeHrDatasets
  };

  function startWatchdog() {
    setInterval(() => {
      if (!document.hidden) pullDataFromClouds(false);
    }, SYNC_INTERVAL_MS);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) pullDataFromClouds(false);
    });
  }

  // Run on load
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      loadSupabaseScript();
      startWatchdog();
    });
  } else {
    loadSupabaseScript();
    startWatchdog();
  }
})();
