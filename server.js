#!/usr/bin/env node
// 局域网德州扑克服务入口
// 用法：npm start   （可用环境变量 PORT 指定端口，默认 3000）

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createPokerServer, getLanUrls } from './src/server.js';

/** 检测是否运行在 WSL 中，并尝试获取 WSL 网络模式（nat / mirrored） */
function detectWsl() {
  try {
    const procVersion = fs.readFileSync('/proc/version', 'utf8');
    if (!/microsoft/i.test(procVersion)) return null;
  } catch {
    return null;
  }
  let mode = '';
  try {
    mode = execFileSync('wslinfo', ['--networking-mode'], { encoding: 'utf8', timeout: 1500 }).trim();
  } catch {
    // 旧版 WSL 可能没有 wslinfo 命令，忽略
  }
  return { mode };
}

const envPort = process.env.PORT !== undefined ? Number(process.env.PORT) : 3000;
const requestedPort = Number.isFinite(envPort) && envPort >= 0 ? envPort : 3000;
const server = createPokerServer({ port: requestedPort });

let port;
try {
  ({ port } = await server.start());
} catch (err) {
  console.error('');
  console.error('❌ 服务器启动失败：' + (err && err.message ? err.message : String(err)));
  if (err && err.code === 'EADDRINUSE') {
    console.error(`   端口 ${requestedPort} 被占用：请关闭占用该端口的程序，或换端口启动，例如 PORT=8080 npm start`);
  }
  console.error('');
  process.exit(1);
}
const lanUrls = getLanUrls(port);

console.log('');
console.log('🎄 圣诞德州扑克 · 局域网牌桌已开张！');
console.log('');
console.log(`  本机访问：   http://localhost:${port}`);
if (lanUrls.length) {
  for (const url of lanUrls) console.log(`  局域网访问： ${url}`);
} else {
  console.log('  局域网访问： 未检测到局域网网卡（请确认设备已连接 Wi-Fi / 路由器）');
}
if (requestedPort !== 0 && port !== requestedPort) {
  console.log(`  ℹ️ 端口 ${requestedPort} 被占用，已自动改用 ${port}`);
}
console.log('');
console.log('  同一 Wi-Fi 下的手机 / 电脑打开局域网地址即可加入；');
console.log('  进入房间后可以复制邀请链接或把 4 位房间码发给朋友。');
console.log('  按 Ctrl+C 停止服务。');

const wsl = detectWsl();
if (wsl) {
  console.log('');
  if (wsl.mode === 'mirrored') {
    console.log('  💡 检测到 WSL 镜像网络模式（mirrored）：上面的局域网地址可供同一 Wi-Fi 的设备访问；');
    console.log('     若手机 / 其他设备打不开，需要用管理员 PowerShell 放行 Hyper-V 防火墙和 Windows 防火墙入站');
    console.log('     （复制 README「WSL 下运行 → 方案 A」里的两条命令执行一次即可）。');
  } else {
    console.log('  💡 检测到 WSL2 默认 NAT 网络：');
    console.log(`     · 在这台 Windows 电脑上，请直接用浏览器打开 http://localhost:${port}`);
    console.log('     · 上面的局域网地址是 WSL 内部虚拟网卡 IP，同一 Wi-Fi 下的手机无法直接访问；');
    console.log('       让手机访问的两种做法（WSL 镜像网络 / Windows 端口转发）见 README 的「WSL 下运行」一节。');
  }
}
console.log('');

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  console.log('\n正在关闭服务器…');
  server.close().finally(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (err) => {
  console.error('未捕获异常:', err);
});
process.on('unhandledRejection', (err) => {
  console.error('未处理的 Promise 拒绝:', err);
});
