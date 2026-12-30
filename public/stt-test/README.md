# On-device Thai captions, trial page

Turns speech into Thai text in the browser. Separate from the voice room; nothing on the live page links here.

- Audio stays on the device. The page only downloads: the runtime (onnxruntime-web 1.31.1, MIT, jsDelivr) and the
  model (157 MB, Hugging Face, checked by SHA-256, then kept in the browser's cache).
- Model: Zipformer transducer trained on GigaSpeech 2 Thai, `yfyeung/icefall-asr-gigaspeech2-th-zipformer-2024-06-20`,
  Apache-2.0. `tokens.txt` comes from the sherpa-onnx package of the same model.
- The model is not a streaming one, so the current phrase is read again as it grows. Text can change until the phrase ends.
