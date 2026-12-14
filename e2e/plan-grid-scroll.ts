import type { Page } from './fixtures.js';

/** Position the visible time grid using its current time scale and the owning scroll container. */
export async function positionTimeGrid(page: Page, hour: number) {
  await page.getByTestId('timeline-scroll').evaluate((node, value) => {
    const originMinute = Number(node.getAttribute('data-start-minute'));
    const scale = Number(node.getAttribute('data-hour-height'));
    const top = Math.max(0, (value * 60 - originMinute) * scale / 60);
    if (node.scrollHeight > node.clientHeight + 1 && getComputedStyle(node).overflowY === 'auto') node.scrollTop = top;
    else {
      const main = node.closest('main');
      if (main) main.scrollTop = top;
    }
  }, hour);
}
