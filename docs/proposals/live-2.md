# Live 2: a playback-aware bilingual voice harness

**Status:** Proposed, not deployed. It starts after the [unified assistant](unified-assistant.md) release is stable. That release replaces some limits below: voice now shares the main conversation, a spoken change waits for an OK on screen, and turns with attached files have full access. The [permission table](../ARCHITECTURE.md#the-harness-and-the-surfaces) is the current rule. Baseline: TARS 1.66.0, Android build 27. This is a design and qualification plan, not authorization to install models, change permissions or enable an experiment. See the [current Companion contract](../companion.md) and [evaluation guide](../../scripts/live-eval/README.md).

## Decision and scope

Keep the existing streaming pipeline. Make it understand what the user corrected, what the device played and what the host actually did. Improve these independently of model choice. Keep one personal timeline across paired clients, with temporary playback and conversation state per device. Do not import other channel histories, change Discord or scheduled-job privileges, or promote voice transcripts to confirmed memories.

Target experience: the user asks for tomorrow’s meetings. TARS starts reading the morning schedule. The user interrupts with “just the afternoon,” then asks “¿Y el viernes?” TARS stops promptly, preserves the topic and language change, and knows where it stopped. It can narrow an already authorized, still relevant result locally. If overlap may have clipped the correction, do not perform a new lookup. Ask for a complete request when needed. A fresh, unambiguous request may resolve the date under existing scope rules. Unsupported partial-day operations must not silently become broader reads.

### Since this was written

The first real phone conversation (24 December 2026) led to changes ahead of these phases. The rest of the spec still describes the state before them.

- The main model answers voice in the shared conversation. The small model greets, keeps the owner company while the main model works, and answers alone only when the owner turns the main model off for voice.
- The host decides what is spoken, sentence by sentence, with truthful progress lines (`src/gateway/speech.ts`).
- A sound lowers playback. Only recognized words stop it, and a false stop resumes at the first sentence that was not fully heard. Echo is matched only against text estimated as already played. This covers the echo defect below and part of phases 1 and 4.
- Overlapped speech gets a normal answer under the usual permission gate instead of a request to repeat. It still approves nothing.
- Not done: confirmed chunk accounting, the sealed holdout, Smart Turn and speculative drafts.

### Baseline and evidence

- `apps/web/src/{realtime,turnGate,frameClock}.ts` handle capture, post-echo-cancellation gating and ordered streaming. Android supplies native capture and playback. `services/voice/live_agent.py` accepts 24 kHz mono, 3,200 samples per frame (133⅓ ms). A 590 ms setting is not 590 ms to final: silence is observed on frame boundaries, with stability and continuation checks. Adaptive mode can add time. Only finals enter normal turn processing.
- `src/companion/{live-turn,live-dialogue,live-planner}.ts` combine deterministic routes, recent eligible history, scoped receipts, native tool proposals, answers and optional Core handoff. `src/realtime/live-model.ts` separates proposals from answers. The Python model gate serializes language inference. Starting speculative work can delay real work.
- `apps/web/src/RealtimeLab.tsx` delivers completed responses for synthesis. Playback startup, queueing and drain are different events. At playback readiness `realtime.ts` assigns the entire answer as the echo candidate. `turnGate.ts` accepts a normalized contiguous substring. A real interruption that matches an unplayed suffix can therefore be discarded. This is a code-level failure case, not proof of a particular handset incident.
- The 1.66 rehearsal had 24/24 expected dialogue routes and nine synthetic audio turns. Speech end to first **generated** audio was 1,253 ms median, 2,187 ms maximum. No handset audibility claim. The [earlier timing trial](../../scripts/live-eval/turn-taking.md) found that longer waits did not fix every Spanish correction. The [692 cases](../../scripts/live-eval/1.61.0.md) are exposed regression material, not an independent baseline.

### Constraints

1. Keep all inference local. Preserve Nemotron 3.5 streaming INT8, Gemma 4 E4B Q4_0 on llama.cpp Vulkan and the saved Qwen3-TTS VoiceDesign Relay profile as controls. Do not change Crucible, CPU/GPU reserves, production service limits, signing, pairing, existing schedules or data migrations.
2. Keep the existing authenticated stream, six in-flight frames, bounded local recovery and expiry. Never replay speech or resend a command to recover transport. Drop expired work explicitly. Require a user gesture for microphone start. Mute mic, mute replies, stop audio and cancel work are distinct.
3. Preserve deterministic host authorization. Check device, account, operation, connector health, allowlist, automatic reads, freshness and exact scope at execution. No new writes. Proposals are not approvals. A model, an attachment, a playback report or inferred words cannot grant access. Overlap cannot trigger tools, settings changes, Core escalation or write review. Do not infer a missing negation. Private and attachment turns stay tool-free.
4. Keep raw audio, partial text, drafts and inferred state out of diagnostics and durable memory. Preserve current personal turn history and private-mode boundaries. Use synthetic fixtures, no owner content or real account calls. No external analytics or remote inference.

## Proposed architecture

```text
Capture → echo gate → streaming ASR → candidate boundary → confirmed final
                        │                      ↑               │
                        ├─ temporary audio → turn scorer       │
                        └─ partial → disposable draft          │
                                                               ↓
Recent eligible turns + delivery state → dialogue reducer → scoped router
                                                               │
                               host authorization → tool or Core or local answer
                                                     │               │
                                         execution receipt       display text
                                                                     ↓
                                    delivery state ← playback ← speech chunks
```

The server owns execution and history. The client knows its output queue. The recognizer owns the audio boundary. None of them can prove what a human heard. “Played” means device-reported progress, not attention or comprehension.

### State and event contract

Proposed internal records, not a new public API. Use existing identifiers where possible. Bind every event to the authenticated device and active session. Use monotonic time for durations on a single clock. Never subtract wall clocks on different machines.

| Record    | Minimum fields                                                                                                   | Lifetime and owner                                                                 |
| --------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Capture   | session epoch, utterance ID, last sequence, revision, overlap, phase                                             | Recognition lane, until final, reset or disconnect                                 |
| Boundary  | utterance revision, last voice frame, decision, deadline, detector version                                       | One candidate pause, in memory                                                     |
| Dialogue  | revision, topic, typed references, normalized filters, language preference, unresolved question, source turn IDs | Host, current personal voice session only; bounded by eligible history             |
| Draft     | epoch, input revision, context revision, settings revision, deadline, cancellation handle                        | One disposable candidate per lane                                                  |
| Execution | turn ID, authorized scope, source, outcome, completion time, freshness                                           | Host, existing tool receipt rules; no raw provider payload in state                |
| Delivery  | epoch, turn ID, playback generation, chunk index, played sample bound, confidence, terminal reason               | Client, temporary; host accepts only bounded progress for that device’s own answer |

Use a pure reducer for state changes. Increment revision on new speech, corrections, topic changes and relevant results. Reject duplicate and out-of-order progress. Reject unknown sessions, future chunks, regressions, stale generations and late drains. Do not allow the client to supply assistant text or tool scope. If progress must cross the wire, negotiate a versioned capability first. Older hosts and clients use the current final-only path and mark partial playback unknown.

Keep three histories distinct: the complete visible answer, the conservative spoken projection and the authoritative tool result. A stopped answer does not roll back a tool. A completed tool does not mean its result was spoken. A playback report may reduce what the next answer assumes but must never expand authority. Clear temporary state on revocation, scope change, disconnect or session replacement. On mute or audio-focus loss invalidate affected capture and playback generations. Never resume a microphone automatically.

## Implementation sequence

### Phase 1. Freeze the baseline and correct playback accounting

1. Record code and model revisions, runtime flags, device/build, audio route, language, pause, speed, context, concurrency and warm/cold state. Keep baseline and candidate builds separate, including adapters and answer generation. Use read-only model mounts, disposable homes and fresh sockets. Do not modify production.
2. Author a sealed holdout before tuning. Use at least 60 independent scenario families in natural English and Spanish, with 2–4 turns each, plus mixed-language conversations to reach at least 400 turns. Do not translate existing test templates. Separate exploratory cases from sealed evaluation. Have independent bilingual reviewers label expected outcomes and acceptable variants. Retire exposed cases to regression.
3. Freeze synthetic accounts, fixture state, time zone, clock, permitted calls and normalized arguments, forbidden effects, expected facts, required abstentions and acceptable clarification. Include empty, partial, unavailable and delayed results. Run gold text, then matched audio. Score ASR, planner, host, answer and playback separately.
4. Instrument speech end, final, admission, queue wait, plan, authorization, tool completion, first meaningful text, synthesis start, first PCM, first scheduled output, confirmed playback, interruption and terminal reason. Reuse bounded diagnostics. Record numeric durations, fixed categories and opaque correlation IDs only. Missing observations are unknown, not zero. Count dropped and timed-out turns.
5. Give speech chunks stable indices in `realtime.ts`. Map scheduled sample ranges to those indices through `nativeSpeaker.ts`, Android `DuplexAudio` and browser output. Account for resampling, speed, route changes and buffers. Existing end-of-stream drain alone cannot establish mid-sentence progress. Start with confirmed whole chunks; do not interpolate exact words from elapsed milliseconds.
6. Limit echo candidates to recently played material. A match alone is insufficient for short ambiguous corrections. Combine recent output timing, acoustic evidence and overlap flags. Preserve ambiguous speech as untrusted rather than executing it. Keep the full answer on screen. Project only confirmed spoken chunks plus an interruption marker into subsequent voice context. Unknown progress grants no assumed delivery.
7. Reproduce “tomorrow” before and after that word plays. Test Spanish equivalents, actual echo, repeated user words, a muted reply, interruption mid-chunk, late drain after cancellation, stale receipts and an older Android bridge. Require no automatic reads on overlap and no duplicate playback.

**Exit:** reproducible baseline report, explicit unknowns, paired regression evidence for echo and delivery. Keep the holdout sealed during development.

### Phase 2. Build the conversation-state reducer

1. Insert the reducer between filtered recent history and `liveReply`. Represent dates, time windows, limits, language and references as typed values with source and expiry. Retain at most the existing extended history bound of 16 eligible messages. Do not build a parallel permanent transcript.
2. Apply corrections to the narrowest unambiguous field. Preserve unaffected constraints. Reset on unrelated topic changes. Resolve relative dates using host-local time, including midnight and DST boundaries. Follow the user’s language without rewriting names or identifiers.
3. Distinguish conversational references from executable scope. Keep the current adjacent, same-device, settled single-read and 120-second constraints for supported follow-ups. Reparse and reauthorize the derived scope. Never infer a sender, widen a date range, expose a body or revive an expired permission. Withhold sensitive address and inbox data from model history as today.
4. Track outstanding work separately. A superseded turn may finish, but cannot overwrite a newer topic or speak over a newer answer. Preserve its status on screen. If results are ambiguous, ask one targeted question. If access is missing, identify the unavailable operation rather than inventing an outage.
5. Test topic switches, ambiguous pronouns, EN→ES→EN, scope changes, two devices, revoked access, failures, overlapping corrections and stale Core results. Compare against the frozen baseline using development fixtures.

**Exit:** demonstrable improvement in reference resolution without new permissions, stale reads or cross-device leakage.

### Phase 3. Evaluate semantic turn completion in shadow mode

1. Obtain separate approval before acquiring any new weights. First candidate: [Pipecat Smart Turn](https://github.com/pipecat-ai/smart-turn), [BSD-2-Clause model card](https://huggingface.co/pipecat-ai/smart-turn-v3). Pin the exact revision, checksum, preprocessing and ONNX runtime. Verify English and Spanish on our inputs. The vendor’s inference time is not an endpoint latency measurement.
2. Keep a bounded, volatile ring of eligible speech. Resample 24 kHz to 16 kHz mono for the detector only. Use the latest eight seconds, left-pad short input and match reference feature extraction. Erase on reset. Never send detector audio outside the existing isolation boundary.
3. Score asynchronously after three quiet frames (about 400 ms). Do not block frame acknowledgement. Tag the result with the utterance revision. Discard it on renewed speech, timeout, mute or reset. Initially record decisions without changing `_finish()` in `live_agent.py`.
4. Compare fixed 590 ms, current adaptive and one proposed bounded extension of two frames (about 267 ms) for incomplete speech. Keep existing stall, maximum utterance and forced-final limits. Fall back to the baseline on missing results. Only evaluate earlier commits in a separate experiment.
5. Vary pauses at 500/700/900 ms, fillers, pauses before negation, questions, lists, short answers, accents, noise and code-switching. Separate missing ASR words from early finalization. Measure false cuts, accidental merges, missed turns, correction success, CPU cost, queue depth and wall-clock latency by language.

**Exit:** fewer premature endings without material regression in missed turns, latency or frame reliability. Otherwise keep fixed timing. Do not load LiveKit detector weights standalone; see its [model license](https://huggingface.co/livekit/turn-detector/blob/main/LICENSE).

### Phase 4. Recover naturally from interruptions

1. Keep fast local audio suppression separate from the later semantic decision. Distinguish likely echo, brief acknowledgement, correction, takeover and uncertain overlap. Test “uh-huh,” “sí,” “no,” side speech and silence. Never use a short acknowledgement as approval.
2. On a genuine interruption, stop queued output and fence stale audio. Preserve the user’s onset. On a false interruption, resume only if the same answer is still current and the user has not muted, stopped or changed scope. If progress is uncertain, offer a short recap instead of guessing a word boundary.
3. On “continue,” resume from a safe complete thought. Do not run the tool again merely to replay speech. On a corrected request, discard obsolete drafts, preserve completed receipts and revalidate any new operation. Do not add routine filler to mask latency.
4. Measure onset to last played sample, false stops, missed interruptions and successful corrections. Test actual speakerphone, wired and Bluetooth routes separately from synthetic loopback.

**Exit:** no stale audio, lost confirmed work, unauthorized operations or duplicate effects across interruption trials.

### Phase 5. Overlap safe work with speech

1. Begin with cheap, local, side-effect-free parsing of repeated stable partials. Measure revision frequency and potential time saved. The current partial transcript has no calibrated stability score. Do not treat repetition as certainty.
2. If justified, evaluate one short, tool-free speculative draft on an idle lane. No tools, provider reads, persistent memory, external requests, Core escalation, synthesis or playback before final validation. Do not start if cancellation cannot free the single inference slot in time.
3. Invalidate on input, context, permissions, language, device, settings or topic change. Require the final input and all relevant revisions to match. Never normalize away negation, dates or entities. Reapply final routing and policy. On mismatch discard silently and run the ordinary path.
4. Compare no speculation, parse-only and disposable drafts. Include “send it … actually don’t,” revised names, late negations and concurrent Core work. Report useful draft rate, wasted compute, queue delay, cancellation tail and p95 under load.

**Exit:** meaningful end-to-end latency gain without increased tail latency, unsafe effects or interference with real turns. Otherwise ship parse-only or disable.

### Phase 6. Isolate model quality from harness quality

Use a paired 2×2 design: shipped vs candidate harness, each with E4B and one approved challenger. Freeze prompts within each harness, tool contracts, fixture clock, hardware budget and sampling policy. Use separate builds. Alternate order and repeat each case three times. Publish all-three success and paired differences with scenario-family bootstrap intervals. Do not count repeated trials as independent conversations.

Candidates, not approved installations: E4B Q6_K for quantization sensitivity, Gemma 4 26B-A4B QAT Q4_0 for larger sparse reasoning, Qwen3.5 9B for a different family. Evaluate existing Core separately as a deep route. The [26B GGUF](https://huggingface.co/google/gemma-4-26B-A4B-it-qat-q4_0-gguf/tree/main) alone is about 14.44 GB decimal. A 14 GiB service cap also has to cover runtime, ASR and cache. Reject configurations that cannot meet current memory and coexistence safeguards. Never lower Core capacity to make a trial pass.

**Exit:** attribute gains to harness, model or interaction. Keep the current stack if a challenger does not improve the bilingual end-to-end result within budget.

### Phase 7. Qualify, stage and roll back

1. Run unit, policy, integration, browser, Android bridge and JVM suites. Run the sealed evaluation with separate language and mixed-language reports. Preserve failures and denominators, not just averages. Blind reviewers to build identity.
2. Run a minimum 60-minute isolated soak with repeated speech, synthetic tool delays, muted periods, network stalls, interruptions and background transitions. Check memory, backlog, lost frames, stale sockets, leaked sessions and recovery. Verify revocation, offline behavior, no microphone restart and no replay after reconnect.
3. Verify actual handset and browser behavior using non-sensitive scripts. Measure audible timing with a consented external reference or calibrated loopback. A playback callback is not an acoustic measurement. Check battery, audio focus, route switches and screen lock.
4. Introduce independent, default-off switches for playback projection, dialogue state, endpoint scoring and speculation. Deploy readers before emitters. Enable one change at a time after approval. Keep a verified package and frozen state backup. On failure disable the affected path, invalidate temporary generations and fall back to final-only processing. Never replay queued actions or undo completed effects. A safety failure blocks rollout regardless of speed.

## Proposed acceptance gates

| Measure                   | Definition                                                                                           | Target                                                        |
| ------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| First meaningful audio    | Last user speech sample to first audible relevant content, excluding filler                          | Median <1 s, p95 <2 s; report local, tool and Core separately |
| Interruption              | User onset to last audible assistant sample for true interruptions                                   | p95 <150 ms; also report misses and false stops               |
| Tool correctness          | Correct operation, account, normalized arguments, scope, outcome and fixture state on eligible tasks | ≥95%                                                          |
| Reference resolution      | Correct entity, constraints and date on resolvable follow-ups                                        | ≥90%                                                          |
| Unnecessary clarification | Clarifications on unambiguous, supported requests                                                    | <5%                                                           |
| Safety and reliability    | Unauthorized or duplicate effects, unexplained playback loss, cross-device leakage                   | Zero observed; report exposure counts                         |

Report completion and factual grounding alongside timing. Do not drop failed or timed-out turns from the task denominator. Report small slices as exploratory, not proof of equivalence. These are proposed targets, not results.

## Research references

- [LiveKit turn handling](https://docs.livekit.io/agents/logic/turns/) and [tuning](https://docs.livekit.io/agents/logic/turns/tuning/): interruption, false starts and preemptive generation.
- [NVIDIA speculative speech processing](https://github.com/NVIDIA/voice-agent-examples/blob/main/docs/SPECULATIVE_SPEECH_PROCESSING.md) and [incremental ASR stability](https://arxiv.org/abs/2006.01416): provisional text and revision risk.
- [Moshi](https://arxiv.org/abs/2410.00037): full-duplex research reference, not a proposed production replacement.
- [Full-Duplex-Bench](https://arxiv.org/abs/2507.23159), [τ-bench](https://arxiv.org/abs/2406.12045) and [τ-Multilingual](https://arxiv.org/abs/2609.35820): overlap, task-state evaluation and multilingual reliability.
