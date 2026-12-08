import {
  GoogleAuthProvider,
  signInWithPopup,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  createUserWithEmailAndPassword
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { initializeApp, deleteApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { doc, getDoc } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { auth, db, firebaseConfig } from "./firebase-config.js";

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export async function loginWithGoogle() {
  return signInWithPopup(auth, googleProvider);
}

export async function loginWithEmail(email, password) {
  return signInWithEmailAndPassword(auth, email.trim().toLowerCase(), password);
}

export async function logoutUser() {
  return signOut(auth);
}

/**
 * Lets an Admin create an Email/Password login for an operator
 * using a temporary secondary Firebase instance (Admin stays signed in).
 */
export async function adminCreateAuthAccount(email, tempPassword) {
  const helperApp = initializeApp(firebaseConfig, `Helper_${Date.now()}`);
  const helperAuth = getAuth(helperApp);
  try {
    await createUserWithEmailAndPassword(helperAuth, email.trim().toLowerCase(), tempPassword);
  } finally {
    await signOut(helperAuth).catch(() => {});
    await deleteApp(helperApp).catch(() => {});
  }
}

export function watchAuthState(onReady, onDenied, onSignedOut) {
  onAuthStateChanged(auth, async (user) => {
    if (!user || !user.email) {
      onSignedOut();
      return;
    }
    const emailKey = user.email.toLowerCase();
    try {
      const snap = await getDoc(doc(db, "users", emailKey));
      if (!snap.exists() || snap.data().active !== true) {
        await signOut(auth);
        onDenied(`Access denied for ${emailKey}. Please ask an Admin to activate your account.`);
        return;
      }
      onReady({ uid: user.uid, ...snap.data(), email: emailKey });
    } catch (err) {
      console.error("Auth profile fetch error:", err);
      await signOut(auth);
      onDenied(`Unable to verify account (${emailKey}). Check Firestore rules & user record.`);
    }
  });
}
