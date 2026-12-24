// 德州扑克牌型评估器（服务端与浏览器共用）
// 从 5~7 张牌中选出最好的 5 张，返回可比较的评估结果。

import { rankOf, suitOf, RANKS, RANK_LABELS } from './cards.js';

export const CATEGORY_NAMES = [
  '高牌', '一对', '两对', '三条', '顺子', '同花', '葫芦', '四条', '同花顺',
];

const ROYAL_FLUSH = '皇家同花顺';

function rankText(rank) {
  return RANK_LABELS[RANKS[rank]];
}

/** 传入降序去重后的点数数组（5 个），返回顺子最大点数索引，不是顺子返回 -1 */
function straightHighOf(uniqueDesc) {
  if (uniqueDesc.length !== 5) return -1;
  const max = uniqueDesc[0];
  const min = uniqueDesc[4];
  if (max - min === 4) return max;
  // A-2-3-4-5（轮子顺）：A 当 1 用，最大点数为 5（索引 3）
  if (max === 12 && uniqueDesc[1] === 3 && uniqueDesc[4] === 0) return 3;
  return -1;
}

/**
 * 评估恰好 5 张牌。
 * 返回值：{ category: 0..8, tiebreak: number[], cards: string[] }
 * category 越大牌型越强；tiebreak 按顺序比较即可定胜负。
 */
export function evaluate5(cards) {
  if (!Array.isArray(cards) || cards.length !== 5) {
    throw new Error('evaluate5 需要恰好 5 张牌');
  }
  const ranks = cards.map(rankOf).sort((a, b) => b - a);
  const isFlush = new Set(cards.map(suitOf)).size === 1;

  const counts = new Map();
  for (const r of ranks) counts.set(r, (counts.get(r) || 0) + 1);
  // 先按出现次数降序，再按点数降序
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const uniqueDesc = ranks.filter((r, i) => i === 0 || ranks[i - 1] !== r);
  const sHigh = straightHighOf(uniqueDesc);

  let category;
  let tiebreak;

  if (sHigh >= 0 && isFlush) {
    category = 8;
    tiebreak = [sHigh];
  } else if (groups[0][1] === 4) {
    category = 7;
    tiebreak = [groups[0][0], groups[1][0]];
  } else if (groups[0][1] === 3 && groups[1][1] === 2) {
    category = 6;
    tiebreak = [groups[0][0], groups[1][0]];
  } else if (isFlush) {
    category = 5;
    tiebreak = ranks;
  } else if (sHigh >= 0) {
    category = 4;
    tiebreak = [sHigh];
  } else if (groups[0][1] === 3) {
    category = 3;
    tiebreak = [groups[0][0], groups[1][0], groups[2][0]];
  } else if (groups[0][1] === 2 && groups[1][1] === 2) {
    category = 2;
    tiebreak = [groups[0][0], groups[1][0], groups[2][0]];
  } else if (groups[0][1] === 2) {
    category = 1;
    tiebreak = [groups[0][0], groups[1][0], groups[2][0], groups[3][0]];
  } else {
    category = 0;
    tiebreak = ranks;
  }

  return { category, tiebreak, cards: cards.slice() };
}

/** 比较两个评估结果：a 更强返回 1，相同返回 0，a 更弱返回 -1 */
export function compareEvaluations(a, b) {
  if (a.category !== b.category) return a.category > b.category ? 1 : -1;
  const len = Math.max(a.tiebreak.length, b.tiebreak.length);
  for (let i = 0; i < len; i++) {
    const x = a.tiebreak[i] ?? -1;
    const y = b.tiebreak[i] ?? -1;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

const COMBINATION_CACHE = new Map();

function combinations5(n) {
  let res = COMBINATION_CACHE.get(n);
  if (res) return res;
  res = [];
  for (let a = 0; a < n - 4; a++) {
    for (let b = a + 1; b < n - 3; b++) {
      for (let c = b + 1; c < n - 2; c++) {
        for (let d = c + 1; d < n - 1; d++) {
          for (let e = d + 1; e < n; e++) {
            res.push([a, b, c, d, e]);
          }
        }
      }
    }
  }
  COMBINATION_CACHE.set(n, res);
  return res;
}

/** 从 5~7 张牌中选出最佳 5 张牌的评估结果 */
export function evaluateHand(cards) {
  if (!Array.isArray(cards) || cards.length < 5 || cards.length > 7) {
    throw new Error('evaluateHand 需要 5 到 7 张牌');
  }
  let best = null;
  for (const combo of combinations5(cards.length)) {
    const five = combo.map((i) => cards[i]);
    const ev = evaluate5(five);
    if (!best || compareEvaluations(ev, best) > 0) best = ev;
  }
  return best;
}

/** 别名：7 张牌（2 张手牌 + 5 张公共牌）评估 */
export const evaluate7 = evaluateHand;

/** 返回牌型的中文名称与可读描述，例如 { name: '葫芦', label: '葫芦（K 带 Q）' } */
export function describeEvaluation(ev) {
  const t = ev.tiebreak;
  switch (ev.category) {
    case 8:
      if (t[0] === 12) return { name: ROYAL_FLUSH, label: ROYAL_FLUSH };
      return { name: '同花顺', label: `同花顺（${rankText(t[0])} 高）` };
    case 7:
      return { name: '四条', label: `四条 ${rankText(t[0])}` };
    case 6:
      return { name: '葫芦', label: `葫芦（${rankText(t[0])} 带 ${rankText(t[1])}）` };
    case 5:
      return { name: '同花', label: `同花（${rankText(t[0])} 高）` };
    case 4:
      return { name: '顺子', label: `顺子（${rankText(t[0])} 高）` };
    case 3:
      return { name: '三条', label: `三条 ${rankText(t[0])}` };
    case 2:
      return { name: '两对', label: `两对（${rankText(t[0])} / ${rankText(t[1])}）` };
    case 1:
      return { name: '一对', label: `一对 ${rankText(t[0])}` };
    default:
      return { name: '高牌', label: `高牌 ${rankText(t[0])}` };
  }
}
