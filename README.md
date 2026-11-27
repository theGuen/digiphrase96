# DigiPhrase '96

A digital 16-pad phrase sampler for the browser, inspired by the workflow of the Akai S20: record or drop in audio,
trim and loop it, match tempos with the beat-loop function, and play it with pads or keyboard.
Everything runs locally; no audio leaves your machine.

## Run

```
npm install
npm run dev -- --host 127.0.0.1 --port 5173   # note the extra "--"
npm run build                                 # static site in dist/
```

Press `?` in the app for the help page.

## Features
- 16 banks, 8 voices (stereo = 2), per-bank priority and mono-trigger
- Sampling with input select, rec level, trigger level (with pre-roll), mono/stereo, 32/22.05/16/11.025/8 kHz, monitor
- Trim / loop handles on a zoomable waveform; one-shot, off, on, hold modes; discard, reverse, copy, resample
- Resample character (clean / gritty / raw aliasing) and optional stair-step playback for lo-fi sample rates
- Transpose / tune, level, release
- Beat loop: beats, sample tempo, new tempo, master tempo
- Selectable memory size (1 / 4 / 16 MB) like the original; autosave in the browser; `.dpp` project files (old `.ppd` files still load); WAV import/export; undo

- 4-track sequencer: records pad operations with free timing (no grid), overdub, loop, per-track mute/erase, adjustable sequence end (type it, drag it, or "End here" while playing), saved in the project; Render bounces the unmuted tracks to a stereo WAV
- MIDI in (Web MIDI, Chrome/Edge): pad mode with the original's note layout, or chromatic keys mode for the selected bank; device/channel select, velocity, Learn
- FX tab: offline effects written in Faust (reverb, delay, phaser, vinyl, multicomp; up to 4 values each; vinyl is a port of the nbtbl VinylSim plugin, multicomp a four-band "sub control" compressor), plus a Spline EQ: four draggable points on a smooth monotone-spline curve (frequency x gain), applied as a linear-phase FIR like ReaFIR's drawn curve. Preview plays the selected bank through the effect; Commit replaces the wave (undoable). Effects live in `fx/*.dsp`; `scripts/build-fx.sh` compiles them to `src/fx/*.wasm` with the faust CLI (`brew install faust`); the compiled files are committed, so the app needs no compiler.

Not included (yet): MIDI out, program change, pitch bend.

## License

[MIT](LICENSE)
