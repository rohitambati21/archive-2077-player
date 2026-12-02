# Archive 2077 · Public Player

**[Open the GitHub Pages demo →](https://rohitambati21.github.io/archive-2077-player/)**

![The public Archive 2077 player, with the local-matching instructions, transport controls, and three waveform covers](media/public-player.png)

## Try it in under a minute

1. Open the demo and click **Play a demo track**. The player streams one of three short original instrumentals without requiring an account or a file picker.
2. Choose **Try local matching**. Download and extract the WAV ZIP, then rename `01-amber-relay.wav` to `renamed.wav` without editing its contents.
3. Click **Choose folder** and select the extracted folder. The card for **Amber Relay** shows your renamed filename. Play it again and check that the player says **Local mode · device files**. Use **Choose WAVs instead** if your browser doesn’t offer folder selection.

## How it recognizes a file

The catalog stores each recording’s size and SHA-256 checksum. The player first checks the size, then reads the candidate’s complete contents in chunks and computes the checksum in a worker. A rename leaves those bytes intact. A same-size edit changes the checksum, so it won’t attach to that track. This is an exact-file match. A re-encode or tag edit also changes the bytes.

The same native HTML audio engine handles a hosted URL in demo mode and an object URL in local mode. Selected files and their checksums stay in the browser. The player revokes local URLs when it unloads them. The catalog and artwork are public demo assets and the site requires no backend or account.

## Offline

Click **Save offline** while online and wait for confirmation. This saves the app, catalog, covers, three hosted WAVs, and the WAV ZIP in this browser (about 19 MB). Demo tracks can play and seek after reopening offline. Local mode works offline with matching files already selected in the open page. After reopening, select the folder or WAVs again. The app does not persist selected local music across launches.

## A real device test

On an iPhone Home Screen build of the original player, Rohit found that Play → Pause → Play from the lock screen could advance the timer with no audible output. Next could still switch tracks. Playback and controls worked inside the app, and the file report showed every expected file matched. Those observations isolated the lock-screen resume path from file matching and ordinary in-app playback. We tested native-output recovery and Previous behavior in a browser model, then Rohit retested on his iPhone. He reported a playback pass with some initial control lag, and a later build reproduced the silent lock-screen resume. The exact cause remained unconfirmed. The public demo’s browser checks don’t establish whether that iPhone behavior is resolved.

## Run the checks

- With Node.js 22 or newer, run `node --test tests/media.test.mjs` for catalog integrity, WAV headers, matching, and byte-range handling.
- Run `node tests/browser.mjs` with Chromium installed. Set `CHROMIUM` to the browser executable if needed and `DEMO_URL` to test GitHub Pages. The test starts a local server at the same project subpath when `DEMO_URL` is unset. It checks the transport, seeking, artwork, phone-width layout, folder matching and offline reopening in a fresh browser profile.

## Credits

Rohit Ambati directed the product, visual design and listening workflow, supplied the demo kit, and tested the original player on his devices. Implementation and verification were AI-assisted with OpenAI Codex. The demo audio and waveform artwork were generated with OpenAI Codex for Archive 2077. The kit contains newly synthesized instrumentals with no third-party recordings, samples or voices. See [ASSET-NOTES.txt](ASSET-NOTES.txt).
