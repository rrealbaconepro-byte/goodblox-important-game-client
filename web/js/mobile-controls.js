/* Mobile touch controls for GoodBlox.
 * Uses the same key Set consumed by main.js. Keyboard and touch inputs are
 * tracked independently so releasing one source cannot cancel the other.
 */
(() => {
  'use strict';

  const controls = document.getElementById('mobileControls');
  const login = document.getElementById('login');
  const pad = document.getElementById('mobileJoystick');
  const stick = document.getElementById('mobileStick');
  const jump = document.getElementById('mobileJump');
  if (!controls || !pad || !stick || !jump) return;

  const touchKeys = new Set();
  const physicalKeys = new Set();
  window.GB_PHYSICAL_KEYS = physicalKeys;
  window.addEventListener('keydown', event => {
    if (event.target && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
    const key = event.key === ' ' ? ' ' : (event.key.length === 1 ? event.key.toLowerCase() : event.key);
    if (['w', 'a', 's', 'd', ' '].includes(key)) physicalKeys.add(key);
  }, true);
  window.addEventListener('keyup', event => {
    const key = event.key === ' ' ? ' ' : (event.key.length === 1 ? event.key.toLowerCase() : event.key);
    physicalKeys.delete(key);
  }, true);
  let joystickPointer = null;
  let jumpPointer = null;
  const maxRadius = 43;
  const deadZone = 10;

  const keySet = () => window.RBLXkeys instanceof Set ? window.RBLXkeys : null;

  function setTouchKey(key, down) {
    const keys = keySet();
    if (down) {
      touchKeys.add(key);
      if (keys) keys.add(key);
    } else {
      touchKeys.delete(key);
      // A physical keyboard may still be holding this key.
      if (keys && !window.GB_PHYSICAL_KEYS?.has(key)) keys.delete(key);
    }
  }

  function releaseTouchKeys() {
    for (const key of Array.from(touchKeys)) setTouchKey(key, false);
  }

  function resetStick() {
    stick.style.transform = 'translate(0px, 0px)';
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
  window.addEventListener('blur', () => {
    physicalKeys.clear();
    endJoystick();
    endJump();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      endJoystick();
      endJump();
    }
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
    setTouchKey('w', dy < -deadZone);
    setTouchKey('s', dy > deadZone);
    setTouchKey('a', dx < -deadZone);
    setTouchKey('d', dx > deadZone);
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

  function endJoystick(event) {
    if (event && event.pointerId !== undefined &&
        joystickPointer !== null && event.pointerId !== joystickPointer) return;
    if (joystickPointer === null && touchKeys.size === 0) return;
    joystickPointer = null;
    releaseTouchKeys();
    resetStick();
  }
  pad.addEventListener('pointerup', endJoystick);
  pad.addEventListener('pointercancel', endJoystick);
  pad.addEventListener('lostpointercapture', endJoystick);

  jump.addEventListener('pointerdown', event => {
    event.preventDefault();
    if (jumpPointer !== null) return;
    jumpPointer = event.pointerId;
    try { jump.setPointerCapture(event.pointerId); } catch (_) {}
    setTouchKey(' ', true);
  });

  function endJump(event) {
    if (event && event.pointerId !== undefined &&
        jumpPointer !== null && event.pointerId !== jumpPointer) return;
    if (jumpPointer === null) return;
    jumpPointer = null;
    setTouchKey(' ', false);
  }
  jump.addEventListener('pointerup', endJump);
  jump.addEventListener('pointercancel', endJump);
  jump.addEventListener('lostpointercapture', endJump);

  updateVisibility();
})();
