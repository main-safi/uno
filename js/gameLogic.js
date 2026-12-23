const COLORS = ["red", "blue", "green", "yellow"];
const NUMBERS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
const ACTIONS = ["skip", "reverse", "+2"];

export function createDeck() {
  const deck = [];

  for (const color of COLORS) {
    deck.push({ color, value: "0" });
    for (const num of NUMBERS.slice(1)) {
      deck.push({ color, value: num });
      deck.push({ color, value: num });
    }
    for (const action of ACTIONS) {
      deck.push({ color, value: action });
      deck.push({ color, value: action });
    }
  }

  for (let i = 0; i < 4; i++) {
    deck.push({ color: "wild", value: "wild" });
    deck.push({ color: "wild", value: "+4" });
  }

  return shuffle(deck);
}

export function shuffle(items) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function isValidPlay(card, topCard, activeColor) {
  if (!card || !topCard) return false;
  if (card.color === "wild") return true;
  if (card.color === activeColor) return true;
  if (card.value === topCard.value) return true;
  return false;
}

export function getNextPlayerIndex(order, currentUid, direction, steps = 1) {
  const count = order.length;
  if (count === 0) return 0;
  const currentIdx = Math.max(0, order.indexOf(currentUid));
  const nextIdx = (((currentIdx + direction * steps) % count) + count) % count;
  return nextIdx;
}

export function formatCardLabel(value) {
  const labels = {
    skip: "⊘",
    reverse: "⇄",
    "+2": "+2",
    wild: "W",
    "+4": "+4"
  };
  return labels[value] || value;
}
