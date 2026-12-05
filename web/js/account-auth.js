/* GoodBlox account login + HttpOnly shared session cookie. */
const $ = id => document.getElementById(id);
const gate = $('accountGate');
const form = $('accountLoginForm');
const status = message => { const el = $('accountLoginStatus'); if (el) el.textContent = message || ''; };

function applyAccount(account) {
  window.GB_ACCOUNT = account;
  if (window.RBLXplayer) {
    window.RBLXplayer.name = account.username;
    if (account.avatar && typeof account.avatar === 'object') {
      window.RBLXplayer.colors = { ...window.RBLXplayer.colors, ...(account.avatar.colors || {}) };
      window.RBLXplayer.face = account.avatar.face || null;
      window.RBLXplayer.tshirt = account.avatar.tshirt || null;
    }
    try { localStorage.setItem('RBLXstartpage', JSON.stringify(window.RBLXplayer)); } catch (_) {}
    if (typeof window.RBLXrefreshAvatar === 'function') window.RBLXrefreshAvatar();
  }
  const name = $('userName');
  if (name) { name.value = account.username; name.disabled = true; }
  const signedIn = $('gameSignedIn');
  if (signedIn) signedIn.textContent = 'Signed in as ' + account.username;
  if (gate) gate.hidden = true;
  window.dispatchEvent(new CustomEvent('goodblox-account', { detail: account }));
}

async function checkSession() {
  try {
    const response = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (response.ok && data.authenticated && data.username) applyAccount(data);
    else if (gate) gate.hidden = false;
  } catch (_) {
    if (gate) gate.hidden = false;
    status('Could not contact GoodBlox. Check your connection and try again.');
  }
}

form?.addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('accountLoginButton');
  const username = $('accountUsername').value.trim();
  const password = $('accountPassword').value;
  if (!username || !password) return status('Enter your GoodBlox username and password.');
  button.disabled = true;
  button.textContent = 'Logging in…';
  status('');
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.error || 'Login failed.');
    $('accountPassword').value = '';
    applyAccount({ authenticated: true, username: data.username });
  } catch (error) {
    status(error.message || 'Could not log in.');
  } finally {
    button.disabled = false;
    button.textContent = 'Log In';
  }
});

$('gameSignOut')?.addEventListener('click', async () => {
  try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }); }
  finally { window.location.reload(); }
});

// The gate is visible immediately; it is dismissed only after the server verifies the cookie.
checkSession();
