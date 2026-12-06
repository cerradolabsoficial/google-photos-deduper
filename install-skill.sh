#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_NAME="google-photos-deduper"

echo "Instalando skill '$SKILL_NAME' a partir de: $REPO_DIR"

# 1. Codex / Antigravity / Open Agent Skills (~/.agents/skills)
mkdir -p "$HOME/.agents/skills"
ln -sfn "$REPO_DIR" "$HOME/.agents/skills/$SKILL_NAME"
echo "  [OK] Codex / Agent Skills: $HOME/.agents/skills/$SKILL_NAME -> $REPO_DIR"

# 2. Claude Code (~/.claude/skills)
mkdir -p "$HOME/.claude/skills"
ln -sfn "$REPO_DIR" "$HOME/.claude/skills/$SKILL_NAME"
echo "  [OK] Claude Code:          $HOME/.claude/skills/$SKILL_NAME -> $REPO_DIR"

echo ""
echo "Certifique-se de que as dependencias estao instaladas:"
echo "  cd \"$REPO_DIR\" && npm install"
echo ""
echo "Pronto! Agora o Codex e o Claude Code ja reconhecem a skill '$SKILL_NAME'."
