'use strict';

(function () {
  function show(message) {
    if (!document.body) return;
    var el = document.getElementById('js-error-banner');
    if (!el) {
      el = document.createElement('div');
      el.id = 'js-error-banner';
      el.className = 'js-error-banner';
      el.setAttribute('role', 'alert');
      document.body.appendChild(el);
    }
    el.textContent = message;
  }

  window.addEventListener('error', function (ev) {
    var src = ev.filename ? ev.filename.split('/').pop() : '';
    show('JS ERROR: ' + (ev.message || 'unknown') + (src ? ' | ' + src + ':' + ev.lineno : ''));
  });

  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev.reason && ev.reason.message ? ev.reason.message : String(ev.reason);
    show('UNHANDLED REJECTION: ' + reason);
  });
})();
