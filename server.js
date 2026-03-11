const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  transports: ["websocket", "polling"]
});

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 2;

const suits = [
  { symbol: "♠", color: "black" },
  { symbol: "♥", color: "red" },
  { symbol: "♦", color: "red" },
  { symbol: "♣", color: "black" }
];

const ranks = [
  { label: "A", value: 11 },
  { label: "2", value: 2 },
  { label: "3", value: 3 },
  { label: "4", value: 4 },
  { label: "5", value: 5 },
  { label: "6", value: 6 },
  { label: "7", value: 7 },
  { label: "8", value: 8 },
  { label: "9", value: 9 },
  { label: "10", value: 10 },
  { label: "J", value: 10 },
  { label: "Q", value: 10 },
  { label: "K", value: 10 }
];

const rooms = new Map();

function createDeck() {
  const deck = [];
  for (const suit of suits) {
    for (const rank of ranks) {
      deck.push({
        suitSymbol: suit.symbol,
        color: suit.color,
        rankLabel: rank.label,
        value: rank.value
      });
    }
  }
  return deck;
}

function shuffle(deck) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
}

function calculateScore(hand) {
  let total = 0;
  let aceCount = 0;

  for (const card of hand) {
    total += card.value;
    if (card.rankLabel === "A") aceCount++;
  }

  while (total > 21 && aceCount > 0) {
    total -= 10;
    aceCount -= 1;
  }

  return total;
}

function createRoom(roomCode) {
  return {
    code: roomCode,
    hostId: null,
    players: [],
    deck: [],
    turnIndex: 0,
    phase: "waiting", // waiting | playing | ended
    log: "플레이어를 기다리는 중입니다.",
    winnerIds: []
  };
}

function getRoomBySocketId(socketId) {
  for (const room of rooms.values()) {
    if (room.players.some((player) => player.id === socketId)) {
      return room;
    }
  }
  return null;
}

function publicRoomState(room, viewerSocketId) {
  return {
    code: room.code,
    phase: room.phase,
    turnPlayerId: room.players[room.turnIndex]?.id || null,
    log: room.log,
    winnerIds: room.winnerIds,
    canStart: room.players.length === MAX_PLAYERS && room.phase !== "playing",
    players: room.players.map((player) => ({
      id: player.id,
      name: player.name,
      hand: player.hand,
      score: calculateScore(player.hand),
      stood: player.stood,
      busted: player.busted,
      isMe: player.id === viewerSocketId
    }))
  };
}

function emitRoomState(room) {
  for (const player of room.players) {
    io.to(player.id).emit("room_state", publicRoomState(room, player.id));
  }
}

function drawCard(room, player) {
  const card = room.deck.pop();
  if (!card) return null;

  player.hand.push(card);
  if (calculateScore(player.hand) > 21) {
    player.busted = true;
  }
  return card;
}

function allPlayersDone(room) {
  return room.players.every((player) => player.stood || player.busted);
}

function finishRound(room) {
  room.phase = "ended";

  const alivePlayers = room.players.filter((player) => !player.busted);
  if (alivePlayers.length === 0) {
    room.winnerIds = [];
    room.log = "모든 플레이어가 버스트했습니다. 무승부입니다.";
    return;
  }

  const bestScore = Math.max(...alivePlayers.map((player) => calculateScore(player.hand)));
  const winners = alivePlayers.filter((player) => calculateScore(player.hand) === bestScore);
  room.winnerIds = winners.map((player) => player.id);

  if (winners.length === 1) {
    room.log = `${winners[0].name}님 승리! (${bestScore})`;
  } else {
    room.log = `무승부! 최고 점수 ${bestScore}`;
  }
}

function advanceTurn(room) {
  if (allPlayersDone(room)) {
    finishRound(room);
    return;
  }

  let nextIndex = room.turnIndex;
  for (let i = 0; i < room.players.length; i++) {
    nextIndex = (nextIndex + 1) % room.players.length;
    const candidate = room.players[nextIndex];
    if (!candidate.stood && !candidate.busted) {
      room.turnIndex = nextIndex;
      room.log = `${candidate.name}님의 턴입니다.`;
      return;
    }
  }
}

function startGame(room) {
  room.deck = createDeck();
  shuffle(room.deck);
  room.phase = "playing";
  room.turnIndex = 0;
  room.winnerIds = [];

  for (const player of room.players) {
    player.hand = [];
    player.stood = false;
    player.busted = false;
  }

  for (let i = 0; i < 2; i++) {
    for (const player of room.players) {
      drawCard(room, player);
    }
  }

  const openingBlackjacks = room.players.filter((player) => calculateScore(player.hand) === 21);
  if (openingBlackjacks.length > 0) {
    room.phase = "ended";
    room.winnerIds = openingBlackjacks.map((player) => player.id);

    if (openingBlackjacks.length === 1) {
      room.log = `${openingBlackjacks[0].name}님 블랙잭! 즉시 승리입니다.`;
    } else {
      room.log = "양쪽 모두 블랙잭입니다. 무승부입니다.";
    }
    return;
  }

  room.log = `${room.players[0].name}님의 턴입니다.`;
}

io.on("connection", (socket) => {
  socket.on("create_or_join", ({ roomCode, name }) => {
    const trimmedRoomCode = String(roomCode || "").trim().toUpperCase();
    const trimmedName = String(name || "").trim().slice(0, 12) || "플레이어";

    if (!trimmedRoomCode) {
      socket.emit("error_message", "방 코드를 입력해주세요.");
      return;
    }

    let room = rooms.get(trimmedRoomCode);
    if (!room) {
      room = createRoom(trimmedRoomCode);
      rooms.set(trimmedRoomCode, room);
    }

    if (room.players.length >= MAX_PLAYERS && !room.players.find((player) => player.id === socket.id)) {
      socket.emit("error_message", "이 방은 이미 가득 찼습니다.");
      return;
    }

    if (room.players.find((player) => player.id === socket.id)) {
      emitRoomState(room);
      return;
    }

    if (!room.hostId) {
      room.hostId = socket.id;
    }

    room.players.push({
      id: socket.id,
      name: trimmedName,
      hand: [],
      stood: false,
      busted: false
    });

    socket.join(trimmedRoomCode);

    room.log = room.players.length < MAX_PLAYERS
      ? "상대 플레이어를 기다리는 중입니다."
      : "2명이 모두 입장했습니다. 방장이 게임을 시작할 수 있습니다.";

    emitRoomState(room);
  });

  socket.on("start_game", () => {
    const room = getRoomBySocketId(socket.id);
    if (!room) return;

    if (room.hostId !== socket.id) {
      socket.emit("error_message", "방장만 게임을 시작할 수 있습니다.");
      return;
    }

    if (room.players.length !== MAX_PLAYERS) {
      socket.emit("error_message", "2명이 모두 들어와야 시작할 수 있습니다.");
      return;
    }

    startGame(room);
    emitRoomState(room);
  });

  socket.on("hit", () => {
    const room = getRoomBySocketId(socket.id);
    if (!room || room.phase !== "playing") return;

    const currentPlayer = room.players[room.turnIndex];
    if (!currentPlayer || currentPlayer.id !== socket.id) {
      socket.emit("error_message", "지금은 당신의 턴이 아닙니다.");
      return;
    }

    const card = drawCard(room, currentPlayer);
    const score = calculateScore(currentPlayer.hand);

    if (!card) {
      finishRound(room);
    } else if (currentPlayer.busted) {
      room.log = `${currentPlayer.name}님이 히트 후 버스트했습니다. (${score})`;
      advanceTurn(room);
    } else {
      room.log = `${currentPlayer.name}님이 히트했습니다. 현재 점수 ${score}`;
    }

    emitRoomState(room);
  });

  socket.on("stand", () => {
    const room = getRoomBySocketId(socket.id);
    if (!room || room.phase !== "playing") return;

    const currentPlayer = room.players[room.turnIndex];
    if (!currentPlayer || currentPlayer.id !== socket.id) {
      socket.emit("error_message", "지금은 당신의 턴이 아닙니다.");
      return;
    }

    currentPlayer.stood = true;
    room.log = `${currentPlayer.name}님이 스탠드했습니다. (${calculateScore(currentPlayer.hand)})`;
    advanceTurn(room);
    emitRoomState(room);
  });

  socket.on("disconnect", () => {
    const room = getRoomBySocketId(socket.id);
    if (!room) return;

    room.players = room.players.filter((player) => player.id !== socket.id);

    if (room.hostId === socket.id) {
      room.hostId = room.players[0]?.id || null;
    }

    if (room.players.length === 0) {
      rooms.delete(room.code);
      return;
    }

    room.phase = "waiting";
    room.turnIndex = 0;
    room.winnerIds = [];
    room.log = "상대가 나갔습니다. 새 플레이어를 기다립니다.";

    for (const player of room.players) {
      player.hand = [];
      player.stood = false;
      player.busted = false;
    }

    emitRoomState(room);
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({ ok: true });
});

app.get("/", (req, res) => {
  res.type("html").send(`<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>온라인 블랙잭 대전</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Arial, sans-serif;
      background: linear-gradient(180deg, #0f172a, #111827 40%, #0b1220);
      color: #f8fafc;
      padding: 24px 16px 40px;
    }
    .wrap { max-width: 1100px; margin: 0 auto; }
    h1 { margin: 0 0 8px; }
    p { color: #cbd5e1; line-height: 1.6; }
    .panel {
      background: rgba(255,255,255,0.06);
      border: 1px solid rgba(255,255,255,0.08);
      border-radius: 18px;
      padding: 18px;
      margin-bottom: 18px;
    }
    .row { display: flex; gap: 12px; flex-wrap: wrap; }
    input {
      padding: 12px 14px;
      border-radius: 12px;
      border: none;
      min-width: 180px;
      font-size: 15px;
    }
    button {
      border: none;
      border-radius: 12px;
      padding: 12px 18px;
      font-weight: bold;
      cursor: pointer;
      font-size: 15px;
    }
    button.primary { background: #facc15; color: #111827; }
    button.secondary { background: #e2e8f0; color: #111827; }
    button.action-hit { background: #60a5fa; color: white; }
    button.action-stand { background: #34d399; color: #052e16; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .status { font-size: 18px; font-weight: bold; color: #fde68a; margin-bottom: 8px; }
    .players {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 16px;
    }
    .player {
      background: rgba(255,255,255,0.05);
      border-radius: 16px;
      padding: 16px;
      border: 1px solid rgba(255,255,255,0.08);
    }
    .player.me { outline: 2px solid #facc15; }
    .player.turn { box-shadow: 0 0 0 2px #60a5fa inset; }
    .name { font-size: 20px; font-weight: bold; margin-bottom: 8px; }
    .meta { color: #cbd5e1; margin-bottom: 12px; }
    .cards { display: flex; gap: 10px; flex-wrap: wrap; min-height: 98px; }
    .card {
      width: 70px;
      height: 98px;
      background: white;
      color: black;
      border-radius: 12px;
      padding: 8px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      box-shadow: 0 8px 20px rgba(0,0,0,0.2);
    }
    .red { color: #dc2626; }
    .black { color: #111827; }
    .top, .bottom { font-weight: bold; line-height: 1; }
    .bottom { transform: rotate(180deg); text-align: right; }
    .center { text-align: center; font-size: 24px; }
    .notice { min-height: 28px; color: #fca5a5; font-weight: bold; }
    .result-badge {
      display: inline-block;
      margin-top: 10px;
      padding: 6px 10px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: bold;
      background: rgba(250,204,21,0.2);
      color: #fde68a;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>온라인 블랙잭 대전</h1>
    <p>딜러 없이 2명이 번갈아 히트와 스탠드만 하는 대전입니다. 21 이하에서 더 높은 점수가 승리합니다.</p>

    <div class="panel">
      <div class="row">
        <input id="nameInput" placeholder="이름 입력" maxlength="12" />
        <input id="roomInput" placeholder="방 코드 입력" maxlength="12" />
        <button id="joinBtn" class="primary">방 만들기 / 입장</button>
        <button id="startBtn" class="secondary" disabled>게임 시작</button>
      </div>
      <div style="margin-top:12px; color:#cbd5e1;">같은 방 코드를 입력하면 같은 게임방에 들어갑니다.</div>
    </div>

    <div class="panel">
      <div id="status" class="status">연결 대기 중</div>
      <div id="log">방에 입장해 주세요.</div>
      <div id="notice" class="notice"></div>
    </div>

    <div class="panel">
      <div class="row">
        <button id="hitBtn" class="action-hit" disabled>히트</button>
        <button id="standBtn" class="action-stand" disabled>스탠드</button>
      </div>
    </div>

    <div id="players" class="players"></div>
  </div>

  <script src="/socket.io/socket.io.js"></script>
  <script>
    const socket = io();

    const nameInput = document.getElementById("nameInput");
    const roomInput = document.getElementById("roomInput");
    const joinBtn = document.getElementById("joinBtn");
    const startBtn = document.getElementById("startBtn");
    const hitBtn = document.getElementById("hitBtn");
    const standBtn = document.getElementById("standBtn");
    const statusEl = document.getElementById("status");
    const logEl = document.getElementById("log");
    const noticeEl = document.getElementById("notice");
    const playersEl = document.getElementById("players");

    function escapeHtml(value) {
      return String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
    }

    function cardHtml(card) {
      return '<div class="card">' +
        '<div class="top ' + card.color + '">' + escapeHtml(card.rankLabel) + '<br>' + escapeHtml(card.suitSymbol) + '</div>' +
        '<div class="center ' + card.color + '">' + escapeHtml(card.suitSymbol) + '</div>' +
        '<div class="bottom ' + card.color + '">' + escapeHtml(card.rankLabel) + '<br>' + escapeHtml(card.suitSymbol) + '</div>' +
      '</div>';
    }

    function renderState(state) {
      const me = state.players.find((player) => player.isMe);
      const isMyTurn = Boolean(me && state.turnPlayerId === me.id && state.phase === "playing");
      const amHost = Boolean(state.players[0] && state.players[0].isMe);

      statusEl.textContent = '방 코드: ' + state.code + ' / 상태: ' + state.phase;
      logEl.textContent = state.log;
      startBtn.disabled = !(amHost && state.canStart);
      hitBtn.disabled = !isMyTurn;
      standBtn.disabled = !isMyTurn;
      noticeEl.textContent = "";

      playersEl.innerHTML = state.players.map((player) => {
        const isWinner = state.winnerIds.includes(player.id);
        const stateText = player.busted
          ? "버스트"
          : player.stood
            ? "스탠드"
            : state.phase === "playing" && state.turnPlayerId === player.id
              ? "턴 진행 중"
              : "대기 중";

        return '<div class="player ' + (player.isMe ? 'me' : '') + ' ' + (state.turnPlayerId === player.id && state.phase === 'playing' ? 'turn' : '') + '">' +
          '<div class="name">' + escapeHtml(player.name) + (player.isMe ? ' (나)' : '') + '</div>' +
          '<div class="meta">점수: ' + player.score + ' / 상태: ' + stateText + '</div>' +
          '<div class="cards">' + player.hand.map(cardHtml).join('') + '</div>' +
          (isWinner ? '<div class="result-badge">승리</div>' : '') +
        '</div>';
      }).join('');
    }

    joinBtn.addEventListener("click", () => {
      socket.emit("create_or_join", {
        name: nameInput.value,
        roomCode: roomInput.value
      });
    });

    startBtn.addEventListener("click", () => socket.emit("start_game"));
    hitBtn.addEventListener("click", () => socket.emit("hit"));
    standBtn.addEventListener("click", () => socket.emit("stand"));

    socket.on("room_state", renderState);
    socket.on("error_message", (message) => {
      noticeEl.textContent = message;
    });
  </script>
</body>
</html>`);
});

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
