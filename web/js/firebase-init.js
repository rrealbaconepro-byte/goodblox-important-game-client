// GoodBlox Firebase Web SDK initialization.
// Keep this as an external module: the page CSP permits same-origin scripts.
import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAnalytics } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-analytics.js";

const firebaseConfig = {
  apiKey: "AIzaSyASPTQnqzLceSVjwJcJnQ6b7xglcTMf9v4",
  authDomain: "goodblox-7f743.firebaseapp.com",
  projectId: "goodblox-7f743",
  storageBucket: "goodblox-7f743.firebasestorage.app",
  messagingSenderId: "169203662686",
  appId: "1:169203662686:web:652be6d99dcc89cfc299cf",
  measurementId: "G-3TBS3REELE"
};

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
window.goodbloxFirebaseApp = app;

// Analytics is optional and must never prevent account login.
try {
  window.goodbloxFirebaseAnalytics = getAnalytics(app);
} catch (error) {
  console.warn("[firebase] Analytics unavailable:", error?.message || error);
}

window.dispatchEvent(new Event("goodblox-firebase-ready"));
