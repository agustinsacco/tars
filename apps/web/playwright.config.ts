import { defineConfig } from '@playwright/test';
const port = Number(process.env.TARS_WEB_TEST_PORT ?? 43819);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid test port');
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
    testDir: 'tests',
    testMatch: '**/*.spec.ts',
    workers: 1,
    use: {
        launchOptions: { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH },
        baseURL,
        viewport: { width: 380, height: 800 }
    },
    webServer: {
        command: `npm exec -- vite preview --host 127.0.0.1 --port ${port} --strictPort`,
        url: baseURL
    }
});
