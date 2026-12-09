# Pocket Master Tone AI (Android)

An Android app for the **Sonicake Pocket Master** with an AI chat tab: name a song, a player or a style,
the AI looks up the rig on the web, rebuilds it from the pedal's own amps and effects, shows a ranked
list, and loads the one you pick onto the pedal over USB. It then reads the pedal back and checks every
setting.

Unofficial. Not affiliated with Sonicake.

## Using it

1. Install the APK and switch the Pocket Master on. Connect it with a USB cable (USB-C to USB-C, or an OTG
   adapter) or over Bluetooth: turn Bluetooth on (phone and pedal) and allow the "Nearby devices" permission.
   The app tries USB first, then searches Bluetooth. Close the Sonicake app first: the pedal talks to one
   app at a time. The dot at the top turns green when the pedal answers.
2. **Settings**: choose an AI service or *Custom*, enter the base URL, API key and model, tap
   *Test connection*.
3. **Tone AI**: type e.g. `Cliffs of Dover by Eric Johnson` or `best blues tones of the 80s`.
   Pick a tone, tap **Load on pedal**. *Save to slot…* stores it in P01–P50.
4. **Pedal**: see and edit what is on the unit, switch presets.

Loading a tone changes the pedal's edit buffer only. Nothing is overwritten until you save to a slot.

### Free real-amp captures (automatic, no account)

The AI can also pick from the full-rig NAM captures (amp + cabinet) in the community collection
github.com/pelennor2170/NAM_models (GPL-3.0). Only full-rig captures are offered, because the pedal turns its
IR block off in capture mode. The list is read from GitHub (cached a week) with a built-in fallback.

### Preview without the pedal

Every tone card has **▶ Preview**: the phone plays a guitar riff through an approximation of the tone
(every block, model and knob, built from Web Audio filters, waveshapers, delays and reverbs). It is for
comparing tones before loading; the pedal's own models sound more detailed. Riffs: two 10-second clips of
the reference DI. Output is levelled to the same loudness and limited.

### Real cabinet IRs and amp captures (TONE3000)

With a free [TONE3000](https://www.tone3000.com) key in Settings, the AI can also pick real cabinet IRs
and NAM amp captures. When you load such a tone the app downloads the file, converts it (IR: 512 samples at
44.1 kHz; capture: the pedal's clone model, about a minute on the phone) and writes it into a User IR /
User Profile slot: an empty slot first, then a slot this app wrote before; a slot holding your own file is
only replaced after you pick it. The same file is never uploaded twice.

Safety: the upload frames are byte-for-byte the official app's (checked against recordings of real
uploads), every piece must be confirmed by the pedal, the upload stops at the first unconfirmed piece
(the pedal only writes a slot once it has every piece), and the slot name is read back afterwards. The app
never touches firmware, factory reset or slot clearing.

## New in 1.6

- **In-app updates** (Settings → App updates): the app checks the GitHub releases of `sanjoyingti/pocketmasterai-261114-1340`
  (changeable), downloads the new APK with a progress bar and hands it to Android's installer. Before installing it checks
  that the file is this app, signed with the same key, and newer. Publishing an update = pushing a tag like `v1.7.0`.
- **YouTube links**: paste a link in the chat or on the Song tab, or share a video from the YouTube app to Tone AI. The app
  reads the video's title and channel from YouTube's public oEmbed endpoint and the Tone AI searches that song's tone.
  The video is not downloaded; to measure the actual sound use a song file.

## New in 1.5

- **Song tab: find the tone in your own song file.** Pick an MP3/M4A/WAV/FLAC, drag over the part (3–60 s),
  choose Lead / Rhythm / Other. The app separates the guitar on the phone (HT-Demucs 6-stem, ONNX; a 136 MB
  model downloaded once and checked by SHA-256), measures gain, EQ curve, delay time, reverb, modulation,
  width and tempo, and gives those measurements to the Tone AI, which builds the tone. Play the selection,
  the guitar alone, or the song without the guitar.
- **Match with my pedal**: after loading a tone found from a song, play the part through the pedal (USB cable);
  the app listens over the pedal's USB audio and moves the EQ block toward the song in small steps
  (at most about 6 dB per pass, never beyond ±40 of ±50), and says if your sound has more or less gain.
- **Quick tweaks** on every tone card (More gain, Darker, More delay, Louder…), live on the pedal, with Reset.
- **Song packs**: ask for "all the parts" of a song; save them to consecutive slots at matching volumes.
- **Setlist**: list songs, the AI builds one tone each, saved in order with even volumes.
  *Even out volumes by listening* measures each preset through USB audio while you strum and fixes the volumes.
- **Hands-free voice** (Pedal tab) and a microphone button in the chat box.
- **Backup / restore** all 50 user presets to a file; **share** a tone as text, file or QR code; import by
  pasting, opening a file, or scanning the QR with the phone camera (pmtone: links open the app).
- **Play along**: backing track (the whole song minus the guitar) and a drum machine (7 styles, tap tempo,
  song tempo). Played by the phone; with the pedal on USB it comes out of the pedal's outputs.
- **Learn my pedal** (experimental, Settings): plays the preview riff into the pedal input (needs a second cable
  from the phone's headphone output) at a guitar-like level (peak -12 dBFS, faded in) and records the pedal's
  real output, so previews of that tone are the real sound.

Hardware safety is unchanged: tweaks, matching and levelling use the same knob commands as the Pedal tab, clamped
to each knob's range and read back; restore and packs use the same verified load + save; listening over USB audio
only records. The pedal's drum machine is not controlled (no published commands for it).

## How it is built

- `app/src/main/assets/www/js/protocol.js`, `device.js`: the pedal's USB MIDI SysEx protocol, ported from
  [pocket-master-mcp](https://github.com/voronkovd/pocket-master-mcp) (MIT, Dmitrii Voronkov), which is based
  on [PocketEdit](https://github.com/suckyble/PocketEdit). Same commands, byte for byte.
- `tone.js`: the pedal's model table as the AI sees it, and the validation between AI output and hardware
  (unknown models are dropped, every value is clamped to the knob's real range).
- `ai.js`: chat with any OpenAI-compatible or Anthropic-format API, keyless web search, the agent loop.
- `app.js`, `index.html`, `css/app.css`: the three tabs.
- `MainActivity.java`: native USB MIDI (`android.media.midi`) and HTTP for the page.
- `NamToClo.java`: NAM capture → pedal clone model, a Java port of PocketCake's converter (itself from
  SonicMaster, both MIT). Streams the WaveNet block by block; matches the reference outputs within 1e-12.
- `preview.js`: the on-phone preview engine.
- `t3k.js`, `wav.js`: TONE3000 client, WAV → User IR conversion.
- `SongEngine.java`, `Separator.java`, `ToneAnalyzer.java`: song decoding (MediaCodec), guitar separation
  (ONNX Runtime), measurements, USB audio recording, playback.
- `tweaks.js`, `presets.js`, `match.js`, `drums.js`: tweaks, backup/share codes, EQ matching / levelling /
  voice commands, drum machine.
- `BlePedal.java`: Bluetooth LE link (BLE-MIDI characteristic, packets framed like PocketEdit: `80 80 F0 .. F7`).

## Tests

`npm test` (Node 22, no dependencies), and the converter check:
`javac -d /tmp/t app/src/main/java/app/pocketmaster/tone/NamToClo.java tests/java/NamToCloTest.java && java -cp /tmp/t NamToCloTest tests/fixtures/nam app/src/main/assets/nam/reference_di_44100.f32`. They rebuild every command captured from a real unit
(`tests/fixtures/pocketedit_commands.json`), decode real replies from a Pocket Master on firmware V1.3.3,
and run the whole path "request → AI → search → tone → pedal → read back" against a simulated pedal.

## Build

`./gradlew assembleDebug` (JDK 17+, Android SDK 34), or push to GitHub: the workflow in
`.github/workflows/build.yml` builds the APK. All builds are signed with `signing/app.keystore`, so a new
build installs over the old one.
