/**
 * Memory ledger — public integration surface (spec section 07).
 *
 * One canonical writer per home: obtain it with `openMemoryLedger(home)` from the runtime, MCP
 * compatibility tools and CLI alike; never construct a second `MemoryLedger` on the same file.
 *
 * - Gateway: `handleMemory(home, method, path, body)` serves `/v2/memory` for the authenticated
 *   owner; `memoryErrorStatus(error)` maps thrown errors to HTTP statuses.
 * - Runtime context: `ledger.projection(reader)` for the stable pinned/preference block (cache by
 *   `key`), `ledger.recall(reader, query, { budget })` for the bounded evidence packet. Build the
 *   reader from the verified principal and the explicitly selected project; set `private` for
 *   private sessions. Non-owner principals get nothing unless given `grantedScopes`.
 * - Owner tools: `remember`, `correct`, `forget`, `undo`, `explain` ("why do you remember this?").
 * - Learning (speech, workers, relay, the model's own guesses): `propose` only; owners review with `listCandidates`,
 *   `acceptCandidate`, `declineCandidate` (for example from the inbox).
 * - Invalidation: `ledger.onChange(listener)` fires after every commit with the affected scopes
 *   and new generation; rebuild projections and notify devices from it.
 * - Migration: `previewLegacyImport(home)` for a dry-run report, `importLegacyMemory(ledger,
 *   home, { dryRun: false })` to apply. Both are idempotent and leave legacy files untouched.
 * - Shutdown: `closeMemoryLedgers()`.
 */
export {
    LEDGER_SCHEMA_VERSION,
    LedgerError,
    MEMORY_KINDS,
    MemoryKind,
    MemoryScope,
    PERSONAL_SCOPE,
    type LedgerErrorCode,
    type MemoryCertainty,
    type MemoryPrincipal
} from './ledger-schema.js';
export {
    MemoryLedger,
    buildRecallQuery,
    closeMemoryLedgers,
    memoryLedgerPath,
    openMemoryLedger,
    type CandidateStatus,
    type CorrectInput,
    type EvidenceInput,
    type EvidenceView,
    type ForgetResult,
    type MemoryActor,
    type MemoryCandidateView,
    type MemoryChange,
    type MemoryExplanation,
    type MemoryProjection,
    type MemoryReader,
    type MemorySummary,
    type MemoryVersion,
    type ProposeInput,
    type ProposeResult,
    type RecallBudget,
    type RecallItem,
    type RecallOptions,
    type RecallPacket,
    type RememberInput,
    type RememberResult,
    type SavedNote
} from './ledger-service.js';
export { handleMemory, memoryErrorStatus } from './ledger-http.js';
export {
    LEGACY_IMPORTER_VERSION,
    hasLegacyMemory,
    importLegacyMemory,
    previewLegacyImport,
    type LegacyDeferredSource,
    type LegacyDispositionCounts,
    type LegacyImportReport,
    type LegacySource,
    type LegacySourceReport
} from './ledger-migration.js';
