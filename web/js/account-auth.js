/* GoodBlox account login + HttpOnly shared session cookie.
 * Firebase custom-token exchange runs in the browser SDK, using the same
 * Firebase config as the rest of the game client. The server never needs
 * FIREBASE_WEB_API_KEY for this login flow.
 */
import {
  getAuth,
  inMemoryPersistence,
  setPersistence,
  signInWithCustomToken,
  signOut
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';

const $ = id => document.getElementById(id);
const gate = $('accountGate');
const form = $('accountLoginForm');
const status = message => {
  const el = $('accountLoginStatus');
  if (el) el.textContent = message || '';
};

let firebaseAuth = null;

function getFirebaseAuth() {
  if (firebaseAuth) return firebaseAuth;
  const app = window.goodbloxFirebaseApp;
  if (!app) throw new Error('Firebase did not initialize. Reload the game and try again.');
  firebaseAuth = getAuth(app);
  return firebaseAuth;
}

function applyAccount(account) {
  window.GB_ACCOUNT = account;
  if (window.RBLXplayer) {
    window.RBLXplayer.name = account.username;
    if (account.avatar && typeof account.avatar === 'object') {
      window.RBLXplayer.colors = {
        ...window.RBLXplayer.colors,
        ...(account.avatar.colors || {})
      };
      window.RBLXplayer.face = account.avatar.face || null;
      window.RBLXplayer.tshirt = account.avatar.tshirt || null;
    }
    try {
      localStorage.setItem('RBLXstartpage', JSON.stringify(window.RBLXplayer));
    } catch (_) {}
    if (typeof window.RBLXrefreshAvatar === 'function') window.RBLXrefreshAvatar();
  }
  const name = $('userName');
  if (name) {
    name.value = account.username;
    name.disabled = true;
  }
  const signedIn = $('gameSignedIn');
  if (signedIn) signedIn.textContent = 'Signed in as ' + account.username;
  if (gate) gate.hidden = true;
  window.dispatchEvent(new CustomEvent('goodblox-account', { detail: account }));
}

async function checkSession() {
  try {
    const response = await fetch('/api/auth/me', {
      credentials: 'same-origin',
      cache: 'no-store'
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok && data.authenticated && data.username) {
      applyAccount(data);
    } else if (gate) {
      gate.hidden = false;
    }
  } catch (_) {
    if (gate) gate.hidden = false;
    status('Could not contact GoodBlox. Check your connection and try again.');
  }
}

form?.addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('accountLoginButton');
  const usernameInput = $('accountUsername');
  const passwordInput = $('accountPassword');
  const username = usernameInput?.value.trim() || '';
  const password = passwordInput?.value || '';

  if (!username || !password) {
    status('Enter your GoodBlox username and password.');
    return;
  }

  if (button) {
    button.disabled = true;
    button.textContent = 'Logging in…';
  }
  status('');

  let auth = null;
  try {
    // Ask the main GoodBlox website to verify the username/password.
    const loginResponse = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const loginData = await loginResponse.json().catch(() => ({}));
    if (!loginResponse.ok || !loginData.ok || !loginData.customToken) {
      throw new Error(loginData.error || 'GoodBlox could not verify this login.');
    }

    // Exchange the custom token with the Firebase Web SDK, using the exact
    // app configuration initialized by web/index.html.
    auth = getFirebaseAuth();
    await setPersistence(auth, inMemoryPersistence);
    const credential = await signInWithCustomToken(auth, loginData.customToken);
    const idToken = await credential.user.getIdToken(true);

    // The server verifies this ID token and sets the HttpOnly shared cookie.
    const sessionResponse = await fetch('/api/auth/session', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ idToken })
    });
    const sessionData = await sessionResponse.json().catch(() => ({}));
    if (!sessionResponse.ok || !sessionData.ok) {
      throw new Error(sessionData.error || 'GoodBlox could not create your game session.');
    }

    passwordInput.value = '';
    applyAccount(sessionData);
  } catch (error) {
    const code = String(error?.code || '');
    let message = error?.message || 'Could not log in. Please try again.';
    if (code === 'auth/invalid-api-key') {
      message = 'Firebase rejected the Web API key in web/index.html. Copy the apiKey directly from the Firebase Console.';
    } else if (code === 'auth/invalid-custom-token' || code === 'auth/custom-token-mismatch') {
      message = 'The main GoodBlox website returned a token for a different Firebase project. The Firebase project settings must match.';
    } else if (code === 'auth/network-request-failed') {
      message = 'Could not reach Firebase. Check your connection and try again.';
    }
    status(message);
  } finally {
    // The browser only needs the ID token for the cookie exchange. Do not
    // leave a second persistent Firebase login in browser storage.
    if (auth && auth.currentUser) {
      try { await signOut(auth); } catch (_) {}
    }
    if (button) {
      button.disabled = false;
      button.textContent = 'Log In';
    }
  }
});

$('gameSignOut')?.addEventListener('click', async () => {
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store'
    });
  } finally {
    window.location.reload();
  }
});

// The gate stays visible until the server confirms the HttpOnly session cookie.
checkSession();
