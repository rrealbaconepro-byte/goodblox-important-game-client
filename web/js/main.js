GOODBLOX — main.js targeted replacement

Repository: rrealbaconepro-byte/goodblox-important-game-client
File: web/js/main.js

Find this exact function at the bottom of main.js:

window.RBLXstartNetworkGame = async function (payload) {
  if (!payload || !payload.session) return;
  await joinPlace(payload.session.place, null, payload);
};

Replace that whole function with:

window.RBLXstartNetworkGame = async function (payload) {
  if (!payload || !payload.session) return;

  const params = new URLSearchParams(window.location.search);
  const gameId = params.get('game');

  if (gameId && !gameId.startsWith('builtin:')) {
    const response = await fetch(
      '/api/games/' + encodeURIComponent(gameId) + '/content',
      { credentials: 'include', cache: 'no-store' }
    );

    if (!response.ok) {
      throw new Error('Could not download this community game (HTTP ' +
        response.status + ').');
    }

    const placeXml = await response.text();
    if (!placeXml || !/<roblox[\s>]/i.test(placeXml)) {
      throw new Error('The uploaded game file is not valid XML place data.');
    }

    await joinPlace(payload.session.place, placeXml, payload);
    return;
  }

  await joinPlace(payload.session.place, null, payload);
};

Do not replace any other part of main.js.
