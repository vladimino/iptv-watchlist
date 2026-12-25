'use strict';
// AIR-1106: the shared behaviour of the filter sidebars of the main page, «Фильмы», «Программа» and «Люди»: the on/off switch and the «Сбросить»
// button with the number of selected filters. The looks are in filters.css; what a filter means stays in each page's script.
const FilterUI = (() => {
  // `label` and `attributes` are markup of our own code, never owner or provider text.
  const switchHTML = (label, attributes = '') => `<button type="button" class="f-switch" role="switch" aria-checked="false" ${attributes}><span>${label}</span><i aria-hidden="true"></i></button>`;
  const paintSwitch = (button, on) => button?.setAttribute('aria-checked', String(!!on));
  // `disabled` defaults to «nothing is selected»; a page whose reset also clears other things passes its own answer.
  function paintReset(button, count, disabled = !count) {
    if (!button) return;
    button.textContent = count ? `Сбросить (${count})` : 'Сбросить';
    // A disabled button drops the keyboard focus to the start of the page: hand it to the heading of its own sidebar first.
    if (disabled && typeof document !== 'undefined' && document.activeElement === button) {
      const heading = button.closest?.('.f-head')?.querySelector('h2');
      if (heading) {heading.tabIndex = -1; heading.focus({preventScroll: true});}
    }
    button.disabled = disabled;
  }
  return {switchHTML, paintSwitch, paintReset};
})();
