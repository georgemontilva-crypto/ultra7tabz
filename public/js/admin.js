(function () {
  document.querySelectorAll('form[data-confirm]').forEach(function (f) {
    f.addEventListener('submit', function (e) {
      if (!window.confirm(f.getAttribute('data-confirm'))) e.preventDefault();
    });
  });
  document.querySelectorAll('input[type=file][data-preview]').forEach(function (input) {
    input.addEventListener('change', function () {
      var img = document.getElementById(input.getAttribute('data-preview'));
      if (img && input.files && input.files[0]) {
        img.src = URL.createObjectURL(input.files[0]);
        img.hidden = false;
      }
    });
  });
  var form = document.getElementById('import-form');
  if (form) {
    form.addEventListener('submit', function () {
      var b = document.getElementById('import-btn');
      var w = document.getElementById('import-wait');
      setTimeout(function () { b.disabled = true; b.textContent = 'Importando…'; if (w) w.hidden = false; }, 0);
    });
  }
})();
