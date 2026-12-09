# daily-briefing

Alfred, a serverless Telegram news butler that runs on GitHub Actions.

> Work in progress (phase 1: skeleton). Full README coming in a later phase.

## Try it

1. Create a Telegram bot with [@BotFather](https://t.me/BotFather) and get your chat id.
2. Add the repository secrets `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
3. Go to **Actions → Hola de Alfred → Run workflow**.

Locally (Node 22+):

```sh
npm test
TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... npm run hello
```

## Layout

```
config/    example profile and sources (your real ones live in a private repo)
src/       engine (Telegram client for now)
scripts/   entry points run by the workflows
test/      node:test unit tests
```
