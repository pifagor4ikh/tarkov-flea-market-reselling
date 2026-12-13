@echo off
if exist "%~dp0Tarkov Flea Market reselling.exe" (
  start "" "%~dp0Tarkov Flea Market reselling.exe"
  exit /b
)
call "%~dp0launcher\StartServer.cmd"
pause
