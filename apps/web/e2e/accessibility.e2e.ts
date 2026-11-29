import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { DEMO, signInPro } from './helpers';

/**
 * QA-02 — Automatic accessibility check (axe, WCAG 2.1 A and AA) of the pages patients and practices use most.
 * It catches what a machine can see (names, contrast, structure); a screen-reader pass by a person is still needed.
 */
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/**
 * Contrast gaps that come from the theme colours themselves (docs/02-design/design-tokens.json), not from a page.
 * Changing the tokens is the team's decision (CLAUDE.md §9): a proposal is in docs/05-roadmap/backlog-epics.md (QA-02).
 * Until then these exact pairs are tolerated; any other pair, or any other kind of problem, fails the audit.
 */
const KNOWN_TOKEN_PAIRS = [
  ['#1b9c5a', '#e3f5ea'], // success on success-soft
  ['#2a6bcb', '#e6eef9'], // primary on primary-soft
  ['#2a6bcb', '#e8eef7'], // primary on background
  ['#5d7186', '#e8eef7'], // text-muted on background
  ['#5d7186', '#e6eef9'], // text-muted on primary-soft
  ['#ffffff', '#0e8a6d'], // white on pharmacy
  ['#0e8a6d', '#e0f3ee'], // pharmacy on pharmacy-soft
  ['#d97706', '#fef3e2'], // warning on warning-soft
  ['#d23b3b', '#fbe9e9'], // danger on danger-soft
];
const knownTokenGap = (message: string) =>
  KNOWN_TOKEN_PAIRS.some(([fg, bg]) => message.includes(`foreground color: ${fg}, background color: ${bg}`));

/** Every problem of a page, with what axe measured (e.g. the contrast ratio and both colours). */
async function audit(page: Page, name: string): Promise<string[]> {
  // Third-party map tiles are images without text by design; the map region itself is labelled.
  const results = await new AxeBuilder({ page }).withTags(WCAG).exclude('.leaflet-tile-pane').analyze();
  // Not a WCAG failure as such, but a screen-reader user jumps to the first-level title to know where they are.
  const noTitle = (await page.getByRole('heading', { level: 1 }).count()) === 0 ? [`${name} — no h1`] : [];
  return noTitle.concat(
    results.violations.flatMap((v) =>
      v.nodes
        .filter((n) => !(v.id === 'color-contrast' && knownTokenGap(n.any[0]?.message ?? '')))
        .map(
          (n) =>
            `${name} — ${v.id} (${v.impact}) ${n.target.join(' ')} :: ${(n.any[0]?.message ?? n.failureSummary ?? '').slice(0, 160)}`,
        ),
    ),
  );
}

test('pages publiques @mobile', async ({ page }) => {
  const problems: string[] = [];
  for (const [path, name] of [
    ['/', 'accueil'],
    ['/recherche?q=medecin-generaliste&ou=moroni', 'recherche'],
    ['/medecin-generaliste/moroni/amina-said', 'profil'],
    ['/medecin-generaliste/moroni', 'page spécialité × ville'],
    ['/pharmacies-de-garde', 'pharmacies de garde'],
    ['/pharmacies', 'pharmacies'],
    ['/aide', 'aide'],
    ['/contact', 'contact'],
    ['/connexion', 'connexion'],
    ['/pro', 'page soignants'],
    ['/pro/inscription', 'inscription soignant'],
  ] as const) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    problems.push(...(await audit(page, name)));
  }
  expect(problems, problems.join('\n')).toEqual([]);
});

test('Twabibu Pro', async ({ page }) => {
  const problems: string[] = [];
  await signInPro(page, DEMO.doctor);
  for (const [path, name, ready] of [
    ['/pro/app', 'accueil Pro', /Bonjour|Bonsoir/],
    ['/pro/app/agenda', 'agenda', 'Aujourd’hui'],
    ['/pro/app/patients', 'patients', /Patients/],
    ['/pro/app/reglages', 'réglages', /Réglages/],
    ['/pro/app/reglages/profil', 'profil public', /Profil public/],
    ['/pro/app/reglages/cabinet', 'cabinet', /Cabinet et horaires/],
  ] as const) {
    await page.goto(path);
    await expect(page.getByText(ready).first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    problems.push(...(await audit(page, name)));
  }
  expect(problems, problems.join('\n')).toEqual([]);
});
