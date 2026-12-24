import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluate5, evaluateHand, evaluate7, compareEvaluations, describeEvaluation,
} from '../shared/evaluator.js';
import { createDeck, shuffle } from '../shared/cards.js';

function ev(cards) {
  return evaluateHand(cards);
}

test('createDeck 生成 52 张不重复的牌', () => {
  const deck = createDeck();
  assert.equal(deck.length, 52);
  assert.equal(new Set(deck).size, 52);
  assert.ok(deck.includes('As'));
  assert.ok(deck.includes('2c'));
});

test('shuffle 不修改原数组且保留所有牌', () => {
  const deck = createDeck();
  const shuffled = shuffle(deck, () => 0.42);
  assert.notEqual(shuffled, deck);
  assert.deepEqual([...shuffled].sort(), [...deck].sort());
  assert.deepEqual(deck, createDeck());
});

test('5 张牌各牌型识别与中文描述', () => {
  const cases = [
    [['As', 'Ks', 'Qs', 'Js', 'Ts'], 8, '皇家同花顺'],
    [['9h', '8h', '7h', '6h', '5h'], 8, '同花顺（9 高）'],
    [['Ah', '5h', '4h', '3h', '2h'], 8, '同花顺（5 高）'],
    [['7c', '7d', '7h', '7s', 'Kc'], 7, '四条 7'],
    [['Kc', 'Kd', 'Kh', '4s', '4c'], 6, '葫芦（K 带 4）'],
    [['Ah', 'Jh', '8h', '5h', '2h'], 5, '同花（A 高）'],
    [['9c', '8d', '7h', '6s', '5c'], 4, '顺子（9 高）'],
    [['Ac', '2d', '3h', '4s', '5c'], 4, '顺子（5 高）'],
    [['Qc', 'Qd', 'Qh', '9s', '2c'], 3, '三条 Q'],
    [['Jc', 'Jd', '4h', '4s', 'Ac'], 2, '两对（J / 4）'],
    [['Tc', 'Td', 'Ah', '7s', '2c'], 1, '一对 10'],
    [['Ac', 'Kd', '9h', '5s', '3c'], 0, '高牌 A'],
  ];
  for (const [cards, category, label] of cases) {
    const e = evaluate5(cards);
    assert.equal(e.category, category, `${cards.join(' ')} 牌型类别`);
    assert.equal(describeEvaluation(e).label, label, `${cards.join(' ')} 描述`);
  }
});

test('牌型强弱比较', () => {
  const ordered = [
    ['Ac', 'Kd', '9h', '5s', '3c'], // 高牌
    ['Tc', 'Td', 'Ah', '7s', '2c'], // 一对
    ['Jc', 'Jd', '4h', '4s', 'Ac'], // 两对
    ['Qc', 'Qd', 'Qh', '9s', '2c'], // 三条
    ['9c', '8d', '7h', '6s', '5c'], // 顺子
    ['Ah', 'Jh', '8h', '5h', '2h'], // 同花
    ['Kc', 'Kd', 'Kh', '4s', '4c'], // 葫芦
    ['7c', '7d', '7h', '7s', 'Kc'], // 四条
    ['9h', '8h', '7h', '6h', '5h'], // 同花顺
  ].map((c) => ev(c));
  for (let i = 0; i < ordered.length; i++) {
    for (let j = 0; j < ordered.length; j++) {
      const cmp = compareEvaluations(ordered[i], ordered[j]);
      assert.equal(cmp, Math.sign(i - j), `${i} vs ${j}`);
    }
  }
});

test('同牌型比较踢脚与点数', () => {
  // 一对 A 大于一对 K
  assert.ok(compareEvaluations(ev(['Ac', 'Ad', '9h', '5s', '3c']), ev(['Kc', 'Kd', 'Qh', 'Js', '3c'])) > 0);
  // 同样一对 A，比较踢脚
  assert.ok(compareEvaluations(ev(['Ac', 'Ad', 'Kh', '5s', '3c']), ev(['As', 'Ah', 'Qh', 'Js', '3c'])) > 0);
  // 两对：大对相同比较小对
  assert.ok(compareEvaluations(ev(['Ac', 'Ad', '4h', '4s', 'Kc']), ev(['As', 'Ah', '3h', '3s', 'Qc'])) > 0);
  // 两对相同比较踢脚
  assert.ok(compareEvaluations(ev(['Ac', 'Ad', '4h', '4s', 'Kc']), ev(['As', 'Ah', '4d', '4c', 'Qc'])) > 0);
  // 顺子点数比较：6 高 > 5 高（轮子）
  assert.ok(compareEvaluations(ev(['6c', '5d', '4h', '3s', '2c']), ev(['Ac', '2d', '3h', '4s', '5c'])) > 0);
  // 同花逐张比较
  assert.ok(compareEvaluations(ev(['Ah', 'Jh', '9h', '5h', '2h']), ev(['As', 'Js', '8s', '5s', '2s'])) > 0);
  // 葫芦：三张部分更大则更大，忽略对子
  assert.ok(compareEvaluations(ev(['Kc', 'Kd', 'Kh', '2s', '2c']), ev(['Qc', 'Qd', 'Qh', 'As', 'Ac'])) > 0);
  // 四条：比较四条点数，再比踢脚
  assert.ok(compareEvaluations(ev(['7c', '7d', '7h', '7s', '2c']), ev(['6c', '6d', '6h', '6s', 'Ac'])) > 0);
  assert.ok(compareEvaluations(ev(['7c', '7d', '7h', '7s', 'Kc']), ev(['7s', '7h', '7d', '7c', 'Qc'])) > 0);
  // 三条：比较三条点数，再比踢脚
  assert.ok(compareEvaluations(ev(['Qc', 'Qd', 'Qh', 'As', '3c']), ev(['Qs', 'Qh', 'Qd', 'Ks', 'Jc'])) > 0);
  // 完全相同的牌力（只是花色不同）
  assert.equal(compareEvaluations(ev(['9c', '8d', '7h', '6s', '5c']), ev(['9h', '8s', '7d', '6c', '5h'])), 0);
});

test('7 张牌中选出最佳 5 张', () => {
  // 皇家同花顺：手牌 Ts 2c + 公共牌 As Ks Qs Js 9d
  const royal = version7(['Ts', '2c', 'As', 'Ks', 'Qs', 'Js', '9d']);
  assert.equal(royal.category, 8);
  assert.equal(describeEvaluation(royal).label, '皇家同花顺');
  assert.deepEqual([...royal.cards].sort(), ['As', 'Js', 'Ks', 'Qs', 'Ts'].sort());

  // 三对只取最大的两对，另外一张成踢脚
  const threePairs = ev(['Ac', 'Ad', 'Ks', 'Kh', 'Qd', 'Qc', '2s']);
  assert.equal(threePairs.category, 2);
  assert.deepEqual(threePairs.tiebreak, [12, 11, 10]);
  assert.equal(describeEvaluation(threePairs).label, '两对（A / K）');

  // 两个三条组成葫芦，取更大的三条做葫芦主体
  const full = ev(['7c', '7d', '7h', 'Ks', 'Kd', 'Kh', '2c']);
  assert.equal(full.category, 6);
  assert.equal(describeEvaluation(full).label, '葫芦（K 带 7）');

  // 同花与顺子同时存在时取同花（非同花顺）
  const flushOverStraight = ev(['Ah', '2h', 'Kh', 'Qh', '9h', 'Jc', 'Td']);
  assert.equal(flushOverStraight.category, 5);
  assert.equal(describeEvaluation(flushOverStraight).label, '同花（A 高）');

  // 7 张里有顺子 + 对子，取顺子
  const straight = ev(['Ac', 'Kd', 'Qs', 'Jh', 'Tc', '2s', '2d']);
  assert.equal(straight.category, 4);
  assert.equal(describeEvaluation(straight).label, '顺子（A 高）');

  // 轮子顺子
  const wheel = ev(['Ac', '2d', '3s', '4h', '5c', 'Kd', 'Qh']);
  assert.equal(wheel.category, 4);
  assert.deepEqual(wheel.tiebreak, [3]);
  assert.equal(describeEvaluation(wheel).label, '顺子（5 高）');
});

function version7(cards) {
  assert.equal(cards.length, 7);
  return evaluate7(cards);
}

test('evaluateHand 参数校验', () => {
  assert.throws(() => evaluateHand(['As', 'Ks']));
  assert.throws(() => evaluateHand(['As', 'Ks', 'Qs', 'Js', 'Ts', '9s', '8s', '7s']));
  assert.throws(() => evaluate5(['As', 'Ks', 'Qs', 'Js']));
});
