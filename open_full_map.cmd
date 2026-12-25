@echo off
rem Opens the full map on this computer. Double-clicking index.html shows only a small preview.
where node >nul 2>nul || (echo Node.js is needed: https://nodejs.org & pause & exit /b 1)
title Bottom Mapper - close this window when finished
node "%~dp0tools\serve.js" --open
if errorlevel 1 pause
