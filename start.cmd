@echo off
setlocal
cd /d "%~dp0"
title Victory Build Launcher
where bun >nul 2>nul
if %errorlevel%==0 (
  bun server.js
) else (
  node server.js
)
if errorlevel 1 pause
