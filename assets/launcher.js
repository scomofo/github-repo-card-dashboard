window.createLauncher = function createLauncher(dashboard) {
  const {
    state, els, escapeHtml: html, icon, localRequest, localManagerReady, libraryAction, runLocalAction,
    renderLocalViews, render, applyLink, loadPins, saveSettings, syncControls, applyTheme, showToast,
    canUpdateLocal, batchAction, scanLocalRepos, updateInstalledRepos, closeLocalLibrary, hydrateProjectIcons
  } = dashboard;
  const settings = window.launcherSettings;
  const byId = id => document.getElementById(id);
  const dialog = byId('launcherDialog');
  const body = byId('launcherBody');
  const notice = byId('launcherNotice');
  const summary = byId('launcherSummary');
  const keyFor = app => app.id ? 'linked/' + app.id : app.fullName;
  const libraryOpen = () => !els.localLibrary.classList.contains('hidden');
  const active = job => ['starting', 'running'].includes(job?.status);
  const appsRequest = (action, data = {}) => localRequest('/api/local/apps', { action, ...data });
  const jobsRequest = (action, key) => localRequest('/api/local/processes', { action, key });
  let prefs = settings.read();
  let apps = [];
  let jobs = new Map();
  const updates = new Map();
  const revisions = new Map();
  let suggestions = [];
  let pendingBackup;
  let reviewedUpdates;
  let dialogGeneration = 0;
  let sessionGeneration = 0;
  let started = false;
  let summaryContents;
  let lastCheck = 0;
  let checkPromise;
  let pollTimer;
  let pollRequest = 0;
  let checkTimer;
  let discoveryScope;
  let truncated = false;
  let discovering = false;
  const errors = new Map();
  const controlling = new Set();
  const workspace = window.createWorkspaceTools?.({
    ...dashboard, html, byId, dialog, body, notice, keyFor, active, appsRequest, button,
    showDialog, report, renderApps, libraryOpen, redraw, save, invalidate, launched, failed,
    control, profile, modesFor, lastError: key => errors.get(key), apps: () => apps, prefs: () => prefs, jobs: () => jobs,
    current: generation => dialog.open && generation === dialogGeneration
  });

  function save() {
    try { settings.save(prefs); workspace?.syncMenu(); }
    catch { showToast('Browser storage unavailable. Settings will last for this session.'); }
  }

  function button(action, text, key = '', { primary = false, disabled = false, title = '' } = {}) {
    return `<button type="button" data-launcher="${action}" data-key="${html(key)}"
      ${primary ? 'class="primary"' : ''} ${disabled ? 'disabled' : ''}
      ${title ? `aria-label="${html(title)}" title="${html(title)}"` : ''}>${html(text)}</button>`;
  }

  function showDialog(title, content) {
    byId('launcherTitle').textContent = title;
    body.innerHTML = content;
    notice.textContent = '';
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    return ++dialogGeneration;
  }

  function showLibrary(open) {
    els.app.classList.toggle('apps-view', open);
    els.app.classList.remove('library-updating');
    els.libraryToggle.innerHTML = open ? `${icon('repo')}Repositories` : `${icon('play')}My apps`;
    if (open) {
      poll();
      byId('appSearch').value = '';
      syncPreferences();
    } else {
      apps = [];
      errors.clear();
    }
    sync();
  }

  function syncPreferences() {
    byId('appHome').checked = prefs.home;
    byId('appSort').value = prefs.sort;
    clearInterval(checkTimer);
    if (prefs.checks) checkTimer = setInterval(() => checkUpdates(false), prefs.checks * 60000);
  }

  function modesFor(key) {
    const local = state.local.repos.get(key);
    const linked = !local && key.startsWith('linked/')
      ? [...state.local.repos.values()].find(repo => repo.linkedApp && keyFor(repo.linkedApp) === key) : null;
    const modes = local?.project?.modes || linked?.linkedApp?.modes || apps.find(app => keyFor(app) === key)?.modes;
    return [...new Set(['auto', ...(modes || []).filter(mode => Object.hasOwn(settings.modes, mode))])];
  }

  function profile(key, requested) {
    // Restart passes the selection captured before Stop, even if the user
    // switched views while the process was exiting. The installer revalidates it.
    if (requested) return requested === 'auto' ? undefined : requested;
    const mode = prefs.profiles[key]?.mode;
    return modesFor(key).includes(mode) && mode !== 'auto' ? mode : undefined;
  }

  function profileMenu(key, modes, busy) {
    if (modes.length < 2) return '';
    const saved = prefs.profiles[key]?.mode;
    const selection = modes.includes(saved) ? saved : 'auto';
    const labels = prefs.profiles[key]?.labels;
    return `<div class="local-buttons launch-modes">
      <select aria-label="Default launch profile" data-profile="${html(key)}" ${busy ? 'disabled' : ''}>
        ${modes.map(mode => `<option value="${html(mode)}" ${mode === selection ? 'selected' : ''}>${html(labels?.[mode] || settings.modes[mode])}</option>`).join('')}
      </select>${button('profiles', 'Profiles', key, { disabled: busy })}
    </div>`;
  }

  function editProfiles(key) {
    const labels = prefs.profiles[key]?.labels;
    showDialog('Launch profiles', `<p class="local-note">Name the launch options available for this app. The selected profile is used for one-click launches and double-clicks.</p>
      ${modesFor(key).map(mode => `<label class="setting-row">${html(settings.modes[mode])}
        <input data-label="${mode}" maxlength="48" placeholder="${html(settings.modes[mode])}" value="${html(labels?.[mode])}"></label>`).join('')}
      <div class="local-buttons">${button('save-profiles', 'Save names', key, { primary: true })}</div>`);
  }

  function statusBlock(key, name, busy, native = false, linkId) {
    const job = jobs.get(key);
    const working = busy || controlling.has(key) || !localManagerReady();
    const message = errors.get(key) || (job?.status === 'failed' ? job.message : '');
    const stateName = errors.has(key) && !active(job) ? 'Failed' : native ? 'Opens in system'
      : job?.checking ? 'Checking response…' : job?.ready ? 'Ready' : job?.url && job.ready === false ? 'Unverified'
      : ({ running: 'Running', starting: 'Starting', stopped: 'Stopped', failed: 'Failed' }[job?.status] || 'Stopped');
    return `<div class="app-runtime">
      <div class="local-buttons">
        ${name ? `<strong>${html(name)}</strong>` : ''}
        <span class="badge ${job?.checking || job?.url && job.ready === false ? 'warn' : active(job) ? 'ok' : message ? 'danger' : ''}">${stateName}</span>
        ${active(job) && job.url ? button('open', 'Open', key, { disabled: working, primary: true }) : ''}
        ${active(job) ? button('restart', 'Restart', key, { disabled: working }) + button('stop', 'Stop', key, { disabled: working }) : ''}
      </div>
      ${job?.url && job.ready === false ? `<p class="local-note">${html(job.message)}</p>` : ''}
      ${job?.url && job.message?.startsWith('Running. Open') ? `<p class="local-note">Open ${html(job.url)} in your browser.</p>` : ''}
      ${message ? `<div role="status" class="launch-error">${html(message)}</div>` : ''}
      ${message || (job?.url && job.ready === false && !job.checking) ? `<div class="local-buttons">${native
        ? button('pick-repair', 'Choose replacement…', linkId, { disabled: working })
        : button(linkId ? 'linked-doctor' : 'doctor', 'Fix app', linkId || key, { disabled: working })}</div>` : ''}
      ${native ? '' : profileMenu(key, modesFor(key), working)}
    </div>`;
  }

  function updateButton(key, busy) {
    const result = updates.get(key);
    const label = { available: 'Update available', current: 'Up to date', unknown: 'Check failed', blocked: 'Needs attention' }[result?.status];
    return `<div class="local-buttons preview-link">
      ${label ? `<span class="badge ${result.status === 'available' ? 'info' : result.status === 'current' ? 'ok' : 'warn'}" title="${html(result.message)}">${label}</span>` : ''}
      ${button('preview', 'Preview update', key, { disabled: busy || !localManagerReady() })}
    </div>`;
  }

  function card(repo, fullName, busy) {
    if (!repo || !localManagerReady()) return '';
    const linked = repo.linkedApp;
    const checkout = repo.project?.canLaunch || repo.project?.ready || jobs.has(fullName);
    const both = linked && checkout;
    return [
      linked?.missing ? workspace?.repairNotice(linked) : linked ? statusBlock(keyFor(linked), both ? 'Linked' : '', busy, linked.kind === 'app', linked.id) : '',
      checkout && state.server.appLibrary ? statusBlock(fullName, both ? 'Checkout' : '', busy) : '',
      repo.installed && state.local.gitAvailable && repo.state !== 'blocked' ? updateButton(fullName, busy) : '',
      workspace?.repoTools(repo, fullName, busy)
    ].join('');
  }

  function sortedApps() {
    const needle = byId('appSearch').value.trim().toLowerCase();
    const order = { custom: prefs.order, favorite: prefs.favorites, recent: prefs.recent }[prefs.sort] || [];
    const rank = new Map(order.map((key, index) => [key, index]));
    return apps.filter(app => (!workspace || workspace.includes(keyFor(app))) &&
      [app.name, app.fullName, app.target].some(value => value?.toLowerCase().includes(needle)))
      .sort((a, b) => (rank.get(keyFor(a)) ?? Infinity) - (rank.get(keyFor(b)) ?? Infinity) || a.name.localeCompare(b.name));
  }

  function renderApps(items) {
    if (items) apps = items;
    if (!libraryOpen()) return;
    workspace?.drawCollections();
    const visible = sortedApps();
    const custom = prefs.sort === 'custom' && !byId('appSearch').value.trim() && !workspace?.filtered();
    els.appList.innerHTML = visible.map((item, i) => {
      const key = keyFor(item);
      const checkout = item.kind === 'checkout';
      const favorite = prefs.favorites.includes(key);
      const busy = controlling.has(key) || state.local.pending.has(item.fullName) || state.local.bulk;
      const detail = checkout ? (item.manual ? 'Local project' : 'Dashboard installation') : [item.fullName, item.target].filter(Boolean).join(' · ');
      const title = checkout ? item.fullName.split('/')[1] : item.name;
      const image = checkout && state.local.repos.get(key)?.icon;
      return `<article class="app-row" data-app-key="${html(key)}">
        <div class="app-intro">
          <span class="app-art">${image ? `<img data-project-icon="${html(key)}" alt="">` : icon(checkout ? 'repo' : item.kind === 'folder' ? 'layers' : 'play')}</span>
          <div><strong>${html(title)}</strong><small>${html(checkout ? item.fullName : detail)}</small></div>
          <button class="ghost favorite" type="button" data-launcher="favorite" data-key="${html(key)}"
            aria-label="Favorite ${html(title)}" aria-pressed="${favorite}">${favorite ? '★' : '☆'}</button>
        </div>
        ${checkout ? `<small>${detail}</small>` : ''}
        ${item.missing ? workspace?.repairNotice(item) : statusBlock(key, '', busy, item.kind === 'app', item.id)}
        ${checkout && !workspace?.gitUnavailable() ? updateButton(key, busy) : ''}
        ${workspace?.appTools(item, busy) || ''}
        <div class="local-buttons app-actions">
          ${item.missing || active(jobs.get(key)) ? '' : `<button class="primary" type="button" data-app-action="${checkout ? 'launch' : 'launch-linked'}"
            data-id="${html(item.id)}" data-full-name="${html(item.fullName)}" ${busy || !localManagerReady() ? 'disabled' : ''}
            aria-label="Launch ${html(item.name)}">${icon('play')}Launch app</button>`}
          ${checkout ? '' : `<button type="button" data-app-action="unlink" data-id="${html(item.id)}" ${busy || active(jobs.get(key)) ? 'disabled' : ''}>Unlink</button>`}
          ${custom && visible.length > 1 ? `<div class="app-move">
            ${button('earlier', '←', key, { disabled: !i, title: 'Move earlier' })}
            ${button('later', '→', key, { disabled: i === visible.length - 1, title: 'Move later' })}
          </div>` : ''}
        </div>
      </article>`;
    }).join('') || `<p class="local-note">${apps.length ? 'No matching apps.' : 'Link an existing app or install one from a repository card.'}</p>`;
    hydrateProjectIcons(els.appList);
    sync();
    if (items !== undefined && prefs.checks && !lastCheck && !checkPromise && apps.some(item => item.kind === 'checkout')) checkUpdates(false);
  }

  function redraw() {
    renderLocalViews();
    if (libraryOpen()) renderApps();
  }

  function launched(key) {
    errors.delete(key);
    prefs.recent = [key, ...prefs.recent.filter(item => item !== key)].slice(0, 100);
    save();
    if (libraryOpen()) renderApps();
    poll();
  }

  function activeLink(item) {
    return item && active(jobs.get(keyFor(item)));
  }

  function openActive(key) {
    const job = jobs.get(key);
    if (!active(job)) return false;
    if (job.url) control('open', key).catch(report);
    else showToast(job.status === 'starting' ? 'This app is starting.' : 'This app is running. Choose Restart to launch it again.');
    return true;
  }

  function failed(key, message) {
    errors.set(key, message);
    if (libraryOpen()) renderApps();
  }

  // Refresh only on a state transition. Avoid resetting search, focus and open
  // selects on every poll. Include jobs started in other tabs on this server.
  async function poll() {
    clearTimeout(pollTimer);
    if (!localManagerReady()) return;
    const id = ++pollRequest;
    try {
      const { processes = [] } = await jobsRequest('list');
      if (id !== pollRequest) return;
      const next = new Map(processes.map(job => [job.key, job]));
      const changed = processes.length !== jobs.size || processes.some(job =>
        JSON.stringify(job) !== JSON.stringify(jobs.get(job.key)));
      if (changed) {
        jobs = next;
        for (const repo of state.local.repos.values()) {
          if (jobs.has(repo.fullName) || (repo.linkedApp && jobs.has(keyFor(repo.linkedApp)))) {
            if (!state.local.pending.has(repo.fullName)) state.local.launchMessages.delete(repo.fullName);
          }
        }
        redraw();
      }
    } catch {
      if (!localManagerReady()) redraw();
    } finally {
      if (id === pollRequest && localManagerReady()) {
        pollTimer = setTimeout(poll, processesActive() ? 1600 : 12000);
      }
    }
  }

  function processesActive() {
    return [...jobs.values()].some(active);
  }

  async function control(action, key) {
    if (controlling.has(key)) return;
    const job = jobs.get(key);
    const entry = apps.find(app => keyFor(app) === key);
    const repo = [...state.local.repos.values()].find(item =>
      item.fullName === key || item.linkedApp && keyFor(item.linkedApp) === key);
    if (action === 'restart' && (!entry && !repo || state.local.bulk || state.local.libraryBusy ||
      state.local.scanning || state.local.pending.has(repo?.fullName))) {
      throw new Error('Wait for other actions to finish, then refresh the app before restarting.');
    }
    if (!active(job)) return;
    const selected = profile(key) || 'auto';
    controlling.add(key);
    redraw();
    try {
      const result = await jobsRequest(action === 'open' ? 'open' : 'stop', key);
      if (action === 'restart') {
        // Relaunch through the normal verified checkout or saved link, never
        // replay old executable paths, environment variables or arguments.
        if (entry) {
          await libraryAction(entry.id ? 'launch-linked' : 'launch', { ...entry, profile: selected });
        } else {
          await runLocalAction(repo.fullName, key === repo.fullName ? 'launch' : 'launch-linked', { profile: selected });
        }
      } else showToast(result.message);
    } finally {
      controlling.delete(key);
      await poll();
      redraw();
    }
  }

  function checkoutNames() {
    if (workspace?.gitUnavailable()) return [];
    const known = state.repos.map(repo => state.local.repos.get(repo.fullName));
    return [...new Set([
      ...known.filter(repo => repo?.installed && repo.state !== 'blocked').map(repo => repo.fullName),
      ...apps.filter(item => item.kind === 'checkout' && !item.missing).map(item => item.fullName)
    ])];
  }

  function sync() {
    const names = checkoutNames();
    const available = names.filter(name => updates.get(name)?.status === 'available').length;
    const running = [...jobs.values()].filter(job => active(job) &&
      (names.includes(job.key) || apps.some(app => keyFor(app) === job.key) ||
        [...state.local.repos.values()].some(repo => repo.linkedApp && keyFor(repo.linkedApp) === job.key))).length;
    const results = names.filter(name => updates.has(name));
    const unknown = results.filter(name => ['blocked', 'unknown'].includes(updates.get(name)?.status)).length;
    const checks = checkPromise ? 'Checking…' : results.length
      ? `${available} update${available === 1 ? '' : 's'}${unknown ? ` · ${unknown} need attention` : ''}${lastCheck ? ' · ' + new Date(lastCheck).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}` : '';
    suggestions = suggestions.filter(item => !state.local.repos.get(item.fullName)?.linkedApp);
    const links = suggestions.length;
    const contents = !localManagerReady() ? '' : [
      workspace?.gitUnavailable() ? workspace.guide('git') : '',
      running ? `<span class="badge ok">${running} active</span>` : '',
      links ? button('suggestions', `Review ${links} app ${links === 1 ? 'match' : 'matches'}`) : '',
      names.length ? button('check', 'Check for updates', '', { disabled: Boolean(checkPromise) }) : '',
      checks ? `<span class="local-note" role="status">${html(checks)}</span>` : ''
    ].join('');
    if (summaryContents !== contents) {
      summaryContents = contents;
      summary.innerHTML = contents;
    }
  }

  function invalidate(name) {
    revisions.set(name, (revisions.get(name) || 0) + 1);
    updates.delete(name);
    lastCheck = 0;
  }

  async function checkUpdates(manual = true) {
    if (checkPromise) return checkPromise;
    if (!localManagerReady() || state.local.bulk) return;
    const names = checkoutNames();
    if (!names.length) return;
    const generation = sessionGeneration;
    const signal = state.session?.signal;
    const atStart = new Map(revisions);
    checkPromise = (async () => {
      for (let i = 0; i < names.length; i += 50) {
        const { repos } = await localRequest('/api/local/check-updates', { repos: names.slice(i, i + 50) }, signal);
        if (generation !== sessionGeneration) return;
        for (const result of repos || []) {
          const name = result.fullName;
          if (atStart.get(name) === revisions.get(name)) updates.set(name, result);
        }
      }
      lastCheck = Date.now();
    })().catch(error => {
      if (manual && !signal?.aborted) showToast(error.message);
    }).finally(() => {
      if (generation === sessionGeneration) {
        checkPromise = null;
        redraw();
      }
    });
    sync();
    return checkPromise;
  }

  function previewDetails(result) {
    const { commits = [], files = [], dependencies = [], dependencyChanges = [] } = result;
    const list = (title, rows) => rows.length ? `<h3>${html(title)}</h3><ul class="change-list">${rows.map(row => `<li>${row}</li>`).join('')}</ul>` : '';
    return `<p>${html(result.message)}</p>
      ${list('Dependency changes', dependencyChanges.map(change =>
        `<strong>${html(change.name)}</strong> ${html(change.from ?? 'New')} → ${html(change.to ?? 'Removed')}
         <small>${html(change.file)} · ${html(change.section)}</small>`))}
      ${list('Dependency files', dependencies.map(file => html(file)))}
      ${result.dependencyChangesIncomplete ? '<p class="local-note">Some manifests could not be compared. Review the dependency files before updating.</p>' : ''}
      ${list('Incoming commits · ' + (result.commitCount ?? commits.length), commits.map(commit =>
        `<code>${html(commit.sha.slice(0, 8))}</code> ${html(commit.subject)}`))}
      ${list('Changed files · ' + (result.fileCount ?? files.length), files.map(file =>
        `<code>${html(file.status)}</code> ${html(file.path)}`))}
      ${result.truncated ? '<p class="local-note">Only the first changes are shown.</p>' : ''}`;
  }

  async function preview(fullName, action, fromBatch = false) {
    const generation = showDialog('Update preview', `<p>${html(fullName)}</p><p>Comparing the remote branch with your checkout…</p>`);
    const signal = state.session?.signal;
    let result;
    try {
      result = await localRequest('/api/local/preview-update', { fullName }, signal);
    } catch (error) {
      result = { status: 'unknown', message: error.message };
    }
    if (generation !== dialogGeneration || signal?.aborted || !dialog.open) return;
    revisions.set(fullName, (revisions.get(fullName) || 0) + 1);
    updates.set(fullName, result);
    const repo = state.local.repos.get(fullName);
    const allow = canUpdateLocal(repo) && ['available', 'current'].includes(result.status);
    const operation = action || batchAction(repo);
    const setup = operation === 'update-app';
    body.innerHTML = `<strong>${html(fullName)}</strong>
      ${previewDetails(result)}
      ${allow ? `<p class="local-note">${setup ? 'Update app also runs the project’s setup scripts.' : 'This updates source files only.'} Git will check the branch again before updating.</p>` : ''}
      <div class="local-buttons">
        ${result.status === 'unknown' ? button('preview', 'Retry preview', fullName) : ''}
        ${fromBatch ? button('batch', 'Back to updates') : ''}
        ${!fromBatch && allow ? button(operation, setup ? 'Update app' : 'Update source only', fullName, { primary: true }) : ''}
      </div>`;
    redraw();
  }

  async function previewBatch() {
    const eligible = state.repos.map(repo => state.local.repos.get(repo.fullName)).filter(canUpdateLocal);
    const generation = showDialog('Review installed updates', '<p>Checking remote branches…</p>');
    if (!lastCheck || Date.now() - lastCheck > 60000 || eligible.some(repo => !updates.has(repo.fullName))) await checkUpdates();
    if (generation !== dialogGeneration || !dialog.open) return;
    reviewedUpdates = new Map(eligible.map(repo => [repo.fullName, batchAction(repo)]));
    body.innerHTML = `<p>Review changes for individual checkouts before updating. The dashboard will recheck every installed repository and skip unsafe updates.</p>
      ${eligible.map(repo => {
        const result = updates.get(repo.fullName);
        return `<div class="setting-row"><div><strong>${html(repo.fullName)}</strong>
          <small>${batchAction(repo) === 'update-app' ? 'Source and setup scripts' : 'Source only'} · ${html(result?.message || 'Check unavailable')}</small></div>
          ${button('batch-detail', 'Preview', repo.fullName)}</div>`;
      }).join('')}
      <div class="local-buttons">${button('update-all', 'Update installed', '', { primary: true })}</div>`;
  }
  function showSuggestions() {
    showDialog('Installed apps', `<p>Review the path before linking a match. Only link apps or projects you trust.</p>
      ${suggestions.map(item => `<div class="setting-row">
        <div><strong>${html(item.fullName)}</strong><small>${html(item.kind === 'folder' ? 'Project' : 'Application')} · ${html(item.target)}</small></div>
        ${button('confirm-link', 'Link', item.id, { primary: true })}</div>`).join('') ||
      '<p>No unlinked matches found. You can choose an app or project folder manually in My apps.</p>'}
      ${truncated ? '<p class="local-note">Results limited to common locations and the first matching repositories.</p>' : ''}
      <div class="local-buttons">${button('discover', 'Scan again')}</div>`);
  }

  async function discover(manual = true) {
    if (!state.server.appLibrary || !localManagerReady()) return;
    const names = state.repos.map(repo => repo.fullName).sort();
    if (!names.length) {
      if (manual) showDialog('Find installed apps', '<p>Connect GitHub to match apps to your repositories. You can also link an app directly from My apps without signing in.</p>');
      return;
    }
    const scope = JSON.stringify(names);
    if (discovering || !manual && discoveryScope === scope) return;
    const generation = sessionGeneration;
    const pending = manual && showDialog('Find installed apps', '<p>Checking common app and project folders on this computer…</p>');
    discovering = true;
    try {
      const result = await localRequest('/api/local/apps', { action: 'discover', repos: names.slice(0, 2000) }, state.session?.signal);
      if (generation !== sessionGeneration) return;
      discoveryScope = scope;
      suggestions = result.suggestions || [];
      truncated = result.truncated || names.length > 2000;
      if (manual && dialog.open && pending === dialogGeneration) showSuggestions();
    } catch (error) {
      if (manual && dialogGeneration === pending) body.textContent = error.message;
    } finally {
      if (generation === sessionGeneration) {
        discovering = false;
        sync();
      }
    }
  }

  async function linkSuggestion(id) {
    const match = suggestions.find(item => item.id === id);
    if (!match) throw new Error('Scan again to find the app.');
    const generation = sessionGeneration;
    const result = await appsRequest('confirm-link', { id, fullName: match.fullName });
    if (generation !== sessionGeneration) return;
    applyLink(result);
    suggestions = suggestions.filter(item => item.fullName !== match.fullName);
    if (dialog.open) {
      if (suggestions.length) showSuggestions();
      else dialog.close();
    }
    showToast(result.message);
    renderLocalViews();
    if (state.quick === 'installed') render();
    if (libraryOpen()) await libraryAction('list');
  }

  function options() {
    showDialog('Settings & backup', `
      <label class="setting-row">Background update checks
        <select id="updateInterval">${[0, 15, 30, 60].map(value =>
          `<option value="${value}" ${prefs.checks === value ? 'selected' : ''}>${value ? 'Every ' + value + ' minutes' : 'Off'}</option>`).join('')}</select>
      </label>
      <p class="local-note">While the dashboard is open, check remote branches for downloaded repositories. These checks leave files, Git refs and dependencies untouched.</p>
      ${workspace?.settingsPanel() || ''}
      <h3>Backup and restore</h3>
      <p>Save preferences, collections, app names, favorites, ordering and recent launches across this browser’s library, plus profile names and ${state.viewer ? `pins for ${html(state.viewer)}` : 'pins when signed in'}.</p>
      <p class="local-note">${state.server.appLibrary && localManagerReady() ?
        'Includes local app links and file paths. Keep the file private.' : 'Connect the app library to include local app links.'}
        Tokens, chat and repository caches are excluded.</p>
      <div class="local-buttons">${button('backup', 'Export backup', '', { primary: true })}
        ${button('choose-backup', 'Restore backup…')}
        <input id="restoreFile" class="hidden" type="file" accept=".json,application/json">
      </div>`);
    workspace?.refreshMenu();
  }

  async function exportBackup() {
    const links = state.server.appLibrary && localManagerReady() ? (await appsRequest('export-links')).links : null;
    const data = JSON.stringify(settings.backup(state, prefs, links), null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    if (blob.size > 2 * 1024 * 1024) throw new Error('The backup exceeds the 2 MB import limit.');
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.download = 'repo-dashboard-' + new Date().toISOString().slice(0, 10) + '.json';
    anchor.href = url;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    notice.textContent = 'Backup prepared. Keep the downloaded file private.';
  }

  async function reviewBackup(file) {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) throw new Error('Choose a dashboard backup under 2 MB.');
    const generation = dialogGeneration;
    const backup = settings.parse(await file.text());
    if (generation !== dialogGeneration || !dialog.open) return;
    pendingBackup = backup;
    showDialog('Review backup', `<p>Replace preferences, launch profiles, favorites and app order with this backup?</p>
      <p>${backup.library.favorites.length} favorites · ${Object.keys(backup.library.profiles).length} saved profile sets · ${backup.links?.items.length || 0} app links</p>
      <p>${backup.account ? `Merge ${backup.pins.length} pins for ${html(backup.account)}. ` : ''}Existing app links are kept.
      Links from another installation require you to select the app again. Restoring never launches an app.</p>
      <p class="local-note">Background checks ${backup.library.checks ? 'every ' + backup.library.checks + ' minutes' : 'off'}.
      GitHub refresh ${backup.settings.autoRefresh ? 'every ' + backup.settings.autoRefresh + ' minutes' : 'off'}.</p>
      <div class="local-buttons">${button('restore', 'Restore settings', '', { primary: true })}${button('close', 'Cancel')}</div>`);
  }

  async function restoreBackup() {
    const data = pendingBackup;
    if (!data) return;
    let message = '';
    if (data.links?.items.length) {
      message = state.server.appLibrary && localManagerReady()
        ? (await appsRequest('restore-links', { links: data.links })).message
        : 'App links skipped. Reconnect the library to restore links.';
    }
    if (data.account && data.pins.length) {
      const key = 'repoDashboard.pins.' + data.account;
      let existing;
      try { existing = JSON.parse(localStorage.getItem(key)); } catch { /* Start with the backup. */ }
      const pins = new Set([...(Array.isArray(existing) ? existing : []), ...data.pins]);
      localStorage.setItem(key, JSON.stringify([...pins]));
      if (state.viewer?.toLowerCase() === data.account) loadPins();
    }
    settings.save(data.library);
    prefs = data.library;
    workspace?.restored();
    Object.assign(state, data.settings);
    saveSettings();
    syncControls();
    applyTheme();
    syncPreferences();
    pendingBackup = null;
    if (state.repos.length) {
      render();
      await scanLocalRepos({ quiet: true });
    }
    if (libraryOpen()) await libraryAction('list');
    if (dialog.open) showDialog('Backup restored', `<p>Settings restored. ${html(message)}</p>`);
  }

  function scanned() {
    if (!localManagerReady()) return;
    if (!pollTimer) poll();
    if (!checkTimer && prefs.checks) syncPreferences();
    discover(false);
    if (prefs.checks && Date.now() - lastCheck >= prefs.checks * 60000) checkUpdates(false);
  }

  function connected() {
    if (!localManagerReady()) {
      if (libraryOpen()) closeLocalLibrary();
      return;
    }
    syncPreferences();
    workspace?.connected();
    if (!started && prefs.home && state.server.appLibrary && !libraryOpen()) els.libraryToggle.click();
    started = true;
    poll();
  }

  function reset() {
    workspace?.reset();
    ++sessionGeneration;
    ++pollRequest;
    clearTimeout(pollTimer);
    pollTimer = null;
    clearInterval(checkTimer);
    checkTimer = null;
    discoveryScope = null;
    discovering = false;
    suggestions = [];
    updates.clear();
    revisions.clear();
    jobs.clear();
    errors.clear();
    checkPromise = null;
    lastCheck = 0;
    dialog.close();
    sync();
  }

  async function handleAction(action, key, issue) {
    switch (action) {
      case 'close': dialog.close(); break;
      case 'stop': case 'restart': case 'open': return control(action, key);
      case 'profiles': editProfiles(key); break;
      case 'save-profiles': {
        const labels = {};
        for (const input of body.querySelectorAll('[data-label]')) {
          if (input.value.trim()) labels[input.dataset.label] = input.value.trim();
        }
        prefs.profiles[key] = { labels, mode: profile(key) || 'auto' };
        save();
        dialog.close();
        redraw();
        break;
      }
      case 'favorite': case 'earlier': case 'later': {
        if (action === 'favorite') {
          prefs.favorites = prefs.favorites.includes(key)
            ? prefs.favorites.filter(item => item !== key) : [key, ...prefs.favorites];
        } else {
          const order = sortedApps().map(keyFor);
          const index = order.indexOf(key);
          const next = index + (action === 'earlier' ? -1 : 1);
          if (index < 0 || !order[next]) return;
          [order[index], order[next]] = [order[next], order[index]];
          prefs.order = order;
        }
        save();
        renderApps();
        els.appList.querySelector(`[data-launcher="${action}"][data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
        break;
      }
      case 'check': return checkUpdates();
      case 'batch': return previewBatch();
      case 'batch-detail': return preview(key, undefined, true);
      case 'preview': return preview(key);
      case 'update-all': dialog.close(); return updateInstalledRepos(reviewedUpdates);
      case 'update': case 'update-app': {
        dialog.close();
        if (libraryOpen()) {
          els.app.classList.add('library-updating');
          els.localResults.replaceChildren();
        }
        return runLocalAction(key, action);
      }
      case 'discover': return discover();
      case 'suggestions': showSuggestions(); break;
      case 'confirm-link': return linkSuggestion(key);
      case 'backup': return exportBackup();
      case 'choose-backup': byId('restoreFile').click(); break;
      case 'restore': return restoreBackup();
      default: return workspace?.handle(action, key, issue);
    }
  }

  function report(error) {
    if (dialog.open) notice.textContent = error.message;
    else showToast(error.message);
  }

  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    ++dialogGeneration;
    pendingBackup = null;
    reviewedUpdates = null;
    body.replaceChildren();
    notice.textContent = '';
  });
  byId('launcherOptions').addEventListener('click', options);
  byId('appSearch').addEventListener('input', () => renderApps());
  byId('appHome').addEventListener('change', event => {
    prefs.home = event.target.checked;
    save();
  });
  byId('appSort').addEventListener('change', event => {
    prefs.sort = event.target.value;
    save();
    renderApps();
  });

  document.addEventListener('change', event => {
    const target = event.target;
    if (target.id === 'restoreFile') {
      reviewBackup(target.files[0]).catch(report);
      target.value = '';
    }
    if (target.id === 'updateInterval') {
      prefs.checks = Number(target.value);
      syncPreferences();
      save();
      if (prefs.checks) checkUpdates(false);
    }
    const key = target.dataset.profile;
    if (key && modesFor(key).includes(target.value)) {
      prefs.profiles[key] = { mode: target.value, labels: prefs.profiles[key]?.labels || {} };
      for (const select of document.querySelectorAll('select[data-profile]')) {
        if (select.dataset.profile === key) select.value = target.value;
      }
      save();
    }
  });
  document.addEventListener('click', async event => {
    const target = event.target.closest('button[data-launcher]');
    if (!target || target.disabled) return;
    target.disabled = true;
    try { await handleAction(target.dataset.launcher, target.dataset.key, target.dataset.issue); }
    catch (error) { report(error); }
    finally { target.disabled = false; }
  });

  return { profile, isActive: key => active(jobs.get(key)), activeLink, openActive, showLibrary, renderApps, launched, failed, card, sync, scanned, connected, reset, preview, previewBatch, invalidate };
};
