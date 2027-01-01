@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "STUDY_NODE="
if not defined STUDY_PYTHON if exist "C:\Program Files\WindowsApps\OpenAI.CodexPrimaryRuntime.v26-1221-1159-0_26.1221.1159.0_x64__3k8sg7r9htsxt\dependencies\python\python.exe" set "STUDY_PYTHON=C:\Program Files\WindowsApps\OpenAI.CodexPrimaryRuntime.v26-1221-1159-0_26.1221.1159.0_x64__3k8sg7r9htsxt\dependencies\python\python.exe"
where.exe node.exe >nul 2>nul
if not errorlevel 1 set "STUDY_NODE=node.exe"
if not defined STUDY_NODE if exist "D:\Program Files\nodejs\node.exe" set "STUDY_NODE=D:\Program Files\nodejs\node.exe"
if not defined STUDY_NODE if exist "C:\Program Files\WindowsApps\OpenAI.CodexPrimaryRuntime.v26-1221-1159-0_26.1221.1159.0_x64__3k8sg7r9htsxt\dependencies\node\bin\node.exe" set "STUDY_NODE=C:\Program Files\WindowsApps\OpenAI.CodexPrimaryRuntime.v26-1221-1159-0_26.1221.1159.0_x64__3k8sg7r9htsxt\dependencies\node\bin\node.exe"
if not defined STUDY_NODE (
  echo 未能找到已安裝的執行檔，請檢查管理工具的啟動路徑。
  pause
  exit /b 1
)
"%STUDY_NODE%" manager-server.mjs --open
if errorlevel 1 pause
