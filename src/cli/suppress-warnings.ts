// Suppress SQLite experimental warnings early in the module resolution phase. Node prints warnings
// through its own 'warning' listener, so it is replaced; every other warning is still printed.
process.removeAllListeners('warning');
process.on('warning', (warning) => {
    if (warning.name === 'ExperimentalWarning' && warning.message.includes('SQLite')) {
        return;
    }
    console.warn(warning.stack || warning.message);
});
