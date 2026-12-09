const { defineConfig } = require('@playwright/test');

// Runs only the native-shell UI test against the Vite dev server (no production build needed):
//   npm run test:native-ui
module.exports = defineConfig({
  testDir: './tests/e2e',
  testMatch: /native-ui\.spec\.cjs/,
  fullyParallel: false,
  workers: 1,
  timeout: 60000,
  reporter: [['list']],
  use: { baseURL: 'http://127.0.0.1:5173', headless: true },
  webServer: {
    command: 'npx vite --host 127.0.0.1 --port 5173 --strictPort',
    port: 5173,
    reuseExistingServer: true,
    timeout: 120000,
  },
});
