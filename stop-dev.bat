@echo off
cd /d "%~dp0"
taskkill /FI "WINDOWTITLE eq Netvork Business API*" /T /F >nul 2>&1
taskkill /FI "WINDOWTITLE eq Netvork Business Web*" /T /F >nul 2>&1
node scripts\db.mjs stop
echo Netvork Business stopped.
timeout /t 2 /nobreak >nul
