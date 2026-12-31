import assert from 'node:assert/strict';

export async function waitForWorkbenchLoaded(page, timeout = 30_000) {
  await page.waitForFunction(
    () => {
      const text = document.body?.innerText || '';
      return (
        text.includes('欢迎使用') ||
        text.includes('主要导航') ||
        Boolean(document.querySelector('nav[aria-label="主要导航"]')) ||
        Boolean(document.querySelector('.wb-onboarding'))
      );
    },
    null,
    { timeout },
  );
}

export async function skipOnboardingIfPresent(page) {
  await waitForWorkbenchLoaded(page);
  const skipBtn = page.getByRole('button', { name: '稍后配置' });
  if (await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click();
    await page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 15_000 });
    return true;
  }
  const laterBtn = page.getByRole('button', { name: '稍后设置，进入工作台' });
  if (await laterBtn.isVisible().catch(() => false)) {
    await laterBtn.click();
    await page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 15_000 });
    return true;
  }
  await page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 15_000 });
  return false;
}

export async function navigatePage(page, label) {
  const nav = page.getByRole('navigation', { name: '主要导航' });
  await nav.getByRole('button', { name: label }).click();
}

export async function addConnectionInSettings(page, { provider, displayName, apiKey, testAndVerify = true }) {
  await navigatePage(page, '设置');
  await page.getByRole('heading', { name: '设置', level: 1 }).waitFor({ state: 'visible', timeout: 15_000 });

  const addBtn = page.getByRole('button', { name: '添加连接' });
  if (await addBtn.isVisible().catch(() => false)) {
    await addBtn.click();
  }

  await page.getByLabel('服务预设').selectOption(provider);
  await page.getByLabel('连接名称').fill(displayName);
  const keyInput = page.locator('input[placeholder*="API Key"]');
  await keyInput.fill(apiKey);

  if (testAndVerify) {
    await page.getByRole('button', { name: '测试连接 / 刷新模型' }).click();
    await page
      .locator('section[aria-label="已保存连接列表"] .wb-connection-row')
      .filter({ hasText: displayName })
      .filter({ hasText: '已验证' })
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 });
  } else {
    await page.getByRole('button', { name: '保存连接' }).click();
    await page
      .locator('section[aria-label="已保存连接列表"] .wb-connection-row')
      .filter({ hasText: displayName })
      .first()
      .waitFor({ state: 'visible', timeout: 15_000 });
  }
}

export async function savePurposeDefaultsInSettings(page, { imageConnectionName, imageModel, videoConnectionName, videoModel }) {
  await navigatePage(page, '设置');
  const imgConnSelect = page.getByLabel('默认图片连接');
  await imgConnSelect.waitFor({ state: 'visible', timeout: 15_000 });

  if (imageConnectionName !== undefined) {
    if (imageConnectionName === '') {
      await imgConnSelect.selectOption('');
    } else {
      const imgOption = await imgConnSelect.locator('option').evaluateAll((opts, name) => {
        const found = opts.find(o => o.textContent?.includes(name));
        return found ? found.value : null;
      }, imageConnectionName);
      assert.ok(imgOption !== null, `Could not find image connection option matching "${imageConnectionName}"`);
      await imgConnSelect.selectOption(imgOption);
    }
  }
  if (imageModel !== undefined) {
    const imgModelSelect = page.getByLabel('默认图片型号');
    await imgModelSelect.locator(`option[value="${imageModel}"]`).waitFor({ state: 'attached', timeout: 10_000 });
    await imgModelSelect.selectOption(imageModel);
  }

  if (videoConnectionName !== undefined) {
    if (videoConnectionName === '') {
      const vidConnSelect = page.getByLabel('默认视频连接');
      await vidConnSelect.selectOption('');
    } else {
      const vidConnSelect = page.getByLabel('默认视频连接');
      const vidOption = await vidConnSelect.locator('option').evaluateAll((opts, name) => {
        const found = opts.find(o => o.textContent?.includes(name));
        return found ? found.value : null;
      }, videoConnectionName);
      assert.ok(vidOption !== null, `Could not find video connection option matching "${videoConnectionName}"`);
      await vidConnSelect.selectOption(vidOption);
    }
  }
  if (videoModel !== undefined) {
    const vidModelSelect = page.getByLabel('默认视频型号');
    await vidModelSelect.locator(`option[value="${videoModel}"]`).waitFor({ state: 'attached', timeout: 10_000 });
    await vidModelSelect.selectOption(videoModel);
  }

  const saveBtn = page.getByRole('button', { name: '保存默认设置' });
  await saveBtn.click();
  await page.locator('[role="status"]').filter({ hasText: /默认设置已保存/ }).first().waitFor({ state: 'visible', timeout: 15_000 });
}

export async function waitForDraftSaved(page) {
  await page.waitForFunction(
    () => !document.querySelector('[aria-busy="true"]'),
    null,
    { timeout: 15_000 },
  );
  // Brief settle for async PUT /drafts response to complete.
  await page.waitForTimeout(200);
}
