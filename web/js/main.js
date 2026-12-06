GOODBLOX main.js — targeted replacement

Find this exact block at the bottom of web/js/main.js:

window.RBLXstartNetworkGame = async function (payload) {
  if (!payload || !payload.session) return;
  await joinPlace(payload.session.place, null, payload);
};

Replace ONLY that block with:

window.RBLXstartNetworkGame = async function (payload) {
  if (!payload || !payload.session) return;

  const params = new URLSearchParams(window.location.search);
  const gameId = params.get('game');

  // Community uploads are stored by the game-client server as XML place files.
  // Fetch the uploaded place before starting the host/client simulation.
  if (gameId && !gameId.startsWith('builtin:')) {
    const response = await fetch(
      '/api/games/' + encodeURIComponent(gameId) + '/content',
      {
        credentials: 'include',
        cache: 'no-store'
      }
    );

    if (!response.ok) {
      throw new Error(
        'Could not download this community game (HTTP ' + response.status + ').'
      );
    }

    const placeXml = await response.text();
    if (!placeXml || !/<roblox[\s>]/i.test(placeXml)) {
      throw new Error('The uploaded game file is not valid XML place data.');
    }

    await joinPlace(payload.session.place, placeXml, payload);
    return;
  }

  // Built-in places continue to load from the bundled place registry.
  await joinPlace(payload.session.place, null, payload);
};

Do not replace the rest of main.js.
Repository destination: web/js/main.js
