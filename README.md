# daily-briefing

Alfred, a serverless Telegram news butler that runs on GitHub Actions.

> Work in progress. Full README coming in a later phase.

## How it runs

- **This repo (public)**: the engine, example config and the workflows. Actions minutes are free here.
- **A private data repo** (`alfred-data`): the real profile and sources, and the state (what was already sent).
  It has no workflows; the workflows here check it out with a deploy key. Logs only print counts.

Workflows:

| Workflow | When | What |
|---|---|---|
| Noticiero | daily (13:00 Madrid) and by hand | builds and sends the briefing; by hand, `preview` does not touch the state |
| Comprobar fuentes | by hand and on PRs touching sources | checks every source responds |
| Hola de Alfred | by hand | sends a test "hola" |
| CI | push and PRs | `npm test` |

## Setup

1. Create a Telegram bot with [@BotFather](https://t.me/BotFather) and get your chat id.
2. Create an empty private repo for the data and copy `config/*.example.yaml` there as
   `config/profile.yaml` and `config/sources.yaml`.
3. Give the workflows access to it, one of two ways:
   - Deploy key (tied to the data repo, never expires): `ssh-keygen -t ed25519 -C alfred-data -f alfred-data`
     (empty passphrase). Add `alfred-data.pub` to the data repo as a deploy key **with write access**,
     and the private key as the secret `ALFRED_DATA_KEY` here. Then delete both files.
   - Or, from the browser only: a fine-grained personal access token with access to the data repo
     alone and *Contents: Read and write*, saved here as the secret `ALFRED_DATA_TOKEN`.
4. Secrets here: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `GEMINI_API_KEY`, optionally `GROQ_API_KEY`
   and `FOOTBALL_DATA_TOKEN`.

Locally (Node 22+):

```sh
npm test
node scripts/briefing.js --dry-run     # writes out/briefing.html, sends nothing
```

## Layout

```
config/    example profile and sources
src/       engine: sources, pipeline (filter, score, select, compose), LLM client, state
scripts/   entry points run by the workflows
test/      node:test unit tests
```
