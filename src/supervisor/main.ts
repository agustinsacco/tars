import { bootstrap, wireMessageRouting } from './bootstrap.js';
import logger from '../utils/logger.js';
import { startCompanion } from '../companion/host.js';

/**
 * Tars Main Entry Point (PM2 Background Mode)
 */
async function main(): Promise<void> {
    try {
        const {
            config,
            tarsEngine,
            sessionManager,
            harness,
            mirror,
            channelManager,
            heartbeat,
            pulse,
            cron,
            dashboard,
            workers
        } = await bootstrap({ laneRelay: true });

        // Wire message routing (shared slash commands + event handling)
        wireMessageRouting(channelManager, harness, sessionManager, tarsEngine, config);

        // Start everything
        const companion = await startCompanion({
            home: config.homeDir,
            model: config.piModel,
            listWorkers: () => workers.client.request({ op: 'list' }),
            harness
        });
        try {
            await channelManager.start();
        } catch (error) {
            if (!companion) throw error;
            logger.warn(
                'Optional channels failed to start. The paired companion remains available.'
            );
        }
        await workers
            .start()
            .catch(() =>
                logger.warn('Worker manager unavailable; other Tars services remain active.')
            );
        await heartbeat.start();
        await pulse.start();
        await cron.start();
        await dashboard.start();

        logger.info('✨ Tars successfully initialized and running.');

        // Graceful shutdown
        let stopping = false;
        const shutdown = async () => {
            if (stopping) return;
            stopping = true;
            mirror?.stop();
            harness.stop();
            await companion?.stop();
            logger.info('🛑 Shutting down...');
            await workers.stop();
            await channelManager.stop();
            heartbeat.stop();
            pulse.stop();
            cron.stop();
            await dashboard.stop();
            await tarsEngine.shutdown();
            process.exit(0);
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
    } catch (error: unknown) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        logger.error(`💥 Fatal error during startup: ${errorMsg}`);
        process.exit(1);
    }
}

if (process.env.TARS_SUPERVISOR_MODE !== 'true') {
    logger.error('❌ TARS_SUPERVISOR_MODE=true is required to start the supervisor.');
    process.exit(1);
}

main();
