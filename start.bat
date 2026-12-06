@echo off
title RG Family Minecraft Server Dashboard
cd /d "%~dp0"
echo Starting RG Family Minecraft Server Dashboard...
npm install && node server.js
pause
