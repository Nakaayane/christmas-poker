// HTTP + WebSocket 服务：静态站点、房间大厅、实时牌局同步
// 启动入口见根目录 server.js

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomInt } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { Room, RuleError, cleanName, normalizeConfig } from './engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SHARED_DIR = path.join(ROOT, 'shared');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRoomCode(rooms) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  return 'R' + Date.now().toString(36).toUpperCase().slice(-4);
}

function normalizeRoomId(raw) {
  return String(raw ?? '').trim().toUpperCase();
}

/** 严格校验创建房间时的参数（客户端传的是预设值，但服务端仍要防范非法输入） */
function validateConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const startingStack = Number(src.startingStack ?? 1000);
  const smallBlind = Number(src.smallBlind ?? 10);
  const bigBlind = Number(src.bigBlind ?? 20);
  const maxPlayers = Number(src.maxPlayers ?? 6);
  const turnTime = Number(src.turnTime ?? 45);
  if (![startingStack, smallBlind, bigBlind, maxPlayers, turnTime].every(Number.isFinite)) {
    throw new RuleError('房间参数无效');
  }
  if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 9) {
    throw new RuleError('人数上限需在 2~9 之间');
  }
  if (!Number.isInteger(smallBlind) || smallBlind < 1 || smallBlind > 100000) {
    throw new RuleError('小盲金额无效');
  }
  if (!Number.isInteger(bigBlind) || bigBlind < smallBlind || bigBlind > 1000000) {
    throw new RuleError('大盲金额无效');
  }
  if (!Number.isInteger(startingStack) || startingStack < bigBlind * 2 || startingStack > 10_000_000) {
    throw new RuleError('起始筹码至少为 2 倍大盲');
  }
  if (!Number.isInteger(turnTime) || turnTime < 5 || turnTime > 600) {
    throw new RuleError('行动时间需在 5~600 秒之间');
  }
  return normalizeConfig({ startingStack, smallBlind, bigBlind, maxPlayers, turnTime });
}

function sanitizeText(raw, maxLen) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeChat(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 200);
}

/** 浏览器端持久化的客户端标识（用于本局出局后禁止再次入座） */
function sanitizeClientId(raw) {
  return String(raw ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

function safeJson(obj) {
  return JSON.stringify(obj);
}

/** 判断是否是应忽略的虚拟 / 不可用 IPv4 地址（代理 TUN、链路本地地址等） */
function isIgnoredLanIp(ip) {
  if (!ip || ip.startsWith('0.')) return true;
  if (ip.startsWith('169.254.')) return true; // 链路本地地址
  if (ip.startsWith('198.18.') || ip.startsWith('198.19.')) return true; // 代理 TUN（Clash / Mihomo 等）常用的基准测试网段
  return false;
}

function lanIpPriority(ip) {
  if (ip.startsWith('192.168.')) return 0; // 常见家庭 / 办公局域网
  if (ip.startsWith('10.')) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
  return 3;
}

/**
 * 获取本机的局域网访问地址。
 * 自动忽略 169.254.x.x、198.18.x.x 等虚拟网卡地址，并把常见局域网网段排在前面，
 * 这样 WSL 镜像网络或电脑装有代理工具时，真实 Wi-Fi 地址也会排在第一项。
 * @param {number} port
 * @param {ReturnType<typeof os.networkInterfaces>} [ifaces] 可注入网卡信息（便于测试）
 */
function getLanUrls(port, ifaces = os.networkInterfaces()) {
  const ips = [];
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      if (!info || info.family !== 'IPv4' || info.internal) continue;
      if (!info.address || isIgnoredLanIp(info.address)) continue;
      if (!ips.includes(info.address)) ips.push(info.address);
    }
  }
  ips.sort((a, b) => lanIpPriority(a) - lanIpPriority(b));
  return ips.map((ip) => `http://${ip}:${port}`);
}

function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  let baseDir = PUBLIC_DIR;
  if (rel === '/') rel = '/index.html';
  if (rel.startsWith('/shared/')) {
    baseDir = SHARED_DIR;
    rel = rel.slice('/shared'.length);
  }
  const filePath = path.resolve(baseDir, '.' + rel);
  if (filePath !== baseDir && !filePath.startsWith(baseDir + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      try { res.destroy(); } catch { /* ignore */ }
    });
    stream.pipe(res);
  });
}

/**
 * 创建扑克服务器（HTTP + WebSocket）。
 * 返回 { start(), close(), rooms, conns, listRooms(), port, getLanUrls() }
 */
export function createPokerServer(options = {}) {
  const startPort = options.port !== undefined ? Number(options.port) : (Number(process.env.PORT) || 3000);
  const host = options.host || '0.0.0.0';
  let actualPort = startPort;

  /** @type {Map<string, Room>} */
  const rooms = new Map();
  /** @type {Set<object>} */
  const conns = new Set();

  // ───────────────────────── 基础工具 ─────────────────────────

  function send(conn, msg) {
    if (!conn || !conn.ws) return;
    if (conn.ws.readyState !== 1) return; // WebSocket.OPEN
    try {
      conn.ws.send(safeJson(msg));
    } catch {
      // 忽略发送失败：close 事件会负责清理
    }
  }

  function sendError(conn, err) {
    if (err instanceof RuleError) {
      send(conn, { type: 'error', message: err.message });
    } else {
      console.error('[ws] 未处理的错误:', err);
      send(conn, { type: 'error', message: '服务器开小差了，请稍后再试' });
    }
  }

  function clearConnRoom(conn) {
    conn.roomId = null;
    conn.seatId = null;
    conn.token = null;
    conn.spectatorId = null;
  }

  function getSeatedRoom(conn) {
    const room = conn.roomId ? rooms.get(conn.roomId) : null;
    if (!room || !conn.seatId) throw new RuleError('你还没有加入房间');
    return room;
  }

  function maybeDeleteRoom(room) {
    if (room && room.isEmpty()) rooms.delete(room.id);
  }

  /** 把已输光出局玩家的连接从座位切换为观战身份，并通知客户端 */
  function processBustedQueue(room) {
    if (!room || !Array.isArray(room.bustedOutQueue) || room.bustedOutQueue.length === 0) return;
    const queue = room.bustedOutQueue.splice(0, room.bustedOutQueue.length);
    for (const entry of queue) {
      const conn = room.seatConns.get(entry.seatId);
      if (!conn) continue;
      room.seatConns.delete(entry.seatId);
      room.spectatorConns.set(entry.spectatorId, conn);
      conn.seatId = null;
      conn.token = null;
      conn.spectatorId = entry.spectatorId;
      send(conn, { type: 'busted', roomId: room.id, name: entry.name, spectatorId: entry.spectatorId });
    }
  }

  function broadcastRoom(room) {
    if (!room) return;
    processBustedQueue(room);
    for (const [seatId, conn] of room.seatConns) {
      send(conn, { type: 'state', state: room.getPublicState({ seatId }) });
    }
    for (const conn of room.spectatorConns.values()) {
      send(conn, { type: 'state', state: room.getPublicState({ spectatorId: conn.spectatorId }) });
    }
    maybeDeleteRoom(room);
  }

  function listRooms() {
    return [...rooms.values()]
      .map((room) => {
        const idxs = room.occupiedSeatIndexes().filter((i) => !room.seats[i].busted);
        return {
          id: room.id,
          name: room.name,
          phase: room.phase,
          players: idxs.length,
          maxPlayers: room.config.maxPlayers,
          connected: idxs.filter((i) => room.seats[i].connected).length,
          smallBlind: room.config.smallBlind,
          bigBlind: room.config.bigBlind,
          startingStack: room.config.startingStack,
          turnTime: room.config.turnTime,
          handNumber: room.handNumber,
          spectators: [...room.spectators.values()].filter((s) => s.connected !== false).length,
          createdAt: room.createdAt,
        };
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  // ───────────────────────── 房间与连接管理 ─────────────────────────

  function createRoomRecord({ roomName, config }) {
    const code = generateRoomCode(rooms);
    const cleanRoomName = sanitizeText(roomName, 20) || `圣诞牌局 ${code}`;
    const room = new Room({ id: code, name: cleanRoomName, config });
    room.seatConns = new Map();
    room.spectatorConns = new Map();
    rooms.set(code, room);
    return room;
  }

  function attachSeat(conn, room, player) {
    conn.roomId = room.id;
    conn.seatId = player.id;
    conn.token = player.token;
    conn.spectatorId = null;
    conn.name = player.name;
    room.seatConns.set(player.id, conn);
    room.setConnected(player.id, true);
    room.lastActivity = Date.now();
    send(conn, {
      type: 'joined', roomId: room.id, seatId: player.id, token: player.token, name: player.name, spectate: false,
    });
    broadcastRoom(room);
  }

  function joinSeat(conn, room, rawName, clientId = null) {
    if (conn.roomId === room.id && conn.seatId) throw new RuleError('你已经在这个房间里了');
    const name = cleanName(rawName);
    const cid = sanitizeClientId(clientId) || conn.clientId || null;
    const { player } = room.addPlayer({ name, clientId: cid });
    if (conn.roomId) leaveCurrent(conn);
    conn.clientId = cid;
    attachSeat(conn, room, player);
    return player;
  }

  /** 把连接挂到某个观战记录上（支持恢复观战 / 出局后恢复观战身份） */
  function attachSpectatorConn(conn, room, sp) {
    if (conn.roomId && conn.roomId !== room.id) leaveCurrent(conn);
    if (conn.roomId === room.id && (conn.seatId || conn.spectatorId)) leaveCurrent(conn);
    const old = room.spectatorConns.get(sp.id);
    if (old && old !== conn) {
      send(old, { type: 'replaced', message: '你的观战身份已在其他页面恢复' });
      room.spectatorConns.delete(sp.id);
      clearConnRoom(old);
      try { old.ws.close(4001, 'replaced'); } catch { /* ignore */ }
    }
    sp.connected = true;
    room.spectatorConns.set(sp.id, conn);
    conn.roomId = room.id;
    conn.seatId = null;
    conn.token = null;
    conn.spectatorId = sp.id;
    conn.name = sp.name;
    conn.clientId = sp.clientId || conn.clientId || null;
    room.lastActivity = Date.now();
    send(conn, { type: 'joined', roomId: room.id, name: sp.name, spectate: true });
    broadcastRoom(room);
  }

  function joinSpectator(conn, room, rawName, clientId = null) {
    if (conn.roomId === room.id && conn.spectatorId) throw new RuleError('你已经在该房间观战了');
    if (conn.roomId) leaveCurrent(conn);
    const id = randomUUID();
    const name = cleanName(rawName || '观战者');
    const cid = sanitizeClientId(clientId) || conn.clientId || null;
    const sp = {
      id,
      name,
      connected: true,
      joinedAt: Date.now(),
      clientId: cid,
      busted: room.isEliminated(cid),
      fromSeatId: null,
      token: null,
    };
    room.spectators.set(id, sp);
    room.lastActivity = Date.now();
    conn.clientId = cid;
    attachSpectatorConn(conn, room, sp);
  }

  function resumeSeat(conn, rawRoomId, seatId, token, clientId = null) {
    const room = rooms.get(normalizeRoomId(rawRoomId));
    if (!room) throw new RuleError('房间不存在或已关闭');
    const cid = sanitizeClientId(clientId) || null;
    const found = room.findSeat(seatId);
    if (found && found[1].token === token) {
      const seat = found[1];
      if (seat.busted) {
        // 已输光出局：恢复为观战身份（本局不能再入座）
        let sp = [...room.spectators.values()].find((x) => x.fromSeatId === seatId && x.token === token);
        if (!sp) {
          const id = randomUUID();
          sp = {
            id,
            name: seat.name,
            connected: true,
            joinedAt: Date.now(),
            clientId: seat.clientId || cid || null,
            busted: true,
            fromSeatId: seat.id,
            token: seat.token,
          };
          room.spectators.set(id, sp);
        }
        attachSpectatorConn(conn, room, sp);
        return;
      }
      if (seat.leaving) throw new RuleError('座位已失效，请重新加入房间');
      if (conn.roomId && conn.roomId !== room.id) leaveCurrent(conn);
      const old = room.seatConns.get(seatId);
      if (old && old !== conn) {
        send(old, { type: 'replaced', message: '你的座位已在其他页面恢复' });
        room.seatConns.delete(seatId);
        clearConnRoom(old);
        try { old.ws.close(4001, 'replaced'); } catch { /* ignore */ }
      }
      if (conn.spectatorId) {
        const spId = conn.spectatorId;
        room.spectatorConns.delete(spId);
        room.removeSpectator(spId);
        conn.spectatorId = null;
      }
      if (!seat.clientId && cid) seat.clientId = cid;
      conn.clientId = seat.clientId || cid || conn.clientId || null;
      attachSeat(conn, room, seat);
      return;
    }
    // 座位已被清理后，仍可用原座位凭证恢复为已出局观战者
    const bustedSp = [...room.spectators.values()].find((x) => x.fromSeatId === seatId && x.token === token);
    if (bustedSp) {
      if (conn.roomId && conn.roomId !== room.id) leaveCurrent(conn);
      attachSpectatorConn(conn, room, bustedSp);
      return;
    }
    throw new RuleError('座位已失效，请重新加入房间');
  }

  /** 主动离开房间：座位上的人会被移除（进行中的牌局会自动弃牌），观战者直接移除 */
  function leaveCurrent(conn) {
    const room = conn.roomId ? rooms.get(conn.roomId) : null;
    const previousRoomId = conn.roomId;
    const prevSeatId = conn.seatId;
    const prevSpectatorId = conn.spectatorId;
    clearConnRoom(conn);
    if (!room) return;
    let changed = false;
    if (prevSeatId && room.seatConns.get(prevSeatId) === conn) {
      room.seatConns.delete(prevSeatId);
      room.removePlayer(prevSeatId);
      changed = true;
    } else if (prevSpectatorId && room.spectatorConns.get(prevSpectatorId) === conn) {
      room.spectatorConns.delete(prevSpectatorId);
      room.removeSpectator(prevSpectatorId);
      changed = true;
    }
    if (changed) {
      console.log(`[room ${previousRoomId}] ${conn.name || ''} 离开`);
      broadcastRoom(room);
    }
  }

  /** WebSocket 断开：保留座位等待重连，只把连接标记为掉线 */
  function handleClose(conn) {
    conns.delete(conn);
    const room = conn.roomId ? rooms.get(conn.roomId) : null;
    if (!room) {
      clearConnRoom(conn);
      return;
    }
    if (conn.seatId && room.seatConns.get(conn.seatId) === conn) {
      room.seatConns.delete(conn.seatId);
      room.setConnected(conn.seatId, false);
      room.lastActivity = Date.now();
      broadcastRoom(room);
    } else if (conn.spectatorId && room.spectatorConns.get(conn.spectatorId) === conn) {
      room.spectatorConns.delete(conn.spectatorId);
      const sp = room.spectators.get(conn.spectatorId);
      if (sp && sp.busted) {
        // 出局观战者保留记录，方便稍后凭原座位凭证恢复观战身份
        sp.connected = false;
      } else {
        room.removeSpectator(conn.spectatorId);
      }
      room.lastActivity = Date.now();
      broadcastRoom(room);
      maybeDeleteRoom(room);
    }
    clearConnRoom(conn);
  }

  // ───────────────────────── 消息分发 ─────────────────────────

  function handleMessage(conn, raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      sendError(conn, new RuleError('消息格式错误'));
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      sendError(conn, new RuleError('消息格式错误'));
      return;
    }
    try {
      switch (msg.type) {
        case 'createRoom': {
          const nick = sanitizeText(msg.name, 12);
          if (!nick) throw new RuleError('请先输入昵称');
          const config = validateConfig(msg.config);
          const room = createRoomRecord({ roomName: msg.roomName, config });
          joinSeat(conn, room, nick, msg.clientId);
          console.log(`[room ${room.id}] 创建房间「${room.name}」，房主 ${nick}`);
          break;
        }
        case 'joinRoom': {
          const room = rooms.get(normalizeRoomId(msg.roomId));
          if (!room) throw new RuleError('房间不存在或已关闭');
          const nick = sanitizeText(msg.name, 12);
          const clientId = sanitizeClientId(msg.clientId) || null;
          if (msg.spectate) {
            joinSpectator(conn, room, nick || '观战者', clientId);
          } else {
            if (!nick) throw new RuleError('请先输入昵称');
            if (room.isEliminated(clientId)) throw new RuleError('你已在本局出局，只能观战');
            joinSeat(conn, room, nick, clientId);
          }
          break;
        }
        case 'resume': {
          try {
            resumeSeat(conn, msg.roomId, msg.seatId, msg.token, msg.clientId);
          } catch (err) {
            send(conn, {
              type: 'resumeFailed',
              message: err instanceof RuleError ? err.message : '恢复座位失败',
            });
          }
          break;
        }
        case 'sitDown': {
          if (!conn.roomId || !conn.spectatorId) throw new RuleError('当前不在观战状态');
          const room = rooms.get(conn.roomId);
          if (!room) throw new RuleError('房间已关闭');
          const sp = room.spectators.get(conn.spectatorId);
          if ((sp && sp.busted) || room.isEliminated(conn.clientId)) {
            throw new RuleError('你已在本局出局，只能观战');
          }
          const nick = sanitizeText(msg.name, 12) || conn.name || '玩家';
          joinSeat(conn, room, nick, conn.clientId);
          break;
        }
        case 'start': {
          const room = getSeatedRoom(conn);
          room.lastActivity = Date.now();
          try {
            room.start(conn.seatId);
          } finally {
            broadcastRoom(room);
          }
          break;
        }
        case 'action': {
          const room = getSeatedRoom(conn);
          const found = room.findSeat(conn.seatId);
          if (!found) throw new RuleError('你已不在该房间中');
          room.lastActivity = Date.now();
          room.act(found[0], msg.action, msg.raiseTo);
          broadcastRoom(room);
          break;
        }
        case 'rebuy': {
          throw new RuleError('筹码输光后会自动转为观战，无法重新买入');
        }
        case 'chat': {
          if (!conn.roomId) throw new RuleError('请先加入房间');
          const room = rooms.get(conn.roomId);
          if (!room) throw new RuleError('房间已关闭');
          const text = sanitizeChat(msg.text);
          if (!text) break;
          let name = conn.name || '玩家';
          if (conn.seatId) {
            const f = room.findSeat(conn.seatId);
            if (f) name = f[1].name;
          }
          room.addChat(name, text);
          room.lastActivity = Date.now();
          broadcastRoom(room);
          break;
        }
        case 'leave': {
          leaveCurrent(conn);
          send(conn, { type: 'left' });
          break;
        }
        case 'ping': {
          send(conn, { type: 'pong', t: Date.now() });
          break;
        }
        default:
          throw new RuleError('未知的请求类型');
      }
    } catch (err) {
      sendError(conn, err);
    }
  }

  // ───────────────────────── HTTP / WebSocket 服务 ─────────────────────────

  const httpServer = http.createServer((req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/api/rooms') {
        res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
        res.end(safeJson({ rooms: listRooms(), serverTime: Date.now() }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/info') {
        res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
        res.end(safeJson({ port: actualPort, lanUrls: getLanUrls(actualPort) }));
        return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
        res.end(safeJson({ ok: true, rooms: rooms.size, uptime: Math.floor(process.uptime()) }));
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }
      serveStatic(req, res, url.pathname);
    } catch (err) {
      console.error('[http]', err);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    }
  });

  const wss = new WebSocketServer({ server: httpServer, maxPayload: 16 * 1024 });

  // ws 会把底层 http.Server 的 error 事件转发到 wss 上；必须监听，
  // 否则启动时遇到 EADDRINUSE 会变成未捕获异常直接崩溃，无法走到 start() 里的端口顺延逻辑。
  wss.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') return; // 由 httpServer 的 error 监听处理并自动换端口
    console.error('[ws]', err);
  });

  wss.on('connection', (ws) => {
    const conn = {
      id: randomUUID(), ws, roomId: null, seatId: null, token: null, spectatorId: null, name: null, alive: true,
    };
    conns.add(conn);
    ws.on('pong', () => { conn.alive = true; });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        sendError(conn, new RuleError('不支持二进制消息'));
        return;
      }
      handleMessage(conn, data);
    });
    ws.on('close', () => handleClose(conn));
    ws.on('error', () => {
      try { ws.terminate(); } catch { /* ignore */ }
    });
  });

  // ───────────────────────── 定时器与生命周期 ─────────────────────────

  let tickTimer = null;
  let cleanupTimer = null;
  let heartbeatTimer = null;

  function startTimers() {
    if (tickTimer) return;
    tickTimer = setInterval(() => {
      for (const room of [...rooms.values()]) {
        try {
          if (room.tick()) broadcastRoom(room);
        } catch (err) {
          console.error(`[room ${room.id}] tick 错误:`, err);
        }
      }
    }, 300);
    cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [code, room] of [...rooms.entries()]) {
        if (room.isEmpty()) {
          rooms.delete(code);
          continue;
        }
        const anyConnected = room.occupiedSeatIndexes().some((i) => room.seats[i].connected && !room.seats[i].busted)
          || [...room.spectators.values()].some((s) => s.connected !== false);
        if (!anyConnected && now - room.lastActivity > 5 * 60 * 1000) {
          rooms.delete(code);
          console.log(`[room ${code}] 长时间无人，已自动清理`);
        }
      }
    }, 15_000);
    heartbeatTimer = setInterval(() => {
      for (const conn of conns) {
        if (!conn.alive) {
          try { conn.ws.terminate(); } catch { /* ignore */ }
          continue;
        }
        conn.alive = false;
        try { conn.ws.ping(); } catch { /* ignore */ }
      }
    }, 30_000);
    tickTimer.unref?.();
    cleanupTimer.unref?.();
    heartbeatTimer.unref?.();
  }

  function stopTimers() {
    if (tickTimer) clearInterval(tickTimer);
    if (cleanupTimer) clearInterval(cleanupTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    tickTimer = null;
    cleanupTimer = null;
    heartbeatTimer = null;
  }

  function start() {
    return new Promise((resolve, reject) => {
      let attempts = 0;
      const tryListen = () => {
        const onError = (err) => {
          httpServer.removeListener('listening', onListening);
          if (err && err.code === 'EADDRINUSE' && attempts < 20 && startPort !== 0) {
            attempts += 1;
            actualPort = startPort + attempts;
            setImmediate(tryListen);
          } else {
            reject(err);
          }
        };
        const onListening = () => {
          httpServer.removeListener('error', onError);
          actualPort = httpServer.address().port;
          startTimers();
          resolve({ port: actualPort, host });
        };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        httpServer.listen(actualPort, host);
      };
      tryListen();
    });
  }

  async function close() {
    stopTimers();
    for (const conn of [...conns]) {
      try { conn.ws.terminate(); } catch { /* ignore */ }
    }
    conns.clear();
    rooms.clear();
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => {
      if (typeof httpServer.closeAllConnections === 'function') {
        try { httpServer.closeAllConnections(); } catch { /* ignore */ }
      }
      httpServer.close(() => resolve());
    });
  }

  return {
    httpServer,
    wss,
    rooms,
    conns,
    start,
    close,
    listRooms,
    getLanUrls: () => getLanUrls(actualPort),
    get port() {
      return actualPort;
    },
  };
}

export { getLanUrls };
