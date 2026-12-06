/* GoodBlox account login + HttpOnly shared session cookie.
 * Guest Mode is local and temporary: it does not create a Firebase account,
 * issue a session cookie, or grant registered-account permissions.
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
const guestButton = $('guestModeButton');
const status = message => {
  const el = $('accountLoginStatus');
  if (el) el.textContent = message || '';
};

let firebaseAuth = null;
let guestModeActive = false;

function getFirebaseAuth() {
  if (firebaseAuth) return firebaseAuth;
  const app = window.goodbloxFirebaseApp;
  if (!app) throw new Error('Firebase did not initialize. Reload the game and try again.');
  firebaseAuth = getAuth(app);
  return firebaseAuth;
}

function setPlayerName(username) {
  if (window.RBLXplayer) {
    window.RBLXplayer.name = username;
    try {
      localStorage.setItem('RBLXstartpage', JSON.stringify(window.RBLXplayer));
    } catch (_) {}
    if (typeof window.RBLXrefreshAvatar === 'function') {
      window.RBLXrefreshAvatar();
    }
  }
  const name = $('userName');
  if (name) {
    name.value = username;
    name.disabled = true;
  }
}

function applyAccount(account) {
  guestModeActive = false;
  window.GB_GUEST = null;
  window.GB_ACCOUNT = account;

  if (account.avatar && typeof account.avatar === 'object' && window.RBLXplayer) {
    window.RBLXplayer.colors = {
      ...window.RBLXplayer.colors,
      ...(account.avatar.colors || {})
    };
    window.RBLXplayer.face = account.avatar.face || null;
    window.RBLXplayer.tshirt = account.avatar.tshirt || null;
  }

  setPlayerName(account.username);

  const signedIn = $('gameSignedIn');
  if (signedIn) signedIn.textContent = 'Signed in as ' + account.username;

  const signOutButton = $('gameSignOut');
  if (signOutButton) {
    signOutButton.hidden = false;
    signOutButton.textContent = 'Sign Out';
  }

  if (gate) gate.hidden = true;
  window.dispatchEvent(new CustomEvent('goodblox-account', { detail: account }));
}

function enterGuestMode() {
  // A four-digit value from 1000 through 9999, generated only for this visit.
  const username = 'Guest ' + String(Math.floor(1000 + Math.random() * 9000));

  guestModeActive = true;
  window.GB_ACCOUNT = null;
  window.GB_GUEST = { guest: true, username };

  setPlayerName(username);

  const signedIn = $('gameSignedIn');
  if (signedIn) signedIn.textContent = 'Playing as ' + username;

  const signOutButton = $('gameSignOut');
  if (signOutButton) {
    signOutButton.hidden = false;
    signOutButton.textContent = 'Exit Guest Mode';
  }

  // Tell other client modules this is a guest, not a registered account.
  window.dispatchEvent(new CustomEvent('goodblox-guest', {
    detail: { guest: true, username }
  }));

  if (gate) gate.hidden = true;
  status('');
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
    } else if (gate && !guestModeActive) {
      gate.hidden = false;
    }
  } catch (_) {
    if (gate && !guestModeActive) gate.hidden = false;
    status('Could not contact GoodBlox. Check your connection and try again.');
  }
}

guestButton?.addEventListener('click', event => {
  event.preventDefault();
  if (guestButton.disabled) return;
  enterGuestMode();
});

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
  if (guestButton) guestButton.disabled = true;
  status('');

  let auth = null;
  try {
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

    auth = getFirebaseAuth();
    await setPersistence(auth, inMemoryPersistence);
    const credential = await signInWithCustomToken(auth, loginData.customToken);
    const idToken = await credential.user.getIdToken(true);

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

    if (passwordInput) passwordInput.value = '';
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
    if (auth && auth.currentUser) {
      try { await signOut(auth); } catch (_) {}
    }
    if (button) {
      button.disabled = false;
      button.textContent = 'Log In';
    }
    if (guestButton) guestButton.disabled = false;
  }
});

$('gameSignOut')?.addEventListener('click', async () => {
  // Guest sessions are intentionally temporary and have no server cookie.
  if (guestModeActive || window.GB_GUEST?.guest) {
    window.location.reload();
    return;
  }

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

// Keep the gate visible until the server confirms the HttpOnly session cookie.
checkSession();
