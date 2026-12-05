/* Goodblox user game library. Firebase Auth signs users in; uploads go through
   the server so Admin credentials never reach the browser. */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js';
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';

const firebaseConfig = {
  apiKey: 'AIzaSyASVTQnqzLceSVjwJcJnQ6b7xglcTMf9v4',
  authDomain: 'goodblox-7f743.firebaseapp.com',
  projectId: 'goodblox-7f743',
  storageBucket: 'goodblox-7f743.firebasestorage.app',
  messagingSenderId: '169203662686',
  appId: '1:169203662686:web:652be6d99dcc89cfc299cf'
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const $ = id => document.getElementById(id);
const status = message => { const el = $('gameUploadStatus'); if (el) el.textContent = message; };

async function refreshGames() {
  const list = $('communityGames');
  if (!list) return;
  list.textContent = 'Loading community games…';
  try {
    const response = await fetch('/api/games', { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load games.');
    list.replaceChildren();
    if (!data.games.length) { list.textContent = 'No uploaded games yet.'; return; }
    for (const game of data.games) {
      const row = document.createElement('div');
      row.className = 'pl';
      const title = document.createElement('b'); title.textContent = game.title || 'Untitled place';
      const meta = document.createElement('span'); meta.textContent = ' · ' + Math.ceil((game.size || 0) / 1024) + ' KB';
      row.append(title, meta); list.append(row);
    }
  } catch (error) { list.textContent = error.message; }
}

onAuthStateChanged(auth, user => {
  const signedIn = $('gameSignedIn');
  const login = $('gameLoginForm');
  if (signedIn) signedIn.textContent = user ? 'Signed in: ' + (user.email || 'GoodBlox user') : 'Sign in to upload games.';
  if (login) login.hidden = !!user;
  if ($('gameSignOut')) $('gameSignOut').hidden = !user;
  if ($('uploadGameButton')) $('uploadGameButton').disabled = !user;
});

$('gameLoginForm')?.addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await signInWithEmailAndPassword(auth, $('gameEmail').value.trim(), $('gamePassword').value);
    status('Signed in.');
  } catch (error) { status(error.message); }
});
$('gameSignOut')?.addEventListener('click', () => signOut(auth).catch(error => status(error.message)));
$('uploadGameButton')?.addEventListener('click', async () => {
  const user = auth.currentUser;
  const file = $('uploadGameFile')?.files?.[0];
  if (!user) return status('Sign in first.');
  if (!file) return status('Choose an .rbxlx XML place first.');
  if (file.size > 32 * 1024 * 1024) return status('Maximum upload size is 32 MB.');
  const body = new FormData();
  body.append('game', file);
  body.append('title', $('uploadGameTitle').value.trim());
  try {
    status('Uploading…');
    const token = await user.getIdToken();
    const response = await fetch('/api/games', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Upload failed.');
    status('Game saved to your GoodBlox game library.');
    $('uploadGameFile').value = '';
    await refreshGames();
  } catch (error) { status(error.message); }
});
$('refreshCommunityGames')?.addEventListener('click', refreshGames);
refreshGames();
