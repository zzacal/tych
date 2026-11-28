// Context menu shared by the canvas and the photo tray (v11). One implementation so both get the same roles and
// keyboard handling: role=menu / menuitem, arrow keys, Home / End, Enter / Space, Right opens a submenu, Left / Esc
// leaves it, Tab or a press outside closes. Hovering an entry focuses it, so mouse and keyboard share one highlight.
// Styling: `.ctx-menu` in styles.css.

export interface MenuItemSpec {
  label: string;
  /** Shortcut shown right-aligned (display only). */
  hint?: string;
  enabled?: boolean;
  /** Defined = a check item (menuitemcheckbox). */
  checked?: boolean;
  action?: () => void;
  sub?: MenuItemSpec[];
  /** Entry focused / hovered (true) or left (false), e.g. to outline the layer it names. */
  onActive?: (on: boolean) => void;
  /** Written to data-item (tests / automation). */
  id?: string;
}
export type MenuEntry = MenuItemSpec | 'sep';

export interface OpenMenu { el: HTMLDivElement; close(): void }

let current: OpenMenu | null = null;

export function closeContextMenu(): void { current?.close(); }
export function contextMenuOpen(): boolean { return !!current; }

export function openContextMenu(clientX: number, clientY: number, entries: MenuEntry[], onClose?: () => void): OpenMenu {
  closeContextMenu();
  const prevFocus = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;

  const enabledItems = (m: HTMLElement) => [...m.children].filter((c): c is HTMLElement =>
    c instanceof HTMLElement && c.getAttribute('role')?.startsWith('menuitem') === true && c.getAttribute('aria-disabled') !== 'true');
  const closeSubs = (m: HTMLElement, except?: HTMLElement) => {
    for (const s of m.querySelectorAll<HTMLElement>('[data-sub]')) {
      if (except && s.parentElement === except) continue;
      s.parentElement?.setAttribute('aria-expanded', 'false');
      s.remove();
    }
  };

  function build(list: MenuEntry[], isSub: boolean): HTMLDivElement {
    const m = document.createElement('div');
    m.className = 'ctx-menu';
    m.setAttribute('role', 'menu');
    if (isSub) m.setAttribute('data-sub', ''); else m.setAttribute('data-tych-context-menu', '');
    m.addEventListener('contextmenu', e => e.preventDefault());
    for (const e of list) {
      if (e === 'sep') {
        const s = document.createElement('div');
        s.className = 'ctx-sep';
        s.setAttribute('role', 'separator');
        m.appendChild(s);
        continue;
      }
      const enabled = e.enabled !== false && (!e.sub || e.sub.length > 0);
      const r = document.createElement('div');
      r.className = 'ctx-item';
      r.tabIndex = -1;
      r.setAttribute('role', e.checked === undefined ? 'menuitem' : 'menuitemcheckbox');
      if (e.checked !== undefined) r.setAttribute('aria-checked', String(e.checked));
      if (!enabled) r.setAttribute('aria-disabled', 'true');
      r.setAttribute('data-menu', e.label);
      if (e.id) r.setAttribute('data-item', e.id);
      const label = document.createElement('span');
      label.className = 'ctx-label';
      label.textContent = (e.checked ? '✓ ' : '') + e.label;
      r.appendChild(label);
      if (e.sub) {
        r.setAttribute('aria-haspopup', 'menu');
        r.setAttribute('aria-expanded', 'false');
      }
      const hint = document.createElement('span');
      hint.className = 'ctx-hint';
      hint.textContent = e.sub ? '›' : e.hint ?? '';
      hint.setAttribute('aria-hidden', 'true');
      r.appendChild(hint);
      const openSub = (focusFirst: boolean) => {
        if (!enabled || !e.sub) return;
        let s = r.querySelector<HTMLDivElement>(':scope > [data-sub]');
        if (!s) {
          s = build(e.sub, true);
          r.appendChild(s);
          r.setAttribute('aria-expanded', 'true');
          // flip to the left when it would leave the window
          const b = s.getBoundingClientRect();
          if (b.right > window.innerWidth - 4) { s.style.left = 'auto'; s.style.right = '100%'; }
          if (b.bottom > window.innerHeight - 4) s.style.top = `${Math.min(-5, window.innerHeight - 4 - b.bottom)}px`;
        }
        if (focusFirst) enabledItems(s)[0]?.focus();
      };
      r.addEventListener('pointerenter', () => { if (enabled) r.focus(); closeSubs(m, r); openSub(false); });
      r.addEventListener('focus', () => e.onActive?.(true));
      r.addEventListener('blur', () => e.onActive?.(false));
      r.addEventListener('click', ev => {
        ev.stopPropagation();
        if (!enabled) return;
        if (e.sub) { openSub(true); return; }
        close();
        e.action?.();
      });
      r.addEventListener('keydown', ev => {
        if (ev.target !== r) return;
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); r.click(); }
        else if (ev.key === 'ArrowRight' && e.sub) { ev.preventDefault(); ev.stopPropagation(); openSub(true); }
      });
      m.appendChild(r);
    }
    m.addEventListener('keydown', ev => {
      // the innermost menu containing the focused entry handles the key; nothing reaches the app shortcuts
      ev.stopPropagation();
      const items = enabledItems(m);
      const i = items.indexOf(document.activeElement as HTMLElement);
      const go = (n: number) => { ev.preventDefault(); items[(n + items.length) % items.length]?.focus(); };
      if (ev.key === 'ArrowDown') go(i + 1);
      else if (ev.key === 'ArrowUp') go(i < 0 ? items.length - 1 : i - 1);
      else if (ev.key === 'Home') go(0);
      else if (ev.key === 'End') go(items.length - 1);
      else if (ev.key === 'Tab') { ev.preventDefault(); close(); }
      else if (ev.key === 'Escape' || (ev.key === 'ArrowLeft' && isSub)) {
        ev.preventDefault();
        if (isSub) { const parent = m.parentElement; closeSubs(parent?.parentElement ?? root); parent?.focus(); }
        else close();
      }
    });
    m.addEventListener('keyup', ev => ev.stopPropagation());
    return m;
  }

  const root = build(entries, false);
  root.tabIndex = -1;
  document.body.appendChild(root);
  const b = root.getBoundingClientRect();
  root.style.left = `${Math.max(0, Math.min(clientX, window.innerWidth - b.width - 4))}px`;
  root.style.top = `${Math.max(0, Math.min(clientY, window.innerHeight - b.height - 4))}px`;

  let closed = false;
  const onDown = (e: PointerEvent) => { if (!root.contains(e.target as Node)) close(); };
  const onBlur = () => close();
  function close() {
    if (closed) return;
    closed = true;
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('resize', onBlur);
    const hadFocus = root.contains(document.activeElement);
    root.remove();
    if (current === handle) current = null;
    if (hadFocus && prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
    onClose?.();
  }
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('blur', onBlur);
  window.addEventListener('resize', onBlur);
  const handle: OpenMenu = { el: root, close };
  current = handle;
  // focus the menu itself: the first Arrow Down lands on the first entry, and a mouse user sees no stray highlight
  root.focus({ preventScroll: true });
  return handle;
}
