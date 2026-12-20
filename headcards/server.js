// Authoritative game server: rooms, rules, validation, scoring. Serves the web client too.
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');

const SUITS = ['S', 'H', 'D', 'C'];
const suit = c => c[0], rank = c => +c.slice(1);
const rooms = new Map();
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const newCode = () => { let c; do c = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.random() * 24 | 0]).join(''); while (rooms.has(c)); return c; };
const sortHand = h => h.sort((a, b) => SUITS.indexOf(suit(a)) - SUITS.indexOf(suit(b)) || rank(b) - rank(a));

// Turn order is table index 0..N-1. For 4 players the table is [seat1, seat2, seat4, seat3]
// (clockwise round the square), so teams are index % 2 -> {seat1, seat4} and {seat2, seat3}.
const owner = (r, i) => r.size === 4 ? i % 2 : i;
const nOwners = r => r.size === 4 ? 2 : r.size;

function startMatch(r) {
  const N = r.size;
  r.hider = r.prevHider == null ? Math.random() * N | 0 : (r.prevHider + 1) % N;
  r.starter = (r.hider - 1 + N) % N;               // the player before the hider starts
  const deck = [];
  for (const s of SUITS) for (let k = (N === 3 ? 3 : 2); k <= 14; k++) deck.push(s + k);
  shuffle(deck);
  const per = deck.length / N;
  r.players.forEach((p, i) => { p.hand = deck.slice(i * per, (i + 1) * per); });
  const h = r.players[r.hider].hand;
  r.hidden = h.splice(Math.random() * h.length | 0, 1)[0];
  r.seq = r.seq || 0; r.won = []; r.revealEv = null; r.head = null; r.plays = []; r.lead = null; r.last = null; r.handsPlayed = 0; r.result = null;
  r.tens = Array(nOwners(r)).fill(0); r.hands = Array(nOwners(r)).fill(0);
  r.log = ['New match. One card has been hidden.'];
  r.phase = 'play'; r.turn = r.starter;
  beginTurn(r);
}

function reveal(r) {
  r.head = suit(r.hidden);
  r.players[r.hider].hand.push(r.hidden);
  r.log.push(`${r.players[r.turn].name} had no card to follow. Head revealed: ${r.hidden} (returned to ${r.players[r.hider].name}).`);
  r.revealEv = { n: ++r.seq, card: r.hidden, by: r.turn, to: r.hider };
  r.hidden = null;
}

// The reveal happens only when the player who can't follow suit reaches their own turn.
function beginTurn(r) {
  const p = r.players[r.turn];
  if (r.hidden && (r.plays.length ? !p.hand.some(c => suit(c) === r.lead) : p.hand.length === 0)) reveal(r);
}

function legal(r, i) {
  const hand = r.players[i].hand;
  if (!r.plays.length) return hand;
  const follow = hand.filter(c => suit(c) === r.lead);
  return follow.length ? follow : hand;
}

function play(r, i, card) {
  if (r.phase !== 'play' || r.turn !== i || !legal(r, i).includes(card)) return 'Not a legal move.';
  const hand = r.players[i].hand;
  hand.splice(hand.indexOf(card), 1);
  if (!r.plays.length) r.lead = suit(card);
  r.plays.push({ p: i, card });
  if (r.plays.length < r.size) { r.turn = (r.turn + 1) % r.size; beginTurn(r); return; }
  // resolve: head > led suit > waste
  const val = c => suit(c) === r.head ? 200 + rank(c) : suit(c) === r.lead ? 100 + rank(c) : 0;
  const win = r.plays.reduce((b, x) => val(x.card) > val(b.card) ? x : b);
  const o = owner(r, win.p);
  r.hands[o]++; r.tens[o] += r.plays.filter(x => rank(x.card) === 10).length;
  r.last = { n: ++r.seq, plays: r.plays, winner: win.p };
  r.won.push({ n: r.last.n, winner: win.p, tens: r.plays.filter(x => rank(x.card) === 10).length, plays: r.plays });
  r.plays = []; r.lead = null; r.turn = win.p; r.handsPlayed++;
  if (r.handsPlayed === (r.size === 3 ? 16 : 13)) return finish(r);
  beginTurn(r);
}

function finish(r) {
  const key = o => r.tens[o] * 100 + r.hands[o];
  const best = Math.max(...r.tens.map((_, o) => key(o)));
  const pts = r.tens.map((_, o) => key(o) === best ? (r.tens[o] === 4 ? 2 : 1) : (r.tens[o] === 0 ? -1 : 0));
  r.scores = (r.scores || pts.map(() => 0)).map((s, o) => s + pts[o]);
  r.result = { pts }; r.phase = 'over'; r.prevHider = r.hider;
}

function view(r, i) {
  const me = r.players[i];
  return {
    t: 'state', code: r.code, size: r.size, phase: r.phase, you: i,
    players: r.players.map(p => ({ name: p.name, count: p.hand.length, on: !!p.ws })),
    hand: sortHand([...me.hand]), legal: r.phase === 'play' && r.turn === i ? legal(r, i) : [],
    turn: r.turn, hider: r.hider, starter: r.starter, hiddenInPlay: !!r.hidden, head: r.head,
    plays: r.plays, last: r.last, revealEv: r.revealEv,
    won: r.won.map(h => owner(r, h.winner) === owner(r, i) ? h
      : h.tens > 0 ? { n: h.n, winner: h.winner, tens: h.tens, plays: h.plays.filter(x => rank(x.card) === 10) }
      : { n: h.n, winner: h.winner, tens: 0, hidden: true }), tens: r.tens, hands: r.hands, scores: r.scores, log: (r.log || []).slice(-4), result: r.result,
  };
}
const send = (ws, o) => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));
const push = r => r.players.forEach((p, i) => send(p.ws, r.phase === 'lobby' ? lobbyView(r, i) : view(r, i)));
const lobbyView = (r, i) => ({ t: 'state', code: r.code, size: r.size, phase: 'lobby', you: i, players: r.players.map(p => ({ name: p.name, on: !!p.ws })) });

const server = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'public', 'index.html'), (e, d) => { res.writeHead(e ? 500 : 200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(d); });
});
const wss = new WebSocketServer({ server });

wss.on('connection', ws => {
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const name = String(m.name || '').trim().slice(0, 16) || 'Player';
    if (m.t === 'create') {
      const size = m.size === 3 ? 3 : 4, r = { code: newCode(), size, players: [], phase: 'lobby' };
      rooms.set(r.code, r); m.room = r.code; m.t = 'join';
      return join(ws, r, m, name);
    }
    if (m.t === 'join') {
      const r = rooms.get(String(m.room || '').toUpperCase());
      return r ? join(ws, r, m, name) : send(ws, { t: 'err', msg: 'Room not found.', gone: true });
    }
    const r = rooms.get(ws.room); if (!r) return;
    const i = r.players.findIndex(p => p.ws === ws); if (i < 0) return;
    if (m.t === 'leave') {
      if (r.phase === 'lobby') r.players.splice(i, 1); else r.players[i].ws = null;
      ws.room = null; send(ws, { t: 'left' });
      if (r.phase === 'lobby' && !r.players.length) rooms.delete(r.code); else push(r);
      return;
    }
    if (m.t === 'play') { const e = play(r, i, String(m.card)); if (e) return send(ws, { t: 'err', msg: e }); push(r); }
    if (m.t === 'rematch' && r.phase === 'over') { startMatch(r); push(r); }
  });
  ws.on('close', () => { const r = rooms.get(ws.room); if (!r) return; const p = r.players.find(p => p.ws === ws); if (p) p.ws = null; push(r); });
});

function join(ws, r, m, name) {
  let p = r.players.find(p => p.token === m.token);
  if (p) { p.ws = ws; }
  else if (r.phase === 'lobby' && r.players.length < r.size) { p = { token: m.token, name, ws, hand: [] }; r.players.push(p); }
  else return send(ws, { t: 'err', msg: 'Room is full or already started.', gone: true });
  ws.room = r.code;
  if (r.phase === 'lobby' && r.players.length === r.size) startMatch(r);
  push(r);
}

server.listen(process.env.PORT || 3000, () => console.log('Listening on', process.env.PORT || 3000));
