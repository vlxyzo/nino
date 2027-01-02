#!/usr/bin/env bash
set -e

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
CYAN='\033[0;36m'
NC='\033[0m'

log_info()    { echo -e "${CYAN}⟨•⟩${NC} $1"; }
log_success() { echo -e "${GREEN}⟨✓⟩${NC} $1"; }
log_warn()    { echo -e "${YELLOW}⟨!⟩${NC} $1"; }
log_error()   { echo -e "${RED}⟨X⟩${NC} $1"; exit 1; }

IS_WINDOWS=false

case "$(uname -s 2>/dev/null)" in
  MINGW*|MSYS*|CYGWIN*) IS_WINDOWS=true ;;
esac

SUDO=""
if [ "$(id -u)" -ne 0 ] && [ -z "$TERMUX_VERSION" ] && [ "$IS_WINDOWS" = false ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    log_error "This script requires root or sudo access to install system packages"
  fi
fi

log_info "Checking environment..."

install_system_packages() {
  if [ "$IS_WINDOWS" = true ]; then
    log_info "Windows detected. Installing system packages..."
    if command -v winget >/dev/null 2>&1; then
      command -v ffmpeg >/dev/null 2>&1 || winget install -e --id Gyan.FFmpeg --accept-source-agreements --accept-package-agreements || true
      command -v git >/dev/null 2>&1 || winget install -e --id Git.Git --accept-source-agreements --accept-package-agreements || true
      command -v curl >/dev/null 2>&1 || winget install -e --id cURL.cURL --accept-source-agreements --accept-package-agreements || true
      command -v node >/dev/null 2>&1 || winget install -e --id OpenJS.NodeJS --accept-source-agreements --accept-package-agreements || true
    elif command -v scoop >/dev/null 2>&1; then
      scoop install ffmpeg git curl nodejs
    elif command -v choco >/dev/null 2>&1; then
      choco install ffmpeg git curl nodejs -y
    else
      log_error "winget/scoop/choco not found. Please install FFmpeg, git, curl, and Node.js v24+ manually"
    fi
  elif [ -n "$TERMUX_VERSION" ]; then
    log_info "Termux detected. Installing system packages..."
    pkg update -y
    pkg install -y ffmpeg git curl nodejs
  elif command -v apt-get >/dev/null 2>&1; then
    log_info "Debian/Ubuntu detected. Installing system packages..."
    $SUDO apt-get update -y
    $SUDO apt-get install -y ffmpeg git curl ca-certificates
  elif command -v dnf >/dev/null 2>&1; then
    log_info "Fedora/RHEL detected. Installing system packages..."
    $SUDO dnf install -y ffmpeg git curl ca-certificates
  elif command -v pacman >/dev/null 2>&1; then
    log_info "Arch Linux detected. Installing system packages..."
    $SUDO pacman -Syu --noconfirm ffmpeg git curl ca-certificates
  elif command -v apk >/dev/null 2>&1; then
    log_info "Alpine Linux detected. Installing system packages..."
    $SUDO apk add --no-cache ffmpeg git curl ca-certificates bash nodejs npm
  elif command -v brew >/dev/null 2>&1; then
    log_info "macOS detected. Installing system packages..."
    brew install ffmpeg git curl
  else
    log_error "Unsupported package manager. Please install ffmpeg, git, curl, and Node.js v24+ manually"
  fi
}

install_system_packages

if [ "$IS_WINDOWS" = false ] && [ -z "$TERMUX_VERSION" ] && ! command -v apk >/dev/null 2>&1; then
  export NVM_DIR="$HOME/.nvm"
  if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    log_info "Installing nvm..."
    curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/master/install.sh | bash
  fi

  [ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"

  log_info "Installing latest Node.js..."
  nvm install node
  nvm use node
  nvm alias default node

  log_info "Updating npm to the latest version..."
  npm install -g npm@latest
fi

if [ "$IS_WINDOWS" = true ] && command -v cygpath >/dev/null 2>&1; then
  WIN_LOCAL_APP=$(cygpath -u "$LOCALAPPDATA" 2>/dev/null || true)
  export PATH="$PATH:/c/Program Files/nodejs:/c/Program Files/Git/cmd:${WIN_LOCAL_APP}/Microsoft/WinGet/Links"
fi

echo ""
log_info "Verifying global packages..."
if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  if [ "$IS_WINDOWS" = true ]; then
    log_warn "Packages installed, but Windows path needs a terminal restart. Close and reopen Git Bash, then run: npm install && npm start"
    exit 0
  fi
  log_error "FFmpeg, git, curl, Node.js, or npm installation failed. Please try again"
fi

if [ "$IS_WINDOWS" = true ]; then
  log_info "Updating npm to the latest version..."
  npm install -g npm@latest || true
fi

log_success "FFmpeg  :  $(ffmpeg -version | head -n 1)"
log_success "git     :  $(git --version)"
log_success "curl    :  $(curl --version | head -n 1)"
log_success "Node.js :  $(node -v)"
log_success "npm     :  v$(npm -v)"

mkdir -p database

if [ ! -f ".env" ]; then
  if [ -f ".env.example" ]; then
    cp .env.example .env
    log_warn ".env created from .env.example. Please fill in your credentials before running: npm start"
  else
    log_warn ".env file not found! Make sure you create it before running: npm start"
  fi
fi

if [ -f "package.json" ]; then
  log_info "Installing dependencies from package.json..."
  npm install
  log_success "Done"
fi

echo ""
log_success "Setup complete! Run this project with: npm start"
