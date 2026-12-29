@echo off
setlocal
cd /d "%~dp0"
title Netvork Business - launcher
if not exist node_modules (
  echo Installing packages, this happens once...
  call npm install || goto :fail
)
if not exist .env goto :setup
if not exist apps\api\dist\main.js goto :setup
call node scripts\db.mjs start || goto :fail
goto :run
:setup
call npm run setup || goto :fail
:run
start "Netvork Business API" cmd /k "npm run dev:api"
start "Netvork Business Web" cmd /k "npm run dev:web"
echo.
echo   Website and dashboard   http://localhost:5200
echo   API                     http://localhost:4100/api/health
echo   Super admin             admin@netvork.local  (password: SEED_ADMIN_PASSWORD in .env)
echo   Demo company            owner@demo.local     (password: DEMO_PASSWORD in apps\api\src\seed.ts)
echo.
echo   Needs Redis 6.2 or newer on port 6379 (Memurai is fine).
echo   To stop everything run stop-dev.bat
echo.
pause
exit /b 0
:fail
echo.
echo Something went wrong. Read the message above.
pause
exit /b 1
