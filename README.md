# Google Photos Deduper (sem Google Takeout)

Ferramenta local em Node.js (`.js`) + **Skill para Codex e Claude Code** para **identificar, revisar visualmente, mover para a Lixeira e gerar relatório de ganho de espaço** de fotos e vídeos duplicados no Google Fotos — sem precisar baixar o Google Takeout e sem enviar suas fotos para nenhum servidor externo.

## Principais recursos
- **100% local e sem Google Takeout:** usa o Google Chrome real via `playwright-core` em um perfil persistente local (`.chrome-profile/`).
- **Detecção precisa de duplicatas (inclusive WhatsApp e cópias recomprimidas):** combina **dHash 128-bit** (gradiente horizontal + vertical), **assinatura de cor RGB 4×4**, proporção e separação entre fotos e vídeos (`sharp`).
- **Revisão visual paginada:** interface web local (`http://127.0.0.1:3456`) com presets (**Estrito**, **Balanceado**, **Agressivo**) e filtro de alta confiança (`≥ 97%`).
- **Limpeza em lotes resiliente:** suporta ordenação por data (`--order oldest`), lotes repetíveis (`--batch-size 1000 --batch-pause 90`), rotação automática de aba a cada 150 itens (evita crash de memória no Chrome), retomada automática via `data/deleted-log.json` e modo `--dry-run`.
- **Relatório de eficácia (antes vs. depois):** mede a cota de armazenamento antes e depois de esvaziar a Lixeira (`empty-trash --confirm-permanent`) e grava relatório em `logs/`.
- **Pronto como Skill para Codex e Claude Code:** inclui [SKILL.md](./SKILL.md) e [install-skill.sh](./install-skill.sh).

---

## Instalação

Pré-requisitos: **Node.js ≥ 20** e **Google Chrome** instalado.

```bash
git clone https://github.com/cerradolabsoficial/google-photos-deduper.git
cd google-photos-deduper
npm install
```

### Instalar como Skill no Codex e Claude Code

```bash
chmod +x install-skill.sh
./install-skill.sh
```

Isso cria os links simbólicos da skill em:
- `~/.agents/skills/google-photos-deduper` (Codex / Open Agent Skills)
- `~/.claude/skills/google-photos-deduper` (Claude Code)

---

## Fluxo de uso passo a passo

```bash
# 1. Varrer sua galeria (ou testar primeiro com --max 200)
npm run scan

# 2. Abrir a revisão visual em http://127.0.0.1:3456 e salvar a fila
npm run review

# 3. Simular a limpeza nos 5 primeiros itens (não apaga nada)
npm run clean:dry -- --limit 5

# 4. Mover para a Lixeira em lotes de 1.000 (mais antigos primeiro, pausa de 90s entre lotes)
npm run clean -- --order oldest --batch-size 1000 --batch-pause 90 --delay 900

# 5. (Opcional — somente quando quiser liberar espaço de imediato)
# Esvaziar a Lixeira do Google Fotos e gerar relatório antes/depois em logs/
npm run empty-trash -- --confirm-permanent --wait 120
```

Outros comandos úteis:

```bash
npm run status   # Resumo do índice, duplicatas, fila e itens já movidos
npm run report   # Gera relatório de eficácia em logs/ sem alterar a Lixeira
npm test         # Executa os testes unitários
```

## Privacidade e segurança
- **Nunca faça commit de `data/` ou `.chrome-profile/`** (já bloqueados no `.gitignore`).
- Os relatórios em `logs/` salvam apenas métricas agregadas (contagens, tempos e GB liberados), sem expor fotos ou links pessoais.
- O comando `clean` **nunca** clica em botões de exclusão permanente; apenas `empty-trash --confirm-permanent` esvazia a Lixeira mediante confirmação explícita.
