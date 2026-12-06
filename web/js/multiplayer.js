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
    autoLaunchStarted: false,
    autoLaunchAttempts: 0
  };

  function $(id) { return document.getElementById(id); }
  function setText(el, text) { if (el) el.textContent = text == null ? '' : String(text); }
  function show(el, on) { if (el) el.style.display = on ? 'flex' : 'none'; }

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
    if (p.avatar && typeof p.avatar === 'object') {
      var colors = {};
      for (var key of ['head', 'torso', 'arms', 'legs']) {
        var n = Number(p.avatar.colors && p.avatar.colors[key]);
        if (Number.isInteger(n) && n >= 0 && n <= 255) colors[key] = n;
      }
      var face = typeof p.avatar.face === 'string' && /^content\/[A-Za-z0-9_./-]+$/.test(p.avatar.face) && !p.avatar.face.includes('..') ? p.avatar.face : null;
      var tshirt = typeof p.avatar.tshirt === 'string' && /^content\/[A-Za-z0-9_./-]+$/.test(p.avatar.tshirt) && !p.avatar.tshirt.includes('..') ? p.avatar.tshirt : null;
      avatar = { colors: colors, face: face, tshirt: tshirt };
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

  var AVATAR_COLORS = {
    1:'#f2f3f2',18:'#cc8e68',21:'#c4281b',23:'#0d69ab',24:'#f5cd2f',26:'#1b2a34',
    27:'#6d6e6c',28:'#287f46',37:'#4b974a',45:'#b4d2e3',102:'#6e99c9',105:'#e29b3f',
    106:'#da8540',110:'#435493',119:'#a4bd46',123:'#d36f4c',154:'#7b2e2f',
    192:'#694027',194:'#a3a2a4',195:'#4667a4',208:'#e5e4de',217:'#7c5c45',221:'#cd6298',226:'#fdea8c'
  };
  function colorFor(id, fallback) { return AVATAR_COLORS[Number(id)] || fallback; }
  function appendAvatar(parent, avatar) {
    var figure = document.createElement('span');
    figure.className = 'miniAvatar';
    var head = document.createElement('i');
    var torso = document.createElement('i');
    head.className = 'miniAvatarHead';
    torso.className = 'miniAvatarTorso';
    var colors = avatar && avatar.colors || {};
    head.style.background = colorFor(colors.head, '#f2f3f2');
    torso.style.background = colorFor(colors.torso, '#1b2a34');
    if (avatar && avatar.face) head.style.backgroundImage = 'url("' + avatar.face + '")';
    if (avatar && avatar.tshirt) torso.style.backgroundImage = 'url("' + avatar.tshirt + '")';
    head.style.backgroundSize = torso.style.backgroundSize = 'cover';
    figure.append(head, torso);
    parent.appendChild(figure);
  }

  function renderRooms(rooms) {
    els.sbList.innerHTML = '';
    var shown = 0;
    for (var i = 0; i < rooms.length; i++) {
      var room = rooms[i];
      if (!room || typeof room.id !== 'string' || room.place !== state.place) continue;
      if (state.gameId && room.gameId !== state.gameId) continue;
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
      var roster = document.createElement('div');
      roster.className = 'sbRoster';
      var members = Array.isArray(room.roster) ? room.roster.slice(0, 16) : [];
      for (var ri = 0; ri < members.length; ri++) {
        var member = members[ri];
        if (!member || typeof member.name !== 'string') continue;
        var chip = document.createElement('span');
        chip.className = 'sbMember';
        appendAvatar(chip, member.avatar);
        var memberName = document.createElement('small');
        memberName.textContent = member.name;
        chip.appendChild(memberName);
        roster.appendChild(chip);
      }
      if (members.length) info.appendChild(roster);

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
      setStatus(els.sbStatus, 'Multiplayer is not configured in this build.');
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
      return;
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
      handleMessage(message);
    };

    ws.onerror = function () {
      if (state.ws === ws && !state.session) {
        setStatus(els.sbStatus, 'Could not reach the relay. Check the game-client server and try again.');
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
        setStatus(els.sbStatus, 'The relay closed the connection. Try refreshing the server list.');
      } else if (state.autoLaunchStarted && state.autoLaunchAttempts < 3 &&
                 new URLSearchParams(window.location.search).has('game')) {
        state.autoLaunchStarted = false;
        setTimeout(autoLaunchFromUrl, 1200);
      }
    };
    return true;
  }

  function handleMessage(message) {
    if (message.t === 'welcome') {
      if (state.session) return;
      var relayPlace = String(message.place || '');
      var relayGameId = String(message.gameId || state.gameId || '');
      if (state.gameId && relayGameId && relayGameId !== state.gameId) {
        closeSocket();
        setStatus(els.sbStatus, 'The relay returned a different game. Refresh the game page.');
        return;
      }
      var welcomePlace = state.place && relayPlace === state.place
        ? state.place
        : (knownPlace(state.place) ? String(state.place)
          : (knownPlace(message.place) ? String(message.place) : ''));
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
        gameId: relayGameId,
        self: String(message.self || '').slice(0, 64),
        host: String(message.host || '').slice(0, 64),
        max: Math.max(2, Math.min(16, Number(message.max) || 16)),
        players: cleanPlayers(message.players),
        onMessage: null,
        onRoster: null,
        onHostChanged: null,
        onClose: null
      };
      if (!state.playCounted && relayGameId) {
        state.playCounted = true;
        fetch('/api/games/' + encodeURIComponent(relayGameId) + '/play', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store'
        }).catch(function (err) {
          console.warn('[multiplayer] play count could not be saved:', err);
        });
      }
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

      if (typeof window.RBLXstartNetworkGame === 'function') {
        hideAll();
        try {
          var started = window.RBLXstartNetworkGame({
            mode: state.mode === 'host' ? 'host' : 'client',
            headless: state.mode === 'host' && state.headless,
            session: state.session
          });
          if (started && typeof started.catch === 'function') {
            started.catch(function (err) {
              console.error('[multiplayer] game start failed:', err);
            });
          }
        } catch (err) {
          console.error('[multiplayer] game start failed:', err);
        }
        return;
      }

      show(els.modePicker, false);
      show(els.serverBrowser, false);
      show(els.roomLobby, true);
      renderLobby();
      setStatus(els.lobbyStatus, state.mode === 'host'
        ? 'Room created. Waiting for players.'
        : 'Joined the room.');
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
      appendAvatar(row, player.avatar);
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
  function autoLaunchFromUrl() {
    if (state.ws || state.session || state.autoLaunchStarted) return;
    var params = new URLSearchParams(window.location.search);
    var gameId = params.get('game');
    var place = params.get('place');
    if (!gameId) return;

    // account-auth.js dispatches this after /api/auth/me succeeds or after login.
    if (!(window.GB_ACCOUNT && window.GB_ACCOUNT.username) &&
        !(window.GB_GUEST && window.GB_GUEST.guest)) return;

    state.gameId = String(gameId).slice(0, 100);
    state.onSolo = null;
    state.browsing = false;
    var roomId = params.get('room');

    function launchWithPlace(placeName) {
      state.place = String(placeName || '').slice(0, 80);
      if (!state.place) throw new Error('This game has no valid place name.');
      state.autoLaunchStarted = true;
      state.autoLaunchAttempts++;
      var started = roomId ? connect('join', roomId) : connect('host');
      if (!started) state.autoLaunchStarted = false;
    }

    // Older website links pass only ?game=<id>. Resolve the title from the
    // game service before opening the relay; newer links may include ?place=.
    if (place) {
      launchWithPlace(place);
      return;
    }

    state.autoLaunchStarted = true;
    fetch('/api/games/' + encodeURIComponent(state.gameId), {
      credentials: 'same-origin',
      cache: 'no-store'
    })
      .then(function (response) {
        if (!response.ok) throw new Error('Could not find this game (HTTP ' + response.status + ').');
        return response.json();
      })
      .then(function (game) {
        if (!game || !game.title) throw new Error('The game service returned no game title.');
        state.autoLaunchStarted = false;
        launchWithPlace(game.title);
      })
      .catch(function (error) {
        state.autoLaunchStarted = false;
        console.error('[multiplayer] direct game link failed:', error);
        var status = $('sbStatus');
        if (status) setText(status, error && error.message ? error.message : 'Could not open this game.');
      });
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
    els.modePlay.onclick = function () {
      hideAll();
      openBrowser();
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
