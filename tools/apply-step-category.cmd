@echo off
chcp 65001 >nul
setlocal
set "TOOLS=%~dp0"
set "SCRIPT=%TOOLS%patch-step-category.mjs"
set "ASAR=%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app.asar"
set "DSH_EXE=%LOCALAPPDATA%\Programs\DeepSeek Harness\DeepSeek Harness.exe"

where node >nul 2>nul
if errorlevel 1 (
  echo 找不到 node，请先安装 Node.js 20+ 并确保它在 PATH 中。
  pause
  exit /b 1
)

if not exist "%ASAR%" (
  echo 找不到 DSH 安装包: "%ASAR%"
  pause
  exit /b 1
)

echo.
echo 这个脚本会关闭 DSH、把「外部子代理」步骤分类补丁应用到当前安装，并重新打开 DSH。
echo 建议先在系统托盘退出 DSH（右键托盘图标 → 退出）；若 DSH 仍在运行，脚本会强制结束它。
echo.
pause

tasklist /FI "IMAGENAME eq DeepSeek Harness.exe" 2>nul | find /I "DeepSeek Harness.exe" >nul
if not errorlevel 1 (
  echo 正在关闭 DSH...
  taskkill /IM "DeepSeek Harness.exe" /F >nul 2>&1
  timeout /t 3 /nobreak >nul
)

echo 正在应用补丁...
node "%SCRIPT%" --apply "%ASAR%"
if errorlevel 1 (
  echo.
  echo 补丁应用失败；原安装包没有被改坏，请查看上面的报错。
  pause
) else (
  echo.
  echo 补丁已应用。正在重新打开 DSH...
  timeout /t 2 /nobreak >nul
)

start "" "%DSH_EXE%"
echo DSH 已启动。可以关闭这个窗口，回到 DSH 会话继续。
timeout /t 3 /nobreak >nul
endlocal
