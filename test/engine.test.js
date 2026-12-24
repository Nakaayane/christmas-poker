import test from 'node:test';
import assert from 'node:assert/strict';
import { Room, RuleError, HANDOVER_MS, DISCONNECTED_GRACE_MS } from '../src/engine.js';
import { createDeck } from '../shared/cards.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 构造一个牌堆数组：pop() 依次返回 draws 中的牌（draws 为发牌顺序） */
function deckFromDraws(draws) {
  const all = createDeck();
  assert.equal(new Set(draws).size, draws.length, '指定牌有重复: ' + draws.join(' '));
  const used = new Set(draws);
  for (const c of draws) assert.ok(all.includes(c), '未知的牌: ' + c);
  const rest = all.filter((c) => !used.has(c));
  return [...rest, ...[...draws].reverse()];
}

/**
 * 创建测试房间。
 * draws 仅用于第一手牌，按实际发牌顺序给出：底牌（从庄家左手边开始，逐轮）
 * 然后是翻牌 3 张、转牌、河牌。
 */
function setup({ players = 2, stacks, config = {}, draws, rng } = {}) {
  let t = 1_000_000;
  const clock = {
    now: () => t,
    advance: (ms) => { t += ms; },
    set: (v) => { t = v; },
  };
  let handCount = 0;
  const room = new Room({
    id: 'TST1',
    name: '测试牌局',
    config: { startingStack: 1000, smallBlind: 10, bigBlind: 20, maxPlayers: 6, turnTime: 30, ...config },
    now: clock.now,
    rng: rng || mulberry32(12345),
    deckFactory: () => {
      handCount += 1;
      if (handCount === 1 && draws) return deckFromDraws(draws);
      return deckFromDraws([]);
    },
  });
  const names = ['Alice', 'Bob', 'Cara', 'Dan', 'Eve', 'Finn'];
  for (let i = 0; i < players; i++) {
    room.addPlayer({ name: names[i], id: 'p' + i, token: 't' + i, clientId: 'client-p' + i });
  }
  if (stacks) {
    stacks.forEach((v, i) => {
      if (room.seats[i]) room.seats[i].chips = v;
    });
  }
  return { room, clock };
}

test('单挑完整流程：盲注、行动顺序、摊牌结算', () => {
  const { room, clock } = setup({
    players: 2,
    draws: ['2c', 'As', '7d', 'Ah', '3s', '4h', '9c', 'Ts', 'Jd'],
  });
  const [A, B] = room.seats;
  room.start(A.id);
  const hand = room.hand;

  assert.equal(hand.stage, 'preflop');
  assert.equal(hand.buttonSeat, 0);
  assert.equal(hand.sbSeat, 0, '单挑时庄家即小盲');
  assert.equal(hand.bbSeat, 1);
  assert.equal(hand.actorSeat, 0, '单挑时庄家/小盲翻牌前先行动');
  assert.equal(A.chips, 990);
  assert.equal(B.chips, 980);
  assert.equal(hand.currentBet, 20);
  assert.deepEqual(hand.players[0].hole, ['As', 'Ah']);
  assert.deepEqual(hand.players[1].hole, ['2c', '7d']);
  assert.equal(room.totalPot(), 30);

  // 公共状态：只向玩家本人暴露底牌
  const stA = room.getPublicState({ seatId: A.id });
  const stB = room.getPublicState({ seatId: B.id });
  const stSpec = room.getPublicState({});
  assert.deepEqual(stA.seats[0].hole, ['As', 'Ah']);
  assert.equal(stA.seats[1].hole, null);
  assert.deepEqual(stB.seats[1].hole, ['2c', '7d']);
  assert.equal(stB.seats[0].hole, null);
  assert.deepEqual(stSpec.seats[0].hole, ['As', 'Ah'], '观战者可以看到所有人的底牌');
  assert.deepEqual(stSpec.seats[1].hole, ['2c', '7d']);
  assert.equal(stSpec.spectating, true);
  assert.equal(stA.you.isTurn, true);
  assert.equal(stA.you.toCall, 10);
  assert.equal(stB.you.isTurn, false);

  room.act(0, 'call');
  assert.equal(A.chips, 980);
  assert.equal(hand.actorSeat, 1, '大盲还有说话权（option）');
  room.act(1, 'check');
  assert.equal(hand.stage, 'flop');
  assert.equal(hand.community.length, 3);
  assert.deepEqual(hand.community, ['3s', '4h', '9c']);
  assert.equal(hand.actorSeat, 1, '翻牌后由大盲先行动');
  assert.equal(room.totalPot(), 40);

  room.act(1, 'check');
  assert.equal(hand.actorSeat, 0);
  room.act(0, 'check');
  assert.equal(hand.stage, 'turn');
  assert.deepEqual(hand.community, ['3s', '4h', '9c', 'Ts']);
  assert.equal(hand.actorSeat, 1);
  room.act(1, 'check');
  room.act(0, 'check');
  assert.equal(hand.stage, 'river');
  assert.equal(hand.community.length, 5);
  room.act(1, 'check');
  room.act(0, 'check');

  assert.equal(hand.stage, 'showdown');
  assert.equal(room.phase, 'handover');
  assert.equal(room.handoverAt, clock.now() + HANDOVER_MS);
  assert.equal(hand.actorSeat, null);
  assert.deepEqual(hand.winners, [{ seat: 0, name: 'Alice', amount: 40 }]);
  assert.equal(A.chips, 1020);
  assert.equal(B.chips, 980);
  const res = Object.fromEntries(hand.results.map((r) => [r.seat, r]));
  assert.equal(res[0].label, '一对 A');
  assert.equal(res[0].won, 40);
  assert.equal(res[1].label, '高牌 J');
  assert.equal(res[1].won, 0);
  assert.deepEqual(hand.pots, [{ amount: 40, winners: [0] }]);

  // 摊牌后双方底牌公开
  const after = room.getPublicState({ seatId: A.id });
  assert.deepEqual(after.seats[1].hole, ['2c', '7d']);
  assert.equal(after.seats[0].exposed, true);
  assert.equal(after.seats[1].handLabel, '高牌 J');
  assert.equal(after.seats[0].won, 40);
});

test('弃牌结束、底池归属与下一手庄家轮转', () => {
  const { room, clock } = setup({ players: 2, draws: ['2c', 'As', '7d', 'Ah'] });
  const [A, B] = room.seats;
  room.start(A.id);
  room.act(0, 'fold');

  assert.equal(room.phase, 'handover');
  assert.equal(room.hand.stage, 'fold');
  assert.equal(A.chips, 990);
  assert.equal(B.chips, 1010);
  assert.deepEqual(room.hand.winners, [{ seat: 1, name: 'Bob', amount: 30 }]);
  // 结算后亮出所有参与玩家的底牌（包括弃牌者与获胜者）
  const st = room.getPublicState({ seatId: A.id });
  assert.deepEqual(st.seats[0].hole, ['As', 'Ah']);
  assert.deepEqual(st.seats[1].hole, ['2c', '7d']);
  assert.equal(st.seats[0].exposed, true);
  assert.equal(st.seats[1].exposed, true);
  assert.equal(st.seats[1].handLabel, null, '翻牌前结束无法计算牌型');

  // 展示时间还没到，不会自动开始下一手
  clock.advance(HANDOVER_MS - 1);
  assert.equal(room.tick(), false);
  assert.equal(room.phase, 'handover');

  // 到点自动开始下一手，庄家轮转到座位 1（单挑时庄家即小盲）
  clock.advance(1);
  assert.equal(room.tick(), true);
  assert.equal(room.phase, 'playing');
  assert.equal(room.handNumber, 2);
  assert.equal(room.hand.buttonSeat, 1);
  assert.equal(room.hand.sbSeat, 1);
  assert.equal(room.hand.bbSeat, 0);
  assert.equal(room.hand.actorSeat, 1);
  assert.equal(A.chips, 970, '座位 0 投入大盲 20');
  assert.equal(B.chips, 1000, '座位 1 投入小盲 10');
  assert.equal(room.hand.players[0].bet, 20);
  assert.equal(room.hand.players[1].bet, 10);
});

test('房主可以在展示期间提前开始下一手；非房主不可', () => {
  const { room } = setup({ players: 2, draws: ['2c', 'As', '7d', 'Ah'] });
  const [A, B] = room.seats;
  assert.throws(() => room.start(B.id), RuleError);
  assert.equal(room.phase, 'waiting');
  room.start(A.id);
  assert.equal(room.phase, 'playing');
  assert.throws(() => room.start(A.id), /进行中/);
  room.act(0, 'fold');
  assert.equal(room.phase, 'handover');
  assert.throws(() => room.start(B.id), RuleError);
  room.start(A.id);
  assert.equal(room.phase, 'playing');
  assert.equal(room.handNumber, 2);
  assert.equal(room.hand.buttonSeat, 1);
});

test('人数不足时无法开始游戏；等待状态下无法行动', () => {
  const { room } = setup({ players: 1 });
  const [A] = room.seats;
  assert.throws(() => room.start(A.id), /至少需要 2 名/);
  assert.equal(room.phase, 'waiting');
  assert.equal(room.hand, null);
  assert.throws(() => room.act(0, 'check'), /没有进行中的牌局/);
});

test('玩家加入、昵称清理、初始筹码与观战信息', () => {
  const { room } = setup({ players: 2 });
  const { seat, player } = room.addPlayer({ name: '  圣诞\n老人  ' });
  assert.equal(seat, 2);
  assert.equal(player.name, '圣诞老人');
  assert.equal(player.chips, 1000);
  assert.equal(room.hostId, 'p0');
  const st = room.getPublicState({});
  assert.equal(st.seats[2].name, '圣诞老人');
  assert.equal(st.seats.length, 6);
  assert.equal(st.spectating, true);
  assert.equal(st.you, null);
  assert.equal(st.freeSeats, 3);
  assert.equal(st.seats[2].isHost, false);
});

test('座位满后拒绝加入', () => {
  const { room } = setup({ players: 2, config: { maxPlayers: 2 } });
  assert.throws(() => room.addPlayer({ name: 'Cara' }), /房间已满/);
});

test('配置规范化：非法值被限制到合法区间', () => {
  const { room: r1 } = setup({ players: 2, config: { startingStack: 10, smallBlind: 0, bigBlind: -5, maxPlayers: 99, turnTime: 1 } });
  // startingStack 至少为 bigBlind*2；smallBlind 至少为 1；bigBlind 至少等于 smallBlind
  assert.equal(r1.config.smallBlind, 1);
  assert.ok(r1.config.bigBlind >= 1);
  assert.ok(r1.config.startingStack >= r1.config.bigBlind * 2);
  assert.equal(r1.config.maxPlayers, 9);
  assert.equal(r1.config.turnTime, 5);
});

test('三人桌行动顺序、最小加注与再加注规则', () => {
  const { room } = setup({
    players: 3,
    draws: ['2c', '3c', 'As', '7d', '8d', 'Kh', '3s', '4h', '9c', 'Ts', 'Jd'],
  });
  const [A, B, C] = room.seats;
  room.start(A.id);
  const hand = room.hand;

  assert.equal(hand.buttonSeat, 0);
  assert.equal(hand.sbSeat, 1);
  assert.equal(hand.bbSeat, 2);
  assert.equal(hand.actorSeat, 0, '枪口位先行动');
  assert.equal(A.chips, 1000);
  assert.equal(B.chips, 990);
  assert.equal(C.chips, 980);
  assert.deepEqual(hand.players[1].hole, ['2c', '7d']);
  assert.deepEqual(hand.players[2].hole, ['3c', '8d']);
  assert.deepEqual(hand.players[0].hole, ['As', 'Kh']);

  assert.throws(() => room.act(0, 'raise', 30), /最少要加注到 40/);
  assert.throws(() => room.act(0, 'check'), /需要跟注/);
  assert.throws(() => room.act(1, 'fold'), /还没轮到你/);

  room.act(0, 'raise', 60);
  assert.equal(hand.currentBet, 60);
  assert.equal(hand.minRaise, 40);
  assert.equal(A.chips, 940);
  assert.equal(hand.actorSeat, 1);

  room.act(1, 'call');
  assert.equal(B.chips, 940);
  assert.equal(hand.players[1].bet, 60);
  assert.equal(hand.actorSeat, 2);

  room.act(2, 'call');
  assert.equal(C.chips, 940);
  assert.equal(hand.stage, 'flop');
  assert.deepEqual(hand.community, ['3s', '4h', '9c']);
  assert.equal(hand.actorSeat, 1, '翻牌后从庄家左手边开始');
  assert.equal(room.totalPot(), 180);

  room.act(1, 'raise', 100); // 翻牌下注 100
  assert.equal(hand.currentBet, 100);
  assert.equal(hand.minRaise, 100);
  assert.equal(hand.actorSeat, 2);

  room.act(2, 'raise', 220); // 加注 120 >= 100 合法
  assert.equal(hand.currentBet, 220);
  assert.equal(hand.minRaise, 120);
  assert.equal(hand.actorSeat, 0);
  assert.throws(() => room.act(0, 'raise', 300), /最少要加注到 340/);

  room.act(0, 'raise', 400);
  assert.equal(hand.minRaise, 180);
  assert.equal(hand.actorSeat, 1);
  room.act(1, 'call'); // 已下注 100，再跟 300
  assert.equal(hand.players[1].bet, 400);
  assert.equal(hand.actorSeat, 2);
  assert.equal(B.chips, 540);

  room.act(2, 'fold');
  assert.equal(hand.stage, 'turn');
  assert.deepEqual(hand.community, ['3s', '4h', '9c', 'Ts']);
  assert.equal(hand.actorSeat, 1, '转牌后第一位可行动玩家');
  assert.equal(room.totalPot(), 1200);
  assert.equal(C.chips, 720);

  room.act(1, 'raise', 100);
  room.act(0, 'call');
  assert.equal(hand.stage, 'river');
  assert.equal(hand.actorSeat, 1);
  room.act(1, 'check');
  room.act(0, 'check');

  assert.equal(hand.stage, 'showdown');
  assert.equal(room.phase, 'handover');
  assert.deepEqual(hand.winners, [{ seat: 0, name: 'Alice', amount: 1400 }]);
  assert.equal(A.chips, 1840);
  assert.equal(B.chips, 440);
  assert.equal(C.chips, 720);
  assert.equal(A.chips + B.chips + C.chips, 3000);
  // 结算后亮出所有参与玩家的底牌（含翻牌圈弃牌的玩家）
  const st = room.getPublicState({ seatId: A.id });
  assert.deepEqual(st.seats[2].hole, ['3c', '8d']);
  assert.equal(st.seats[2].exposed, true);
  assert.equal(st.seats[2].handLabel, '一对 3');
  assert.equal(st.seats[1].exposed, true);
});

test('全下与边池：主池归最大牌，边池归次大牌', () => {
  const { room, clock } = setup({
    players: 3,
    stacks: [300, 1000, 1000],
    draws: ['Ks', 'Qs', '4c', 'Kd', 'Qd', '6c', '2s', '3d', '5c', '8h', 'Kh'],
  });
  const [A, B, C] = room.seats;
  room.start(A.id);
  const hand = room.hand;
  assert.equal(hand.actorSeat, 0);

  room.act(0, 'raise', 300); // A 全下
  assert.equal(A.chips, 0);
  assert.equal(hand.players[0].allIn, true);
  assert.equal(hand.actorSeat, 1);

  room.act(1, 'raise', 1000); // B 全下（已投小盲 10）
  assert.equal(B.chips, 0);
  assert.equal(hand.actorSeat, 2);

  room.act(2, 'call'); // C 全下跟注
  assert.equal(C.chips, 0);

  // 三家全下，自动发完公共牌并摊牌
  assert.equal(hand.stage, 'showdown');
  assert.equal(hand.community.length, 5);
  assert.equal(room.phase, 'handover');
  const res = Object.fromEntries(hand.results.map((r) => [r.seat, r]));
  assert.equal(res[0].label, '顺子（6 高）');
  assert.equal(res[1].label, '三条 K');
  assert.equal(res[2].label, '一对 Q');
  assert.deepEqual(hand.pots, [
    { amount: 900, winners: [0] },
    { amount: 1400, winners: [1] },
  ]);
  assert.equal(A.chips, 900);
  assert.equal(B.chips, 1400);
  assert.equal(C.chips, 0);
  assert.equal(A.chips + B.chips + C.chips, 2300);

  // C 输光 → 强制出局转为观战（结算展示期间保留临时座位）
  assert.equal(C.busted, true);
  assert.equal(room.phase, 'handover');
  assert.equal(room.bustedOutQueue.length, 1);
  assert.equal(room.bustedOutQueue[0].name, 'Cara');
  assert.equal(room.spectators.size, 1);
  assert.equal(room.isEliminated('client-p2'), true);
  assert.throws(() => room.addPlayer({ name: 'Cara 小号', clientId: 'client-p2' }), /已在本局出局/);
  const spId = room.bustedOutQueue[0].spectatorId;
  const spView = room.getPublicState({ spectatorId: spId });
  assert.equal(spView.spectating, true);
  assert.equal(spView.you, null);
  assert.equal(spView.bustedSpectator, true);
  assert.equal(spView.canSitDown, false);
  assert.equal(spView.seats[2].busted, true);
  assert.deepEqual(spView.seats[2].hole, ['Qs', 'Qd'], '出局玩家的底牌同样亮出');
  assert.equal(spView.seats[0].isHost, true);

  // 展示时间到后自动下一手：出局座位被清理，只剩 A / B 单挑
  clock.advance(HANDOVER_MS);
  assert.equal(room.tick(), true);
  const h2 = room.hand;
  assert.equal(h2.number, 2);
  assert.equal(room.seats[2], null, '出局玩家的临时座位已清理');
  assert.equal(h2.players[2], undefined);
  assert.equal(h2.buttonSeat, 1);
  assert.equal(h2.sbSeat, 1);
  assert.equal(h2.bbSeat, 0);
  assert.equal(h2.actorSeat, 1);
  assert.equal(h2.players[0].bet, 20);
  assert.equal(h2.players[1].bet, 10);
  assert.equal(A.chips, 880, 'A 投入大盲 20');
  assert.equal(B.chips, 1390, 'B 投入小盲 10');
});

test('筹码输光后自动出局转为观战，本局不再返回牌桌', () => {
  const { room, clock } = setup({
    players: 2,
    stacks: [100, 1000],
    draws: ['As', '2c', 'Ah', '7d', '3s', '4h', '9c', 'Ts', 'Jd'],
  });
  const [A, B] = room.seats;
  room.start(A.id);
  const hand = room.hand;
  assert.equal(hand.actorSeat, 0);
  room.act(0, 'raise', 100); // A 全下 100
  assert.equal(A.chips, 0);
  room.act(1, 'call'); // B 跟注 100（剩 900）→ 自动发完公共牌摊牌，B 以一对 A 获胜
  assert.equal(hand.stage, 'showdown');
  assert.equal(room.phase, 'handover');
  assert.equal(A.chips, 0);
  assert.equal(B.chips, 1100);
  assert.equal(A.busted, true);
  assert.equal(B.busted, false);
  assert.equal(room.hostId, B.id, '房主出局后自动转移给仍在座的 B');
  assert.equal(room.isEliminated('client-p0'), true);
  assert.equal(room.bustedOutQueue.length, 1);
  const { spectatorId } = room.bustedOutQueue[0];
  assert.equal(room.spectators.size, 1);

  // 结算展示：A 的临时座位还在（标记已出局）且底牌公开
  const seatView = room.getPublicState({ seatId: B.id });
  assert.equal(seatView.seats[0].name, 'Alice');
  assert.equal(seatView.seats[0].busted, true);
  assert.deepEqual(seatView.seats[0].hole, ['2c', '7d']);
  assert.equal(seatView.seats[0].exposed, true);
  assert.equal(seatView.seats[0].handLabel, '高牌 J');
  assert.equal(seatView.you.isHost, true);
  assert.equal(seatView.you.canStart, false, '只剩 1 名有筹码玩家，暂时不能开始下一手');

  // A 的观战视角
  const spView = room.getPublicState({ spectatorId });
  assert.equal(spView.spectating, true);
  assert.equal(spView.bustedSpectator, true);
  assert.equal(spView.canSitDown, false);
  assert.equal(spView.you, null);

  // 同一浏览器标识本局不能重新入座
  assert.throws(() => room.addPlayer({ name: 'Alice', clientId: 'client-p0' }), /已在本局出局/);

  // 展示时间到：不足 2 名有筹码玩家 → 回到等待状态并清理出局临时座位
  clock.advance(HANDOVER_MS);
  assert.equal(room.tick(), true);
  assert.equal(room.phase, 'waiting');
  assert.equal(room.hand, null);
  assert.equal(room.seats[0], null);
  assert.equal(room.occupiedSeatIndexes().join(','), '1');
  assert.equal(room.hostId, B.id);

  // 新玩家（新浏览器标识）可以入座，房主开始新一手；出局者仍只是观战
  const { seat } = room.addPlayer({ name: 'Cara', clientId: 'client-p3' });
  assert.equal(seat, 0);
  assert.equal(room.hostId, B.id);
  room.start(B.id);
  assert.equal(room.phase, 'playing');
  assert.deepEqual(Object.keys(room.hand.players).map(Number).sort(), [0, 1]);
  const spView2 = room.getPublicState({ spectatorId });
  assert.equal(spView2.spectating, true);
  assert.equal(spView2.bustedSpectator, true);
  assert.equal(spView2.seats[0].name, 'Cara');
});

test('平分底池与奇数筹码分配（庄家左手边优先）', () => {
  const { room } = setup({
    players: 3,
    config: { smallBlind: 5, bigBlind: 10 },
    draws: ['6h', '3c', '2c', '7h', '5d', '4d', 'As', 'Ks', 'Qs', 'Js', 'Ts'],
  });
  const [A, B, C] = room.seats;
  room.start(A.id);
  const hand = room.hand;
  assert.equal(hand.actorSeat, 0);
  room.act(0, 'call');
  assert.equal(hand.actorSeat, 1);
  room.act(1, 'fold'); // 小盲弃牌，留下 5 死钱
  assert.equal(hand.actorSeat, 2);
  room.act(2, 'check');
  assert.equal(hand.stage, 'flop');
  assert.equal(room.totalPot(), 25);

  // 公共牌为皇家同花顺，A 与 C 平分底池 25 → 奇数筹码给庄家左手边最近的 C
  while (room.phase === 'playing') {
    room.act(room.hand.actorSeat, 'check');
  }
  assert.equal(hand.stage, 'showdown');
  const res = Object.fromEntries(hand.results.map((r) => [r.seat, r]));
  assert.equal(res[0].label, '皇家同花顺');
  assert.equal(res[2].label, '皇家同花顺');
  assert.equal(res[0].won, 12);
  assert.equal(res[2].won, 13);
  assert.equal(A.chips, 1002);
  assert.equal(B.chips, 995);
  assert.equal(C.chips, 1003);
  assert.equal(A.chips + B.chips + C.chips, 3000);
});

test('玩家中途离开：自动弃牌、座位在本手结束后移除', () => {
  const { room } = setup({ players: 3 });
  const [A, B, C] = room.seats;
  room.start(A.id);
  room.act(0, 'fold');
  room.act(1, 'call');
  room.act(2, 'check');
  assert.equal(room.hand.stage, 'flop');
  assert.equal(room.hand.actorSeat, 1);

  room.removePlayer(B.id);
  assert.equal(room.hand.stage, 'fold');
  assert.equal(room.phase, 'handover');
  assert.equal(room.hand.winners[0].seat, 2);
  assert.equal(room.hand.winners[0].amount, 40);
  assert.equal(C.chips, 1020);
  assert.equal(B.chips, 980, '离开时带走剩余筹码（不再留在牌桌）');
  assert.equal(room.seats[1], null, '离开的座位在本手结束后被移除');
  assert.equal(room.hand.players[1], undefined);
  assert.deepEqual(room.occupiedSeatIndexes(), [0, 2]);
  assert.equal(room.hostId, A.id);
});

test('庄家位玩家离开时房主转移；等待阶段离开立即释放座位', () => {
  const { room } = setup({ players: 3 });
  const [A, B, C] = room.seats;
  room.removePlayer(A.id);
  assert.equal(room.hostId, B.id);
  assert.deepEqual(room.occupiedSeatIndexes(), [1, 2]);
  room.removePlayer(B.id);
  assert.equal(room.hostId, C.id);
  room.removePlayer(C.id);
  assert.equal(room.hostId, null);
  assert.equal(room.isEmpty(), true);
  assert.equal(room.occupiedSeatIndexes().length, 0);
});

test('行动超时自动过牌或弃牌；掉线玩家缩短等待', () => {
  const { room, clock } = setup({ players: 2, draws: ['2c', 'As', '7d', 'Ah'] });
  const [A, B] = room.seats;
  room.start(A.id);
  const hand = room.hand;
  assert.equal(hand.turnDeadline, clock.now() + 30_000);
  clock.advance(29_999);
  assert.equal(room.tick(), false);
  clock.advance(1);
  assert.equal(room.tick(), true);
  assert.equal(room.phase, 'handover');
  assert.equal(room.hand.stage, 'fold');
  assert.equal(B.chips, 1010);
  assert.ok(room.log.some((l) => l.text.includes('超时') && l.text.includes('弃牌')));

  // 下一手自动开始：庄家轮转到座位 1
  clock.advance(HANDOVER_MS);
  assert.equal(room.tick(), true);
  const h2 = room.hand;
  assert.equal(h2.number, 2);
  assert.equal(h2.actorSeat, 1);
  const before = h2.turnDeadline;
  room.setConnected(B.id, false);
  assert.equal(h2.turnDeadline, Math.min(before, clock.now() + DISCONNECTED_GRACE_MS));
  clock.advance(DISCONNECTED_GRACE_MS);
  assert.equal(room.tick(), true);
  assert.equal(h2.players[1].folded, true);
  assert.equal(room.phase, 'handover');
  room.setConnected(B.id, true);
  assert.equal(room.seats[1].connected, true);

  // 无需跟注时，超时自动过牌
  const { room: r2, clock: c2 } = setup({ players: 2, draws: ['2c', 'As', '7d', 'Ah'] });
  const [A2, B2] = r2.seats;
  r2.start(A2.id);
  r2.act(0, 'call');
  r2.act(1, 'check');
  assert.equal(r2.hand.stage, 'flop');
  assert.equal(r2.hand.actorSeat, 1);
  c2.advance(30_000);
  assert.equal(r2.tick(), true);
  assert.equal(r2.hand.players[1].hasActed, true);
  assert.ok(r2.log.some((l) => l.text.includes('超时') && l.text.includes('过牌')));
});

test('只剩一名可行动玩家且不欠筹码时自动发完公共牌', () => {
  // 单挑：A 全下 300，B 只剩 100 并跟注全下 → 自动跑到摊牌
  const { room } = setup({
    players: 2,
    stacks: [300, 100],
    draws: ['2c', 'As', '7d', 'Ah', '3s', '4h', '9c', 'Ts', 'Jd'],
  });
  const [A, B] = room.seats;
  room.start(A.id);
  const hand = room.hand;
  assert.equal(hand.actorSeat, 0);
  room.act(0, 'raise', 300); // A 全下
  assert.equal(A.chips, 0);
  assert.equal(hand.actorSeat, 1);
  assert.equal(B.chips, 80, 'B 已投大盲 20，剩余 80');
  room.act(1, 'call'); // B 全下跟注
  assert.equal(B.chips, 0);
  assert.equal(hand.stage, 'showdown');
  assert.equal(hand.community.length, 5);
  assert.equal(room.phase, 'handover');
  // A 投入 300，B 投入 100：主池 200，边池（未被跟注的 200）退回给 A
  assert.equal(A.chips, 400, 'A 赢下 200 主池并收回 200 未跟注筹码');
  assert.equal(B.chips, 0);
  assert.deepEqual(hand.pots, [
    { amount: 200, winners: [0] },
    { amount: 200, winners: [0] },
  ]);
  // B 输光 → 强制出局转为观战（不能再入座 / 重新买入）
  assert.equal(B.busted, true);
  assert.equal(room.bustedOutQueue.length, 1);
  const spView = room.getPublicState({ spectatorId: room.bustedOutQueue[0].spectatorId });
  assert.equal(spView.spectating, true);
  assert.equal(spView.bustedSpectator, true);
  assert.equal(spView.canSitDown, false);
  assert.equal(spView.seats[1].busted, true);
  assert.deepEqual(spView.seats[1].hole, ['2c', '7d'], '出局玩家的底牌也公开');
});

test('随机模拟：多手牌后筹码守恒且状态机不死锁', () => {
  const { room, clock } = setup({
    players: 4,
    config: { startingStack: 300, smallBlind: 5, bigBlind: 10, maxPlayers: 4, turnTime: 20 },
    rng: mulberry32(20241225),
  });
  const rng = mulberry32(777);
  let expectedTotal = room.seats.reduce((sum, s) => sum + s.chips, 0);
  room.start(room.hostId);

  let guard = 0;
  let handsPlayed = 0;
  const targetHands = 80;
  let nextPlayerNo = 0;

  while (handsPlayed < targetHands && guard++ < 30000) {
    if (room.phase === 'playing') {
      const actor = room.hand.actorSeat;
      assert.ok(actor != null, '进行中的牌局必须有行动者');
      const actorSeat = room.seats[actor];
      assert.ok(actorSeat, '行动者座位必须存在');
      const view = room.getPublicState({ seatId: actorSeat.id }).you;
      assert.equal(view.isTurn, true);
      assert.ok(room.totalPot() > 0);
      const r = rng();
      if (r < 0.18) {
        room.act(actor, 'fold');
      } else if (r < 0.72 || !view.canRaise || view.maxRaiseTo <= view.minRaiseTo) {
        room.act(actor, view.toCall === 0 ? 'check' : 'call');
      } else {
        const min = view.minRaiseTo;
        const max = view.maxRaiseTo;
        let target;
        if (rng() < 0.25) target = max;
        else target = min + Math.floor(rng() * (max - min + 1));
        room.act(actor, 'raise', target);
      }
    } else if (room.phase === 'handover') {
      const total = room.seats.reduce((sum, s) => sum + (s ? s.chips : 0), 0);
      assert.equal(total, expectedTotal, `第 ${room.handNumber} 手结束后筹码守恒`);
      const potSum = room.hand.pots.reduce((sum, p) => sum + p.amount, 0);
      const winSum = room.hand.winners.reduce((sum, w) => sum + w.amount, 0);
      assert.equal(potSum, winSum, '底池总额与派彩总额一致');
      assert.ok(room.hand.community.length >= 0 && room.hand.community.length <= 5);
      // 结算后所有参与玩家的底牌都应公开（含已弃牌者）
      for (const s of Object.keys(room.hand.players).map(Number)) {
        const seat = room.seats[s];
        if (seat && !seat.busted) {
          const st = room.getPublicState({ seatId: seat.id });
          assert.ok(st.seats[s].hole && st.seats[s].hole.length === 2, '结算后底牌应公开');
          assert.equal(st.seats[s].exposed, true);
        }
      }
      handsPlayed += 1;
      if (handsPlayed >= targetHands) break;
      // 输光者不再返回，由新玩家（新 clientId）补位，保证牌局可以继续
      const activeCount = () => room.occupiedSeatIndexes().filter((i) => !room.seats[i].busted).length;
      while (activeCount() < 4) {
        nextPlayerNo += 1;
        room.addPlayer({ name: `新${nextPlayerNo}`, clientId: `fuzz-client-${nextPlayerNo}` });
        expectedTotal += room.config.startingStack;
      }
      clock.advance(HANDOVER_MS);
      room.tick();
      assert.equal(room.phase, 'playing', '下一手应自动开始');
    } else {
      break;
    }
  }

  assert.ok(handsPlayed >= targetHands, `应完成至少 ${targetHands} 手牌，实际 ${handsPlayed}`);
  assert.equal(room.handNumber, handsPlayed);
  const finalTotal = room.seats.reduce((sum, s) => sum + (s ? s.chips : 0), 0);
  assert.equal(finalTotal, expectedTotal, '最终筹码守恒');
  assert.ok(room.handNumber > 0);
});
