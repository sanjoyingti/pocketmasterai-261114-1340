# Third-party notices

- **pocket-master-mcp** (Dmitrii Voronkov, MIT): Pocket Master SysEx protocol and model table.
- **PocketEdit** (suckyble): reverse-engineered protocol and command captures used in the tests.
- **PocketCake** (aisk, MIT, https://github.com/aisk/PocketCake): User IR / User Profile upload format,
  `.clo` container, WAV conversion and the NAM → clone-model converter (ported to Java here), plus the
  recorded uploads and reference outputs used in the tests, and the reference DI signal.
- **SonicMaster** (Skyggedans, MIT, https://github.com/Skyggedans/SonicMaster): original NAM → `.clo`
  generator that PocketCake's converter is ported from.
- **TONE3000** (https://www.tone3000.com): files are downloaded with the user's own account under each
  file's licence.
- **NAM_models** (pelennor2170 and the NAM community, GPL-3.0, https://github.com/pelennor2170/NAM_models):
  full-rig captures the app downloads on demand from GitHub; they are not bundled in the app.
- **HT-Demucs** (Meta Platforms, MIT, https://github.com/facebookresearch/demucs) 6-stem model, in the ONNX
  export by StemSplit (MIT, https://huggingface.co/StemSplitio/htdemucs-6s-onnx, commit 49df9b6). Downloaded
  on first use; not bundled.
- **ONNX Runtime** (Microsoft, MIT): runs the separation model.
- **qrcode-generator** (Kazuhiko Arase, MIT, https://github.com/kazuhikoarase/qrcode-generator): QR codes for
  shared tones (`js/vendor/qrcode.js`).
