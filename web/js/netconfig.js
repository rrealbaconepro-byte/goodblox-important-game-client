/* Multiplayer relay hosted on the Goodblox Render service.
 * The client requests /rooms over HTTPS and connects to /play over WSS.
 */
(function () {
  "use strict";

  var relay = "https://goodblox-important-game-client.onrender.com";

  window.RBLX_RELAY_URL = relay;
  window.RBLX_NET_CONFIG = {
    relay: relay
  };
})();
