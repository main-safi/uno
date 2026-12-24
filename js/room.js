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

const EMPTY_ROOM_GRACE_MS = 60 * 1000;     // 1 minute for 0-player ghost rooms
const SOLO_ROOM_TTL_MS = 5 * 60 * 1000;    // 5 minutes for host-only rooms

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

export async function purgeStaleRoom(code, roomData) {
  if (!code || !roomData) return false;

  const players = roomData.players || {};
  const playerIds = Object.keys(players);
  const now = Date.now();

  const isEmpty = playerIds.length === 0;
  const noHost = !roomData.hostId || (isEmpty && !players[roomData.hostId]);
  const emptyTooLong =
    isEmpty &&
    roomData.emptySince &&
    now - roomData.emptySince >= EMPTY_ROOM_GRACE_MS;

  const isSoloHost =
    playerIds.length === 1 && playerIds[0] === roomData.hostId;
  const soloTooLong =
    isSoloHost &&
    roomData.soloSince &&
    now - roomData.soloSince >= SOLO_ROOM_TTL_MS;

  if (emptyTooLong || soloTooLong || (isEmpty && noHost && now - (roomData.createdAt || now) >= EMPTY_ROOM_GRACE_MS)) {
    await remove(ref(db, `hands/${code}`)).catch(() => {});
    await remove(ref(db, `rooms/${code}`)).catch(() => {});
    return true;
  }

  if (isEmpty && !roomData.emptySince) {
    await update(ref(db, `rooms/${code}`), { emptySince: now }).catch(() => {});
  } else if (!isEmpty && roomData.emptySince) {
    await update(ref(db, `rooms/${code}`), { emptySince: null }).catch(() => {});
  }

  return false;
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
    soloSince: Date.now(),
    emptySince: null,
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
  }

  await update(roomRef, {
    playerOrder: order,
    emptySince: null,
    soloSince: order.length > 1 ? null : room.soloSince || Date.now()
  });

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
        if (!data) return;

        const playerIds = Object.keys(data.players || {});
        const playerCount = playerIds.length;

        // Clean up empty/inactive ghost rooms in the background
        if (playerCount === 0 || (playerCount === 1 && playerIds[0] === data.hostId)) {
          purgeStaleRoom(child.key, data).catch(() => {});
        }

        // Only show waiting rooms that have at least 1 active player and a host
        if (data.status === "waiting" && playerCount > 0 && data.hostId) {
          rooms.push({
            code: child.key,
            playerCount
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
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object"
        ? Object.values(raw)
        : [];
    callback(list.filter((c) => c && typeof c === "object"));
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
    winner: null,
    soloSince: null,
    emptySince: null
  });
}

export async function cleanupRoomIfEmpty(roomCode, roomData) {
  if (!roomData) return;
  const remaining = Object.keys(roomData.players || {});
  if (remaining.length === 0) {
    await purgeStaleRoom(roomCode, roomData);
  }
}
