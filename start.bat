@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules (
  echo 首次运行：正在安装依赖...
  call npm install || (echo 依赖安装失败，请确认已安装 Node.js 20.19+ & pause & exit /b 1)
)
call npm start
pause
