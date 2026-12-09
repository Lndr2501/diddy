// Renders the native shell (opt-in Rust backend) in Chromium against a fake sidecar and clicks
// through every area. This is the check for what unit tests cannot see: a screen that needs a
// context the native shell does not provide (theme, matrix client, ...) or an overlay that
// crashes while it opens. The fake bridge is tests/native-ui/mockBridge.js (fixed rooms,
// messages, members, devices); it rejects commands it does not know, and the test fails on them.
const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

const read = (name) => fs.readFileSync(path.join(__dirname, '../native-ui', name), 'utf8');
const BRIDGE = read('mockBridge.js');

const CRASH = /Unexpected Application Error|Something went wrong|MatrixClient not initialized|not provided!|No \w+ provided/i;

test.describe('native shell (Rust backend) UI', () => {
  let page;
  const problems = [];

  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.addInitScript({ content: BRIDGE });
    page.on('pageerror', (error) => problems.push(`pageerror: ${error}`));
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      // React warnings (keys, forwardRef) are not crashes; the boundary and failed renders are
      if (/The above error occurred|Error handled by React Router|Uncaught/.test(text)) {
        problems.push(`console: ${text.slice(0, 300)}`);
      }
    });
    await page.goto('/');
    await expect(page.getByRole('link', { name: /Diddy Dev/ })).toBeVisible({ timeout: 45000 });
    // the native shell looks like the JS shell: no extra bar with its own buttons
    await expect(page.getByText('Rust backend (experimental)')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'User Settings' })).toBeVisible();
  });

  test.afterAll(async () => {
    await page.close();
  });

  /** Fails with the step's name when the app crashed, logged a render error or asked the bridge for an unknown command. */
  const healthy = async (step) => {
    await page.waitForTimeout(250);
    const body = await page.locator('body').innerText();
    expect(body, `${step}: error page`).not.toMatch(CRASH);
    expect(problems, `${step}: errors`).toEqual([]);
    const unknown = await page.evaluate(() => [...new Set(window.__mock.unknown)]);
    expect(unknown, `${step}: commands without a fake`).toEqual([]);
  };

  const open = async (name) => {
    await page.getByRole('link', { name }).first().click();
    await page.waitForTimeout(500);
  };

  test('rooms render, a thread opens after a reply (two composers), and sending works', async () => {
    await open(/Diddy Dev/);
    await expect(page.getByText('Release 1.16.1 ist raus').first()).toBeVisible();
    await healthy('open room');

    const message = page.getByText('Thread-Start', { exact: true }).first();
    await message.hover();
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    await healthy('reply');
    await message.hover();
    await page.getByRole('button', { name: 'Open thread', exact: true }).click();
    await expect(page.getByText('Reply in thread').first()).toBeVisible();
    await healthy('open thread after a reply');

    const composer = page.locator('[data-slate-editor]').first();
    await composer.click();
    await page.keyboard.type('Hallo @ki');
    await expect(page.getByText('@kim:test.local').first()).toBeVisible();
    await healthy('mention autocomplete');
    await page.keyboard.press('Control+a');
    await page.keyboard.type('Servus');
    await page.keyboard.press('Enter');
    await expect
      .poll(() => page.evaluate(() => window.__mock.calls.includes('backend_send_event')))
      .toBe(true);
    await healthy('send');

    await page.getByRole('button', { name: 'Emoji', exact: true }).first().click();
    await healthy('emoji board');
    await page.mouse.click(700, 130);
    await page.getByRole('button', { name: 'Stickers', exact: true }).first().click();
    await healthy('sticker board');
    await page.mouse.click(700, 130);
  });

  test('a member opens the profile', async () => {
    await page.getByRole('button', { name: /Kim\s+@kim:test\.local/ }).first().click();
    await expect(page.getByRole('button', { name: 'Block User' })).toBeVisible();
    await healthy('member profile');
    await page.keyboard.press('Escape');
  });

  test('room settings open', async () => {
    await page.getByRole('button', { name: 'More options', exact: true }).click();
    await page.getByRole('button', { name: 'Room Settings' }).click();
    await expect(page.getByRole('button', { name: 'Permissions', exact: true })).toBeVisible();
    for (const tab of ['Members', 'Permissions', 'General']) {
      await page.getByRole('button', { name: tab, exact: true }).last().click();
      await healthy(`room settings ${tab}`);
    }
    await page.keyboard.press('Escape');
  });

  test('every settings page renders', async () => {
    await page.getByRole('button', { name: 'User Settings' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await healthy('settings open');
    for (const name of [
      'Appearance',
      'Chat',
      'Notifications',
      'Calls & Audio',
      'Profile',
      'Account',
      'Devices',
      'Emojis & Stickers',
      'Plugins',
      'Developer Tools',
      'About',
    ]) {
      await page.getByRole('dialog').getByText(name, { exact: true }).first().click();
      await page.waitForTimeout(400);
      await healthy(`settings ${name}`);
    }
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('direct message: image viewer and call', async () => {
    await open(/Anton/);
    await page.getByRole('button', { name: /Open image/ }).first().click();
    await expect(page.getByText('100%').first()).toBeVisible();
    await healthy('image viewer');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Call', exact: true }).click();
    await page.getByRole('button', { name: 'Voice', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Leave call' })).toBeVisible();
    await healthy('voice call');
    await page.getByRole('button', { name: 'Leave call' }).click();
    await healthy('leave call');
  });

  test('space, inbox, explore, create and search', async () => {
    await page.getByRole('button', { name: 'Te', exact: true }).click();
    await expect(page.getByText('Team Lounge').first()).toBeVisible();
    await healthy('space');
    await page.getByRole('link', { name: 'Team Lounge' }).first().click();
    await healthy('space room');
    await page.getByRole('button', { name: 'Inbox' }).click();
    await expect(page.getByText('New Project').first()).toBeVisible();
    await healthy('invites');
    for (const name of ['Notifications', 'Saved']) {
      await page.getByRole('link', { name, exact: true }).first().click();
      await healthy(`inbox ${name}`);
    }
    await page.getByRole('button', { name: 'Explore' }).click();
    await expect(page.getByText('Public Room').first()).toBeVisible();
    expect(await page.locator('body').innerText(), 'untranslated key').not.toMatch(/nativeBackend\./);
    await healthy('explore');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await healthy('create space');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Home' }).first().click();
    await page.getByRole('button', { name: 'Create Room' }).click();
    await healthy('create room');
    await page.getByRole('button', { name: 'New Message' }).click();
    await healthy('new message');
    await page.getByRole('link', { name: 'Message Search' }).click();
    await page.getByPlaceholder('Search for keyword').fill('Release');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Release 1.16.1 ist raus').first()).toBeVisible();
    await healthy('message search');
  });
});
