// Single-key shortcuts stay off while someone types, holds a modifier, or has any dialog open
export function shortcutKey(e, doc = document) {
  const el = e.target;
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return null;
  if (el?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el?.tagName)) return null;
  if (doc.querySelector('[role="dialog"], [role="alertdialog"]')) return null;
  return e.key.toLowerCase();
}
