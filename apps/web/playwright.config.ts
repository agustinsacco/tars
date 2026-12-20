import { defineConfig } from '@playwright/test';
export default defineConfig({
    testDir: 'tests',
    testMatch: '**/*.spec.ts',
    workers: 1,
    use: {
        launchOptions: { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH },
        baseURL: 'http://127.0.0.1:43819',
        viewport: { width: 380, height: 800 }
    },
    webServer: {
        command: 'npm exec -- vite preview --host 127.0.0.1 --port 43819 --strictPort',
        url: 'http://127.0.0.1:43819'
    }
});
