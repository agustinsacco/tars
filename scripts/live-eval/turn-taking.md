# Live turn-taking experiments against 1.63.0

Keep Nemotron 3.5 streaming 160 ms INT8 (three CPU threads), Gemma 4 E4B Q4_0 on llama.cpp Vulkan, and Qwen3-TTS Relay. See [matched runtime tests](1.62.0-acceleration.md). The trials below ran in isolated homes on the same Ryzen AI Max+ 395. No owner audio, prompts or provider data. The clips and one-off hardware driver are not distributed. These are small development comparisons, not independent holdouts.

## Settings to try first

- Automatic language, fixed 590 ms pause for quick conversation. Try 820 ms if you pause within a request. Neither guarantees that a later correction will arrive in time. Do not shorten the endpoint to improve interruption detection.
- Balanced interruption (100 ms above threshold). Try Quick (60 ms) with a headset, Gentle (160 ms) if speaker leakage causes false stops. These are onset targets, not measured speaker-stop latencies. Device echo cancellation remains necessary.
- Balanced inference, thinking off, Short replies. Retain custom permissions. Give an answer-format cue only on the final tool-free call for common requests for help. Never edit the transcript used for planning.

## What changed the result

1. Reset a fresh recognizer before each of ten synthetic 24 kHz mono PCM16 clips, trimmed at amplitude 655. Feed 3,200 samples per frame, then three seconds of zeros. At 590 ms fixed, automatic language returned a final for 8/10 with no lead, 9/10 with one frame of zeros and 10/10 with two. With two frames and individually pinned English or Spanish, only 7/10 returned a final. Padding consumes compute: the largest observed frame processing time rose from 97 to 157 ms in auto. Fill only missing left context after reset, without waiting for live silence. This did not fix every Spanish word or phonetic substitution.
2. Before padding, replay four individual clips and three pairs (correction, Spanish phrase, English phrase), each pair separated by 500, 700 or 900 ms. Median simulated clip-end to final for the 12 single-final cases was 750 ms at 590 fixed, 974.5 ms at 590 adaptive, 881 ms at 720 fixed and 994 ms at 820 fixed. All four missed the same Spanish pair at 500 ms. One final is not proof of a correct correction. These are audio-clock intervals, not wall-clock latency.
3. With padding, feed those ten individual clips after reset, during simulated playback and during its tail. For the latter two, prime the gate with 500 ms quiet input, use 20 ms chunks, output level 0.12, Balanced onset and a 20 ms output latency for the tail. Run the client gate and resampler into the real engine. All 30 produced a final. All 20 overlap trials were flagged. Nine per group triggered at 100 ms and one at 120 ms. Median audio-clock delays from clip end to final were 810.5/794.5/794.5 ms. Five of ten overlap transcripts differed from reset. No actual speaker echo, Bluetooth or physical microphone was present.
4. Compare eight prompts twice per variant, reversing order on the second pass. Topics: milk caramel, a phonetic Spanish dessert name, potato omelette, salsa in Spanish, excess salt, guitar, an informal invitation in Spanish and stretching. No history, 4K, 120 tokens, temperature 0.4, top-p 0.9, top-k 40. Count replies ending in `?`. Released instructions: 10/16. Revised general instructions alone: **14/16**, worse. Adding a concrete first-step cue in the system message: 3/16. Putting it after the question for answer generation only: 0/16. Integrated routing with the narrower cue: 1/8 ordinary, 0/8 overlap. An invitation itself can end in a question. This metric does not score correctness, helpfulness or language quality.

## Sounds and pace, 1.68

Measured on Stark on 24 December 2026 with the production recognizer and saved voice. All clips are synthetic, one of each, so read them as examples and not as rates.

- Dog barks, claps, a door slam, typing, dishes, a cough, a vacuum and music without singing were all loud enough to stop a reply by level. Recognition returned no words for any of them.
- “Stop”, “No, the other one”, “What about tomorrow?”, “Hold on, check my calendar”, “Espera un momento”, “Okay, thanks” and “Tars, stop” gave a first word 0.5–1.5 s into the clip. “Wait”, “Para” and “Yeah” alone, all shorter than 0.6 s, gave nothing. That is why a sound lowers the volume at once and only words stop the reply.
- The saved voice reads 157–173 words a minute. Playback at 1.0× is now 1.2 times that, 188–208.
- With a stub that writes its first sentence after 0.3 s and its second 2.5 s later, nine spoken questions got their first sound 1.07–1.62 s after the end of speech, 1.3 s median. About 0.9 s of that is waiting for the end of speech. Earlier versions waited for the whole answer.

## Regression and device checks

Run `npm run test:web` for the virtual-hour test: 27,000 ordered frames, 360 simulated stalls, nine peak pending (six on the wire), no retransmission. Run `npm run test:browser --prefix apps/web` for real browser capture with simulated host delays, interruption and Android bridge coverage. Run `npm run test:voice` for recognizer reset and endpoint checks.

On a device, compare headset, speaker and Bluetooth. Alternate immediate replies, mid-sentence corrections, short answers, repeated prompts and silence during playback. Count missed turns and false interruptions separately. Check that stopping, revoking or backgrounding never reopens the mic. Use numeric diagnostics only:

- `capture_gap` (>120 ms) and `ack_gap` (>400 ms) separate late capture callbacks from late frame replies. Neither identifies the cause alone. `audio_backlog` marks wire saturation; `audio_recovered` counts peak queued frames when the queue drains.
- `playback_end` measures the playback lifecycle including interruptions. `mic_ready` measures time from that callback to the next passed capture chunk; count is withheld chunks. `overlap` records the above-threshold run and retained chunk count. `echo_skipped` is a transcript match, not an acoustic measurement.
- `speech_to_ready` starts at the last detected local voice level and ends at playback startup. It can include endpointing, queueing, generation and synthesis. It does not measure sound at the ear or first meaningful words. Verify those separately before tuning further.

## Public comparisons

[MaAI-SDS](https://github.com/MaAI-Kyoto/MaAI-SDS#supported-engines) lists the same model families but different serving engines. [AgenSense](https://github.com/agendash/AgenSense) uses a different platform and TTS size. [Hugging Face speech-to-speech](https://github.com/huggingface/speech-to-speech#combining-with-llamacpp) documents local llama.cpp use. [LiveKit](https://docs.livekit.io/agents/logic/turns/tuning/) distinguishes interruption from turn completion. None verifies our exact runtime combination. The [sherpa example](https://github.com/k2-fsa/sherpa-onnx/blob/master/nodejs-addon-examples/test_asr_streaming_nemotron.js) uses finalization padding; that is different from adding left context or waiting for real silence.
