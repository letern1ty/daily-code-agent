#!/bin/zsh
# macOS 双击启动：首次会自动安装依赖并完成零配置检测。
cd "$(dirname "$0")" || exit 1
if [ ! -d node_modules ]; then
  echo "首次运行：正在安装依赖…"
  npm install || { echo "依赖安装失败，请确认已安装 Node.js 20.19+"; read -r "?按回车退出"; exit 1; }
fi
npm start
echo
read -r "?运行结束，按回车关闭窗口"
