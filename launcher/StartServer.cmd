@echo off
setlocal
cd /d "%~dp0.."
title Tarkov Flea Market reselling
chcp 65001 >nul
set "TARKOV_NODE=node.exe"
if exist "runtime\node.exe" set "TARKOV_NODE=%CD%\runtime\node.exe"
"%TARKOV_NODE%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>nul
if errorlevel 1 (
  echo Node.js 22 or later is required: https://nodejs.org/
  exit /b 1
)
"%TARKOV_NODE%" server.mjs
