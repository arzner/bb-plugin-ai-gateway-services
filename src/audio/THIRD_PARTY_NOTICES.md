# Third-party notices for the audio pipeline

The plugin bundle (`dist/server.js`, built by `bb plugin build`) includes the
following third-party code through the dependencies of `src/audio/`. The
license audit is in `docs/ARCHITECTURE.md`, section 4.3.

## libopus (inside `opus-decoder`)

`opus-decoder` (MIT, Ethan Halsall) embeds libopus compiled to WebAssembly.

```text
Copyright 2001-2023 Xiph.Org, Skype Limited, Octasic,
                    Jean-Marc Valin, Timothy B. Terriberry,
                    CSIRO, Gregory Maxwell, Mark Borgerding,
                    Erik de Castro Lopo, Mozilla, Amazon

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:

- Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.

- Redistributions in binary form must reproduce the above copyright
notice, this list of conditions and the following disclaimer in the
documentation and/or other materials provided with the distribution.

- Neither the name of Internet Society, IETF or IETF Trust, nor the
names of specific contributors, may be used to endorse or promote
products derived from this software without specific prior written
permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER
OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

Opus is subject to the royalty-free patent licenses listed at
https://opus-codec.org/license/.

## puff (inside `@wasm-audio-decoders/common`)

The WebAssembly inflater that unpacks the embedded libopus module is puff,
Copyright (C) 2002-2013 Mark Adler, under the zlib license, which asks for no
notice in binary distributions.

## PacketVideo AAC and MP3 decoder tables (inside `@ts-audio/aac` and `@ts-audio/mp3`)

`@ts-audio/aac` and `@ts-audio/mp3` are MIT licensed. Their Huffman codebooks,
scale factor band tables and the MP3 synthesis window are derived from the
PacketVideo decoders of the Android Open Source Project:

```text
Copyright (C) 1998-2009 PacketVideo

Licensed under the Apache License, Version 2.0 (the "License"); you may not
use this file except in compliance with the License. You may obtain a copy of
the License at

     http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
License for the specific language governing permissions and limitations under
the License.
```

## MIT-licensed packages

`opus-decoder`, `@wasm-audio-decoders/common` and `simple-yenc` (Ethan
Halsall), and `@ts-audio/core`, `@ts-audio/aac`, `@ts-audio/mp3`,
`@ts-audio/ogg` and `@ts-audio/vorbis` (Open Web Foundation) are MIT licensed,
as declared in their `package.json`; `simple-yenc` and the `@ts-audio`
packages also ship the license text.
