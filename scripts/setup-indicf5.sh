#!/bin/zsh
# Installs IndicF5 (AI4Bharat, MIT): natural Indian-language voices cloned from a short real recording.
# Also click "Agree and access repository" at huggingface.co/ai4bharat/IndicF5 with the account whose token is in Settings.
set -e
cd "$(dirname "$0")/../engines/indicf5"
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python "git+https://github.com/ai4bharat/IndicF5.git" soundfile "setuptools<81" "pyarrow>=15,<18" "datasets>=2.20,<3.2"
echo "✅ Installed. Restart Vocalis Studio; the first Indian-language clip downloads the model (~1.4 GB)."
