/** Text of the error `Supervisor.run()` throws while another turn is active. The relay matches it. */
export const SUPERVISOR_BUSY_MESSAGE =
    "I'm currently working on a task. Please retry in a moment — I should be free within 30-60 seconds.";

/** Distinguishes a deferred turn (no inference started) from a failed inference. */
export class ExecutionBusyError extends Error {
    constructor() {
        super('Supervisor is busy');
        this.name = 'ExecutionBusyError';
    }
}
