@echo off
title Go Tutor Agent v1.2 (http://127.0.0.1:8787)
cd /d "%~dp0"
echo ========================================================
echo   Go Tutor Agent v1.2 - Local Server Starting...
echo   URL: http://127.0.0.1:8787
echo   Keep this window open while using the web app.
echo ========================================================
echo.
where node >nul 2>nul
if errorlevel 1 goto :no_node
set AUTO_OPEN_BROWSER=1
node src/server.js
echo.
echo [Info] Server stopped. Check logs above if there was an error.
pause
exit /b 0
:no_node
echo [Error] Node.js not found in PATH. Please install Node.js 22+.
pause
exit /b 1
