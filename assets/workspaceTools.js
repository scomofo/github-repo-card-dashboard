window.createWorkspaceTools = function createWorkspaceTools(context) {
  const {
    state, els, html, byId, body, notice, dialog, keyFor, appsRequest, localRequest, localManagerReady,
    button, active, showDialog, current, openDrawer, showToast, applyLink, readLocalStatus, libraryAction,
    report, renderApps, libraryOpen, render, redraw, save, invalidate, launched, failed, apps, prefs, jobs
  } = context;
  const collections = () => prefs().collections || [];
  const catalog = async () => localManagerReady() && state.server.appLibrary
    ? (await appsRequest('list')).apps || [] : [];
  const row = (name, text, controls = '') => `<div class="setting-row"><div><strong>${html(name)}</strong>
    ${text ? `<small>${html(text)}</small>` : ''}</div>${controls}</div>`;
  const actions = content => `<div class="local-buttons">${content}</div>`;
  const selected = () => collections().find(group => group.name === filter);
  let filter = '';
  let paletteOptions = [];
  let paletteCursor = 0;
  let paletteSession = 0;
  let editIndex = -1;
  let checkedUpdate;
  let launching = false;
  let session = 0;

  function drawCollections() {
    const list = collections();
    const group = selected();
    if (!group) filter = '';
    byId('collectionsBar').innerHTML = `
      ${list.length ? `<select id="collectionFilter" aria-label="Filter by collection">
        <option value="">All apps</option>${list.map(item =>
          `<option ${item === group ? 'selected' : ''} value="${html(item.name)}">${html(item.name)} (${item.keys.length})</option>`).join('')}
      </select>` : ''}
      ${group ? button('launch-group', 'Launch collection', '', { primary: true, disabled: launching }) + button('edit-group', 'Edit collection') : ''}
      ${button('new-group', 'New collection', '', { disabled: !apps().length })}
      ${gitUnavailable() ? guide('git') : button('disk', 'Disk usage')}`;
  }

  function editGroup(group) {
    editIndex = collections().indexOf(group);
    showDialog(group ? 'Edit collection' : 'New collection', `
      <label class="setting-row">Name <input id="collectionName" maxlength="48" value="${html(group?.name || '')}" placeholder="Morning workspace"></label>
      <p class="local-note">Choose the apps you want to start together. Each app uses its saved profile.</p>
      <div class="tool-choices">${apps().map(item => `<label><input type="checkbox" name="collectionItem"
        value="${html(keyFor(item))}" ${group?.keys.includes(keyFor(item)) ? 'checked' : ''}>
        <span>${html(item.name)}<small>${html(item.target || 'Checkout')}</small></span></label>`).join('')}</div>
      ${actions(button('save-group', 'Save collection', '', { primary: true }) + (group ? button('delete-group', 'Delete collection') : ''))}`);
    byId('collectionName').focus();
  }

  function saveGroup() {
    const name = byId('collectionName').value.trim();
    const list = collections();
    if (!name || name.length > 48 || /[\x00-\x1f]/.test(name)) throw new Error('Enter a collection name of up to 48 characters.');
    if (list.some((item, i) => i !== editIndex && item.name.toLowerCase() === name.toLowerCase())) {
      throw new Error('This name is already in use.');
    }
    const keys = [...body.querySelectorAll('[name="collectionItem"]:checked')].map(input => input.value);
    if (!keys.length || keys.length > 50) throw new Error('Select between 1 and 50 apps.');
    if (editIndex === -1 && list.length >= 100) throw new Error('You can save up to 100 collections.');
    list[editIndex < 0 ? list.length : editIndex] = { name, keys };
    prefs().collections = list;
    filter = name;
    refreshGroups();
  }

  function refreshGroups() {
    save();
    dialog.close();
    byId('appSearch').value = '';
    renderApps();
  }

  // The palette and collections can only launch local catalog entries or
  // checkouts already identified as runnable. Installation is never implied.
  async function quickLaunch(item, skipRunning) {
    const key = keyFor(item);
    const job = jobs().get(key);
    if (active(job)) {
      if (!skipRunning && job.url) {
        await localRequest('/api/local/processes', { action: 'open', key });
        return 'Opened';
      }
      return 'Already active';
    }
    if (item.missing) return 'Link missing. Repair it in My apps.';
    const mode = prefs().profiles[key]?.mode;
    const profile = item.modes?.includes(mode) ? mode : 'auto';
    try {
      if (item.id) await appsRequest('launch-linked', { id: item.id, profile });
      else await localRequest('/api/local/action', { action: 'launch', fullName: item.fullName, profile });
      launched(key);
      return item.kind === 'app' ? 'Sent to system' : 'Launch requested';
    } catch (error) {
      failed(key, error.message);
      throw error;
    }
  }

  async function launchGroup(name) {
    const group = collections().find(item => item.name === name);
    if (!group || launching) return;
    launching = true;
    const generation = showDialog(group.name, '<p>Loading apps…</p>');
    const progress = [];
    try {
      const available = new Map((await catalog()).map(item => [keyFor(item), item]));
      for (const key of group.keys) {
        if (!current(generation)) break;
        const item = available.get(key);
        body.innerHTML = progress.join('') + `<p>Starting ${html(item?.name || 'next app')}…</p>`;
        let result = 'Not in this library';
        let fix = item ? item.missing ? repairButton(item) : '' : button('edit-members', 'Edit collection', name);
        if (item) {
          try { result = await quickLaunch(item, true); }
          catch (error) {
            result = error.message;
            fix = item.kind === 'app' ? button('pick-repair', 'Choose replacement…', item.id)
              : button(item.id ? 'linked-doctor' : 'doctor', 'Fix app', item.id || key);
          }
        }
        progress.push(row(item?.name || key, result, fix));
      }
      if (current(generation)) {
        body.innerHTML = progress.join('');
        notice.textContent = 'Check My apps for live startup and readiness status.';
      }
    } finally {
      launching = false;
      if (libraryOpen()) drawCollections();
    }
  }

  function showPaletteResults(items) {
    const query = byId('paletteSearch').value.trim().toLowerCase().split(/\s+/);
    paletteOptions = items.filter(item => query.every(word =>
      (item.title + ' ' + item.detail).toLowerCase().includes(word))).slice(0, 60);
    paletteCursor = 0;
    byId('paletteResults').innerHTML = paletteOptions.map((entry, index) => `
      <button type="button" id="paletteItem${index}" role="option" aria-selected="${!index}" data-launcher="choose" data-key="${index}">
        <span>${html(entry.title)}<small>${html(entry.detail)}</small></span><span>${html(entry.action)}</span>
      </button>`).join('') || '<p class="local-note">No matches. Search by app, collection or repository name.</p>';
    byId('paletteSearch').setAttribute('aria-activedescendant', paletteOptions.length ? 'paletteItem0' : '');
  }

  async function palette() {
    const generation = showDialog('Quick launch', `
      <input role="combobox" aria-expanded="true" aria-controls="paletteResults" aria-label="Find apps, collections or repositories"
        type="search" autocomplete="off" id="paletteSearch" placeholder="Find apps, collections or repositories…">
      <div role="listbox" aria-label="Results" id="paletteResults"></div>
      <p class="local-note">↑ ↓ to select · Enter to open · Esc to close</p>`);
    paletteSession = generation;
    const search = byId('paletteSearch');
    search.focus();
    const entries = [];
    search.addEventListener('input', () => showPaletteResults(entries));
    search.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        dialog.close();
        return;
      }
      if (!paletteOptions.length || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Enter') return byId('paletteItem' + paletteCursor).click();
      byId('paletteItem' + paletteCursor).setAttribute('aria-selected', 'false');
      paletteCursor = (paletteCursor + (event.key === 'ArrowUp' ? -1 : 1) + paletteOptions.length) % paletteOptions.length;
      const option = byId('paletteItem' + paletteCursor);
      search.setAttribute('aria-activedescendant', option.id);
      option.setAttribute('aria-selected', 'true');
      option.scrollIntoView({ block: 'nearest' });
    });
    for (const repo of state.repos) {
      entries.push({ title: repo.fullName, detail: 'Repository', action: 'Details', repo });
    }
    showPaletteResults(entries);
    if (!state.server.appLibrary || !localManagerReady()) return;
    notice.textContent = 'Loading My apps…';
    const available = await catalog();
    if (!current(generation)) return;
    const keys = new Set(available.map(keyFor));
    for (const repo of state.repos) {
      const info = state.local.repos.get(repo.fullName);
      if (info?.verified && info.project?.canLaunch && !keys.has(repo.fullName)) {
        available.push({ kind: 'checkout', fullName: repo.fullName, name: repo.fullName, modes: info.project.modes });
      }
    }
    const favorites = new Set(prefs().favorites);
    available.sort((a, b) => Number(favorites.has(keyFor(b))) - Number(favorites.has(keyFor(a))));
    entries.unshift(...available.map(item => ({
      title: item.name, detail: item.kind === 'checkout' ? 'Project' : item.fullName || 'Linked app',
      action: item.missing ? 'Repair' : active(jobs().get(keyFor(item))) ? 'Open' : 'Launch', item
    })), ...collections().map(group => ({ title: group.name, detail: 'Collection', action: 'Launch all', group })));
    notice.textContent = '';
    showPaletteResults(entries);
  }

  async function choose(index) {
    if (!current(paletteSession)) return;
    const option = paletteOptions[index];
    if (!option) return;
    if (option.group) return launchGroup(option.group.name);
    if (option.item?.missing) return option.item.id ? repair(option.item.id) : locate(option.item.fullName);
    dialog.close();
    if (option.repo) {
      if (libraryOpen()) context.closeLocalLibrary();
      openDrawer(option.repo.id);
    } else {
      try {
        const message = await quickLaunch(option.item, false);
        showToast(option.title + ' · ' + message);
      } catch (error) {
        const item = option.item;
        if (dialog.open) return showToast(error.message);
        if (item.kind === 'app') return showDialog('Launch failed', `<p>${html(error.message)}</p>${actions(button('pick-repair', 'Choose replacement…', item.id))}`);
        return doctor(item.id || item.fullName, Boolean(item.id), '', error.message);
      }
    }
  }

  function repairButton(item) {
    return item.id ? button('repair-link', 'Repair link', item.id) : button('locate', 'Locate project…', item.fullName);
  }

  function repairNotice(item) {
    return `<div class="missing-link">${item.id ? 'App link unavailable' : 'Checkout unavailable'} ${repairButton(item)}</div>`;
  }

  function locate(fullName) {
    showDialog('Locate project', `<p>Choose the new folder for <strong>${html(fullName)}</strong>. This creates a trusted folder link and moves your launch preferences and collection memberships to it. Git updates still require the original checkout location.</p>
      ${actions(button('locate-checkout', 'Choose project folder…', fullName, { primary: true }) + button('close', 'Cancel'))}`);
  }

  async function locateCheckout(fullName) {
    const original = session;
    const result = await appsRequest('locate-checkout', { fullName });
    if (original !== session || result.cancelled) return;
    const key = keyFor(result.linkedApp);
    const replace = list => [...new Set(list.map(entry => entry === fullName ? key : entry))];
    const settings = prefs();
    for (const field of ['favorites', 'order', 'recent']) settings[field] = replace(settings[field]);
    for (const group of collections()) group.keys = replace(group.keys);
    if (settings.profiles[fullName]) {
      settings.profiles[key] = settings.profiles[fullName];
      delete settings.profiles[fullName];
    }
    save();
    applyLink(result);
    dialog.close();
    await refreshed(fullName);
    showToast(result.message);
  }

  async function repair(id) {
    const generation = showDialog('Repair app link', '<p>Looking for the app in common locations…</p>');
    let repairs;
    try { ({ repairs } = await appsRequest('repairs', { id })); }
    catch (error) {
      if (current(generation)) body.innerHTML = `<p>${html(error.message)}</p>${actions(button('pick-repair', 'Choose replacement…', id))}`;
      return;
    }
    if (!current(generation)) return;
    const item = repairs.find(item => item.id === id);
    if (!item) {
      body.innerHTML = '<p>The link is available again. Refresh My apps to view it.</p>';
      return;
    }
    body.innerHTML = `<p>The saved location for <strong>${html(item.name)}</strong> could not be opened.</p>
      <code>${html(item.target)}</code>
      <h3>Possible replacements</h3><p class="local-note">Verify the path before linking. Your profile, favorite and collections stay attached.</p>
      ${item.suggestions.map(match => row(match.name, match.target, button('accept-repair', 'Use this location', match.id))).join('')
        || '<p>No matches found. Choose the app or project in the system dialog.</p>'}
      ${actions(button('pick-repair', 'Choose replacement…', id))}`;
    body.dataset.repairId = id;
  }

  async function replaceLink(id, suggestionId) {
    const original = session;
    notice.textContent = suggestionId ? 'Checking replacement…' : 'Choose a trusted target in the system dialog.';
    const result = await appsRequest(suggestionId ? 'repair' : 'relink', { id, suggestionId });
    if (session !== original || result.cancelled) {
      notice.textContent = '';
      return;
    }
    applyLink(result);
    dialog.close();
    if (libraryOpen()) await libraryAction('list');
    if (state.quick === 'installed') render();
    redraw();
    showToast(result.message || 'Link repaired');
  }

  function repoTools(repo, fullName, busy) {
    const checkout = repo.installed && repo.verified;
    const linked = repo.linkedApp;
    const controls = [
      linked?.kind === 'folder' && !linked.missing ? button('linked-doctor', 'Linked app check', linked.id, { disabled: busy }) : '',
      checkout ? button('doctor', 'Dependency doctor', fullName, { disabled: busy }) : '',
      checkout && state.local.gitAvailable ? button('storage', 'Disk usage', fullName, { disabled: busy }) : '',
      checkout && repo.rollback ? button('rollback', 'Roll back', fullName, { disabled: busy }) : ''
    ].join('');
    return controls ? `<div class="local-buttons checkout-tools">${controls}</div>` : '';
  }

  function appTools(item, busy) {
    if (item.missing || item.kind === 'app') return '';
    if (item.id) return actions(button('linked-doctor', 'Dependency doctor', item.id, { disabled: busy }));
    const local = state.local.repos.get(item.fullName);
    return actions(button('doctor', 'Dependency doctor', item.fullName, { disabled: busy }) +
      (gitUnavailable() ? '' : button('storage', 'Disk usage', item.fullName, { disabled: busy }) +
        (!local || local.rollback ? button('rollback', 'Roll back', item.fullName, { disabled: busy }) : '')));
  }

  // Project metadata only selects from these known buttons. It can never supply
  // a download URL, a shell command or the path to a file for editing.
  const guides = {
    node: ['Get Node.js', 'https://nodejs.org/en/download'],
    npm: ['Set up npm', 'https://docs.npmjs.com/downloading-and-installing-node-js-and-npm'],
    pnpm: ['Set up pnpm', 'https://pnpm.io/installation'],
    yarn: ['Set up Yarn', 'https://yarnpkg.com/getting-started/install'],
    bun: ['Set up Bun', 'https://bun.sh/docs/installation'],
    python: ['Get Python', 'https://www.python.org/downloads/'],
    godot: ['Get Godot', 'https://godotengine.org/download/'],
    git: ['Get Git', 'https://git-scm.com/downloads']
  };
  function guide(id) {
    if (!Object.hasOwn(guides, id)) return '';
    const [name, url] = guides[id];
    return `<a class="setup-guide" href="${url}" target="_blank" rel="noopener noreferrer">${name} ↗</a>`;
  }

  const gitUnavailable = () => state.local.scanned && !state.local.gitAvailable;
  const repairNames = {
    'repair-dependencies': 'Reinstall dependencies', 'edit-config': 'Edit settings',
    'edit-manifest': 'Edit package.json', 'show-folder': 'Open folder',
    'godot-editor': 'Open Godot editor', 'repair-lockfile': 'Repair lockfile'
  };
  let diagnosis;
  let review;
  const fixButton = fix => guide(fix) || button('fix', Object.hasOwn(repairNames, fix)
    ? repairNames[fix] : 'Open folder', Object.hasOwn(repairNames, fix) ? fix : 'show-folder');

  function failureActions(message, { linked, key, result, jobKey }) {
    const options = [];
    if (/install\.log|Dependency installation failed|Project build failed|LOCKFILE_MISMATCH/.test(message)) {
      options.push(button('fix-log', 'Show setup log'));
    }
    if (/LOCKFILE_MISMATCH/.test(message)) options.push(fixButton('repair-lockfile'));
    if (/DISK_FULL/.test(message) && !gitUnavailable()) options.push(button('disk', 'Disk usage'));
    if (/NODE_VERSION|Node\.js is incompatible/.test(message)) options.push(guide('node'));
    if (/DEPENDENCY_CONFLICT|PACKAGE_VERSION|PLATFORM|script is unavailable/.test(message)) {
      options.push(fixButton('edit-manifest'));
    }
    if (/configuration is missing/i.test(message)) options.push(fixButton('edit-config'));
    if (result?.kind === 'godot' && /open the editor/i.test(message)) options.push(fixButton('godot-editor'));
    if (result?.kind === 'node' && !/LOCKFILE_MISMATCH/.test(message)) {
      if (/needs a build|script is unavailable/i.test(message) && context.modesFor(jobKey).includes('dev')) {
        options.push(button('fix-dev', 'Launch in development'));
      }
      if (/port .+in use/i.test(message)) {
        for (const job of jobs().values()) {
          if (active(job) && job.url) {
            const port = new URL(job.url).port;
            if (port && message.includes('Port ' + port + ' ')) {
              const name = apps().find(app => keyFor(app) === job.key)?.name || job.key;
              options.push(button('stop-conflict', 'Stop ' + name, job.key));
            }
          }
        }
        options.push(fixButton('edit-config'));
      } else if (!result.checks.some(check => check.fix === 'repair-dependencies')) {
        options.push(fixButton('repair-dependencies'));
      }
    }
    if (!linked && state.local.repos.get(key)?.rollback) options.push(button('rollback', 'Roll back', key));
    return options.join('');
  }

  async function showSetupLog() {
    if (!diagnosis || !current(diagnosis.generation)) return;
    const { generation, jobKey } = diagnosis;
    const result = await localRequest('/api/local/log', { fullName: jobKey });
    if (!current(generation)) return;
    const log = byId('fixLog');
    log.textContent = result.exists ? result.log : 'No setup log available yet.';
    log.hidden = false;
    log.scrollIntoView({ block: 'nearest' });
    log.scrollTop = log.scrollHeight;
  }

  async function stopConflict(key) {
    if (!diagnosis || !current(diagnosis.generation)) return;
    const { generation, key: project, linked } = diagnosis;
    await context.control('stop', key);
    if (current(generation)) await doctor(project, linked, 'Stopped the other server. Try launching again.');
  }

  async function doctor(key, linked, message = '', problem) {
    review = null;
    const generation = showDialog('Dependency doctor', '<p>Checking local requirements…</p>');
    const jobKey = linked ? 'linked/' + key : key;
    const app = apps().find(item => keyFor(item) === jobKey)
      || [...state.local.repos.values()].find(item => item.linkedApp?.id === key)?.linkedApp;
    const name = linked ? app?.name || 'Linked folder' : key;
    diagnosis = { key, linked, name, jobKey, generation };
    let result;
    try {
      result = linked ? await appsRequest('doctor', { id: key }) : await localRequest('/api/local/doctor', { fullName: key });
    } catch (error) {
      if (current(generation)) body.innerHTML = `<p>${html(error.message)}</p>${actions(
        (linked ? button('pick-repair', 'Choose replacement…', key) : guide('git')) + button('recheck', 'Check again'))}`;
      return;
    }
    if (!current(generation)) return;
    diagnosis.result = result;
    const job = jobs().get(jobKey);
    const failure = problem || context.lastError(jobKey) || (job?.status === 'failed' && job.message);
    const labels = { error: 'Missing or broken', warn: 'Review', ok: 'OK' };
    const tones = { error: 'danger', warn: 'warn', ok: 'ok' };
    const running = active(jobs().get(jobKey));
    const setup = result.checks.some(check => check.fix === 'show-folder');
    const supported = ['node', 'static', 'godot'].includes(result.kind);
    const controls = button('recheck', 'Check again') +
      (running ? button('stop-fix', 'Stop app') : supported ? button('fix-launch', 'Launch app') : '') +
      (setup ? '' : fixButton('show-folder')) +
      (!linked && !gitUnavailable() ? button('fix', state.server.platform === 'win32' ? 'Command Prompt' : 'Terminal', 'terminal') : '');
    body.innerHTML = `<p><strong>${html(name)}</strong> · ${html(result.kind || 'Project')}</p>
      ${failure && !message ? row('Last failure', failure, `<span class="check-actions">${failureActions(failure, diagnosis)}</span>`) : ''}
      ${result.checks.map(check => row(check.name, check.message,
        `<span class="check-actions"><span class="badge ${tones[check.status]}">${html(labels[check.status])}</span>
        ${check.status === 'ok' ? '' : fixButton(check.fix)}</span>`)).join('')}
      <p class="local-note">Checks don’t change files or display private values. After making changes, check again.</p>
      ${actions(controls)}<pre hidden id="fixLog" class="local-live-log"></pre>`;
    notice.textContent = message;
  }

  function reviewFix(fix) {
    if (!diagnosis || !current(diagnosis.generation)) return;
    const { name, result, jobKey } = diagnosis;
    const setup = fix === 'repair-dependencies';
    const lock = fix === 'repair-lockfile';
    if (!setup && !lock && fix !== 'edit-config') return runFix(fix);
    const running = (setup || lock) && active(jobs().get(jobKey));
    const description = setup
      ? `This runs ${html(result.manager || 'the selected package manager')} in the project folder. It can replace installed dependencies, download packages and run project setup and build scripts. Continue only if you trust this project.`
      : lock ? 'This can rewrite the project lockfile. Review the changes before reinstalling dependencies.'
      : 'Open .env or .env.local in your text editor. If neither exists, create .env with blank settings from the project template. Keep this file out of version control. Enter private values only in the editor.';
    const generation = showDialog(repairNames[fix], `<p><strong>${html(name)}</strong></p><p>${description}</p>
      ${running ? '<p>Stop the running app before changing its dependencies.</p>' : ''}
      ${actions((running ? button('stop-fix', 'Stop app') : button('confirm-fix', fix === 'edit-config' ? 'Open in editor' : repairNames[fix], '', { primary: true }))
        + button('recheck', 'Back to checks'))}`);
    diagnosis.generation = generation;
    review = { fix, generation };
  }

  async function runFix(fix) {
    if (!diagnosis || !current(diagnosis.generation)) return;
    const { linked, key, jobKey, name } = diagnosis;
    const changing = ['repair-dependencies', 'repair-lockfile', 'edit-config'].includes(fix);
    if (changing && (review?.fix !== fix || !current(review.generation))) return;
    review = null;
    const generation = showDialog('Fix app', `<p>${html(name)} · Working…</p>`);
    diagnosis.generation = generation;
    try {
      let result;
      if (fix === 'stop') {
        await context.control('stop', jobKey);
        result = { message: 'App stopped. Choose the fix to continue.' };
      } else if (['launch', 'dev', 'godot-editor'].includes(fix)) {
        const profile = fix === 'godot-editor' ? 'editor' : fix === 'dev' ? 'dev' : context.profile(jobKey) || 'auto';
        if (linked) await appsRequest('launch-linked', { id: key, profile });
        else await localRequest('/api/local/action', { action: 'launch', fullName: key, profile });
        launched(jobKey);
        if (current(generation)) dialog.close();
        showToast(name + ' · Launch requested');
        return;
      } else if (linked) {
        result = await appsRequest(fix, { id: key });
      } else if (['show-folder', 'terminal', 'repair-lockfile'].includes(fix)) {
        result = await localRequest('/api/local/action', { action: fix === 'show-folder' ? 'open' : fix, fullName: key });
      } else {
        result = await localRequest('/api/local/fix', { action: fix, fullName: key });
      }
      if (changing && !linked) await refreshed(key);
      if (current(generation)) await doctor(key, linked, result.message);
      else showToast(result.message);
    } catch (error) {
      if (!current(generation)) return;
      const options = failureActions(error.message, diagnosis);
      body.innerHTML = `<p class="launch-error">${html(error.message)}</p>${actions(
        options + fixButton('show-folder') +
        (!linked && !gitUnavailable() ? button('fix', 'Open terminal', 'terminal') : '') +
        (linked ? button('pick-repair', 'Choose replacement…', key) : '') + button('recheck', 'Back to checks'))}
        <pre hidden id="fixLog" class="local-live-log"></pre>`;
    }
  }

  const formatSize = size => {
    const i = Math.min(4, Math.floor(Math.log2(Math.max(1, size)) / 10));
    return (size / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][i];
  };
  const diskRequest = (fullName, items) => localRequest('/api/local/storage', { action: items ? 'clean' : 'scan', fullName, items });

  async function disk() {
    const generation = showDialog('Checkout disk usage', '<p>Finding local checkouts…</p>');
    const names = new Set([...state.local.repos.values()].filter(item => item.verified && item.installed).map(item => item.fullName));
    for (const app of await catalog()) if (app.kind === 'checkout' && !app.missing) names.add(app.fullName);
    if (!current(generation)) return;
    if (!names.size) {
      body.innerHTML = '<p>No local repository checkouts found. Linked apps outside your repository root are excluded.</p>';
      return;
    }
    const results = [];
    let total = 0;
    for (const name of names) {
      if (!current(generation)) return;
      notice.textContent = `Scanning ${results.length + 1} of ${names.size} · ${name}`;
      try {
        const result = await diskRequest(name);
        total += result.total;
        results.push({ name, total: result.total });
      } catch (error) {
        results.push({ name, message: error.message, total: 0 });
      }
      if (!current(generation)) return;
      body.innerHTML = `<h3>${formatSize(total)} in scanned checkouts</h3>` +
        results.sort((a, b) => b.total - a.total).map(item =>
          row(item.name, item.message || formatSize(item.total), item.message ? '' : button('storage', 'Manage', item.name))).join('');
      if (!localManagerReady()) break;
    }
    notice.textContent = 'File sizes include Git history. Linked apps outside your repository root are excluded.';
  }

  async function storage(fullName, items) {
    const generation = showDialog('Disk usage', `<p>${items ? 'Moving selected folders…' : 'Measuring files…'}</p>`);
    let result;
    try { result = await diskRequest(fullName, items); }
    catch (error) {
      if (current(generation)) body.innerHTML = `<p>${html(error.message)}</p>${actions(button('storage', 'Scan again', fullName)
        + (gitUnavailable() ? guide('git') : button('folder', 'Open folder', fullName)))}`;
      return;
    } finally { if (items) await refreshed(fullName); }
    if (!current(generation)) return;
    body.innerHTML = `<h3>${html(fullName)} · ${formatSize(result.total)}</h3>
      <p>${html(result.message)}</p><div class="tool-choices">
      ${result.items.map(item => `<label><input type="checkbox" name="trashItem" ${item.canClean ? '' : 'disabled'} value="${html(item.id)}">
        <span>${html(item.label)}${item.reason ? `<small>${html(item.reason)}</small>` : ''}</span>
        <strong>${formatSize(item.bytes)}</strong></label>`).join('')}</div>
      ${actions((result.items.some(item => item.canClean) ? button('review-clean', 'Review selection', fullName) : '') +
        (items ? button('doctor', 'Check app', fullName) : '') +
        (active(jobs().get(fullName)) ? button('stop-storage', 'Stop app and rescan', fullName) : ''))}`;
  }

  let trashSelection;
  function reviewCleanup(fullName) {
    const items = [...body.querySelectorAll('[name="trashItem"]:checked:not(:disabled)')].map(input => input.value);
    if (!items.length) throw new Error('Select the generated folders you want to move.');
    trashSelection = items;
    const trash = state.server.platform === 'win32' ? 'Recycle Bin' : 'Trash';
    showDialog('Review cleanup', `<p>Move these folders from <strong>${html(fullName)}</strong> to the ${trash}?</p>
      <ul>${items.map(name => `<li><code>${html(name)}</code></li>`).join('')}</ul>
      <p>Check for personal files inside these folders. You may need to reinstall dependencies or rebuild the app. Disk space is reclaimed when you empty the ${trash}.</p>
      ${actions(button('clean', 'Move to ' + trash, fullName, { primary: true }) + button('close', 'Cancel'))}`);
  }

  async function refreshed(fullName) {
    if (state.repos.some(repo => repo.fullName === fullName)) {
      try { await readLocalStatus([fullName]); } catch { /* Reconnect controls remain visible. */ }
    }
    invalidate(fullName);
    if (libraryOpen()) await libraryAction('list');
    redraw();
  }

  let checkpoint;
  async function rollback(fullName) {
    const generation = showDialog('Roll back update', '<p>Checking the current branch and saved version…</p>');
    let repos;
    try { ({ repos } = await localRequest('/api/local/status', { repos: [fullName] })); }
    catch (error) {
      if (current(generation)) body.innerHTML = `<p>${html(error.message)}</p>${actions(button('rollback', 'Check again', fullName))}`;
      return;
    }
    if (!current(generation)) return;
    const repo = repos[0];
    checkpoint = repo?.rollback;
    if (!checkpoint) {
      body.innerHTML = `<p>${html(repo?.state === 'blocked' && repo.message || 'No previous dashboard update matches this checkout, branch and commit.')}</p>
        ${gitUnavailable() ? guide('git') : ''}`;
      return;
    }
    const running = active(jobs().get(fullName));
    const blocked = repo.dirty || running;
    body.innerHTML = `<p>Restore <strong>${html(fullName)}</strong> on <strong>${html(checkpoint.branch)}</strong>?</p>
      ${row('Current commit', checkpoint.from)}${row('Previous commit', checkpoint.to)}
      <p>${checkpoint.managed ? 'The previous version’s project setup scripts will run again.' : 'Only the checkout source will change.'}
        This restores one prior revision. Private configuration and external data are outside the rollback.</p>
      ${running ? '<p>Stop the app before rolling back.</p>' + actions(button('stop-rollback', 'Stop app', fullName)) : ''}
      ${repo.dirty ? '<p>Save local changes before rolling back.</p>' + actions(button('folder', 'Open folder', fullName) + button('rollback', 'Check again', fullName)) : ''}
      ${actions(button('apply-rollback', 'Restore previous version', fullName, { primary: true, disabled: blocked }) + button('close', 'Cancel'))}`;
  }

  async function applyRollback(fullName) {
    const { from, to } = checkpoint;
    const generation = showDialog('Rolling back', '<p>Checking eligibility and restoring the previous version…</p>');
    state.local.pending.add(fullName);
    redraw();
    try {
      const result = await localRequest('/api/local/action', { action: 'rollback', fullName, from, to });
      if (current(generation)) showDialog('Rollback complete', `<p>${html(result.message)}</p>`);
      else showToast(result.message);
    } catch (error) {
      if (current(generation)) body.innerHTML = `<p class="launch-error">${html(error.message)}</p>${actions(
        button('doctor', 'Fix app', fullName) + button('folder', 'Open folder', fullName) + button('rollback', 'Check again', fullName))}`;
      else showToast(error.message);
    } finally {
      state.local.pending.delete(fullName);
      await refreshed(fullName);
    }
  }
  const menuEntries = () => prefs().favorites.slice(0, 100).map(key => ({
    key, profile: prefs().profiles[key]?.mode || 'auto'
  }));
  let menuState;
  let synced = '';
  let menuTimer;

  async function menuRequest(action) {
    const items = ['enable', 'sync'].includes(action) ? menuEntries() : undefined;
    const status = await localRequest('/api/local/menu', { action, items });
    menuState = status;
    if (items) synced = JSON.stringify(items);
    return status;
  }

  function syncMenu() {
    if (!menuState?.enabled || !localManagerReady() || synced === JSON.stringify(menuEntries())) return;
    menuRequest('sync').catch(report);
  }

  function menuControl() {
    if (!menuState?.supported) return '';
    const name = state.server.platform === 'win32' ? 'System tray' : 'Menu bar';
    const status = menuState.running ? 'Active' : menuState.enabled ? 'Starting' : 'Off';
    const text = menuState.enabled && !menuState.running && menuState.message ? menuState.message : status;
    return row(name, text, button(menuState.enabled ? 'disable-menu' : 'enable-menu', menuState.enabled ? 'Disable' : 'Enable'));
  }

  function settingsPanel() {
    if (!localManagerReady()) return '';
    return `<h3>Repo Dashboard</h3>
      <div id="desktopMenuSetting">${menuControl()}</div>
      ${menuState?.supported ? '<p class="local-note">Launch favorites, see active projects and check for updates while the dashboard service is running. The menu uses up to 100 favorites from this browser.</p>' : ''}
      ${actions(button('check-dashboard', 'Check for dashboard updates') + (gitUnavailable() ? guide('git') : button('disk', 'Disk usage')))}`;
  }

  async function setMenu(action) {
    clearTimeout(menuTimer);
    const status = await menuRequest(action);
    const control = byId('desktopMenuSetting');
    if (!control) return;
    control.innerHTML = menuControl();
    if (status.enabled && !status.running && !status.message) {
      menuTimer = setTimeout(() => setMenu('status').catch(report), 1000);
    }
  }

  async function checkDashboard() {
    checkedUpdate = null;
    const generation = showDialog('Dashboard update', '<p>Checking the official GitHub repository…</p>');
    let result;
    try { result = await localRequest('/api/local/dashboard-update', { action: 'check' }); }
    catch (error) {
      if (current(generation)) body.innerHTML = `<p>${html(error.message)}</p>${actions(button('check-dashboard', 'Check again') + (gitUnavailable() ? guide('git') : ''))}`;
      return;
    }
    if (!current(generation)) return;
    checkedUpdate = result;
    body.innerHTML = `${row('Installed', result.currentVersion)}
      ${row('GitHub main', result.latestVersion)}
      <p>${html(result.message)}</p>
      ${result.available ? `<h3>Review the update</h3>
        <p>${html(result.summary)}</p>
        <a target="_blank" rel="noopener noreferrer" href="https://github.com/scomofo/github-repo-card-dashboard/commit/${html(result.revision)}">View commit ${html(result.revision.slice(0, 8))} on GitHub</a>
        <p>Stop active projects first. Updating installs this exact revision, then stops the dashboard. Reopen it with your usual launcher. Your settings and installed projects stay in place.</p>
        ${actions(button('apply-dashboard', 'Install update and stop', '', { primary: true }) + button('close', 'Cancel'))}` : ''}`;
  }

  async function applyDashboard() {
    if (!checkedUpdate?.available) return;
    const { revision } = checkedUpdate;
    const generation = showDialog('Installing dashboard update', '<p>Downloading and validating the reviewed release. Keep this window open.</p>');
    try {
      const result = await localRequest('/api/local/dashboard-update', { action: 'apply', revision });
      checkedUpdate = null;
      if (result.updated) {
        state.server.online = false;
        redraw();
        showDialog('Update installed', `<p>${html(result.message)}</p>
          ${result.backupPath ? row('Previous dashboard', result.backupPath) : ''}
          <p>Restart Repo Dashboard with your usual launcher, then reload this page.</p>`);
      }
    } catch (error) {
      if (current(generation)) body.innerHTML = `<p>${html(error.message)}</p>${actions(button('check-dashboard', 'Check again'))}`;
      else report(error);
    }
  }

  async function handle(action, key, issue) {
    switch (action) {
      case 'palette': return palette();
      case 'choose': return choose(Number(key));
      case 'new-group': return editGroup();
      case 'edit-group': return editGroup(selected());
      case 'save-group': return saveGroup();
      case 'delete-group':
        return showDialog('Delete collection', `<p>Remove ${html(collections()[editIndex]?.name)} from your collections? All apps and files will be kept.</p>
          ${actions(button('remove-group', 'Remove collection') + button('close', 'Cancel'))}`);
      case 'remove-group':
        if (editIndex >= 0) collections().splice(editIndex, 1);
        filter = '';
        return refreshGroups();
      case 'launch-group': return launchGroup(filter);
      case 'locate': return locate(key);
      case 'locate-checkout': return locateCheckout(key);
      case 'repair-link': return repair(key);
      case 'accept-repair': return replaceLink(body.dataset.repairId, key);
      case 'pick-repair': return replaceLink(key);
      case 'fix-setup': return doctor(key, false, '', issue);
      case 'stop-conflict': return stopConflict(key);
      case 'doctor': case 'linked-doctor': return doctor(key, action === 'linked-doctor');
      case 'recheck': if (diagnosis && current(diagnosis.generation)) return doctor(diagnosis.key, diagnosis.linked); break;
      case 'fix': if (key === 'terminal' || Object.hasOwn(repairNames, key)) return reviewFix(key); break;
      case 'confirm-fix': if (review && current(review.generation)) return runFix(review.fix); break;
      case 'stop-fix': return runFix('stop');
      case 'fix-launch': return runFix('launch');
      case 'fix-dev': return runFix('dev');
      case 'fix-log': return showSetupLog();
      case 'edit-members': return editGroup(collections().find(group => group.name === key));
      case 'disk': return disk();
      case 'storage': return storage(key);
      case 'review-clean': return reviewCleanup(key);
      case 'clean': return storage(key, trashSelection);
      case 'folder': return localRequest('/api/local/action', { action: 'open', fullName: key });
      case 'stop-storage':
        await context.control('stop', key);
        if (dialog.open) return storage(key);
        break;
      case 'stop-rollback':
        await context.control('stop', key);
        if (dialog.open && checkpoint) return rollback(key);
        break;
      case 'rollback': return rollback(key);
      case 'apply-rollback': return applyRollback(key);
      case 'check-dashboard': return checkDashboard();
      case 'apply-dashboard': return applyDashboard();
      case 'enable-menu': return setMenu('enable');
      case 'disable-menu': return setMenu('disable');
    }
  }

  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (!dialog.open && !event.repeat) palette().catch(report);
    }
  });
  byId('collectionsBar').addEventListener('change', event => {
    if (event.target.id === 'collectionFilter') {
      filter = event.target.value;
      byId('appSearch').value = '';
      renderApps();
    }
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    clearTimeout(menuTimer);
    paletteOptions = [];
    checkedUpdate = null;
    trashSelection = null;
    checkpoint = null;
    diagnosis = review = null;
  });

  function connected() {
    byId('paletteShortcut').textContent = state.server.platform === 'darwin' ? '⌘ K' : 'Ctrl K';
    menuState = state.server.desktopMenu;
    if (menuState?.supported) menuRequest('status').then(syncMenu).catch(report);
  }

  function reset() {
    session++;
    diagnosis = review = null;
    filter = '';
    paletteOptions = [];
    byId('collectionsBar').replaceChildren();
  }

  return {
    handle, connected, reset, gitUnavailable, guide, drawCollections, appTools, repoTools, repairNotice, syncMenu, settingsPanel,
    refreshMenu() { if (menuState?.supported) setMenu('status').catch(report); },
    restored() { filter = ''; syncMenu(); },
    includes(key) { return !selected() || selected().keys.includes(key); },
    filtered() { return Boolean(selected()); }
  };
};
