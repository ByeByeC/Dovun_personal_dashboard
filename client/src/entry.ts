import './index.css';
import { supportsPairedWeb } from './mobile/workspace-choice.js';

// This is the sole entry for the desktop shell, private Web and paired Web.
// In particular, don't start the private session or restore a Hub draft while
// IndexedDB is still deciding which workspace owns this navigation.
declare const takeWorkspaceInvite: () => string | null | undefined;
const invite = typeof takeWorkspaceInvite === 'function' ? takeWorkspaceInvite() : undefined;
const params = new URLSearchParams(location.search);
if (supportsPairedWeb()) {
  // Same-document scans can dispatch popstate before hashchange. Neither
  // router nor usage analytics should observe an invitation as a route.
  let reloading = false;
  const scan = (event: Event) => {
    if (!location.hash.startsWith('#invite=')) return;
    event.stopImmediatePropagation();
    if (reloading) return;
    reloading = true;
    location.reload();
  };
  window.addEventListener('popstate', scan, true);
  window.addEventListener('hashchange', scan, true);
}
const launch = () => import('./main.js');
if (supportsPairedWeb() && (location.pathname === '/' || location.pathname === '/index.html') &&
    (invite !== undefined || params.get('workspace') !== 'private')) {
  void import('./mobile/workspace-entry.js').then(({ enterWorkspace }) => enterWorkspace(invite, launch));
} else {
  void launch();
}
