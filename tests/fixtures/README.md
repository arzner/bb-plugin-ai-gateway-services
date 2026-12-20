# Audio fixtures

Small recordings for the tests in `tests/audio/`. None of them contains a human
voice or any private data: every file carries the same synthetic, speech-like
signal (a voiced tone of 140 +/- 30 Hz with three formants and a 4 Hz syllable
envelope) with speech at 0.4-2.0 s, 2.6-4.4 s and 5.0-5.6 s, and quiet room
noise (about -71 dBFS) everywhere else. `tests/audio/helpers.ts` generates the
same kind of signal (`speechLike`).

| File | Source | Content |
| --- | --- | --- |
| `chrome-159-opus.webm` | Chrome 159 `MediaRecorder`, `audio/webm;codecs=opus`, 32 kbps | 6.0 s, Opus 48 kHz mono, unknown-size Segment and Clusters, 60 ms packets |
| `chrome-159-opus-fragmented.mp4` | Chrome 159 `MediaRecorder`, `audio/mp4;codecs=opus`, 32 kbps | 5.92 s, fragmented MP4, Opus with `dOps` pre-skip 3840 |
| `chrome-159-pcm.webm` | Chrome 159 `MediaRecorder`, `audio/webm;codecs=pcm` | 0.3 s, `A_PCM/FLOAT/IEEE` 48 kHz mono |
| `opus-48k-mono.ogg` | The packets of `chrome-159-opus.webm` remuxed to Ogg (Mediabunny 1.66.8) | 6.0 s, Ogg Opus as Firefox records it |
| `vorbis-22k-stereo.ogg` | libvorbis (wasm-media-encoders 0.7.0), quality 0 | 6.0 s, Vorbis 22.05 kHz stereo; kept to test that Vorbis is refused (`unsupported_codec`) |
| `aac-lc-48k-mono.m4a` | libavcodec AAC encoder (Mediabunny 1.66.8 with `@mediabunny/aac-encoder`), 32 kbps | 6.0 s, progressive M4A, AAC-LC with an edit list for the 1024-sample priming |
| `aac-lc-48k-mono-fragmented.mp4` | as above, `fastStart: "fragmented"` | the same audio in the `moof`/`mdat` layout of Safari's `MediaRecorder` |
| `aac-lc-44k-mono.aac` | as above, ADTS output | 6.0 s, ADTS AAC-LC 44.1 kHz mono |
| `mp3-44k-stereo.mp3` | LAME (Mediabunny 1.66.8 with `@mediabunny/mp3-encoder`), 48 kbps | 6.0 s, MP3 44.1 kHz stereo with a LAME gapless tag |
| `reference-levels.json` | Chrome 159 `decodeAudioData` | for every file above except the Vorbis one: its length and the RMS level of every 20 ms window, decoded and resampled to 16 kHz mono by Chrome |

The encoders were used once, on a development machine, to produce these files;
they are not dependencies of the plugin.

`reference-levels.json` lets the tests compare the plugin's decoders with
Chrome's (FFmpeg-based) decoders without committing reference PCM. Lengths
must agree within one sample, and the level of every window within 0.5 dB
where Chrome's is above -40 dBFS, 1 dB between -60 and -40 dBFS and 3 dB in
room noise below -60 dBFS, with no time shift. That also checks that encoder
priming (AAC edit lists, Opus pre-skip, the LAME tag) is handled the way
browsers handle it.

Safari itself cannot run where these fixtures were made. Its `audio/mp4`
recordings are fragmented MP4 with AAC-LC, which `aac-lc-48k-mono-fragmented.mp4`
reproduces; Chrome's `audio/mp4` recording covers fragmented MP4 written by a
real `MediaRecorder` with jittery capture timestamps.
