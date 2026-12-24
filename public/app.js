// 圣诞德州扑克 · 浏览器端逻辑（原生 ESM，无需构建）
import { RANK_LABELS, SUIT_SYMBOLS } from '/shared/cards.js';
import { evaluateHand, describeEvaluation } from '/shared/evaluator.js';

const $ = (id) => document.getElementById(id);

const SESSION_KEY = 'xmas-poker-session';
const SPECTATE_KEY = 'xmas-poker-spectate';
const NAME_KEY = 'xmas-poker-name';
const CLIENT_KEY = 'xmas-poker-client-id';

const STAGE_LABELS = {
  preflop: '翻牌前', flop: '翻牌', turn: '转牌', river: '河牌', showdown: '摊牌', fold: '弃牌结束',
};
const AVATARS = ['🎅', '🤶', '🎄', '⛄', '🦌', '🎁', '🔔', '⭐', '❄️', '🧦', '🍪', '🕯️', '☃️', '🧝', '🧑‍🎄'];
const RANDOM_NAMES = ['驯鹿', '雪人', '姜饼人', '圣诞老人', '铃铛', '雪花', '礼物', '麋鹿', '精灵', '松果', '热可可', '糖果杖'];

// ── 运行时状态 ──
let ws = null;
let wsOpen = false;
let reconnectTimer = null;
let session = null;
let gs = null; // 服务器最近下发的牌桌状态
let activeTab = 'log';
let panelOpen = false;
let lastChatRoom = null;
let lastChatCount = 0;
let lastRoomsJson = '';
let pollingRooms = false;
let actionLock = false;
let actionLockTimer = null;
let lastAuxClick = 0;
let lanOrigin = null; // 服务端探测到的局域网访问地址（本机用 localhost 打开时用于生成邀请链接）
let cachedClientId = null;
const raiseState = { sig: '', value: null };

// ── 小工具 ──

function fmt(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('en-US');
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function debounce(fn, ms) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(...args); }, ms);
  };
}

function avatarFor(name) {
  let h = 0;
  const s = String(name || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATARS[h % AVATARS.length];
}

function fmtTime(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function toast(message, type = 'info') {
  const layer = $('toast-layer');
  if (!layer) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  layer.appendChild(el);
  while (layer.children.length > 4) layer.removeChild(layer.firstChild);
  setTimeout(() => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 300);
  }, 3200);
}

// ── 本地存储：座位会话 / 观战 / 昵称 ──

function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    return s && s.roomId && s.seatId && s.token ? s : null;
  } catch { return null; }
}
function saveSession(s) {
  try {
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else localStorage.removeItem(SESSION_KEY);
  } catch { /* 忽略隐私模式等存储异常 */ }
}
function loadSpectate() {
  try {
    const raw = localStorage.getItem(SPECTATE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    return s && s.roomId ? s : null;
  } catch { return null; }
}
function saveSpectate(s) {
  try {
    if (s) localStorage.setItem(SPECTATE_KEY, JSON.stringify(s));
    else localStorage.removeItem(SPECTATE_KEY);
  } catch { /* ignore */ }
}
function clearSession() {
  session = null;
  saveSession(null);
}

function getNick() {
  const el = $('nick-input');
  return el ? el.value.trim().slice(0, 12) : '';
}
function ensureNick() {
  const nick = getNick();
  if (!nick) {
    toast('请先输入昵称', 'error');
    $('nick-input').focus();
    return false;
  }
  try { localStorage.setItem(NAME_KEY, nick); } catch { /* ignore */ }
  return true;
}
function initNick() {
  let saved = '';
  try { saved = localStorage.getItem(NAME_KEY) || ''; } catch { /* ignore */ }
  if (!saved) {
    saved = RANDOM_NAMES[Math.floor(Math.random() * RANDOM_NAMES.length)] + Math.floor(Math.random() * 90 + 10);
  }
  $('nick-input').value = saved;
  try { localStorage.setItem(NAME_KEY, saved); } catch { /* ignore */ }
}

function parseHashRoom() {
  const m = /room=([A-Za-z0-9]+)/.exec(location.hash || '');
  return m ? m[1].toUpperCase() : '';
}

/** 浏览器持久化的客户端标识：用于筹码输光出局后本局禁止再次入座 */
function getClientId() {
  if (cachedClientId) return cachedClientId;
  try {
    let id = localStorage.getItem(CLIENT_KEY);
    if (!id) {
      const c = globalThis.crypto;
      id = c && typeof c.randomUUID === 'function'
        ? c.randomUUID()
        : `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(CLIENT_KEY, id);
    }
    cachedClientId = id;
    return id;
  } catch {
    cachedClientId = cachedClientId || `c-${Math.random().toString(36).slice(2, 12)}`;
    return cachedClientId;
  }
}

// ── WebSocket 连接 ──

function wsUrl() {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
}

function setConnStatus(online) {
  const dot = $('conn-indicator');
  if (dot) dot.classList.toggle('online', !!online);
}

function sendRaw(obj) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch { return false; }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWs();
  }, 1200);
}

function connectWs() {
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  try {
    ws = new WebSocket(wsUrl());
  } catch {
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    wsOpen = true;
    setConnStatus(true);
    const hashRoom = parseHashRoom();
    const s = loadSession();
    const sp = loadSpectate();
    if (s && (!hashRoom || hashRoom === s.roomId)) {
      sendRaw({ type: 'resume', roomId: s.roomId, seatId: s.seatId, token: s.token, clientId: getClientId() });
    } else if (sp && (!hashRoom || hashRoom === sp.roomId)) {
      sendRaw({ type: 'joinRoom', roomId: sp.roomId, name: sp.name || '观战者', spectate: true, clientId: getClientId() });
    }
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleServerMessage(msg);
  };
  ws.onclose = (ev) => {
    wsOpen = false;
    ws = null;
    setConnStatus(false);
    if ((!ev || ev.code !== 4001) && gs) toast('与服务器的连接断开了，正在重连…', 'error');
    scheduleReconnect();
  };
  ws.onerror = () => {
    try { if (ws) ws.close(); } catch { /* ignore */ }
  };
}

// ── 服务器消息处理 ──

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'joined': {
      const hash = `#room=${msg.roomId}`;
      if (location.hash !== hash) history.replaceState(null, '', hash);
      if (msg.spectate) {
        session = null;
        saveSession(null);
        saveSpectate({ roomId: msg.roomId, name: msg.name || '观战者' });
      } else {
        session = { roomId: msg.roomId, seatId: msg.seatId, token: msg.token, name: msg.name };
        saveSession(session);
        saveSpectate(null);
        try { localStorage.setItem(NAME_KEY, msg.name); } catch { /* ignore */ }
      }
      break;
    }
    case 'state': {
      const st = msg.state;
      st.clockOffset = st.serverTime - Date.now();
      gs = st;
      resetActionLock();
      enterGameView();
      renderGame();
      break;
    }
    case 'error': {
      resetActionLock();
      toast(msg.message || '操作失败，请稍后再试', 'error');
      break;
    }
    case 'resumeFailed': {
      clearSession();
      const wasInGame = !!gs;
      if (wasInGame) {
        gs = null;
        const code = parseHashRoom() || $('join-code').value;
        showLobby({ keepHash: true });
        if (code) $('join-code').value = code;
      }
      toast(msg.message || '座位已失效，请重新加入房间', 'error');
      break;
    }
    case 'replaced': {
      clearSession();
      gs = null;
      resetActionLock();
      showLobby();
      toast(msg.message || '你的座位已在其他页面恢复', 'info');
      break;
    }
    case 'busted': {
      // 筹码输光：服务器已把本连接切换为观战身份，后续 state 会以观战视角下发
      clearSession();
      saveSpectate({ roomId: msg.roomId, name: msg.name || '观战者' });
      resetActionLock();
      toast('筹码已输光，已自动转为观战（本局不再返回牌桌）', 'info');
      break;
    }
    case 'left': {
      break;
    }
    default: {
      break;
    }
  }
}

// ── 视图切换与离开房间 ──

function enterGameView() {
  const lobby = $('lobby-view');
  const game = $('game-view');
  if (!game.classList.contains('hidden')) return;
  lobby.classList.add('hidden');
  game.classList.remove('hidden');
  closePanel();
}

function showLobby({ keepHash = false } = {}) {
  const lobby = $('lobby-view');
  const game = $('game-view');
  if (game) game.classList.add('hidden');
  if (lobby) lobby.classList.remove('hidden');
  closePanel();
  if (!keepHash && location.hash) history.replaceState(null, '', location.pathname + location.search);
  lastRoomsJson = '';
  pollRooms(true);
}

function requestLeave() {
  if (!gs) { showLobby(); return; }
  const y = gs.you;
  const live = gs.room.phase === 'playing' && y && y.inHand && !y.folded;
  const msg = live
    ? '牌局正在进行中，现在离开会自动弃牌并失去座位，确定离开吗？'
    : '确定要离开房间吗？';
  if (!window.confirm(msg)) return;
  if (wsOpen) sendRaw({ type: 'leave' });
  clearSession();
  saveSpectate(null);
  gs = null;
  resetActionLock();
  showLobby();
}

// ── 操作锁（防止连点导致重复提交） ──

const LOCK_SELECTOR = '#action-controls .btn.act, #action-controls [data-act="sitdown"]';
function lockAction() {
  actionLock = true;
  document.querySelectorAll(LOCK_SELECTOR).forEach((b) => { b.disabled = true; });
  if (actionLockTimer) clearTimeout(actionLockTimer);
  actionLockTimer = setTimeout(() => { actionLock = false; actionLockTimer = null; }, 1800);
}
function resetActionLock() {
  actionLock = false;
  if (actionLockTimer) { clearTimeout(actionLockTimer); actionLockTimer = null; }
  document.querySelectorAll(LOCK_SELECTOR).forEach((b) => { b.disabled = false; });
}

// ── 大厅：房间列表 / 创建 / 加入 ──

async function pollRooms(force = false) {
  if (pollingRooms) return;
  const lobby = $('lobby-view');
  if (!force && ((lobby && lobby.classList.contains('hidden')) || document.hidden)) return;
  pollingRooms = true;
  try {
    const res = await fetch('/api/rooms', { cache: 'no-store' });
    if (!res.ok) throw new Error('bad status');
    const data = await res.json();
    const rooms = Array.isArray(data.rooms) ? data.rooms : [];
    const json = JSON.stringify(rooms);
    if (json !== lastRoomsJson || force) {
      lastRoomsJson = json;
      renderRoomList(rooms);
    }
  } catch {
    // 忽略网络错误：下一次轮询会重试
  } finally {
    pollingRooms = false;
  }
}

function renderRoomList(rooms) {
  const el = $('room-list');
  if (!el) return;
  if (!rooms.length) {
    el.innerHTML = `<div class="room-list-empty"><div class="big-emoji">⛄</div><div>还没有牌局哦～<br>先在左边创建一个房间，<br>再把页面地址发给同一 Wi-Fi 下的朋友吧！</div></div>`;
    return;
  }
  const phaseLabels = { waiting: '等待中', playing: '游戏中', handover: '本手结束' };
  el.innerHTML = rooms.map((r) => {
    const full = r.players >= r.maxPlayers;
    return `<div class="room-card">
      <div class="room-card-main">
        <div class="room-card-title">${esc(r.name)} <span class="code-chip">${esc(r.id)}</span></div>
        <div class="room-card-meta">
          <span class="phase-badge phase-${esc(r.phase)}">${phaseLabels[r.phase] || esc(r.phase)}</span>
          <span>👥 ${r.players}/${r.maxPlayers}${r.connected < r.players ? `（${r.connected} 人在线）` : ''}</span>
          <span>盲注 ${r.smallBlind}/${r.bigBlind}</span>
          <span>筹码 ${fmt(r.startingStack)}</span>
          ${r.handNumber ? `<span>第 ${r.handNumber} 手</span>` : ''}
          ${r.spectators ? `<span>👀 ${r.spectators}</span>` : ''}
        </div>
      </div>
      <div class="room-card-actions">
        <button class="btn small" type="button" data-join="${esc(r.id)}" ${full ? 'disabled' : ''}>${full ? '已满' : '加入'}</button>
        <button class="btn small ghost" type="button" data-spectate="${esc(r.id)}">观战</button>
      </div>
    </div>`;
  }).join('');
}

/** 根据所选盲注禁用低于 2 倍大盲的起始筹码档位，并自动切到最小可用档位 */
function syncStackOptions() {
  const blinds = ($('cfg-blinds').value || '10/20').split('/').map(Number);
  const bigBlind = Number(blinds[1]) || 20;
  const minStack = bigBlind * 2;
  const stackEl = $('cfg-stack');
  if (!stackEl) return;
  let firstValid = null;
  for (const opt of stackEl.options) {
    const v = Number(opt.value);
    const ok = v >= minStack;
    opt.disabled = !ok;
    if (ok && firstValid == null) firstValid = opt.value;
  }
  if (Number(stackEl.value) < minStack && firstValid != null) {
    stackEl.value = firstValid;
  }
}

function createRoomFromForm() {
  if (!ensureNick()) return;
  const blinds = ($('cfg-blinds').value || '10/20').split('/').map(Number);
  const startingStack = Number($('cfg-stack').value);
  if (!(startingStack >= blinds[1] * 2)) {
    toast(`起始筹码至少为 2 倍大盲（${blinds[0]}/${blinds[1]} 盲注至少需要 ${blinds[1] * 2}）`, 'error');
    $('cfg-stack').focus();
    return;
  }
  const config = {
    smallBlind: blinds[0],
    bigBlind: blinds[1],
    startingStack,
    maxPlayers: Number($('cfg-max').value),
    turnTime: Number($('cfg-time').value),
  };
  if (!sendRaw({ type: 'createRoom', name: getNick(), roomName: $('room-name').value.trim(), config, clientId: getClientId() })) {
    toast('连接中断，正在重连，请稍后再试', 'error');
  }
}

function joinByCode(raw) {
  const code = String(raw || '').trim().toUpperCase();
  if (!code) {
    toast('请输入房间码', 'error');
    $('join-code').focus();
    return;
  }
  if (!ensureNick()) return;
  if (!sendRaw({ type: 'joinRoom', roomId: code, name: getNick(), spectate: false, clientId: getClientId() })) {
    toast('连接中断，正在重连，请稍后再试', 'error');
  }
}

function bindLobby() {
  $('nick-input').addEventListener('input', () => {
    const nick = getNick();
    try { localStorage.setItem(NAME_KEY, nick); } catch { /* ignore */ }
  });
  $('btn-create').addEventListener('click', createRoomFromForm);
  $('cfg-blinds').addEventListener('change', syncStackOptions);
  syncStackOptions();
  $('btn-join-code').addEventListener('click', () => joinByCode($('join-code').value));
  $('join-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); joinByCode($('join-code').value); }
  });
  $('join-code').addEventListener('input', () => {
    const el = $('join-code');
    el.value = el.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  });
  $('room-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); createRoomFromForm(); }
  });
  $('btn-refresh').addEventListener('click', () => pollRooms(true));
  $('room-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-join], button[data-spectate]');
    if (!btn || btn.disabled) return;
    if (btn.dataset.join) {
      if (!ensureNick()) return;
      if (!sendRaw({ type: 'joinRoom', roomId: btn.dataset.join, name: getNick(), spectate: false, clientId: getClientId() })) {
        toast('连接中断，正在重连，请稍后再试', 'error');
      }
    } else if (btn.dataset.spectate) {
      const name = getNick() || '观战者';
      if (!sendRaw({ type: 'joinRoom', roomId: btn.dataset.spectate, name, spectate: true, clientId: getClientId() })) {
        toast('连接中断，正在重连，请稍后再试', 'error');
      }
    }
  });
}

// ── 牌桌渲染：卡牌 / 座位位置 / 顶部信息 / 中央公共牌 ──

function cardHtml(card, opts = {}) {
  const cls = ['card'];
  if (opts.cls) cls.push(...String(opts.cls).split(' ').filter(Boolean));
  if (!card) {
    if (opts.placeholder) {
      cls.push('placeholder');
      return `<div class="${cls.join(' ')}"></div>`;
    }
    cls.push('back');
    return `<div class="${cls.join(' ')}"><span class="back-icon">❄</span></div>`;
  }
  const red = card[1] === 'h' || card[1] === 'd';
  cls.push('face', red ? 'red' : 'black');
  return `<div class="${cls.join(' ')}"><span class="card-rank">${RANK_LABELS[card[0]]}</span><span class="card-suit">${SUIT_SYMBOLS[card[1]]}</span></div>`;
}

/** 计算座位在牌桌上的百分比位置：主角始终在正下方，其余按顺时针（座位号递增）环绕 */
function computeSeatPositions(indexes, heroSeat) {
  const map = new Map();
  const n = indexes.length;
  if (!n) return map;
  const startIdx = heroSeat >= 0 ? indexes.indexOf(heroSeat) : 0;
  const base = startIdx >= 0 ? startIdx : 0;
  const tableEl = $('table');
  const narrow = tableEl ? tableEl.clientWidth < 620 : window.innerWidth < 620;
  const rx = narrow ? 36 : 39.5;
  const ry = narrow ? 35 : 36.5;
  const cy = 52.5;
  for (let k = 0; k < n; k++) {
    const idx = indexes[(base + k) % n];
    const theta = Math.PI / 2 + (k * 2 * Math.PI) / n;
    map.set(idx, { x: 50 + rx * Math.cos(theta), y: cy + ry * Math.sin(theta) });
  }
  return map;
}

function renderGame() {
  if (!gs) return;
  updateTopbar();
  renderSeats();
  renderCenter();
  renderHeroDock();
  renderControls();
  renderLog();
  renderChat();
  tickTimers();
}

function updateTopbar() {
  const state = gs;
  const room = state.room;
  const hand = state.hand;
  $('tb-room-name').textContent = room.name;
  $('tb-room-code').textContent = room.id;
  let phaseText;
  if (room.phase === 'waiting') phaseText = '等待开始';
  else if (room.phase === 'handover') phaseText = '本手结束';
  else phaseText = hand ? (STAGE_LABELS[hand.stage] || '进行中') : '进行中';
  $('tb-info').innerHTML = `
    <span>盲注 <b>${room.config.smallBlind}/${room.config.bigBlind}</b></span>
    <span>第 <b>${room.handNumber}</b> 手</span>
    <span class="phase-badge phase-${esc(room.phase)}">${phaseText}</span>`;
  document.title = `${room.name} (${room.id}) · 圣诞德州扑克`;
}

function renderCenter() {
  const state = gs;
  const hand = state.hand;
  const stageEl = $('center-stage');
  const commEl = $('community-cards');
  const potEl = $('pot-display');
  if (!stageEl || !commEl || !potEl) return;
  if (!hand) {
    stageEl.textContent = state.room.phase === 'waiting' ? '等待开始' : '准备中';
    commEl.innerHTML = Array.from({ length: 5 }, () => cardHtml(null, { cls: 'slot', placeholder: true })).join('');
    potEl.innerHTML = `<span class="pot-label">盲注</span><b>${state.room.config.smallBlind} / ${state.room.config.bigBlind}</b>`;
    return;
  }
  stageEl.textContent = `${STAGE_LABELS[hand.stage] || ''} · 第 ${hand.number} 手`;
  const cards = hand.community || [];
  commEl.innerHTML = Array.from({ length: 5 }, (_, i) => (
    cards[i] ? cardHtml(cards[i], { cls: 'board' }) : cardHtml(null, { cls: 'slot', placeholder: true })
  )).join('');
  potEl.innerHTML = `<span class="pot-label">底池</span><b>${fmt(hand.pot)}</b>`;
}

function renderSeats() {
  const state = gs;
  const layer = $('seats-layer');
  if (!layer) return;
  const phase = state.room.phase;
  const occupied = [];
  for (let i = 0; i < state.seats.length; i++) if (state.seats[i]) occupied.push(i);
  let placed;
  if (phase === 'waiting') {
    placed = [];
    for (let i = 0; i < state.seats.length; i++) placed.push(i);
  } else {
    placed = occupied;
  }
  if (!placed.length) { layer.innerHTML = ''; return; }
  const heroSeat = state.you ? state.you.seat : -1;
  const pos = computeSeatPositions(placed, heroSeat);
  const hand = state.hand;
  const html = [];

  // 先画下注筹码（贴近桌子中心）
  for (const idx of occupied) {
    const seat = state.seats[idx];
    if (hand && seat.bet > 0) {
      const p = pos.get(idx);
      if (p) {
        const bx = 50 + (p.x - 50) * 0.64;
        const by = 52.5 + (p.y - 52.5) * 0.64;
        html.push(`<div class="bet-chip" style="left:${bx.toFixed(2)}%;top:${by.toFixed(2)}%"><span class="chip-dot"></span>${fmt(seat.bet)}</div>`);
      }
    }
  }

  for (const idx of placed) {
    const p = pos.get(idx);
    if (!p) continue;
    const seat = state.seats[idx];
    const style = `left:${p.x.toFixed(2)}%;top:${p.y.toFixed(2)}%`;
    if (!seat) {
      html.push(`<div class="seat is-empty" style="${style}"><div class="empty-inner">+</div><div class="empty-label">空位</div></div>`);
      continue;
    }
    const hole = Array.isArray(seat.hole) ? seat.hole : [];
    const classes = ['seat'];
    if (idx === heroSeat) classes.push('is-hero');
    if (seat.isActor) classes.push('is-actor');
    if (seat.folded) classes.push('is-folded');
    if (seat.allIn) classes.push('is-allin');
    if (seat.won > 0) classes.push('is-winner');
    if (seat.busted) classes.push('is-busted');
    if (seat.exposed) classes.push('is-revealed');
    if (!seat.connected && !seat.busted) classes.push('is-offline');
    if (seat.leaving) classes.push('is-leaving');

    let cardsHtml = '';
    if (seat.inHand && hole.length === 2) {
      const dim = seat.folded && !seat.exposed ? ' foldedcard' : '';
      cardsHtml = hole.map((c) => cardHtml(c, { cls: 'mini' + dim })).join('');
    } else if (seat.inHand) {
      cardsHtml = cardHtml(null, { cls: 'mini' }) + cardHtml(null, { cls: 'mini' });
    }

    let badges = '';
    if (seat.isDealer) badges += '<span class="badge dealer" title="庄家">D</span>';
    if (seat.isSmallBlind) badges += '<span class="badge blind">SB</span>';
    if (seat.isBigBlind) badges += '<span class="badge blind">BB</span>';

    let footer = '';
    if (seat.won > 0) {
      footer = `<div class="seat-win">🏆 +${fmt(seat.won)}</div>`;
    } else if (seat.busted) {
      footer = `<div class="seat-hand busted-hand" title="${esc(seat.handLabel || '已出局')}">已出局${seat.handLabel ? ` · ${esc(seat.handLabel)}` : ''}</div>`;
    } else if (seat.folded && seat.exposed && seat.handLabel) {
      footer = `<div class="seat-hand folded-hand" title="${esc(seat.handLabel)}">已弃牌 · ${esc(seat.handLabel)}</div>`;
    } else if (seat.folded) {
      footer = '<div class="seat-status">已弃牌</div>';
    } else if (seat.exposed && seat.handLabel) {
      footer = `<div class="seat-hand">${esc(seat.handLabel)}</div>`;
    } else if (seat.leaving) {
      footer = '<div class="seat-status">已离开</div>';
    } else if (!seat.connected) {
      footer = '<div class="seat-status offline">离线</div>';
    } else if (seat.inHand && seat.allIn) {
      footer = '<div class="seat-status allin">全下</div>';
    }

    const timer = seat.isActor && hand && hand.turnDeadline
      ? `<div class="seat-timer" data-deadline="${hand.turnDeadline}">…</div>`
      : '';
    const crown = seat.isHost ? '<span class="crown" title="房主">👑</span>' : '';

    html.push(`<div class="${classes.join(' ')}" style="${style}">
      <div class="seat-cards">${cardsHtml}</div>
      <div class="seat-plate">
        <div class="seat-avatar">${avatarFor(seat.name)}${timer}</div>
        <div class="seat-meta">
          <div class="seat-name">${crown}${esc(seat.name)}</div>
          <div class="seat-chips">${fmt(seat.chips)}</div>
        </div>
        ${badges ? `<div class="seat-badges">${badges}</div>` : ''}
      </div>
      ${footer}
    </div>`);
  }
  layer.innerHTML = html.join('');
}

// ── 主角信息区 ──

function renderHeroDock() {
  const state = gs;
  const dock = $('hero-dock');
  if (!dock) return;
  const y = state.you;
  if (!y) {
    dock.innerHTML = state.spectating
      ? `<div class="hero-handname">${state.bustedSpectator ? '已出局 · 观战中' : '👀 观战中'}</div>`
      : '';
    return;
  }
  const seat = state.seats[y.seat];
  const hole = seat && Array.isArray(seat.hole) ? seat.hole : [];
  let cardsHtml;
  if (hole.length === 2) {
    cardsHtml = hole.map((c) => cardHtml(c, { cls: 'hero' })).join('');
  } else {
    cardsHtml = cardHtml(null, { cls: 'hero', placeholder: true }) + cardHtml(null, { cls: 'hero', placeholder: true });
  }
  let label = '';
  const hand = state.hand;
  if (hand && seat && seat.inHand) {
    if (seat.folded) {
      label = seat.exposed && seat.handLabel ? `已弃牌 · ${seat.handLabel}` : '已弃牌';
    } else if (hole.length === 2 && hand.community.length >= 3) {
      try {
        label = describeEvaluation(evaluateHand([...hole, ...hand.community])).label;
      } catch {
        label = '';
      }
    } else if (hole.length === 2) {
      label = seat.allIn ? '已全下' : '等待公共牌';
    }
  } else if (state.room.phase === 'waiting') {
    label = '等待开始';
  } else if (hand) {
    label = '本手旁观';
  }
  const dim = seat && seat.folded ? ' dim' : '';
  dock.innerHTML = `<div class="hero-cards${dim}">${cardsHtml}</div>
    <div class="hero-info">
      <div class="hero-name">${esc(y.name)}</div>
      <div class="hero-handname">${esc(label || '　')}</div>
    </div>`;
}

// ── 操作区：只在关键状态变化时重建，避免聊天等更新打断滑块操作 ──

function controlsSignature(state) {
  const y = state.you;
  const h = state.hand;
  return JSON.stringify({
    room: state.room.id,
    p: state.room.phase,
    n: state.room.handNumber,
    sp: state.spectating,
    cs: state.canSitDown,
    bs: state.bustedSpectator,
    y: y
      ? [y.seatId, y.isHost, y.isTurn, y.inHand, y.folded, y.allIn, y.toCall, y.canCheck, y.canCall,
        y.canRaise, y.minRaiseTo, y.maxRaiseTo, y.canStart, y.fundedSeats]
      : null,
    a: h ? [h.actorSeat, h.currentBet, h.pot, h.stage] : null,
    w: h && h.winners ? h.winners.map((w) => `${w.seat}:${w.name}:${w.amount}`) : null,
    r: h && h.results ? h.results.map((x) => `${x.seat}:${x.label || ''}:${x.won}`) : null,
    f: state.freeSeats,
    hs: state.room.handoverAt ? 1 : 0,
    sn: state.seats.filter((s) => s && !s.busted).length,
  });
}

/** 结算展示面板（座位玩家与观战者共用） */
function handoverBannerHtml(state, allowStart) {
  const y = state.you;
  const h = state.hand;
  const winners = (h && h.winners) || [];
  const results = (h && h.results) || [];
  const labelOf = (seat) => {
    const r = results.find((x) => x.seat === seat);
    return r && r.label ? r.label : '';
  };
  let lines = '';
  if (h && h.stage === 'fold') {
    lines = winners.map((w) => `<div class="result-line"><span>🏆</span> <b>${esc(w.name)}</b> 赢得底池 <span class="gold">+${fmt(w.amount)}</span> <span class="muted">（其他玩家弃牌）</span></div>`).join('');
  } else {
    lines = winners.map((w) => {
      const label = labelOf(w.seat);
      return `<div class="result-line"><span>🏆</span> <b>${esc(w.name)}</b>${label ? ` 以 <span class="hand-tag">${esc(label)}</span>` : ''} 赢得 <span class="gold">+${fmt(w.amount)}</span></div>`;
    }).join('');
  }
  const funded = state.seats.filter((s) => s && !s.busted && s.chips > 0).length;
  let next = '';
  if (funded >= 2) {
    next = '<span id="next-countdown" class="next-countdown">即将开始下一手…</span>';
    if (allowStart && y && y.isHost) {
      next += '<button class="btn primary small" data-act="start" type="button">立即下一手</button>';
    }
  } else {
    next = '<span class="status-text">不足 2 名有筹码的玩家，等待新玩家加入…</span>';
  }
  return `<div class="result-banner"><div class="result-lines">${lines || '<div class="result-line">本手结束</div>'}</div><div class="next-row">${next}</div></div>`;
}

function buildControlsHtml(state) {
  const y = state.you;
  const h = state.hand;
  const room = state.room;

  if (state.spectating || !y) {
    const seated = state.seats.filter((s) => s && !s.busted).length;
    const banner = room.phase === 'handover' && h ? handoverBannerHtml(state, false) : '';
    let sitPart;
    if (state.canSitDown) {
      sitPart = '<button class="btn primary" data-act="sitdown" type="button">入座游戏</button>';
    } else if (state.bustedSpectator) {
      sitPart = '<span class="status-text">（本局已出局，仅可观战）</span>';
    } else {
      sitPart = '<span class="status-text">（房间已满）</span>';
    }
    return `${banner}<div class="controls-row">
      <span class="status-text">${state.bustedSpectator ? '🚪 已出局 · 观战中' : '👀 观战中'} · ${seated}/${room.config.maxPlayers} 人 · 可见全员手牌</span>
      ${sitPart}
    </div>`;
  }

  if (room.phase === 'waiting') {
    const funded = y.fundedSeats;
    let html = '<div class="controls-row">';
    if (y.isHost) {
      html += `<button class="btn primary big" data-act="start" type="button" ${funded >= 2 ? '' : 'disabled'}>🎄 开始游戏</button>`;
      html += `<span class="status-text">${funded >= 2 ? `${funded} 名玩家已就绪，点击开始第一手` : '至少需要 2 名有筹码的玩家才能开始'}</span>`;
    } else {
      html += `<span class="status-text">⏳ 等待房主开始游戏…（${funded} 人已就绪）</span>`;
    }
    html += '</div>';
    return html;
  }

  if (room.phase === 'handover') {
    return handoverBannerHtml(state, true);
  }

  // phase === 'playing'
  if (y.isTurn) {
    const canRaise = y.canRaise && y.maxRaiseTo > 0;
    const raiseTo = raiseState.value != null ? raiseState.value : y.minRaiseTo;
    const raisingVerb = h && h.currentBet === 0 ? '下注' : '加注到';
    const callLabel = y.canCheck ? '过牌' : `跟注 ${fmt(y.toCall)}`;
    let html = '<div class="turn-controls">';
    if (canRaise) {
      html += `<div class="raise-box">
        <div class="raise-head"><span>${raisingVerb}</span><input id="raise-input" type="number" inputmode="numeric" min="${y.minRaiseTo}" max="${y.maxRaiseTo}" step="1" value="${raiseTo}"><span class="raise-range">范围 ${fmt(y.minRaiseTo)} – ${fmt(y.maxRaiseTo)}</span></div>
        <input id="raise-slider" type="range" min="${y.minRaiseTo}" max="${y.maxRaiseTo}" step="1" value="${raiseTo}">
        <div class="raise-presets">
          <button type="button" class="preset" data-preset="min">最小加注</button>
          <button type="button" class="preset" data-preset="half">½ 池</button>
          <button type="button" class="preset" data-preset="threequarter">⅔ 池</button>
          <button type="button" class="preset" data-preset="pot">底池</button>
          <button type="button" class="preset" data-preset="allin">全下</button>
        </div>
      </div>`;
    }
    html += `<div class="btn-row">
      <button class="btn act fold" data-act="fold" type="button">弃牌<kbd>F</kbd></button>
      <button class="btn act call" data-act="${y.canCheck ? 'check' : 'call'}" type="button">${callLabel}<kbd>空格</kbd></button>
      ${canRaise ? `<button class="btn act raise primary" id="btn-raise" data-act="raise" type="button">${raisingVerb} ${fmt(raiseTo)}<kbd>R</kbd></button>` : ''}
    </div>`;
    html += '</div>';
    return html;
  }

  let status;
  if (y.folded) {
    status = '你已弃牌，等待本手结束…';
  } else if (y.allIn) {
    status = '你已全下，等待发牌…';
  } else if (!y.inHand) {
    status = '本手旁观，下一手自动参与';
  } else {
    const actorSeat = h ? h.actorSeat : null;
    const actor = actorSeat != null ? state.seats[actorSeat] : null;
    status = actor ? `等待 ${actor.name} 行动…` : '正在发牌…';
  }
  return `<div class="controls-row">
    <span class="status-text">${esc(status)}</span>
  </div>`;
}

function renderControls() {
  const state = gs;
  const el = $('action-controls');
  if (!el) return;
  const sig = controlsSignature(state);
  if (raiseState.sig === sig && el.dataset.sig === sig) return;
  raiseState.sig = sig;
  el.dataset.sig = sig;
  const y = state.you;
  if (y && y.isTurn && y.canRaise && y.maxRaiseTo > 0) {
    raiseState.value = y.minRaiseTo;
  } else {
    raiseState.value = null;
  }
  el.innerHTML = buildControlsHtml(state);
  tickTimers();
}

function setRaiseValue(raw) {
  const y = gs && gs.you;
  if (!y || !y.isTurn || !y.canRaise) return;
  let v = Math.round(Number(raw));
  const min = y.minRaiseTo;
  const max = y.maxRaiseTo;
  if (!Number.isFinite(v)) v = min;
  v = Math.max(min, Math.min(max, v));
  raiseState.value = v;
  const slider = $('raise-slider');
  const input = $('raise-input');
  const btn = $('btn-raise');
  if (slider && Number(slider.value) !== v) slider.value = v;
  if (input && Number(input.value) !== v) input.value = v;
  if (btn) {
    const verb = gs.hand && gs.hand.currentBet === 0 ? '下注' : '加注到';
    btn.innerHTML = `${verb} ${fmt(v)}<kbd>R</kbd>`;
  }
}

/** 计算快捷加注目标：标准底池加注公式，自动夹在最小/最大范围内 */
function presetRaiseTarget(kind) {
  const y = gs && gs.you;
  const h = gs && gs.hand;
  if (!y || !h) return 0;
  if (kind === 'min') return y.minRaiseTo;
  if (kind === 'allin') return y.maxRaiseTo;
  const heroSeat = gs.seats[y.seat];
  const heroBet = heroSeat ? heroSeat.bet : 0;
  const toCallRaw = Math.max(0, h.currentBet - heroBet);
  const frac = kind === 'pot' ? 1 : kind === 'threequarter' ? 0.75 : 0.5;
  const target = h.currentBet + Math.round(frac * (h.pot + toCallRaw));
  return Math.max(y.minRaiseTo, Math.min(y.maxRaiseTo, target));
}

function sendAction(action, raiseTo) {
  if (!wsOpen) {
    toast('连接中断，正在重连…', 'error');
    return;
  }
  if (actionLock) return;
  if (action === 'raise') {
    const y = gs && gs.you;
    if (!y) return;
    const value = Math.round(Number(raiseTo == null ? (raiseState.value == null ? y.minRaiseTo : raiseState.value) : raiseTo));
    if (sendRaw({ type: 'action', action: 'raise', raiseTo: value })) lockAction();
    else toast('连接中断，正在重连…', 'error');
    return;
  }
  if (sendRaw({ type: 'action', action })) lockAction();
  else toast('连接中断，正在重连…', 'error');
}

// ── 倒计时 / 日志 / 聊天 ──

function tickTimers() {
  if (!gs) return;
  const serverNow = Date.now() + (gs.clockOffset || 0);
  document.querySelectorAll('.seat-timer[data-deadline]').forEach((el) => {
    const deadline = Number(el.dataset.deadline);
    const remain = Math.max(0, deadline - serverNow);
    el.textContent = String(Math.ceil(remain / 1000));
    el.classList.toggle('urgent', remain <= 10000);
  });
  const cd = $('next-countdown');
  if (cd && gs.room.handoverAt) {
    const remain = Math.max(0, gs.room.handoverAt - serverNow);
    cd.textContent = remain > 0 ? `${Math.ceil(remain / 1000)} 秒后自动开始下一手` : '即将开始下一手…';
  }
}

function isPanelVisible() {
  if (window.innerWidth <= 960) return panelOpen;
  const sp = $('side-panel');
  return !(sp && sp.classList.contains('collapsed'));
}
function markUnread() {
  const d = $('chat-unread');
  if (d) d.classList.remove('hidden');
}
function clearUnread() {
  const d = $('chat-unread');
  if (d) d.classList.add('hidden');
}

function renderLog() {
  const el = $('tab-log');
  if (!el || !gs) return;
  const log = gs.log || [];
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  if (!log.length) {
    el.innerHTML = '<div class="chat-empty">还没有牌局记录</div>';
  } else {
    el.innerHTML = log.map((l) => `<div class="log-line kind-${esc(l.kind || 'info')}">${esc(l.text)}</div>`).join('');
  }
  if (nearBottom) el.scrollTop = el.scrollHeight;
}

function renderChat() {
  const el = $('chat-list');
  if (!el || !gs) return;
  const chat = gs.chat || [];
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  const sp = loadSpectate();
  const myName = gs.you ? gs.you.name : ((sp && sp.name) || '');
  if (!chat.length) {
    el.innerHTML = '<div class="chat-empty">还没有人说话，来打个招呼吧 👋</div>';
  } else {
    el.innerHTML = chat.map((m) => {
      const own = myName && m.name === myName;
      return `<div class="chat-msg${own ? ' own' : ''}">
        <div class="chat-meta"><span>${esc(m.name)}</span><span>${fmtTime(m.ts)}</span></div>
        <div class="chat-bubble">${esc(m.text)}</div>
      </div>`;
    }).join('');
  }
  if (nearBottom) el.scrollTop = el.scrollHeight;
  const roomKey = gs.room.id;
  if (roomKey !== lastChatRoom) {
    lastChatRoom = roomKey;
    lastChatCount = chat.length;
  } else if (chat.length > lastChatCount) {
    if (!(activeTab === 'chat' && isPanelVisible())) markUnread();
    lastChatCount = chat.length;
  } else if (chat.length < lastChatCount) {
    lastChatCount = chat.length;
  }
  if (activeTab === 'chat' && isPanelVisible()) clearUnread();
}

// ── 侧边栏 / 顶部按钮 ──

function openPanel() {
  const sp = $('side-panel');
  if (!sp) return;
  sp.classList.remove('collapsed');
  if (window.innerWidth <= 960) {
    panelOpen = true;
    sp.classList.add('open');
    const bd = $('panel-backdrop');
    if (bd) bd.classList.remove('hidden');
  }
  if (activeTab === 'chat') clearUnread();
}

function closePanel() {
  panelOpen = false;
  const sp = $('side-panel');
  if (sp) sp.classList.remove('open');
  const bd = $('panel-backdrop');
  if (bd) bd.classList.add('hidden');
}

function togglePanel() {
  if (window.innerWidth <= 960) {
    if (panelOpen) closePanel();
    else openPanel();
    return;
  }
  const sp = $('side-panel');
  if (!sp) return;
  sp.classList.toggle('collapsed');
  if (!sp.classList.contains('collapsed') && activeTab === 'chat') {
    clearUnread();
    const cl = $('chat-list');
    if (cl) cl.scrollTop = cl.scrollHeight;
  }
}

async function copyText(text, okMsg) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      toast(okMsg);
      return;
    }
  } catch { /* 继续尝试回退方案 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-100px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) toast(okMsg);
    else toast(`复制失败，请手动复制：${text}`, 'error');
  } catch {
    toast(`复制失败，请手动复制：${text}`, 'error');
  }
}

function bindGame() {
  $('btn-back').addEventListener('click', requestLeave);
  $('btn-leave').addEventListener('click', requestLeave);
  $('btn-copy-link').addEventListener('click', () => {
    if (!gs) return;
    const isLocal = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(location.hostname);
    const origin = isLocal && lanOrigin ? lanOrigin : location.origin;
    copyText(`${origin}/#room=${gs.room.id}`, '邀请链接已复制，快发给同一 Wi-Fi 下的朋友吧！');
  });
  $('tb-room-code').addEventListener('click', () => {
    if (!gs) return;
    copyText(gs.room.id, `房间码 ${gs.room.id} 已复制`);
  });
  $('btn-panel').addEventListener('click', togglePanel);
  $('panel-backdrop').addEventListener('click', closePanel);

  // 选项卡切换
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      activeTab = tab.dataset.tab;
      document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
      $('tab-log').classList.toggle('hidden', activeTab !== 'log');
      $('tab-chat').classList.toggle('hidden', activeTab !== 'chat');
      if (activeTab === 'chat') {
        clearUnread();
        const cl = $('chat-list');
        if (cl) cl.scrollTop = cl.scrollHeight;
      }
    });
  });

  // 聊天发送
  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('chat-input');
    const text = input.value.trim();
    if (!text) return;
    if (!wsOpen) {
      toast('连接中断，正在重连…', 'error');
      return;
    }
    if (sendRaw({ type: 'chat', text })) input.value = '';
    else toast('连接中断，正在重连…', 'error');
  });

  // 操作区：按钮点击（事件委托）
  const controls = $('action-controls');
  controls.addEventListener('click', (e) => {
    const preset = e.target.closest('button[data-preset]');
    if (preset) {
      setRaiseValue(presetRaiseTarget(preset.dataset.preset));
      return;
    }
    const btn = e.target.closest('button[data-act]');
    if (!btn || btn.disabled || !gs) return;
    const act = btn.dataset.act;
    if (act === 'sitdown') {
      const name = getNick() || (gs.you && gs.you.name) || '';
      if (sendRaw({ type: 'sitDown', name, clientId: getClientId() })) lockAction();
      return;
    }
    if (act === 'start') {
      const now = Date.now();
      if (now - lastAuxClick < 250) return; // 防止连点重复提交
      lastAuxClick = now;
      if (!wsOpen) { toast('连接中断，正在重连…', 'error'); return; }
      sendRaw({ type: 'start' });
      return;
    }
    if (act === 'raise') sendAction('raise');
    else sendAction(act);
  });

  // 滑块与数字输入同步
  controls.addEventListener('input', (e) => {
    const t = e.target;
    if (t.id === 'raise-slider') {
      setRaiseValue(t.value);
    } else if (t.id === 'raise-input') {
      const y = gs && gs.you;
      if (!y) return;
      const n = Math.round(Number(t.value));
      if (!Number.isFinite(n)) return;
      const v = Math.max(y.minRaiseTo, Math.min(y.maxRaiseTo, n));
      raiseState.value = v;
      const slider = $('raise-slider');
      if (slider) slider.value = v;
      const btn = $('btn-raise');
      if (btn) {
        const verb = gs.hand && gs.hand.currentBet === 0 ? '下注' : '加注到';
        btn.innerHTML = `${verb} ${fmt(v)}<kbd>R</kbd>`;
      }
    }
  });
  controls.addEventListener('change', (e) => {
    if (e.target.id === 'raise-input') {
      setRaiseValue(e.target.value);
    }
  });
}

// ── 键盘快捷键：F 弃牌 · 空格 过牌/跟注 · R 加注 · Esc 关闭侧栏 ──

document.addEventListener('keydown', (e) => {
  if (!gs || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  const game = $('game-view');
  if (!game || game.classList.contains('hidden')) return;
  const tag = (e.target && e.target.tagName ? e.target.tagName : '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
  if (e.key === 'Escape') {
    closePanel();
    return;
  }
  const y = gs.you;
  if (!y || !y.isTurn || !wsOpen) return;
  const key = e.key.toLowerCase();
  if (key === 'f') {
    e.preventDefault();
    sendAction('fold');
  } else if (key === 'r' && y.canRaise) {
    e.preventDefault();
    sendAction('raise');
  } else if (key === ' ' || key === 'c') {
    e.preventDefault();
    sendAction(y.canCheck ? 'check' : 'call');
  }
});

// ── 启动 ──

function init() {
  initNick();
  getClientId(); // 提前生成并持久化浏览器标识（本局出局后用于禁止再次入座）
  session = loadSession();
  const hashRoom = parseHashRoom();
  if (hashRoom) $('join-code').value = hashRoom;
  bindLobby();
  bindGame();
  setConnStatus(false);
  fetch('/api/info', { cache: 'no-store' })
    .then((res) => (res.ok ? res.json() : null))
    .then((info) => {
      if (info && Array.isArray(info.lanUrls) && info.lanUrls.length) lanOrigin = info.lanUrls[0];
    })
    .catch(() => { /* 忽略：邀请链接会退回当前地址 */ });
  connectWs();
  pollRooms(true);
  setInterval(() => pollRooms(), 2500);
  setInterval(tickTimers, 200);
  window.addEventListener('resize', debounce(() => {
    if (gs) renderSeats();
  }, 120));
  window.addEventListener('online', () => {
    if (!wsOpen) {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      connectWs();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (!wsOpen) {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      connectWs();
    } else if (!gs) {
      pollRooms(true);
    }
    tickTimers();
  });
  if (hashRoom && !(session && session.roomId === hashRoom)) {
    $('join-code').focus();
  }
}

init();
