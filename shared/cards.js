// 52 张扑克牌的基础工具（服务端与浏览器共用）
// 牌的表示：两位字符串，第一位是点数，第二位是花色。
// 点数：2 3 4 5 6 7 8 9 T J Q K A（T=10）
// 花色：s=黑桃 h=红桃 d=方块 c=梅花

export const SUITS = ['s', 'h', 'd', 'c'];
export const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];

export const SUIT_SYMBOLS = { s: '♠', h: '♥', d: '♦', c: '♣' };
export const SUIT_NAMES = { s: '黑桃', h: '红桃', d: '方块', c: '梅花' };
export const RANK_LABELS = {
  2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9',
  T: '10', J: 'J', Q: 'Q', K: 'K', A: 'A',
};

/** 判断是否为合法的牌面字符串 */
export function isCard(card) {
  return typeof card === 'string' && card.length === 2 && RANK_LABELS[card[0]] !== undefined && SUIT_SYMBOLS[card[1]] !== undefined;
}

/** 点数索引：0=2 ... 12=A */
export function rankOf(card) {
  return RANKS.indexOf(card[0]);
}

/** 花色字符：s/h/d/c */
export function suitOf(card) {
  return card[1];
}

/** 生成一副按顺序排列的 52 张牌 */
export function createDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push(rank + suit);
    }
  }
  return deck;
}

/** Fisher–Yates 洗牌，返回新数组（不修改入参） */
export function shuffle(cards, rng = Math.random) {
  const arr = cards.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/** 例：'As' → 'A♠'，'Th' → '10♥' */
export function formatCard(card) {
  if (!isCard(card)) return String(card);
  return RANK_LABELS[card[0]] + SUIT_SYMBOLS[card[1]];
}

/** 例：['As','Kh'] → 'A♠ K♥' */
export function formatCards(cards) {
  return cards.map(formatCard).join(' ');
}

export function isRedSuit(suit) {
  return suit === 'h' || suit === 'd';
}
