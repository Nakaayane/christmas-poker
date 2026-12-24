import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { WebSocket } from 'ws';
import { createPokerServer, getLanUrls } from '../src/server.js';

function connect(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const messages = [];
  const waiters = [];
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (w.predicate(msg)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  });
  ws.on('error', () => {});
  const client = {
    ws,
    messages,
    open() {
      return new Promise((resolve, reject) => {
        if (ws.readyState === 1) { resolve(); return; }
        ws.once('open', resolve);
        ws.once('error', reject);
      });
    },
    send(obj) { ws.send(JSON.stringify(obj)); },
    sendRaw(text) { ws.send(text); },
    /** 等待 fromIndex 之后第一条满足 predicate 的消息 */
    waitFor(predicate, fromIndex = 0, timeout = 4000) {
      for (let i = fromIndex; i < messages.length; i++) {
        if (predicate(messages[i])) return Promise.resolve(messages[i]);
      }
      return new Promise((resolve, reject) => {
        const w = { predicate, resolve, timer: null };
        w.timer = setTimeout(() => {
          const idx = waiters.indexOf(w);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`waitFor 超时，已收到消息类型: ${messages.map((m) => m.type).join(',')}`));
        }, timeout);
        waiters.push(w);
      });
    },
    /** 发送消息并等待发送之后到达的消息 */
    async request(obj, predicate, timeout = 4000) {
      const from = messages.length;
      ws.send(JSON.stringify(obj));
      return client.waitFor(predicate, from, timeout);
    },
    close() {
      return new Promise((resolve) => {
        if (ws.readyState === 3) { resolve(); return; }
        ws.once('close', resolve);
        ws.close();
      });
    },
  };
  return client;
}

function waitState(client, predicate, fromIndex = 0, timeout = 4000) {
  return client
    .waitFor((m) => m.type === 'state' && (!predicate || predicate(m.state)), fromIndex, timeout)
    .then((m) => m.state);
}

test('HTTP：静态资源、房间接口与路径安全', async () => {
  const server = createPokerServer({ port: 0, host: '127.0.0.1' });
  const { port } = await server.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const rooms = await fetch(`${base}/api/rooms`);
    assert.equal(rooms.status, 200);
    assert.deepEqual((await rooms.json()).rooms, []);

    const info = await fetch(`${base}/api/info`);
    assert.equal(info.status, 200);
    const infoJson = await info.json();
    assert.equal(infoJson.port, port);
    assert.ok(Array.isArray(infoJson.lanUrls));

    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type'), /text\/html/);
    const indexHtml = await index.text();
    assert.ok(indexHtml.includes('圣诞德州扑克'));
    assert.ok(indexHtml.includes('app.js'));

    const css = await fetch(`${base}/style.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);
    assert.ok((await css.text()).includes('--gold'));

    const appJs = await fetch(`${base}/app.js`);
    assert.equal(appJs.status, 200);
    assert.match(appJs.headers.get('content-type'), /javascript/);
    assert.ok((await appJs.text()).includes("from '/shared/cards.js'"));

    const sharedCards = await fetch(`${base}/shared/cards.js`);
    assert.equal(sharedCards.status, 200);
    assert.ok((await sharedCards.text()).includes('export function createDeck'));

    const sharedEval = await fetch(`${base}/shared/evaluator.js`);
    assert.equal(sharedEval.status, 200);
    assert.ok((await sharedEval.text()).includes('export function evaluateHand'));

    const missing = await fetch(`${base}/nope.png`);
    assert.equal(missing.status, 404);

    // 目录穿越防护
    const traversal = await fetch(`${base}/..%2fpackage.json`);
    assert.ok(traversal.status === 403 || traversal.status === 404);
    assert.ok(!(await traversal.text()).includes('"dependencies"'));

    const post = await fetch(`${base}/api/rooms`, { method: 'POST' });
    assert.equal(post.status, 405);
  } finally {
    await server.close();
  }
});

test('WebSocket：创建房间 → 加入 → 开始 → 完整打完一手 → 下一手', async () => {
  const server = createPokerServer({ port: 0, host: '127.0.0.1' });
  const { port } = await server.start();
  const a = connect(port);
  const b = connect(port);
  try {
    await Promise.all([a.open(), b.open()]);

    // A 创建房间
    let from = a.messages.length;
    a.send({
      type: 'createRoom',
      name: 'Alice',
      roomName: '圣诞夜',
      config: { startingStack: 1000, smallBlind: 10, bigBlind: 20, maxPlayers: 4, turnTime: 30 },
    });
    const joinedA = await a.waitFor((m) => m.type === 'joined', from);
    assert.equal(joinedA.spectate, false);
    assert.equal(joinedA.name, 'Alice');
    assert.ok(joinedA.token);
    const roomId = joinedA.roomId;
    const stA1 = await waitState(a, (s) => s.room.id === roomId, from);
    assert.equal(stA1.room.phase, 'waiting');
    assert.equal(stA1.seats[0].name, 'Alice');
    assert.equal(stA1.seats[0].isHost, true);
    assert.equal(stA1.you.isHost, true);
    assert.equal(stA1.you.canStart, false);
    assert.equal(stA1.freeSeats, 3);

    // B 通过房间码加入
    from = b.messages.length;
    b.send({ type: 'joinRoom', roomId, name: 'Bob', spectate: false });
    const joinedB = await b.waitFor((m) => m.type === 'joined', from);
    assert.equal(joinedB.roomId, roomId);
    const stB1 = await waitState(b, (s) => s.seats[1] && s.seats[1].name === 'Bob', from);
    assert.equal(stB1.you.isHost, false);
    assert.equal(stB1.you.seat, 1);
    await waitState(a, (s) => s.seats[1] && s.seats[1].name === 'Bob', from);

    // 大厅列表出现该房间
    const list = await (await fetch(`http://127.0.0.1:${port}/api/rooms`)).json();
    assert.equal(list.rooms.length, 1);
    assert.equal(list.rooms[0].id, roomId);
    assert.equal(list.rooms[0].players, 2);
    assert.equal(list.rooms[0].phase, 'waiting');
    assert.equal(list.rooms[0].smallBlind, 10);
    assert.equal(list.rooms[0].bigBlind, 20);

    // 非房主不能开始
    const errB = await b.request({ type: 'start' }, (m) => m.type === 'error');
    assert.match(errB.message, /只有房主/);

    // 房主开始游戏
    from = a.messages.length;
    a.send({ type: 'start' });
    const stA2 = await waitState(a, (s) => s.room.phase === 'playing' && s.hand, from);
    const stB2 = await waitState(b, (s) => s.room.phase === 'playing' && s.hand, from);
    assert.equal(stA2.hand.number, 1);
    assert.equal(stA2.hand.buttonSeat, 0);
    assert.equal(stA2.hand.sbSeat, 0);
    assert.equal(stA2.hand.bbSeat, 1);
    assert.equal(stA2.hand.actorSeat, 0, '单挑时庄家/小盲先行动');
    assert.equal(stA2.seats[0].hole.length, 2, '自己能看到自己的底牌');
    assert.equal(stA2.seats[1].hole, null, '看不到对手底牌');
    assert.equal(stB2.seats[1].hole.length, 2);
    assert.equal(stB2.seats[0].hole, null);
    assert.equal(stA2.you.isTurn, true);
    assert.equal(stA2.you.toCall, 10);
    assert.equal(stA2.you.canRaise, true);
    assert.equal(stA2.you.minRaiseTo, 40);
    assert.equal(stA2.you.maxRaiseTo, 1000);

    // 行动校验
    const errCheck = await a.request({ type: 'action', action: 'check' }, (m) => m.type === 'error');
    assert.match(errCheck.message, /需要跟注/);
    const errB2 = await b.request({ type: 'action', action: 'fold' }, (m) => m.type === 'error');
    assert.match(errB2.message, /还没轮到你/);

    // A 跟注 → 轮到 B（大盲 option）
    from = a.messages.length;
    a.send({ type: 'action', action: 'call' });
    const stCall = await waitState(a, (s) => s.hand && s.hand.actorSeat === 1 && s.seats[0].chips === 980, from);
    assert.equal(stCall.seats[1].bet, 20);
    assert.equal(stCall.you.isTurn, false);

    // B 过牌 → 翻牌
    from = a.messages.length;
    b.send({ type: 'action', action: 'check' });
    const stFlop = await waitState(a, (s) => s.hand && s.hand.stage === 'flop', from);
    assert.equal(stFlop.hand.community.length, 3);
    assert.equal(stFlop.hand.actorSeat, 1, '翻牌后大盲先行动');

    // 翻牌圈双方过牌 → 转牌
    from = a.messages.length;
    b.send({ type: 'action', action: 'check' });
    const afterB = await waitState(a, (s) => s.hand && s.hand.actorSeat === 0 && s.hand.stage === 'flop', from);
    assert.equal(afterB.hand.pot, 40);
    from = a.messages.length;
    a.send({ type: 'action', action: 'check' });
    const stTurn = await waitState(a, (s) => s.hand && s.hand.stage === 'turn', from);
    assert.equal(stTurn.hand.community.length, 4);
    assert.equal(stTurn.hand.actorSeat, 1);

    // 转牌圈：B 下注 50，A 加注到 150
    from = a.messages.length;
    b.send({ type: 'action', action: 'raise', raiseTo: 50 });
    const stBet = await waitState(a, (s) => s.hand && s.hand.actorSeat === 0 && s.hand.currentBet === 50, from);
    assert.equal(stBet.you.toCall, 50);
    assert.equal(stBet.you.minRaiseTo, 100);
    from = a.messages.length;
    a.send({ type: 'action', action: 'raise', raiseTo: 150 });
    const stRaise = await waitState(b, (s) => s.hand && s.hand.actorSeat === 1 && s.hand.currentBet === 150, from);
    assert.equal(stRaise.hand.pot, 240);
    assert.equal(stRaise.seats[1].bet, 50);
    assert.equal(stRaise.you.toCall, 100);

    // B 跟注 → 河牌
    from = a.messages.length;
    b.send({ type: 'action', action: 'call' });
    const stRiver = await waitState(a, (s) => s.hand && s.hand.stage === 'river', from);
    assert.equal(stRiver.hand.community.length, 5);
    assert.equal(stRiver.hand.pot, 340);
    assert.equal(stRiver.seats[0].bet, 0);
    assert.equal(stRiver.seats[0].chips + stRiver.seats[1].chips + stRiver.hand.pot, 2000);

    // 河牌圈双方过牌 → 摊牌
    from = a.messages.length;
    b.send({ type: 'action', action: 'check' });
    await waitState(a, (s) => s.hand && s.hand.actorSeat === 0 && s.hand.stage === 'river', from);
    from = a.messages.length;
    a.send({ type: 'action', action: 'check' });
    const stOverA = await waitState(a, (s) => s.room.phase === 'handover', from);
    const stOverB = await waitState(b, (s) => s.room.phase === 'handover', from);
    assert.equal(stOverA.hand.stage, 'showdown');
    assert.equal(stOverA.hand.community.length, 5);
    assert.ok(stOverA.hand.winners.length >= 1);
    const winSum = stOverA.hand.winners.reduce((sum, w) => sum + w.amount, 0);
    assert.equal(winSum, 340);
    assert.equal(stOverA.seats[0].chips + stOverA.seats[1].chips, 2000);
    assert.equal(stOverA.seats[0].hole.length, 2, '摊牌时双方底牌公开');
    assert.equal(stOverB.seats[0].hole.length, 2);
    assert.ok(stOverA.you.canStart, '房主可以在展示期间立即开始下一手');
    assert.ok(stOverA.room.handoverAt > 0);

    // 房主立即开始下一手：庄家轮转
    from = a.messages.length;
    a.send({ type: 'start' });
    const stNext = await waitState(a, (s) => s.room.phase === 'playing' && s.hand && s.hand.number === 2, from);
    assert.equal(stNext.hand.buttonSeat, 1);
    assert.equal(stNext.hand.sbSeat, 1);
    assert.equal(stNext.hand.bbSeat, 0);
    assert.equal(stNext.hand.actorSeat, 1);
  } finally {
    await a.close();
    await b.close();
    await server.close();
  }
});

test('断线重连、重复登录替换、观战入座、离开与房主转移', async () => {
  const server = createPokerServer({ port: 0, host: '127.0.0.1' });
  const { port } = await server.start();
  const a = connect(port);
  const b = connect(port);
  let b2 = null;
  let c = null;
  let d = null;
  try {
    await Promise.all([a.open(), b.open()]);
    let from = a.messages.length;
    a.send({
      type: 'createRoom', name: 'Alice',
      config: { startingStack: 1000, smallBlind: 10, bigBlind: 20, maxPlayers: 4, turnTime: 30 },
    });
    const joinedA = await a.waitFor((m) => m.type === 'joined', from);
    const roomId = joinedA.roomId;
    await waitState(a, (s) => s.seats[0], from);

    from = b.messages.length;
    b.send({ type: 'joinRoom', roomId, name: 'Bob', spectate: false });
    const joinedB = await b.waitFor((m) => m.type === 'joined', from);
    const bob = { seatId: joinedB.seatId, token: joinedB.token };
    await waitState(a, (s) => s.seats[1] && s.seats[1].connected, from);

    // B 断线：座位保留，标记为离线
    from = a.messages.length;
    await b.close();
    const off = await waitState(a, (s) => s.seats[1] && s.seats[1].connected === false, from);
    assert.equal(off.seats[1].name, 'Bob');
    const listOff = await (await fetch(`http://127.0.0.1:${port}/api/rooms`)).json();
    assert.equal(listOff.rooms[0].players, 2);
    assert.equal(listOff.rooms[0].connected, 1);

    // B 重新连接并恢复座位
    b2 = connect(port);
    await b2.open();
    from = b2.messages.length;
    let fromA = a.messages.length;
    b2.send({ type: 'resume', roomId, seatId: bob.seatId, token: bob.token });
    const rejoined = await b2.waitFor((m) => m.type === 'joined', from);
    assert.equal(rejoined.seatId, bob.seatId);
    assert.equal(rejoined.name, 'Bob');
    const stA = await waitState(a, (s) => s.seats[1] && s.seats[1].connected === true, fromA);
    assert.equal(stA.seats[1].name, 'Bob');

    // 另一个页面用同样的 token 恢复同一个座位 → 旧连接收到 replaced 并被关闭
    c = connect(port);
    await c.open();
    from = c.messages.length;
    fromA = a.messages.length;
    c.send({ type: 'resume', roomId, seatId: bob.seatId, token: bob.token });
    await c.waitFor((m) => m.type === 'joined' && m.seatId === bob.seatId, from);
    const replaced = await b2.waitFor((m) => m.type === 'replaced');
    assert.match(replaced.message, /其他页面/);
    await new Promise((resolve) => {
      if (b2.ws.readyState === 3) resolve();
      else b2.ws.once('close', resolve);
    });
    await waitState(a, (s) => s.seats[1] && s.seats[1].connected === true, fromA);

    // 无效 resume → resumeFailed
    d = connect(port);
    await d.open();
    const failed = await d.request(
      { type: 'resume', roomId, seatId: 'nope', token: 'bad' },
      (m) => m.type === 'resumeFailed',
    );
    assert.match(failed.message, /座位已失效|房间不存在/);
    await d.close();
    d = connect(port);
    await d.open();

    // 观战
    from = d.messages.length;
    fromA = a.messages.length;
    d.send({ type: 'joinRoom', roomId, name: 'Carol', spectate: true });
    const joinedSp = await d.waitFor((m) => m.type === 'joined', from);
    assert.equal(joinedSp.spectate, true);
    const spState = await waitState(d, (s) => s.spectating === true, from);
    assert.equal(spState.you, null);
    assert.equal(spState.seats[0].hole, null);
    assert.equal(spState.seats[1].hole, null);
    assert.ok(spState.spectators.includes('Carol'));
    await waitState(a, (s) => s.spectators.includes('Carol'), fromA);

    // 观战者入座
    from = d.messages.length;
    d.send({ type: 'sitDown', name: 'Carol' });
    const sat = await d.waitFor((m) => m.type === 'joined' && !m.spectate, from);
    assert.equal(sat.name, 'Carol');
    const satState = await waitState(d, (s) => s.you && s.you.seat === 2, from);
    assert.equal(satState.seats[2].name, 'Carol');
    assert.equal(satState.you.isHost, false);
    assert.ok(!satState.spectators.includes('Carol'));

    // 玩家离开
    from = d.messages.length;
    fromA = a.messages.length;
    d.send({ type: 'leave' });
    await d.waitFor((m) => m.type === 'left', from);
    const afterLeave = await waitState(a, (s) => s.seats[2] === null, fromA);
    assert.equal(afterLeave.seats.filter(Boolean).length, 2);

    // 房主离开 → 房主转移到下一位在座玩家（Bob）
    let fromC = c.messages.length;
    from = a.messages.length;
    a.send({ type: 'leave' });
    await a.waitFor((m) => m.type === 'left', from);
    const transferred = await waitState(c, (s) => s.seats[1] && s.seats[1].isHost === true, fromC);
    assert.equal(transferred.you.isHost, true);
    assert.equal(transferred.seats[0], null);
  } finally {
    for (const cl of [a, b2, c, d]) {
      try { if (cl) await cl.close(); } catch { /* ignore */ }
    }
    await server.close();
  }
});

test('聊天、错误处理与非法参数校验', async () => {
  const server = createPokerServer({ port: 0, host: '127.0.0.1' });
  const { port } = await server.start();
  const c = connect(port);
  const d = connect(port);
  try {
    await Promise.all([c.open(), d.open()]);

    // 非法创建参数
    const badCfg = await c.request(
      {
        type: 'createRoom', name: 'X',
        config: { maxPlayers: 99, smallBlind: 10, bigBlind: 20, startingStack: 1000, turnTime: 45 },
      },
      (m) => m.type === 'error',
    );
    assert.match(badCfg.message, /人数上限/);

    const noName = await c.request({ type: 'createRoom', name: '   ', config: {} }, (m) => m.type === 'error');
    assert.match(noName.message, /昵称/);

    // 非法 JSON 与未知类型
    c.sendRaw('not-json');
    const errJson = await c.waitFor((m) => m.type === 'error' && /格式错误/.test(m.message));
    assert.ok(errJson);
    const errUnknown = await c.request({ type: 'hack' }, (m) => m.type === 'error');
    assert.match(errUnknown.message, /未知的请求类型/);

    // 进入不存在的房间
    const errJoin = await c.request(
      { type: 'joinRoom', roomId: 'ZZZZ', name: '测试', spectate: false },
      (m) => m.type === 'error',
    );
    assert.match(errJoin.message, /房间不存在/);

    // 创建房间 + 昵称清洗
    let from = c.messages.length;
    c.send({
      type: 'createRoom', name: '  圣诞老人  ', roomName: '<b>平安夜</b>',
      config: { startingStack: 1000, smallBlind: 5, bigBlind: 10, maxPlayers: 3, turnTime: 20 },
    });
    const joined = await c.waitFor((m) => m.type === 'joined', from);
    assert.equal(joined.name, '圣诞老人');
    const roomId = joined.roomId;
    const st = await waitState(c, (s) => s.room.id === roomId, from);
    assert.equal(st.room.name, '<b>平安夜</b>'); // 文本按原样保存，客户端渲染时转义
    assert.equal(st.room.config.bigBlind, 10);

    // 等待阶段行动报错；没加入房间的连接无法行动
    const errWait = await c.request({ type: 'action', action: 'fold' }, (m) => m.type === 'error');
    assert.match(errWait.message, /没有进行中的牌局/);
    const errNoRoom = await d.request({ type: 'action', action: 'fold' }, (m) => m.type === 'error');
    assert.match(errNoRoom.message, /还没有加入房间/);

    // 聊天：首尾空白被裁剪，包含 HTML 的文本按纯文本保存
    from = c.messages.length;
    c.send({ type: 'chat', text: '  你好 <script>alert(1)</script>  ' });
    const stChat = await waitState(c, (s) => s.chat && s.chat.length === 1, from);
    assert.equal(stChat.chat[0].name, '圣诞老人');
    assert.equal(stChat.chat[0].text, '你好 <script>alert(1)</script>');
    assert.ok(stChat.chat[0].ts > 0);

    // 第二个客户端加入后能看到聊天历史
    from = d.messages.length;
    d.send({ type: 'joinRoom', roomId, name: '朋友', spectate: false });
    const stD = await waitState(d, (s) => s.room.id === roomId && s.you, from);
    assert.equal(stD.chat.length, 1);
    assert.equal(stD.seats.length, 3);
    assert.equal(stD.you.isHost, false);

    // 房主开始（当前 2 人，按单挑规则：庄家即小盲）
    from = d.messages.length;
    c.send({ type: 'start' });
    const stPlay = await waitState(d, (s) => s.room.phase === 'playing', from);
    assert.equal(stPlay.hand.number, 1);
    assert.equal(stPlay.hand.buttonSeat, 0);
    assert.equal(stPlay.hand.sbSeat, 0);
    assert.equal(stPlay.hand.bbSeat, 1);
    assert.equal(stPlay.hand.actorSeat, 0);

    // 牌局进行中聊天同样可用
    from = c.messages.length;
    d.send({ type: 'chat', text: '加油！' });
    const stChat2 = await waitState(c, (s) => s.chat.length === 2, from);
    assert.equal(stChat2.chat[1].name, '朋友');
    assert.equal(stChat2.chat[1].text, '加油！');

    // 同一连接重复加入同一房间应报错
    const errDup = await c.request(
      { type: 'joinRoom', roomId, name: '又来了', spectate: false },
      (m) => m.type === 'error',
    );
    assert.match(errDup.message, /已经在这个房间/);
  } finally {
    await c.close();
    await d.close();
    await server.close();
  }
});

test('getLanUrls：过滤虚拟网卡并把常见局域网地址排在前面', () => {
  const ifaces = {
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    eth0: [{ family: 'IPv4', internal: false, address: '198.18.0.1' }], // 代理 TUN（Mihomo / Clash 等）
    eth1: [{ family: 'IPv4', internal: false, address: '169.254.10.2' }],
    eth2: [{ family: 'IPv6', internal: false, address: 'fe80::1' }],
    eth3: [{ family: 'IPv4', internal: false, address: '172.17.238.36' }],
    wlan: [{ family: 'IPv4', internal: false, address: '192.168.90.38' }],
    lan2: [{ family: 'IPv4', internal: false, address: '10.0.0.8' }],
  };
  assert.deepEqual(getLanUrls(3000, ifaces), [
    'http://192.168.90.38:3000',
    'http://10.0.0.8:3000',
    'http://172.17.238.36:3000',
  ]);
  // 全部是虚拟网卡时返回空数组
  assert.deepEqual(
    getLanUrls(3000, { eth0: [{ family: 'IPv4', internal: false, address: '198.18.0.1' }] }),
    [],
  );
});

test('端口被占用时自动顺延到下一个可用端口（不会崩溃）', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;
  const server = createPokerServer({ port: busyPort, host: '127.0.0.1' });
  let ws = null;
  try {
    const { port } = await server.start();
    assert.notEqual(port, busyPort);
    assert.ok(port > busyPort, `应顺延到更大的端口，实际 ${port}`);
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(res.status, 200);
    // 换端口后 WebSocket 也能正常工作
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const pong = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待 pong 超时')), 3000);
      ws.once('message', (data) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(data)));
      });
      ws.send(JSON.stringify({ type: 'ping' }));
    });
    assert.equal(pong.type, 'pong');
  } finally {
    if (ws) { try { ws.terminate(); } catch { /* ignore */ } }
    await server.close();
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test('弃牌结束时亮出所有参与玩家的底牌（含已弃牌者）', async () => {
  const server = createPokerServer({ port: 0, host: '127.0.0.1' });
  const { port } = await server.start();
  const a = connect(port);
  const b = connect(port);
  const c = connect(port);
  try {
    await Promise.all([a.open(), b.open(), c.open()]);
    let from = a.messages.length;
    a.send({
      type: 'createRoom', name: 'A', clientId: 'ca',
      config: { startingStack: 1000, smallBlind: 10, bigBlind: 20, maxPlayers: 4, turnTime: 30 },
    });
    const roomId = (await a.waitFor((m) => m.type === 'joined', from)).roomId;
    await waitState(a, (s) => s.seats[0] && s.seats[0].name === 'A', from);

    from = b.messages.length;
    b.send({ type: 'joinRoom', roomId, name: 'B', clientId: 'cb' });
    await b.waitFor((m) => m.type === 'joined', from);
    from = c.messages.length;
    c.send({ type: 'joinRoom', roomId, name: 'C', clientId: 'cc' });
    await c.waitFor((m) => m.type === 'joined', from);
    await waitState(
      a,
      (s) => s.seats[1] && s.seats[1].name === 'B' && s.seats[2] && s.seats[2].name === 'C',
      from,
    );

    from = a.messages.length;
    a.send({ type: 'start' });
    const st0 = await waitState(a, (s) => s.room.phase === 'playing', from);
    assert.equal(st0.hand.actorSeat, 0); // 三人桌：按钮 A，SB B，BB C，A 先行动
    assert.equal(st0.hand.sbSeat, 1);
    assert.equal(st0.hand.bbSeat, 2);

    // A、B 依次弃牌 → C 赢得底池
    from = b.messages.length;
    a.send({ type: 'action', action: 'fold' });
    const st1 = await waitState(b, (s) => s.hand && s.hand.actorSeat === 1, from);
    assert.equal(st1.you.isTurn, true);
    from = c.messages.length;
    b.send({ type: 'action', action: 'fold' });
    const stOverC = await waitState(c, (s) => s.room.phase === 'handover', from);
    assert.equal(stOverC.hand.stage, 'fold');
    assert.equal(stOverC.hand.winners[0].seat, 2);
    for (const seat of [0, 1, 2]) {
      assert.ok(stOverC.seats[seat].hole && stOverC.seats[seat].hole.length === 2, `座位 ${seat} 底牌应公开`);
      assert.equal(stOverC.seats[seat].exposed, true, `座位 ${seat} exposed 应为 true`);
    }
    assert.equal(stOverC.seats[0].handLabel, null, '翻牌前结束无法计算牌型');

    // 其他玩家（A）的视角同样能看到弃牌者与获胜者的底牌
    const stOverA = await waitState(
      a,
      (s) => s.room.phase === 'handover' && s.seats[1] && s.seats[1].exposed === true,
    );
    assert.equal(stOverA.seats[1].hole.length, 2);
    assert.equal(stOverA.seats[0].hole.length, 2);
    assert.equal(stOverA.seats[2].hole.length, 2);
  } finally {
    await a.close();
    await b.close();
    await c.close();
    await server.close();
  }
});

test('WebSocket：筹码输光后强制转为观战，不能重新入座或重新加入，新玩家可补位', async () => {
  const server = createPokerServer({ port: 0, host: '127.0.0.1' });
  const { port } = await server.start();
  const a = connect(port);
  const b = connect(port);
  const extra = [];
  try {
    await Promise.all([a.open(), b.open()]);
    let from = a.messages.length;
    a.send({
      type: 'createRoom', name: 'Alice', clientId: 'client-a',
      config: { startingStack: 200, smallBlind: 10, bigBlind: 20, maxPlayers: 3, turnTime: 30 },
    });
    const roomId = (await a.waitFor((m) => m.type === 'joined', from)).roomId;
    await waitState(a, (s) => s.room.phase === 'waiting', from);
    from = b.messages.length;
    b.send({ type: 'joinRoom', roomId, name: 'Bob', clientId: 'client-b' });
    await b.waitFor((m) => m.type === 'joined', from);
    await waitState(a, (s) => s.seats[1] && s.seats[1].name === 'Bob', from);

    // 反复全下，直到某一方输光（平局则下一手继续，最多 8 次）
    let loserConn = null;
    let winnerConn = null;
    let loserSeat = -1;
    let loserClientId = '';
    let bustedMsg = null;
    let lastHandNo = 0;
    for (let attempt = 0; attempt < 8 && !loserConn; attempt++) {
      from = a.messages.length;
      a.send({ type: 'start' });
      const stPlay = await waitState(
        a,
        (s) => s.room.phase === 'playing' && s.hand && s.hand.number > lastHandNo,
        from,
      );
      lastHandNo = stPlay.hand.number;
      const actorSeat = stPlay.hand.actorSeat;
      const otherSeat = actorSeat === 0 ? 1 : 0;
      const actorConn = actorSeat === 0 ? a : b;
      const otherConn = actorSeat === 0 ? b : a;
      actorConn.send({ type: 'action', action: 'raise', raiseTo: 200 }); // 全下
      let fOther = otherConn.messages.length;
      const stOtherTurn = await waitState(otherConn, (s) => s.hand && s.hand.actorSeat === otherSeat, fOther);
      assert.equal(stOtherTurn.you.isTurn, true);
      fOther = otherConn.messages.length;
      otherConn.send({ type: 'action', action: 'call' });
      const stOver = await waitState(
        otherConn,
        (s) => s.room.phase === 'handover' && s.hand && s.hand.number === lastHandNo,
        fOther,
      );
      const bustedSeatInfo = stOver.seats.find((s) => s && s.chips === 0);
      if (bustedSeatInfo) {
        loserSeat = bustedSeatInfo.seat;
        loserConn = loserSeat === 0 ? a : b;
        winnerConn = loserSeat === 0 ? b : a;
        loserClientId = loserSeat === 0 ? 'client-a' : 'client-b';
        bustedMsg = await loserConn.waitFor((m) => m.type === 'busted');
        break;
      }
      // 平局：双方筹码回到 200，继续下一手
      assert.equal(stOver.seats[0].chips, 200);
      assert.equal(stOver.seats[1].chips, 200);
    }
    assert.ok(loserConn, '应有一方筹码输光');
    assert.ok(bustedMsg, '出局玩家应收到 busted 通知');
    assert.equal(bustedMsg.roomId, roomId);

    // 出局者变成观战视角：不能再入座
    const loserState = await waitState(loserConn, (s) => s.spectating === true && s.you === null);
    assert.equal(loserState.room.phase, 'handover');
    assert.equal(loserState.bustedSpectator, true);
    assert.equal(loserState.canSitDown, false);
    assert.equal(loserState.seats[loserSeat].busted, true);
    assert.equal(loserState.seats[loserSeat].chips, 0);
    assert.equal(loserState.seats[loserSeat].exposed, true);
    assert.equal(loserState.seats[loserSeat].hole.length, 2, '出局玩家的底牌在结算时亮出');
    const errSit = await loserConn.request({ type: 'sitDown', name: '想回来' }, (m) => m.type === 'error');
    assert.match(errSit.message, /已在本局出局/);

    // 胜者视角：房主一定是仍有钱的玩家，能看到所有底牌与出局标记
    const winState = await waitState(
      winnerConn,
      (s) => s.room.phase === 'handover' && s.hand && s.hand.number === lastHandNo
        && s.seats.some((x) => x && x.busted === true),
    );
    assert.equal(winState.you.isHost, true);
    assert.equal(winState.you.canStart, false);
    assert.equal(winState.seats[loserSeat].busted, true);
    assert.equal(winState.seats[loserSeat].exposed, true);
    assert.equal(winState.seats[loserSeat].hole.length, 2);

    // 同一浏览器标识：用“加入牌局”被拒绝；用“观战”则标记为出局观战、不能入座
    const fresh = connect(port);
    extra.push(fresh);
    await fresh.open();
    const errJoin = await fresh.request(
      { type: 'joinRoom', roomId, name: '马甲', clientId: loserClientId, spectate: false },
      (m) => m.type === 'error',
    );
    assert.match(errJoin.message, /已在本局出局/);
    from = fresh.messages.length;
    fresh.send({ type: 'joinRoom', roomId, name: '马甲', clientId: loserClientId, spectate: true });
    await fresh.waitFor((m) => m.type === 'joined' && m.spectate === true, from);
    const impState = await waitState(fresh, (s) => s.spectating === true && s.bustedSpectator === true, from);
    assert.equal(impState.canSitDown, false);
    const errSit2 = await fresh.request({ type: 'sitDown', name: '马甲' }, (m) => m.type === 'error');
    assert.match(errSit2.message, /已在本局出局/);
    await fresh.close();

    // 胜者（房主）在展示期间尝试开始下一手：不足 2 人 → 报错并回到等待状态，清理出局临时座位
    let loserFrom = loserConn.messages.length;
    from = winnerConn.messages.length;
    const errStart = await winnerConn.request({ type: 'start' }, (m) => m.type === 'error');
    assert.match(errStart.message, /至少需要 2 名/);
    const waitStateNow = await waitState(winnerConn, (s) => s.room.phase === 'waiting', from);
    assert.equal(waitStateNow.seats[loserSeat], null, '出局临时座位已清理');
    assert.equal(waitStateNow.seats.filter((s) => s && !s.busted).length, 1);
    const loserWait = await waitState(loserConn, (s) => s.room.phase === 'waiting', loserFrom);
    assert.equal(loserWait.spectating, true);
    assert.equal(loserWait.bustedSpectator, true);

    // 新玩家（新 clientId）加入 → 房主可以开始下一手，出局者继续观战且看不到进行中的底牌
    const newcomer = connect(port);
    extra.push(newcomer);
    await newcomer.open();
    from = newcomer.messages.length;
    newcomer.send({ type: 'joinRoom', roomId, name: 'Cara', clientId: 'client-c', spectate: false });
    const joinedC = await newcomer.waitFor((m) => m.type === 'joined' && m.name === 'Cara', from);
    assert.ok(joinedC.seatId);
    const cState = await waitState(newcomer, (s) => s.you && s.you.name === 'Cara', from);
    assert.equal(cState.you.isHost, false);

    loserFrom = loserConn.messages.length;
    const fromNew = newcomer.messages.length;
    winnerConn.send({ type: 'start' });
    const stHand2 = await waitState(
      newcomer,
      (s) => s.room.phase === 'playing' && s.hand && s.hand.number === lastHandNo + 1,
      fromNew,
    );
    assert.equal(stHand2.seats[loserSeat].name, 'Cara', '空出的座位由新玩家补上');
    const loserPlaying = await waitState(
      loserConn,
      (s) => s.room.phase === 'playing' && s.hand && s.hand.number === lastHandNo + 1,
      loserFrom,
    );
    assert.equal(loserPlaying.spectating, true);
    assert.equal(loserPlaying.bustedSpectator, true);
    assert.equal(loserPlaying.seats[loserSeat].name, 'Cara');
    // 观战视角是上帝视角：手牌进行中也能看到所有人的底牌
    assert.equal(loserPlaying.seats[loserSeat].hole.length, 2, '进行中观战者也能看到玩家底牌');
    const winnerSeat = loserPlaying.seats.find((s) => s && !s.busted).seat;
    assert.equal(loserPlaying.seats[winnerSeat].hole.length, 2, '进行中观战者能看到所有玩家底牌');
  } finally {
    for (const cl of [a, b, ...extra]) {
      try { await cl.close(); } catch { /* ignore */ }
    }
    await server.close();
  }
});

test('起始筹码支持更小档位（100 起），但不能低于 2 倍大盲', async () => {
  const server = createPokerServer({ port: 0, host: '127.0.0.1' });
  const { port } = await server.start();
  const c = connect(port);
  try {
    await c.open();
    // 50/100 盲注 + 100 筹码不足 2 倍大盲 → 拒绝
    const bad = await c.request(
      {
        type: 'createRoom', name: '小筹码', clientId: 'cs',
        config: { startingStack: 100, smallBlind: 50, bigBlind: 100, maxPlayers: 3, turnTime: 20 },
      },
      (m) => m.type === 'error',
    );
    assert.match(bad.message, /起始筹码至少为 2 倍大盲/);

    // 5/10 盲注 + 100 筹码 → 可以正常创建
    let from = c.messages.length;
    c.send({
      type: 'createRoom', name: '小筹码', clientId: 'cs',
      config: { startingStack: 100, smallBlind: 5, bigBlind: 10, maxPlayers: 3, turnTime: 20 },
    });
    const joined = await c.waitFor((m) => m.type === 'joined', from);
    assert.ok(joined.roomId);
    const st = await waitState(c, (s) => s.room.id === joined.roomId, from);
    assert.equal(st.room.config.startingStack, 100);
    assert.equal(st.room.config.smallBlind, 5);
    assert.equal(st.room.config.bigBlind, 10);
    assert.equal(st.seats[0].chips, 100);
  } finally {
    await c.close();
    await server.close();
  }
});
