#!/bin/zsh
# Installs the Indian-language voice engine (AI4Bharat Indic Parler-TTS + Meta MMS) into engines/indic/.venv.
set -e
cd "$(dirname "$0")/../engines/indic"
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python "git+https://github.com/huggingface/parler-tts.git" soundfile "setuptools<81" "protobuf>=4.25,<5" "sentencepiece==0.2.0"
echo "✅ Installed. Add your Hugging Face token in Settings → Indian-language voices, then restart the app."
