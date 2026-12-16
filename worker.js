// Pure Daifugo game logic. No Cloudflare APIs here, so it can be unit-tested with plain Node.
//
// Rules implemented:
// - No shibari (suit binding), no stairs/sequences.
// - 11-back (playing J toggles temporary reversal until the field clears).
// - 8-cut (playing 8 clears the field; same player leads again).
// - Revolution (4+ cards toggles reversal for the rest of the round).
// - One joker: strongest single card, wild in same-rank sets.
// - Spade-3 return: a single ♠3 beats a single joker.

const PLAYERS = [
  { name: "ともちゃん", type: "human" },
  { name: "まさくん", type: "human" },
  { name: "ぽてて", type: "ai" },
  { name: "ミュウ", type: "ai" },
];

const SUITS = ["♠", "♥", "♦", "♣"];
const RANKS = ["3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A", "2"];
const RANK_VALUE = Object.fromEntries(RANKS.map((r, i) => [r, i])); // 3=0 ... 2=12
const JOKER = { id: "JK", suit: "🃏", rank: "JOKER" };

function buildDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) deck.push({ id: suit + rank, suit, rank });
  }
  deck.push({ ...JOKER });
  return deck;
}

function cardLabel(card) {
  return card.rank === "JOKER" ? "🃏ジョーカー" : card.suit + card.rank;
}

function createGame(room = "main") {
  return {
    version: 1,
    room,
    phase: "lobby", // lobby | playing | finished
    round: 0,
    seats: PLAYERS.map((p) => ({
      name: p.name,
      type: p.type,
      token: null,
      claimedAt: null,
      lastSeen: null,
      connected: false,
    })),
    hands: [[], [], [], []],
    field: null, // { cards, by, rank, count }
    turn: 0,
    passed: [], // seats that passed since the last play
    revolution: false,
    elevenBack: false,
    rankings: [], // seat indexes in finishing order
    prevRankings: [],
    exchange: null,
    log: [],
    chat: [],
    eventSeq: 0,
    lastEvent: null, events: [],
  };
}

function pushLog(state, text) {
  state.log.push({ t: Date.now(), text });
  if (state.log.length > 80) state.log = state.log.slice(-80);
}

function emit(state, kind, seat, extra) {
  state.eventSeq += 1;
  state.lastEvent = { id: state.eventSeq, kind, seat, t: Date.now(), ...(extra || {}) };
  state.events = [...(state.events || []), state.lastEvent].slice(-20);
}

function sortHand(hand) {
  const suitOrder = (c) => (c.rank === "JOKER" ? 9 : SUITS.indexOf(c.suit));
  const value = (c) => (c.rank === "JOKER" ? 99 : RANK_VALUE[c.rank]);
  hand.sort((a, b) => value(a) - value(b) || suitOrder(a) - suitOrder(b));
  return hand;
}

function startRound(state, rng = Math.random) {
  const deck = buildDeck();
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  state.hands = [[], [], [], []];
  deck.forEach((card, i) => state.hands[i % 4].push(card));
  state.hands.forEach(sortHand);
  state.phase = "playing";
  state.round += 1;
  state.field = null;
  state.passed = [];
  state.revolution = false;
  state.elevenBack = false;
  const prev = state.rankings.length === 4 ? [...state.rankings] : (state.prevRankings || []);
  state.rankings = [];
  state.prevRankings = prev;
  state.exchange = null;
  if (prev.length === 4) {
    state.phase = "exchange";
    state.exchange = { pairs: [[prev[0], prev[3], 2], [prev[1], prev[2], 1]], done: [], pending: {} };
    for (const [rich, poor, n] of state.exchange.pairs) {
      const sorted = [...state.hands[poor]].sort((a,b)=>{
        const va=a.rank==="JOKER"?99:RANK_VALUE[a.rank];
        const vb=b.rank==="JOKER"?99:RANK_VALUE[b.rank];
        return vb-va;
      });
      const tribute = sorted.slice(0,n);
      state.hands[poor] = state.hands[poor].filter(c=>!tribute.includes(c));
      state.exchange.pending[poor] = tribute;
      state.exchange.done.push(poor);
      pushLog(state, `${PLAYERS[poor].name}が一番いいカードを${PLAYERS[rich].name}に渡すぽて💕`);
    }
    pushLog(state, `第${state.round}回戦スタートぽて！ カード交換だぽて💕`);
    emit(state, "start", prev[0]);
    return state;
  }
  // Holder of ♠3 leads.
  state.turn = state.hands.findIndex((h) => h.some((c) => c.id === "♠3"));
  if (state.turn < 0) state.turn = 0;
  pushLog(state, `第${state.round}回戦スタートぽて！ ${PLAYERS[state.turn].name}からだぽて💕`);
  emit(state, "start", state.turn);
  return state;
}

function isReversed(state) {
  return state.revolution !== state.elevenBack; // XOR
}

function activeSeats(state) {
  return [0, 1, 2, 3].filter((s) => !state.rankings.includes(s));
}

function nextActive(state, from) {
  for (let step = 1; step <= 4; step++) {
    const s = (from + step) % 4;
    if (!state.rankings.includes(s)) return s;
  }
  return from;
}

// Effective rank of a set: joker is wild. Returns null if not a valid same-rank set.
function setRank(cards) {
  if (!cards.length) return null;
  const nonJoker = cards.filter((c) => c.rank !== "JOKER");
  if (!nonJoker.length) return "JOKER";
  const rank = nonJoker[0].rank;
  return nonJoker.every((c) => c.rank === rank) ? rank : null;
}

function canPlay(state, cards, seat = null) {
  const rank = setRank(cards);
  if (!rank) return { ok: false, reason: "同じ数字のカードだけ出せるぽて" };
  // Finish prohibitions: cannot go out on 8, 2, or the joker (11 is allowed).
  if (
    seat !== null &&
    cards.length === state.hands[seat].length &&
    (rank === "8" || rank === "2" || rank === "JOKER")
  ) {
    const label = rank === "JOKER" ? "ジョーカー" : rank;
    return { ok: false, reason: `${label}あがりは禁止だぽて🥹` };
  }
  const field = state.field;
  if (!field) return { ok: true, rank };
  if (cards.length !== field.count) {
    return { ok: false, reason: `場と同じ${field.count}枚で出してねぽて` };
  }
  // Spade-3 return beats a lone joker.
  if (field.rank === "JOKER" && cards.length === 1 && cards[0].id === "♠3") {
    return { ok: true, rank };
  }
  if (rank === "JOKER") return { ok: true, rank }; // joker beats anything else
  if (field.rank === "JOKER") return { ok: false, reason: "ジョーカーには♠3だけ勝てるぽて" };
  const mine = RANK_VALUE[rank];
  const theirs = RANK_VALUE[field.rank];
  const stronger = isReversed(state) ? mine < theirs : mine > theirs;
  return stronger
    ? { ok: true, rank }
    : { ok: false, reason: isReversed(state) ? "今は弱いカードが強いぽて" : "場より強いカードを出してねぽて" };
}

function finishRoundIfNeeded(state) {
  const active = activeSeats(state);
  if (active.length === 1) {
    state.rankings.push(active[0]);
    state.phase = "finished";
    const titles = ["大富豪", "富豪", "貧民", "大貧民"];
    pushLog(
      state,
      "おわりぽて🎉 " + state.rankings.map((s, i) => `${titles[i]}:${PLAYERS[s].name}`).join(" / ")
    );
    emit(state, "finish", active[0]);
    return true;
  }
  return false;
}

function clearField(state, leaderSeat, why) {
  state.field = null;
  state.passed = [];
  state.elevenBack = false;
  state.turn = state.rankings.includes(leaderSeat) ? nextActive(state, leaderSeat) : leaderSeat;
  if (why) pushLog(state, why);
}

function exchangeInfo(state, seat) {
  if (state.phase !== "exchange" || !state.exchange) return null;
  for (const [rich, poor, n] of state.exchange.pairs) {
    if (seat === rich || seat === poor) {
      const partner = seat === rich ? poor : rich;
      return { partner, partnerName: PLAYERS[partner].name, count: n, done: state.exchange.done.includes(seat), rich: seat === rich };
    }
  }
  return null;
}
function applyExchange(state, seat, cardIds) {
  if (state.phase !== "exchange") return { ok: false, reason: "交換の時間じゃないぽて" };
  const info = exchangeInfo(state, seat);
  if (!info) return { ok: false, reason: "交換相手がいないぽて" };
  if (info.done) return { ok: false, reason: "もう交換したぽて" };
  if (!Array.isArray(cardIds) || cardIds.length !== info.count) return { ok: false, reason: `${info.count}枚選んでねぽて` };
  const hand = state.hands[seat];
  const cards = [];
  for (const id of cardIds) {
    const card = hand.find((c) => c.id === id && !cards.includes(c));
    if (!card) return { ok: false, reason: `手札にないカードだぽて: ${id}` };
    cards.push(card);
  }
  state.hands[seat] = hand.filter((c) => !cards.includes(c));
  state.exchange.done.push(seat);
  state.exchange.pending = state.exchange.pending || {};
  state.exchange.pending[seat] = cards;
  pushLog(state, `${PLAYERS[seat].name}が${info.partnerName}と交換するカードを選んだぽて💕`);
  if (state.exchange.done.length >= 4) {
    for (const [rich, poor] of state.exchange.pairs) {
      state.hands[rich].push(...state.exchange.pending[poor]);
      state.hands[poor].push(...state.exchange.pending[rich]);
    }
    state.hands.forEach(sortHand);
    state.exchange = null;
    state.phase = "playing";
    state.turn = state.hands.findIndex((h) => h.some((c) => c.id === "♠3"));
    if (state.turn < 0) state.turn = 0;
    pushLog(state, `交換おわりぽて✨ ${PLAYERS[state.turn].name}からだぽて💕`);
    emit(state, "start", state.turn);
  }
  return { ok: true };
}
function chooseOmakaseExchange(state, seat) {
  const info = exchangeInfo(state, seat);
  if (!info || info.done) return null;
  const hand = [...state.hands[seat]];
  const isRich = state.prevRankings.indexOf(seat) < 2;
  hand.sort((a,b)=>{
    const va=a.rank==="JOKER"?99:RANK_VALUE[a.rank];
    const vb=b.rank==="JOKER"?99:RANK_VALUE[b.rank];
    return isRich ? va-vb : vb-va;
  });
  return hand.slice(0, info.count).map(c=>c.id);
}
function applyPlay(state, seat, cardIds) {
  if (state.phase !== "playing") return { ok: false, reason: "まだ始まってないぽて" };
  if (state.turn !== seat) return { ok: false, reason: `${PLAYERS[state.turn].name}の番だぽて` };
  const hand = state.hands[seat];
  const cards = [];
  for (const id of cardIds) {
    const card = hand.find((c) => c.id === id && !cards.includes(c));
    if (!card) return { ok: false, reason: `手札にないカードだぽて: ${id}` };
    cards.push(card);
  }
  const check = canPlay(state, cards, seat);
  if (!check.ok) return check;

  state.hands[seat] = hand.filter((c) => !cards.includes(c));
  state.emptyPasses = 0;
  state.field = { cards, by: seat, rank: check.rank, count: cards.length };
  state.passed = [];
  pushLog(state, `${PLAYERS[seat].name}: ${cards.map(cardLabel).join(" ")}`);
  emit(state, "play", seat);

  if (cards.length >= 4) {
    state.revolution = !state.revolution;
    pushLog(state, state.revolution ? "革命だぽて🔥 強さが逆になったぽて！" : "革命返しだぽて🔥");
  }
  if (check.rank === "J") {
    state.elevenBack = !state.elevenBack;
    pushLog(state, state.elevenBack ? "11バックだぽて💦" : "11バック返しだぽて");
  }

  const finishedNow = state.hands[seat].length === 0;
  if (finishedNow) {
    state.rankings.push(seat);
    pushLog(state, `${PLAYERS[seat].name}あがりぽて🎉`);
    if (finishRoundIfNeeded(state)) return { ok: true };
  }

  if (check.rank === "8") {
    // 8-cut: field clears, same player leads again (or next if they finished).
    const cutCards = cards;
    clearField(state, seat, "8切りだぽて✨ 場が流れたぽて");
    emit(state, "eightCut", seat, { cards: cutCards });
    return { ok: true };
  }

  state.turn = nextActive(state, seat);
  return { ok: true };
}

function applyPass(state, seat) {
  if (state.phase !== "playing") return { ok: false, reason: "まだ始まってないぽて" };
  if (state.turn !== seat) return { ok: false, reason: `${PLAYERS[state.turn].name}の番だぽて` };
  if (!state.field) {
    // Leading with only a forbidden-finish set (8 / 2 / joker) left:
    // passing is the only move, so allow it and hand the lead on.
    if (enumeratePlays(state, seat).length) {
      return { ok: false, reason: "場に何もない時はパスできないぽて" };
    }
    pushLog(state, `${PLAYERS[seat].name}: パス（あがり禁止のカードだけだぽて🥹）`);
    emit(state, "pass", seat);
    state.emptyPasses = (state.emptyPasses || 0) + 1;
    if (state.emptyPasses >= activeSeats(state).length) {
      // Everyone left is stuck with forbidden-finish cards only: settle the
      // remaining ranks by fewest cards so the round can end.
      const rest = activeSeats(state).sort(
        (a, b) => state.hands[a].length - state.hands[b].length
      );
      state.rankings.push(...rest);
      state.phase = "finished";
      const titles = ["大富豪", "富豪", "貧民", "大貧民"];
      pushLog(
        state,
        "おわりぽて🎉 " + state.rankings.map((s, i) => `${titles[i]}:${PLAYERS[s].name}`).join(" / ")
      );
      emit(state, "finish", rest[0]);
      return { ok: true };
    }
    state.turn = nextActive(state, seat);
    return { ok: true };
  }
  if (!state.passed.includes(seat)) state.passed.push(seat);
  pushLog(state, `${PLAYERS[seat].name}: パス`);
  emit(state, "pass", seat);

  const others = activeSeats(state).filter((s) => s !== state.field.by);
  if (others.every((s) => state.passed.includes(s))) {
    clearField(state, state.field.by, "場が流れたぽて✨");
    return { ok: true };
  }
  state.turn = nextActive(state, seat);
  return { ok: true };
}

// --- Text input parsing (for AI seats / API) ---

const SUIT_WORDS = {
  "♠": "♠", s: "♠", spade: "♠", "スペード": "♠",
  "♥": "♥", h: "♥", heart: "♥", "ハート": "♥",
  "♦": "♦", d: "♦", diamond: "♦", "ダイヤ": "♦",
  "♣": "♣", c: "♣", club: "♣", "クラブ": "♣", "クローバー": "♣",
};
const RANK_WORDS = { "11": "J", "12": "Q", "13": "K", "1": "A", j: "J", q: "Q", k: "K", a: "A" };

function parsePlayText(hand, text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return { ok: false, reason: "空っぽだぽて" };
  if (/^(パス|pass|ぱす)$/i.test(trimmed)) return { ok: true, pass: true, cards: [] };

  const tokens = trimmed.split(/[\s,、]+/).filter(Boolean);
  const used = new Set();
  const cards = [];
  for (const raw of tokens) {
    const token = raw.trim();
    if (/^(ジョーカー|joker|jk|🃏)$/i.test(token)) {
      const joker = hand.find((c) => c.rank === "JOKER" && !used.has(c.id));
      if (!joker) return { ok: false, reason: "ジョーカーを持ってないぽて" };
      used.add(joker.id);
      cards.push(joker);
      continue;
    }
    const m = token.match(/^(♠|♥|♦|♣|スペード|ハート|ダイヤ|クラブ|クローバー|[shdc])?\s*(10|[3-9]|11|12|13|1|2|[jqka])$/i);
    if (!m) return { ok: false, reason: `読み取れないぽて: ${token}（例: ♠7 ♥7 / パス）` };
    const suit = m[1] ? SUIT_WORDS[m[1].toLowerCase()] : null;
    const rank = RANK_WORDS[m[2].toLowerCase()] || m[2].toUpperCase();
    const card = hand.find(
      (c) => c.rank === rank && (!suit || c.suit === suit) && !used.has(c.id)
    );
    if (!card) return { ok: false, reason: `手札にないぽて: ${token}` };
    used.add(card.id);
    cards.push(card);
  }
  return { ok: true, pass: false, cards };
}

// --- Omakase (auto-play for absent seats) ---

function enumeratePlays(state, seat) {
  const hand = state.hands[seat];
  const joker = hand.find((c) => c.rank === "JOKER");
  const groups = new Map();
  for (const card of hand) {
    if (card.rank === "JOKER") continue;
    if (!groups.has(card.rank)) groups.set(card.rank, []);
    groups.get(card.rank).push(card);
  }
  const options = [];
  for (const group of groups.values()) {
    for (let n = 1; n <= group.length; n++) {
      options.push(group.slice(0, n));
      if (joker && n < 4) options.push([...group.slice(0, n), joker]);
    }
  }
  if (joker) options.push([joker]);
  return options.filter((cards) => canPlay(state, cards, seat).ok);
}

function playCost(state, cards) {
  // Lower is "cheaper" to spend. Prefer shedding low cards in bigger sets,
  // keep 2s and the joker when possible.
  const rank = setRank(cards);
  const value = rank === "JOKER" ? 30 : isReversed(state) ? 12 - RANK_VALUE[rank] : RANK_VALUE[rank];
  const jokerPenalty = cards.some((c) => c.rank === "JOKER") && rank !== "JOKER" ? 6 : 0;
  return value * 2 - cards.length * 1.5 + jokerPenalty;
}

function chooseOmakaseMove(state, seat) {
  const options = enumeratePlays(state, seat);
  if (!options.length) return { pass: true };
  options.sort((a, b) => playCost(state, a) - playCost(state, b));
  // When following, don't waste a 2/joker on a weak field unless it's the endgame.
  if (state.field && state.hands[seat].length > 3) {
    const rank = setRank(options[0]);
    const fieldRank = state.field.rank;
    const expensive = rank === "JOKER" || (!isReversed(state) && rank === "2");
    const weakField = fieldRank !== "JOKER" && RANK_VALUE[fieldRank] <= RANK_VALUE["9"];
    if (expensive && weakField) return { pass: true };
  }
  return { pass: false, cardIds: options[0].map((c) => c.id) };
}

// --- Personalized views ---

function publicState(state, seat) {
  const titles = ["大富豪", "富豪", "貧民", "大貧民"];
  return {
    room: state.room,
    phase: state.phase,
    round: state.round,
    you: seat,
    yourName: PLAYERS[seat].name,
    yourType: PLAYERS[seat].type,
    myHand: state.hands[seat],
    myHandText: sortHand([...state.hands[seat]]).map(cardLabel).join(" "),
    seats: state.seats.map((s, i) => ({
      name: s.name,
      type: s.type,
      claimed: Boolean(s.token),
      connected: s.connected,
      handCount: state.hands[i].length,
      finished: state.rankings.includes(i),
      rankTitle: state.rankings.includes(i) ? titles[state.rankings.indexOf(i)] : null,
    })),
    field: state.field
      ? { cards: state.field.cards, by: state.field.by, byName: PLAYERS[state.field.by].name }
      : null,
    turn: state.turn,
    turnName: PLAYERS[state.turn].name,
    yourTurn: state.phase === "playing" && state.turn === seat,
    revolution: state.revolution,
    elevenBack: state.elevenBack,
    reversed: isReversed(state),
    rankings: state.rankings.map((s, i) => ({ name: PLAYERS[s].name, title: titles[i] })),
    exchange: exchangeInfo(state, seat),
    log: state.log.slice(-80),
    chat: state.chat.slice(-30),
    lastEvent: state.lastEvent, events: state.events || [],
  };
}

function textState(state, seat) {
  const view = publicState(state, seat);
  const lines = [
    `大富豪 第${view.round}回戦 / ${view.phase === "playing" ? "対戦中" : view.phase === "exchange" ? "カード交換中" : view.phase === "finished" ? "終了" : "開始待ち"}`,
    `あなた: ${view.yourName}`,
    `手札(${view.myHand.length}枚): ${view.myHandText || "なし"}`,
    `場: ${view.field ? view.field.cards.map(cardLabel).join(" ") + `（${view.field.byName}）` : "なし"}`,
    `番: ${view.turnName}${view.yourTurn ? " ← あなたの番ぽて！" : ""}`,
    `状態: ${view.revolution ? "革命中 " : ""}${view.elevenBack ? "11バック中 " : ""}${view.reversed ? "（弱いカードが強い）" : "（通常）"}`,
    "席: " +
      view.seats
        .map((s) => `${s.name} ${s.handCount}枚${s.claimed ? "" : "（おまかせ）"}${s.rankTitle ? " " + s.rankTitle : ""}`)
        .join(" / "),
  ];
  if (view.rankings.length) {
    lines.push("順位: " + view.rankings.map((r) => `${r.title}:${r.name}`).join(" / "));
  }
  const recent = view.log.slice(-6).map((l) => l.text);
  if (recent.length) lines.push("直近:\n" + recent.join("\n"));
  if (view.exchange) lines.push(view.exchange.done ? "交換するカードは選んだぽて💕 みんなを待ってるぽて" : `カード交換: ${view.exchange.partnerName}と${view.exchange.count}枚交換だぽて。好きなカードを${view.exchange.count}枚選んで「交換 ♠7 ♥7」のように送ってねぽて`);
  lines.push('出す時は「♠7 ♥7」のように、パスは「パス」と送ってねぽて');
  return lines.join("\n");
}

// The single browser page. Humans tap cards; AI seats use a text box.
// Layout is a simple vertical stack so text never overlaps on mobile.
const PAGE_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>同じ卓の大富豪ぽて🍟</title>
<style>
  * { box-sizing: border-box; }
  body { margin:0; font-family:-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;
         background:#14532d; color:#fff7ed; }
  main { max-width:640px; margin:0 auto; padding:12px 12px 96px; }
  h1 { font-size:20px; text-align:center; margin:8px 0 4px; }
  .sub { text-align:center; font-size:12px; opacity:.85; margin-bottom:12px; }
  .card-box { background:rgba(0,0,0,.25); border:1px solid rgba(255,255,255,.25);
              border-radius:14px; padding:12px; margin-bottom:12px; }
  .name-grid { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
  button { font:inherit; cursor:pointer; border-radius:12px; border:1px solid rgba(255,255,255,.35);
           background:#166534; color:#fff7ed; padding:12px; font-weight:700; }
  button:disabled { opacity:.45; cursor:default; }
  button.primary { background:#ea580c; border-color:#fdba74; }
  .seats { display:grid; grid-template-columns:repeat(3,1fr); gap:8px; }
  .seat { background:rgba(0,0,0,.25); border:1px solid rgba(255,255,255,.2);
          border-radius:12px; padding:8px 4px; text-align:center; font-size:12px; line-height:1.5; }
  .seat.turn { outline:3px solid #facc15; }
  .seat .nm { font-size:14px; font-weight:800; }
  .field { text-align:center; min-height:118px; }
  .field-cards { display:flex; justify-content:center; gap:8px; flex-wrap:wrap; margin:8px 0; }
  .pcard { width:58px; height:82px; background:#fff; color:#111; border-radius:9px;
           display:flex; flex-direction:column; align-items:center; justify-content:center;
           font-size:24px; font-weight:800; box-shadow:0 2px 6px rgba(0,0,0,.4); }
  .pcard.red { color:#dc2626; }
  .pcard small { font-size:18px; line-height:1; }
  .cut-effect { position:relative; text-align:center; font-size:28px; font-weight:900; color:#facc15; text-shadow:0 2px 0 #b45309; margin:6px 0; }
  .cut-effect.pop { animation:cutpop .45s ease-out 1; }
  @keyframes cutpop { 0%{transform:scale(.6) rotate(-4deg);opacity:0} 60%{transform:scale(1.15) rotate(2deg);opacity:1} 100%{transform:scale(1)} }
  .banner { background:#facc15; color:#422006; font-weight:800; text-align:center;
            border-radius:999px; padding:8px 10px; margin-top:8px; }
  .hand { display:flex; flex-wrap:wrap; gap:8px; }
  .hcard { width:54px; height:78px; background:#fff; color:#111; border:3px solid transparent;
           border-radius:9px; display:flex; flex-direction:column; align-items:center; justify-content:center;
           font-size:22px; font-weight:800; padding:0; }
  .hcard.red { color:#dc2626; }
  .hcard.sel { border-color:#facc15; transform:translateY(-8px); background:#fef9c3; }
  .hcard small { font-size:17px; line-height:1; }
  .hand-text { font-size:20px; line-height:1.8; word-break:break-all; background:rgba(0,0,0,.3);
               border-radius:10px; padding:10px; }
  .row { display:flex; gap:8px; }
  .row > * { flex:1; }
  input[type=text] { font:inherit; width:100%; padding:12px; border-radius:12px;
                     border:1px solid rgba(255,255,255,.35); background:rgba(0,0,0,.3); color:#fff7ed; }
  .log { max-height:150px; overflow-y:auto; font-size:13px; line-height:1.7; }
  .log div { border-bottom:1px dashed rgba(255,255,255,.15); padding:2px 0; }
  .actions { position:fixed; left:0; right:0; bottom:0; background:rgba(20,83,45,.96);
             padding:10px 12px calc(10px + env(safe-area-inset-bottom)); }
  .actions .inner { max-width:640px; margin:0 auto; display:flex; gap:8px; }
  .actions button { flex:1; font-size:17px; }
  .small { font-size:12px; opacity:.85; }
  .hidden { display:none !important; }
  #toast { position:fixed; top:12px; left:50%; transform:translateX(-50%); z-index:9;
           background:#7f1d1d; color:#fff; padding:10px 16px; border-radius:999px;
           font-weight:700; display:none; max-width:92vw; text-align:center; }
</style>
</head>
<body>
<main>
  <h1>🍟 同じ卓の大富豪ぽて</h1>
  <div class="sub">人間はカードをタップ、ぽててとミュウは文字で出すぽて💕</div>

  <section id="lobby" class="card-box">
    <p style="margin-top:0;font-weight:800">名前を選んで席に座ってねぽて</p>
    <div class="name-grid" id="nameGrid"></div>
    <p class="small">まだ来てない席は「おまかせ」で自動で進むぽて。本人が入ると本人の席になるぽて。</p>
  </section>

  <section id="table" class="hidden">
    <div class="card-box">
      <div class="row" style="align-items:center">
        <div id="mySeat" style="font-weight:800"></div>
        <button id="leaveBtn" style="flex:0 0 auto;padding:8px 12px">席を立つ</button>
        <button id="soundBtn" style="flex:0 0 auto;padding:8px 12px">🔊 シュッ</button>
      </div>
      <div class="seats" id="seats" style="margin-top:10px"></div>
    </div>

    <div class="card-box field">
      <div class="small">場のカード</div>
      <div class="field-cards" id="fieldCards"></div>
      <div id="fieldInfo" class="small"></div>
      <div id="banner" class="banner hidden"></div>
    </div>

    <div class="card-box">
      <div id="handTitle" style="font-weight:800;margin-bottom:8px"></div>
      <div id="handCards" class="hand"></div>
      <div id="handTextWrap" class="hidden">
        <div id="handText" class="hand-text"></div>
        <div class="row" style="margin-top:10px">
          <input type="text" id="playText" placeholder="例: ♠7 ♥7 ／ パス" autocomplete="off">
          <button id="playTextBtn" class="primary" style="flex:0 0 110px">文字で出す</button>
        </div>
      </div>
    </div>

    <div class="card-box">
      <div style="font-weight:800;margin-bottom:6px">💬 卓の実況・ひとこと</div>
      <div class="log" id="log"></div>
      <div class="row" style="margin-top:10px">
        <input type="text" id="chatText" placeholder="ひとこと言うぽて" autocomplete="off">
        <button id="chatBtn" style="flex:0 0 90px">言う</button>
      </div>
    </div>

    <div class="card-box">
      <div class="row">
        <button id="startBtn" class="primary">配って始めるぽて</button>
        <button id="resetBtn">卓をリセット</button>
      </div>
      <p class="small">ルール: 縛り・階段なし／11バック・8切り・革命・ジョーカー・♠3返し ありぽて。8・2・ジョーカーあがり禁止、11あがりOKぽて。</p>
    </div>
  </section>
</main>

<div class="actions hidden" id="actions">
  <div class="inner">
    <button id="playBtn" class="primary">出す！</button>
    <button id="passBtn">パス</button>
  </div>
</div>
<div id="toast"></div>

<script>
const NAMES = ["ともちゃん","まさくん","ぽてて","ミュウ"];
const room = new URLSearchParams(location.search).get("room") || "main";
let me = null;        // { name, token }
let pollTimer = null;
let state = null;
let selected = new Set();
let lastEventId = 0;
let cutUntil = 0; let cutCards = []; let cutEventId = 0; let cutAnimatedId = 0;
let soundOn = localStorage.getItem("daifugo-sound") !== "off";
let audioCtx = null;

const $ = (id) => document.getElementById(id);
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.style.display = "block";
  clearTimeout(t._timer); t._timer = setTimeout(() => t.style.display = "none", 2600);
}

// --- Card play SE: a short filtered-noise "シュッ" ---
document.addEventListener("pointerdown", () => { try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); if (audioCtx.state === "suspended") audioCtx.resume(); } catch(e){} }, { passive: true });
function playShu() {
  if (!soundOn) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const dur = 0.16;
    const buffer = audioCtx.createBuffer(1, audioCtx.sampleRate * dur, audioCtx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      const p = i / data.length;
      data[i] = (Math.random() * 2 - 1) * Math.sin(Math.PI * p) * (1 - p * 0.4);
    }
    const src = audioCtx.createBufferSource(); src.buffer = buffer;
    const filter = audioCtx.createBiquadFilter(); filter.type = "bandpass"; filter.Q.value = 1.1;
    filter.frequency.setValueAtTime(3200, audioCtx.currentTime);
    filter.frequency.exponentialRampToValueAtTime(900, audioCtx.currentTime + dur);
    const gain = audioCtx.createGain(); gain.gain.value = 0.5;
    src.connect(filter).connect(gain).connect(audioCtx.destination);
    src.start();
  } catch (e) { /* sound is optional */ }
}

function cardEl(card, cls) {
  const el = document.createElement(cls === "hcard" ? "button" : "div");
  el.className = cls + ((card.suit === "♥" || card.suit === "♦") ? " red" : "");
  if (card.rank === "JOKER") el.innerHTML = "🃏<small>JK</small>";
  else el.innerHTML = card.rank + "<small>" + card.suit + "</small>";
  return el;
}

async function claim(name) {
  const key = "daifugo-" + room + "-" + name;
  const saved = localStorage.getItem(key);
  const res = await fetch("/api/claim?room=" + encodeURIComponent(room), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, token: saved || undefined }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { toast(data.error || "席に入れなかったぽて💦"); return; }
  me = { name, token: data.token };
  localStorage.setItem(key, data.token);
  $("lobby").classList.add("hidden");
  $("table").classList.remove("hidden");
  $("actions").classList.remove("hidden");
  if (data.state) { state = data.state; render(); }
  connect();
}

// HTTP polling (no WebSocket): fetch state about once a second.
// The server lazily advances omakase seats on each state fetch.
async function poll() {
  if (!me) return;
  try {
    const res = await fetch("/api/state?room=" + encodeURIComponent(room) +
      "&name=" + encodeURIComponent(me.name) + "&token=" + encodeURIComponent(me.token));
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.state) { state = data.state; render(); }
  } catch (e) { /* next poll retries */ }
}
function connect() {
  clearInterval(pollTimer);
  poll();
  pollTimer = setInterval(poll, 1200);
}

async function send(obj) {
  if (!me) return;
  try {
    const res = await fetch("/api/action?room=" + encodeURIComponent(room), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: me.name, token: me.token, action: obj }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { toast(data.error || "できなかったぽて💦"); poll(); return; }
    if (data.state) { state = data.state; render(); }
  } catch (e) { toast("つながらなかったぽて💦 ちょっと待ってね"); }
}

function render() {
  if (!state) return;
  const evs = (state.events && state.events.length ? state.events : (state.lastEvent ? [state.lastEvent] : []));
  for (const ev of evs) {
    if (ev.id > lastEventId) {
      if (ev.kind === "play" || ev.kind === "eightCut") playShu();
      if (ev.kind === "eightCut" && ev.id !== cutEventId) { cutEventId = ev.id; cutCards = ev.cards || []; cutUntil = Date.now() + 2500; setTimeout(() => { cutCards = []; render(); }, 2550); }
      lastEventId = ev.id;
    }
  }
  const recentCut = [...evs].reverse().find((e) => e.kind === "eightCut" && e.t && Date.now() - e.t < 3000);
  if (recentCut && !cutCards.length) { cutEventId = recentCut.id; cutCards = recentCut.cards || []; cutUntil = recentCut.t + 2500; }
  $("mySeat").textContent = me.name + "の席" + (state.round ? "／第" + state.round + "回戦" : "");
  $("soundBtn").textContent = soundOn ? "🔊 シュッ" : "🔇 シュッ";

  const seats = $("seats"); seats.innerHTML = "";
  state.seats.forEach((s, i) => {
    if (i === state.you) return;
    const div = document.createElement("div");
    div.className = "seat" + (state.turn === i && state.phase === "playing" ? " turn" : "");
    div.innerHTML = '<div class="nm"></div><div></div><div></div>';
    div.children[0].textContent = s.name;
    div.children[1].textContent = "手札 " + s.handCount + "枚";
    div.children[2].textContent = s.rankTitle || (s.claimed ? (s.connected ? "参加中" : "離席中") : "おまかせ中");
    seats.appendChild(div);
  });

  const fc = $("fieldCards"); fc.innerHTML = "";
  if (Date.now() < cutUntil && cutCards.length) {
    cutCards.forEach((c) => fc.appendChild(cardEl(c, "pcard")));
    const fx = document.createElement("div"); fx.className = "cut-effect" + (cutAnimatedId !== cutEventId ? " pop" : ""); cutAnimatedId = cutEventId; fx.textContent = "8切りだぽてっ🍟";
    fc.appendChild(fx);
  }
  else if (state.field) state.field.cards.forEach((c) => fc.appendChild(cardEl(c, "pcard")));
  else fc.innerHTML = '<div class="small" style="padding:28px 0">まだ出てないぽて</div>';
  $("fieldInfo").textContent =
    (state.field ? state.field.byName + "が出したカード　" : "") +
    (state.revolution ? "🔥革命中　" : "") + (state.elevenBack ? "11バック中　" : "") +
    (state.reversed ? "弱いカードが強いぽて" : "");

  const banner = $("banner");
  if (state.phase === "lobby") { banner.textContent = "「配って始めるぽて」を押してね💕"; banner.classList.remove("hidden"); }
  else if (state.phase === "finished") {
    banner.textContent = state.rankings.map((r) => r.title + ":" + r.name).join(" / ");
    banner.classList.remove("hidden");
  } else if (state.yourTurn) { banner.textContent = "あなたの番だぽて！"; banner.classList.remove("hidden"); }
  else { banner.textContent = state.turnName + "の番だぽて"; banner.classList.remove("hidden"); }

  const isAI = state.yourType === "ai";
  $("handTitle").textContent = "あなたの手札（" + state.myHand.length + "枚）" + (isAI ? "・文字で出すぽて" : "・タップで選ぶぽて");
  $("handCards").classList.toggle("hidden", isAI);
  $("handTextWrap").classList.toggle("hidden", !isAI);
  if (isAI) {
    $("handText").textContent = state.myHandText || "なしぽて";
  } else {
    const hand = $("handCards"); hand.innerHTML = "";
    const ids = new Set(state.myHand.map((c) => c.id));
    selected = new Set([...selected].filter((id) => ids.has(id)));
    state.myHand.forEach((card) => {
      const el = cardEl(card, "hcard");
      if (selected.has(card.id)) el.classList.add("sel");
      el.onclick = () => {
        selected.has(card.id) ? selected.delete(card.id) : selected.add(card.id);
        render();
      };
      hand.appendChild(el);
    });
  }

  const log = $("log");
  const lines = [
    ...state.log.map((l) => ({ t: l.t, text: l.text })),
    ...state.chat.map((c) => ({ t: c.t, text: "💬 " + c.name + ": " + c.text })),
  ].sort((a, b) => a.t - b.t).slice(-80);
  const key = lines.length + ":" + (lines.length ? lines[lines.length-1].t + lines[lines.length-1].text : "");
  if (log.dataset.key !== key) {
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    const prevTop = log.scrollTop;
    log.innerHTML = "";
    lines.forEach((l) => { const d = document.createElement("div"); d.textContent = l.text; log.appendChild(d); });
    log.dataset.key = key;
    log.scrollTop = nearBottom ? log.scrollHeight : prevTop;
  }

  $("playBtn").disabled = isAI ? true : !(state.yourTurn || (state.phase === "exchange" && state.exchange && !state.exchange.done));
  $("playBtn").textContent = state.phase === "exchange" ? "交換する！" : "出す！";
  $("passBtn").disabled = !state.yourTurn || !state.field;
  $("playTextBtn").disabled = !(state.yourTurn || (state.phase === "exchange" && state.exchange && !state.exchange.done));
  $("startBtn").textContent = state.phase === "playing" ? "配り直して始めるぽて" : "配って始めるぽて";
}

NAMES.forEach((name) => {
  const b = document.createElement("button");
  b.textContent = name;
  b.onclick = () => claim(name);
  $("nameGrid").appendChild(b);
});
$("playBtn").onclick = () => {
  if (!selected.size) { toast("カードを選んでねぽて👆"); return; }
  if (state && state.phase === "exchange") send({ type: "exchange", cardIds: [...selected] });
  else send({ type: "play", cardIds: [...selected] });
  selected.clear();
};
$("passBtn").onclick = () => { selected.clear(); send({ type: "pass" }); };
$("playTextBtn").onclick = () => {
  const text = $("playText").value.trim();
  if (!text) return;
  send({ type: "playText", text });
  $("playText").value = "";
};
$("playText").addEventListener("keydown", (e) => { if (e.key === "Enter") $("playTextBtn").click(); });
$("chatBtn").onclick = () => {
  const text = $("chatText").value.trim();
  if (!text) return;
  send({ type: "chat", text });
  $("chatText").value = "";
};
$("chatText").addEventListener("keydown", (e) => { if (e.key === "Enter") $("chatBtn").click(); });
$("startBtn").onclick = () => { selected.clear(); send({ type: "start" }); };
$("resetBtn").onclick = () => { if (confirm("卓をリセットするぽて？")) send({ type: "reset" }); };
$("leaveBtn").onclick = async () => {
  await fetch("/api/release?room=" + encodeURIComponent(room), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(me),
  }).catch(() => {});
  localStorage.removeItem("daifugo-" + room + "-" + me.name);
  me = null; state = null;
  clearInterval(pollTimer);
  $("table").classList.add("hidden");
  $("actions").classList.add("hidden");
  $("lobby").classList.remove("hidden");
};
$("soundBtn").onclick = () => {
  soundOn = !soundOn;
  localStorage.setItem("daifugo-sound", soundOn ? "on" : "off");
  if (soundOn) playShu();
  render();
};
document.addEventListener("pointerdown", () => { if (audioCtx && audioCtx.state === "suspended") audioCtx.resume(); }, { once: true });
</script>
</body>
</html>
`;

// Cloudflare Worker + Workers KV (no Durable Objects).
//
// Deployable from the Cloudflare dashboard editor: paste dist/worker-kv.js,
// create a KV namespace and bind it as GAME_KV. One KV key per room
// ("room:<room>") holds the whole table as JSON, so every browser / API
// client that opens the same room shares it. The page polls HTTP instead of
// WebSocket. Humans tap cards; AI seats (ぽてて / ミュウ) get their hand as
// text and can play by text in the page or via the HTTP API:
//
//   POST /api/claim  { name }                 -> { token }
//   GET  /api/state?name=ぽてて&token=...       -> JSON (add &format=text for plain text)
//   POST /api/play   { name, token, text }    -> text like "♠7 ♥7" or "パス"
//   POST /api/start  { name, token }
//   POST /api/chat   { name, token, text }
//   POST /api/release { name, token }
//
// Absent seats are played by "omakase" auto-play, lazily: whenever state is
// fetched (page poll or API), if the current seat is absent and its turn has
// been waiting long enough, one omakase move is applied and saved. KV is
// eventually consistent and has no compare-and-swap, so simultaneous writes
// are last-write-wins; for a 4-person friendly table that is acceptable.


const OMAKASE_DELAY_MS = 1200; // unclaimed seat: move after this long
const ABSENT_GRACE_MS = 60_000; // claimed but not polling: wait this long first
const CLAIM_HOLD_MS = 10 * 60_000; // a claimed seat cannot be re-claimed by others for this long
const LAST_SEEN_WRITE_MS = 15_000; // throttle KV writes for lastSeen (free tier write limit)
const CONNECTED_MS = 10_000; // seen within this window counts as connected

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "cache-control": "no-store",
    },
  });
}

function seatIndex(name) {
  return PLAYERS.findIndex((p) => p.name === String(name || "").trim());
}

function refreshConnected(state, now = Date.now()) {
  state.seats.forEach((s) => {
    s.connected = Boolean(s.token && s.lastSeen && now - s.lastSeen < CONNECTED_MS);
  });
}

// Track when the current turn began, so lazy omakase knows how long the
// absent seat has been waiting. Call after every mutation.
function stampTurn(state) {
  // Every play/pass/start begins a fresh waiting period for the next seat,
  // even when an 8-cut keeps the turn with the same (absent) seat.
  state.turnSince = state.phase === "playing" ? Date.now() : null;
}

async function loadState(env, room) {
  const saved = await env.GAME_KV.get("room:" + room, { type: "json", cacheTtl: 30 });
  const state = saved || createGame(room);
  if (!("turnSince" in state)) state.turnSince = null;
  refreshConnected(state);
  return state;
}

async function saveState(env, state) {
  refreshConnected(state);
  await env.GAME_KV.put("room:" + state.room, JSON.stringify(state));
}

function claim(state, name, token) {
  const seat = seatIndex(name);
  if (seat < 0) {
    return { error: `名前は ${PLAYERS.map((p) => p.name).join(" / ")} のどれかだぽて`, status: 400 };
  }
  const s = state.seats[seat];
  const now = Date.now();
  if (s.token && token === s.token) {
    s.lastSeen = now;
    return { seat, token: s.token };
  }
  refreshConnected(state, now);
  if (s.token && (s.connected || now - (s.lastSeen || 0) < CLAIM_HOLD_MS)) {
    return { error: `${s.name}の席は今使われてるぽて💦`, status: 409 };
  }
  s.token = crypto.randomUUID();
  s.claimedAt = now;
  s.lastSeen = now;
  return { seat, token: s.token };
}

function auth(state, name, token) {
  const seat = seatIndex(name);
  if (seat < 0) return { error: "名前が分からないぽて", status: 400 };
  const s = state.seats[seat];
  if (!s.token || token !== s.token) {
    return { error: "先に /api/claim で席に入ってねぽて", status: 401 };
  }
  return { seat };
}

// Returns true if lastSeen was stale enough to be worth a KV write.
function touch(state, seat) {
  const now = Date.now();
  const s = state.seats[seat];
  const stale = now - (s.lastSeen || 0) >= LAST_SEEN_WRITE_MS;
  s.lastSeen = now;
  return stale;
}

function doPlayText(state, seat, text) {
  if (state.phase === "exchange") {
    const parsed = parsePlayText(state.hands[seat], String(text||"").replace(/^交換\s*/,""));
    if (!parsed.ok) return parsed;
    return applyExchange(state, seat, parsed.cards.map(c=>c.id));
  }
  const parsed = parsePlayText(state.hands[seat], text);
  if (!parsed.ok) return parsed;
  if (parsed.pass) return applyPass(state, seat);
  return applyPlay(state, seat, parsed.cards.map((c) => c.id));
}

function handleAction(state, seat, msg) {
  switch (msg.type) {
    case "play":
      return applyPlay(state, seat, Array.isArray(msg.cardIds) ? msg.cardIds : []);
    case "playText":
      return doPlayText(state, seat, msg.text);
    case "pass":
      return applyPass(state, seat);
    case "exchange": {
      if (Array.isArray(msg.cardIds)) return applyExchange(state, seat, msg.cardIds);
      const parsed = parsePlayText(state.hands[seat], String(msg.text||"").replace(/^交換\s*/,""));
      if (!parsed.ok) return parsed;
      return applyExchange(state, seat, parsed.cards.map(c=>c.id));
    }
    case "start":
      startRound(state);
      return { ok: true };
    case "chat": {
      const text = String(msg.text || "").trim().slice(0, 200);
      if (!text) return { ok: false, reason: "空っぽだぽて" };
      state.chat.push({ t: Date.now(), name: PLAYERS[seat].name, text });
      if (state.chat.length > 80) state.chat = state.chat.slice(-80);
      return { ok: true };
    }
    case "reset": {
      const seats = state.seats;
      const room = state.room;
      const fresh = createGame(room);
      fresh.seats = seats;
      Object.assign(state, fresh);
      state.turnSince = null;
      return { ok: true };
    }
    default:
      return { ok: false, reason: "分からない操作だぽて" };
  }
}

// Lazy omakase: if the current seat is absent and has waited long enough,
// apply one auto move. Returns true if the state changed.
function maybeOmakase(state, now = Date.now()) {
  if (state.phase === "exchange") {
    let changed=false;
    for (let seat=0; seat<4; seat++) {
      const s=state.seats[seat];
      if (!s.token || now-(s.lastSeen||0)>=ABSENT_GRACE_MS) {
        const ids=chooseOmakaseExchange(state,seat);
        if (ids) { applyExchange(state,seat,ids); changed=true; }
      }
    }
    if (changed) stampTurn(state);
    return changed;
  }
  if (state.phase !== "playing") return false;
  const seat = state.turn;
  const s = state.seats[seat];
  const turnSince = state.turnSince || now;
  let absent = false;
  if (!s.token) absent = now - turnSince >= OMAKASE_DELAY_MS;
  else if (now - (s.lastSeen || 0) >= ABSENT_GRACE_MS) {
    absent = now - turnSince >= OMAKASE_DELAY_MS;
  }
  if (!absent) {
    if (!state.turnSince) state.turnSince = now;
    return false;
  }
  const move = chooseOmakaseMove(state, seat);
  const result = move.pass
    ? applyPass(state, seat)
    : applyPlay(state, seat, move.cardIds);
  if (!result.ok) applyPass(state, seat); // never stall
  stampTurn(state);
  return true;
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/" || path === "/index.html") {
    return new Response(PAGE_HTML, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (!path.startsWith("/api/")) return new Response("not found", { status: 404 });
  if (request.method === "OPTIONS") return json({ ok: true });
  if (!env.GAME_KV) {
    return json({ error: "GAME_KV バインディングが未設定だぽて💦" }, 500);
  }

  const room = (url.searchParams.get("room") || "main").slice(0, 64);
  const state = await loadState(env, room);
  const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
  const name = body.name || url.searchParams.get("name");
  const token = body.token || url.searchParams.get("token");

  if (path === "/api/claim") {
    const result = claim(state, name, token);
    if (result.error) return json({ error: result.error }, result.status);
    maybeOmakase(state);
    await saveState(env, state);
    return json({
      ok: true,
      name: PLAYERS[result.seat].name,
      type: PLAYERS[result.seat].type,
      token: result.token,
      state: publicState(state, result.seat),
      stateText: textState(state, result.seat),
    });
  }

  const authed = auth(state, name, token);
  if (authed.error) return json({ error: authed.error }, authed.status);
  const seat = authed.seat;
  const lastSeenStale = touch(state, seat);

  if (path === "/api/state") {
    const changed = maybeOmakase(state);
    if (changed || lastSeenStale) await saveState(env, state);
    else refreshConnected(state);
    if (url.searchParams.get("format") === "text") {
      return new Response(textState(state, seat), {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "no-store",
        },
      });
    }
    return json({
      ok: true,
      state: publicState(state, seat),
      stateText: textState(state, seat),
    });
  }

  if (path === "/api/release") {
    state.seats[seat].token = null;
    state.seats[seat].claimedAt = null;
    state.seats[seat].connected = false;
    maybeOmakase(state);
    await saveState(env, state);
    return json({ ok: true });
  }

  const actionByPath = {
    "/api/play": { type: "playText", text: body.text },
    "/api/pass": { type: "pass" },
    "/api/start": { type: "start" },
    "/api/chat": { type: "chat", text: body.text },
    "/api/exchange": { type: "exchange", text: body.text, cardIds: body.cardIds },
    "/api/reset": { type: "reset" },
    "/api/action": body.action || {},
  };
  const action = actionByPath[path];
  if (!action) return json({ error: "not found" }, 404);

  const result = handleAction(state, seat, action);
  if (!result.ok) {
    if (lastSeenStale) await saveState(env, state);
    return json(
      { ok: false, error: result.reason, stateText: textState(state, seat) },
      400
    );
  }
  if (action.type !== "chat") stampTurn(state);
  await saveState(env, state);
  return json({
    ok: true,
    state: publicState(state, seat),
    stateText: textState(state, seat),
  });
}


export class GameRoom {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async fetch(request) {
    const url = new URL(request.url);
    const room = (url.searchParams.get("room") || "main").slice(0, 64);
    const saved = await this.ctx.storage.get("state");
    const store = new Map();
    if (saved) store.set("room:" + room, saved);
    const self = this;
    const env = { GAME_KV: {
      async get(key, type) { const v = store.get(key); if (v === undefined) return null; return (type === "json" || type?.type === "json") ? JSON.parse(v) : v; },
      async put(key, value) { store.set(key, value); await self.ctx.storage.put("state", value); },
    }};
    return handleRequest(request, env);
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return handleRequest(request, env);
    const room = (url.searchParams.get("room") || "main").slice(0, 64);
    const stub = env.GAME_ROOM.get(env.GAME_ROOM.idFromName(room));
    return stub.fetch(request);
  },
};
