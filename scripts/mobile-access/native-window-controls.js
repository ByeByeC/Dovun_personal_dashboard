// Embedded in a throwaway Tauri test executable only. Exercise the existing
// settings controls. Never read cookies, session tickets or other page data.
((command, port) => {
  // WKWebView can report the new URL to Rust while JS still runs in the
  // splash document. Allow the desktop session gate to finish its redirect.
  if (location.origin !== 'http://127.0.0.1:' + port || window.top !== window || !window.__TAURI__ ||
    document.readyState === 'loading' || new URLSearchParams(location.search).has('launcher')) {
    return command === 'open' || command === 'ready' ? 'starting' : 'wrong-origin';
  }
  const find = (root, selector, names) => Array.from(root.querySelectorAll(selector))
    .find(node => names.includes(node.textContent.trim()) && node.getClientRects().length);
  if (location.hash !== '#/settings/mobile-access') {
    if (!['ready', 'open'].includes(command)) return 'not-settings';
    location.hash = '#/settings/mobile-access';
    return 'loading';
  }
  if (command === 'open' || command === 'ready') {
    if (find(document, 'button', ['重新连接本机', 'Reconnect to this computer'])) return 'login-failed';
    const button = find(document, 'button', ['开启并显示二维码', 'Turn on and show QR code']);
    if (!button || button.disabled) return 'loading';
    if (command === 'ready') return 'ready';
    button.click();
    return 'enabled';
  }
  if (command === 'scan') {
    const qr = document.querySelector('svg[role="img"][aria-label="手机配对二维码"], svg[role="img"][aria-label="QR code for phone pairing"]');
    return qr?.getClientRects().length ? new XMLSerializer().serializeToString(qr) : 'loading';
  }
  const claim = document.querySelector('section[aria-label="确认手机连接"], section[aria-label="Confirm phone connection"]');
  if (!claim) return 'loading';
  if (claim.querySelector('p[dir="ltr"]')?.textContent.trim() !== command) return 'mismatch';
  const approve = find(claim, 'button', ['确认连接', 'Confirm connection']);
  const reject = find(claim, 'button', ['拒绝连接', 'Decline connection']);
  if (!approve || !reject || claim.querySelectorAll('button').length !== 2 ||
      claim.querySelector('input, select, [role=checkbox], [role=switch]')) return 'unexpected-permissions';
  if (approve.disabled || reject.disabled) return 'checking';
  approve.click();
  return 'approved';
})
