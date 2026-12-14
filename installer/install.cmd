@echo off
rem 驭元主机（Yuyuan Host）插件 —— DeepSeek Harness 一键安装（Windows 双击运行）
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
echo.
pause
