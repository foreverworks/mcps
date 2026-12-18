# <img src="icons/icon.svg" width="36" height="36" alt="Bitwarden icon"> Bitwarden MCP server

Give your AI assistant a [Bitwarden](https://bitwarden.com) account of its own
to sign up and sign in with. It finds, creates and updates logins, generates
passwords and hands one out only to type it, computes 2FA codes, keeps other
secrets (an API token, a key file) in secure notes, moves items between an
organization's collections, renames items (secure notes too), puts a rotated secret in the note that held the old one, and checks passwords against Have I Been Pwned. It
is also a passkey authenticator: it registers passkeys and signs WebAuthn
sign-ins with them, stored the way Bitwarden's own apps store passkeys, so
either can use the other's. `create_login`, `update_login`, `create_note`,
`replace_note_field`, `move_item`, `create_passkey` and `import_passkeys` write; `delete_passkey`
removes one passkey from its login, and `delete_item` moves a login or note to the trash, where you
can restore it for 30 days; nothing deletes past the trash. Nothing exports
or changes settings, and no tool is `money`.

**You need** a Bitwarden account set aside for the agent, not your personal
vault (any plan: Premium is not needed), with its personal API key and master
password each in a file. Every call runs Bitwarden's CLI, so tools take
seconds, not milliseconds. The account is for the agent's own identities:
your own passkeys belong on your own devices.

## What you can ask

- "Create a login for example.com with the username bot@example.com and a
  32-character password without symbols."
- "Which logins do we have saved for example.com?"
- "What is the current 2FA code for the Example Shop login?"
- "Generate a new password for the Example Shop login, and keep the old one in
  case the site refuses the change."
- "Is the password of any of our Example Cloud logins in a known breach?"
- "Store the key in example-key.json as a secure note called 'Example Cloud
  deploy key'."
- "The Example Cloud deploy key was rotated: put the one in new-key.json in
  its note, in place of the old one."
- "Move the Example Shop login into the Shared collection."
- "Put 'TO DELETE: ' in front of the name of the 'Example Cloud deploy key'
  note, and add a line saying why."
- "Which passkeys does the vault hold for example.com?"
- "Import the passkeys in example-export.json, then delete the file."

## Install

<!-- install:begin -->
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Server-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect/mcp/install?name=bitwarden&inputs=%5B%7B%22type%22%3A%22promptString%22%2C%22id%22%3A%22bitwarden_client_id_file%22%2C%22description%22%3A%22Path%20of%20a%20file%20holding%20the%20account's%20API%20key%20client%20id.%22%7D%2C%7B%22type%22%3A%22promptString%22%2C%22id%22%3A%22bitwarden_client_secret_file%22%2C%22description%22%3A%22Path%20of%20a%20file%20holding%20the%20API%20key's%20client%20secret.%22%7D%2C%7B%22type%22%3A%22promptString%22%2C%22id%22%3A%22bitwarden_master_password_file%22%2C%22description%22%3A%22Path%20of%20a%20file%20holding%20the%20master%20password%20that%20unlocks%20the%20vault.%22%7D%2C%7B%22type%22%3A%22promptString%22%2C%22id%22%3A%22bitwarden_server%22%2C%22description%22%3A%22Optional.%20A%20self-hosted%20or%20EU%20server%2C%20e.g.%20https%3A%2F%2Fvault.bitwarden.eu.%20Leave%20empty%20for%20bitwarden.com.%22%7D%5D&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40foreverworks%2Fmcp-bitwarden%22%5D%2C%22env%22%3A%7B%22BITWARDEN_CLIENT_ID_FILE%22%3A%22%24%7Binput%3Abitwarden_client_id_file%7D%22%2C%22BITWARDEN_CLIENT_SECRET_FILE%22%3A%22%24%7Binput%3Abitwarden_client_secret_file%7D%22%2C%22BITWARDEN_MASTER_PASSWORD_FILE%22%3A%22%24%7Binput%3Abitwarden_master_password_file%7D%22%2C%22BITWARDEN_SERVER%22%3A%22%24%7Binput%3Abitwarden_server%7D%22%7D%7D) [![Install in Cursor](https://img.shields.io/badge/Cursor-Install_Server-000000?style=flat-square&logo=cursor&logoColor=white)](https://cursor.com/install-mcp?name=bitwarden&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBmb3JldmVyd29ya3MvbWNwLWJpdHdhcmRlbiJdLCJlbnYiOnsiQklUV0FSREVOX0NMSUVOVF9JRF9GSUxFIjoiJHtlbnY6QklUV0FSREVOX0NMSUVOVF9JRF9GSUxFfSIsIkJJVFdBUkRFTl9DTElFTlRfU0VDUkVUX0ZJTEUiOiIke2VudjpCSVRXQVJERU5fQ0xJRU5UX1NFQ1JFVF9GSUxFfSIsIkJJVFdBUkRFTl9NQVNURVJfUEFTU1dPUkRfRklMRSI6IiR7ZW52OkJJVFdBUkRFTl9NQVNURVJfUEFTU1dPUkRfRklMRX0iLCJCSVRXQVJERU5fU0VSVkVSIjoiJHtlbnY6QklUV0FSREVOX1NFUlZFUn0ifX0%3D) [![Download for Claude Desktop](https://img.shields.io/badge/Claude_Desktop-Download_Bundle-D97757?style=flat-square&logo=claude&logoColor=white)](https://github.com/foreverworks/mcps/releases/latest/download/mcp-bitwarden.mcpb)

With Claude Code:

```bash
claude mcp add bitwarden -e BITWARDEN_CLIENT_ID_FILE="<path to API key client id file>" -e BITWARDEN_CLIENT_SECRET_FILE="<path to API key client secret file>" -e BITWARDEN_MASTER_PASSWORD_FILE="<path to Master password file>" -- npx -y @foreverworks/mcp-bitwarden
```

Claude Desktop (Settings, Developer, Edit Config) and most other clients read the same command as JSON:

```json
{
  "mcpServers": {
    "bitwarden": {
      "command": "npx",
      "args": ["-y", "@foreverworks/mcp-bitwarden"],
      "env": {
        "BITWARDEN_CLIENT_ID_FILE": "<path to API key client id file>",
        "BITWARDEN_CLIENT_SECRET_FILE": "<path to API key client secret file>",
        "BITWARDEN_MASTER_PASSWORD_FILE": "<path to Master password file>"
      }
    }
  }
}
```

Each runs the published package on Node 22.19 or newer. VS Code and the Claude Desktop bundle ask for each setting as they add the server; leave an optional one empty. Cursor reads each from your environment instead (`${env:BITWARDEN_CLIENT_ID_FILE}` and so on), so set them before you start Cursor. The commands above set only what is required; [Configuration](#configuration) has the rest.

### From a clone

```bash
git clone https://github.com/foreverworks/mcps.git && cd mcps
npm ci && npm run build
claude mcp add bitwarden -e BITWARDEN_CLIENT_ID_FILE="<path to API key client id file>" -e BITWARDEN_CLIENT_SECRET_FILE="<path to API key client secret file>" -e BITWARDEN_MASTER_PASSWORD_FILE="<path to Master password file>" -- node "$PWD/servers/bitwarden/dist/index.js"
```

In a JSON configuration, the command is `node` and its one argument the full path of `servers/bitwarden/dist/index.js`. To share one running copy between several clients over HTTP, see [docs/deploying.md](../../docs/deploying.md).
<!-- install:end -->

The official CLI, `@bitwarden/cli` (pinned to 2026.10.1), is a dependency of
the package: `npx` and `npm ci` install it with the server, which runs it
under its own Node and never uses a `bw` on your PATH.

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `BITWARDEN_CLIENT_ID_FILE` | yes | File holding the API key's `client_id` (`BITWARDEN_CLIENT_ID` for a local run). |
| `BITWARDEN_CLIENT_SECRET_FILE` | yes | File holding the API key's `client_secret` (`BITWARDEN_CLIENT_SECRET` for a local run). |
| `BITWARDEN_MASTER_PASSWORD_FILE` | yes | File holding the master password, which unlocks the vault (`BITWARDEN_MASTER_PASSWORD` for a local run). |
| `BITWARDEN_SERVER` | no | A self-hosted or EU server, e.g. `https://vault.bitwarden.eu`. Unset is bitwarden.com. |
| `BITWARDEN_DEFAULT_COLLECTION` | no | The collection a new login or note goes in when the call names none, by name or id. Unset, or naming no collection the account has: the account's own vault, outside any collection. |
| `BITWARDEN_STATE_DIR` | no | The CLI's data folder (its `data.json`), created 0700; the default is in [docs/configuration.md](../../docs/configuration.md). |
| `NODE_EXTRA_CA_CERTS` | no | For a self-hosted server whose certificate your own authority signed: that authority's certificate (PEM). The server hands it to the CLI, which talks to a server over HTTPS only. |

`BITWARDEN_CLIENT_ID`, `BITWARDEN_CLIENT_SECRET` and
`BITWARDEN_MASTER_PASSWORD` are read only when their `_FILE` twin is unset.
Prefer the files: a variable is visible to every process of the same user. A
named file that is missing or empty is a `config` error, never a fallback to
the variable. Without the secrets the server still starts and lists its
tools, and each call answers a `config` error naming what is missing.

`password_file`, a note field's `file` and the export `import_passkeys` takes
are read from `MCP_FILE_ROOTS`; that
and the other variables every server shares are in
[docs/configuration.md](../../docs/configuration.md).

### Getting the API key and master password

1. Create a Bitwarden account for the agent, on any plan, with a strong
   master password. Keep a copy where a person can recover it.
2. In the web vault, open Settings, Security, Keys, and choose View API key.
3. Write the `client_id` (it looks like `user.<uuid>`) to the first file, the
   `client_secret` to the second, and the master password to the third, each
   readable by the server's user only.
4. Optionally, create a free organization with a collection for the agent's
   logins, set `BITWARDEN_DEFAULT_COLLECTION` to it, and invite your own
   account. You then see what the agent saves, and can lend it a login by
   putting it in a second collection.

## First run

1. Ask your assistant to run Bitwarden's `health` check. It answers with the
   account's email, the server, the last sync, how many logins the vault
   holds, and the organizations and collections it can file into. The first
   call after a start logs in, unlocks and syncs, so it is the slowest. A
   refused API key or master password shows up here as `auth`.
2. To sign up somewhere, the assistant calls `create_login` first, so the
   password is stored before the site sees it, then `get_password` to type it.
3. Passkeys need a program in the browser's place: whatever handles the
   site's WebAuthn request (a browser extension, an automation driver) builds
   the client data, checks the site's RP ID against the page's origin, and
   calls `create_passkey` or `assert_passkey` with the client data's hash.
   The answer is what a browser hands back to the page.

## Tools

**read** changes nothing in the vault; **write** adds an item or changes one.
Two tools remove something: `delete_passkey` takes one passkey from a login
that stays, and `delete_item` moves an item to Bitwarden's trash, never further.

### Logins and notes

| Tool | Access | What it does |
|---|---|---|
| `health` | read | Unlocked, as whom, last sync, organizations and collections. |
| `find_logins` | read | Search logins and secure notes by words, or logins by site URL; ids and usernames, never secrets. |
| `get_login` | read | One login or secure note without its password or authenticator key: notes included, hidden custom fields by name only. |
| `get_password` | read | The password, for typing into the site; with `previous`, the one it replaced. |
| `get_field` | read | One custom field's value, hidden ones included, from a login or a secure note: a licence key or a token, for typing or piping; with `previous`, the value a hidden field held before. |
| `totp` | read | The current 2FA code and how many seconds it stays valid, computed here. |
| `check_exposed` | read | Whether a login's password is in Have I Been Pwned's breach list, and how often; only five characters of its SHA-1 leave the server. |
| `sync` | read | Pull the vault now. Every read already syncs first when the last sync is older than 30 seconds. |
| `create_login` | write | A new login; the password is generated here (24 characters with symbols, by default) unless given, typed or from a file. |
| `update_login` | write | Change what is named: `rotate_password` generates a new password, `append_notes` adds to the notes, `replace_totp` allows replacing a different key. A secure note takes a new `name`, `notes` or `append_notes` (its custom fields stay as they are: `replace_note_field` changes one) and refuses the login-only arguments. |
| `create_note` | write | A new secure note for secrets that are not a login, each in a hidden field, typed or read whole from a file; the result gives lengths and a file's SHA-256, never a value. |
| `replace_note_field` | write | A new value for one field of an existing secure note, typed or from a file, the rest of the note as it was; the result gives the stored value's length and SHA-256, never the value. The value a hidden field held before stays readable (`get_field` with `previous`). |
| `move_item` | write | Put a login or secure note in exactly one collection of its own organization, by name or id; the result gives its collections before and after. |
| `delete_item` | write | Move a login or secure note of an organization collection to the trash, where a person can restore it for 30 days; never a permanent delete. |

### Passkeys

| Tool | Access | What it does |
|---|---|---|
| `list_passkeys` | read | Every passkey with its site, account, credential id, counter, login and collections, and whether a person shared it with this account; never a key. |
| `assert_passkey` | read | Sign a WebAuthn sign-in for a site with the vault's passkey: authenticator data and an ES256 signature over it and the client data's hash. Several candidates are answered as `several`, for the caller to pick one. |
| `create_passkey` | write | Register a new passkey: an ES256 key pair made here, the private key stored in a login, the answer an attestation of format none with the public key. |
| `import_passkeys` | write | Import the logins that carry passkeys from a Bitwarden JSON export (not encrypted) or one exported item, skipping passkeys the vault already holds. |
| `delete_passkey` | write | Remove one passkey from its login; the login and its password stay. |

`get_password`, `get_field` and `totp` return a secret and are still `read`:
the account holds the agent's own logins, made for it to use without asking
(`src/mcp/policy.ts`). What they return is for typing or piping where it goes,
never for a file, a commit, a message or a reply. Keep your own passwords in a
vault this account cannot reach, and lend it one through a shared collection.
`assert_passkey` is `read` on the same terms: it hands out a signature, as
`get_password` hands out a password, and writes only a counter that is already
above 0. No tool returns a passkey's private key.

## Troubleshooting

**`config`.** A secret is missing, or its file is missing or empty. Set
`BITWARDEN_CLIENT_ID_FILE`, `BITWARDEN_CLIENT_SECRET_FILE` and
`BITWARDEN_MASTER_PASSWORD_FILE` as [Configuration](#configuration) says.

**`auth`: "bw login --apikey: ..." or "bw unlock: ...".** Bitwarden refused the
API key or the master password. If either changed in the web vault, update the
file the server reads it from.

**`not_found`.** No item has that id. `find_logins` lists what exists, with the
ids the other tools take.

**`input`.** The arguments cannot become a request, and nothing was sent; the
message says why. Most often: a login that already has a different
authenticator key (pass `replace_totp: true`, and the old key is kept), a
Steam key (not standard TOTP), a collection the account does not have
(`health` lists them), a login-only argument (a password, a URL, an
authenticator key) on a secure note, or a `move_item` that would take an item out of its organization or out of the
account's own vault (the message says what to do instead).

**`cli`.** The CLI ran and said no: a network failure, a refused edit, or a
call past 90 seconds. Retry once; if it persists, run `health` and read the
server's log. If `create_note` failed without saying whether the note was
saved, look for it with `find_logins` before trying again.

**`outcome_unknown`.** `replace_note_field` sent its edit, and what Bitwarden
holds now is not certain: the CLI failed midway, or the note could not be read
back as expected. Read the note before trying again: `sync`, then
`get_field` says which value it holds, and with `previous: true` the one before.

**`unavailable`.** Have I Been Pwned could not be read, and the vault was not
changed. Retry in a minute; a deployment that limits its hosts must allow
`api.pwnedpasswords.com`.

**`no_credential`.** No passkey in the vault can answer that sign-in: none
for the RP ID, none the site's allow list names, or none discoverable when the
request names no passkey. `list_passkeys` shows what the vault holds.

**`several`.** More than one passkey can answer a request that names none.
The error's `candidates` lists them, without keys; call again with
`credential_id` set to the account you mean.

**`excluded`.** The site's exclude list names a passkey the vault holds: it
already has one from this vault for the account. Sign in with it instead.

**`unsupported`.** The site accepts no ES256 key, which is the only kind this
vault makes (as Bitwarden's apps), or a stored passkey's key cannot sign.

**`cli`: "Insecure URL not allowed. All URLs must use HTTPS."** The CLI talks
to a server over HTTPS only. Serve a self-hosted Bitwarden or Vaultwarden over
HTTPS; if your own authority signed its certificate, set `NODE_EXTRA_CA_CERTS`.

**`BITWARDEN_SERVER` seems ignored.** It applies when the CLI first logs in,
and a state folder logged in to another server keeps that one. Start from an
empty `BITWARDEN_STATE_DIR` to switch.

## How it works

**The CLI.** Calls run the official CLI one at a time, because each run
reads and writes its single `data.json`. The process keeps only the session
key from `bw unlock`; after a restart, the next call logs in and unlocks
again. Calls that arrive while there is no key share that one unlock: every
`bw unlock` stores the vault's key under a new session key and the one before
stops opening it, so two unlocks at once would leave one call holding a stale key.
Secrets reach the CLI through its environment or stdin, never its
arguments, which every local user can read. As a child process, the CLI is not
covered by `MCP_EGRESS_ALLOW` ([docs/configuration.md](../../docs/configuration.md)).

**2FA codes** are computed in `src/domain/totp.ts`, because Bitwarden reserves
`bw get totp` for Premium. A new key is checked strictly (base32, at least 16
characters) and stored before you confirm 2FA on the site, and the result
carries the current code computed from the stored key: if the site accepts
it, the key was stored exactly. A different key already on the login is
replaced only with `replace_totp`, and kept in a hidden field
(`totp replaced <date>`), so a mistaken replacement never locks the account.

**Passwords going in.** A generated password never passes through the model:
`create_login` stores it and returns none, and `get_password` hands it out to
type into the site. An existing password goes in as `password`, or as
`password_file` (by path inside `MCP_FILE_ROOTS`, or as `content_base64` with
its `sha256` from a script), so a long key is never retyped; the result gives
`passwordLength`, never the password. Generated passwords are 12 to 128
characters.

**Other secrets.** `create_note` keeps each in a custom field of a secure
note, hidden unless the call says otherwise. A field read from a file is taken
whole and exactly (every line, a final line ending and a byte-order mark
kept), and what the vault stored is read back and compared with what was
sent; compare the SHA-256 and size in the result with the source before you
delete it. Bitwarden refuses a field over 5,000 characters and a note's text
over 10,000 once encrypted, which is 3,695 and 7,439 bytes of plain UTF-8
(`src/domain/note.ts`). A service account's JSON key or a 4,096-bit PEM key
fits; a longer value or a binary file is refused before anything is sent
(encode it first, `base64 -w0`). The note's plain `notes` say what the secret
is and where it is used, since `get_login` shows them to anyone.

**Replacing a secret in a note.** `replace_note_field` syncs, changes one
field's value in the note as Bitwarden holds it, syncs again and reads the note
back, so the length and SHA-256 it answers are of the stored value, and a
change anywhere else on the note is an error. Bitwarden's clients keep a hidden
field's replaced value in the item's history, as they do a login's password
(the last five of the item); the answer's `previousKept` says it is there, and
`get_field` with `previous: true` reads it, should the new secret be refused
where it is used. Two values are gone for good: the one a plain text field
held, and the oldest of the history once a sixth is replaced. An entry holds
the field's name and value together under the same 5,000 characters, so a field
whose present value leaves no room for its name is not replaced: that is
refused before anything is sent.

**Nothing is lost by an edit.** A rotated password is stored at once, so it
survives a session that ends before the site is updated, and the one it
replaced stays in Bitwarden's password history: `get_password` with
`previous: true` reads it, should the site refuse the new one. `append_notes`
adds a line to the notes (recovery codes, answers) where `notes` replaces
them.

**Moving between collections.** `move_item` replaces an item's collections
with the one named, through `bw edit item-collections`. An item already in
exactly that collection is answered as it is, and nothing is sent, so the call
is safe to repeat. After a move the server syncs and reads the item back, and
the answer is what Bitwarden holds rather than what the CLI printed. A move
stays inside the item's own organization: see [Limitations](#limitations).

**Deleting goes to the trash.** When a secret must stop being handed out (a
token you revoked, a key that now lives somewhere else), `delete_item` moves
its login or note to Bitwarden's trash through `bw delete item`, never with
`--permanent`. Bitwarden keeps it there for 30 days, so a mistake is one click
in the web vault's Trash to undo, and empties it after that. Only items in the
organization's collections can go: an item in the account's own vault is
refused. After the delete the server syncs and lists the vault again, and an
item already in the trash is answered as it is, so the call is safe to repeat.

**Passkeys.** The vault answers WebAuthn as an authenticator does: it gets
the RP ID, the client data's hash and the credential ids a site named, never
the page, and answers authenticator data and a signature, or an attestation
object. The program in the browser's place builds the client data, checks the
RP ID against the page's origin and assembles the credential a page receives.
Everything about the stored form and the answers follows Bitwarden's own
authenticator, so a passkey made here signs in Bitwarden's apps and one they
made signs here. Bitwarden documents what a person sees: a login keeps
[one passkey](https://bitwarden.com/help/storing-passkeys/#save-and-autofill-passkeys-with-bitwarden),
and passkeys travel in its
[JSON exports](https://bitwarden.com/help/storing-passkeys/#export-and-import-passkeys).
The fields are in its source, bitwarden/clients at the tag
`cli-v2026.10.0` (commit `b449ac1d255784380d75ef026343198891286be7`):
`libs/common/src/platform/services/fido2/fido2-authenticator.service.ts`,
`credential-id-utils.ts`, `guid-utils.ts` and
`libs/common/src/models/export/fido2-credential.export.ts`. In short:

- A passkey lives in a login's `fido2Credentials`, one per login, with
  `keyType` `public-key`, `keyAlgorithm` `ECDSA`, `keyCurve` `P-256`, and
  `keyValue` the private key as PKCS#8 in base64url. The CLI's JSON writes
  `counter` and `discoverable` as text (`"0"`, `"true"`); a JSON boolean would
  be stored as false.
- The credential id is a random GUID, and a site knows it by the GUID's 16
  bytes; an id from another provider is stored as `b64.` and its base64url.
- The AAGUID is Bitwarden's, `d548826e-79b4-db40-a3d8-11116f7e8349`, since the
  passkey lives in a Bitwarden vault. The flags say user present, backup
  eligible and backed up, and user verified only when the caller says so.
- The counter starts at 0, and a 0 is never advanced, so signing with a
  passkey made here or in Bitwarden's apps writes nothing to the vault. A
  passkey imported with a counter above 0 is advanced and stored, from a
  fresh sync, before it signs.
- A new passkey goes into the login named by `item_id`, else into the one
  login saved for that site with that username and no passkey, so an
  identity's password, 2FA key and passkey stay one item, else into a new
  login.

`bw edit item` replaces a login with what it is given, so an edit that left
`fido2Credentials` out would drop the passkey: every edit here starts from the
item as read, and `scripts/integration.ts` proves that `create_login`,
`update_login` and the passkey tools keep passkeys through the pinned CLI. It
runs the built server against a throwaway account on a local Vaultwarden and
checks every registration and signature with an independent verifier
(`@simplewebauthn/server`); its header says how to run it.

**Breached passwords.** `check_exposed` uses Have I Been Pwned's keyless
range API: the first five hex characters of the password's SHA-1 go out, and
the answer (every hash suffix in that range with its count, padded with
decoys) is searched here. The password, its full hash and the suffix never
leave the server. This is the one request the server makes itself.

`npx tsx scripts/smoke.ts` drives the built server against a real account,
read-only unless given `--write`, which creates a login and a secure note
named "mcp smoke test" and "mcp smoke test note". Nothing here deletes them,
so remove them in the web vault afterwards.

## Limitations

- **No export, no settings, no attachments, no Sends, and no delete but one
  passkey's**: only what an agent needs to sign up and sign in, and nothing
  else that loses data.
- **Passkeys are ES256 only**, as in Bitwarden's apps, with an attestation of
  format none. No extension (PRF, large blobs) is answered: the program in the
  browser's place answers `credProps` itself, from `discoverable`.
- **The import reads Bitwarden's JSON export** (not encrypted) or one exported
  item. The FIDO Alliance's Credential Exchange Format is not read yet.
- **Moves stay inside an organization.** Bitwarden encrypts an
  organization's items with that organization's key, so moving an item out
  of the account's own vault hands it to the organization, and Bitwarden has
  no move from one organization to another. `move_item` refuses both and says
  what to do in the web vault instead.
- **Logins and secure notes only**; cards and identities are not read. A
  secure note can be renamed, its notes replaced or added to and the value of
  one of its fields replaced; adding, renaming or removing a field, and a
  login's custom fields, are for the web vault.
- **Steam's authenticator codes** are not standard TOTP and are refused.
- **Seconds, not milliseconds.** Every call waits for the CLI: the first after
  a start logs in, unlocks and syncs, and a tool that runs it several times
  takes several seconds.

## Other servers for Bitwarden

Searched 2026-10-15. Bitwarden publishes a server and a separate protocol;
one community server stands out:

- **`@bitwarden/mcp-server`**, Bitwarden's own: stdio only, and by its own
  warning never to be hosted. It unlocks the vault from a session key in an
  environment variable, or through a native password dialog that refuses to
  run headless. It administers the whole vault and organisation, deleting
  items, Sends, attachments and device approvals included, and hands secrets
  to the model: `get` returns an item or its password as text, `generate` the
  new password, and `create_item` takes the password as an argument.
- **Bitwarden's Agent Access**, an early-preview protocol and CLI, not an MCP
  server: it fetches one credential at a time from a paired vault and can
  inject it into a process's environment, unseen by the model, but cannot
  create or update logins.
- **`@icoretech/warden-mcp`** on npm, the most active community server: stdio
  or HTTP, the API key and master password in environment variables (or each
  HTTP request's headers), no authentication of its own. It redacts secrets
  unless a call asks for `reveal`, and can always redact, stronger than this
  one on reads; but a generated password must be revealed to be stored, and
  its 2FA codes come from the CLI, which on bitwarden.com needs Premium.

This one is the narrow surface an agent needs to sign up and sign in.
`create_login` and `rotate_password` generate and store a password without
returning it, so it never passes through the model on the way in; only
`get_password`, `get_field` and `totp` return a secret, for typing. Its 2FA
codes work on a free account, and a new authenticator key is checked, stored
and proven by the current code. It is also a WebAuthn authenticator whose
private keys never leave it. Nothing exports, the one delete is a single
passkey's, and it runs over HTTP as its own service, unlocking itself from
secrets held in files.
