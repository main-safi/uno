import { db, dbRefs, ensureAuth } from "./firebase.js";
import {
  isValidPlay,
  getNextPlayerIndex,
  formatCardLabel
} from "./gameLogic.js";
import {
  buildInviteUrl,
  createRoom,
  joinRoom,
  subscribePublicRooms,
  subscribeRoom,
  subscribeHand,
  startGame,
  cleanupRoomIfEmpty
} from "./room.js";

const { ref, set, update, remove, get } = dbRefs;

// Session & stale room settings
const SESSION_KEY = "uno_session_v1";
const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const SOLO_ROOM_TTL_MS = 5 * 60 * 1000;    // 5 minutes with only host

// App state
let myUid = null;
let currentRoomCode = null;
let currentRoom = null;
let myHand = [];
let pendingWildCard = null;
let unsubRoom = null;
let unsubHand = null;
let soloCheckTimer = null;

// DOM references
const els = {
  lobbyView: document.getElementById("lobby-view"),
  waitingView: document.getElementById("waiting-view"),
  gameView: document.getElementById("game-view"),

  nicknameInput: document.getElementById("nickname-input"),
  btnCreatePublic: document.getElementById("btn-create-public"),
  btnCreatePrivate: document.getElementById("btn-create-private"),
  roomCodeInput: document.getElementById("room-code-input"),
  btnJoinRoom: document.getElementById("btn-join-room"),
  publicRoomsList: document.getElementById("public-rooms-list"),

  waitingRoomCode: document.getElementById("waiting-room-code"),
  btnCopyInvite: document.getElementById("btn-copy-invite"),
  waitingPlayersList: document.getElementById("waiting-players-list"),
  btnStartGame: document.getElementById("btn-start-game"),
  btnLeaveWaiting: document.getElementById("btn-leave-waiting"),

  opponentsBar: document.getElementById("opponents-bar"),
  turnIndicator: document.getElementById("turn-indicator"),
  activeColorBadge: document.getElementById("active-color-badge"),
  drawPile: document.getElementById("draw-pile"),
  discardPile: document.getElementById("discard-pile"),
  myHand: document.getElementById("my-hand"),
  btnUno: document.getElementById("btn-uno"),
  btnLeaveGame: document.getElementById("btn-leave-game"),
  colorPicker: document.getElementById("color-picker")
};

// -------------------- Array Normalization Helpers --------------------

function toArray(val) {
  if (Array.isArray(val)) return val;
  if (val && typeof val === "object") {
    return Object.keys(val)
      .sort((a, b) => Number(a) - Number(b))
      .map((k) => val[k]);
  }
  return [];
}

function normalizePlayerOrder(room) {
  const players = room?.players || {};
  const list = toArray(room?.playerOrder).filter(
    (uid) => typeof uid === "string" && players[uid]
  );
  return list.length ? list : Object.keys(players);
}

// -------------------- Session & URL Helpers --------------------

function setRoomUrl(roomCode) {
  const url = new URL(window.location.href);
  if (roomCode) {
    url.searchParams.set("room", roomCode);
  } else {
    url.searchParams.delete("room");
  }
  window.history.replaceState({}, "", url.toString());
}

function saveRoomSession({ roomCode, uid, nickname }) {
  try {
    const payload = {
      roomCode: roomCode.trim().toUpperCase(),
      uid,
      nickname: (nickname || "Player").trim().slice(0, 16),
      savedAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS
    };
    localStorage.setItem(SESSION_KEY, JSON.stringify(payload));
  } catch (_) {}
}

function loadRoomSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const session = JSON.parse(raw);
    if (!session?.expiresAt || Date.now() > session.expiresAt) {
      localStorage.removeItem(SESSION_KEY);
      return null;
    }
    return session;
  } catch (_) {
    localStorage.removeItem(SESSION_KEY);
    return null;
  }
}

function clearRoomSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch (_) {}
}

function getNickname() {
  const typed = els.nicknameInput?.value?.trim();
  if (typed) return typed.slice(0, 16);
  const saved = loadRoomSession()?.nickname;
  return saved || "Player";
}

function getActiveRoomCode() {
  const fromUrl = new URLSearchParams(window.location.search).get("room");
  return (
    currentRoomCode ||
    currentRoom?.code ||
    (fromUrl ? fromUrl.trim().toUpperCase() : "") ||
    ""
  );
}

function syncWaitingRoomCode() {
  if (!els.waitingRoomCode) return;
  const code = getActiveRoomCode();
  els.waitingRoomCode.textContent = code || "----";
}

function showView(name) {
  els.lobbyView?.classList.toggle("hidden", name !== "lobby");
  els.waitingView?.classList.toggle("hidden", name !== "waiting");
  els.gameView?.classList.toggle("hidden", name !== "game");
  if (name === "waiting") {
    syncWaitingRoomCode();
  }
}

// -------------------- Solo Host Auto-Cleanup --------------------

function startSoloWatcher(code) {
  if (soloCheckTimer) return;
  soloCheckTimer = setInterval(async () => {
    try {
      const snap = await get(ref(db, `rooms/${code}`));
      if (!snap.exists()) {
        stopSoloWatcher();
        return;
      }
      const room = snap.val();
      const playerIds = Object.keys(room.players || {});
      const isOnlyHost =
        playerIds.length === 1 && playerIds[0] === room.hostId;

      if (!isOnlyHost || !room.soloSince) {
        stopSoloWatcher();
        return;
      }

      if (Date.now() - room.soloSince >= SOLO_ROOM_TTL_MS) {
        stopSoloWatcher();
        await remove(ref(db, `hands/${code}`)).catch(() => {});
        await remove(ref(db, `rooms/${code}`)).catch(() => {});
        detachRoomListeners();
        clearRoomSession();
        setRoomUrl(null);
        showView("lobby");
        alert("Room was closed after being idle with only the host.");
      }
    } catch (_) {}
  }, 30000);
}

function stopSoloWatcher() {
  if (soloCheckTimer) {
    clearInterval(soloCheckTimer);
    soloCheckTimer = null;
  }
}

// -------------------- Listeners & Lifecycle --------------------

function detachRoomListeners() {
  stopSoloWatcher();
  if (unsubRoom) {
    unsubRoom();
    unsubRoom = null;
  }
  if (unsubHand) {
    unsubHand();
    unsubHand = null;
  }
  currentRoomCode = null;
  currentRoom = null;
  myHand = [];
  pendingWildCard = null;
}

function attachRoomListeners(roomCode) {
  detachRoomListeners();
  currentRoomCode = roomCode.trim().toUpperCase();
  setRoomUrl(currentRoomCode);
  syncWaitingRoomCode();
  saveRoomSession({
    roomCode: currentRoomCode,
    uid: myUid,
    nickname: getNickname()
  });

  unsubRoom = subscribeRoom(currentRoomCode, async (room) => {
    if (!room) {
      detachRoomListeners();
      clearRoomSession();
      setRoomUrl(null);
      showView("lobby");
      return;
    }

    currentRoom = room;
    if (room.code) {
      currentRoomCode = String(room.code).trim().toUpperCase();
    }
    await cleanupRoomIfEmpty(currentRoomCode, room);

    const playerIds = Object.keys(room.players || {});
    const isOnlyHost =
      playerIds.length === 1 && playerIds[0] === room.hostId;

    if (isOnlyHost) {
      if (!room.soloSince) {
        update(ref(db, `rooms/${currentRoomCode}`), {
          soloSince: Date.now()
        }).catch(() => {});
      }
      startSoloWatcher(currentRoomCode);
    } else {
      stopSoloWatcher();
      if (room.soloSince) {
        update(ref(db, `rooms/${currentRoomCode}`), {
          soloSince: null
        }).catch(() => {});
      }
    }

    if (room.players?.[myUid]) {
      saveRoomSession({
        roomCode: currentRoomCode,
        uid: myUid,
        nickname: room.players[myUid].name || getNickname()
      });
    }

    if (room.status === "waiting") {
      showView("waiting");
      renderWaitingRoom();
    } else if (room.status === "playing") {
      showView("game");
      renderTable();
      renderMyHand();
    }
  });

  unsubHand = subscribeHand(currentRoomCode, myUid, (cards) => {
    myHand = toArray(cards).filter((c) => c && typeof c === "object");
    if (currentRoom?.status === "playing") {
      renderMyHand();
    }
  });
}

async function restoreRoomIfPossible() {
  const urlCode = new URL(window.location.href).searchParams.get("room");
  const session = loadRoomSession();
  const targetCode = (urlCode || session?.roomCode || "").trim().toUpperCase();

  if (session?.nickname && els.nicknameInput && !els.nicknameInput.value) {
    els.nicknameInput.value = session.nickname;
  }

  if (!targetCode) return;

  const snap = await get(ref(db, `rooms/${targetCode}`));
  if (!snap.exists()) {
    if (session?.roomCode === targetCode) clearRoomSession();
    setRoomUrl(null);
    return;
  }

  const room = snap.val();
  const playerIds = Object.keys(room.players || {});

  if (
    playerIds.length === 1 &&
    playerIds[0] === room.hostId &&
    room.soloSince &&
    Date.now() - room.soloSince >= SOLO_ROOM_TTL_MS
  ) {
    await remove(ref(db, `hands/${targetCode}`)).catch(() => {});
    await remove(ref(db, `rooms/${targetCode}`)).catch(() => {});
    clearRoomSession();
    setRoomUrl(null);
    return;
  }

  const nick = getNickname();

  if (room.status === "waiting") {
    if (!room.players?.[myUid]) {
      await joinRoom(targetCode, nick);
    }
    attachRoomListeners(targetCode);
  } else if (room.status === "playing" && room.players?.[myUid]) {
    attachRoomListeners(targetCode);
  } else {
    if (session?.roomCode === targetCode) clearRoomSession();
    setRoomUrl(null);
  }
}

// -------------------- Rendering --------------------

function renderPublicRooms(rooms) {
  if (!els.publicRoomsList) return;
  els.publicRoomsList.innerHTML = "";

  const activeRooms = (rooms || []).filter((r) => r && r.playerCount > 0);
  if (!activeRooms.length) {
    els.publicRoomsList.innerHTML = "<p>No active public rooms right now.</p>";
    return;
  }

  activeRooms.forEach((r) => {
    const row = document.createElement("div");
    row.className = "public-room-item";

    const info = document.createElement("span");
    info.className = "public-room-info";
    const label = r.playerCount === 1 ? "player" : "players";
    info.textContent = `${r.code} (${r.playerCount} ${label})`;

    const joinBtn = document.createElement("button");
    joinBtn.type = "button";
    joinBtn.className = "btn btn-small btn-blue";
    joinBtn.textContent = "Join";
    joinBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        const user = await ensureAuth();
        myUid = user.uid;
        const res = await joinRoom(r.code, getNickname());
        attachRoomListeners(res.roomCode);
      } catch (err) {
        console.error("Join public room failed:", err);
        alert(err.message);
      }
    });

    row.append(info, joinBtn);
    els.publicRoomsList.appendChild(row);
  });
}

function renderWaitingRoom() {
  syncWaitingRoomCode();
  if (!currentRoom) return;

  if (els.waitingPlayersList) {
    els.waitingPlayersList.innerHTML = "";
    Object.entries(currentRoom.players || {}).forEach(([uid, p]) => {
      const li = document.createElement("li");
      const hostTag = uid === currentRoom.hostId ? " (Host)" : "";
      const meTag = uid === myUid ? " • You" : "";
      li.textContent = `${p.name}${hostTag}${meTag}`;
      els.waitingPlayersList.appendChild(li);
    });
  }
  if (els.btnStartGame) {
    const isHost = currentRoom.hostId === myUid;
    els.btnStartGame.classList.toggle("hidden", !isHost);
  }
}

function createCardElement(card, clickable = false) {
  const div = document.createElement("div");
  const color = card.color || "wild";
  const label = formatCardLabel(card);
  div.className = `card ${color}${clickable ? " playable" : ""}`;
  div.dataset.value = label;
  div.textContent = label;
  return div;
}

function renderTable() {
  if (!currentRoom) return;

  if (els.opponentsBar) {
    els.opponentsBar.innerHTML = "";
    Object.entries(currentRoom.players || {}).forEach(([uid, p]) => {
      if (uid === myUid) return;
      const badge = document.createElement("div");
      badge.className = `opponent${currentRoom.currentTurn === uid ? " active-turn" : ""}`;
      badge.textContent = `${p.name}: ${p.cardCount || 0} cards${p.calledUno ? " (UNO!)" : ""}`;
      els.opponentsBar.appendChild(badge);
    });
  }

  if (els.turnIndicator) {
    const isMyTurn = currentRoom.currentTurn === myUid;
    const activeName =
      currentRoom.players?.[currentRoom.currentTurn]?.name || "Unknown";
    els.turnIndicator.textContent = currentRoom.winner
      ? `${currentRoom.players?.[currentRoom.winner]?.name || "Winner"} won!`
      : isMyTurn
        ? "Your turn"
        : `${activeName}'s turn`;
  }

  if (els.activeColorBadge) {
    els.activeColorBadge.textContent = (
      currentRoom.activeColor || ""
    ).toUpperCase();
    els.activeColorBadge.className = `color-badge ${currentRoom.activeColor || ""}`;
  }

  if (els.discardPile) {
    els.discardPile.innerHTML = "";
    if (currentRoom.topCard) {
      els.discardPile.appendChild(createCardElement(currentRoom.topCard, false));
    }
  }
}

function renderMyHand() {
  if (!els.myHand || !currentRoom) return;
  els.myHand.innerHTML = "";

  if (!myHand.length) {
    const empty = document.createElement("span");
    empty.className = "turn-indicator";
    empty.textContent = "Syncing cards...";
    els.myHand.appendChild(empty);
    return;
  }

  const isMyTurn = currentRoom.currentTurn === myUid && !currentRoom.winner;

  myHand.forEach((card, index) => {
    const playable =
      isMyTurn && isValidPlay(card, currentRoom.topCard, currentRoom.activeColor);
    const cardEl = createCardElement(card, playable);
    if (playable) {
      cardEl.addEventListener("click", () => handleCardClick(card, index));
    }
    els.myHand.appendChild(cardEl);
  });
}

// -------------------- Gameplay Actions --------------------

async function handleCardClick(card, index) {
  if (!currentRoom || currentRoom.currentTurn !== myUid) return;
  if (card.color === "wild") {
    pendingWildCard = { card, index };
    els.colorPicker?.classList.remove("hidden");
    return;
  }
  await playCard(card, index, card.color);
}

async function playCard(card, index, chosenColor) {
  try {
    const room = currentRoom;
    const order = normalizePlayerOrder(room);
    const myIdx = order.indexOf(myUid);
    if (myIdx === -1) return;

    const newHand = myHand.filter((_, i) => i !== index);
    await set(ref(db, `hands/${currentRoomCode}/${myUid}`), newHand);

    let direction = room.direction || 1;
    let skipSteps = 1;
    const deck = toArray(room.deck).filter((c) => c && typeof c === "object");
    const discardList = toArray(room.discardPile).filter(
      (c) => c && typeof c === "object"
    );

    const updates = {
      [`players/${myUid}/cardCount`]: newHand.length,
      [`players/${myUid}/calledUno`]: newHand.length === 1
        ? Boolean(room.players?.[myUid]?.calledUno)
        : false,
      topCard: card,
      activeColor: chosenColor,
      discardPile: [...discardList, card]
    };

    if (newHand.length === 0) {
      updates.winner = myUid;
      updates.status = "finished";
      await update(ref(db, `rooms/${currentRoomCode}`), updates);
      alert("You won!");
      return;
    }

    if (card.value === "reverse") {
      direction *= -1;
      updates.direction = direction;
      if (order.length === 2) skipSteps = 2;
    } else if (card.value === "skip") {
      skipSteps = 2;
    } else if (card.value === "+2" || card.value === "+4") {
      const drawCount = card.value === "+2" ? 2 : 4;
      const victimIdx = getNextPlayerIndex(myIdx, order.length, direction, 1);
      const victimUid = order[victimIdx];
      const drawn = deck.splice(0, drawCount);
      const victimHandRef = ref(db, `hands/${currentRoomCode}/${victimUid}`);
      const victimSnap = await get(victimHandRef);
      const victimHand = victimSnap.exists()
        ? toArray(victimSnap.val()).filter((c) => c && typeof c === "object")
        : [];
      const updatedVictimHand = [...victimHand, ...drawn];
      await set(victimHandRef, updatedVictimHand);
      updates[`players/${victimUid}/cardCount`] = updatedVictimHand.length;
      updates[`players/${victimUid}/calledUno`] = false;
      updates.deck = deck;
      skipSteps = 2;
    }

    const nextIdx = getNextPlayerIndex(myIdx, order.length, direction, skipSteps);
    updates.currentTurn = order[nextIdx];

    await update(ref(db, `rooms/${currentRoomCode}`), updates);
  } catch (err) {
    console.error("Play card failed:", err);
    alert(err.message);
  }
}

async function handleDrawCard() {
  if (!currentRoom || currentRoom.currentTurn !== myUid || currentRoom.winner) {
    return;
  }
  try {
    const deck = toArray(currentRoom.deck).filter(
      (c) => c && typeof c === "object"
    );
    if (!deck.length) {
      alert("Deck is empty.");
      return;
    }
    const drawnCard = deck.pop();
    const newHand = [...myHand, drawnCard];
    await set(ref(db, `hands/${currentRoomCode}/${myUid}`), newHand);

    const order = normalizePlayerOrder(currentRoom);
    const myIdx = order.indexOf(myUid);
    if (myIdx === -1) return;

    const nextIdx = getNextPlayerIndex(
      myIdx,
      order.length,
      currentRoom.direction || 1,
      1
    );

    await update(ref(db, `rooms/${currentRoomCode}`), {
      deck,
      [`players/${myUid}/cardCount`]: newHand.length,
      [`players/${myUid}/calledUno`]: false,
      currentTurn: order[nextIdx]
    });
  } catch (err) {
    console.error("Draw card failed:", err);
    alert(err.message);
  }
}

async function handleLeaveRoom() {
  try {
    if (currentRoomCode && myUid) {
      await remove(ref(db, `rooms/${currentRoomCode}/players/${myUid}`)).catch(
        () => {}
      );
    }
  } finally {
    detachRoomListeners();
    clearRoomSession();
    setRoomUrl(null);
    showView("lobby");
  }
}

// -------------------- Event Binding & Boot --------------------

function bindEvents() {
  els.roomCodeInput?.addEventListener("input", () => {
    els.roomCodeInput.value = els.roomCodeInput.value.toUpperCase();
  });

  els.btnCreatePublic?.addEventListener("click", async () => {
    try {
      const user = await ensureAuth();
      myUid = user.uid;
      const res = await createRoom(getNickname(), true);
      attachRoomListeners(res.roomCode);
    } catch (err) {
      console.error("Create public room failed:", err);
      alert(err.message);
    }
  });

  els.btnCreatePrivate?.addEventListener("click", async () => {
    try {
      const user = await ensureAuth();
      myUid = user.uid;
      const res = await createRoom(getNickname(), false);
      attachRoomListeners(res.roomCode);
    } catch (err) {
      console.error("Create private room failed:", err);
      alert(err.message);
    }
  });

  els.btnJoinRoom?.addEventListener("click", async () => {
    try {
      const code = (els.roomCodeInput?.value || "").trim().toUpperCase();
      if (!code) return alert("Enter a room code.");
      const user = await ensureAuth();
      myUid = user.uid;
      const res = await joinRoom(code, getNickname());
      attachRoomListeners(res.roomCode);
    } catch (err) {
      console.error("Join room failed:", err);
      alert(err.message);
    }
  });

  els.roomCodeInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      els.btnJoinRoom?.click();
    }
  });

  els.btnCopyInvite?.addEventListener("click", async () => {
    const code = getActiveRoomCode();
    if (!code) return;
    const url = buildInviteUrl(code);
    await navigator.clipboard?.writeText(url).catch(() => {});
    alert(`Copied invite link: ${url}`);
  });

  els.btnStartGame?.addEventListener("click", async () => {
    try {
      if (!currentRoomCode || !currentRoom) return;
      await startGame(currentRoomCode, currentRoom);
    } catch (err) {
      console.error("Start game failed:", err);
      alert(err.message);
    }
  });

  els.btnLeaveWaiting?.addEventListener("click", handleLeaveRoom);
  els.btnLeaveGame?.addEventListener("click", handleLeaveRoom);
  els.drawPile?.addEventListener("click", handleDrawCard);

  els.btnUno?.addEventListener("click", async () => {
    if (!currentRoomCode || !myUid) return;
    await update(ref(db, `rooms/${currentRoomCode}/players/${myUid}`), {
      calledUno: true
    }).catch((err) => alert(err.message));
  });

  els.colorPicker?.querySelectorAll("[data-color]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const chosen = btn.dataset.color;
      els.colorPicker.classList.add("hidden");
      if (pendingWildCard) {
        const { card, index } = pendingWildCard;
        pendingWildCard = null;
        await playCard(card, index, chosen);
      }
    });
  });
}

async function init() {
  bindEvents();
  const user = await ensureAuth();
  myUid = user.uid;
  subscribePublicRooms(renderPublicRooms);
  await restoreRoomIfPossible();
}

init().catch((err) => console.error("Init failed:", err));
