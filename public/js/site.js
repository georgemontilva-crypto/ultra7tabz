// Se carga en <head>: marca que hay JavaScript antes de pintar, para que las animaciones no parpadeen.
document.documentElement.classList.add('js');

document.addEventListener('DOMContentLoaded', function () {
  var items = document.querySelectorAll('.reveal');
  if (!('IntersectionObserver' in window)) {
    items.forEach(function (el) { el.classList.add('in'); });
    return;
  }
  // Escalonar las tarjetas de cada grupo
  document.querySelectorAll('.cards').forEach(function (grid) {
    grid.querySelectorAll('.reveal').forEach(function (el, i) {
      el.style.setProperty('--d', (i % 3) * 0.09 + 's');
    });
  });
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      if (e.isIntersecting) {
        var el = e.target;
        el.classList.add('in');
        io.unobserve(el);
        // Al terminar la entrada, se quitan las clases para que funcionen los efectos al pasar el mouse.
        var delay = parseFloat(getComputedStyle(el).getPropertyValue('--d')) || 0;
        setTimeout(function () {
          el.classList.remove('reveal', 'in');
          el.style.removeProperty('--d');
        }, 750 + delay * 1000);
      }
    });
  }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
  items.forEach(function (el) { io.observe(el); });

  // Botón con indicador de carga al verificar
  var form = document.querySelector('.verify-form');
  if (form) form.addEventListener('submit', function () { form.classList.add('sending'); });
});
