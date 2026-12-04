/* ================= SESIÓN Y SINCRONIZACIÓN MULTI-USUARIO (TURNO) ================= */
(function (global) {
  'use strict';

  var API_BASE = 'https://animus-vault.jholguinx28.workers.dev';
  var PROFILE_API = API_BASE + '/api/turno/profile';
  var ICS_PROXY_API = API_BASE + '/api/turno/ics';
  var ACTIVE_USER_KEY = 'turno:active_user';

  function normalizeUsername(raw) {
    var u = String(raw || '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{2,32}$/.test(u)) return null;
    return u;
  }

  function uKey(username, suffix) {
    return 'turno:u:' + username + ':' + suffix;
  }

  function safeParse(str, fallback) {
    try {
      if (str === null || str === undefined || str === '') return fallback;
      var v = JSON.parse(str);
      return v === null || v === undefined ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function getActiveUsername() {
    try {
      return normalizeUsername(localStorage.getItem(ACTIVE_USER_KEY));
    } catch (e) {
      return null;
    }
  }

  function getProfile(username) {
    var u = username || getActiveUsername();
    if (!u) return null;
    try {
      return safeParse(localStorage.getItem(uKey(u, 'profile')), null);
    } catch (e) {
      return null;
    }
  }

  function saveLocalProfileMeta(profile) {
    if (!profile || !profile.username) return;
    var u = profile.username;
    var meta = {
      username: u,
      ics_url: profile.ics_url || '',
      config: profile.config || {},
      updated_at: profile.updated_at || null
    };
    try {
      localStorage.setItem(uKey(u, 'profile'), JSON.stringify(meta));
    } catch (e) {}
  }

  function getPersonalObj(username) {
    var u = username || getActiveUsername();
    if (!u) return {};
    try {
      var v = safeParse(localStorage.getItem(uKey(u, 'personal')), {});
      return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
    } catch (e) {
      return {};
    }
  }

  function savePersonalObj(obj, skipCloud) {
    var u = getActiveUsername();
    if (!u) return;
    var clean = (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
    try {
      localStorage.setItem(uKey(u, 'personal'), JSON.stringify(clean));
    } catch (e) {}
    if (!skipCloud) syncPatch({ personal_events: clean });
  }

  function getTasksArr(username) {
    var u = username || getActiveUsername();
    if (!u) return [];
    try {
      var v = safeParse(localStorage.getItem(uKey(u, 'tasks')), []);
      return Array.isArray(v) ? v : [];
    } catch (e) {
      return [];
    }
  }

  function saveTasksArr(arr, skipCloud) {
    var u = getActiveUsername();
    if (!u) return;
    var clean = Array.isArray(arr) ? arr : [];
    try {
      localStorage.setItem(uKey(u, 'tasks'), JSON.stringify(clean));
    } catch (e) {}
    if (!skipCloud) syncPatch({ tasks: clean });
  }

  function getICSCache(username) {
    var u = username || getActiveUsername();
    if (!u) return null;
    try {
      var o = safeParse(localStorage.getItem(uKey(u, 'ics')), null);
      return (o && typeof o.ics === 'string' && o.ics) ? o.ics : null;
    } catch (e) {
      return null;
    }
  }

  function saveICSCache(rawText, username) {
    var u = username || getActiveUsername();
    if (!u || !rawText) return;
    try {
      localStorage.setItem(uKey(u, 'ics'), JSON.stringify({ t: Date.now(), ics: String(rawText) }));
    } catch (e) {}
  }

  function getTheme(username) {
    var u = username || getActiveUsername();
    if (u) {
      var p = getProfile(u);
      if (p && p.config && (p.config.theme === 'light' || p.config.theme === 'dark' || p.config.theme === 'system')) {
        return p.config.theme;
      }
    }
    try {
      var legacy = localStorage.getItem('cambios-theme');
      if (legacy === 'light' || legacy === 'dark' || legacy === 'system') return legacy;
    } catch (e) {}
    return 'light';
  }

  function saveTheme(mode) {
    try { localStorage.setItem('cambios-theme', mode); } catch (e) {}
    var u = getActiveUsername();
    if (!u) return;
    var p = getProfile(u) || { username: u, ics_url: '', config: {} };
    p.config = Object.assign({}, p.config || {}, { theme: mode });
    saveLocalProfileMeta(p);
    syncPatch({ config: { theme: mode } });
  }

  async function fetchWithTimeout(url, opts, ms) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, ms || 9000);
    try {
      var merged = Object.assign({}, opts || {}, { signal: ctrl.signal });
      var res = await fetch(url, merged);
      clearTimeout(timer);
      return res;
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  }

  async function fetchCalendarICS(icsUrl) {
    var cleanUrl = String(icsUrl || '').trim();
    if (!/^https?:\/\//i.test(cleanUrl)) {
      return { ok: false, error: 'El link debe iniciar con https://' };
    }
    // 1. Intento directo
    try {
      var r1 = await fetchWithTimeout(cleanUrl, {}, 8000);
      if (r1.ok) {
        var t1 = await r1.text();
        if (t1 && t1.indexOf('BEGIN:VCALENDAR') !== -1) {
          return { ok: true, raw: t1 };
        }
      }
    } catch (e1) {}

    // 2. Respaldo proxy CORS en Cloudflare Worker
    try {
      var r2 = await fetchWithTimeout(ICS_PROXY_API + '?url=' + encodeURIComponent(cleanUrl), {}, 10000);
      if (r2.ok) {
        var t2 = await r2.text();
        if (t2 && t2.indexOf('BEGIN:VCALENDAR') !== -1) {
          return { ok: true, raw: t2 };
        }
      } else {
        var errJson = await r2.json().catch(function () { return null; });
        return { ok: false, error: (errJson && errJson.error) || ('Error HTTP ' + r2.status + ' al leer el calendario.') };
      }
    } catch (e2) {}

    return { ok: false, error: 'No se pudo descargar un calendario .ics válido desde ese link. Verifica que esté bien copiado.' };
  }

  function hydrateFromRemoteProfile(remote) {
    if (!remote || !remote.username) return null;
    var u = remote.username;

    var personal = (remote.personal_events && typeof remote.personal_events === 'object' && !Array.isArray(remote.personal_events))
      ? remote.personal_events
      : {};
    var tasks = Array.isArray(remote.tasks) ? remote.tasks : [];
    var patchNeeded = {};
    var needsUpload = false;

    // Migración única de datos locales previos para jholguin
    if (u === 'jholguin') {
      try {
        var migrated = localStorage.getItem(uKey(u, 'migrated_legacy'));
        if (!migrated) {
          var legPersonal = safeParse(localStorage.getItem('turno-personal'), null);
          if (legPersonal && typeof legPersonal === 'object' && Object.keys(legPersonal).length > 0 && Object.keys(personal).length === 0) {
            personal = legPersonal;
            patchNeeded.personal_events = personal;
            needsUpload = true;
          }
          var legTasks = safeParse(localStorage.getItem('turno_tasks_v1'), null);
          if (Array.isArray(legTasks) && legTasks.length > 0 && tasks.length === 0) {
            tasks = legTasks;
            patchNeeded.tasks = tasks;
            needsUpload = true;
          }
          var legIcs = safeParse(localStorage.getItem('turno-ics-cache'), null);
          if (legIcs && legIcs.ics && !getICSCache(u)) {
            saveICSCache(legIcs.ics, u);
          }
          localStorage.setItem(uKey(u, 'migrated_legacy'), '1');
        }
      } catch (e) {}
    }

    saveLocalProfileMeta(remote);
    try {
      localStorage.setItem(uKey(u, 'personal'), JSON.stringify(personal));
      localStorage.setItem(uKey(u, 'tasks'), JSON.stringify(tasks));
      if (remote.config && remote.config.theme) {
        localStorage.setItem('cambios-theme', remote.config.theme);
      }
    } catch (e) {}

    if (needsUpload) {
      fetchWithTimeout(PROFILE_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ action: 'sync', username: u }, patchNeeded))
      }, 9000).catch(function () {});
    }

    return getProfile(u);
  }

  async function loginUsername(rawUsername) {
    var u = normalizeUsername(rawUsername);
    if (!u) {
      return { ok: false, error: 'Escribe un username válido (solo letras, números, punto o guion, sin espacios).' };
    }
    try {
      var res = await fetchWithTimeout(PROFILE_API + '?username=' + encodeURIComponent(u), { cache: 'no-store' }, 9000);
      var data = await res.json().catch(function () { return null; });
      if (res.status === 404 || (data && data.exists === false)) {
        return { ok: false, error: 'Ese username no existe aún. Créalo en la pestaña "Crear perfil".' };
      }
      if (!res.ok || !data || !data.success || !data.profile) {
        return { ok: false, error: (data && data.error) || 'No se pudo consultar el perfil.' };
      }
      var prof = hydrateFromRemoteProfile(data.profile);
      try { localStorage.setItem(ACTIVE_USER_KEY, u); } catch (e) {}
      return { ok: true, profile: prof };
    } catch (err) {
      // Fallback offline si ya había entrado antes en este teléfono
      var cached = getProfile(u);
      if (cached) {
        try { localStorage.setItem(ACTIVE_USER_KEY, u); } catch (e) {}
        return { ok: true, profile: cached, offline: true };
      }
      return { ok: false, error: 'Sin conexión a internet para verificar tu username.' };
    }
  }

  async function registerUsername(rawUsername, rawIcsUrl) {
    var u = normalizeUsername(rawUsername);
    if (!u) {
      return { ok: false, error: 'Elige un username de 2 a 32 caracteres (letras, números, punto o guion, sin espacios).' };
    }
    var icsUrl = String(rawIcsUrl || '').trim();
    if (!/^https?:\/\//i.test(icsUrl)) {
      return { ok: false, error: 'Pega el link completo de tu calendario (https://...).' };
    }

    // Validar que el link ICS realmente sirva antes de crear el perfil
    var check = await fetchCalendarICS(icsUrl);
    if (!check.ok) {
      return { ok: false, error: check.error };
    }

    try {
      var res = await fetchWithTimeout(PROFILE_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'register',
          username: u,
          ics_url: icsUrl,
          config: { theme: getTheme(null), derivedRoutine: false }
        })
      }, 10000);
      var data = await res.json().catch(function () { return null; });
      if (!res.ok || !data || !data.success || !data.profile) {
        return { ok: false, error: (data && data.error) || 'No se pudo crear el perfil.' };
      }
      saveICSCache(check.raw, u);
      var prof = hydrateFromRemoteProfile(data.profile);
      try { localStorage.setItem(ACTIVE_USER_KEY, u); } catch (e) {}
      return { ok: true, profile: prof, rawIcs: check.raw };
    } catch (err) {
      return { ok: false, error: 'Error de red al guardar tu perfil. Revisa tu conexión.' };
    }
  }

  async function updateCalendarLink(newIcsUrl) {
    var u = getActiveUsername();
    if (!u) return { ok: false, error: 'No hay sesión activa.' };
    var icsUrl = String(newIcsUrl || '').trim();
    var check = await fetchCalendarICS(icsUrl);
    if (!check.ok) return { ok: false, error: check.error };

    saveICSCache(check.raw, u);
    var p = getProfile(u) || { username: u, config: {} };
    p.ics_url = icsUrl;
    saveLocalProfileMeta(p);

    try {
      var res = await fetchWithTimeout(PROFILE_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync', username: u, ics_url: icsUrl })
      }, 9000);
      var data = await res.json().catch(function () { return null; });
      if (res.ok && data && data.profile) {
        saveLocalProfileMeta(data.profile);
      }
    } catch (e) {}

    return { ok: true, rawIcs: check.raw };
  }

  var syncTimer = null;
  var pendingPatch = {};
  function syncPatch(patch) {
    var u = getActiveUsername();
    if (!u || !patch) return;
    if (patch.personal_events !== undefined) pendingPatch.personal_events = patch.personal_events;
    if (patch.tasks !== undefined) pendingPatch.tasks = patch.tasks;
    if (patch.ics_url !== undefined) pendingPatch.ics_url = patch.ics_url;
    if (patch.config !== undefined) {
      pendingPatch.config = Object.assign({}, pendingPatch.config || {}, patch.config);
    }
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () {
      var body = Object.assign({ action: 'sync', username: u }, pendingPatch);
      pendingPatch = {};
      fetchWithTimeout(PROFILE_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }, 9000).catch(function () {});
    }, 350);
  }

  async function pullRemote() {
    var u = getActiveUsername();
    if (!u) return null;
    try {
      var res = await fetchWithTimeout(PROFILE_API + '?username=' + encodeURIComponent(u), { cache: 'no-store' }, 8000);
      if (!res.ok) return null;
      var data = await res.json();
      if (data && data.success && data.profile) {
        return hydrateFromRemoteProfile(data.profile);
      }
    } catch (e) {}
    return null;
  }

  function logout() {
    try {
      localStorage.removeItem(ACTIVE_USER_KEY);
    } catch (e) {}
  }

  global.TurnoSession = {
    normalizeUsername: normalizeUsername,
    getActiveUsername: getActiveUsername,
    getProfile: getProfile,
    getPersonalObj: getPersonalObj,
    savePersonalObj: savePersonalObj,
    getTasksArr: getTasksArr,
    saveTasksArr: saveTasksArr,
    getICSCache: getICSCache,
    saveICSCache: saveICSCache,
    getTheme: getTheme,
    saveTheme: saveTheme,
    fetchCalendarICS: fetchCalendarICS,
    loginUsername: loginUsername,
    registerUsername: registerUsername,
    updateCalendarLink: updateCalendarLink,
    syncPatch: syncPatch,
    pullRemote: pullRemote,
    logout: logout
  };
})(window);
