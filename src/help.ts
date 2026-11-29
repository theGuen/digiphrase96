export function helpHtml(): string {
  return `
<h3>DigiPhrase '96</h3>
<p>A 16-pad phrase sampler for the browser: record or drop in audio, trim and loop it, match tempos, and play it with the pads or keyboard. Everything stays on your machine.</p>
<h4>Playing</h4>
<p>Click a pad, or use the keys <kbd>1 2 3 4</kbd> / <kbd>Q W E R</kbd> / <kbd>A S D F</kbd> / <kbd>Z X C V</kbd>. Up to 8 voices play at once (a stereo sample takes two); <b>Priority</b> decides what gets cut first.</p>
<ul>
<li><b>HOLD / LOOP</b> (<kbd>Shift</kbd>) + pad: a looping sample keeps playing after you let go.</li>
<li><b>STOP</b> (<kbd>Ctrl</kbd>) + pad: stop that bank. <b>ALL STOP</b> (<kbd>Space</kbd>): stop everything.</li>
<li><b>REVERSE</b> (<kbd>Alt</kbd>) + pad: play it backwards. Click the REVERSE button <i>while sounds are playing</i> and they turn around from where they are (click it again to turn back). With nothing playing, it arms the next pad.</li>
<li><b>ERASE</b> (<kbd>Backspace</kbd>) + pad: empty that bank (undo brings it back).</li>
</ul>
<p>The on-screen modifier buttons stay armed until you click them again (STOP and ERASE disarm after one use).</p>
<h4>Sampling</h4>
<p>Open the <b>Record</b> tab, enable the input and pick a source (a phone works as a sound card too). Set <b>Rec level</b> so the meter stays out of the red. <b>Trigger</b> 0 starts at once, 1–99 starts when the input passes that level (a short pre-roll keeps the attack), 100 waits for you to press REC again. Mono saves half the memory. Lower rates save memory and sound darker.</p>
<h4>Editing</h4>
<p>Drag the green <b>start</b>, red <b>end</b> and blue <b>loop</b> handles in the waveform; wheel to zoom. On a touch screen, drag a handle with one finger; two fingers scroll the waveform and pinch zooms it. <b>Discard</b> frees the memory outside the trim. Loop modes: <i>one shot</i> plays out, <i>off</i> stops on release, <i>on</i> loops while held, <i>hold</i> loops and latches.</p>
<h4>Beat loop</h4>
<p>Set how many <b>beats</b> the loop contains and the <b>sample tempo</b> follows from the loop length (changing the tempo changes the loop length). Set a <b>new tempo</b> (stepping it below 20 goes back to the original) and the sample is played faster or slower to match; like on the original, pitch follows speed. <b>Master tempo</b> shifts every looped bank by the same percentage.</p>
<h4>Sequencer</h4>
<p>The <b>Seq</b> tab has 4 tracks that record what you do on the pads – bank keys, HOLD/LOOP, REVERSE, STOP and ALL STOP – with free timing (no grid, no quantise). Select a track and press <b>REC</b>; recording starts with your first pad press, or with <b>PLAY</b>. The other tracks play along, so you can overdub. Press <b>STOP</b> to end the take; the moment you stop sets the length, so loops come out the right size. <b>Erase</b> clears a track, <b>Clear bank</b> removes one bank's events from a track, and each track can be muted. Sequences are part of the project file. Capacity is about 30,000 events.</p>
<h4>Memory and files</h4>
<p>The memory size mimics the original (1 MB ≈ 14 s, 4 MB ≈ 80 s, 16 MB ≈ 262 s at 32 kHz mono). Your work is autosaved in this browser; <b>Save</b> writes a <code>.dpp</code> (DigiPhrase project) file you can <b>Load</b> later. <b>Export WAV</b> saves the trimmed sample of the selected bank.</p>
<p style="text-align:right"><button id="helpclose">Close</button></p>`;
}
