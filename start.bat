@echo off
rem Double-click to start 247loop, then open http://localhost:8080
cd /d "%~dp0"
start "" http://localhost:8080
node server.js
pause
