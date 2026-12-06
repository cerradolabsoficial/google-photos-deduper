import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { CHROME_PROFILE_DIR, DEFAULTS } from './config.js';

/**
 * Opens a Playwright browser context using either:
 * 1) An existing Chrome instance via CDP (--cdp http://localhost:9222), OR
 * 2) A dedicated persistent Google Chrome profile (.chrome-profile/) so Google Login persists across runs.
 */
export async function openBrowser({ cdpUrl = null, headless = false } = {}) {
  if (cdpUrl) {
    console.log(`[browser] Conectando ao Chrome existente via CDP: ${cdpUrl}`);
    const browser = await chromium.connectOverCDP(cdpUrl);
    const context = browser.contexts()[0] || (await browser.newContext());
    const page = context.pages().find((p) => p.url().includes('photos.google.com')) || (await context.newPage());
    return {
      context,
      page,
      async close() {
        await browser.close();
      },
    };
  }

  await fs.mkdir(CHROME_PROFILE_DIR, { recursive: true });
  console.log(`[browser] Abrindo Google Chrome com perfil persistente em: ${CHROME_PROFILE_DIR}`);

  const context = await chromium.launchPersistentContext(CHROME_PROFILE_DIR, {
    channel: 'chrome',
    headless,
    viewport: { width: 1360, height: 900 },
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });

  const page = context.pages()[0] || (await context.newPage());
  return {
    context,
    page,
    async close() {
      await context.close();
    },
  };
}

const PHOTOS_LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?service=lh2&passive=1209600&continue=https%3A%2F%2Fphotos.google.com%2F&followup=https%3A%2F%2Fphotos.google.com%2F&hl=pt-BR';

/**
 * Ensures the user is logged into Google Photos across any open tab in the context.
 * If redirected to Google's marketing page (google.com/photos/about), redirects directly
 * to the Google Accounts sign-in screen for Google Photos.
 * Returns the active Playwright Page displaying the main Google Photos library.
 */
export async function ensurePhotosLoggedIn(context, initialPage, targetUrl = DEFAULTS.photosUrl) {
  const page = initialPage;
  if (!page.url().startsWith('https://photos.google.com')) {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(1200);
  }

  const findLoggedInPhotosPage = async () => {
    const pages = context.pages().filter((p) => !p.isClosed());
    for (const candidate of pages) {
      try {
        const url = candidate.url();
        if (!url.startsWith('https://photos.google.com')) continue;
        if (url.includes('/login') || url.includes('accounts.google.com')) continue;

        const ready = await candidate.evaluate(() => {
          const hasPhotoLink = Boolean(document.querySelector('a[href*="/photo/"]'));
          const hasAccountBadge = Boolean(
            document.querySelector('a[aria-label*="Google Account" i], a[aria-label*="Conta do Google" i], img[src*="googleusercontent.com/a/"]')
          );
          const isPromoLanding = Boolean(
            document.querySelector('a[href*="accounts.google.com/ServiceLogin"]')
          );
          return hasPhotoLink || (hasAccountBadge && !isPromoLanding);
        });
        if (ready) {
          return candidate;
        }
      } catch {
        // Tab may be navigating during OAuth redirects
      }
    }
    return null;
  };

  const ensureMainTimeline = async (photosPage) => {
    const u = new URL(photosPage.url());
    const acctMatch = u.pathname.match(/^(\/u\/\d+\/)/);
    const baseTimelinePath = acctMatch ? acctMatch[1] : '/';
    // If login landed on /collections or another sub-section, go to the main Photos timeline
    if (u.pathname !== baseTimelinePath && !u.pathname.startsWith(`${baseTimelinePath}photo/`)) {
      const timelineUrl = `https://photos.google.com${baseTimelinePath}`;
      console.log(`[browser] Indo para a linha do tempo principal: ${timelineUrl}`);
      await photosPage.goto(timelineUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await photosPage.waitForTimeout(1500);
    }
    return photosPage;
  };

  const alreadyReady = await findLoggedInPhotosPage();
  if (alreadyReady) {
    return ensureMainTimeline(alreadyReady);
  }

  // If Google redirected to the marketing page (google.com/photos/about) instead of sign-in,
  // send the user directly to the Google Photos sign-in URL.
  const currentUrl = page.url();
  if (!currentUrl.includes('accounts.google.com')) {
    console.log('[browser] Redirecionando diretamente para a tela de login do Google Fotos...');
    await page.goto(PHOTOS_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  }

  console.log('\n====================================================================');
  console.log(' FACA LOGIN NA SUA CONTA GOOGLE NA JANELA DO CHROME QUE FOI ABERTA.');
  console.log(' Assim que sua galeria de fotos aparecer, o script continua sozinho.');
  console.log(' (Dica: o login fica salvo no perfil local para as proximas execucoes)');
  console.log('====================================================================\n');

  const start = Date.now();
  const timeoutMs = 10 * 60 * 1000; // 10 minutes
  while (Date.now() - start < timeoutMs) {
    const openPages = context.pages().filter((p) => !p.isClosed());
    if (openPages.length === 0) {
      throw new Error('Janela do Chrome foi fechada antes da deteccao do login.');
    }

    const readyPage = await findLoggedInPhotosPage();
    if (readyPage) {
      console.log('[browser] Login detectado! Galeria do Google Fotos carregada.');
      await readyPage.waitForTimeout(1500);
      return ensureMainTimeline(readyPage);
    }

    await new Promise((r) => setTimeout(r, 1500));
  }

  throw new Error('Tempo esgotado aguardando login no Google Fotos (10 minutos).');
}
