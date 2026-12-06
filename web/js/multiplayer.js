/* ============================================================
 * multiplayer.js  Play Solo / Play chooser, server browser, and the
 * private relay session handshake.
 *
 * The relay is a star: this client either hosts a room or joins one. It
 * never opens a peer-to-peer connection and never receives a peer address.
 * Gameplay state replication is layered on top of this session later; this
 * file owns the lobby and room lifecycle.
 * ============================================================ */
(function () {
  "use strict";

  var els = {};
  var state = {
    place: null,
    gameId: null,
    onSolo: null,
    browsing: false,
    fetching: false,
    pollTimer: null,
    ws: null,
    session: null,
    mode: null,
    connectTimer: null,
    leaving: false,
    headless: false,
    autoLaunchStarted: false
  };

  function $(id) { return document.getElementById(id); }
  function setText(el, text) { if (el) el.textContent = text == null ? '' : String(text); }
  function show(el, on) { if (el) el.style.display = on ? 'flex' : 'none'; }
  function showQuickPlayLoading() {
    var bar = $('loadingBar');
    if (!bar) return;
    if (!window.__gbQuickPlayStartedAt) window.__gbQuickPlayStartedAt = Date.now();
    bar.style.display = 'flex';
  }

  function relayBase() {
    var cfg = window.RBLX_NET_CONFIG || {};
    return String(cfg.relay || '').replace(/\/+$/, '');
  }

  function httpBase(base) {
    return base.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:');
  }

  function wsBase(base) {
    return base.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  }

  function clientName() {
    var name = (window.RBLXplayer && window.RBLXplayer.name) || 'Player1';
    if (window.RBLXnamepolicy) name = window.RBLXnamepolicy.clean(name);
    return name;
  }

  function cleanPlayer(p) {
    if (!p || typeof p !== 'object') return null;
    if (typeof p.id !== 'string' || typeof p.name !== 'string') return null;
    var name = window.RBLXnamepolicy
      ? window.RBLXnamepolicy.clean(p.name, 'Player')
      : p.name.slice(0, 40);
    var avatar = null;
    if (p.avatar && typeof p.avatar === 'object' && p.avatar.colors) {
      var c = p.avatar.colors;
      avatar = {
        colors: {
          head: Number(c.head) || 1, torso: Number(c.torso) || 26,
          arms: Number(c.arms) || 26, legs: Number(c.legs) || 26
        },
        face: typeof p.avatar.face === 'string' ? p.avatar.face : null,
        tshirt: typeof p.avatar.tshirt === 'string' ? p.avatar.tshirt : null
      };
    }
    return { id: p.id, name: name, host: p.host === true, avatar: avatar };
  }

  function cleanPlayers(list) {
    if (!Array.isArray(list)) return [];
    var out = [];
    var limit = Math.min(list.length, 64);
    for (var i = 0; i < limit && out.length < 16; i++) {
      var p = cleanPlayer(list[i]);
      if (p) out.push(p);
    }
    return out;
  }

  function stopPoll() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function closeSocket() {
    if (state.connectTimer) {
      clearTimeout(state.connectTimer);
      state.connectTimer = null;
    }
    var ws = state.ws;
    state.ws = null;
    if (ws) {
      try { ws.close(); } catch (_) { /* already closed */ }
    }
  }

  function hideAll() {
    show(els.modePicker, false);
    show(els.serverBrowser, false);
    show(els.roomLobby, false);
  }

  function setStatus(el, text) {
    setText(el, text);
  }

  function knownPlace(name) {
    var list = Array.isArray(window.PLACE_REGISTRY) ? window.PLACE_REGISTRY : [];
    return list.indexOf(String(name || '')) >= 0;
  }

  /* ------------------------- mode chooser ------------------------- */
  function chooseMode(place, onSolo) {
    state.place = String(place || '');
    state.onSolo = typeof onSolo === 'function' ? onSolo : null;
    state.browsing = false;
    state.headless = false;
    stopPoll();

    setText(els.modePlace, state.place);
    var configured = !!relayBase();
    if (els.modePlay) {
      els.modePlay.disabled = !configured;
      els.modePlay.title = configured
        ? 'Browse peer-hosted rooms for this place'
        : 'Multiplayer is not configured in this build. Play Solo still works.';
    }
    setText(els.modeHint, configured
      ? 'Peer-hosted rooms. The host can cheat; no player IPs are exchanged.'
      : 'Multiplayer is not configured in this build. Play Solo still works.');

    show(els.modePicker, true);
  }

  function playSolo() {
    hideAll();
    state.place = null;
    var fn = state.onSolo;
    state.onSolo = null;
    if (fn) fn();
  }

  function cancelMode() {
    hideAll();
    state.place = null;
    state.gameId = null;
    state.onSolo = null;
  }

  /* ------------------------- server browser ------------------------- */
  function openBrowser() {
    if (!state.place) return;
    state.browsing = true;
    setText(els.sbPlace, state.place);
    setStatus(els.sbStatus, 'Loading rooms...');
    els.sbList.innerHTML = '';
    show(els.serverBrowser, true);
    refreshRooms();
    stopPoll();
    state.pollTimer = setInterval(refreshRooms, 2500);
  }

  function refreshRooms() {
    if (!state.browsing || state.fetching) return;
    var base = relayBase();
    if (!base) {
      setStatus(els.sbStatus, 'Multiplayer is not configured in this build. Play Solo still works.');
      return;
    }
    state.fetching = true;
    var controller = window.AbortController ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 5000) : null;
    var place = state.place;
    var gameId = state.gameId || place;

    fetch(httpBase(base) + '/rooms?place=' + encodeURIComponent(place) +
      '&gameId=' + encodeURIComponent(gameId), {
      cache: 'no-store',
      signal: controller ? controller.signal : undefined
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        if (!state.browsing || state.place !== place) return;
        if (!data || data.v !== 1 || !Array.isArray(data.rooms)) {
          throw new Error('bad room list');
        }
        renderRooms(data.rooms.slice(0, 64));
        setStatus(els.sbStatus, '');
      })
      .catch(function () {
        if (state.browsing) {
          setStatus(els.sbStatus, 'Multiplayer relay is offline. Play Solo still works.');
        }
      })
      .finally(function () {
        if (timer) clearTimeout(timer);
        state.fetching = false;
      });
  }

  function renderRooms(rooms) {
    els.sbList.innerHTML = '';
    var shown = 0;
    for (var i = 0; i < rooms.length; i++) {
      var room = rooms[i];
      if (!room || typeof room.id !== 'string' || room.place !== state.place) continue;
      var players = Math.max(0, Math.min(16, Number(room.players) || 0));
      var max = Math.max(2, Math.min(16, Number(room.max) || 16));

      var row = document.createElement('div');
      row.className = 'sbRow';

      var info = document.createElement('div');
      info.className = 'sbInfo';
      var name = document.createElement('b');
      name.textContent = window.RBLXnamepolicy
        ? window.RBLXnamepolicy.clean(room.hostName, 'Host')
        : String(room.hostName || 'Host');
      var meta = document.createElement('span');
      meta.textContent = players + '/' + max + ' players';
      info.appendChild(name);
      info.appendChild(meta);

      var join = document.createElement('button');
      join.type = 'button';
      join.className = 'netBtn';
      join.textContent = 'Join';
      if (players >= max) {
        join.disabled = true;
        join.textContent = 'Full';
      }
      (function (roomId) {
        join.onclick = function () { connect('join', roomId); };
      })(room.id);

      row.appendChild(info);
      row.appendChild(join);
      els.sbList.appendChild(row);
      shown++;
    }

    if (!shown) {
      var empty = document.createElement('div');
      empty.className = 'sbEmpty';
      empty.textContent = 'No rooms yet. Host one.';
      els.sbList.appendChild(empty);
    }
  }

  function backToMode() {
    stopPoll();
    state.browsing = false;
    show(els.serverBrowser, false);
    chooseMode(state.place, state.onSolo);
  }

  /* ------------------------- room session ------------------------- */
  function connect(mode, roomId, opts) {
    if (state.ws || state.session) return;
    var base = relayBase();
    if (!base) {
      setStatus(els.sbStatus, 'Multiplayer relay is not configured. Check js/netconfig.js.');
      return false;
    }
    state.mode = mode;
    state.headless = mode === 'host' && !!(opts && opts.headless);
    state.leaving = false;

    var params = new URLSearchParams();
    params.set('v', '1');
    params.set('mode', mode);
    params.set('name', clientName());
    params.set('place', state.place);
    params.set('gameId', state.gameId || state.place);
    if (mode === 'join') params.set('room', roomId || '');
    var url = wsBase(base) + '/play?' + params.toString();

    var ws;
    try {
      ws = new WebSocket(url);
    } catch (_) {
      setStatus(els.sbStatus, 'Could not open the relay connection.');
      return false;
    }
    state.ws = ws;
    if (els.sbHost) els.sbHost.disabled = true;
    setStatus(els.sbStatus, mode === 'host' ? 'Creating room...' : 'Joining room...');

    state.connectTimer = setTimeout(function () {
      if (state.ws === ws && !state.session) {
        closeSocket();
        if (state.browsing) setStatus(els.sbStatus, 'The relay did not answer. Play Solo still works.');
        if (els.sbHost) els.sbHost.disabled = false;
      }
    }, 8000);

    ws.onopen = function () {
      if (state.ws === ws && !state.session) {
        setStatus(els.sbStatus, 'Connected. Waiting for the room...');
      }
    };

    ws.onmessage = function (ev) {
      if (state.ws !== ws) return;
      var message;
      try { message = JSON.parse(ev.data); } catch (_) { return; }
      if (!message || typeof message !== 'object' || Array.isArray(message)) return;
      if (message.t === 'error') {
        var reason = String(message.message || message.code || 'The relay rejected the connection.');
        if (state.autoLaunchStarted && !state.session && state.mode === 'join' &&
            (message.code === 'ROOM_NOT_FOUND' || message.code === 'ROOM_FULL')) {
          closeSocket();
          state.mode = null;
          setTimeout(function () {
            if (!state.session && !state.ws) connect('host');
          }, 120);
          return;
        }
        setStatus(els.sbStatus, reason);
        setStatus(els.lobbyStatus, reason);
        return;
      }
      handleMessage(message);
    };

    ws.onerror = function () {
      if (state.ws === ws && !state.session) {
        setStatus(els.sbStatus, 'Could not reach the GoodBlox relay. Check that the game-client server is running.');
      }
    };

    ws.onclose = function () {
      if (state.connectTimer) {
        clearTimeout(state.connectTimer);
        state.connectTimer = null;
      }
      if (state.ws === ws) state.ws = null;
      if (els.sbHost) els.sbHost.disabled = false;
      if (state.session) {
        if (!state.leaving) {
          if (typeof state.session.onClose === 'function') {
            state.leaving = true;
            state.session.onClose('close');
          } else {
            setStatus(els.lobbyStatus, 'Disconnected from the relay.');
          }
        }
      } else if (state.browsing) {
        setStatus(els.sbStatus, 'The relay closed the connection. Refresh the server list and try again.');
      } else if (state.autoLaunchStarted && !state.session) {
        state.autoLaunchStarted = false;
        show(els.roomLobby, true);
        setStatus(els.lobbyStatus, 'Could not join automatically. Check the relay connection and retry.');
      }
    };
    return true;
  }

  function handleMessage(message) {
    if (message.t === 'welcome') {
      if (state.session) return;
      var relayPlace = String(message.place || '');
      var directGameLink = new URLSearchParams(window.location.search).has('game');
      var welcomePlace = state.place && relayPlace === state.place
        ? state.place
        : (directGameLink && state.place ? String(state.place)
          : (knownPlace(state.place) ? String(state.place)
            : (knownPlace(message.place) ? String(message.place) : '')));
      if (!welcomePlace) {
        closeSocket();
        if (state.browsing) setStatus(els.sbStatus, 'The relay sent an unknown place.');
        return;
      }
      if (state.connectTimer) {
        clearTimeout(state.connectTimer);
        state.connectTimer = null;
      }
      state.session = {
        room: String(message.room || '').slice(0, 64),
        place: welcomePlace,
        gameId: String(message.gameId || state.gameId || state.place || '').slice(0, 100),
        self: String(message.self || '').slice(0, 64),
        host: String(message.host || '').slice(0, 64),
        max: Math.max(2, Math.min(16, Number(message.max) || 16)),
        players: cleanPlayers(message.players),
        onMessage: null,
        onRoster: null,
        onHostChanged: null,
        onClose: null
      };
      state.session.send = function (data) {
        if (!state.ws || state.ws.readyState !== 1) return false;
        try {
          if (state.mode === 'host') {
            state.ws.send(JSON.stringify({ t: 'state', to: 'all', d: data }));
          } else {
            state.ws.send(JSON.stringify({ t: 'cmd', d: data }));
          }
          return true;
        } catch (_) {
          return false;
        }
      };
      state.session.sendTo = function (to, data) {
        if (state.mode !== 'host' || !state.ws || state.ws.readyState !== 1) return false;
        try {
          state.ws.send(JSON.stringify({
            t: 'state',
            to: Array.isArray(to) ? to : [to],
            d: data
          }));
          return true;
        } catch (_) {
          return false;
        }
      };
      state.session.close = function () { leaveRoom(); };

      state.browsing = false;
      stopPoll();

      // Count a visit only after the relay has accepted this player into a room.
      if (!state.session.playCounted && state.session.gameId) {
        state.session.playCounted = true;
        fetch('/api/games/' + encodeURIComponent(state.session.gameId) + '/play', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store'
        }).catch(function () {});
      }

      // The relay welcome is not the destination: the 3D client is. In some
      // deployments the multiplayer script can receive the welcome just
      // before main.js publishes RBLXstartNetworkGame, so wait briefly for
      // the game engine instead of falling back to the old waiting-room UI.
      hideAll();
      var launchPayload = {
        mode: state.mode === 'host' ? 'host' : 'client',
        headless: state.mode === 'host' && state.headless,
        session: state.session
      };
      (async function launch3DWorld() {
        var deadline = Date.now() + 12000;
        while (typeof window.RBLXstartNetworkGame !== 'function' && Date.now() < deadline) {
          await new Promise(function (resolve) { setTimeout(resolve, 50); });
        }
        if (typeof window.RBLXstartNetworkGame !== 'function') {
          console.error('[multiplayer] 3D game loader was not registered by js/main.js');
          state.autoLaunchStarted = false;
          show(els.modePicker, true);
          if (els.modeHint) els.modeHint.textContent = 'Connected to the server, but the 3D game engine did not load. Refresh the game client and try again.';
          return;
        }
        try {
          await window.RBLXstartNetworkGame(launchPayload);
        } catch (err) {
          console.error('[multiplayer] game start failed:', err);
          state.autoLaunchStarted = false;
          show(els.modePicker, true);
          if (els.modeHint) els.modeHint.textContent = err && err.message ? err.message : 'The 3D game could not be loaded.';
        }
      })();
      return;
    }

    if (message.t === 'roster') {
      if (!state.session) return;
      state.session.players = cleanPlayers(message.players);
      if (typeof state.session.onRoster === 'function') {
        state.session.onRoster(state.session.players);
      }
      if (els.roomLobby && els.roomLobby.style.display !== 'none') renderLobby();
      return;
    }

    if (message.t === 'error') {
      var text = 'Relay: ' + String(message.code || 'error');
      if (message.message) text += ' — ' + String(message.message);
      if (state.session) setStatus(els.lobbyStatus, text);
      else if (state.browsing) setStatus(els.sbStatus, text);
      return;
    }

    if (message.t === 'hostChanged') {
      if (!state.session) return;
      var newHost = String(message.host || '').slice(0, 64);
      if (!newHost) return;
      state.session.host = newHost;
      state.session.players = cleanPlayers(message.players);
      // Change the transport role before NetGame sends anything: promoted
      // clients must send authoritative state, not commands to the old host.
      state.mode = newHost === state.session.self ? 'host' : 'join';
      if (typeof state.session.onHostChanged === 'function') {
        state.session.onHostChanged(newHost, state.session.players);
      }
      return;
    }

    if (message.t === 'hostLeft') {
      // Compatibility with older relays. New relays promote a remaining player
      // and send hostChanged instead of closing the room.
      if (state.session) {
        state.leaving = true;
        if (typeof state.session.onClose === 'function') state.session.onClose('hostLeft');
        setStatus(els.lobbyStatus, 'Host left. This room is closed.');
      }
      closeSocket();
      return;
    }

    if (message.t === 'cmd') {
      /* The relay only sends cmd to the host. A compromised relay must not
       * be able to push host messages into a joiner's NetGame. */
      if (state.mode !== 'host') return;
      if (state.session && typeof state.session.onMessage === 'function') {
        state.session.onMessage({ from: message.from, d: message.d });
      }
      return;
    }

    if (message.t === 'state') {
      if (state.mode !== 'join') return;
      if (state.session && typeof state.session.onMessage === 'function') {
        state.session.onMessage({ from: state.session.host, d: message.d });
      }
      return;
    }

    /* pong and future relay messages are ignored by this layer. */
  }

  function renderLobby() {
    var session = state.session;
    if (!session) return;
    setText(els.lobbyPlace, session.place);
    var shortRoom = session.room ? session.room.slice(0, 6) : '??????';
    setText(els.lobbyRoom, 'Room ' + shortRoom + ' · ' +
      session.players.length + '/' + session.max + ' players');

    var host = null;
    for (var i = 0; i < session.players.length; i++) {
      if (session.players[i].id === session.host) host = session.players[i];
    }
    setText(els.lobbyHost, 'Host: ' + (host ? host.name : 'unknown'));

    els.lobbyPlayers.innerHTML = '';
    for (var j = 0; j < session.players.length; j++) {
      var player = session.players[j];
      var row = document.createElement('div');
      row.className = 'lobbyPlayer';
      var name = document.createElement('b');
      name.textContent = player.name;
      row.appendChild(name);
      var suffix = document.createElement('span');
      var bits = [];
      if (player.id === session.host) bits.push('host');
      if (player.id === session.self) bits.push('you');
      suffix.textContent = bits.length ? '(' + bits.join(', ') + ')' : '';
      row.appendChild(suffix);
      els.lobbyPlayers.appendChild(row);
    }
  }

  function leaveRoom() {
    state.leaving = true;
    stopPoll();
    closeSocket();
    state.session = null;
    state.mode = null;
    state.browsing = false;
    state.headless = false;
    state.place = null;
    state.onSolo = null;
    hideAll();
    if (els.sbHost) els.sbHost.disabled = false;
  }

  /* ---------------------- direct game links ---------------------- */
  async function quickPlay(roomId) {
    if (roomId) return connect('join', roomId);
    var base = relayBase();
    if (!base) return connect('host');
    try {
      var response = await fetch(httpBase(base) + '/rooms?place=' +
        encodeURIComponent(state.place) + '&gameId=' + encodeURIComponent(state.gameId), {
        cache: 'no-store'
      });
      if (response.ok) {
        var data = await response.json();
        var available = (data.rooms || []).filter(function (room) {
          return room && room.id && Number(room.players) < Number(room.max || 16);
        });
        if (available.length) {
          var selected = available[Math.floor(Math.random() * available.length)];
          return connect('join', selected.id);
        }
      }
    } catch (error) {
      console.warn('[multiplayer] quick server lookup failed; creating a new room:', error);
    }
    return connect('host');
  }

  async function autoLaunchFromUrl() {
    if (state.ws || state.session || state.autoLaunchStarted) return;
    var params = new URLSearchParams(window.location.search);
    var gameId = params.get('game');
    var place = params.get('place');
    if (!gameId) return;
    if (!(window.GB_ACCOUNT && window.GB_ACCOUNT.username) &&
        !(window.GB_GUEST && window.GB_GUEST.guest)) return;

    state.autoLaunchStarted = true;
    showQuickPlayLoading();
    try {
      if (!place) {
        var response = await fetch('/api/games/' + encodeURIComponent(gameId), {
          credentials: 'same-origin', cache: 'no-store'
        });
        if (!response.ok) throw new Error('Could not find this game.');
        var details = await response.json();
        place = details.title;
      }
      state.place = String(place).slice(0, 80);
      state.gameId = String(gameId).slice(0, 100);
      state.onSolo = null;
      state.browsing = false;
      var roomId = params.get('room');
      var started = await quickPlay(roomId);
      if (!started) throw new Error('Could not connect to a multiplayer server. Check the relay configuration.');
    } catch (error) {
      state.autoLaunchStarted = false;
      var loading = $('loadingBar'); if (loading) loading.style.display = 'none';
      window.__gbQuickPlayStartedAt = 0;
      show(els.roomLobby, true);
      setStatus(els.lobbyStatus, error && error.message ? error.message : 'Could not start multiplayer.');
    }
  }

  window.addEventListener('goodblox-account', autoLaunchFromUrl);
  window.addEventListener('goodblox-guest', autoLaunchFromUrl);

  /* ------------------------- bindings ------------------------- */
  function init() {
    var ids = [
      'modePicker', 'modePlace', 'modeSolo', 'modePlay', 'modeCancel', 'modeHint',
      'serverBrowser', 'sbPlace', 'sbHost', 'sbHostNoPlayer', 'sbRefresh', 'sbStatus', 'sbList', 'sbBack',
      'roomLobby', 'lobbyPlace', 'lobbyRoom', 'lobbyHost', 'lobbyPlayers',
      'lobbyStatus', 'lobbyLeave'
    ];
    for (var i = 0; i < ids.length; i++) els[ids[i]] = $(ids[i]);
    if (!els.modePicker || !els.serverBrowser || !els.roomLobby) return;

    els.modeSolo.onclick = playSolo;
    els.modePlay.onclick = async function () {
      hideAll();
      state.autoLaunchStarted = true;
      showQuickPlayLoading();
      var started = await quickPlay(null);
      if (!started) {
        state.autoLaunchStarted = false;
        var loading = $('loadingBar'); if (loading) loading.style.display = 'none';
        window.__gbQuickPlayStartedAt = 0;
        show(els.roomLobby, true);
        setStatus(els.lobbyStatus, 'Could not start multiplayer. Check the relay connection.');
      }
    };
    els.modeCancel.onclick = cancelMode;
    els.sbBack.onclick = backToMode;
    els.sbRefresh.onclick = refreshRooms;
    els.sbHost.onclick = function () { connect('host'); };
    if (els.sbHostNoPlayer) {
      els.sbHostNoPlayer.onclick = function () { connect('host', null, { headless: true }); };
    }
    els.lobbyLeave.onclick = leaveRoom;

    window.addEventListener('pagehide', function () {
      closeSocket();
    });
    autoLaunchFromUrl();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.RBLXmultiplayer = {
    chooseMode: chooseMode,
    leave: leaveRoom
  };
})();
