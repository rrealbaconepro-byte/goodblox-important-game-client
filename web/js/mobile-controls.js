/* Mobile touch controls for GoodBlox.
 * Shares main.js's RBLXkeys Set. Joystick and jump have independent
 * touch-key ownership, so releasing one pointer cannot cancel another.
 */
(() => {
  'use strict';

  const controls = document.getElementById('mobileControls');
  const login = document.getElementById('login');
  const pad = document.getElementById('mobileJoystick');
  const stick = document.getElementById('mobileStick');
  const jump = document.getElementById('mobileJump');
  if (!controls || !pad || !stick || !jump) return;

  const joystickKeys = new Set();
  const jumpKeys = new Set();
  const physicalKeys = new Set();
  window.GB_PHYSICAL_KEYS = physicalKeys;

  const normalizeKey = key =>
    key === ' ' ? ' ' : (key && key.length === 1 ? key.toLowerCase() : key);

  window.addEventListener('keydown', event => {
    if (event.target && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
    const key = normalizeKey(event.key);
    if (['w', 'a', 's', 'd', ' '].includes(key)) physicalKeys.add(key);
  }, true);

  window.addEventListener('keyup', event => {
    physicalKeys.delete(normalizeKey(event.key));
  }, true);

  let joystickPointer = null;
  let jumpPointer = null;
  const maxRadius = 43;
  const deadZone = 10;

  // Resolve the set dynamically: main.js creates it during boot.
  const keySet = () => window.RBLXkeys instanceof Set ? window.RBLXkeys : null;

  function setOwnedKey(owner, key, down) {
    const keys = keySet();
    if (down) {
      owner.add(key);
      if (keys) keys.add(key);
      return;
    }

    owner.delete(key);
    // Keep the key active if another input source still owns it.
    const stillHeld = physicalKeys.has(key) ||
      joystickKeys.has(key) || jumpKeys.has(key);
    if (keys && !stillHeld) keys.delete(key);
  }

  function releaseOwnedKeys(owner) {
    for (const key of Array.from(owner)) setOwnedKey(owner, key, false);
  }

  function resetStick() {
    stick.style.transform = 'translate(0px, 0px)';
  }

  function endJoystick(event) {
    if (event && event.pointerId !== undefined &&
        joystickPointer !== null && event.pointerId !== joystickPointer) return;
    if (joystickPointer === null && joystickKeys.size === 0) return;
    joystickPointer = null;
    releaseOwnedKeys(joystickKeys);
    resetStick();
  }

  function endJump(event) {
    if (event && event.pointerId !== undefined &&
        jumpPointer !== null && event.pointerId !== jumpPointer) return;
    if (jumpPointer === null && jumpKeys.size === 0) return;
    jumpPointer = null;
    releaseOwnedKeys(jumpKeys);
  }

  function updateVisibility() {
    const touchDevice = window.matchMedia('(pointer: coarse)').matches ||
      window.matchMedia('(max-width: 800px)').matches ||
      (navigator.maxTouchPoints || 0) > 0;
    const loginVisible = !!login && login.style.display !== 'none';
    controls.style.display = touchDevice && !loginVisible ? 'block' : 'none';

    if (!touchDevice || loginVisible) {
      endJoystick();
      endJump();
    }
  }

  if (login) {
    new MutationObserver(updateVisibility).observe(login, {
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden']
    });
  }
  window.addEventListener('resize', updateVisibility);
  window.addEventListener('orientationchange', updateVisibility);

  function releaseAll() {
    physicalKeys.clear();
    endJoystick();
    endJump();
    // Clear stale inputs if the browser loses focus while a key is held.
    const keys = keySet();
    if (keys) keys.clear();
  }

  window.addEventListener('blur', releaseAll);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releaseAll();
  });

  function moveStick(x, y) {
    const rect = pad.getBoundingClientRect();
    let dx = x - (rect.left + rect.width / 2);
    let dy = y - (rect.top + rect.height / 2);
    const distance = Math.hypot(dx, dy);

    if (distance > maxRadius) {
      dx = dx / distance * maxRadius;
      dy = dy / distance * maxRadius;
    }

    stick.style.transform = `translate(${dx}px, ${dy}px)`;
    setOwnedKey(joystickKeys, 'w', dy < -deadZone);
    setOwnedKey(joystickKeys, 's', dy > deadZone);
    setOwnedKey(joystickKeys, 'a', dx < -deadZone);
    setOwnedKey(joystickKeys, 'd', dx > deadZone);
  }

  pad.addEventListener('pointerdown', event => {
    if (joystickPointer !== null) return;
    event.preventDefault();
    joystickPointer = event.pointerId;
    try { pad.setPointerCapture(event.pointerId); } catch (_) {}
    moveStick(event.clientX, event.clientY);
  });

  pad.addEventListener('pointermove', event => {
    if (event.pointerId !== joystickPointer) return;
    event.preventDefault();
    moveStick(event.clientX, event.clientY);
  });

  pad.addEventListener('pointerup', endJoystick);
  pad.addEventListener('pointercancel', endJoystick);
  pad.addEventListener('lostpointercapture', endJoystick);

  jump.addEventListener('pointerdown', event => {
    event.preventDefault();
    if (jumpPointer !== null) return;
    jumpPointer = event.pointerId;
    try { jump.setPointerCapture(event.pointerId); } catch (_) {}
    setOwnedKey(jumpKeys, ' ', true);
  });

  jump.addEventListener('pointerup', endJump);
  jump.addEventListener('pointercancel', endJump);
  jump.addEventListener('lostpointercapture', endJump);

  updateVisibility();
})();
