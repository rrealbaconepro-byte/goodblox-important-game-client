// GoodBlox Firebase Web SDK initialization.
// External module keeps initialization compatible with the page CSP.
import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";

const firebaseConfig = {
  apiKey: "AIzaSyASPTQnqLceSVjwJcJnQ6b7xglcTMf9v4",
  authDomain: "goodblox-7f743.firebaseapp.com",
  projectId: "goodblox-7f743",
  storageBucket: "goodblox-7f743.firebasestorage.app",
  messagingSenderId: "169203662686",
  appId: "1:169203662686:web:652be6d99dcc89cfc299cf",
  measurementId: "G-3TBS3REELE"
};

try {
  const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
  window.goodbloxFirebaseApp = app;
  window.dispatchEvent(new Event("goodblox-firebase-ready"));
} catch (error) {
  console.error("[firebase] Initialization failed:", error);
  window.dispatchEvent(new CustomEvent("goodblox-firebase-error", {
    detail: { message: error?.message || "Firebase initialization failed." }
  }));
}
