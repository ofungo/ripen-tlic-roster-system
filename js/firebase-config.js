import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

export const firebaseConfig = {
  apiKey: "AIzaSyDWQRMJKHegoZgmnn1kgKxcqZUlIVsTTOM",
  authDomain: "ripen-tlic-roster-system.firebaseapp.com",
  projectId: "ripen-tlic-roster-system",
  storageBucket: "ripen-tlic-roster-system.firebasestorage.app",
  messagingSenderId: "710215080712",
  appId: "1:710215080712:web:1ba3f2af46bda485526abd"
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
