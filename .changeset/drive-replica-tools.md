---
"@foreverworks/mcp-google": minor
---

Six new read tools answer from a local replica of My Drive when `DRIVE_REPLICA_ROOT` names one: `drive_tree` lists a whole folder tree in one call, `drive_grep` searches the text of every file under a folder with a regular expression (stopped at a deadline if it runs away), `drive_read_many` reads the text of many files at once, `drive_pack` writes a folder or a list of files as one zip or tar with a `MANIFEST.json` of checksums, `drive_stat` gives size, checksums and state of many files, and `drive_replica_status` says how fresh the replica is. All six are `read`; `drive_pack` writes only into the downloads folder, like `download_file`. Without a replica each answers with a `config` error that names the variable.
