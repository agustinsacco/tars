#!/usr/bin/env node
import './suppress-warnings.js';
import { program } from './program.js';

program.parseAsync().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Tars command failed: ${message}`);
    process.exitCode = 1;
});
