// Keep browser preferences independent of GitHub credentials, session data and caches.
// Use the same allowlist when writing, exporting and importing a backup.
window.launcherSettings = (() => {
  const storageKey = 'repoDashboard.launcher.v1';
  const modes = { auto: 'Automatic', dev: 'Development', start: 'Start', production: 'Production', game: 'Play game', editor: 'Game editor' };
  const isKey = key => typeof key === 'string' && /^[\w-]{1,100}\/[\w.-]{1,128}$/.test(key);
  const validLabel = text => typeof text === 'string' && text.trim() && text.length <= 48 && !/[\x00-\x1f]/.test(text);
  const unique = (values, test) => Array.isArray(values) ? [...new Set(values.filter(test))].slice(0, 5000) : [];
  const pick = (values, value) => values.includes(value) ? value : values[0];

  function collections(raw) {
    const list = [];
    const names = new Set();
    for (const group of Array.isArray(raw) ? raw : []) {
      const name = validLabel(group?.name) && group.name.trim();
      if (!name || names.has(name.toLowerCase())) continue;
      const keys = unique(group.keys, isKey).slice(0, 50);
      if (!keys.length) continue;
      list.push({ name, keys });
      names.add(name.toLowerCase());
      if (list.length >= 100) break;
    }
    return list;
  }

  function normalize(raw) {
    const profiles = {};
    for (const [key, profile] of Object.entries(raw?.profiles || {})) {
      if (!isKey(key) || !profile) continue;
      const labels = {};
      for (const mode of Object.keys(modes)) {
        if (validLabel(profile.labels?.[mode])) labels[mode] = profile.labels[mode].trim();
      }
      profiles[key] = { mode: pick(Object.keys(modes), profile.mode), labels };
    }
    return {
      home: raw?.home === true,
      checks: pick([0, 15, 30, 60], raw?.checks),
      sort: pick(['custom', 'favorite', 'recent', 'name'], raw?.sort),
      collections: collections(raw?.collections),
      order: unique(raw?.order, isKey),
      favorites: unique(raw?.favorites, isKey),
      recent: unique(raw?.recent, isKey).slice(0, 100),
      profiles
    };
  }

  function read() {
    try { return normalize(JSON.parse(localStorage.getItem(storageKey))); }
    catch { return normalize(); }
  }

  function save(value) {
    localStorage.setItem(storageKey, JSON.stringify(normalize(value)));
  }

  function backup({ viewer, pins, theme, density, sort, autoRefresh }, preferences, links) {
    const account = typeof viewer === 'string' && /^[\w-]{1,100}$/.test(viewer) ? viewer.toLowerCase() : null;
    return {
      format: 'repo-dashboard', version: 1, account,
      pins: account ? unique([...pins], id => typeof id === 'string' && /^[\w=+-]{1,200}$/.test(id)) : [],
      settings: {
        theme: pick(['auto', 'dark', 'light'], theme),
        density: pick(['comfortable', 'compact'], density),
        sort: pick(['pushed', 'attention', 'name', 'stars', 'commits', 'issues', 'prs', 'created'], sort),
        autoRefresh: pick([0, 5, 15, 30], autoRefresh)
      },
      library: normalize(preferences),
      links: links ? {
        version: links.version,
        items: links.items.map(({ id, fullName, name, target, kind }) => ({ id, fullName, name, target, kind })),
        signature: links.signature
      } : null
    };
  }

  function parse(text) {
    const data = JSON.parse(text);
    if (data?.format !== 'repo-dashboard' || data.version !== 1 || !data.settings || !data.library
      || !Array.isArray(data.pins) || (data.links && (!Array.isArray(data.links.items) || data.links.version !== 1
        || typeof data.links.signature !== 'string'))) throw new Error('Choose a version 1 Repo Dashboard backup.');
    // Rebuild the document, never spread arbitrary JSON onto live state.
    const clean = backup({ ...data.settings, viewer: data.account, pins: data.pins }, data.library, data.links);
    if ((data.account && !clean.account) || data.pins.length !== clean.pins.length ||
      Object.keys(clean.settings).some(key => clean.settings[key] !== data.settings[key]) ||
      !['home', 'sort', 'checks'].every(key => data.library[key] === clean.library[key]) ||
      !['order', 'favorites', 'recent'].every(key => Array.isArray(data.library[key]) &&
        data.library[key].length === clean.library[key].length) ||
      (data.library.collections !== undefined && (!Array.isArray(data.library.collections)
        || data.library.collections.length !== clean.library.collections.length
        || data.library.collections.some((group, i) => group.keys.length !== clean.library.collections[i].keys.length))) ||
      !data.library.profiles || typeof data.library.profiles !== 'object' || Array.isArray(data.library.profiles) ||
      Object.entries(data.library.profiles).some(([key, profile]) => !isKey(key) || !Object.hasOwn(modes, profile?.mode)
        || !profile.labels || typeof profile.labels !== 'object' || Array.isArray(profile.labels)
        || Object.entries(profile.labels).some(([mode, label]) => !Object.hasOwn(modes, mode) || !validLabel(label)))) {
      throw new Error('Invalid dashboard preferences. Choose an unmodified backup.');
    }
    return clean;
  }

  return { modes, read, save, backup, parse };
})();
