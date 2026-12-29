// A file-level scope leaves the private site and sibling deployments alone,
// even when mobile.html is hosted directly at the origin root.
export async function registerMobileShell() {
  if (!import.meta.env.PROD || !window.isSecureContext || !('serviceWorker' in navigator)) return;
  const entry = new URL('./mobile.html', location.href);
  if (location.href !== entry.href) return;
  try {
    await navigator.serviceWorker.register(new URL('./mobile-shell.js', entry), {
      scope: entry.href, updateViaCache: 'none',
    });
  } catch {
    // Storage denial or an incomplete release must not block an online session.
  }
}
