# Bucharest transit

Plan Bucharest metro, bus and tram journeys with real departures, transfers, exits and fares.

Free and open source, from [Forever Works](https://foreverworks.github.io/mcps/). It runs on your own computer, in Claude Code or Cursor, and [its documentation](https://foreverworks.github.io/mcps/servers/bucharest-transit/) walks you through setup, every tool, and what to do when something goes wrong.

## What you can ask

- "How do I get from Pipera to Tudor Arghezi right now, and how much is the ticket?"
- "I need to be at Universitate by 9:00 tomorrow, coming from Aeroport Băneasa. When do I leave?"
- "Is the 104 at Piața Unirii running late?"
- "Which exit at Piața Unirii has a lift?"
- "When is the last metro from Piața Victoriei tonight?"
- "How often does the 336 run on Saturday morning?"
- "Is anything disrupted on M4 today?"

## What it can change

All 7 of its tools only read, so it cannot change anything.

## Install

In Claude Code 2.1.275 or newer:

```
/plugin install foreverworks-bucharest-transit --marketplace foreverworks/mcps
```

This adds the repository's marketplace, `foreverworks-mcps`, and installs the plugin from it. In an older Claude Code, run `/plugin marketplace add foreverworks/mcps`, then `/plugin install foreverworks-bucharest-transit@foreverworks-mcps`.

## Settings

It needs no settings.

## How it runs

The plugin starts the server on your computer with `npx -y @foreverworks/mcp-bucharest-transit@0.1.1`: the published npm package, at the exact version this plugin was made for, on Node 22.19 or newer.
The server sends requests only to the services its documentation names, from your computer, so each service's own privacy policy covers what it receives.
Forever Works receives nothing: the server sends no telemetry and needs no account with us. The [privacy page](https://foreverworks.github.io/mcps/privacy/) says more.

## More

- [Documentation](https://foreverworks.github.io/mcps/servers/bucharest-transit/): setup, every tool, troubleshooting and limitations.
- [The server's README and source on GitHub](https://github.com/foreverworks/mcps/blob/main/servers/bucharest-transit/README.md).
- [Report a problem](https://github.com/foreverworks/mcps/issues).
- License: MIT, in [LICENSE](LICENSE).
