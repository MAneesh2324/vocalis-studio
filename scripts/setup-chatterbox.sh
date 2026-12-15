#!/bin/zsh
# Installs the free expressive voice engine (Chatterbox, MIT licence) into engines/chatterbox/.venv.
# Needs: uv (brew install uv). Downloads ~1 GB of Python packages now and ~3 GB of model weights on first use.
set -e
cd "$(dirname "$0")/../engines/chatterbox"
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python chatterbox-tts "setuptools<81"
echo "✅ Expressive engine installed. Restart Vocalis Studio (npm start) to use it."
