// Native (Tauri) application menu bar. The browser mock has no menu at all — every export here is a no-op
// when !isTauri. Keyboard shortcuts stay in main.ts's keydown handler (fire once, never while typing in a
// field); menu items show the shortcut as a label hint only and never register an accelerator.
import { isTauri } from './platform';

export interface MenuHandlers {
  newProject(): void; openProject(): void; openRecent(path: string): void; clearRecent(): void;
  save(): void; saveAs(): void; addPhotos(): void;
  exportImage(): void; exportSelection(): void; exportSheets(): void;
  exit(): void;
  undo(): void; redo(): void; copySelection(): void; paste(): void; duplicate(): void; deleteSelection(): void; selectAll(): void;
  fitView(): void; zoom100(): void; zoomIn(): void; zoomOut(): void; fitSelection(): void;
  help(): void;
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
/** "Undo" -> "Undo\tCtrl+Z" on Windows/Linux; macOS omits the hint (no accelerators are registered anywhere). */
const hint = (label: string, shortcut: string) => (isMac || !shortcut ? label : `${label}\t${shortcut}`);

const baseName = (path: string) => (path.split(/[\\/]/).pop() || path).replace(/\.tych\.json$|\.tych$|\.json$/i, '');

let handlersRef: MenuHandlers | null = null;
let recentSubmenu: import('@tauri-apps/api/menu').Submenu | null = null;

async function buildRecentItems(paths: string[]) {
  const { MenuItem, PredefinedMenuItem } = await import('@tauri-apps/api/menu');
  if (!paths.length) return [await MenuItem.new({ text: '(none)', enabled: false })];
  const items: (import('@tauri-apps/api/menu').MenuItem | import('@tauri-apps/api/menu').PredefinedMenuItem)[] =
    await Promise.all(paths.map(p => MenuItem.new({ text: baseName(p), action: () => handlersRef?.openRecent(p) })));
  items.push(await PredefinedMenuItem.new({ item: 'Separator' }));
  items.push(await MenuItem.new({ text: 'Clear', action: () => handlersRef?.clearRecent() }));
  return items;
}

/** Rebuild File > Open Recent whenever the recent-projects list changes. No-op in the browser / before the menu exists. */
export async function updateRecentMenu(paths: string[]): Promise<void> {
  if (!isTauri || !recentSubmenu) return;
  const existing = await recentSubmenu.items();
  for (const it of existing) await recentSubmenu.remove(it);
  await recentSubmenu.append(await buildRecentItems(paths));
}

/** Build the File / Edit / View / Help menu bar and install it as the app menu. No-op in the browser mock. */
export async function createAppMenu(handlers: MenuHandlers, recent: string[]): Promise<void> {
  if (!isTauri) return;
  handlersRef = handlers;
  const { Menu, Submenu, MenuItem, PredefinedMenuItem } = await import('@tauri-apps/api/menu');
  const mi = (text: string, shortcut: string, action: () => void) => MenuItem.new({ text: hint(text, shortcut), action });
  const sep = () => PredefinedMenuItem.new({ item: 'Separator' });

  recentSubmenu = await Submenu.new({ text: 'Open Recent', items: await buildRecentItems(recent) });

  const fileMenu = await Submenu.new({
    text: 'File',
    items: [
      await mi('New', 'Ctrl+N', handlers.newProject),
      await mi('Open…', 'Ctrl+O', handlers.openProject),
      recentSubmenu,
      await sep(),
      await mi('Save', 'Ctrl+S', handlers.save),
      await mi('Save As…', 'Ctrl+Shift+S', handlers.saveAs),
      await sep(),
      await mi('Add Photos…', 'Ctrl+I', handlers.addPhotos),
      await sep(),
      await mi('Export…', 'Ctrl+E', handlers.exportImage),
      await mi('Export Selection', 'Ctrl+Shift+E', handlers.exportSelection),
      await mi('Export Sheets…', '', handlers.exportSheets),
      await sep(),
      await mi('Exit', '', handlers.exit),
    ],
  });

  const editMenu = await Submenu.new({
    text: 'Edit',
    items: [
      await mi('Undo', 'Ctrl+Z', handlers.undo),
      await mi('Redo', 'Ctrl+Shift+Z', handlers.redo),
      await sep(),
      await mi('Copy', 'Ctrl+C', handlers.copySelection),
      await mi('Paste', 'Ctrl+V', handlers.paste),
      await mi('Duplicate', 'Ctrl+D', handlers.duplicate),
      await mi('Delete', 'Delete', handlers.deleteSelection),
      await sep(),
      await mi('Select All', 'Ctrl+A', handlers.selectAll),
    ],
  });

  const viewMenu = await Submenu.new({
    text: 'View',
    items: [
      await mi('Fit', 'Ctrl+0', handlers.fitView),
      await mi('Actual Size (100%)', 'Ctrl+1', handlers.zoom100),
      await mi('Zoom In', 'Ctrl+=', handlers.zoomIn),
      await mi('Zoom Out', 'Ctrl+-', handlers.zoomOut),
      await mi('Fit Selection', 'Shift+2', handlers.fitSelection),
    ],
  });

  const helpMenu = await Submenu.new({
    text: 'Help',
    items: [await mi('Keyboard Shortcuts', 'F1', handlers.help)],
  });

  const menu = await Menu.new({ items: [fileMenu, editMenu, viewMenu, helpMenu] });
  await menu.setAsAppMenu();
}
