/* Goodblox multiplayer relay — same-origin for both Render and custom domain */
(function () {
  'use strict';

  /*
   * Use whichever hostname served the game page.
   * This makes multiplayer use:
   * - https://goodblox-important-game-client.onrender.com/rooms and /play
   * - https://player.goodblox.xyz.ci/rooms and /play
   *
   * Both hostnames must be added to the SAME Render web service.
   */
  window.RBLX_NET_CONFIG = {
    relay: window.location.origin
  };
})();
