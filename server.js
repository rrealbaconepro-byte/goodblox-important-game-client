GOODBLOX SERVER.JS PATCH
========================

This patch removes the failing server-side Firebase API-key exchange and fixes
one Firestore composite-index requirement. Keep your existing server.js and
replace the exact sections described below.

1) REMOVE THESE TWO LINES near the shared-session constants:

const FIREBASE_WEB_API_KEY_RAW = process.env.FIREBASE_WEB_API_KEY || '...';
const FIREBASE_WEB_API_KEY = String(FIREBASE_WEB_API_KEY_RAW).trim();
console.log(`[auth] Firebase Web API key configured: ${Boolean(FIREBASE_WEB_API_KEY)}; length=${FIREBASE_WEB_API_KEY.length}; surroundingWhitespace=${FIREBASE_WEB_API_KEY_RAW !== FIREBASE_WEB_API_KEY}`);

Keep GB_SESSION_COOKIE, GB_SESSION_MS, loginAttemptsByIp, loginAttemptsByName,
recordLoginAttempt, readCookie, sanitizeAvatar, sessionCookieOptions,
profileForUid, and verifySession.

2) REPLACE the complete existing app.post('/api/auth/login', ...) block
   (from its opening app.post line through its closing }); immediately before
   app.get('/api/auth/me', ...) with BOTH endpoints below:

app.post('/api/auth/login', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!firebaseReady) {
      return res.status(503).json({ error: 'GoodBlox login is not configured.' });
    }

    const username = clean(req.body && req.body.username, 20);
    const password = String((req.body && req.body.password) || '');
    if (!/^[A-Za-z0-9]{3,20}$/.test(username) || !password || password.length > 256) {
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }

    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
      .split(',')[0].trim();
    if (!recordLoginAttempt(loginAttemptsByIp, ip, 15) ||
        !recordLoginAttempt(loginAttemptsByName, username.toLowerCase(), 8)) {
      return res.status(429).json({ error: 'Too many login attempts. Please wait and try again.' });
    }

    // The main GoodBlox website remains the source of truth for passwords
    // and username-to-account resolution.
    const mainLoginResponse = await fetch('https://goodblox.xyz.ci/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(15000)
    });
    const mainLogin = await mainLoginResponse.json().catch(() => ({}));

    if (!mainLoginResponse.ok || !mainLogin || !mainLogin.customToken) {
      if (mainLoginResponse.status === 429) {
        return res.status(429).json({ error: 'Too many login attempts. Please wait and try again.' });
      }
      if (mainLoginResponse.status === 503 || mainLoginResponse.status >= 500) {
        return res.status(503).json({ error: 'GoodBlox login is temporarily unavailable.' });
      }
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }

    // The browser Firebase SDK exchanges this custom token using the
    // firebaseConfig already loaded by web/index.html. Never log the token.
    return res.json({
      ok: true,
      customToken: String(mainLogin.customToken),
      username: String(mainLogin.username || username)
    });
  } catch (error) {
    console.error('[auth] login preparation failed:', error.name === 'TimeoutError' ? 'Authentication request timed out' : error.message);
    return res.status(503).json({ error: 'GoodBlox login is temporarily unavailable. Please try again.' });
  }
});

app.post('/api/auth/session', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!firebaseReady) {
      return res.status(503).json({ error: 'GoodBlox login is not configured.' });
    }

    // Reject cross-origin session creation. The browser calls this endpoint
    // on the same origin as the game client.
    const origin = req.get('origin');
    if (origin) {
      let originHost = '';
      try { originHost = new URL(origin).host; } catch (_) {}
      if (!originHost || originHost !== req.get('host')) {
        return res.status(403).json({ error: 'Cross-origin session requests are not allowed.' });
      }
    }

    const idToken = String((req.body && req.body.idToken) || '');
    if (!idToken || idToken.length > 12000) {
      return res.status(401).json({ error: 'Firebase sign-in was not completed. Please log in again.' });
    }

    // Verify the browser-issued ID token with Firebase Admin, then issue the
    // shared HttpOnly cookie. No Web API key is needed on this server.
    const decoded = await admin.auth().verifyIdToken(idToken, true);
    const uid = String(decoded.uid || '');
    if (!uid) return res.status(401).json({ error: 'Invalid Firebase sign-in.' });

    const profile = await profileForUid(uid);
    if (profile.isBanned === true) {
      return res.status(403).json({ error: 'This GoodBlox account is restricted.' });
    }

    const sessionCookie = await admin.auth().createSessionCookie(idToken, { expiresIn: GB_SESSION_MS });
    res.cookie(GB_SESSION_COOKIE, sessionCookie, sessionCookieOptions(req));

    firestore.collection('users').doc(uid).set({
      uid,
      lastLogin: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {});

    return res.json({
      ok: true,
      authenticated: true,
      uid,
      username: String(profile.username || profile.characterName || decoded.name || 'GoodBlox Player'),
      avatar: sanitizeAvatar(profile.avatar),
      expiresIn: GB_SESSION_MS
    });
  } catch (error) {
    // Do not log ID tokens, passwords, custom tokens, or session cookies.
    console.error('[auth] session creation failed:', error.code || error.message);
    return res.status(401).json({ error: 'Firebase could not verify your sign-in. Please log in again.' });
  }
});

3) REPLACE the existing app.get('/api/games', ...) block with this version.
   It avoids the composite index by sorting the public results in Node.js.

app.get('/api/games', async (_req, res) => {
  if (!firebaseReady) return res.status(503).json({ error: 'Game library is not configured.' });
  try {
    const snap = await firestore.collection('Games')
      .where('visibility', '==', 'public')
      .get();
    const games = snap.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id,
        ...data,
        createdAt: data.createdAt && typeof data.createdAt.toMillis === 'function'
          ? data.createdAt.toMillis()
          : null
      };
    });
    games.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    res.set('Cache-Control', 'no-store').json({ games: games.slice(0, 100) });
  } catch (error) {
    console.error('[games] list failed:', error.message);
    res.status(500).json({ error: 'Could not load games.' });
  }
});

4) IMPORTANT HTML REQUIREMENT

Keep the Firebase initialization script in web/index.html BEFORE the
account-auth.js module script. The account-auth.js file is now an ES module and
imports Firebase Auth v11.0.2 itself. Its script tag must remain:

<script type="module" src="js/account-auth.js"></script>

5) RENDER ENVIRONMENT

After this patch, FIREBASE_WEB_API_KEY is no longer read by server.js. You may
remove that one environment variable from Render; it is not needed for this
login flow. Keep FIREBASE_SERVICE_ACCOUNT and FIREBASE_STORAGE_BUCKET as they
are. Do not expose or paste the service-account JSON.

6) WHAT THIS PATCH DOES NOT CHANGE

It does not change the main GoodBlox website repository or its /api/login
endpoint. That endpoint must continue returning { customToken: "..." } after
successful username/password authentication. If it returns a different field,
this client/server contract must be adjusted to match it.
