# Romanian companies

Look up Romanian companies, the people who run them and every balance sheet since 2008.

Free and open source, from [Forever Works](https://foreverworks.github.io/mcps/). It runs on your own computer, in Claude Code or Cursor, and [its documentation](https://foreverworks.github.io/mcps/servers/romania-companies/) walks you through setup, every tool, and what to do when something goes wrong.

## What you can ask

- "Who are the administrators of the company with CUI 14399840, and is it
  still active?"
- "Show me the turnover, net result and employees of J40/372/2002 for every
  year since 2008, with the change from year to year."
- "Which companies does Ana Popescu administer, and are any of them struck
  off?"
- "Find active bakeries in Cluj-Napoca whose main activity is CAEN 1071."
- "Is RO12345674 registered for VAT today, and does it use VAT on
  collection? Check these ten suppliers too."
- "What is the CAEN code for software development, in the old and the new
  classification?"

Names can be typed without diacritics: "brutaria" finds BRUTĂRIA, "Brasov"
finds Brașov.

## What it can change

All 7 of its tools only read, so it cannot change anything.

## Install

In Claude Code 2.1.275 or newer:

```
/plugin install foreverworks-romania-companies --marketplace foreverworks/mcps
```

This adds the repository's marketplace, `foreverworks-mcps`, and installs the plugin from it. In an older Claude Code, run `/plugin marketplace add foreverworks/mcps`, then `/plugin install foreverworks-romania-companies@foreverworks-mcps`.

## Settings

It needs no settings.

## How it runs

The plugin starts the server on your computer with `npx -y @foreverworks/mcp-romania-companies@0.1.1`: the published npm package, at the exact version this plugin was made for, on Node 22.19 or newer.
The server sends requests only to the services its documentation names, from your computer, so each service's own privacy policy covers what it receives.
Forever Works receives nothing: the server sends no telemetry and needs no account with us. The [privacy page](https://foreverworks.github.io/mcps/privacy/) says more.

## More

- [Documentation](https://foreverworks.github.io/mcps/servers/romania-companies/): setup, every tool, troubleshooting and limitations.
- [The server's README and source on GitHub](https://github.com/foreverworks/mcps/blob/main/servers/romania-companies/README.md).
- [Report a problem](https://github.com/foreverworks/mcps/issues).
- License: MIT, in [LICENSE](LICENSE).
