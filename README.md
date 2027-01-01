# GitHub Repo Card Dashboard

A local repository dashboard for macOS and Windows. Double-click a runnable project to launch it, or a new repository to install it. **My apps** opens installed and linked apps even without a GitHub connection. Repository activity, failing CI, reviews and issues stay together in the same view.

The dashboard is a browser interface backed by a local Node.js server. It requires Node.js 20 or newer. Install Git for repository management and dashboard updates. Automatic setup supports Node.js apps with a root `package.json` and a `dev` or `start` script, Godot games with a root `project.godot` and a main scene, and static sites with a root `index.html`. Other repositories are downloaded locally with guidance for manual setup.

## Install on macOS

1. Install **Node.js 24 LTS** from [nodejs.org](https://nodejs.org/en/download). The dashboard itself supports Node 20+, but individual repositories can require newer versions.
2. For repository management, make sure Git works. If needed, open Terminal, run `xcode-select --install`, and finish installing Apple's Command Line Tools.
3. Clone this repository or download and extract its ZIP from GitHub.
4. Double-click **`install-macos.command`** in the extracted project folder. The installer creates **`~/Applications/Repo Dashboard.app`** and opens it.
5. Drag the app into your Dock if you want. From now on, double-clicking it starts the local service, waits until it is ready, and opens your default browser. Repeated launches reuse the running service.

The installer copies the app's runtime to `~/Library/Application Support/Repo Dashboard`; it does not require administrator access or `npm install`. Repository checkouts are kept separately under `~/Developer/GitHub/OWNER/REPO`.

If a downloaded ZIP did not retain executable permissions, run the installer with Bash instead (replace the path with your extracted folder):

```sh
bash "/path/to/github-repo-card-dashboard/install-macos.command"
```

The installer signs its generated app locally for bundle integrity; it does not provide a Developer ID signature or notarization. Downloaded scripts and the generated app may trigger macOS security prompts. If your Mac's software policy blocks them, use your organization's approved software process.

## Install on Windows

1. Install **Node.js 24 LTS** from [nodejs.org](https://nodejs.org/en/download). The dashboard itself supports Node 20+, but individual repositories can require newer versions.
2. For repository management, install **Git for Windows** from [git-scm.com](https://git-scm.com/download/win) and make sure `git` works in a Command Prompt.
3. Clone this repository or download and extract its ZIP from GitHub.
4. Double-click **`launch-dashboard.bat`** in the extracted project folder. It starts the local service, waits until it is ready, and opens your default browser.

The batch file uses the `PORT` environment variable when set (default `8787`). Repository checkouts are kept under `%USERPROFILE%\Developer\GitHub\OWNER\REPO`. Project setup records and install logs live in `%APPDATA%\Repo Dashboard Projects\OWNER\`, and generated app launchers in `%APPDATA%\Repo Dashboard Apps\OWNER\`.

## Launch an existing app

- **Already installed through Repo Dashboard** — select **My apps → Launch app**, or use **Launch app** on a repository card. Double-clicking the card or clicking its icon also launches the app. Choose **Update app** explicitly to fetch updates and refresh dependencies.
- **Set up manually in your repository folder** — after a scan, a supported checkout with a matching GitHub origin can launch directly. A missing launcher, changed manifest, detached branch, unpublished commits or local edits do not require a fresh install. The dashboard can create a separate launch helper without opting the project into dependency updates.
- **Installed elsewhere** — in **My apps**, choose **Link app…** for a macOS `.app` or `.command`, or a Windows `.exe`, `.lnk`, `.bat` or `.cmd`. Choose **Link project folder…** for a supported Node, Godot or static project, including folders outside your repository root. Choose a trusted target in the system dialog. A shortcut or launcher can start an app that needs custom setup.
- **Attach an app to a repository** — open the card’s **Details** and use the same link controls. **Launch app** then opens your selection. If a runnable checkout also exists, **Launch checkout** opens that copy. Choose **Repair link** if the app moves. **Unlink** keeps the app and project files.

Launching starts the current copy without a Git update, dependency installation or dashboard build. Node projects run their own `dev` or `start` command and its associated hooks. Godot may import missing resources. The app still needs its own runtime, dependencies and configuration.

**My apps** includes dashboard installations, local checkouts you have launched from a card, and apps or folders you linked explicitly. Links are saved in `linked-apps.json` under the Repo Dashboard Projects folder. Disconnecting GitHub leaves local installations and links available to this computer’s user. You can run checks or request a repair on a linked folder without enrolling it in automatic setup or source updates. Repository updates always operate on verified checkouts under the configured Git root.

If Git or the internet is unavailable, launch a saved app from **My apps**. Previously installed or explicitly launched checkouts can use an offline fallback when their saved identity, local path and literal Git origin still match. First launches of unverified checkouts need Git. Native links and linked project folders work independently of Git. Individual apps may still need a network connection.

**Repair link** searches for a moved or renamed app using its saved file identity or matching name. Check the proposed location before choosing **Use this location**. Use **Choose replacement…** when the search misses it. Repair preserves the app’s profile, favorite and collections. A missing linked app leaves a runnable checkout available. If the checkout itself moved, use **Locate project…** in My apps to link the new folder and transfer your launch preferences. Git updates still use the original repository root.

## Organize My apps

Choose **My apps** and select **Open here on startup** to start in the library. Choose **Repositories** to return to GitHub. Use the star to mark favorites and the sort menu to switch between favorites, recent launches, name and custom order. The arrows move apps in custom order when the search box is empty. These preferences are local to the current browser and dashboard address.

**Find installed apps** searches common locations for names matching your repositories. This also runs automatically after the local repository scan. Review the suggested path and choose **Link** to accept it. Discovery does not launch a match. It leaves ambiguous repository names for manual linking.

- macOS checks the system and user Applications folders, plus projects in `~/Developer` and `~/Projects`.
- Windows checks Desktop, the Start menus, local Programs, Program Files and projects in Developer, Projects and Documents/GitHub.
- Searches are bounded to keep them quick. Suggestions expire after ten minutes. Choose **Scan again** to refresh them. Use the native picker if an app is missing.

### Quick launch, collections and the desktop menu

- Open **Quick launch** with **Ctrl+K** or **⌘K**. Search apps, collections and loaded repositories. Use the arrow keys and Enter to choose an action. Escape closes the palette.
- Choose **New collection**, give it a name and select up to 50 apps. Save up to 100 collections. **Launch collection** requests each launch in order with its saved profile, skipping missing entries and projects the dashboard already tracks as active. Closing the progress dialog stops the remaining requests. Native apps are handed off to the operating system and may open again.
- In **Settings & backup**, enable **Menu bar** on macOS or **System tray** on Windows. While the local service runs, the menu shows up to 100 favorites from this browser and the active project count. It can launch a favorite, open a running site, check installed checkouts for updates, refresh the list and reopen the dashboard. **Hide menu** disables it. The menu uses Apple’s JavaScript for Automation on macOS or Windows PowerShell and Windows Forms on Windows. Local policies can block the helper. The dashboard keeps working if that happens.

### Launch profiles and process controls

Use the profile menu on the card or in **My apps** to save a default. Choose **Profiles** to rename available choices. The selection also applies to icon launches, double-clicks and restarts. A linked desktop app and its repository checkout have separate launch buttons.

| Profile | Behavior |
| --- | --- |
| Automatic | Uses the project's detected default. |
| Development or Start | Runs the existing `dev` or `start` script in development mode. |
| Production | Runs the existing `start` script with `NODE_ENV=production`. Build the project first if required. |
| Play game or Game editor | Plays the Godot main scene or opens the editor. A project without a main scene can still open in the editor. |

The dashboard shows **Starting**, **Running**, **Stopped** and **Failed** for project processes it starts. **Open** reopens an advertised local website. **Restart** stops the current process and launches the project again using the selected profile. **Stop** ends the managed process tree. Closing the browser leaves the local service running. Shutting down the service also stops managed projects. Save work in editors before stopping or restarting them.

When a project advertises a loopback URL, the dashboard probes it for up to 20 seconds. **Ready** means that URL returned an HTTP 2xx response. The check uses HEAD, falling back to GET for 405 or 501. It never follows redirects. **Unverified** leaves **Open** and **Restart** available. A process without a URL can be running without an HTTP readiness check.

The operating system handles linked native applications, shortcuts and external launchers. The dashboard can open those apps but cannot verify whether they are running or stop them. A process that detaches from its launcher can also outlive the dashboard's tracking.

### Fix an app

Choose **Fix app** after a failure, or **Dependency doctor** on a project. The read-only check looks for runtimes, a package manager, common Node.js version requirements, up to 512 direct dependencies and unset settings in environment templates. It displays counts and a short list of affected packages. It never displays secret values. Unrecognized versions, optional template settings and custom workspaces can require manual review.

Each issue has a button. Runtime and package manager buttons open official setup instructions. **Open Godot editor** lets you select a main scene. For manual steps, use **Open folder**, **Edit package.json** or the repository’s terminal button. **Check again** refreshes the findings. Use **Launch app** to retry.

- **Reinstall dependencies** asks for confirmation before running the local project’s package manager, lifecycle scripts and any required build. Stop the project first. This works for verified checkouts and linked Node project folders. It keeps the Git revision and launcher unchanged. Review a lockfile mismatch before using **Repair lockfile**.
- **Edit settings** opens an existing `.env` or `.env.local` in TextEdit or Notepad. When both are missing, the confirmed action creates a private `.env` with blank assignments from the project’s templates. Keep that file out of version control. Enter credentials only in the editor.
- External services, account sign-ins, OS permissions and unavailable runtimes still require your input. Install software and run project scripts only from sources you trust.

### Check and preview updates

**Check for updates** reads the tracked branch from origin using Git's credentials. Enable automatic checks every 15, 30 or 60 minutes in **Settings & backup**. They are off by default and run while the dashboard is open. A changed remote head may require a preview to determine whether the branches diverged.

**Preview update** compares the remote and local revisions in a disposable Git repository. It leaves your checkout, index and refs unchanged. Review up to 30 incoming commits, 100 changed files, dependency manifests and lockfiles. For `package.json`, the preview also compares package names and safe version ranges, with limits of 12 manifests and 100 changes. It hides nonstandard version strings that could contain private URLs. Previews and background checks never run setup.

**Update installed** shows a review list before starting the batch. Choose **Preview** next to a repository for details. Git checks eligibility again during the actual update. The remote branch may change after previewing.

### Roll back an update

After a fast-forward through the dashboard, **Roll back** shows the current and previous commits. One point is saved per checkout. The verified branch and current commit must still match. Stop the app and save local changes first. The dashboard checks for files that could be overwritten and uses Git’s keep mode. It does not rewrite the remote branch.

A source-only rollback restores tracked source. Rolling back **Update app** reruns the previous setup scripts, which may require a network connection. You can still roll back after a failed dependency install if the checkout remains eligible. This does not restore databases, secrets or external data.

### Manage disk usage

Open **Disk usage** in My apps or Settings to compare checkout sizes including Git history. The scanner totals file sizes for up to 500,000 entries per checkout. It excludes external linked apps. Choose **Manage** to review dependencies, builds and caches. Only known, ignored, untracked generated directories are selectable. Stop the app, review your selection and check for personal files. Cleanup moves those folders to the system Trash or Recycle Bin. Restore them there or run the relevant setup again. Emptying the Trash or Recycle Bin reclaims disk space.

### Back up and restore

Choose **Settings & backup → Export backup** to download a JSON file with the signed-in account's pins, display preferences, library settings, recent apps, favorites, collections, order, profile labels and selections. With the local library connected, it includes signed app links. Keep this file private because it contains repository names and local paths. It excludes account tokens, server keys, logs, chat and repository caches.

Choose **Restore backup…** and review the summary before restoring. Preferences are replaced, pins are merged for their original account and existing links are kept. A private key in the dashboard's local project state authenticates exported links. When restoring on another computer or after losing that key, use the native picker to link the apps again. Restoring settings does not install, launch or copy the apps themselves.

## Install and update your repositories

1. Connect GitHub in the dashboard to load your repository cards.
2. Choose **Install locally** to download a project and set up dependencies. Installation runs the project's package-manager lifecycle scripts, so use it for repositories you trust. To inspect source without setup, choose **Details → Download source only**.
3. When setup finishes, choose **Launch app**. You can also open the generated launcher from Finder or Explorer.
4. Choose **Update app** on a clean, eligible checkout to fetch updates and refresh dependencies. Restart a running project to use updated code.

Choose **Details** to inspect a repository without installing or updating it. The card controls also expose these actions directly:

| Control | What it does |
| --- | --- |
| **Install locally** | Downloads the repository into `~/Developer/GitHub/OWNER/REPO` (macOS) or `%USERPROFILE%\Developer\GitHub\OWNER\REPO` (Windows), sets up supported dependencies, and creates its launcher. Existing source downloads are set up in place. |
| **Update app** | Fetches from GitHub, fast-forwards an eligible checkout on its matching upstream branch, and refreshes project setup. |
| **Launch app** | Opens the linked application or starts the current project from its local folder. |
| **Update installed** | Updates eligible checkouts in sequence, including those outside active filters. Only projects previously installed through the dashboard receive app setup. Source-only downloads and manual checkouts get Git updates only, including after a stash retry. |
| **Stash changes** | Shelves local edits and untracked files when you choose it. After a batch update skips dirty checkouts, **Stash it/them and update** offers to stash those changes and retry their updates. |
| **Scan local status** | Refreshes local checkout status. |
| **Explorer / Finder** | Opens the installed repository's folder in Explorer (Windows) or Finder (macOS). |
| **Command Prompt / Terminal** | Opens a terminal rooted at the installed repository's folder. |

For Node.js apps, setup selects the project's package manager from its declaration or lockfile and uses its `dev` script when available, otherwise `start`. When a project has `start` and `build` but no `dev` script, installation also runs its build. Standalone Electron packaging commands are skipped: running an Electron app from source does not need an installer package, and a platform-specific packaging target must not run during setup on another platform. Compilation followed by packaging is still treated as a build. The selected package manager must already be installed; modern Yarn projects need a committed `yarn.lock`. Setup does not install global runtimes or configure API keys, databases, environment files, or other external services.

For Godot 4 games, **Install locally** imports project resources and **Launch app** plays the configured main scene. If a project has no main scene, open it in the editor and choose one under **Project Settings → Application → Run → Main Scene**. The dashboard checks `PATH`, standard macOS app locations, and previously used portable Windows releases in Downloads. To select a specific engine, set `REPO_DASHBOARD_GODOT` to its full executable path before starting the dashboard. Older dashboard-generated Godot editor launchers upgrade on the next **Launch app**. Python projects show manual setup guidance.

Launch failures appear on the repository card and in **My apps**. The dashboard recognizes common problems such as a busy port, missing dependencies and incompatible Node.js versions. It shows a short explanation and exit code where available. Open **Details** for the launcher path to inspect the full output in a terminal.

Static sites run through a local server. A build-free site can also have a `package.json` used only for tests, linting, or formatting; those development dependencies are not installed for its browser launcher. Projects needing compilation, runtime packages, or custom setup still require a supported launch script. Unsupported projects keep their downloaded code and show a manual-setup message instead of being marked ready to launch.

Project setup records and install logs live in `~/Library/Application Support/Repo Dashboard Projects/OWNER/` on macOS and `%APPDATA%\Repo Dashboard Projects\OWNER\` on Windows, outside both your checkouts and the dashboard runtime. Reinstalling the dashboard preserves these records and the project launchers. While an install or update-app runs, the dashboard streams the install log live in the results list below the progress message.

Updates stop when there are local changes, a conflicting destination, an unexpected origin, a detached branch, or a missing/mismatched upstream. Routine updates use fast-forward only. The separate rollback control requires a reviewed local revision. Local changes are stashed only when you choose **Stash changes** or **Stash it/them and update**. Stashing shelves tracked edits and untracked files; restore them later with `git stash pop` in Terminal or Command Prompt.

Project install scripts can create or change files; those changes may need attention before the next update. If dependency setup fails after a successful Git update, the fetched code remains in place and setup can be retried. Status counts describe the repositories currently loaded into the dashboard. An update fetches before checking whether remote commits are available; a scan alone does not fetch every repository.

For private repositories, configure **Git's own credentials** before cloning. If you use [GitHub CLI](https://cli.github.com/), run `gh auth login`, then `gh auth setup-git` in Terminal. Existing Git credential helpers also work. The browser's GitHub token is used for repository information and read-only chat; local clone/update actions use Git credentials and do not receive that browser token. Interactive Git credential prompts are disabled for dashboard operations, so resolve sign-in problems in Terminal first.

### Update Repo Dashboard

Choose **Settings & backup → Check for dashboard updates**. This checks the public [upstream main branch](https://github.com/scomofo/github-repo-card-dashboard/tree/main) for a higher package version. Review the commit, stop active projects and select **Install update and stop** within 15 minutes. The updater uses Git to stage that revision, checks its files and JavaScript, and saves a backup alongside your current installation. After installation, reopen Repo Dashboard with the usual launcher. Keep the same browser and local address to access your saved preferences. Local project records and checkouts stay separate.

The updater accepts a clean official clone on main, or an unchanged ZIP or installed runtime matching a recent published version (up to 128 prior first-parent revisions). A development copy must be published before the updater can recognize its files. For manual updates, download a clean release and run `install-macos.command` on macOS, or start `launch-dashboard.bat` from the new folder on Windows.

### If an installation fails

The result identifies the failed stage and, when recognized, its cause: for example a Node version requirement, a dependency conflict, a lockfile mismatch, a network problem, disk space, or folder permissions. The dashboard does not delete lockfiles, disable certificate checks, or force incompatible dependency versions to make a retry pass.

For dependency failures, choose **Fix app → Show setup log** or open the displayed `REPO.install.log`. Git command failures also write a `REPO.git.log` when the diagnostic folder is writable. On macOS, in Finder choose **Go → Go to Folder** and paste `~/Library/Application Support/Repo Dashboard Projects/OWNER/`, replacing `OWNER` with your GitHub name. On Windows the same logs are under `%APPDATA%\Repo Dashboard Projects\OWNER\` — paste that path into Explorer's address bar. Logs remain on your computer with private file permissions and common credential formats redacted; inspect them for other sensitive output before sharing an excerpt.

Include the final error lines when reporting an issue. A failed build is recorded separately from dependency installation, and the log includes the dashboard's Node version and processor. For comparison, these read-only Terminal commands show the versions in your current shell:

```sh
node --version
npm --version
```

## Features

**Attention-first layout**
- `Needs attention` section ranked by urgency: failing Actions first, then PRs with changes requested or awaiting review, open PRs and issues, then repos that have gone quiet.
- Every attention card explains *why* it is there with reason chips.

**Informative cards**
- Owner avatar or project icon, language stripe, visibility, fork and template flags.
- Actions status across workflows for the default branch’s current commit, plus up to six runs on that commit.
- Open PR count, review counts across all fetched pages, and open issue count. Incomplete review results are labeled.
- Stars, commits in the last 30 days, last push, default branch, topics.
- Quick links to the repo, issues, PRs, latest workflow run, and a one-click HTTPS clone URL copy.

**Detail drawer**
- Choose a card’s **Details** button for a slide-over with stats (stars, forks, watchers, size, created), the latest workflow run, the most recently updated open PRs with review decision, open issues, latest commit and release, a language breakdown, topics, links (including Pulse, Releases and homepage) and HTTPS / SSH / `gh` clone commands.

**Overview and insights**
- Summary tiles for repos, attention, failing CI, PRs awaiting review, open issues, commits (30d), stale repos and stars. Click a tile to filter.
- Language mix, push-recency histogram and most-starred repos for the current view.

**Finding things**
- Search across name, owner, description, language, branch, topics, license, CI state and activity (multi-word search matches all terms).
- Use the bookmark button on a card, then choose **Pinned** to see those repositories. Pins stay in this browser for the connected account.
- **Clear filters** resets the search, owner, language and quick filter and keeps your sort and card density.
- Owner and language filters, quick-filter chips (on this computer, needs attention, failing CI, review needed, open PRs/issues, active this week, stale, private, forks) and eight sort orders. Archived repositories are excluded from dashboard cards and Actions requests.
- Cards / compact density toggle.

**Quality of life**
- Light, dark and system themes.
- Optional auto refresh (5 / 15 / 30 minutes) with a progress bar during loads.
- Cached data shown instantly on launch while GitHub refreshes.
- GitHub API budget shown at the bottom of the page.
- Keyboard shortcuts: `/` search, `R` refresh, `C` chat, `Esc` close.
- Token can be remembered in `localStorage` or kept only for the current tab.
- `Forget token` stops pending GitHub refreshes and clears the active session’s token, cached repo data and chat history.

**Chat**
- Local chat window for read-only questions, with clickable suggestions and rendered links.

## Use Locally

Use a launcher so the local command server starts with the dashboard:

- Windows: double-click `launch-dashboard.bat`. It uses the `PORT` environment variable when set (default `8787`) and opens the browser once the server answers.
- macOS without installing an app: double-click `launch-dashboard.command`, or run `bash launch-dashboard.command`.
- Any platform with Node.js: run `npm start`, then open [the local dashboard](http://127.0.0.1:8787).

You can still open `index.html` directly for repository cards, but local install/update/launch controls and chat require the local server. The folder and terminal shortcuts work on macOS and Windows.

The macOS launcher keeps the server running when you close the browser. To stop it:

```sh
bash "$HOME/Library/Application Support/Repo Dashboard/launch-dashboard.command" --stop
```

For an uninstalled checkout, use `bash launch-dashboard.command --stop`. A server started with `npm start` is stopped with Control-C in its Terminal window. Launcher logs are at `~/Library/Logs/Repo Dashboard/server.log`.

You can set a different repository root or port when starting from Terminal:

```sh
REPO_DASHBOARD_ROOT="$HOME/Projects" PORT=8788 bash launch-dashboard.command
```

Stop a running instance before changing these settings. Use the same `PORT` when stopping a custom-port instance. The app opened from Finder uses the defaults unless its environment has been configured separately. If port 8787 belongs to another program, the launcher reports the conflict instead of opening that service.

For private repos, create a GitHub personal access token:

1. Go to <https://github.com/settings/personal-access-tokens>.
2. Create a fine-grained token.
3. Give it read-only access to the repos you want to view.
4. Include repository **Metadata**, **Contents**, **Issues**, **Pull requests** and **Actions** read access where available. Missing scopes degrade gracefully (for example, Actions status shows as unavailable).
5. Paste the token into the dashboard.

For OpenAI-powered command parsing, set `OPENAI_API_KEY` before launching. If it is not set, the chat falls back to a small built-in parser. The chat header shows which mode is active.

## Chat Commands

The chat window is read-only. It can help with:

- `overview` (totals, failing repos, busiest repos)
- `show failing repos`
- `which PRs need review?`
- `show open PRs`
- `show open issues`
- `show issues for repo-name`
- `what changed recently?`
- `show stale repos`
- `summarize repo-name`
- `open repo-name`

It will not create, edit, merge, close, delete, push, or otherwise mutate GitHub data.

## Development

```sh
npm test
```

## Security Note

This is a personal local tool. If you choose to remember the token, the token and repository cache use this browser’s `localStorage`. Otherwise they use `sessionStorage` for this tab. Pins are saved per GitHub account.

Do not publish a copy of this app with your token inside it. Use `Forget token` to clear the token from your browser. The OpenAI API key is read by the local server from your environment and is not stored by the app. No OpenAI key is needed for the dashboard's local install/update/launch controls or built-in read-only chat commands; individual projects may have their own requirements.

The server binds to `127.0.0.1`. Local actions require the dashboard's same-origin session protection. Git operations reject unexpected origins and paths outside the configured root. External app and folder paths come from the native picker, confirmed local discovery or verified link backups. The dashboard removes its `OPENAI_API_KEY` and `PORT` from the environment it passes to project commands. Only launch code you trust. Do not expose the local server through a public proxy or share a browser profile containing your token.

## Limits

- No hosted backend or OAuth flow; GitHub dashboard access uses a personal access token.
- No bundled Node.js or Git, Developer ID signature, or notarized installer.
- Automatic app setup covers root-level Node.js `dev`/`start` projects, Godot `project.godot` projects, and static `index.html` sites. Monorepo-specific setup, other languages, native app packaging, and external services may require manual steps.
- Dependency installation and project launch execute repository code on your computer. A successful install means setup completed and a launcher was created. The project may still require its own configuration to run.
- No team sharing.
- Chat commands are read-only.
- GitHub API rate limits still apply. A refresh pages through repositories and requests additional PR pages when more than five are open. Actions queries run only for non-archived repositories with a default-branch commit. Chat lists up to five examples per repository and checks up to eight repositories per issue or PR listing. Issue searches check up to 100 rows per repository, including PRs, and flag incomplete results.
