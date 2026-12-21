'use strict';
/* IPTV Web — Xbox controller (Gamepad API) for Microsoft Edge on Xbox.
   Same page, same design, same account/sync: this only adds controller
   navigation. D-pad / left stick move one step per press (moderate repeat
   while held), A activates, B goes back inside the app. Touch, mouse and
   keyboard keep working; arrow keys use the same spatial movement. */
(function () {
  var BTN = { A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, VIEW: 8, MENU: 9,
              UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 };
  var DEAD = 0.55;            // left-stick threshold
  var REPEAT_DELAY = 380;     // ms before a held direction repeats
  var REPEAT_EVERY = 140;     // ms between repeats (no double/triple jumps)
  var padMode = false;
  var reclaimUntil = 0;
  var prevButtons = [];
  var heldDir = null, heldSince = 0, lastMoveAt = 0;

  function $(id) { return document.getElementById(id); }
  function visible(el) {
    if (!el || el.disabled) return false;
    if (el.classList && el.classList.contains('hidden')) return false;
    var r = el.getBoundingClientRect();
    if (!r || r.width === 0 || r.height === 0) return false;
    var s = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (s && (s.display === 'none' || s.visibility === 'hidden')) return false;
    for (var p = el.parentElement || el.parent; p; p = p.parentElement || p.parent) {
      if (p.classList && p.classList.contains('hidden')) return false;
      if (p.style && p.style.display === 'none') return false;
    }
    return true;
  }
  function isShown(el) {
    return !!el && !(el.classList && el.classList.contains('hidden')) &&
      (!el.style || el.style.display !== 'none');
  }
  /* The active scope: login overlay > modal > subtitles menu > player >
     the whole app (rail + content). Focus never leaves the top layer. */
  function scope() {
    var acct = $('acctOverlay');
    if (acct && isShown(acct)) return acct;
    var modal = $('modal');
    if (modal && isShown(modal)) return modal;
    var player = $('playerWrap');
    if (player && isShown(player)) {
      var subs = $('subsMenu');
      if (subs && isShown(subs)) return subs;
      return player;
    }
    return document.body;
  }
  function candidates() {
    var root = scope();
    var list = root.querySelectorAll('button, input, select, textarea, a[href], [tabindex]');
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el.id === 'content') continue;
      if (el.getAttribute && el.getAttribute('tabindex') === '-1' &&
          !/BUTTON|INPUT|SELECT|TEXTAREA|A/.test(el.tagName)) continue;
      if (visible(el)) out.push(el);
    }
    return out;
  }
  function focusEl(el) {
    if (!el) return false;
    document.body.classList.add('pad-mode');
    var old = document.querySelectorAll('.pad-focus');
    for (var i = 0; i < old.length; i++) old[i].classList.remove('pad-focus');
    el.classList.add('pad-focus');
    el.focus({ preventScroll: true });
    if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return true;
  }
  function firstCandidate() {
    var list = candidates();
    if (!list.length) return null;
    var root = scope();
    if (root === document.body) {
      var content = $('content');
      for (var i = 0; i < list.length; i++)
        if (content && content.contains(list[i])) return list[i];
    }
    return list[0];
  }
  function ensureFocus() {
    var list = candidates();
    if (list.indexOf(document.activeElement) >= 0) {
      if (!document.activeElement.classList.contains('pad-focus'))
        focusEl(document.activeElement);
      return true;
    }
    return focusEl(firstCandidate());
  }
  /* Spatial move: nearest centre in that direction, LTR — right goes
     right, left goes left, whatever the Arabic labels say. */
  function move(dir) {
    padMode = true;
    reclaimUntil = Date.now() + 1500;
    var list = candidates();
    if (!list.length) return false;
    var cur = document.activeElement;
    if (list.indexOf(cur) < 0) return focusEl(firstCandidate());
    var r = cur.getBoundingClientRect();
    var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    var best = null, bestScore = Infinity;
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el === cur) continue;
      var b = el.getBoundingClientRect();
      var dx = (b.left + b.width / 2) - cx;
      var dy = (b.top + b.height / 2) - cy;
      var primary, secondary;
      if (dir === 'right') { if (dx <= 4) continue; primary = dx; secondary = Math.abs(dy); }
      else if (dir === 'left') { if (dx >= -4) continue; primary = -dx; secondary = Math.abs(dy); }
      else if (dir === 'down') { if (dy <= 4) continue; primary = dy; secondary = Math.abs(dx); }
      else { if (dy >= -4) continue; primary = -dy; secondary = Math.abs(dx); }
      var score = primary + secondary * 2.5;
      if (score < bestScore) { bestScore = score; best = el; }
    }
    if (best) return focusEl(best);
    /* At the edge: keep focus where it is (never disappears). From the
       content, Left returns to the rail even if geometry is odd. */
    if (dir === 'left' && scope() === document.body) {
      var rail = $('rail');
      var nav = rail && (rail.querySelector('.nav.active') || rail.querySelector('.nav'));
      if (nav && visible(nav) && cur !== nav) return focusEl(nav);
    }
    return false;
  }
  function playerOpen() { var p = $('playerWrap'); return p && isShown(p); }
  function togglePlay() {
    var v = $('video');
    if (!v) return;
    if (v.paused || v.ended) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
    else v.pause();
  }
  function seek(sec) {
    var v = $('video');
    if (!v || !isFinite(v.duration) || !v.duration) return; // live: nothing to seek
    try { v.currentTime = Math.max(0, Math.min(v.duration, (v.currentTime || 0) + sec)); } catch (e) {}
  }
  function afterAction() {
    reclaimUntil = Date.now() + 1500;
    setTimeout(function () { if (padMode) ensureFocus(); }, 60);
    setTimeout(function () { if (padMode) ensureFocus(); }, 350);
  }
  function activate() {
    padMode = true;
    var el = document.activeElement;
    if (playerOpen() && (!el || candidates().indexOf(el) < 0)) { togglePlay(); return; }
    if (!el || candidates().indexOf(el) < 0) { ensureFocus(); return; }
    el.click(); // input click opens the Xbox on-screen keyboard in Edge
    afterAction();
  }
  function back() {
    padMode = true;
    var subs = $('subsMenu');
    if (playerOpen() && subs && isShown(subs)) { subs.classList.add('hidden'); afterAction(); return; }
    var modal = $('modal');
    if (modal && isShown(modal)) {
      if (typeof closeModal === 'function') closeModal(); else modal.classList.add('hidden');
      afterAction(); return;
    }
    if (playerOpen()) { var b = $('backBtn'); if (b) b.click(); afterAction(); return; }
    var acct = $('acctOverlay');
    if (acct && isShown(acct)) { ensureFocus(); return; } // account is required
    var el = document.activeElement;
    if (el && /INPUT|TEXTAREA/.test(el.tagName)) { el.blur(); ensureFocus(); return; }
    if (typeof view !== 'undefined' && view !== 'home' && typeof show === 'function') {
      show('home'); afterAction(); return;
    }
    var rail = $('rail');
    var nav = rail && (rail.querySelector('.nav.active') || rail.querySelector('.nav'));
    if (nav) focusEl(nav);
  }
  function switchSection(step) {
    var navs = document.querySelectorAll('#rail .nav');
    var list = [];
    for (var i = 0; i < navs.length; i++) if (visible(navs[i])) list.push(navs[i]);
    if (!list.length) return;
    var idx = 0;
    for (var j = 0; j < list.length; j++)
      if (list[j].classList.contains('active')) idx = j;
    var next = list[Math.max(0, Math.min(list.length - 1, idx + step))];
    next.click();
    afterAction();
  }
  function scrollPage(step) {
    var main = $('main');
    if (main) main.scrollBy({ top: step * Math.max(200, main.clientHeight * 0.8), behavior: 'smooth' });
  }
  function press(btn) {
    padMode = true;
    reclaimUntil = Date.now() + 1500;
    if (btn === BTN.A) activate();
    else if (btn === BTN.B) back();
    else if (btn === BTN.X) {
      if (playerOpen()) togglePlay();
      else if (typeof show === 'function') { show('search'); afterAction(); }
    } else if (btn === BTN.Y) {
      if (playerOpen()) { var s = $('subsBtn'); if (s) s.click(); afterAction(); }
      else {
        var rail = $('rail');
        var nav = rail && (rail.querySelector('.nav.active') || rail.querySelector('.nav'));
        if (nav) focusEl(nav);
      }
    } else if (btn === BTN.LB) { if (playerOpen()) seek(-10); else switchSection(-1); }
    else if (btn === BTN.RB) { if (playerOpen()) seek(10); else switchSection(1); }
    else if (btn === BTN.LT) { if (playerOpen()) seek(-60); else scrollPage(-1); }
    else if (btn === BTN.RT) { if (playerOpen()) seek(60); else scrollPage(1); }
    else if (btn === BTN.MENU) {
      if (playerOpen()) { var c = $('commentaryBtn'); if (c && visible(c)) focusEl(c); }
      else {
        var rail2 = $('rail');
        var nav2 = rail2 && (rail2.querySelector('.nav.active') || rail2.querySelector('.nav'));
        if (nav2) focusEl(nav2);
      }
    } else if (btn === BTN.VIEW) {
      if (!playerOpen() && typeof show === 'function') { show('home'); afterAction(); }
    }
  }
  function directionOf(pad) {
    if (!pad) return null;
    var b = pad.buttons || [];
    if (b[BTN.UP] && b[BTN.UP].pressed) return 'up';
    if (b[BTN.DOWN] && b[BTN.DOWN].pressed) return 'down';
    if (b[BTN.LEFT] && b[BTN.LEFT].pressed) return 'left';
    if (b[BTN.RIGHT] && b[BTN.RIGHT].pressed) return 'right';
    var x = (pad.axes && pad.axes[0]) || 0;
    var y = (pad.axes && pad.axes[1]) || 0;
    if (Math.abs(x) < DEAD && Math.abs(y) < DEAD) return null;
    if (Math.abs(x) >= Math.abs(y)) return x > 0 ? 'right' : 'left';
    return y > 0 ? 'down' : 'up';
  }
  /* One poll step; separated from rAF so it can be simulated in tests. */
  function pollOnce(pad, now) {
    now = now || Date.now();
    if (!pad) { heldDir = null; prevButtons = []; return; }
    var buttons = pad.buttons || [];
    for (var i = 0; i < buttons.length; i++) {
      var pressed = !!(buttons[i] && buttons[i].pressed);
      if (pressed && !prevButtons[i] && i < BTN.UP) press(i);
      prevButtons[i] = pressed;
    }
    var dir = directionOf(pad);
    if (dir !== heldDir) {
      heldDir = dir; heldSince = now;
      if (dir) { move(dir); lastMoveAt = now; }
    } else if (dir && now - heldSince >= REPEAT_DELAY && now - lastMoveAt >= REPEAT_EVERY) {
      move(dir); lastMoveAt = now;
    }
    if (padMode && now < reclaimUntil) {
      var list = candidates();
      if (list.length && list.indexOf(document.activeElement) < 0) ensureFocus();
    }
  }
  function loop() {
    var pads = navigator.getGamepads ? navigator.getGamepads() : [];
    var pad = null;
    for (var i = 0; i < pads.length; i++) if (pads[i] && pads[i].connected) { pad = pads[i]; break; }
    pollOnce(pad, Date.now());
    requestAnimationFrame(loop);
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('gamepadconnected', function () {
      padMode = true; reclaimUntil = Date.now() + 1500; ensureFocus();
    });
    /* Arrow keys share the same spatial movement (capture phase, so the
       older linear handler in app.js never double-moves). Typing in a
       field is untouched except Escape/Enter handled by the app itself. */
    document.addEventListener('keydown', function (e) {
      var tag = e.target && e.target.tagName;
      var typing = /INPUT|TEXTAREA|SELECT/.test(tag || '');
      var dirs = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
      if (dirs[e.key] && !typing) {
        e.preventDefault(); e.stopPropagation(); padMode = true; move(dirs[e.key]);
      } else if (e.key === 'Escape' && !typing) {
        e.preventDefault(); e.stopPropagation(); padMode = true; back();
      } else if (e.key === 'Enter' && !typing && playerOpen()) {
        e.preventDefault(); e.stopPropagation(); padMode = true; activate();
      }
    }, true);
    if (navigator.getGamepads && typeof requestAnimationFrame === 'function')
      requestAnimationFrame(loop);
  }
  window.abraGamepad = { move: move, activate: activate, back: back, press: press,
                         pollOnce: pollOnce, candidates: candidates, ensureFocus: ensureFocus,
                         BTN: BTN };
})();
