# CLAUDE.md

## Project Overview

Timeout_bot is a Discord bot (Node.js + discord.js) that randomly times out users when they send messages in a server. Documentation is in Korean.

## Tech Stack

- **Runtime:** Node.js >= 18
- **Framework:** discord.js v14
- **Config:** dotenv for environment variables

## Commands

```bash
# Install dependencies
npm install

# Run the bot
npm start

# Run with auto-reload (development)
npm run dev
```

## Project Structure

```
index.js          # Entry point (requires src/index.js)
src/index.js      # Main bot logic
.env              # Discord bot token (not committed)
```

## Configuration

- Copy `.env.example` to `.env` and set `DISCORD_TOKEN`
- Timeout probability and duration are constants in `src/index.js`

## Code Conventions

- No linter or formatter is configured
- Use `// eslint-disable-next-line no-console` before `console.log` calls
- Keep the codebase minimal — this is a single-purpose bot

## No Tests

There is no test framework. Manual testing only.
