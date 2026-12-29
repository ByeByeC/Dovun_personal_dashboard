declare const takeMobileInvite: () => string | null | undefined;
import { connect } from './connect.js';
import { startMobileWeb } from './start.js';

// Old bookmarks follow the same primary workspace as a fresh visit. Preserve
// invitations from earlier desktops and the standalone page for other hosts.
const invite = takeMobileInvite();
if (location.origin === 'https://wwa.cby.red' && invite === undefined) {
  location.replace('/');
} else {
  startMobileWeb(connect, invite);
}
