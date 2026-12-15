import { defineConfig, devices } from '@playwright/test'

const live = process.env.E2E_LIVE === '1'
const port = live ? 5175 : 5173
const baseURL = `http://127.0.0.1:${port}`

export default defineConfig({
  testDir: './e2e',
  testMatch: live ? 'live-offline.spec.ts' : 'till.spec.ts',
  timeout: 60_000,
  fullyParallel: false,
  retries: 0,
  use: {
    baseURL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: `npm run dev -- --host 127.0.0.1 --port ${port}${live ? ' --mode live' : ''}`,
    url: baseURL,
    env: live ? { VITE_API_BASE_URL: 'https://storefront.test' } : { VITE_API_MODE: 'mock' },
    reuseExistingServer: !live,
    timeout: 120_000,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
