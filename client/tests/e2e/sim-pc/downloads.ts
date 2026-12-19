import { type Page } from '@playwright/test';
import { artifact, expect } from './observations';

export async function download(page: Page, label: string, name: string) {
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: label, exact: true }).click(),
  ]);
  expect(await file.failure()).toBeNull();
  await file.saveAs(artifact(name));
}
