import { defineConfig } from '@playwright/test';
import base from './playwright.config';

export default defineConfig({
  ...base,
  testMatch: ['**/performance.spec.ts'],
  timeout: 120_000,
  workers: 1,
});
