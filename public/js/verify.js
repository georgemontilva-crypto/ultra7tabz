(function () {
  var input = document.getElementById('code');
  var btn = document.getElementById('verify-btn');
  if (!input || !btn) return;
  function sync() {
    input.value = input.value.toUpperCase().replace(/[^A-Z0-9\- ]/g, '');
    btn.disabled = input.value.replace(/[\s-]/g, '').length < 4;
  }
  input.addEventListener('input', sync);
  sync();
  if (!input.value) input.focus();
})();
