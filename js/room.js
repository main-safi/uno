import { db, dbRefs, ensureAuth } from "./firebase.js";
import { createDeck, shuffle } from "./gameLogic.js";

const {
  ref,
  set,
  update,
  remove,
  get,
  onValue,
  query,
  orderByChild,
  equalTo,
  onDisconnect
} = dbRefs;

export function generateRoomCode(length = 4) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < length; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

export function buildInviteUrl(roomCode) {
  const url = new URL(window.location.href);
  url.searchParams.set("room", roomCode);
  return url.toString();
}

export async function createRoom(nickname, isPublic = false) {
  const user = await ensureAuth();
  const roomCode = generateRoomCode(4);
  const cleanName = (nickname || "Player").trim().slice(0, 16);

  const roomRef = ref(db, `rooms/${roomCode}`);
  const playerRef = ref(db, `rooms/${roomCode}/players/${user.uid}`);

  await set(roomRef, {
    code: roomCode,
    isPublic,
    status: "waiting",
    hostId: user.uid,
    createdAt: Date.now(),
    direction: 1,
    activeColor: null,
    topCard: null,
    deck: [],
    discardPile: [],
    playerOrder: [user.uid],
    currentTurn: user.uid,
    winner: null
  });

  await set(playerRef, {
    name: cleanName,
    cardCount: 0,
    calledUno: false,
    joinedAt: Date.now()
  });

  await onDisconnect(playerRef).remove();
  return { roomCode, uid: user.uid };
}

export async function joinRoom(roomCode, nickname) {
  const user = await ensureAuth();
  const code = roomCode.trim().toUpperCase();
  const cleanName = (nickname || "Player").trim().slice(0, 16);

  const roomRef = ref(db, `rooms/${code}`);
  const snap = await get(roomRef);
  if (!snap.exists()) {
    throw new Error("Room not found.");
  }

  const room = snap.val();
  if (room.status !== "waiting") {
    throw new Error("Game already in progress.");
  }

  const playerRef = ref(db, `rooms/${code}/players/${user.uid}`);
  await set(playerRef, {
    name: cleanName,
    cardCount: 0,
    calledUno: false,
    joinedAt: Date.now()
  });

  const order = Array.isArray(room.playerOrder)
    ? [...room.playerOrder]
    : Object.keys(room.players || {});
  if (!order.includes(user.uid)) {
    order.push(user.uid);
    await update(roomRef, { playerOrder: order });
  }

  await onDisconnect(playerRef).remove();
  return { roomCode: code, uid: user.uid };
}

export function subscribePublicRooms(callback) {
  const publicQuery = query(
    ref(db, "rooms"),
    orderByChild("isPublic"),
    equalTo(true)
  );
  return onValue(publicQuery, (snap) => {
    const rooms = [];
    if (snap.exists()) {
      snap.forEach((child) => {
        const data = child.val();
        if (data.status === "waiting") {
          rooms.push({
            code: child.key,
            playerCount: Object.keys(data.players || {}).length
          });
        }
      });
    }
    callback(rooms);
  });
}

export function subscribeRoom(roomCode, callback) {
  return onValue(ref(db, `rooms/${roomCode}`), (snap) => {
    callback(snap.exists() ? snap.val() : null);
  });
}

export function subscribeHand(roomCode, uid, callback) {
  return onValue(ref(db, `hands/${roomCode}/${uid}`), (snap) => {
    const raw = snap.exists() ? snap.val() : [];
    callback(Array.isArray(raw) ? raw : Object.values(raw));
  });
}

export async function startGame(roomCode, roomData) {
  const playerIds = Object.keys(roomData.players || {});
  if (playerIds.length < 2) {
    throw new Error("Need at least 2 players to start.");
  }

  let deck = createDeck();
  const handWrites = [];
  const playerUpdates = {};

  for (const uid of playerIds) {
    const dealtCards = deck.splice(0, 7);
    handWrites.push(set(ref(db, `hands/${roomCode}/${uid}`), dealtCards));
    playerUpdates[`players/${uid}/cardCount`] = 7;
    playerUpdates[`players/${uid}/calledUno`] = false;
  }

  let firstCard = deck.pop();
  while (firstCard.color === "wild") {
    deck.unshift(firstCard);
    deck = shuffle(deck);
    firstCard = deck.pop();
  }

  await Promise.all(handWrites);
  await update(ref(db, `rooms/${roomCode}`), {
    ...playerUpdates,
    status: "playing",
    playerOrder: playerIds,
    currentTurn: playerIds[0],
    direction: 1,
    topCard: firstCard,
    activeColor: firstCard.color,
    discardPile: [firstCard],
    deck,
    winner: null
  });
}

export async function cleanupRoomIfEmpty(roomCode, roomData) {
  if (!roomData || roomData.status === "waiting") return;
  const remaining = Object.keys(roomData.players || {});
  if (remaining.length === 0) {
    await remove(ref(db, `rooms/${roomCode}`));
    await remove(ref(db, `hands/${roomCode}`));
  }
}
