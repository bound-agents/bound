#!/usr/bin/env bash
set -euo pipefail

REPO="${BOUND_REPO:-bound-agents/bound}"
INSTALL_DIR="${BOUND_INSTALL_DIR:-$HOME/.local/bin}"
REQUESTED_VERSION="${BOUND_VERSION:-}"
NO_MODIFY_PATH=false

usage() {
	cat <<'EOF'
Bound Installer

Usage: install.sh [options]

Options:
  -v, --version <version>  Install a specific release (e.g. 0.0.292 or v0.0.292)
  -d, --dir <path>         Install directory (default: ~/.local/bin)
      --no-modify-path     Do not edit shell profile files
  -h, --help               Show this help message

Examples:
  curl -fsSL https://bound-agents.github.io/bound/install.sh | bash
  curl -fsSL https://bound-agents.github.io/bound/install.sh | bash -s -- --version v0.0.292
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		-h|--help)
			usage
			exit 0
			;;
		-v|--version)
			if [[ -z "${2:-}" ]]; then
				echo "Error: --version requires an argument" >&2
				exit 1
			fi
			REQUESTED_VERSION="$2"
			shift 2
			;;
		-d|--dir)
			if [[ -z "${2:-}" ]]; then
				echo "Error: --dir requires a path" >&2
				exit 1
			fi
			INSTALL_DIR="$2"
			shift 2
			;;
		--no-modify-path)
			NO_MODIFY_PATH=true
			shift
			;;
		*)
			echo "Error: unknown option '$1'" >&2
			usage >&2
			exit 1
			;;
	esac
done

if ! command -v curl >/dev/null 2>&1; then
	echo "Error: curl is required to install Bound." >&2
	exit 1
fi

raw_os="$(uname -s)"
case "$raw_os" in
	Darwin*) os="darwin" ;;
	Linux*) os="linux" ;;
	MINGW*|MSYS*|CYGWIN*)
		echo "Windows detected. Run the PowerShell installer instead:" >&2
		echo "  irm https://bound-agents.github.io/bound/install.ps1 | iex" >&2
		exit 1
		;;
	*)
		echo "Error: unsupported operating system '$raw_os'." >&2
		exit 1
		;;
esac

raw_arch="$(uname -m)"
case "$raw_arch" in
	x86_64|amd64) arch="amd64" ;;
	arm64|aarch64) arch="arm64" ;;
	*)
		echo "Error: unsupported architecture '$raw_arch'." >&2
		exit 1
		;;
esac

# Detect Apple Silicon running under Rosetta 2.
if [[ "$os" == "darwin" && "$arch" == "amd64" ]]; then
	if [[ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" == "1" ]]; then
		arch="arm64"
	fi
fi

target="${os}-${arch}"
case "$target" in
	linux-amd64|linux-arm64|darwin-arm64) ;;
	darwin-amd64)
		echo "Error: Bound publishes Apple Silicon (darwin-arm64) binaries for macOS; Intel macOS is not supported." >&2
		exit 1
		;;
	*)
		echo "Error: unsupported platform '$target'." >&2
		exit 1
		;;
esac

if [[ -n "$REQUESTED_VERSION" ]]; then
	tag="v${REQUESTED_VERSION#v}"
	base_url="https://github.com/${REPO}/releases/download/${tag}"
	version_label="$tag"
else
	base_url="https://github.com/${REPO}/releases/latest/download"
	version_label="latest"
fi

sha256_file() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | awk '{print $1}'
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" | awk '{print $1}'
	else
		echo "Error: neither sha256sum nor shasum is installed; cannot verify checksums." >&2
		exit 1
	fi
}

tmp_dir="$(mktemp -d)"
cleanup() {
	rm -rf "$tmp_dir"
}
trap cleanup EXIT

echo "Installing Bound (${version_label}) for ${target} into ${INSTALL_DIR}..."

curl -fsSL "${base_url}/SHA256SUMS" -o "${tmp_dir}/SHA256SUMS"

binaries=(bound boundctl boundless)
for bin in "${binaries[@]}"; do
	asset="${bin}-${target}"
	dest="${tmp_dir}/${asset}"
	echo "  downloading ${asset}..."
	curl -fsSL "${base_url}/${asset}" -o "$dest"

	expected="$(awk -v name="$asset" '$2 == name || $2 == ("*" name) { print $1; exit }' "${tmp_dir}/SHA256SUMS")"
	if [[ -z "$expected" ]]; then
		echo "Error: checksum for '${asset}' not found in SHA256SUMS." >&2
		exit 1
	fi
	actual="$(sha256_file "$dest")"
	if [[ "$actual" != "$expected" ]]; then
		echo "Error: checksum mismatch for ${asset} (expected ${expected}, got ${actual})." >&2
		exit 1
	fi
done

mkdir -p "$INSTALL_DIR"
for bin in "${binaries[@]}"; do
	asset="${bin}-${target}"
	staged="${INSTALL_DIR}/.${bin}.tmp.$$"
	cp "${tmp_dir}/${asset}" "$staged"
	chmod 755 "$staged"
	if [[ "$os" == "darwin" ]]; then
		xattr -d com.apple.quarantine "$staged" 2>/dev/null || true
	fi
	mv -f "$staged" "${INSTALL_DIR}/${bin}"
done

path_added=false
path_config=""
add_to_path() {
	local rc_file="$1"
	local line="$2"
	if [[ -f "$rc_file" ]] && grep -Fq "$INSTALL_DIR" "$rc_file"; then
		return
	fi
	if [[ -w "$rc_file" ]] || { [[ ! -e "$rc_file" ]] && mkdir -p "$(dirname "$rc_file")" 2>/dev/null && touch "$rc_file" 2>/dev/null; }; then
		printf '\n# Bound\n%s\n' "$line" >> "$rc_file"
		path_added=true
		path_config="$rc_file"
	fi
}

if [[ "$NO_MODIFY_PATH" != "true" && ":$PATH:" != *":$INSTALL_DIR:"* ]]; then
	current_shell="$(basename "${SHELL:-sh}")"
	case "$current_shell" in
		fish)
			add_to_path "${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish" "fish_add_path \"$INSTALL_DIR\""
			;;
		zsh)
			add_to_path "${ZDOTDIR:-$HOME}/.zshrc" "export PATH=\"$INSTALL_DIR:\$PATH\""
			;;
		bash)
			if [[ -f "$HOME/.bashrc" ]]; then
				add_to_path "$HOME/.bashrc" "export PATH=\"$INSTALL_DIR:\$PATH\""
			else
				add_to_path "$HOME/.bash_profile" "export PATH=\"$INSTALL_DIR:\$PATH\""
			fi
			;;
		*)
			add_to_path "$HOME/.profile" "export PATH=\"$INSTALL_DIR:\$PATH\""
			;;
	esac
fi

if [[ "${GITHUB_ACTIONS:-}" == "true" && -n "${GITHUB_PATH:-}" ]]; then
	echo "$INSTALL_DIR" >> "$GITHUB_PATH"
fi

installed_version="$("${INSTALL_DIR}/bound" --version 2>/dev/null || true)"
echo ""
if [[ -n "$installed_version" ]]; then
	echo "Installed ${installed_version} (bound, boundctl, boundless)."
else
	echo "Installed bound, boundctl, and boundless to ${INSTALL_DIR}."
fi

if [[ "$path_added" == "true" ]]; then
	echo "Added ${INSTALL_DIR} to PATH in ${path_config}. Restart your shell or run:"
	echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
elif [[ ":$PATH:" != *":$INSTALL_DIR:"* ]]; then
	echo "Add ${INSTALL_DIR} to your PATH:"
	echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
fi

echo ""
echo "Next steps:"
echo "  mkdir bound && cd bound"
echo "  bound init --ollama    # or: bound init --hub && bound login --chatgpt"
echo "  bound start"
