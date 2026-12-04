import { test, expect } from './fixtures';

test('manager preserves drafts across close and returns focus after editing', async ({ page }, info) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'A quieter corner of the web' })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const capture = async (name: string) => {
    if (process.env.FEED_UI_CAPTURE_DIR) {
      await page.screenshot({ path: `${process.env.FEED_UI_CAPTURE_DIR}/${info.project.name}-${name}.png`, animations: 'disabled', fullPage: true });
    }
  };
  await capture('reader');
  const open = page.getByRole('button', { name: 'Manage feeds', exact: true }).last();
  await open.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await capture('manager');
  await dialog.getByText('Add feed', { exact: true }).first().click();
  await dialog.getByLabel('Feed name', { exact: true }).fill('Draft source');
  await dialog.getByLabel('Feed URL', { exact: true }).fill('https://draft.example/rss');
  await capture('add');
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(open).toBeFocused();
  await open.click();
  await expect(dialog.getByLabel('Feed name', { exact: true })).toHaveValue('Draft source');
  await dialog.getByRole('button', { name: 'Edit', exact: true }).first().click();
  const edit = dialog.getByRole('form', { name: 'Edit Field Notes' });
  await expect(edit.getByLabel('Feed name', { exact: true })).toBeFocused();
  await edit.getByLabel('Feed name', { exact: true }).fill('Edited source');
  await expect(dialog.getByRole('button', { name: 'Add feed', exact: true })).toHaveCSS('background-color', 'rgb(245, 241, 234)');
  await expect(edit.getByRole('button', { name: 'Save changes', exact: true })).toHaveCSS('background-color', 'rgb(193, 119, 103)');
  await capture('edit');
  await page.keyboard.press('Escape');
  await open.click();
  await expect(edit.getByLabel('Feed name', { exact: true })).toHaveValue('Edited source');
  await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Feeds (3)', exact: true })).toBeFocused();
  await expect(dialog.getByLabel('Feed name', { exact: true })).toHaveValue('Draft source');
  await expect(dialog.getByRole('button', { name: 'Add feed', exact: true })).toHaveCSS('background-color', 'rgb(193, 119, 103)');
  await dialog.getByRole('button', { name: 'Delete', exact: true }).first().click();
  const confirmation = dialog.getByRole('group', { name: 'Confirm deletion of Field Notes' });
  await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await capture('delete');
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Delete', exact: true }).first()).toBeFocused();
});

test('manager validates fields and retains a pending form until validation finishes', async ({ page }) => {
  let releaseValidation: (() => void) | undefined;
  await page.route('**/api/feeds/validate', async route => {
    await new Promise<void>(resolve => { releaseValidation = resolve; });
    await route.fulfill({ json: { valid: true } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manage feeds', exact: true }).last().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Add feed', { exact: true }).first().click();
  const add = dialog.getByTestId('add-feed-section');
  const name = add.getByLabel('Feed name', { exact: true });
  const url = add.getByLabel('Feed URL', { exact: true });
  await dialog.getByRole('button', { name: 'Add feed', exact: true }).click();
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await name.fill('Pending source');
  await url.fill('file:///private');
  await dialog.getByRole('button', { name: 'Add feed', exact: true }).click();
  await expect(url).toBeFocused();
  await expect(dialog.getByText('Enter an HTTP or HTTPS feed URL.')).toBeVisible();
  await url.fill('https://pending.example/rss');
  await expect(url).toHaveAttribute('aria-invalid', 'false');
  await dialog.getByRole('button', { name: 'Add feed', exact: true }).click();
  await expect(name).toHaveAttribute('readonly', '');
  await expect(url).toHaveValue('https://pending.example/rss');
  await expect(dialog.getByRole('button', { name: 'Add feed…', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Edit', exact: true }).first().click();
  const edit = dialog.getByRole('form', { name: 'Edit Field Notes' });
  await expect(edit.getByLabel('Feed name', { exact: true })).toBeEditable();
  await edit.getByLabel('Feed name', { exact: true }).fill('Concurrent draft');
  await expect(edit.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled();
  await expect.poll(() => releaseValidation !== undefined).toBe(true);
  releaseValidation?.();
  await expect(dialog.getByRole('status', { name: 'Subscription updates', exact: true })).toHaveText('Feed added.');
  await expect(name).toHaveValue('');
  await expect(url).toHaveValue('');
  await expect(edit.getByLabel('Feed name', { exact: true })).toHaveValue('Concurrent draft');
  await expect(edit.getByRole('button', { name: 'Save changes', exact: true })).toBeEnabled();
  await expect(dialog.getByRole('heading', { name: 'Feeds (4)', exact: true })).toBeAttached();
});

test('manager explains duplicate, invalid, rate-limited and unavailable feed checks', async ({ page }) => {
  const responses = [
    { status: 400, json: { error: 'Unable to parse this feed URL.' } },
    { status: 429, json: { error: 'Too many requests' }, headers: { 'Retry-After': '42' } },
    { status: 503, json: { error: 'Unavailable' } },
  ];
  let requests = 0;
  await page.route('**/api/feeds/validate', route => route.fulfill(responses[requests++]));
  await page.goto('/');
  await page.getByRole('button', { name: 'Manage feeds', exact: true }).last().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Add feed', { exact: true }).first().click();
  const add = dialog.getByTestId('add-feed-section');
  const url = add.getByLabel('Feed URL', { exact: true });
  const submit = () => add.getByRole('button', { name: 'Add feed', exact: true }).click();
  await add.getByLabel('Feed name', { exact: true }).fill('Synthetic source');
  await url.fill('https://field-notes.example/rss');
  await submit();
  await expect(add.getByRole('alert')).toHaveText('This feed URL is already saved as “Field Notes”.');
  expect(requests).toBe(0);
  await url.fill('https://synthetic.example/rss');
  for (const message of [
    'This URL did not return a valid RSS or Atom feed. Check the address and try again.',
    'Too many feed checks. Wait 42 seconds, then try again.',
    'Unable to check this feed right now. Check your connection and try again in a moment.',
  ]) {
    await submit();
    await expect(add.getByRole('alert')).toHaveText(message);
  }
  expect(requests).toBe(3);
  await expect(dialog.getByRole('heading', { name: 'Feeds (3)', exact: true })).toBeAttached();
});
