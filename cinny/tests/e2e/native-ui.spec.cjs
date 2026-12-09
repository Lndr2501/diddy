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

    const releaseMsg = page.getByText('Release 1.16.1 ist raus', { exact: true }).first();
    await releaseMsg.hover();
    await page.getByRole('button', { name: 'Save message', exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => window.__mock.calls.includes('backend_set_account_data')))
      .toBe(true);
    await healthy('save message');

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

  test('room header parity: pins, notifications, media & files, jump to time and room search', async () => {
    // Pinned messages button shows count, opens menu, jumps to message and unpins.
    const pinBtn = page.getByRole('button', { name: 'Pinned Messages' });
    await expect(pinBtn).toBeVisible();
    await expect(pinBtn).toContainText('1');
    await pinBtn.click();
    await expect(page.getByText('Pinned Messages').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Open', exact: true }).first()).toBeVisible();
    await healthy('pinned messages menu');
    await page.getByRole('button', { name: 'Open', exact: true }).first().click();
    await healthy('open pinned message');

    await pinBtn.click();
    await page.getByRole('button', { name: 'Unpin', exact: true }).first().click();
    await expect(page.getByText('No pinned messages')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.__mock.calls.includes('backend_send_state')))
      .toBe(true);
    await healthy('unpin message');
    await page.keyboard.press('Escape');

    // Notifications mode switcher updates push rules through backend_set_room_notification_mode.
    await page.getByRole('button', { name: 'More options', exact: true }).click();
    await page.getByRole('button', { name: 'Notifications', exact: true }).click();
    await page.getByRole('button', { name: 'Mute', exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(() => window.__mock.calls.includes('backend_set_room_notification_mode'))
      )
      .toBe(true);
    await healthy('room notification mode switcher');
    await page.keyboard.press('Escape');

    // Media & Files opens directly on the Media & Files room settings tab.
    await page.getByRole('button', { name: 'More options', exact: true }).click();
    await page.getByRole('button', { name: 'Media & Files', exact: true }).click();
    await expect(page.getByRole('tab', { name: /Files \(1\)/ })).toBeVisible();
    await page.getByRole('tab', { name: /Files \(1\)/ }).click();
    await expect(page.getByText('doc.pdf').first()).toBeVisible();
    await healthy('media and files');
    await page.keyboard.press('Escape');

    // Jump to Time dialog opens, applies preset and jumps in timeline.
    await page.getByRole('button', { name: 'More options', exact: true }).click();
    await page.getByRole('button', { name: 'Jump to Time', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Open Timeline', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Beginning', exact: true }).click();
    await page.getByRole('button', { name: 'Open Timeline', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Open Timeline', exact: true })).toHaveCount(0);
    await healthy('jump to time');

    // Search Messages in an unencrypted room navigates with rooms=<roomId>.
    await page.getByRole('button', { name: 'More options', exact: true }).click();
    await page.getByRole('button', { name: 'Search Messages', exact: true }).click();
    await expect(page).toHaveURL(/rooms=%21dev/i);
    await page.getByPlaceholder('Search for keyword').fill('Release');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Release 1.16.1 ist raus').first()).toBeVisible();
    await healthy('room header search messages');

    // Return to Diddy Dev for the remaining tests.
    await open(/Diddy Dev/);
  });

  test('room settings open', async () => {
    await page.getByRole('button', { name: 'More options', exact: true }).click();
    await page.getByRole('button', { name: 'Room Settings' }).click();
    await expect(page.getByRole('button', { name: 'Permissions', exact: true })).toBeVisible();
    for (const tab of ['Members', 'Media & Files', 'Permissions', 'General']) {
      await page.getByRole('button', { name: tab, exact: true }).last().click();
      await healthy(`room settings ${tab}`);
    }
    await page.keyboard.press('Escape');
  });

  test('room settings: addresses, directory listing and upgrade', async () => {
    await page.getByRole('button', { name: 'More options', exact: true }).click();
    await page.getByRole('button', { name: 'Room Settings' }).click();
    await expect(page.getByText('Published Addresses', { exact: true })).toBeVisible();
    // the main address is the published one
    await expect(page.getByText('Main', { exact: true })).toBeVisible();

    // local addresses: list, add, a taken one is refused with its own text
    await page.getByRole('button', { name: 'Expand', exact: true }).click();
    await expect(page.getByText('#diddy:test.local')).toBeVisible();
    await page.getByLabel('New local address').fill('design crew');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('#design-crew:test.local')).toBeVisible();
    await page.getByLabel('New local address').fill('design-crew');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Address is already in use!')).toBeVisible();
    await healthy('room settings addresses');

    // publish a local address, make it the main one, unpublish it again, delete it
    await page.getByLabel('Select #design-crew:test.local').click();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    // the main address #dev and the new one carry the badge
    await expect(page.getByText('Published', { exact: true })).toHaveCount(2);
    await page.getByRole('button', { name: 'Set Main', exact: true }).click();
    await expect(page.getByText('Main', { exact: true })).toHaveCount(1);
    await page.getByLabel('Select #design-crew:test.local').click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByLabel('Select #design-crew:test.local')).toHaveCount(0);
    await healthy('room settings publish and delete address');

    // directory listing needs a public room: the switch is off for an invite-only one
    await expect(page.getByLabel('Publish to directory')).toBeDisabled();
    await page.getByRole('button', { name: /Invite Only/i }).click();
    await page.getByRole('button', { name: /^Public$/ }).click();
    await expect(page.getByLabel('Publish to directory')).toBeEnabled();
    await page.getByLabel('Publish to directory').click();
    await expect(page.getByLabel('Publish to directory')).toBeChecked();
    await healthy('room settings publish to directory');

    // upgrade: version choice, then the room points to its replacement
    await expect(page.getByText('Current version: 10.')).toBeVisible();
    await page.getByRole('button', { name: 'Upgrade', exact: true }).click();
    await page.getByRole('button', { name: '11', exact: true }).click();
    await page.getByRole('button', { name: 'Upgrade Room', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Open New Room', exact: true })).toBeVisible();
    await healthy('room settings upgrade');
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

  test('user panel: status menu, profile and emoji settings work natively', async () => {
    await page.getByRole('button', { name: /account/i }).first().click();
    await expect(page.getByText('Do Not Disturb').first()).toBeVisible();
    await expect(page.getByText('Invisible').first()).toBeVisible();
    await healthy('account menu');
    await page.getByText('Do Not Disturb').first().click();
    await healthy('pick status');
    // the status goes out as Matrix presence, like in the JS shell (DND is online + status message)
    await expect
      .poll(() => page.evaluate(() => window.__mock.lastPresence()))
      .toEqual({ presence: 'online', statusMsg: 'Do not disturb' });
    // back to online: do-not-disturb silences the notification toasts the later tests wait for
    await page.getByRole('button', { name: /account/i }).first().click();
    await page.getByText('Online', { exact: true }).last().click();
    await healthy('back to online');
    await expect
      .poll(() => page.evaluate(() => window.__mock.lastPresence()))
      .toMatchObject({ presence: 'online' });
    await page.getByRole('button', { name: 'User Settings' }).click();
    for (const name of ['Profile', 'Emojis & Stickers']) {
      await page.getByRole('dialog').getByText(name, { exact: true }).first().click();
      await page.waitForTimeout(500);
      expect(await page.locator('body').innerText(), `${name}: placeholder`).not.toMatch(
        /not yet supported on the native backend/i
      );
      await healthy(`settings ${name}`);
    }
    await page.keyboard.press('Escape');
  });

  test('direct message: image viewer, encrypted search hidden and call', async () => {
    await open(/Anton/);
    // Encrypted room must hide "Search Messages" just like the JS header.
    await page.getByRole('button', { name: 'More options', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Search Messages', exact: true })).toHaveCount(0);
    await healthy('encrypted room hides search messages');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /Open image/ }).first().click();
    await expect(page.getByText('100%').first()).toBeVisible();
    await healthy('image viewer');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Call', exact: true }).click();
    await page.getByRole('button', { name: 'Voice', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Leave call' })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.__mock.calls.includes('set_in_call')))
      .toBe(true);
    await healthy('voice call');
    await page.getByRole('button', { name: 'Leave call' }).click();
    await healthy('leave call');
  });

  test('header search field, global search modal (Ctrl+K), and space settings work', async () => {
    await open(/Diddy Dev/);
    const searchTrigger = page.getByRole('button', { name: 'Search', exact: true });
    await expect(searchTrigger).toBeVisible();
    await searchTrigger.click();
    const searchInput = page.getByLabel('Search rooms, people and spaces');
    await expect(searchInput).toBeVisible();
    await searchInput.fill('@ant');
    await expect(page.getByRole('button', { name: /Anton/ }).first()).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Hey, hast du den Build gesehen?').first()).toBeVisible();
    await healthy('global search jump to DM');

    await page.keyboard.press('Control+k');
    await expect(searchInput).toBeVisible();
    await searchInput.fill('*team');
    await expect(page.getByRole('button', { name: /Team/ }).first()).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Team Lounge').first()).toBeVisible();
    await healthy('global search Ctrl+K jump to space');

    await page.keyboard.press('Control+k');
    await expect(searchInput).toBeVisible();
    await searchInput.fill('kim');
    await expect(page.getByText('People', { exact: true })).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole('button', { name: /Kim/ }).first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(searchInput).toHaveCount(0);
    await healthy('global search directory users');

    // Open Space Settings from the Space header menu
    await page.getByRole('button', { name: 'More options' }).first().click();
    await page.getByRole('button', { name: 'Space Settings' }).click();
    await expect(page.getByRole('button', { name: 'Permissions', exact: true })).toBeVisible();
    for (const tab of ['Members', 'Permissions', 'Developer Tools', 'General']) {
      await page.getByRole('button', { name: tab, exact: true }).last().click();
      await healthy(`space settings ${tab}`);
    }
    await page.keyboard.press('Escape');
    await healthy('space settings close');
  });

  test('non-UI features: dynamic title, live message toast, read-elsewhere dismissal, invite toast, Escape read, and intro', async () => {
    await page.getByRole('button', { name: 'Home' }).first().click();
    await open(/Diddy Dev/);

    // Enable Dynamic Page Title in Appearance settings and verify title updates
    await page.getByRole('button', { name: 'User Settings' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    const dynamicTitleRow = page.getByRole('dialog').locator('div', { hasText: 'Dynamic Page Title' }).last();
    const dynamicSwitch = dynamicTitleRow.locator('input[type="checkbox"], [role="switch"]').first();
    if (await dynamicSwitch.count()) {
      await dynamicSwitch.click({ force: true });
      await expect(page).toHaveTitle(/Diddy Dev/);
    }
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await healthy('dynamic page title');

    const eventId = await page.evaluate(() =>
      window.__mock.addIncomingMessage('!child:test.local', '@kim:test.local', 'Live ping!')
    );
    await expect(page.getByText('Live ping!').first()).toBeVisible({ timeout: 5000 });
    await healthy('live message toast');

    await page.evaluate((evId) => window.__mock.markReadElsewhere('!child:test.local', evId), eventId);
    await expect(page.getByText('Live ping!')).toHaveCount(0, { timeout: 5000 });
    await healthy('read elsewhere dismisses toast');

    await page.evaluate(() => window.__mock.addInvite('!inv2:test.local', 'Secret Club', '@kim:test.local'));
    await expect(page.getByText('Invitation').first()).toBeVisible({ timeout: 5000 });
    await healthy('live invite toast');

    const receiptsBefore = await page.evaluate(
      () => window.__mock.calls.filter((c) => c === 'backend_send_receipt').length
    );
    await page.keyboard.press('Escape');
    await expect
      .poll(() =>
        page.evaluate(() => window.__mock.calls.filter((c) => c === 'backend_send_receipt').length)
      )
      .toBeGreaterThan(receiptsBefore);
    await healthy('Escape marks room as read');

    await page.evaluate(() => window.dispatchEvent(new Event('diddy-intro-open')));
    await expect(page.getByRole('dialog', { name: 'Einführung in Matrix' })).toBeVisible();
    await page.getByRole('button', { name: 'Schließen' }).click();
    await expect(page.getByRole('dialog', { name: 'Einführung in Matrix' })).toHaveCount(0);
    await healthy('matrix intro');
  });

  test('space, inbox, explore, create and search', async () => {
    await page.getByRole('button', { name: 'Te', exact: true }).click();
    await expect(page.getByText('Team Lounge').first()).toBeVisible();
    await healthy('space');

    // Space Lobby: hero, joined + unjoined rooms from hierarchy, join, add existing, options menu
    await page.getByRole('link', { name: 'Lobby', exact: true }).click();
    await expect(page.getByText('Team workspace').first()).toBeVisible();
    await expect(page.getByText('Team Lounge').first()).toBeVisible();
    await expect(page.getByText('Design Reviews').first()).toBeVisible();
    await expect(page.getByText('Suggested').first()).toBeVisible();
    await expect(page.getByText(/not available with the Rust backend yet/i)).toHaveCount(0);
    await healthy('space lobby');

    await page.getByRole('button', { name: 'Join', exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => window.__mock.calls.includes('backend_join')))
      .toBe(true);
    await expect(page.getByRole('button', { name: 'Join', exact: true })).toHaveCount(0);
    await healthy('space lobby join room');

    await page.getByRole('button', { name: 'Add Room', exact: true }).click();
    await page.getByRole('button', { name: 'Existing Room', exact: true }).click();
    await expect(page.getByText('Add Existing').first()).toBeVisible();
    await page.getByRole('button', { name: /Diddy Dev/ }).first().click();
    await page.getByRole('button', { name: 'Apply Changes', exact: true }).click();
    await expect(page.getByText('Add Existing')).toHaveCount(0);
    await expect(page.getByText('Diddy Dev').first()).toBeVisible();
    await healthy('space lobby add existing room');

    // Remove Diddy Dev back out of the space via the item menu (also tests power-level menu + Remove)
    await page.getByRole('button', { name: 'Room options', exact: true }).last().click();
    await expect(page.getByRole('button', { name: 'Set Suggested', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page.getByText('Diddy Dev')).toHaveCount(0);
    await healthy('space lobby remove room');

    await page.getByRole('button', { name: 'More Options', exact: true }).last().click();
    await expect(page.getByRole('button', { name: 'Space Settings', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Join All Rooms', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Auto-Join Rooms', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
    await healthy('space lobby header menu');

    // Join All Rooms: the lobby's rooms are joined already, so the menu says so (no crash, no error text)
    await page.getByRole('button', { name: 'Join All Rooms', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Already in all rooms', exact: true })).toBeVisible();
    await healthy('space lobby join all rooms');

    // Auto-Join Rooms is stored like the JS shell does (same key, per user) and can be switched off again
    await page.getByRole('button', { name: 'Auto-Join Rooms', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Auto-Join Rooms', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(
      await page.evaluate(() => localStorage.getItem('autoJoinSpaces:@luis:test.local') ?? '')
    ).toContain('!team:test.local');
    await page.getByRole('button', { name: 'Auto-Join Rooms', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Auto-Join Rooms', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
    await healthy('space lobby auto-join rooms');

    // Space Settings from the lobby opens the SPACE settings (the room settings have a Media & Files page)
    await page.getByRole('button', { name: 'Space Settings', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Permissions', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Media & Files', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await healthy('space lobby space settings');

    // the header search field opens the global search (desktop only, like the JS lobby)
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.getByLabel('Search rooms, people and spaces')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('Search rooms, people and spaces')).toHaveCount(0);
    await healthy('space lobby header search');

    await page.getByRole('link', { name: 'Team Lounge' }).first().click();
    await healthy('space room');

    // Inbox: Invites, Notifications (all + highlighted + mark as read), Saved (open + remove)
    await page.getByRole('button', { name: 'Inbox' }).click();
    await expect(page.getByText('New Project').first()).toBeVisible();
    await healthy('invites');

    await page.getByRole('link', { name: 'Notifications', exact: true }).first().click();
    await expect(page.getByText('Release 1.16.1 ist raus').first()).toBeVisible();
    await expect(page.getByText('Hey, hast du den Build gesehen?').first()).toBeVisible();
    await expect(page.getByText(/not available with the Rust backend yet/i)).toHaveCount(0);
    // a reply shows the quote of the message it answers (the first is the notification itself)
    await expect(page.getByText('Sehr gut').first()).toBeVisible();
    expect(await page.getByText('Release 1.16.1 ist raus').count()).toBeGreaterThan(1);
    await healthy('inbox Notifications');

    await page.getByRole('button', { name: 'Highlighted', exact: true }).click();
    await expect(page.getByText('Release 1.16.1 ist raus').first()).toBeVisible();
    await expect(page.getByText('Hey, hast du den Build gesehen?')).toHaveCount(0);
    await healthy('inbox Notifications highlighted');

    await page.getByRole('button', { name: 'All Notifications', exact: true }).click();
    await expect(page.getByText('Hey, hast du den Build gesehen?').first()).toBeVisible();
    await page.getByRole('button', { name: 'Mark as Read', exact: true }).first().click();
    await expect
      .poll(() => page.evaluate(() => window.__mock.calls.includes('backend_send_receipt')))
      .toBe(true);
    await healthy('inbox Notifications mark as read');

    await page.getByRole('link', { name: 'Saved', exact: true }).first().click();
    await expect(page.getByText('Release 1.16.1 ist raus').first()).toBeVisible();
    await expect(page.getByText(/not available with the Rust backend yet/i)).toHaveCount(0);
    await healthy('inbox Saved');

    await page.getByRole('button', { name: 'Open', exact: true }).first().click();
    await expect(page.getByText('Release 1.16.1 ist raus').first()).toBeVisible();
    await healthy('inbox Saved open');

    await page.getByRole('button', { name: 'Inbox' }).click();
    await page.getByRole('link', { name: 'Saved', exact: true }).first().click();
    await page.getByRole('button', { name: 'Remove from saved', exact: true }).first().click();
    await expect(page.getByText('No saved messages').first()).toBeVisible();
    await healthy('inbox Saved remove');

    await page.getByRole('button', { name: 'Explore' }).click();
    await expect(page.getByText('Public Room').first()).toBeVisible();
    expect(await page.locator('body').innerText(), 'untranslated key').not.toMatch(/nativeBackend\./);
    await healthy('explore');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('button', { name: /Create Space/ }).click();
    await page.locator('input[name="nameInput"]').fill('Fresh Native Space');
    await page.getByRole('button', { name: 'Create', exact: true }).last().click();
    await expect
      .poll(() => page.evaluate(() => window.__mock.calls.filter((c) => c === 'backend_create_room').length))
      .toBeGreaterThanOrEqual(1);
    await healthy('create space submit');
    await page.getByRole('button', { name: 'Home' }).first().click();
    await page.getByRole('button', { name: 'Create Room' }).click();
    await page.locator('input[name="nameInput"]').fill('Fresh Native Room');
    await page.getByRole('button', { name: 'Create', exact: true }).last().click();
    await expect
      .poll(() => page.evaluate(() => window.__mock.calls.filter((c) => c === 'backend_create_room').length))
      .toBeGreaterThanOrEqual(2);
    await healthy('create room submit');
    await page.getByRole('button', { name: 'New Message' }).click();
    await healthy('new message');
    await page.getByRole('link', { name: 'Message Search' }).click();
    await page.getByPlaceholder('Search for keyword').fill('Release');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Release 1.16.1 ist raus').first()).toBeVisible();
    await healthy('message search');
  });
  test('settings devices: another session is renamed, then signed out after the password challenge', async () => {
    await page.getByRole('button', { name: 'User Settings' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Devices', { exact: true }).first().click();
    await page.waitForTimeout(400);
    await expect(dialog.getByText('Phone', { exact: true })).toBeVisible();
    await healthy('devices page');
    // this device has its own Edit; the most recently active other session (Tablet) comes next
    await dialog.getByRole('button', { name: 'Edit' }).nth(1).click();
    await dialog.getByRole('textbox', { name: 'Edit' }).fill('Work tablet');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByText('Work tablet', { exact: true })).toBeVisible();
    await healthy('rename device');
    await dialog.getByRole('button', { name: 'Select to sign out Phone' }).click();
    await expect(dialog.getByText(/Logout from selected devices\. \(1 selected\)/)).toBeVisible();
    const logout = dialog.locator('form').getByRole('button', { name: 'Logout', exact: true });
    // the first press asks the server for the password challenge, the second one sends the password
    await logout.click();
    await expect(dialog.getByPlaceholder('Password')).toBeVisible();
    await dialog.getByPlaceholder('Password').fill('wrong');
    await logout.click();
    await expect(dialog.getByText('Invalid password')).toBeVisible();
    await healthy('wrong password');
    await dialog.getByPlaceholder('Password').fill('secret');
    await logout.click();
    await expect(dialog.getByText('Phone', { exact: true })).toHaveCount(0);
    await healthy('sign out device');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('settings notifications: keyword added and removed, a mode changed and set back natively', async () => {
    await page.getByRole('button', { name: 'User Settings' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Notifications', { exact: true }).first().click();
    await page.waitForTimeout(400);
    await healthy('notifications page');
    await expect(dialog.getByText('Push Rules (Native Backend)')).toHaveCount(0);
    await dialog.getByRole('textbox', { name: 'Add Keyword' }).fill('pizza');
    await dialog.getByRole('button', { name: 'Add Keyword' }).click();
    await expect(dialog.getByText('"pizza"', { exact: true })).toBeVisible();
    await healthy('add keyword');
    await dialog.getByRole('button', { name: 'Remove pizza' }).click();
    await expect(dialog.getByText('"pizza"', { exact: true })).toHaveCount(0);
    await healthy('remove keyword');
    // rooms: silence, then back to the default (Sound)
    const rooms = dialog.getByRole('radiogroup', { name: 'Notification mode' }).nth(2);
    await rooms.getByRole('radio', { name: 'Off' }).click();
    await expect(rooms.getByRole('radio', { name: 'Off' })).toBeChecked();
    await healthy('rooms off');
    await rooms.getByRole('radio', { name: 'Sound' }).click();
    await expect(rooms.getByRole('radio', { name: 'Sound' })).toBeChecked();
    await healthy('rooms sound');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
  test('settings: email notification switch and contact information work natively', async () => {
    await page.getByRole('button', { name: 'User Settings' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Notifications', { exact: true }).first().click();
    await page.waitForTimeout(400);
    await expect(dialog.getByText(/luis@test\.local/)).toBeVisible();
    // the switch that follows the "Email Notification" title
    const emailSwitch = dialog.locator('xpath=.//p[normalize-space()="Email Notification"]/following::*[@role="switch"][1]');
    await expect(emailSwitch).toBeVisible();
    await healthy('email notification row');
    // on: the email pusher is set, the switch follows the stored state
    await emailSwitch.click({ force: true });
    await expect
      .poll(() => page.evaluate(() => window.__mock.calls.filter((c) => c === 'backend_set_pusher').length))
      .toBeGreaterThanOrEqual(1);
    await healthy('email notification on');
    await dialog.getByRole('button', { name: 'Account', exact: true }).click();
    await page.waitForTimeout(400);
    await expect(dialog.getByText('luis@test.local', { exact: true })).toBeVisible();
    await healthy('contact information');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
  test('settings devices: this device, local key backup export and import, logout warning', async () => {
    await page.getByRole('button', { name: 'User Settings' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Devices', { exact: true }).first().click();
    await page.waitForTimeout(400);
    // this device: name, rename and logout like the JS tile
    await expect(dialog.getByText('Diddy', { exact: true }).first()).toBeVisible();
    await dialog.getByRole('button', { name: 'Edit' }).first().click();
    await dialog.getByRole('textbox', { name: 'Edit' }).fill('Desk Diddy');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByText('Desk Diddy', { exact: true })).toBeVisible();
    await healthy('rename this device');
    // export: the sidecar hands over the keys, the shell writes the password protected file
    await dialog.getByRole('button', { name: 'Expand' }).click();
    const passwords = dialog.locator('input[type="password"]');
    await passwords.nth(0).fill('hunter2');
    await passwords.nth(1).fill('hunter2');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      dialog.getByRole('button', { name: 'Export', exact: true }).click(),
    ]);
    const keyFile = await download.path();
    await healthy('export keys');
    // import the same file again: decrypted in the shell, imported by the sidecar
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      dialog.getByRole('button', { name: 'Import', exact: true }).click(),
    ]);
    await chooser.setFiles(keyFile);
    await dialog.locator('input[type="password"]').last().fill('hunter2');
    await dialog.getByRole('button', { name: 'Decrypt' }).click();
    await expect
      .poll(() => page.evaluate(() => window.__mock.importedKeys()))
      .toContain('S1');
    await healthy('import keys');
    // the logout dialog of this device opens with its warning-free native body
    await dialog.getByRole('button', { name: 'Logout', exact: true }).first().click();
    await expect(page.getByText(/You.re about to log out/i)).toBeVisible();
    await healthy('logout dialog');
    await page.getByRole('button', { name: 'Cancel' }).last().click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
  test('verification: this device asks, compares emojis and is verified; an incoming request is accepted and refused', async () => {
    await page.evaluate(() => window.__mock.setDeviceVerified(false));
    await page.getByRole('button', { name: 'User Settings' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Devices', { exact: true }).first().click();
    await dialog.getByRole('button', { name: 'Refresh' }).click();
    // this device asks the others
    await dialog.getByRole('button', { name: 'Verify with another device' }).click();
    await expect.poll(() => page.evaluate(() => window.__mock.verificationCalls())).toEqual(['request']);
    const flow = { flowId: 'flow-own', deviceId: 'OTHER', initiatedByMe: true };
    const verification = (extra) => page.evaluate((f) => window.__mock.verification(f), { ...flow, ...extra });
    await verification({ phase: 'requested' });
    await expect(page.getByText('Please accept the request from other device.')).toBeVisible();
    await healthy('verification requested');
    // the other device answered: this side starts the emoji flow by itself
    await verification({ phase: 'ready' });
    await expect
      .poll(() => page.evaluate(() => window.__mock.verificationCalls()))
      .toContain('start_sas flow-own');
    const emojis = [['🐶', 'Dog'], ['🐱', 'Cat'], ['🦁', 'Lion'], ['🐴', 'Horse'], ['🦄', 'Unicorn'], ['🐷', 'Pig'], ['🐘', 'Elephant']];
    await verification({ phase: 'started', emojis });
    await expect(page.getByText('Unicorn')).toBeVisible();
    await expect(page.getByText('Confirm the emoji below')).toBeVisible();
    await page.getByRole('button', { name: 'They Match' }).click();
    await expect
      .poll(() => page.evaluate(() => window.__mock.verificationCalls()))
      .toContain('confirm_sas flow-own');
    await verification({ phase: 'done' });
    await expect(page.getByText('Your device is verified.')).toBeVisible();
    await healthy('verification done');
    await page.getByRole('button', { name: 'Okay' }).click();
    await expect(page.getByText('Your device is verified.')).toHaveCount(0);

    // another device asks: accept, then the emojis differ
    const incoming = { flowId: 'flow-in', deviceId: 'PHONE', initiatedByMe: false };
    const incomingUpdate = (extra) => page.evaluate((f) => window.__mock.verification(f), { ...incoming, ...extra });
    await incomingUpdate({ phase: 'requested' });
    await page.getByRole('button', { name: 'Accept', exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => window.__mock.verificationCalls()))
      .toContain('accept flow-in');
    await incomingUpdate({ phase: 'ready' });
    await expect(page.getByText('Verification request has been accepted.')).toBeVisible();
    await incomingUpdate({ phase: 'started', emojis });
    await page.getByRole('button', { name: 'Do not Match' }).click();
    await expect
      .poll(() => page.evaluate(() => window.__mock.verificationCalls()))
      .toContain('cancel flow-in mismatch');
    await incomingUpdate({ phase: 'cancelled', cancelReason: 'The emojis did not match' });
    await expect(page.getByText('Verification has been canceled.')).toBeVisible();
    await page.getByRole('button', { name: 'Close' }).last().click();
    await healthy('verification canceled');
    await page.evaluate(() => window.__mock.setDeviceVerified(true));
    await page.keyboard.press('Escape');
  });

  test('settings account: display name reset, picture removal asks first', async () => {
    await page.getByRole('button', { name: 'User Settings' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Account', exact: true }).click();
    await page.waitForTimeout(500);
    const nameInput = dialog.locator('input[name="displayNameInput"]');
    await expect(nameInput).toHaveValue('Luis');
    await nameInput.fill('Luis H');
    // the cross next to the field takes the typed name back, like the JS shell
    await dialog.locator('button[type="reset"]').click();
    await expect(nameInput).toHaveValue('Luis');
    await healthy('display name reset');
    // removing the picture asks first; cancelling keeps it
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page.getByText('Are you sure', { exact: false }).first()).toBeVisible();
    await healthy('remove avatar alert');
    await page.keyboard.press('Escape');
    await expect(dialog.getByRole('button', { name: 'Remove', exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    // the confirm button is the last "Remove" on the page (the alert opens above the settings)
    await page.getByRole('button', { name: 'Remove', exact: true }).last().click();
    await expect(dialog.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(0);
    await healthy('avatar removed');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
  test('settings developer tools: access token and all account data types natively', async () => {
    await page.getByRole('button', { name: 'User Settings' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Developer Tools', exact: true }).click();
    await page.waitForTimeout(400);
    const enable = dialog.locator('xpath=.//p[normalize-space()="Enable Developer Tools"]/following::*[@role="switch"][1]');
    if ((await enable.getAttribute('aria-checked')) !== 'true') await enable.click({ force: true });
    await expect(dialog.getByText('Access Token', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => window.__mock.calls.filter((c) => c === 'backend_access_token').length))
      .toBeGreaterThanOrEqual(1);
    await healthy('access token');
    await dialog.getByRole('button', { name: 'Expand', exact: true }).click();
    await expect(dialog.getByText('app.diddy.extra', { exact: true })).toBeVisible();
    await healthy('account data types');
    // set developer tools back off for the later tests
    await enable.click({ force: true });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
});
