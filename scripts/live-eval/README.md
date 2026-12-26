# Synthetic Live evaluation

See [Live turn-taking experiments](turn-taking.md) for reset, bilingual recognition, interruption, playback and answer-format trials.

Start with the [1.61.0 benchmark plan, recipe and comparison](1.61.0.md) and [machine-readable results](1.61.0.json). See the [1.62.0 Stark acceleration comparison](1.62.0-acceleration.md) for matched Vulkan and ROCm trials, recognition, and speech timing. Save later runs as new snapshots. All three original splits are now regression data.

Use a disposable, owner-only test directory. Never point these scripts at a production socket, account, home or recording. The cases are synthetic, not transcripts. The evaluation is not part of the npm installation.

1. Run `python3 -B -m unittest discover -s scripts/live-eval`. `corpus.py` prints 372 development and 200 harder cases. `blind.py` prints 120 independent cases. After inspecting failures, label later results as regression results, not blind estimates.
2. For planner-only comparisons, mount this directory read-only as `/suite` inside an isolated Vulkan Live sandbox with the verified model root at `/models` and libraries in `/models/bin/vulkan`. Keep the private loopback namespace. Run `python3 -IB /suite/bench.py --split dev --configs '[{}, {"format":"json"}]'`. Omit `--split` for the 20-case pilot. Set `--limit`, `--context`, or `--model` for matched subsets. Check local RAM, swap and the service memory ceiling before each run. Do not expose llama-server on the host network.
3. For a host replay, build TARS and start a separate test engine with no live clients or real account configuration. Pipe `python3 -B scripts/live-eval/corpus.py | node scripts/live-eval/replay.mjs "$PWD/dist" "$LAB_SOCKET" all --answers`. Replace `corpus.py` with `blind.py` for the independent suite. To compare an earlier host, set `LIVE_BASELINE_DIST` to its installed `dist` directory. Use the same engine for both. Test homes contain no account grants. Worker responses are empty and Core is a stub. Calendar follow-up fixtures explicitly mark verified prior calendar results. The original host lacks decision stages, so the baseline recognizes its fixed replies and treats other non-tool replies as chat.
4. Count exact ordered route matches. An unexpected read means a requested tool name was absent from the expected list. This does not check arguments, duplicates, returned data or every possible privacy failure. The planner-only script checks date and sender arguments separately and checks for a nonempty memory topic, not semantic equivalence. Review argument validation and grounded replies in the host tests as well. `--answers` checks 20 short responses per sampling preset with literal or pattern checks. This is not a human quality score.

Host times include inference and local fixtures but exclude microphones, endpointing, external providers, real Core work and playback. Never combine them with acoustic latency measurements. Keep only synthetic identifiers, bounded categories, pass counts and numeric timings. Never capture model reasoning or private prompts.

## Synthetic dialogue

Since 1.68 the main model answers voice. The replay and dialogue scripts save `core: off` in the test home, so they test the small model on its own. Compare them with older results as regression data, not as what the owner hears.

Run `node scripts/live-eval/replay.mjs dist /path/to/isolated/agent.sock dev --dialogue </dev/null` after building. The 24 turns exercise bilingual continuations, interruption, corrections and unsupported scopes. The fixture simulates settled receipts after attempted reads, not real account access. The output measures routing, not semantic quality or audible playback.

## Every surface on one harness

`surfaces.mjs` runs the packaged harness with a real local model. One conversation moves between Discord (a stand-in for the channel), app Chat over HTTP, voice and a scheduled task. A fixture extension, skill and task are installed in the test home. It checks shared context, tool cards, an approval that runs once, shell denied by voice, a live voice turn that says what it is doing before the answer, a typed memory, and that the owner goes before a running task. It also reports how long each change took to reach the app.

1. Create an empty home with only `config.json` and `models.json` for a local model. Copy no key, account or extension from a real home.
2. Run it in a sandbox that can't see your real home. The model gets a shell.
3. `TARS_HOME=/path/to/empty/home node scripts/live-eval/surfaces.mjs /path/to/package/dist`

A check can use up to three tries, because a small model doesn't follow every instruction. `tries` and `errors` show what happened. A pass shows that the harness works. It doesn't measure the model.

`memory.mjs` takes the same home and measures the model. It types made-up facts and small talk in English and Spanish, and counts the facts that TARS saved, what it saved by mistake and the replies that claim a save that did not happen.
