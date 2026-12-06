/* Public GoodBlox game library. Authentication is the shared HttpOnly cookie. */
const $ = id => document.getElementById(id);
const status = message => { const el = $('gameUploadStatus'); if (el) el.textContent = message; };

async function refreshGames() {
  const list = $('communityGames');
  if (!list) return;
  list.textContent = 'Loading community games…';
  try {
    const response = await fetch('/api/games', { credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load games.');
    list.replaceChildren();
    if (!data.games.length) { list.textContent = 'No uploaded games yet.'; return; }
    for (const game of data.games) {
      const row = document.createElement('div');
      row.className = 'pl';
      const link = document.createElement('a');
      link.href = '/web/?game=' + encodeURIComponent(game.id) + '&place=' + encodeURIComponent(game.title || 'Untitled place');
      link.style.color = 'inherit';
      link.style.textDecoration = 'none';
      const title = document.createElement('b');
      title.textContent = game.title || 'Untitled place';
      const meta = document.createElement('span');
      meta.textContent = ' · by ' + (game.ownerName || 'Player') + ' · ' +
        Number(game.playedCount || 0).toLocaleString() + ' plays · ' +
        Math.ceil((game.size || 0) / 1024) + ' KB';
      link.append(title, meta);
      row.append(link);
      list.append(row);
    }
  } catch (error) { list.textContent = error.message; }
}

function updateAccount(account) {
  const signedIn = $('gameSignedIn');
  if (signedIn) signedIn.textContent = account?.username ? 'Signed in as ' + account.username : 'Sign in required.';
  if ($('gameSignOut')) $('gameSignOut').hidden = !account?.username;
  if ($('uploadGameButton')) $('uploadGameButton').disabled = !account?.username;
}
window.addEventListener('goodblox-account', event => updateAccount(event.detail));
if (window.GB_ACCOUNT) updateAccount(window.GB_ACCOUNT);

$('uploadGameButton')?.addEventListener('click', async () => {
  if (!window.GB_ACCOUNT?.username) return status('Sign in with your GoodBlox account first.');
  const file = $('uploadGameFile')?.files?.[0];
  if (!file) return status('Choose an .rbxlx XML place first.');
  if (file.size > 32 * 1024 * 1024) return status('Maximum upload size is 32 MB.');
  const body = new FormData();
  body.append('game', file);
  body.append('title', $('uploadGameTitle').value.trim());
  try {
    status('Uploading…');
    const response = await fetch('/api/games', { method: 'POST', credentials: 'same-origin', body });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Upload failed.');
    status('Game saved to your GoodBlox game library.');
    $('uploadGameFile').value = '';
    await refreshGames();
  } catch (error) { status(error.message); }
});
$('refreshCommunityGames')?.addEventListener('click', refreshGames);
refreshGames();
