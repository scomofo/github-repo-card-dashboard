@echo off
setlocal

cd /d "%~dp0"

if not defined PORT set "PORT=8787"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required for chat commands.
  echo Install it from https://nodejs.org/ and run this launcher again.
  pause
  exit /b 1
)

if not exist "server.mjs" (
  echo Could not find server.mjs next to this launcher.
  pause
  exit /b 1
)

if not defined OPENAI_API_KEY (
  echo OPENAI_API_KEY is not set.
  echo Chat will still understand a few basic read-only commands, but OpenAI parsing will be disabled.
  echo.
  set /p OPENAI_API_KEY=Paste OpenAI API key for this session, or press Enter to skip: 
)

start "Repo Dashboard" node server.mjs
set "OPENAI_API_KEY="

rem Open the browser only after the local service identifies itself.
node scripts\wait-for-dashboard.mjs
if errorlevel 1 (
  echo Check the "Repo Dashboard" window for errors, then close this window.
  pause
  exit /b 1
)

start "" "http://127.0.0.1:%PORT%/"
