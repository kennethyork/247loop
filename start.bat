@echo off
rem Double-click to start 247loop, then open http://localhost:8247
cd /d "%~dp0"
start "" http://localhost:8247
node server.js
pause
