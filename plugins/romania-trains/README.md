# Romanian trains

Find Romanian passenger trains of every operator, plan journeys with changes, and see live delays.

Free and open source, from [Forever Works](https://foreverworks.github.io/mcps/). It runs on your own computer, in Claude Code or Cursor, and [its documentation](https://foreverworks.github.io/mcps/servers/romania-trains/) walks you through setup, every tool, and what to do when something goes wrong.

## What you can ask

- "How do I get from București Nord to Sibiu on 15 December, leaving after 6
  in the morning? I don't mind one change."
- "What trains leave Brașov for anywhere this evening, and which company runs
  each?"
- "Is there a direct train from Timișoara to Arad on Sunday morning?"
- "Which days does IR 1621 run in January, and when does it reach Sibiu?"
- "How late is train 1663 right now, and where is it?"
- "Which train companies run passenger trains in Romania?"

Station names can be typed without diacritics: "Brasov", "Iasi" and "Ploiesti
Vest" are found as Brașov, Iași and Ploiești Vest.

## What it can change

All 7 of its tools only read, so it cannot change anything.

## Install

In Claude Code 2.1.275 or newer:

```
/plugin install foreverworks-romania-trains --marketplace foreverworks/mcps
```

This adds the repository's marketplace, `foreverworks-mcps`, and installs the plugin from it. In an older Claude Code, run `/plugin marketplace add foreverworks/mcps`, then `/plugin install foreverworks-romania-trains@foreverworks-mcps`.

## Settings

It needs no settings.

## How it runs

The plugin starts the server on your computer with `npx -y @foreverworks/mcp-romania-trains@0.1.0`: the published npm package, at the exact version this plugin was made for, on Node 22.19 or newer.
The server sends requests only to the services its documentation names, from your computer, so each service's own privacy policy covers what it receives.
Forever Works receives nothing: the server sends no telemetry and needs no account with us. The [privacy page](https://foreverworks.github.io/mcps/privacy/) says more.

## More

- [Documentation](https://foreverworks.github.io/mcps/servers/romania-trains/): setup, every tool, troubleshooting and limitations.
- [The server's README and source on GitHub](https://github.com/foreverworks/mcps/blob/main/servers/romania-trains/README.md).
- [Report a problem](https://github.com/foreverworks/mcps/issues).
- License: MIT, in [LICENSE](LICENSE).
