import { db, dbRefs, ensureAuth } from "./firebase.js";
import { isValidPlay, getNextPlayerIndex, formatCardLabel, shuffle } from "./gameLogic.js";
import {
  createRoom,
  joinRoom,
  buildInviteUrl,
  subscribePublicRooms,
  subscribeRoom,
  subscribeHand,
  startGame,
  cleanupRoomIfEmpty
} from "./room.js";

const { ref, set, update } = dbRefs;

const views = {
  lobby: document.getElementById("lobby-view"),
  waiting: document.getElementById("waiting-view"),
  game: document.getElementById("game-view")
};

const els = {
  playerName: document.getElementById("player-name"),
  btnCreatePrivate: document.getElementById("btn-create-private"),
  btnCreatePublic: document.getElementById("btn-create-public"),
  roomCodeInput: document.getElementById("room-code-input"),
  btnJoinCode: document.getElementById("btn-join-code"),
  publicRoomsList: document.getElementById("public-rooms-list"),
  displayRoomCode: document.getElementById("display-room-code"),
  btnCopyInvite: document.getElementById("btn-copy-invite"),
  waitingPlayersList: document.getElementById("waiting-players-list"),
  btnStartGame: document.getElementById("btn-start-game"),
  opponentsBar: document.getElementById("opponents-bar"),
  drawPile: document.getElementById("draw-pile"),
  discardPile: document.getElementById("discard-pile"),
  turnIndicator: document.getElementById("turn-indicator"),
  colorPicker: document.getElementById("color-picker"),
  btnUno: document.getElementById("btn-uno"),
  myHand: document.getElementById("my-hand")
};

let myUid = null;
let currentRoomCode = null;
let currentRoom = null;
let myHand = [];
let pendingWildCardIndex = null;
let unsubRoom = null;
let unsubHand = null;

function showView(name) {
  Object.entries(views).forEach(([key, el]) => {
    el.classList.toggle("hidden", key !== name);
  });
}

function getNickname() {
  const val = els.playerName.value.trim();
  return val || `Player-${Math.floor(100 + Math.random() * 900)}`;
}

function attachRoomListeners(roomCode) {
  if (unsubRoom) unsubRoom();
  if (unsubHand) unsubHand();

  currentRoomCode = roomCode;

  unsubRoom = subscribeRoom(roomCode, async (room) => {
    currentRoom = room;
    if (!room) {
      showView("lobby");
      return;
    }

    await cleanupRoomIfEmpty(roomCode, room);

    if (room.status === "waiting") {
      renderWaitingRoom(room);
      showView("waiting");
    } else if (room.status === "playing" || room.status === "finished") {
      renderTable(room);
      showView("game");
    }
  });

  unsubHand = subscribeHand(roomCode, myUid, (cards) => {
    myHand = cards;
    if (currentRoom) renderMyHand(currentRoom);
  });
}

function renderWaitingRoom(room) {
  els.displayRoomCode.textContent = currentRoomCode;
  const players = room.players || {};

  els.waitingPlayersList.innerHTML = "";
  Object.entries(players).forEach(([uid, p]) => {
    const li = document.createElement("li");
    const hostTag = uid === room.hostId ? " (Host)" : "";
    li.textContent = `${p.name}${hostTag}`;
    els.waitingPlayersList.appendChild(li);
  });

  const isHost = room.hostId === myUid;
  els.btnStartGame.classList.toggle("hidden", !isHost);
}

function createCardElement(card) {
  const label = formatCardLabel(card.value);
  const el = document.createElement("div");
  el.className = `card ${card.color}`;
  el.dataset.value = label;

  const span = document.createElement("span");
  span.className = "card-value";
  span.textContent = label;
  el.appendChild(span);
  return el;
}

function renderTable(room) {
  const players = room.players || {};
  const isMyTurn = room.currentTurn === myUid && room.status === "playing";

  els.opponentsBar.innerHTML = "";
  Object.entries(players).forEach(([uid, p]) => {
    if (uid === myUid) return;
    const badge = document.createElement("div");
    badge.className = "opponent-badge";
    if (room.currentTurn === uid) badge.classList.add("active-turn");

    const unoFlag = p.cardCount === 1 && p.calledUno ? " · UNO!" : "";
    badge.innerHTML = `<span>${p.name}${unoFlag}</span><span class="opponent-count">${p.cardCount}</span>`;
    els.opponentsBar.appendChild(badge);
  });

  els.discardPile.innerHTML = "";
  if (room.topCard) {
    const displayCard = {
      ...room.topCard,
      color: room.activeColor || room.topCard.color
    };
    els.discardPile.appendChild(createCardElement(displayCard));
  }

  if (room.status === "finished" && room.winner) {
    const winnerName = players[room.winner]?.name || "Someone";
    els.turnIndicator.textContent = `${winnerName} wins the round!`;
  } else {
    const turnName = players[room.currentTurn]?.name || "Player";
    const dirArrow = room.direction === 1 ? "↻" : "↺";
    els.turnIndicator.textContent = isMyTurn
      ? `Your Turn (${(room.activeColor || "").toUpperCase()}) ${dirArrow}`
      : `${turnName}'s Turn (${(room.activeColor || "").toUpperCase()}) ${dirArrow}`;
  }

  els.btnUno.classList.toggle("hidden", myHand.length > 2 || myHand.length === 0);
  renderMyHand(room);
}

function renderMyHand(room) {
  els.myHand.innerHTML = "";
  const isMyTurn = room.currentTurn === myUid && room.status === "playing";

  myHand.forEach((card, index) => {
    const el = createCardElement(card);
    const playable = isMyTurn && isValidPlay(card, room.topCard, room.activeColor);
    if (playable) {
      el.classList.add("playable");
      el.addEventListener("click", () => handleCardClick(index, card));
    }
    els.myHand.appendChild(el);
  });
}

async function handleCardClick(cardIndex, card) {
  if (!currentRoom || currentRoom.currentTurn !== myUid) return;

  if (card.color === "wild") {
    pendingWildCardIndex = cardIndex;
    els.colorPicker.classList.remove("hidden");
    return;
  }

  await playCard(cardIndex, card, card.color);
}

async function playCard(cardIndex, card, chosenColor) {
  const room = currentRoom;
  const nextHand = myHand.filter((_, idx) => idx !== cardIndex);
  const order = (room.playerOrder || Object.keys(room.players || {})).filter(
    (uid) => Boolean(room.players?.[uid])
  );

  let direction = room.direction || 1;
  let steps = 1;
  let drawCount = 0;

  if (card.value === "reverse") {
    if (order.length === 2) {
      steps = 2;
    } else {
      direction *= -1;
    }
  } else if (card.value === "skip") {
    steps = 2;
  } else if (card.value === "+2") {
    drawCount = 2;
    steps = 2;
  } else if (card.value === "+4") {
    drawCount = 4;
    steps = 2;
  }

  const nextIdx = getNextPlayerIndex(order, myUid, direction, steps);
  const nextTurnUid = order[nextIdx] || myUid;

  let deck = Array.isArray(room.deck) ? [...room.deck] : [];
  const discardPile = Array.isArray(room.discardPile) ? [...room.discardPile, card] : [card];

  if (drawCount > 0) {
    const victimUid = order[getNextPlayerIndex(order, myUid, direction, 1)];
    const victimHandRef = ref(db, `hands/${currentRoomCode}/${victimUid}`);
    const victimSnap = await dbRefs.get(victimHandRef);
    const victimHand = victimSnap.exists() ? [...victimSnap.val()] : [];

    for (let i = 0; i < drawCount; i++) {
      if (deck.length === 0 && discardPile.length > 1) {
        const top = discardPile.pop();
        deck = shuffle(discardPile);
        discardPile.length = 0;
        discardPile.push(top);
      }
      if (deck.length > 0) victimHand.push(deck.pop());
    }

    await set(victimHandRef, victimHand);
    await update(ref(db, `rooms/${currentRoomCode}/players/${victimUid}`), {
      cardCount: victimHand.length
    });
  }

  await set(ref(db, `hands/${currentRoomCode}/${myUid}`), nextHand);

  const won = nextHand.length === 0;
  await update(ref(db, `rooms/${currentRoomCode}`), {
    topCard: card,
    activeColor: chosenColor,
    discardPile,
    deck,
    direction,
    currentTurn: nextTurnUid,
    status: won ? "finished" : "playing",
    winner: won ? myUid : null
  });

  await update(ref(db, `rooms/${currentRoomCode}/players/${myUid}`), {
    cardCount: nextHand.length,
    calledUno: nextHand.length === 1 ? Boolean(room.players?.[myUid]?.calledUno) : false
  });
}

async function handleDrawCard() {
  if (!currentRoom || currentRoom.currentTurn !== myUid || currentRoom.status !== "playing") return;

  let deck = Array.isArray(currentRoom.deck) ? [...currentRoom.deck] : [];
  const discardPile = Array.isArray(currentRoom.discardPile) ? [...currentRoom.discardPile] : [];

  if (deck.length === 0 && discardPile.length > 1) {
    const top = discardPile.pop();
    deck = shuffle(discardPile);
    discardPile.length = 0;
    discardPile.push(top);
  }
  if (deck.length === 0) return;

  const drawn = deck.pop();
  const nextHand = [...myHand, drawn];
  const order = (currentRoom.playerOrder || Object.keys(currentRoom.players || {})).filter(
    (uid) => Boolean(currentRoom.players?.[uid])
  );
  const nextUid = order[getNextPlayerIndex(order, myUid, currentRoom.direction || 1, 1)] || myUid;

  await set(ref(db, `hands/${currentRoomCode}/${myUid}`), nextHand);
  await update(ref(db, `rooms/${currentRoomCode}`), {
    deck,
    currentTurn: nextUid
  });
  await update(ref(db, `rooms/${currentRoomCode}/players/${myUid}`), {
    cardCount: nextHand.length,
    calledUno: false
  });
}

async function init() {
  const user = await ensureAuth();
  myUid = user.uid;

  const inviteCode = new URLSearchParams(window.location.search).get("room");
  if (inviteCode) els.roomCodeInput.value = inviteCode.toUpperCase();

  subscribePublicRooms((rooms) => {
    els.publicRoomsList.innerHTML = "";
    rooms.forEach((r) => {
      const li = document.createElement("li");
      li.innerHTML = `<span>${r.code} (${r.playerCount} players)</span>`;
      const btn = document.createElement("button");
      btn.textContent = "Join";
      btn.addEventListener("click", async () => {
        const res = await joinRoom(r.code, getNickname());
        attachRoomListeners(res.roomCode);
      });
      li.appendChild(btn);
      els.publicRoomsList.appendChild(li);
    });
  });

  els.btnCreatePrivate.addEventListener("click", async () => {
    const res = await createRoom(getNickname(), false);
    attachRoomListeners(res.roomCode);
  });

  els.btnCreatePublic.addEventListener("click", async () => {
    const res = await createRoom(getNickname(), true);
    attachRoomListeners(res.roomCode);
  });

  els.btnJoinCode.addEventListener("click", async () => {
    try {
      const res = await joinRoom(els.roomCodeInput.value, getNickname());
      attachRoomListeners(res.roomCode);
    } catch (err) {
      alert(err.message);
    }
  });

  els.btnCopyInvite.addEventListener("click", async () => {
    if (!currentRoomCode) return;
    await navigator.clipboard.writeText(buildInviteUrl(currentRoomCode));
    els.btnCopyInvite.textContent = "Copied!";
    setTimeout(() => {
      els.btnCopyInvite.textContent = "Copy Invite Link";
    }, 1500);
  });

  els.btnStartGame.addEventListener("click", async () => {
    try {
      await startGame(currentRoomCode, currentRoom);
    } catch (err) {
      alert(err.message);
    }
  });

  els.drawPile.addEventListener("click", handleDrawCard);

  els.colorPicker.querySelectorAll(".color-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const color = btn.dataset.color;
      els.colorPicker.classList.add("hidden");
      if (pendingWildCardIndex !== null) {
        const idx = pendingWildCardIndex;
        const card = myHand[idx];
        pendingWildCardIndex = null;
        await playCard(idx, card, color);
      }
    });
  });

  els.btnUno.addEventListener("click", async () => {
    if (!currentRoomCode || !myUid) return;
    await update(ref(db, `rooms/${currentRoomCode}/players/${myUid}`), {
      calledUno: true
    });
  });
}

init();
