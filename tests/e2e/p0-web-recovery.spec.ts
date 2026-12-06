import { devices, expect, test } from '@playwright/test';

for (const device of ['Desktop Chrome', 'Pixel 7']) {
  test.describe(device, () => {
    const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = devices[device];
    test.use({ viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, serviceWorkers: 'block' });

    test('account cards stay independent when history is unavailable', async ({ page }) => {
      await page.goto('/?fixture=p0-multi-account');
      await expect(page.getByRole('region', { name: 'Codex · 帳號 1 額度' })).toContainText('17%');
      await expect(page.getByRole('region', { name: 'Codex · 帳號 2 額度' })).toContainText('18%');
      await expect(page.getByRole('region', { name: 'Codex · 舊版來源 額度' })).toContainText('51%');
      await expect(page.getByRole('region', { name: '近 7 天 AI 使用' })).toContainText('尚無歷史資料');
      await page.getByRole('button', { name: '查看 Codex · 帳號 2 詳情' }).click();
      await expect(page.getByRole('heading', { name: 'Codex · 帳號 2' })).toBeVisible();
      await expect(page.getByText('尚無此來源的歷史統計')).toBeVisible();
    });

    test('startup remains recoverable when a rewritten entry script is HTML', async ({ page }) => {
      await page.route('**/assets/index-*.js', (route) => route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<html>old module was rewritten to the app shell</html>',
      }), { times: 1 });
      await page.goto('/?fixture=p0-multi-account');
      await expect(page.getByText('儀表板的程式檔未能載入。請確認網路，再載入最新版本。')).toBeVisible();
      const bypassedShell = page.waitForRequest((request) => request.isNavigationRequest() && request.url().includes('_94ai_recover='));
      await page.getByRole('button', { name: '重新載入最新版本' }).click();
      await bypassedShell;
      await expect(page).toHaveURL(/\?fixture=p0-multi-account$/);
      await expect(page.getByRole('heading', { name: '蜂神榜 Ai 額度儀表板' })).toBeVisible();
      await expect(page.locator('#app-startup')).toHaveCount(0);
    });
  });
}


test.describe('offline after a PWA recovery', () => {
  test.use({ serviceWorkers: 'allow' });

  test('the recovered page can reload from the service worker without a network connection', async ({ context, page }) => {
    await page.route('**/assets/index-*.js', (route) => route.fulfill({
      status: 200, contentType: 'text/html', body: '<html>obsolete asset</html>',
    }), { times: 1 });
    await page.goto('/');
    await page.getByRole('button', { name: '重新載入最新版本' }).click();
    await expect(page.getByRole('heading', { name: '蜂神榜 Ai 額度儀表板' })).toBeVisible();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole('heading', { name: '蜂神榜 Ai 額度儀表板' })).toBeVisible();
    await expect(page.locator('#app-startup')).toHaveCount(0);
  });
});
