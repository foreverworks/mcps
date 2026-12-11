# Romanian legislation

Read Romanian laws and codes as in force today or on any earlier date, article by article.

Free and open source, from [Forever Works](https://foreverworks.github.io/mcps/). It runs on your own computer, in Claude Code or Cursor, and [its documentation](https://foreverworks.github.io/mcps/servers/legislatie/) walks you through setup, every tool, and what to do when something goes wrong.

## What you can ask

- "What does article 291 of the Codul fiscal say, and how was it amended?"
- "Show me article 291 of the Codul fiscal as it read on 1 January 2023."
- "Which articles of the Codul civil talk about prescripția extinctivă?"
- "Give me the outline of the Codul fiscal: its titles, and where each starts."
- "Find Law 227/2015 and tell me which versions of it the portal has."
- "Search the laws on personal data protection and read the first article of the main one."
- "What do the Normele metodologice say about art. 25 of the Codul fiscal?" (points 13 and the others that apply it)
- "Read point 13 of title II of the norms, and annex 6 to them."
- "Export the whole Codul fiscal, article by article, so I can index it."

## What it can change

All 9 of its tools only read, so it cannot change anything.

## Install

In Claude Code 2.1.275 or newer:

```
/plugin install foreverworks-legislatie --marketplace foreverworks/mcps
```

This adds the repository's marketplace, `foreverworks-mcps`, and installs the plugin from it. In an older Claude Code, run `/plugin marketplace add foreverworks/mcps`, then `/plugin install foreverworks-legislatie@foreverworks-mcps`.

## Settings

It needs no settings.

## How it runs

The plugin starts the server on your computer with `npx -y @foreverworks/mcp-legislatie@0.1.0`: the published npm package, at the exact version this plugin was made for, on Node 22.19 or newer.
The server sends requests only to the services its documentation names, from your computer, so each service's own privacy policy covers what it receives.
Forever Works receives nothing: the server sends no telemetry and needs no account with us. The [privacy page](https://foreverworks.github.io/mcps/privacy/) says more.

## More

- [Documentation](https://foreverworks.github.io/mcps/servers/legislatie/): setup, every tool, troubleshooting and limitations.
- [The server's README and source on GitHub](https://github.com/foreverworks/mcps/blob/main/servers/legislatie/README.md).
- [Report a problem](https://github.com/foreverworks/mcps/issues).
- License: MIT, in [LICENSE](LICENSE).
