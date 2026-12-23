'use strict';

(() => {
  const controls = new Map();
  let opened;
  let sequence = 0;

  function close(restoreFocus = false) {
    if (!opened) return;
    const control = opened;
    opened = undefined;
    control.button.setAttribute('aria-expanded', 'false');
    if (control.popup.matches(':popover-open')) control.popup.hidePopover();
    control.popup.hidden = true;
    if (restoreFocus) control.button.focus();
  }

  function position(control) {
    const rect = control.button.getBoundingClientRect();
    const spaceBelow = innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const height = Math.min(280, Math.max(spaceBelow, spaceAbove));
    control.popup.style.width = Math.min(rect.width, innerWidth - 24) + 'px';
    control.popup.style.maxHeight = Math.max(80, height) + 'px';
    control.popup.style.left = Math.max(12, Math.min(rect.left, innerWidth - rect.width - 12)) + 'px';
    control.popup.style.top = (spaceBelow >= Math.min(200, spaceAbove) ? rect.bottom + 6 :
      Math.max(12, rect.top - Math.min(height, control.popup.scrollHeight) - 6)) + 'px';
  }

  function refresh(control) {
    const { source, button } = control;
    const label = source.selectedOptions[0]?.textContent || '선택';
    if (button.textContent !== label) button.textContent = label;
    button.disabled = source.disabled;
    const caption = source.getAttribute('aria-label') ||
      source.labels?.[0]?.firstChild?.textContent?.trim() || '선택';
    button.setAttribute('aria-label', caption + ' · ' + label);
  }

  function open(control, last = false) {
    close();
    refresh(control);
    if (control.source.disabled) return;
    const options = [...control.source.options];
    control.popup.replaceChildren(...options.map(option => {
      const button = document.createElement('button');
      button.type = 'button';
      button.role = 'option';
      button.textContent = option.textContent;
      button.disabled = option.disabled || option.parentElement?.disabled === true;
      button.setAttribute('aria-selected', String(option.selected));
      button.addEventListener('click', () => {
        control.source.value = option.value;
        control.button.removeAttribute('aria-invalid');
        control.source.dispatchEvent(new Event('input', { bubbles: true }));
        control.source.dispatchEvent(new Event('change', { bubbles: true }));
        refresh(control);
        close(true);
      });
      return button;
    }));
    opened = control;
    control.popup.hidden = false;
    control.button.setAttribute('aria-expanded', 'true');
    control.popup.closest('dialog')?.append(control.popup);
    if (control.popup.showPopover) control.popup.showPopover();
    position(control);
    const enabled = [...control.popup.querySelectorAll('button:not(:disabled)')];
    (last ? enabled.at(-1) : enabled.find(button => button.getAttribute('aria-selected') === 'true') || enabled[0])?.focus();
  }

  function enhance(source) {
    if (controls.has(source)) return refresh(controls.get(source));
    const wrapper = document.createElement('span');
    wrapper.className = 'sonac-select';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sonac-select-button';
    button.role = 'combobox';
    button.setAttribute('aria-haspopup', 'listbox');
    button.setAttribute('aria-expanded', 'false');
    const popup = document.createElement('div');
    popup.className = 'sonac-select-options';
    popup.id = 'sonac-options-' + ++sequence;
    popup.role = 'listbox';
    popup.hidden = true;
    if (popup.showPopover) popup.setAttribute('popover', 'auto');
    button.setAttribute('aria-controls', popup.id);
    source.before(wrapper);
    wrapper.append(source, button);
    (source.closest('dialog') || document.body).append(popup);
    source.classList.add('sonac-select-source');
    source.hidden = true;
    source.tabIndex = -1;
    source.setAttribute('aria-hidden', 'true');
    const control = { source, button, popup };
    controls.set(source, control);
    button.addEventListener('click', () => opened === control ? close() : open(control));
    button.addEventListener('keydown', event => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      open(control, event.key === 'End' || event.key === 'ArrowUp');
    });
    popup.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); close(true); return; }
      if (event.key === 'Tab') { close(true); return; }
      const options = [...popup.querySelectorAll('button:not(:disabled)')];
      const current = options.indexOf(document.activeElement);
      const targets = { ArrowDown: (current + 1) % options.length,
        ArrowUp: (current - 1 + options.length) % options.length, Home: 0, End: options.length - 1 };
      if (event.key in targets) {
        event.preventDefault();
        options[targets[event.key]]?.focus();
      }
    });
    popup.addEventListener('toggle', event => {
      if (event.newState === 'closed' && opened === control) close();
    });
    source.addEventListener('change', () => refresh(control));
    source.addEventListener('invalid', event => {
      event.preventDefault();
      button.focus();
      button.setAttribute('aria-invalid', 'true');
    });
    new MutationObserver(() => refresh(control))
      .observe(source, { attributes: true, childList: true, subtree: true });
    refresh(control);
  }

  window.refreshSonacSelects = () => {
    document.querySelectorAll('#settings-page select').forEach(enhance);
  };
  document.addEventListener('pointerdown', event => {
    if (opened && !opened.button.contains(event.target) && !opened.popup.contains(event.target)) close();
  });
  window.addEventListener('resize', () => close());
  document.addEventListener('scroll', event => {
    if (opened && !opened.popup.contains(event.target)) close();
  }, true);
  window.refreshSonacSelects();
})();
