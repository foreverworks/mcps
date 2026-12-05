# @foreverworks/mcp-google

## 0.3.0

### Minor Changes

- b68308c: Six new read tools answer from a local replica of My Drive when `DRIVE_REPLICA_ROOT` names one: `drive_tree` lists a whole folder tree in one call, `drive_grep` searches the text of every file under a folder with a regular expression (stopped at a deadline if it runs away), `drive_read_many` reads the text of many files at once, `drive_pack` writes a folder or a list of files as one zip or tar with a `MANIFEST.json` of checksums, `drive_stat` gives size, checksums and state of many files, and `drive_replica_status` says how fresh the replica is. All six are `read`; `drive_pack` writes only into the downloads folder, like `download_file`. Without a replica each answers with a `config` error that names the variable.

## 0.2.2

### Patch Changes

- Updated dependencies [d672e23]
- Updated dependencies [8f76786]
- Updated dependencies [ca27413]
- Updated dependencies [e68c576]
- Updated dependencies [6f9174c]
- Updated dependencies [579dbca]
  - @foreverworks/mcp-kit@0.4.0

## 0.2.1

### Patch Changes

- c132159: The server's instructions, which your client hands the model at the start of every session, are about half as long, so every session costs less. They now say what the server reaches, the tool to start with, the flows that run across tools, and what the model must know before its first call (what spends money, sends, publishes or acts on something in a home, and what to do when a sign-in is needed). What a tool's own description already says is left to it. Nothing a tool does changes.
  
  porkbun: the vendor's paragraph on publishing a site is now one sentence, and `deploy_site`'s description carries its checks, adding that `list_hosting_files` shows what is already there before an upload replaces it.
- Updated dependencies [75ea94a]
- Updated dependencies [0834240]
- Updated dependencies [64969a3]
- Updated dependencies [4ef1bf8]
- Updated dependencies [7b93f2f]
- Updated dependencies [27f0094]
  - @foreverworks/mcp-kit@0.3.0

## 0.2.0

### Minor Changes

- 5adbf90: `npx -y @foreverworks/mcp-google setup` sets the server up from nothing, in a terminal. It asks which products and accounts to connect, creates the Google Cloud project and enables its APIs through gcloud when gcloud is signed in (otherwise it opens one console link that enables them all), opens each Google Auth Platform page with what to choose and the exact scopes to add, picks up the client file you download and keeps it readable only by you, and runs each approval in your browser with Google's redirect received on `127.0.0.1`. Each account's address is learned from its first approval. At the end it prints the command that adds the server to your client.
  
  The server now needs no variables: `claude mcp add google -- npx -y @foreverworks/mcp-google` is the whole install line. Without `GOOGLE_OAUTH_CLIENT_FILE` it uses the client setup saved in its state directory; without `GMAIL_MODIFY_ACCOUNTS` every `gmail/<label>/credentials.json` there is a mailbox, found on each call like the other products' grants; without `GMAIL_ADDRESSES` each account's address is the one its grant recorded. A variable that is set still wins, so a configuration that lists its paths works as before. `health` has a `config` section, and `--health` with no product starts with `CONFIG:` lines, saying where the state directory, the OAuth client, the mailboxes and each account's address came from. The VS Code and Claude Desktop installs no longer ask for those three settings.
  
  `--health` passes a product nobody has set up yet, saying so, as it already did for Tasks, contacts and Meet: Gmail, Calendar, Drive and Docs, Sheets and Slides no longer fail it just for having no grant, so a server set up for some products checks clean. A grant that exists and does not work still fails it.

### Patch Changes

- Updated dependencies [2cf1e19]
  - @foreverworks/mcp-kit@0.2.1

## 0.1.1

### Patch Changes

- Updated dependencies [2447a0d]
- Updated dependencies [db52a0b]
  - @foreverworks/mcp-kit@0.2.0

## 0.1.0

The first release. Several Google accounts through one server: Gmail, Calendar, a Drive, Docs, Sheets and Slides (as simple operations and through their full APIs, every batch checked against Google's own schema), comments, sharing and revisions on any file, Google Tasks, contacts with a Workspace directory, and what Meet recorded of a meeting. Reads that make sense across accounts read all of them; every write names its account.

Its `write` tools change mail, calendars, files and tasks: drafts and labels, events and invitations, files and their sharing, documents, rows and slides. Some of them reach other people, and their descriptions ask for your explicit go before each: `send_message`, `send_draft`, `reply` and `forward` when they send, and `share_file`. Nothing here moves money: no tool is `money`.

`GOOGLE_TOOLSETS` loads only the products a client needs (`gmail,calendar`, say), so it is handed those tools and not all 115; unset, it serves every one.

It speaks MCP protocol revisions 2026-07-28 and 2025-11-25, over stdio and loopback HTTP, and lists the same tools to both. `begin_consent` offers the sign-in page through your client where the client supports URL elicitation, and puts the link in the result where it does not.
