import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getDatabase,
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
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js";

const firebaseConfig = {
  apiKey: "AIzaSyCjrQHgN8_AtlsPTr5hBFe_5_ZlMZQ44NE",
  authDomain: "uno-online-263cf.firebaseapp.com",
  databaseURL: "https://uno-online-263cf-default-rtdb.firebaseio.com/",
  projectId: "uno-online-263cf",
  appId: "1:266347159615:web:c03f32f0a5ddba4a10d88a"
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getDatabase(app);

export const dbRefs = {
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
};

export async function ensureAuth() {
  if (auth.currentUser) return auth.currentUser;
  const cred = await signInAnonymously(auth);
  return cred.user;
}
