'use strict';
/* LG webOS remote: Back=461, media keys, channel keys; pointer hover focuses. */
(function () {
  function key(k) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  }
  document.addEventListener('keydown', function (e) {
    var v = document.getElementById('video');
    var wrap = document.getElementById('playerWrap');
    var playing = wrap && !wrap.classList.contains('hidden');
    switch (e.keyCode) {
      case 461: e.preventDefault(); key('Escape'); break;               // Back
      case 415: if (playing && v) { e.preventDefault(); v.play().catch(function(){}); } break;
      case 19:  if (playing && v) { e.preventDefault(); v.pause(); } break;
      case 413: if (playing) { e.preventDefault(); key('Escape'); } break; // Stop
      case 417: if (playing && v) { e.preventDefault(); v.currentTime += 10; } break;
      case 412: if (playing && v) { e.preventDefault(); v.currentTime -= 10; } break;
      case 427: case 33: key('ArrowUp'); break;                          // Channel +
      case 428: case 34: key('ArrowDown'); break;                        // Channel -
    }
  }, true);
  document.addEventListener('mouseover', function (e) {
    var t = e.target.closest && e.target.closest('button,.row,.card,.chip,input');
    if (t && document.activeElement !== t) t.focus({ preventScroll: true });
  });
})();
