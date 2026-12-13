# Third-party material in @mediagato/elifantd

This package bundles one machine-learning model and a tokenizer vocabulary, and depends on one native runtime. Each was read
from its own source on 2026-12-04; the URLs are given so the reading can be repeated. Where a licence could not be confirmed
from the project's own page, this file says so and does not guess.

## The embedder model: nomic-embed-text-v1.5 (int8 ONNX)

- File: `src/embed/model_nomic_int8.onnx`, 137,296,292 bytes, sha256 `b4342336debaea79de872370664b0aaeb67dea4605513d00ee236ea871a81f27`.
  Not in git: `npm run fetch-model` downloads it and checks the hash; `npm pack` fails without it.
- Source: https://huggingface.co/nomic-ai/nomic-embed-text-v1.5, file `onnx/model_int8.onnx`, pinned to commit
  `e9b6763023c676ca8431644204f50c2b100d9aab`.
- Licence: **Apache-2.0**. Read from the model card's front matter at that commit
  (https://huggingface.co/nomic-ai/nomic-embed-text-v1.5/raw/e9b6763023c676ca8431644204f50c2b100d9aab/README.md, line 2605,
  `license: apache-2.0`) and from the repository's metadata (https://huggingface.co/api/models/nomic-ai/nomic-embed-text-v1.5,
  tag `license:apache-2.0`). The repository lists no separate LICENSE or NOTICE file, so the full text below is the standard
  Apache-2.0 text from https://www.apache.org/licenses/LICENSE-2.0.txt, and no copyright line of the model's authors could be
  confirmed from the repository.
- Copyright: Nomic AI is the repository's owner; its copyright line is not stated in the repository and is not asserted here.

## The vocabulary: `src/embed/vocab.txt`

- The BERT base uncased WordPiece vocabulary (30,522 tokens), 231,508 bytes. It is byte-identical to `vocab.txt` in
  https://huggingface.co/google-bert/bert-base-uncased: the repository serves it with git blob id
  `fb140275c155a9c7c5a3b3e0e77a9e839594a938` and size 231,508, the same as this file's.
- Licence: **Apache-2.0** (the model card's front matter, https://huggingface.co/google-bert/bert-base-uncased/raw/main/README.md,
  `license: apache-2.0`). Full text below.

## The tokenizer settings: `src/embed/tokenizer_config.json`

- Identical to `tokenizer_config.json` in https://huggingface.co/Xenova/all-MiniLM-L6-v2 (compared byte for byte, 2026-12-04).
- Licence: **Apache-2.0** (that repository's metadata, https://huggingface.co/api/models/Xenova/all-MiniLM-L6-v2). Full text below.

## The runtime: onnxruntime-node 1.21.0 (optional dependency)

- Pinned to exactly `1.21.0`, the version the embeddings were verified on. Listed under `optionalDependencies`, so an install
  whose native download fails still installs the daemon, which then starts without an embedder and says why in `/health`
  (`embedder.error`).
- Licence: **MIT**, **Copyright (c) Microsoft Corporation. All rights reserved.** Both read from the published package itself,
  version 1.21.0 as installed from the npm registry on 2026-12-05: its `package.json` says `"license": "MIT"`, and its own
  source files (`script/install.js`, `lib/index.ts` and the others under `lib/` and `script/`) open with
  `// Copyright (c) Microsoft Corporation. All rights reserved.` and `// Licensed under the MIT License.` `onnxruntime-common`
  1.21.0, its one runtime dependency of its own, carries the same two lines in its `lib/` files and declares MIT.
- The package ships no `LICENSE` file (its README points at the repository's, which answered HTTP 404 when read on
  2026-12-04 and 2026-12-05), so the permission text reproduced below is the standard MIT text with the copyright line the
  package itself carries.
- Its other dependencies in `package-lock.json` (`global-agent`, `tar` and their small helpers, 27 packages, all marked
  optional) are declared MIT, ISC, BSD-3-Clause, BlueOak-1.0.0 or `(MIT OR CC0-1.0)` in the registry metadata; none is imported
  by this package.

### What installing onnxruntime-node fetches

onnxruntime-node 1.21.0 has its own `postinstall` (`node ./script/install`). **Nothing in this package downloads at install or
at run**, but that dependency's install script does on Linux x64: it tries to download GPU (CUDA) libraries from GitHub.

**On Linux x64, install with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` set in the environment.** Without it, a plain `npm install`
was measured (2026-12-05, `node:22-slim` containers, the kit reviewer's run of `scripts/measure-install.sh`) to leave the daemon
**without its embedder, silently**: the download answers HTTP 404, the dependency's script throws, npm drops the optional
package and still exits 0. With the variable set it installs and loads. The daemon then starts either way; without the runtime
`/health` says so in `embedder.error`, with this remedy. This package adds no install script of its own to work around it.

### The MIT licence, for onnxruntime-node and onnxruntime-common 1.21.0

```text
MIT License

Copyright (c) Microsoft Corporation. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Full licence text: Apache License 2.0

The text below applies to the model, the vocabulary and the tokenizer settings above. It is the standard text, read from
https://www.apache.org/licenses/LICENSE-2.0.txt.

```text

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```
