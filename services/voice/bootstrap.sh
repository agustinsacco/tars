#!/usr/bin/env bash
# Install inference libraries into user-owned virtual environments, never model weights.
set -euo pipefail
umask 077

profile=${1:-}
runtime=${2:-"$HOME/.local/share/tars-voice/runtime"}
python=${PYTHON:-python3}
case "$profile" in
    qwen-rocm|qwen-cpu|cpu) ;;
    *) echo 'Usage: bootstrap.sh {qwen-rocm|qwen-cpu|cpu} [runtime-directory]' >&2; exit 2 ;;
esac

if [[ "$profile" == qwen-rocm ]]; then
    "$python" -c 'import platform, sys; sys.exit(sys.version_info[:2] != (3, 12) or platform.machine() != "x86_64")' || {
        echo 'The pinned AMD ROCm 7.2.1 wheels require Linux x86-64 and Python 3.12.' >&2
        exit 2
    }
    : "${ROCM_WHEEL_DIR:?Set ROCM_WHEEL_DIR to the directory with the AMD wheels listed in README.md.}"
    amd_wheels=(
        "$ROCM_WHEEL_DIR/torch-2.9.1+rocm7.2.1.lw.gitff65f5bc-cp312-cp312-linux_x86_64.whl"
        "$ROCM_WHEEL_DIR/torchvision-0.24.0+rocm7.2.1.gitb919bd0c-cp312-cp312-linux_x86_64.whl"
        "$ROCM_WHEEL_DIR/torchaudio-2.9.0+rocm7.2.1.gite3c6ee2b-cp312-cp312-linux_x86_64.whl"
        "$ROCM_WHEEL_DIR/triton-3.5.1+rocm7.2.1.gita272dfa8-cp312-cp312-linux_x86_64.whl"
    )
    for wheel in "${amd_wheels[@]}"; do
        if [[ ! -f "$wheel" ]]; then echo "Missing AMD wheel: $wheel" >&2; exit 2; fi
    done
fi

install_engine() {
    local env_path="$runtime/$profile/$1" package="$2"
    "$python" -m venv "$env_path"
    local venv_python="$env_path/bin/python"
    case "$profile" in
        qwen-rocm) "$venv_python" -m pip install "${amd_wheels[@]}" ;;
        qwen-cpu) "$venv_python" -m pip install --index-url https://download.pytorch.org/whl/cpu \
            'torch==2.9.1' 'torchaudio==2.9.1' ;;
    esac
    "$venv_python" -m pip install "$package" "${@:3}"
    "$venv_python" -m pip check
}

if [[ "$profile" == cpu ]]; then
    install_engine voice 'faster-whisper==1.2.1' 'piper-tts==1.3.0'
else
    # The upstream ASR and TTS packages pin different Transformers versions.
    install_engine transcribe 'qwen-asr==0.0.6'
    install_engine speak 'qwen-tts==0.1.1'
fi
printf 'Local voice libraries installed in %s/%s. Stage the model files separately.\n' "$runtime" "$profile"
