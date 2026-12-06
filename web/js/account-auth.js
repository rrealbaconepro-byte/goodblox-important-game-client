/* GoodBlox account login + HttpOnly shared session cookie + temporary Guest Mode.
 * Guest Mode never creates a Firebase account or server session.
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
const actions = $('accountActionButtons');
const openLoginButton = $('accountLoginOpenButton');
const quickGuestButton = $('accountGuestQuickButton');
const closeLoginButton = $('accountLoginCloseButton');
const status = message => {
  const el = $('accountLoginStatus');
  if (el) el.textContent = message || '';
};

let firebaseAuth = null;
let sessionCheckFinished = false;

function getFirebaseAuth() {
  if (firebaseAuth) return firebaseAuth;
  const app = window.goodbloxFirebaseApp;
  if (!app) throw new Error('Firebase did not initialize. Reload the game and try again.');
  firebaseAuth = getAuth(app);
  return firebaseAuth;
}

function setPlayerName(username, avatar) {
  if (!window.RBLXplayer) return;
  window.RBLXplayer.name = username;
  const defaults = { head: 1, torso: 26, arms: 26, legs: 26 };
  window.RBLXplayer.colors = { ...defaults, ...(avatar?.colors || {}) };
  window.RBLXplayer.face = avatar?.face || null;
  window.RBLXplayer.tshirt = avatar?.tshirt || null;
  try { localStorage.removeItem('RBLXstartpage'); } catch (_) {}
  if (typeof window.RBLXrefreshAvatar === 'function') window.RBLXrefreshAvatar();
}

function showSignedIn(label) {
  const signedIn = $('gameSignedIn');
  if (signedIn) signedIn.textContent = label;
  const signOutButton = $('gameSignOut');
  if (signOutButton) {
    const active = !!(window.GB_ACCOUNT || window.GB_GUEST?.guest);
    signOutButton.hidden = !active;
    signOutButton.textContent = window.GB_GUEST ? 'Exit Guest Mode' : 'Sign out';
  }
}

function applyAccount(account) {
  window.GB_GUEST = null;
  window.GB_ACCOUNT = account;
  setPlayerName(account.username, account.avatar);

  const name = $('userName');
  if (name) {
    name.value = account.username;
    name.disabled = true;
  }
  showSignedIn('Signed in as ' + account.username);
  if (gate) gate.hidden = true;
  if (actions) actions.hidden = true;
  window.dispatchEvent(new CustomEvent('goodblox-account', { detail: account }));
}

function applyGuest() {
  // Generate an inclusive four-digit number (1000–9999).
  const username = 'Guest ' + (1000 + Math.floor(Math.random() * 9000));
  window.GB_ACCOUNT = null;
  window.GB_GUEST = { guest: true, username };

  setPlayerName(username, null);
  const name = $('userName');
  if (name) {
    name.value = username;
    name.disabled = true;
  }

  // Guests may browse/play, but the registered-account upload controls stay unavailable.
  for (const id of ['uploadGameTitle', 'uploadGameFile', 'uploadGameButton']) {
    const control = $(id);
    if (control) {
      control.disabled = true;
      if (id !== 'uploadGameButton') control.hidden = true;
    }
  }
  const uploadStatus = $('gameUploadStatus');
  if (uploadStatus) uploadStatus.textContent = 'Sign in with a GoodBlox account to upload games.';
  showSignedIn('Playing as ' + username + ' (Guest)');
  if (gate) gate.hidden = true;
  if (actions) actions.hidden = true;
  status('');
  window.dispatchEvent(new CustomEvent('goodblox-guest', {
    detail: { guest: true, username }
  }));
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
    } else {
      if (gate) gate.hidden = true;
      if (actions) actions.hidden = false;
      for (const id of ['uploadGameTitle', 'uploadGameFile', 'uploadGameButton']) {
        const control = $(id); if (control) control.disabled = true;
      }
      showSignedIn('Not signed in. Log in or continue as a guest.');
    }
  } catch (_) {
    if (gate) gate.hidden = true;
    if (actions) actions.hidden = false;
    for (const id of ['uploadGameTitle', 'uploadGameFile', 'uploadGameButton']) {
      const control = $(id); if (control) control.disabled = true;
    }
    showSignedIn('Could not check sign-in. You can still continue as a guest.');
  } finally {
    sessionCheckFinished = true;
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
    if (auth?.currentUser) {
      try { await signOut(auth); } catch (_) {}
    }
    if (button) {
      button.disabled = false;
      button.textContent = 'Log In';
    }
  }
});

function startGuestMode() {
  // Do not allow guest mode to race a still-pending session check.
  if (!sessionCheckFinished) {
    status('Checking your GoodBlox session. Please try again in a moment.');
    return;
  }
  applyGuest();
}

openLoginButton?.addEventListener('click', () => {
  if (gate) gate.hidden = false;
  status('');
  $('accountUsername')?.focus();
});
closeLoginButton?.addEventListener('click', () => { if (gate) gate.hidden = true; });
quickGuestButton?.addEventListener('click', startGuestMode);

$('gameSignOut')?.addEventListener('click', async () => {
  if (window.GB_GUEST?.guest) {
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
