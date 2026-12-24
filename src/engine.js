// 德州扑克牌局引擎（纯逻辑，无网络 / 定时器依赖）
// 一个 Room 实例代表一个房间：包含座位、筹码与一整手牌的完整状态机。
// 时间通过注入的 now() 获取，由外部定时调用 tick() 处理超时与自动下一手。

import { randomUUID } from 'node:crypto';
import { createDeck, shuffle, formatCard, formatCards } from '../shared/cards.js';
import { evaluate7, compareEvaluations, describeEvaluation } from '../shared/evaluator.js';

export class RuleError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RuleError';
  }
}

export const HANDOVER_MS = 7000; // 一手结束后的展示时间（到点自动开始下一手）
export const DISCONNECTED_GRACE_MS = 2500; // 掉线玩家的行动宽限时间

const LIMITS = {
  startingStack: [100, 10_000_000],
  smallBlind: [1, 1_000_000],
  bigBlind: [1, 2_000_000],
  maxPlayers: [2, 9],
  turnTime: [5, 600],
};

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** 规范化房间配置（非法值会被限制到合法区间） */
export function normalizeConfig(raw = {}) {
  const defaults = { startingStack: 1000, smallBlind: 10, bigBlind: 20, maxPlayers: 6, turnTime: 45 };
  const smallBlind = clampInt(raw.smallBlind, LIMITS.smallBlind[0], LIMITS.smallBlind[1], defaults.smallBlind);
  const bigBlind = clampInt(raw.bigBlind, smallBlind, LIMITS.bigBlind[1], Math.max(smallBlind * 2, defaults.bigBlind));
  let startingStack = clampInt(raw.startingStack, LIMITS.startingStack[0], LIMITS.startingStack[1], defaults.startingStack);
  startingStack = Math.max(startingStack, bigBlind * 2);
  const maxPlayers = clampInt(raw.maxPlayers, LIMITS.maxPlayers[0], LIMITS.maxPlayers[1], defaults.maxPlayers);
  const turnTime = clampInt(raw.turnTime, LIMITS.turnTime[0], LIMITS.turnTime[1], defaults.turnTime);
  return { startingStack, smallBlind, bigBlind, maxPlayers, turnTime };
}

/** 清理昵称：去掉控制字符、首尾空白，限制 12 个字符 */
export function cleanName(name) {
  const s = String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 12);
  return s || '玩家';
}

export class Room {
  /**
   * @param {object} opts
   * @param {string} opts.id 房间号（如 'XMAS'）
   * @param {string} [opts.name]
   * @param {object} [opts.config]
   * @param {() => number} [opts.rng]
   * @param {() => number} [opts.now]
   * @param {() => string[]} [opts.deckFactory] 测试时可注入固定牌堆（长度为 52，pop() 取牌）
   */
  constructor({ id, name = '', config = {}, rng = Math.random, now = Date.now, deckFactory } = {}) {
    if (!id) throw new Error('Room 需要 id');
    this.id = id;
    this.name = name;
    this.config = normalizeConfig(config);
    this.rng = rng;
    this.now = now;
    this.deckFactory = deckFactory || (() => shuffle(createDeck(), this.rng));

    this.seats = new Array(this.config.maxPlayers).fill(null);
    this.spectators = new Map();
    this.hostId = null;
    this.phase = 'waiting'; // waiting | playing | handover
    this.hand = null;
    this.handNumber = 0;
    this.buttonSeat = -1;
    this.handoverAt = null;
    this.log = [];
    this.chat = [];
    this.createdAt = this.now();
    this.lastActivity = this.createdAt;
    this.eliminatedClients = new Set(); // 本局已输光出局的浏览器 clientId（本局不再允许入座）
    this.bustedOutQueue = []; // 已出局待服务器把连接切换为观战的队列
  }

  // ───────────────────────── 基础查询 ─────────────────────────

  findSeat(seatId) {
    if (!seatId) return null;
    const idx = this.seats.findIndex((s) => s && s.id === seatId);
    return idx >= 0 ? [idx, this.seats[idx]] : null;
  }

  occupiedSeatIndexes() {
    const res = [];
    for (let i = 0; i < this.seats.length; i++) if (this.seats[i]) res.push(i);
    return res;
  }

  connectedSeatCount() {
    return this.seats.filter((s) => s && s.connected).length;
  }

  isEmpty() {
    return this.occupiedSeatIndexes().length === 0 && this.spectators.size === 0;
  }

  addLog(text, kind = 'info', seat = null) {
    this.log.push({ ts: this.now(), text, kind, seat });
    if (this.log.length > 200) this.log.splice(0, this.log.length - 200);
  }

  addChat(name, text) {
    this.chat.push({ name, text, ts: this.now() });
    if (this.chat.length > 100) this.chat.splice(0, this.chat.length - 100);
  }

  // ───────────────────────── 座位管理 ─────────────────────────

  addPlayer({ name, id = randomUUID(), token = randomUUID(), clientId = null } = {}) {
    if (clientId && this.eliminatedClients.has(clientId)) {
      throw new RuleError('你已在本局出局，只能观战');
    }
    let idx = this.seats.findIndex((s) => s === null);
    if (idx < 0) {
      // 结算展示中的出局席位可以先清理，让新玩家入座
      this.cleanupBusted();
      idx = this.seats.findIndex((s) => s === null);
    }
    if (idx < 0) throw new RuleError('房间已满');
    const seat = {
      id,
      token,
      name: cleanName(name),
      chips: this.config.startingStack,
      connected: true,
      leaving: false,
      busted: false,
      clientId: clientId || null,
      joinedAt: this.now(),
    };
    this.seats[idx] = seat;
    if (!this.hostId) this.hostId = id;
    this.addLog(`${seat.name} 加入了牌局`, 'join');
    return { seat: idx, player: seat };
  }

  isEliminated(clientId) {
    return !!clientId && this.eliminatedClients.has(clientId);
  }

  freeSeat(idx) {
    const seat = this.seats[idx];
    if (!seat) return;
    this.seats[idx] = null;
    if (this.hand) delete this.hand.players[idx];
    if (this.hostId === seat.id) {
      this.hostId = null;
      this.ensureValidHost();
    }
  }

  /** 确保房主是仍在座、有筹码的玩家（房主输光 / 离开时自动转移） */
  ensureValidHost() {
    const current = this.findSeat(this.hostId);
    if (current) {
      const s = current[1];
      if (!s.leaving && !s.busted && s.chips > 0) return;
    }
    const candidates = this.occupiedSeatIndexes().filter((i) => {
      const s = this.seats[i];
      return s && !s.leaving && !s.busted && s.chips > 0;
    });
    const next = candidates.find((i) => this.seats[i].connected) ?? candidates[0] ?? null;
    const oldHostId = this.hostId;
    this.hostId = next != null ? this.seats[next].id : null;
    if (this.hostId && this.hostId !== oldHostId) {
      this.addLog(`${this.seats[next].name} 成为新房主`, 'info');
    }
  }

  /** 清理出局玩家的临时座位（结算展示结束后调用） */
  cleanupBusted() {
    for (let i = 0; i < this.seats.length; i++) {
      if (this.seats[i] && this.seats[i].busted) this.freeSeat(i);
    }
  }

  /**
   * 一手结算后：把筹码输光的玩家标记为出局（座位保留到本次结算展示结束再清理），
   * 生成观战记录并入队，由服务器把他们的连接切换成观战身份。
   */
  markBusted() {
    let any = false;
    for (let i = 0; i < this.seats.length; i++) {
      const s = this.seats[i];
      if (!s || s.leaving || s.busted || s.chips > 0) continue;
      const wasConnected = s.connected !== false;
      s.busted = true;
      s.connected = false;
      any = true;
      if (s.clientId) this.eliminatedClients.add(s.clientId);
      const spectatorId = randomUUID();
      this.spectators.set(spectatorId, {
        id: spectatorId,
        name: s.name,
        connected: wasConnected,
        joinedAt: this.now(),
        clientId: s.clientId || null,
        busted: true,
        fromSeatId: s.id,
        token: s.token,
      });
      this.bustedOutQueue.push({ seatId: s.id, name: s.name, spectatorId });
      this.addLog(`${s.name} 筹码输光，已出局转为观战`, 'info');
    }
    if (any) this.ensureValidHost();
  }

  /** 移除观战者（如果是出局观战者，同时清理其结算展示用的临时座位） */
  removeSpectator(spectatorId) {
    const sp = this.spectators.get(spectatorId);
    if (!sp) return null;
    this.spectators.delete(spectatorId);
    if (sp.fromSeatId) {
      const found = this.findSeat(sp.fromSeatId);
      if (found && found[1].busted) this.freeSeat(found[0]);
    }
    return sp;
  }

  /**
   * 玩家主动离开房间。
   * 若正在参与进行中的一手牌：自动弃牌，座位保留到本手结束再移除（保证底池计算正确）。
   */
  removePlayer(seatId) {
    const found = this.findSeat(seatId);
    if (!found) return false;
    const [idx, seat] = found;
    const inLiveHand = this.phase === 'playing' && this.hand && !!this.hand.players[idx];

    if (inLiveHand) {
      const hp = this.hand.players[idx];
      seat.leaving = true;
      seat.connected = false;
      if (!hp.folded) {
        const wasActor = this.hand.actorSeat === idx;
        hp.folded = true;
        hp.hasActed = true;
        this.addLog(`${seat.name} 离开了牌局（自动弃牌）`, 'action', idx);
        if (this.playersRemaining().length <= 1) {
          this.finishByFold();
        } else if (wasActor) {
          this.hand.actorSeat = null;
          this.hand.turnDeadline = null;
          this.advanceAction(idx);
        }
      } else {
        this.addLog(`${seat.name} 离开了房间`, 'leave');
      }
      this.ensureValidHost();
      return true;
    }

    this.addLog(`${seat.name} 离开了房间`, 'leave');
    this.freeSeat(idx);
    return true;
  }

  cleanupLeaving() {
    for (let i = 0; i < this.seats.length; i++) {
      if (this.seats[i] && this.seats[i].leaving) this.freeSeat(i);
    }
  }

  /** 更新连接状态；掉线时如果是当前行动者，会缩短其操作时间 */
  setConnected(seatId, connected) {
    const found = this.findSeat(seatId);
    if (!found) return false;
    const [idx, seat] = found;
    if (seat.connected === connected) return false;
    seat.connected = connected;
    if (this.phase === 'playing' && this.hand && this.hand.actorSeat === idx && this.hand.turnDeadline != null) {
      const now = this.now();
      if (!connected) {
        this.hand.turnDeadline = Math.min(this.hand.turnDeadline, now + DISCONNECTED_GRACE_MS);
      } else {
        this.hand.turnDeadline = now + this.config.turnTime * 1000;
      }
    }
    return true;
  }

  // ───────────────────────── 开始游戏 ─────────────────────────

  /** 房主开始游戏（等待中或上一手结束后都可以调用；上一手展示期间调用会立即开始下一手） */
  start(seatId) {
    if (seatId !== this.hostId) throw new RuleError('只有房主可以开始游戏');
    if (this.phase === 'playing') throw new RuleError('牌局正在进行中');
    return this.startHand();
  }

  // ───────────────────────── 发牌辅助 ─────────────────────────

  nextSeatAfter(from, candidates) {
    const max = this.config.maxPlayers;
    for (let step = 1; step <= max; step++) {
      const idx = (from + step) % max;
      if (candidates.includes(idx)) return idx;
    }
    return -1;
  }

  nextInHandSeat(from, predicate) {
    const max = this.config.maxPlayers;
    for (let step = 1; step <= max; step++) {
      const idx = (from + step) % max;
      if (this.hand && this.hand.players[idx] && predicate(idx)) return idx;
    }
    return -1;
  }

  draw() {
    const card = this.hand.deck.pop();
    if (!card) throw new Error('牌堆已空');
    return card;
  }

  totalPot() {
    let sum = 0;
    if (this.hand) for (const p of Object.values(this.hand.players)) sum += p.totalBet;
    return sum;
  }

  playersRemaining() {
    if (!this.hand) return [];
    return Object.keys(this.hand.players)
      .map(Number)
      .filter((s) => !this.hand.players[s].folded);
  }

  // ───────────────────────── 开始一手牌 ─────────────────────────

  startHand() {
    if (this.phase === 'playing') throw new RuleError('牌局正在紧张进行中');
    this.cleanupLeaving();
    this.cleanupBusted();
    const cfg = this.config;
    const funded = this.occupiedSeatIndexes().filter((i) => this.seats[i].chips > 0);
    if (funded.length < 2) {
      this.toWaiting();
      throw new RuleError('至少需要 2 名有筹码的玩家');
    }

    this.handNumber += 1;
    // 庄家按钮轮转：盲注位与庄家都必须是有筹码的玩家
    let button;
    if (this.buttonSeat >= 0 && this.buttonSeat < cfg.maxPlayers) {
      button = this.nextSeatAfter(this.buttonSeat, funded);
    } else {
      button = funded[0];
    }
    this.buttonSeat = button;

    const n = funded.length;
    let sbSeat;
    let bbSeat;
    if (n === 2) {
      // 单挑：庄家即小盲，翻牌前先行动，翻牌后后行动
      sbSeat = button;
      bbSeat = this.nextSeatAfter(button, funded);
    } else {
      sbSeat = this.nextSeatAfter(button, funded);
      bbSeat = this.nextSeatAfter(sbSeat, funded);
    }

    const deck = this.deckFactory();
    if (!Array.isArray(deck) || deck.length !== 52 || new Set(deck).size !== 52) {
      throw new Error('deckFactory 必须返回一副 52 张不重复的扑克牌');
    }

    const hand = {
      number: this.handNumber,
      stage: 'preflop', // preflop | flop | turn | river | showdown | fold
      deck,
      community: [],
      buttonSeat: button,
      sbSeat,
      bbSeat,
      actorSeat: null,
      currentBet: cfg.bigBlind,
      minRaise: cfg.bigBlind,
      turnDeadline: null,
      startedAt: this.now(),
      players: {},
      pots: null,
      winners: null,
      results: null,
    };
    this.hand = hand;
    this.phase = 'playing';
    this.handoverAt = null;

    // 从庄家左手边开始依次发两张底牌
    const order = [];
    let cur = button;
    for (let i = 0; i < n; i++) {
      cur = this.nextSeatAfter(cur, funded);
      order.push(cur);
    }
    for (const s of order) {
      hand.players[s] = {
        hole: [], folded: false, allIn: false, bet: 0, totalBet: 0, hasActed: false, revealed: false, eval: null,
      };
    }
    for (let round = 0; round < 2; round++) {
      for (const s of order) hand.players[s].hole.push(this.draw());
    }

    this.addLog(`—— 第 ${this.handNumber} 手 · 盲注 ${cfg.smallBlind}/${cfg.bigBlind} ——`, 'hand');
    this.postBlind(sbSeat, cfg.smallBlind);
    this.postBlind(bbSeat, cfg.bigBlind);
    // 翻牌前从大盲左手边开始行动（单挑时即庄家/小盲）
    this.advanceAction(bbSeat);
    return hand;
  }

  postBlind(seatIdx, amount) {
    const seat = this.seats[seatIdx];
    const p = this.hand.players[seatIdx];
    const pay = Math.min(amount, seat.chips);
    seat.chips -= pay;
    p.bet += pay;
    p.totalBet += pay;
    if (seat.chips === 0) p.allIn = true;
    return pay;
  }

  setActor(seatIdx) {
    const hand = this.hand;
    if (seatIdx == null || seatIdx < 0) {
      hand.actorSeat = null;
      hand.turnDeadline = null;
      return;
    }
    hand.actorSeat = seatIdx;
    const seat = this.seats[seatIdx];
    const base = this.config.turnTime * 1000;
    const grace = seat && seat.connected === false ? Math.min(DISCONNECTED_GRACE_MS, base) : base;
    hand.turnDeadline = this.now() + grace;
  }

  /**
   * 一次行动结算后推进牌局：判断是否只剩一人 / 本轮下注是否结束 / 选出下一个行动者。
   * @param {number} fromSeat 从这里顺时针寻找下一个需要行动的玩家（通常是刚行动完的座位或大盲位）
   */
  advanceAction(fromSeat) {
    const hand = this.hand;
    if (!hand) return;
    hand.turnDeadline = null;
    hand.actorSeat = null;

    const remaining = this.playersRemaining();
    if (remaining.length <= 1) {
      this.finishByFold();
      return;
    }
    const able = remaining.filter((s) => !hand.players[s].allIn);
    const needing = able.filter((s) => !hand.players[s].hasActed || hand.players[s].bet < hand.currentBet);

    // 没人需要行动，或只剩一名可行动玩家且不欠筹码 → 本轮结束
    if (needing.length === 0 || (able.length === 1 && hand.players[able[0]].bet >= hand.currentBet)) {
      this.completeBettingRound();
      return;
    }

    const actor = this.nextInHandSeat(fromSeat, (s) => needing.includes(s));
    if (actor < 0) {
      this.completeBettingRound();
      return;
    }
    this.setActor(actor);
  }

  completeBettingRound() {
    const hand = this.hand;
    if (!hand) return;
    hand.actorSeat = null;
    hand.turnDeadline = null;

    const remaining = this.playersRemaining();
    if (remaining.length <= 1) {
      this.finishByFold();
      return;
    }
    // 收起本轮下注，进入下一条街
    for (const key of Object.keys(hand.players)) {
      const p = hand.players[key];
      p.bet = 0;
      p.hasActed = false;
    }
    hand.currentBet = 0;
    hand.minRaise = this.config.bigBlind;

    if (hand.stage === 'river') {
      this.showdown();
      return;
    }

    const able = remaining.filter((s) => !hand.players[s].allIn);
    this.advanceStreet();

    if (able.length <= 1) {
      // 已无人能继续下注（全下局面）：自动发完公共牌后摊牌
      while (hand.stage !== 'river') this.advanceStreet();
      this.showdown();
      return;
    }

    // 翻牌后：从庄家左手边第一位可行动玩家开始
    let first = -1;
    for (let step = 1; step <= this.config.maxPlayers; step++) {
      const idx = (hand.buttonSeat + step) % this.config.maxPlayers;
      if (able.includes(idx)) {
        first = idx;
        break;
      }
    }
    this.setActor(first);
  }

  advanceStreet() {
    const hand = this.hand;
    if (hand.stage === 'preflop') {
      hand.stage = 'flop';
      const cards = [this.draw(), this.draw(), this.draw()];
      hand.community.push(...cards);
      this.addLog(`翻牌：${formatCards(cards)}`, 'board');
    } else if (hand.stage === 'flop') {
      hand.stage = 'turn';
      const card = this.draw();
      hand.community.push(card);
      this.addLog(`转牌：${formatCard(card)}`, 'board');
    } else if (hand.stage === 'turn') {
      hand.stage = 'river';
      const card = this.draw();
      hand.community.push(card);
      this.addLog(`河牌：${formatCard(card)}`, 'board');
    }
  }

  // ───────────────────────── 玩家行动 ─────────────────────────

  /**
   * 玩家行动。
   * @param {number} seat 座位号
   * @param {'fold'|'check'|'call'|'raise'} action
   * @param {number} [raiseTo] raise 时表示“加注到”的本轮总下注额
   * @param {boolean} [auto] 是否为超时自动操作
   */
  act(seat, action, raiseTo, auto = false) {
    const hand = this.hand;
    if (this.phase !== 'playing' || !hand) throw new RuleError('当前没有进行中的牌局');
    if (hand.actorSeat !== seat) throw new RuleError('还没轮到你行动');
    const p = hand.players[seat];
    const pl = this.seats[seat];
    if (!p || !pl || p.folded || p.allIn) throw new RuleError('当前无法行动');

    const label = auto ? `${pl.name}（超时）` : pl.name;
    const toCall = Math.max(0, hand.currentBet - p.bet);

    const payChips = (amount) => {
      const pay = Math.min(amount, pl.chips);
      pl.chips -= pay;
      p.bet += pay;
      p.totalBet += pay;
      if (pl.chips === 0) p.allIn = true;
      return pay;
    };

    if (action === 'fold') {
      p.folded = true;
      p.hasActed = true;
      this.addLog(`${label} 弃牌`, 'action', seat);
      this.advanceAction(seat);
      return;
    }

    if (action === 'check') {
      if (toCall > 0) throw new RuleError(`需要跟注 ${toCall} 或弃牌`);
      p.hasActed = true;
      this.addLog(`${label} 过牌`, 'action', seat);
      this.advanceAction(seat);
      return;
    }

    if (action === 'call') {
      if (toCall === 0) {
        p.hasActed = true;
        this.addLog(`${label} 过牌`, 'action', seat);
        this.advanceAction(seat);
        return;
      }
      const pay = payChips(toCall);
      p.hasActed = true;
      this.addLog(`${label} 跟注 ${pay}${p.allIn ? '（全下）' : ''}`, 'action', seat);
      this.advanceAction(seat);
      return;
    }

    if (action === 'raise') {
      // 没有其他可跟注的玩家时不允许加注（避免无意义的未跟注下注）
      const othersAble = this.playersRemaining().filter((s) => s !== seat && !hand.players[s].allIn);
      if (othersAble.length === 0) throw new RuleError('没有其他玩家可以跟注，只能过牌 / 跟注 / 弃牌');
      const target = Math.floor(Number(raiseTo));
      if (!Number.isFinite(target) || target <= 0) throw new RuleError('加注金额无效');
      const maxTo = p.bet + pl.chips;
      if (target > maxTo) throw new RuleError('筹码不足');
      if (target <= hand.currentBet) throw new RuleError(`加注必须高于当前下注 ${hand.currentBet}`);
      const fullMinTo = hand.currentBet === 0 ? this.config.bigBlind : hand.currentBet + hand.minRaise;
      if (target < fullMinTo && target !== maxTo) {
        throw new RuleError(`最少要加注到 ${Math.min(fullMinTo, maxTo)}`);
      }
      const oldCurrent = hand.currentBet;
      const delta = target - p.bet;
      if (delta > pl.chips) throw new RuleError('筹码不足');
      payChips(delta);
      const isFullRaise = target - oldCurrent >= hand.minRaise;
      if (isFullRaise) {
        hand.minRaise = target - oldCurrent;
        for (const s of this.playersRemaining()) {
          if (s === seat) continue;
          const other = hand.players[s];
          if (!other.allIn) other.hasActed = false;
        }
      }
      hand.currentBet = target;
      p.hasActed = true;
      const verb = oldCurrent === 0 ? '下注' : '加注到';
      this.addLog(`${label} ${verb} ${target}${p.allIn ? '（全下）' : ''}`, 'action', seat);
      this.advanceAction(seat);
      return;
    }

    throw new RuleError('未知操作');
  }

  // ───────────────────────── 结算 ─────────────────────────

  finishByFold() {
    const hand = this.hand;
    if (!hand || hand.stage === 'showdown' || hand.stage === 'fold') return;
    const remaining = this.playersRemaining();
    if (remaining.length !== 1) return;
    const winnerSeat = remaining[0];
    const winner = this.seats[winnerSeat];
    const name = winner?.name ?? hand.players[winnerSeat]?.name ?? '玩家';
    const total = this.totalPot();
    if (winner) winner.chips += total;

    // 结算后亮出所有参与玩家的底牌（含已弃牌者），并尽量算出牌型供展示
    for (const s of Object.keys(hand.players).map(Number)) {
      const p = hand.players[s];
      p.revealed = true;
      if (hand.community.length >= 3) {
        try {
          p.eval = evaluate7([...p.hole, ...hand.community]);
        } catch (err) {
          p.eval = null;
        }
      }
    }

    hand.stage = 'fold';
    hand.actorSeat = null;
    hand.turnDeadline = null;
    hand.pots = [{ amount: total, winners: [winnerSeat] }];
    hand.winners = [{ seat: winnerSeat, name, amount: total }];
    hand.results = [{ seat: winnerSeat, name, label: null, cards: null, won: total }];
    this.addLog(`【${name}】赢得底池 ${total}（其他玩家弃牌）`, 'win', winnerSeat);
    this.endHand();
  }

  showdown() {
    const hand = this.hand;
    if (!hand || hand.stage === 'showdown' || hand.stage === 'fold') return;
    hand.stage = 'showdown';
    hand.actorSeat = null;
    hand.turnDeadline = null;

    const remaining = this.playersRemaining();
    // 结算后亮出所有参与玩家的底牌（含已弃牌者），并计算牌型供展示
    for (const s of Object.keys(hand.players).map(Number)) {
      const p = hand.players[s];
      p.revealed = true;
      try {
        p.eval = evaluate7([...p.hole, ...hand.community]);
      } catch (err) {
        p.eval = null;
      }
    }

    // 边池拆分：按所有玩家（含弃牌者）的投入分层
    const entries = Object.entries(hand.players).map(([s, p]) => ({
      seat: Number(s), amount: p.totalBet, folded: p.folded,
    }));
    const levels = [...new Set(entries.map((e) => e.amount).filter((a) => a > 0))].sort((a, b) => a - b);
    const pots = [];
    let prev = 0;
    for (const level of levels) {
      let amount = 0;
      for (const e of entries) {
        if (e.amount > prev) amount += Math.min(e.amount, level) - prev;
      }
      let eligible = remaining.filter((s) => hand.players[s].totalBet >= level);
      if (eligible.length === 0) eligible = remaining.slice();
      if (amount > 0) pots.push({ amount, eligible });
      prev = level;
    }

    const results = remaining.map((s) => {
      const p = hand.players[s];
      const seat = this.seats[s];
      return {
        seat: s,
        name: seat?.name ?? '玩家',
        label: p.eval ? describeEvaluation(p.eval).label : null,
        cards: p.eval ? p.eval.cards : null,
        won: 0,
      };
    });
    const resultBySeat = new Map(results.map((r) => [r.seat, r]));
    const winnings = new Map();
    const N = this.config.maxPlayers;
    const describedPots = [];

    for (const pot of pots) {
      let best = null;
      let winners = [];
      for (const s of pot.eligible) {
        const ev = hand.players[s]?.eval;
        if (!ev) continue;
        if (!best) {
          best = ev;
          winners = [s];
        } else {
          const cmp = compareEvaluations(ev, best);
          if (cmp > 0) {
            best = ev;
            winners = [s];
          } else if (cmp === 0) {
            winners.push(s);
          }
        }
      }
      if (winners.length === 0) winners = pot.eligible.slice(0, 1);
      // 余数筹码按庄家左手边起顺时针顺序分配
      const ordered = [...winners].sort(
        (a, b) => ((a - hand.buttonSeat - 1 + 2 * N) % N) - ((b - hand.buttonSeat - 1 + 2 * N) % N),
      );
      const base = Math.floor(pot.amount / ordered.length);
      let rem = pot.amount - base * ordered.length;
      for (const s of ordered) {
        const amt = base + (rem > 0 ? 1 : 0);
        if (rem > 0) rem -= 1;
        if (amt > 0) {
          winnings.set(s, (winnings.get(s) || 0) + amt);
          const r = resultBySeat.get(s);
          if (r) r.won += amt;
        }
      }
      describedPots.push({ amount: pot.amount, winners: ordered });
    }

    for (const [s, amt] of winnings) {
      const seat = this.seats[s];
      if (seat) seat.chips += amt;
    }
    hand.pots = describedPots;
    hand.winners = [...winnings.entries()]
      .filter(([, amount]) => amount > 0)
      .map(([seat, amount]) => ({
        seat,
        name: this.seats[seat]?.name ?? resultBySeat.get(seat)?.name ?? '玩家',
        amount,
      }));
    hand.results = results;

    for (const r of results) {
      if (r.label) this.addLog(`摊牌：${r.name} 亮出 ${r.label}`, 'show');
    }
    for (const w of hand.winners) {
      const label = resultBySeat.get(w.seat)?.label;
      this.addLog(`【${w.name}】${label ? `以 ${label} ` : ''}赢得 ${w.amount}`, 'win', w.seat);
    }
    this.endHand();
  }

  endHand() {
    const hand = this.hand;
    if (!hand) return;
    hand.actorSeat = null;
    hand.turnDeadline = null;
    this.phase = 'handover';
    this.handoverAt = this.now() + HANDOVER_MS;
    this.cleanupLeaving();
    this.markBusted();
    const funded = this.occupiedSeatIndexes().filter((i) => !this.seats[i].busted && this.seats[i].chips > 0);
    if (funded.length < 2) {
      this.addLog('不足 2 名有筹码的玩家，等待新玩家加入…', 'info');
    }
  }

  toWaiting() {
    this.phase = 'waiting';
    this.hand = null;
    this.handoverAt = null;
    this.cleanupLeaving();
    this.cleanupBusted();
  }

  /** 由服务器定时调用：处理行动超时与自动开始下一手 */
  tick(now = this.now()) {
    let changed = false;
    if (this.phase === 'playing' && this.hand) {
      const hand = this.hand;
      if (hand.actorSeat != null && hand.turnDeadline != null && now >= hand.turnDeadline) {
        const seatIdx = hand.actorSeat;
        const p = hand.players[seatIdx];
        if (p && !p.folded && !p.allIn) {
          const toCall = Math.max(0, hand.currentBet - p.bet);
          try {
            this.act(seatIdx, toCall === 0 ? 'check' : 'fold', undefined, true);
            changed = true;
          } catch (err) {
            try {
              this.act(seatIdx, 'fold', undefined, true);
              changed = true;
            } catch (err2) {
              // 忽略：极端状态保护
            }
          }
        }
      }
    } else if (this.phase === 'handover' && this.handoverAt != null && now >= this.handoverAt) {
      const funded = this.occupiedSeatIndexes().filter((i) => !this.seats[i].busted && this.seats[i].chips > 0);
      const connected = this.seats.filter((s) => s && s.connected && !s.busted).length;
      if (funded.length < 2) {
        this.toWaiting();
        changed = true;
      } else if (connected >= 1) {
        try {
          this.startHand();
          changed = true;
        } catch (err) {
          // 忽略：保持当前状态，下次 tick 再试
        }
      }
      // 其他情况：有筹码的玩家都掉线了，暂停在结算展示界面，等待有人重新连接
    }
    return changed;
  }

  // ───────────────────────── 对外状态（按视角隐藏底牌） ─────────────────────────

  /**
   * 生成可以发送给客户端的房间状态。
   * - 座位上玩家：进行中只能看到自己的底牌，结算后亮出所有参与玩家的底牌；
   * - 观战者（包含输光出局转为观战的玩家）：任何阶段都可以看到所有人的底牌（上帝视角）。
   * @param {{ seatId?: string, spectatorId?: string }} viewer 观看者；带 seatId 表示已入座的玩家，否则为观战者
   */
  getPublicState(viewer = {}) {
    const hand = this.hand;
    const viewerSeat = viewer && viewer.seatId ? this.findSeat(viewer.seatId) : null;
    const viewerIdx = viewerSeat && !viewerSeat[1].busted ? viewerSeat[0] : -1;
    const isSpectatorView = viewerIdx < 0;
    const viewerSpectator = viewer && viewer.spectatorId ? this.spectators.get(viewer.spectatorId) : null;
    const freeSeatsCount = this.seats.filter((s) => !s || s.busted).length;
    const bustedSpectator = isSpectatorView
      && !!(viewerSpectator && (viewerSpectator.busted || this.isEliminated(viewerSpectator.clientId)));

    const seats = this.seats.map((s, idx) => {
      if (!s) return null;
      const hp = hand && hand.players[idx] ? hand.players[idx] : null;
      const exposed = !!hp && !!hp.revealed; // 结算后亮牌标记（所有人可见）
      let hole = null;
      // 座位上玩家只看自己的底牌（结算后全亮）；观战视角始终可看到所有人的底牌
      if (hp && (idx === viewerIdx || exposed || isSpectatorView)) hole = hp.hole;
      return {
        seat: idx,
        id: s.id,
        name: s.name,
        chips: s.chips,
        connected: s.connected !== false,
        leaving: !!s.leaving,
        busted: !!s.busted,
        isHost: s.id === this.hostId,
        inHand: !!hp,
        folded: hp ? hp.folded : false,
        allIn: hp ? hp.allIn : false,
        bet: hp ? hp.bet : 0,
        totalBet: hp ? hp.totalBet : 0,
        hasActed: hp ? hp.hasActed : false,
        isDealer: !!hand && hand.buttonSeat === idx,
        isSmallBlind: !!hand && hand.sbSeat === idx,
        isBigBlind: !!hand && hand.bbSeat === idx,
        isActor: !!hand && hand.actorSeat === idx,
        exposed,
        hole,
        handLabel: hp && hp.eval ? describeEvaluation(hp.eval).label : null,
        won: hand && hand.winners ? (hand.winners.find((w) => w.seat === idx)?.amount ?? 0) : 0,
      };
    });

    let you = null;
    if (viewerIdx >= 0) {
      const seat = this.seats[viewerIdx];
      const hp = hand && hand.players[viewerIdx] ? hand.players[viewerIdx] : null;
      const isTurn = this.phase === 'playing' && !!hand && hand.actorSeat === viewerIdx && !!hp && !hp.folded && !hp.allIn;
      const toCallRaw = hand && hp ? Math.max(0, hand.currentBet - hp.bet) : 0;
      const toCall = Math.min(toCallRaw, seat.chips);
      const maxRaiseTo = hp ? hp.bet + seat.chips : 0;
      let minRaiseTo = 0;
      if (hand && hp) {
        const fullMinTo = hand.currentBet === 0 ? this.config.bigBlind : hand.currentBet + hand.minRaise;
        minRaiseTo = Math.min(fullMinTo, maxRaiseTo);
      }
      const othersAble = isTurn
        ? this.playersRemaining().filter((s) => s !== viewerIdx && !hand.players[s].allIn).length
        : 0;
      const fundedSeats = this.occupiedSeatIndexes().filter((i) => !this.seats[i].busted && this.seats[i].chips > 0).length;
      you = {
        seat: viewerIdx,
        seatId: seat.id,
        name: seat.name,
        isHost: seat.id === this.hostId,
        isTurn,
        inHand: !!hp,
        folded: hp ? hp.folded : false,
        allIn: hp ? hp.allIn : false,
        toCall,
        canCheck: isTurn && toCallRaw === 0,
        canCall: isTurn && toCallRaw > 0,
        canRaise: isTurn && othersAble > 0,
        minRaiseTo,
        maxRaiseTo,
        canStart: seat.id === this.hostId && this.phase !== 'playing' && fundedSeats >= 2,
        fundedSeats,
      };
    }

    return {
      serverTime: Date.now(),
      room: {
        id: this.id,
        name: this.name,
        phase: this.phase,
        hostId: this.hostId,
        handNumber: this.handNumber,
        config: this.config,
        handoverAt: this.handoverAt,
        createdAt: this.createdAt,
      },
      seats,
      hand: hand
        ? {
            number: hand.number,
            stage: hand.stage,
            community: hand.community,
            pot: this.totalPot(),
            currentBet: hand.currentBet,
            minRaise: hand.minRaise,
            actorSeat: hand.actorSeat,
            turnDeadline: hand.turnDeadline,
            buttonSeat: hand.buttonSeat,
            sbSeat: hand.sbSeat,
            bbSeat: hand.bbSeat,
            pots: hand.pots,
            winners: hand.winners,
            results: hand.results,
          }
        : null,
      you,
      spectating: viewerIdx < 0,
      bustedSpectator,
      canSitDown: viewerIdx < 0 && !bustedSpectator && freeSeatsCount > 0,
      freeSeats: freeSeatsCount,
      spectators: [...this.spectators.values()].filter((s) => s.connected !== false).map((s) => s.name),
      log: this.log.slice(-120),
      chat: this.chat.slice(-60),
    };
  }
}
