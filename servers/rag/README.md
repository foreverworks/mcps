# <img src="icons/icon.svg" width="36" height="36" alt="Local RAG icon"> Local RAG MCP server

Let your AI assistant search your own documents and quote what they say:
contracts, scanned letters, manuals, notes. It indexes files into a Postgres
database with pgvector, finds the passages that answer a question (in any
language the models read, worded differently from the text), and hands them
back with the file and page or heading they came from. It also finds the
documents that say nearly the same thing as one you name, so duplicates can be
merged and related notes found. Embeddings and
reranking run on servers you host, so documents and questions stay on your
machine. For a corpus too large to embed on a CPU, a collection can be
indexed at Cloudflare Workers AI instead, which runs the same model; its
documents' text then goes to Cloudflare, and questions are still embedded on
your machine. With no machine to spare for the models at all, it can also run
on [Workers AI alone](#workers-ai-alone): no embedding or rerank server to
host, and every embedding and rerank done at Cloudflare.

**You need** Postgres with the [pgvector](https://github.com/pgvector/pgvector)
extension, two [text-embeddings-inference](https://github.com/huggingface/text-embeddings-inference)
servers (one with an embedding model, one with a reranker; or a Cloudflare
account instead of both, see [Workers AI alone](#workers-ai-alone)), and for anything
beyond plain text: poppler's `pdftotext`, `ocrmypdf` and `tesseract` with the
languages you need, and `pandoc`.

## What you can ask

- "Index the scanned contracts in contracts/ in Romanian, then tell me who
  pays for major repairs in the 2019 lease, with the page."
- "Which of my manuals say how to descale the coffee machine? Quote the steps."
- "Search the board minutes for every decision about the office move, and read
  me the paragraphs around the first one."
- "Index notes/ again; only the files I changed this week should be read."
- "Which notes in my notes collection say nearly the same thing as
  notes/pricing.md? List the ones I could merge, with how alike they are."
- "Before I write a new page on onboarding, show me the documents already
  closest to the old onboarding guide."
- "Remove the drafts folder from the index."
- "How long after the last edit to my shared notes did the index catch up?"
- "Make a collection for the court archive indexed at Cloudflare, index it,
  and tell me what it cost."

## Install

<!-- install:begin -->
> [!NOTE]
> Local RAG is one of this repository's [extras](../../README.md#extras), which run from a clone and are not published to npm, the MCP Registry or as desktop bundles. Run it on Node 22.19 or newer.

With Claude Code:

```bash
git clone https://github.com/foreverworks/mcps.git && cd mcps
npm ci && npm run build
claude mcp add rag -e RAG_DATABASE_URL="<Database URL>" -e RAG_EMBED_URL="<Embedding server>" -e RAG_RERANK_URL="<Rerank server>" -- node "$PWD/servers/rag/dist/index.js"
```

Claude Desktop (Settings, Developer, Edit Config) and most other clients read the same command as JSON, with the full path of `servers/rag/dist/index.js` in your clone:

```json
{
  "mcpServers": {
    "rag": {
      "command": "node",
      "args": ["<path to the clone>/servers/rag/dist/index.js"],
      "env": {
        "RAG_DATABASE_URL": "<Database URL>",
        "RAG_EMBED_URL": "<Embedding server>",
        "RAG_RERANK_URL": "<Rerank server>"
      }
    }
  }
}
```

The commands above set only what is required; [Configuration](#configuration) has the rest. To share one running copy between several clients over HTTP, see [docs/deploying.md](../../docs/deploying.md).
<!-- install:end -->

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `RAG_DATABASE_URL` | yes | `postgresql://user@host:port/database` of a database where the `vector` extension exists (or that the user may create). The password may be left out and given by the next variable. |
| `RAG_DATABASE_PASSWORD_FILE` | no | File holding the database password. For a local run, `RAG_DATABASE_PASSWORD` may hold it instead. |
| `RAG_EMBED_URL` | yes, unless `RAG_EMBED_MODELS` names a model or the server runs on [Workers AI alone](#workers-ai-alone) | Base URL of a text-embeddings-inference server with an embedding model, such as `http://127.0.0.1:8530`: the default model. Leave it and `RAG_EMBED_MODELS` unset, with the Cloudflare account and token set, to embed everything at Workers AI. |
| `RAG_EMBED_NAME` | no | The name of that model, which `create_collection` and `health` use. Default `default`. Applies to the Workers AI model too. |
| `RAG_EMBED_IDENTITY` | no | The model identity (`model@revision`) of the default embedding model: what a collection records and is searched by. **With `RAG_EMBED_URL`**, set it together with `RAG_EMBED_DIMENSION` to what the endpoint serves, which is the `model` that `list_collections` and `health` show. The server then stops asking the endpoint what it serves, so `health`, `create_collection` and finding a collection's model work while the endpoint is down, and with `RAG_QUERY_PROVIDER=cloudflare` the endpoint is used only when Workers AI fails ([Query inference at Workers AI](#query-inference-at-workers-ai)). If only one of the two is set, both are ignored and the endpoint is asked, as without them. The models of `RAG_EMBED_MODELS` are always asked. **Without `RAG_EMBED_URL`** ([Workers AI alone](#workers-ai-alone)), set it to the `model` of collections a local embedding server built, so this server finds them. The default is the Workers AI model's own id (`RAG_CLOUDFLARE_MODEL`). |
| `RAG_EMBED_DIMENSION` | no, Workers AI alone with another model than the default | The length of the vectors the default embedding model makes: a whole positive number. **With `RAG_EMBED_URL`**, set it together with `RAG_EMBED_IDENTITY`; see there. **Without it**, the default is 1024, only for `@cf/baai/bge-m3`, and any other `RAG_CLOUDFLARE_MODEL` needs it. |
| `RAG_EMBED_QUERY_PROMPT` | no | The prompt questions get with that model, by the name its own configuration gives it (text-embeddings-inference's `prompt_name`), for a model trained with one. Documents never get it. |
| `RAG_EMBED_MODELS` | no | More embedding models, as a JSON object by name: `{"<name>": {"url": "...", "query_prompt": "...", "cloudflare_model": "...", "cloudflare_batch": 32}}`, only `url` required. See [Several embedding models](#several-embedding-models). |
| `RAG_RERANK_URL` | yes, unless `RAG_QUERY_PROVIDER` is `cloudflare` and Workers AI is configured | Base URL of a text-embeddings-inference server with a reranker model, such as `http://127.0.0.1:8531`. With it unset, remote query inference on and Workers AI configured, candidates are scored at Workers AI alone, with no local fallback ([Workers AI alone](#workers-ai-alone)). |
| `RAG_QUERY_PROVIDER` | no | Query embedding and reranking: `local` (default), or `cloudflare` with automatic local fallback, which also keeps a local endpoint that is down from failing a search when `RAG_EMBED_IDENTITY` and `RAG_EMBED_DIMENSION` are set. Independent of a collection's indexing provider. With no embedding endpoint ([Workers AI alone](#workers-ai-alone)) the default is `cloudflare`, there is nothing to fall back on, and `local` fails every question, naming `RAG_EMBED_URL`. |
| `RAG_QUERY_TIMEOUT_MS` | no | Deadline per remote inference request during search. Default 2000 ms, one attempt. With no local fallback, a slow answer is an error, so raise it if searches time out. |
| `RAG_LOCAL_ONLY_COLLECTIONS` | no | Collection names, separated by commas, whose questions and passages never leave this machine, even with `RAG_QUERY_PROVIDER=cloudflare`. A search that names no collections leaves them out. See [Local-only collections](#local-only-collections). Not possible with [Workers AI alone](#workers-ai-alone): every call that embeds fails, naming it. |
| `RAG_NAMED_ONLY_COLLECTIONS` | no | Collection names, separated by commas, that a search reads only when it names them. Nothing else about them changes. See [Collections searched only when named](#collections-searched-only-when-named). |
| `RAG_SOURCE_ROOTS` | no | Folders, separated by `:`, the server may index from in place, besides `MCP_FILE_ROOTS`. Links inside them are never followed. |
| `RAG_OCR_LANGUAGE` | no | Tesseract language code(s) for OCR when a call names none. Default `eng`. |
| `RAG_MAX_FILE_BYTES` | no | Largest file it reads. Default 200 MiB. |
| `RAG_EXTRACT_URL` | no | Base URL of an [extractor sidecar](#run-the-parsers-in-a-container-of-their-own), such as `http://extractor:8081`. Set, the server sends each file's bytes there instead of running the parsers itself, and `health` lists the sidecar's tools. Unset, the parsers run in this process. A URL that is not `http(s)` or whose host `MCP_EGRESS_ALLOW` does not list stops the server at start. |
| `RAG_EXTRACT_TOKEN_FILE` | with `RAG_EXTRACT_URL` | File holding the bearer token the sidecar requires; the sidecar reads the same setting for the same file's content. Read on each call, so a rotated token needs no restart. |
| `RAG_EXTRACT_TIMEOUT_MS` | no | Deadline for one file at the sidecar. Default 900000 (15 minutes), long enough for OCR of a long scan. |
| `RAG_EMBED_BATCH` | no | Texts per embed request. Default 32, text-embeddings-inference's default limit. |
| `RAG_RERANK_BATCH` | no | Passages per rerank request; a search with more candidates sends several. Default 32, text-embeddings-inference's default `--max-client-batch-size`. |
| `RAG_CLOUDFLARE_ACCOUNT_ID` | no, yes for [Workers AI alone](#workers-ai-alone) | The Cloudflare account that runs Workers AI, for collections indexed there. |
| `RAG_CLOUDFLARE_API_TOKEN_FILE` | no, yes for [Workers AI alone](#workers-ai-alone) | File holding a Cloudflare API token that may run Workers AI on that account: the account permission Workers AI Read is enough. For a local run, `RAG_CLOUDFLARE_API_TOKEN` may hold it instead. |
| `RAG_CLOUDFLARE_MODEL` | no | The Workers AI model that matches the default embedding model, or, with [Workers AI alone](#workers-ai-alone), the embedding model itself. Default `@cf/baai/bge-m3`, which is `BAAI/bge-m3`. |
| `RAG_CLOUDFLARE_BATCH` | no | Texts per Workers AI request. Default 64. |
| `RAG_CLOUDFLARE_RERANK_MODEL` | no | Remote relevance model: `@cf/baai/bge-reranker-base` (default), `@cf/cloudflare/clef-flash`, or `@cf/cloudflare/clef`. Decision models score each passage on a fixed five-level rubric. |
| `RAG_REMOTE_CONCURRENCY` | no | Files indexed at once for a collection embedded at a remote provider. Default 8; the local endpoint always takes one at a time. |
| `RAG_FOLLOW_FILE` | no | A JSON file that names a [notes server](../notes/README.md) to follow and the collections to keep in step with it. Unset, nothing is followed. A file that cannot be used stops the server at start. See [Keeping a collection in step with a notes server](#keeping-a-collection-in-step-with-a-notes-server). |
| `RAG_SOURCE_MIGRATION_FILE` | no | A JSON plan that gives collections made before [source kinds](#source-kinds) their kind at start, in place, keeping their embeddings. A plan that cannot be used stops the server at start. See [Migrating collections made before kinds](#migrating-collections-made-before-kinds). |
| `RAG_RIGHTS_FILE` | no | A JSON file that gives each client its own rights: the collections it reads and writes, the notes layers it sees and writes, the folders it may name files in, and whether it administers the server. Unset, every client may do everything. A file that cannot be used stops the server at start. See [Several clients, each with its own rights](#several-clients-each-with-its-own-rights). |
| `RAG_WRITE_CONCURRENCY` | no | Write calls (`index_path`, `import_chunks`, `import_collection`, `remove_source`) that run at once, for every client together; the others wait their turn. Searches never wait for them. Default 2. |
| `RAG_OUTBOX_DIR` | no | The folder `export_collection` writes its files to. Default `outbox` in the server's state folder (`RAG_STATE_DIR`, see [docs/configuration.md](../../docs/configuration.md)). |

Without them the server still starts and lists its tools, and each call that
needs one answers a `config` error naming it. Files are read from
`MCP_FILE_ROOTS` and `RAG_SOURCE_ROOTS`; that and the other variables every
server shares are in [docs/configuration.md](../../docs/configuration.md).

### The database

The server creates its tables (`rag_collection`, `rag_document`, `rag_chunk`,
`rag_meta`) on the first `create_collection`, sized for the embedding model's
vectors, and the `unaccent` extension, which a database owner may create.
pgvector is not a trusted extension: unless the server's user is a superuser,
create it once as one:

```sql
CREATE EXTENSION vector;
```

Give the server a database of its own. One database holds vectors of one
dimension, so a model of another dimension needs a second database; models of
the same dimension share one.

Each collection has an HNSW index of its own, partial on the collection's name,
as pgvector advises for filtering by a few values: a search reads only its
collection's graph, and collections embedded by different models never share
one. Tables made by an older version of this server had one index for every collection
(`rag_chunk_embedding`); `health` lists the collections still without their own,
and `create_collection` with each one's name builds it (concurrently: search and
indexing go on meanwhile; 105,882 chunks took about three minutes) and drops the
shared index once no collection needs it.

### Several embedding models

A collection is embedded by one model, which the server finds again by the
model and revision it recorded: `create_collection` takes `embedding_model`, the
name `health` lists, and a collection keeps that model for good. The models are
`RAG_EMBED_URL` (the default) and the ones `RAG_EMBED_MODELS` names, each served
by its own endpoint. A search over collections built with different models
embeds the question once per model and fuses each model's nearest chunks as a
ranked list of its own, since cosines from two models do not compare; the
reranker then reads them all against the question.

```json
{
  "qwen3-0.6b": {
    "url": "http://127.0.0.1:8532",
    "query_prompt": "query",
    "cloudflare_model": "@cf/qwen/qwen3-embedding-0.6b",
    "cloudflare_batch": 32
  }
}
```

`query_prompt` names a prompt from the model's own sentence-transformers
configuration, which text-embeddings-inference puts before the question.
`Qwen/Qwen3-Embedding-0.6B` defines `query` as `Instruct: Given a web search
query, retrieve relevant passages that answer the query` and a new line, and
Qwen says retrieval loses 1 to 5% without it; bge-m3 needs none. Naming the
prompt rather than writing it here keeps the model's own text, which holds a
new line an environment file would mangle. `cloudflare_model` and
`cloudflare_batch` are that model's counterpart at Workers AI and the texts it
takes per request (Qwen3's takes 32); without them the model indexes locally
only.

### Embedding providers

Each collection records where its chunks are embedded when it is indexed:

- **`local`**, the default: the embed endpoint above.
- **`cloudflare`**: [Workers AI](https://developers.cloudflare.com/workers-ai/models/bge-m3/),
  which serves `BAAI/bge-m3` as `@cf/baai/bge-m3`, and takes the embedding off
  your CPU: 100 MB of English text is about 27 million bge-m3 tokens, many
  hours of work for a CPU (see the measurements under How it works).

Questions use the configured query provider (local by default), independently
of where documents were embedded. That holds only while
both give the same vectors, so `create_collection` sends three probe texts to
both and refuses the provider unless every pair has a cosine similarity of at
least 0.999. `BAAI/bge-m3` served by text-embeddings-inference and
`@cf/baai/bge-m3` agree to 0.99999. `Qwen/Qwen3-Embedding-0.6B` is
`@cf/qwen/qwen3-embedding-0.6b`. Naming a provider for an existing
collection moves it there (with the same probe); what it already holds stays,
and only new chunks go to the new provider.

What it costs: Workers AI bills in neurons, and bge-m3 takes about 1,075 per
million input tokens. Every account gets 10,000 neurons a day free, about 9
million tokens; past that, an account on the Workers Free plan is refused until
00:00 UTC, and the Workers Paid plan bills $0.011 per 1,000 neurons (about
$0.012 per million tokens). `index_path` reports the requests, texts, tokens
and neurons Workers AI billed for the call, and `list_collections` the total
per collection. A spent daily allocation stops the call with a `provider`
error whose reason is `quota`; the files indexed until then stay indexed, and
the collection can go on locally meanwhile. Workers AI enforces the allocation
late: an account can run past its 10,000 neurons before the service answers
code 4006 to every request, and that refusal can outlast the 00:00 UTC reset.

### The models

Any embedding and reranker models text-embeddings-inference serves will do.
For Romanian and English together, `BAAI/bge-m3` (1024 dimensions, 8192-token
context) with `BAAI/bge-reranker-v2-m3` works well. On a CPU, serve a model
with ONNX weights (`onnx/model.onnx` in its repository): text-embeddings-inference
runs those through ONNX Runtime, and its other CPU backend was five times
slower for the reranker on the same machine. `onnx-community/bge-reranker-v2-m3-ONNX`
is that reranker exported to ONNX. `Qwen/Qwen3-Embedding-0.6B` (1024
dimensions, Apache-2.0) has no ONNX weights and runs on the other backend; on
the server measured below it embeds a question in about 0.7 s and holds 2.7 GiB.

## First run

1. `health`: the database, both endpoints with their models, and the
   extractors it found.
2. `create_collection` with a name and `source_kind: "file"` for a folder of
   files (the other kinds are in [Source kinds](#source-kinds)).
3. `index_path` with a file or folder; `search` with a question.

### Try it on one machine

This starts everything the server needs in Docker, with nothing installed
beyond Docker itself, and ends in a first search. It was run on Linux
(x86-64) with Postgres 19, pgvector 0.8.7 and text-embeddings-inference 1.9;
the three containers were ready about two minutes after they started, most of
it downloading the two models (about 4 GB), so expect longer on a slow line.

1. Postgres with pgvector, on a port of its own. The `postgres` user is a
   superuser, so the server creates the `vector` extension itself.

   ```bash
   docker run -d --name rag-db -e POSTGRES_PASSWORD=try -e POSTGRES_DB=rag \
     -p 127.0.0.1:55432:5432 pgvector/pgvector:pg19
   ```

2. The embedding and reranker servers, on the CPU, sharing one folder for the
   downloaded models:

   ```bash
   mkdir -p "$HOME/.cache/tei"
   docker run -d --name rag-embed -p 127.0.0.1:8530:80 -v "$HOME/.cache/tei:/data" \
     ghcr.io/huggingface/text-embeddings-inference:cpu-1.9 --model-id BAAI/bge-m3
   docker run -d --name rag-rerank -p 127.0.0.1:8531:80 -v "$HOME/.cache/tei:/data" \
     ghcr.io/huggingface/text-embeddings-inference:cpu-1.9 \
     --model-id onnx-community/bge-reranker-v2-m3-ONNX
   ```

   Both are ready when `curl -s -o /dev/null -w '%{http_code}\n'
   http://127.0.0.1:8530/health` (and `:8531`) prints `200`.

3. Start the server with these settings, and a folder it may read:

   ```bash
   claude mcp add rag \
     -e RAG_DATABASE_URL="postgresql://postgres:try@127.0.0.1:55432/rag" \
     -e RAG_EMBED_URL=http://127.0.0.1:8530 -e RAG_RERANK_URL=http://127.0.0.1:8531 \
     -e MCP_FILE_ROOTS="$HOME/notes" \
     -- node "$PWD/servers/rag/dist/index.js"
   ```

4. Ask your assistant to run `health`. It answers `"ok":true`, the database
   with its pgvector version, the embedding model `BAAI/bge-m3` at dimension
   1024, the reranker `onnx-community/bge-reranker-v2-m3-ONNX`, and the
   extractors it found. Then ask it to create a collection called `notes`,
   index `$HOME/notes`, and answer a question from what is in it. A one-line
   Markdown file about a lease indexed in 0.2 s, and the question "when does
   the office rental end?" found it.

When you are done, `docker rm -f rag-db rag-embed rag-rerank` removes the three
containers, and with them the index. To skip the two model servers, see
[Workers AI alone](#workers-ai-alone): it needs a Cloudflare account and
token and sends your text to Cloudflare.

## Tools

**read** changes nothing; **write** changes this server's own index, which the
files can always rebuild; `drop_collection` is marked for a person to approve
each call (see Confirmation in [docs/security.md](../../docs/security.md)).
With a [rights file](#several-clients-each-with-its-own-rights), each client
sees and changes only what its rights give it, and `create_collection`,
`snapshot_collections` and `drop_collection` are for administrators.

| Tool | Access | What it does |
|---|---|---|
| `health` | read | The database (extensions, tables, dimension, collections), the embed and rerank endpoints (model, revision, dimension), the extractors on PATH with tesseract's languages, and which remote providers are configured. |
| `list_collections` | read | Every collection with its description, source kind (its reference form, versions and metadata fields), embedding model, provider, what a remote provider has cost it, documents and chunks. |
| `create_collection` | write | A named collection of one source kind, recording the embedding model and dimension and where its chunks are embedded (a remote provider only after the probe); for an existing one, moves it to the provider named. A collection keeps its kind. The first one creates the tables. |
| `snapshot_collections` | write | Freeze copies of collections and their stored vectors in one local database snapshot. Excluded from default search; explicitly name copies to compare inference settings. |
| `drop_collection` | write | Deletes a collection and everything indexed in it. The files are not touched. |
| `index_path` | write | Indexes a file or a folder: text extracted (OCR for scanned pages and images), cut into chunks with stable ids and their page or heading, and only new chunks embedded; unchanged files are passed over and do not count toward `max_files`, so a second call goes on from the first. `prune` removes sources no longer in the folder. A collection of a kind other than `file` reads markdown files whose frontmatter describes their document. |
| `import_chunks` | write | Stores chunks whose embeddings were computed elsewhere (a JSONL file, one document per line described by the collection's kind, vectors as base64 float32 or number arrays), so nothing is embedded here. The whole file is checked first and the first wrong line is named; `model` must equal the collection's model, and an unchanged document is passed over. `prune` with a `prefix` removes documents under it that the file no longer holds. |
| `remove_source` | write | Removes the document read from one file, or every one read from under a folder, or one document by its exact key. |
| `list_sources` | read | The documents of a collection with their reference, version, metadata, sha256, size, pages and chunks; filtered by key prefix, `where` and `as_of`. |
| `search` | read | Hybrid search (vectors and full text, fused by reciprocal rank) reranked, optionally over several phrasings of the question merged, filtered by metadata (`where`) and day (`as_of`), newer documents moved up on request (`prefer_recent`); passages with source, reference, kind, version, metadata, where the original is, location and scores. |
| `expand` | read | The chunks around a search result, in order, with what the document is. |
| `similar` | read | The documents of a collection that say most nearly the same thing as one you name: a score (1 for identical text), how much of each is found in the other, and the closest pair of passages. For duplicates to merge, related documents, or a document's neighbours before you write a new one. |
| `read_document` | read | A document's indexed text, chunk by chunk with locations, a page of it at a time. |
| `export_collection` | read | Writes a collection, or the documents under a key prefix, to one gzipped JSONL file in the outbox: what each document is and every chunk with its embedding, so another server can take it without embedding anything again. |
| `import_collection` | write | Takes a file `export_collection` wrote into a collection of this server made with the same embedding model, its own kind or another one, with `rekey` moving every reference from one prefix to another. A document already there with the same content is passed over; nothing is embedded. |

### Confirmation

`drop_collection` is a write with `confirm`: under `MCP_CONFIRM=client` the
client asks the person (MCP's `requiresUserInteraction`); under `elicit` the
server asks with the line "drop the collection NAME and everything indexed in
it".

## How it works

- **Extraction.** PDFs through `pdftotext`, page by page; the pages with fewer
  than 20 visible characters, and only those, are OCRed by `ocrmypdf
  --force-ocr --pages` (a scanned page that carries a stamped page number has a
  few characters of text, and `--skip-text` would pass it over), and their text
  is tesseract's own (`--sidecar`): pdftotext reading the OCRed layer lost the
  space before Romanian words that start with î. Images through `tesseract`.
  docx, odt, rtf, html and epub through `pandoc` to Markdown, whose headings
  become locations; pandoc runs with `--sandbox` and a 1 GiB heap, since a
  document is a ZIP or XML from anywhere. Each file's bytes are copied to a
  private temporary folder first, so a tool never opens the caller's path. A
  tool that runs past its deadline is killed with every process it started. Text
  is normalised (NFC, line endings, white space, no control characters; UTF-16
  text files with a byte order mark are read as such); for a language that
  includes `ron`, the cedilla letters `ş` and `ţ` that OCR and older documents
  produce become `ș` and `ț`, which is what a question has.
- **Chunks** are about 1200 characters, cut at paragraphs, then sentences, then
  words, never across a page or a heading. A chunk's id hashes its source, its
  location and its text, so the same text keeps its id and its embedding when a
  file is indexed again. A file is passed over when its sha256 and the way it
  was read (the language, whether OCR ran, this server's extraction version)
  are unchanged; a file whose OCR failed is read again on the next run. A file
  with no text is recorded with no chunks, so it is not read again either.
- **Indexing a folder** lists the files of the formats above, in name order,
  without following links or entering dot-named folders. `max_files` counts the
  files read in a call, not those passed over as unchanged, so calling again
  goes on where the last call stopped. `prune` removes the sources no longer in
  the folder (only its own files when `recursive` is false), once the whole
  folder has been listed.
- **Search** takes the 50 nearest chunks by cosine (each collection's own HNSW
  index, with pgvector's iterative scan so a source filter still fills the
  list; one list per embedding model) and the 50 best full-text
  matches of any of the question's words of three letters or more (accents
  removed on both sides), fuses them by reciprocal rank (k = 60), and lets the
  reranker read the best `candidates` (20) against the question.
- **Other phrasings** (`also`, required: at least 2, at most 4, three is best)
  are each retrieved the same way, in parallel; their fused lists are fused
  again (the question's own first on ties), and the reranker still reads the
  best `candidates` against the question as asked. The client writes them
  before it searches: a keyword version and rewordings in the words the
  documents use (for a statute, the law's own terms for the situation; for a
  question in another language than the documents, a translation), never a
  guess at the answer. Words the question lacks reach the full-text half that
  way, and the cost is one more embedding and two queries per phrasing, not
  more reranking. A search without them is refused with a message that says
  what to send and shows an example. The server does not write them itself:
  the client is a model that already understands the question, writes three
  in about 100 output tokens with no extra round trip, and its phrasings beat
  those of the small hosted models measured for the job (below).
- **Similar documents** (`similar`) compare vectors that are already stored, so
  no model is called. Each chunk of the document you name (64 spread evenly
  through it, the first and the last included, when it has more) looks up its
  `candidates` (10) nearest chunks outside the document, through the
  collection's own HNSW index, and the documents holding those chunks are the
  candidates. Each candidate is then scored exactly, in the same SQL statement,
  so no vector leaves the database. `forward` is the mean, over the named
  document's chunks, of the highest cosine to any chunk of the candidate: how
  much of the document the candidate says again. `backward` is the same the
  other way round: how much of the candidate the document says. `score` is
  their mean, so identical documents score 1 and a pair scores the same
  whichever one you start from. Being a mean of cosine similarities it is
  near 0 for unrelated documents and can in principle fall below 0, which the
  default `min_score` of 0 leaves out. A short note found inside a long report
  scores high one way and low the other, which is why both halves are shown.
  `best` is the single closest pair of chunks, each with its id and location
  for `expand`. A candidate of more than 64 chunks is sampled the same way, and
  its entry says so (`sampled`), as the reply does for the named document.
  Results are ordered by the score shown (four decimals), then by source. A
  call that runs past 15 seconds, as one would if the collection had no vector
  index of its own, is cancelled with an error that suggests a smaller
  `candidates`, so it holds a database connection that `search` needs for no
  more than 15 seconds.

Measured on one 16-vCPU AMD EPYC server with no GPU, 8 cores per model,
`bge-m3` and `bge-reranker-v2-m3` as ONNX: 1.4 chunks of 512 tokens embedded per
second, 42 ms to embed a question, 9 s to rerank 20 passages of 300 tokens and
23 s for 50. `Alibaba-NLP/gte-multilingual-reranker-base` as ONNX did the same 20
in 3.5 s.

Indexing 24,959 English documents (100 MB of text, 105,882 chunks, about 27
million tokens) on the same server: 1.74 chunks per second on the local
endpoint, 28.4 at Workers AI with 8 files at a time. A search over those
105,882 chunks takes 3.5 s before the reranker and about 16 s with it.

On 100 questions over that corpus, each with every file that answers it,
`gte-multilingual-reranker-base` reranking 20 candidates: the first result
held the answer for 54 questions alone and for 64 with two or three
rephrasings in `also` (10 won, none lost, McNemar p = 0.002), in the same 5 s.
On 65 questions over 12 Romanian legal codes, three phrasings written by the
calling model took hit@3 from 0.954 to 1.000 in two independent generations,
every gain on a question asked in everyday words; a keyword version alone
gained nothing. Phrasings from fast hosted Llama and Mistral models gained at
most one question; a Gemma model gained two but added 13 s per search.
50 candidates instead of 20 gave 58 (not significant) and took 11 s; without
the reranker, 38.

### Source kinds

Every collection holds one kind of source, named when it is made
(`create_collection`'s `source_kind`) and kept. The kind decides how each
document is named (its reference), what its version is, and which metadata it
carries, and every write is checked against it: `index_path`, `import_chunks`
and the notes follower all go through one description of a document, so a
document of another kind, an unknown metadata key or a value of the wrong type
is refused with the reason. The list is closed, in this server's code:

| Kind | Reference | Version | Metadata (required in bold) |
|---|---|---|---|
| `file` | `file:<absolute path>` | the sha256 of the file | `modified` |
| `notes` | `notes:<layer>/<path>` | the note's version number | **`layer`**, **`path`**, **`modified`**, `type`, `name` |
| `github-issue` | `github-issue:<owner>/<repo>#<number>` | its `updated` time | **`repo`**, **`number`**, **`state`** (`open`, `closed`), **`created`**, **`updated`**, `labels`, `status` |
| `legislatie` | `legislatie:<act>/<unit>` | its `consolidated` day, one version per interval | **`act`**, **`unit`**, `title`, **`consolidated`**, **`url`** |
| `onrc` | `onrc:<entity>/<operation>` | its `observed` day | **`entity`** (`srl`, `pfa`, `ii`), **`operation`**, **`observed`**, `url` |
| `anaf` | `anaf:<collection>/<document>` (`collection` is `formulare`, `saft`, `efactura`, `etransport` or `servicii-web`; `document` is one or two lowercase names joined by `/`) | its `observed` day | **`collection`**, **`document`**, **`observed`**, `kind`, `url` |
| `url` | `url:<https URL>` | the sha256 of what was read | `title`, `published` |

`list_collections` shows each collection's kind with its fields and their
types. A document is stored under its reference (its key, the `source` every
tool shows), except for `legislatie`, whose versions are kept side by side
under `<ref>@<version>`, each valid from a day (`valid_from`) to the day the
next took over (`valid_to`, left out while it is in force); two versions of one
reference whose days overlap are refused. A version may be left out when the
kind reads it from a field (`updated`, `consolidated`, `observed`), or, for
`url`, when it is the document's own sha256; when it is given it must agree.
Times are stored in UTC (`2026-01-31T09:30:00+02:00` is
`2026-01-31T07:30:00.000Z`), days as `YYYY-MM-DD`, and metadata must agree with
the reference (a note's `path`, an issue's `repo` and `number`).

**index_path.** A `file` collection stores each file under `file:<path>`, and
`read_document` and `similar` also find it by its path.
Any other collection reads markdown files whose YAML frontmatter describes
their document in a `rag` block; only the body below the frontmatter is
indexed:

```markdown
---
rag:
  ref: github-issue:example/project#12
  meta:
    repo: example/project
    number: 12
    state: open
    created: 2026-01-02T10:00:00Z
    updated: 2026-01-31T09:30:00Z
    labels: [bug]
---
# The issue title

The issue text.
```

A file without that block, or with one the kind refuses, fails with the reason
and the file's name. The path a document was read from is kept (`origin` in
`list_sources`), so `prune` and `remove_source` with a path work as they do for
files.

**Searching by kind.** `search` and `list_sources` take `where`, conditions on
the metadata that every collection read must declare:
`{"state": "open"}`, `{"state": {"in": ["open", "closed"]}}`,
`{"updated": {"gte": "2026-01-01T00:00:00Z", "lt": "2026-02-01T00:00:00Z"}}`
(ranges for `int`, `date` and `datetime` fields; a plain `YYYY-MM-DD` given for a
`datetime` field, in a range, in `in` or as equality, is that day's start in UTC,
so `{"updated": {"lt": "2026-02-02"}}` means before that day), `{"labels": {"contains": "bug"}}`
for list fields. A field a collection does not declare is an error that names
it. `as_of` (`YYYY-MM-DD`) reads the version of each `legislatie` document in
force on that day; a search reads the one in force today unless it names
another. `prefer_recent: true` moves newer documents up a little after the
reranker, by the date their kind keeps (`modified`, `updated`,
`consolidated`, `observed`, `published`): each result's position score plus
0.15 times a recency that halves every 365 days, so a clearly better passage
keeps its place; each moved result shows its `recency`. A search without these
arguments runs the query it always did.

Each result, `expand`, `similar` and `read_document` say what the document is:
`ref`, `source_kind`, `version`, `meta`, `valid_from` and `valid_to` for a
kind with intervals, and `original`, where to read it whole: a note's server,
tool and arguments, an issue's GitHub address, a law's or a register page's
address.

**What `health` shows.** A `sources` entry lists each collection with its kind,
its documents, how many no feeder has confirmed since they were migrated
(`never_verified`), and the oldest confirmation. Indexing, an import or the
notes follower confirm a document each time they find it unchanged. A
collection whose oldest confirmation is older than its kind allows (2 days for
notes and issues, 3 for legislation, 30 for files, 60 for the register, 90 for
pages) is listed under `problems` as stale, and so is a collection with no
kind; neither makes `health` not ok. Snapshots are frozen and never stale.

### Migrating collections made before kinds

A collection made by an earlier version has no kind. It is searched as before
and refuses writes, saying so, until a plan gives it one. Name the plan in
`RAG_SOURCE_MIGRATION_FILE`:

```json
[
  {"collection": "docs", "source_kind": "file", "from": "/", "to": "file:/"},
  {"collection": "register", "source_kind": "onrc", "from": "onrc/", "to": "onrc:"},
  {"collection": "issues", "source_kind": "github-issue", "rule": "github-issue-path"},
  {"collection": "laws", "source_kind": "legislatie", "rule": "legislatie-url"}
]
```

Each entry names a collection, its kind, and how its sources become
references: `from` and `to` rewrite a prefix, and a named `rule` maps a shape
a prefix cannot: `github-issue-path` reads `.../<owner>/<repo>/<number>.md`,
`legislatie-url` reads `https://legislatie.just.ro/Public/DetaliiDocument/<act>#<unit>`.
A snapshot needs an entry of its own. At every start, before the notes
follower, each entry is applied in one transaction per collection: every
document is renamed to its reference and its chunk ids are made again from the
new name, with their embeddings kept, so nothing is embedded again (a large
collection takes a few minutes, as its vector index is updated). A source that
was a path is kept as the document's origin. A collection with a source the
entry cannot map, or two sources that would get one reference, is left as it
was, and `health` names it with the first such source; a corrected plan applies
at the next start. A collection that already has its kind is passed over, so the
plan can stay. A failure of the database is tried again in the background, after
a minute and then less often, and `health`'s `source_migration` shows each
entry's state. A `legislatie` document is migrated under its bare reference with
no version, searched on every day, until its feeder writes its first version,
which takes over its chunks and embeddings. Once no collection is left without
a kind, the kind and the reference become required columns.

### Importing chunks embedded elsewhere

A dataset published with its vectors would be embedded again by `index_path`.
`import_chunks` stores it as it is, into a collection of any kind but `file`.
The file is JSONL, UTF-8, one document per line, described as its collection's
kind describes it (`ref`, `version`, `meta`, and `valid_from` with an optional
`valid_to` for `legislatie`), each chunk with either `vector`, the base64 of
its float32 values (little-endian, `dimension * 4` bytes), or `embedding`, an
array of numbers:

```json
{"ref": "url:https://example.org/doc", "meta": {"title": "The doc"}, "sha256": "<hex, optional>", "chunks": [{"location": "Part 2", "body": "The text.", "vector": "<base64>"}, {"location": "Part 3", "body": "More text.", "embedding": [0.01, 0.02]}]}
{"ref": "legislatie:12345/art-2", "meta": {"act": "12345", "unit": "art-2", "url": "https://example.org/act/12345", "consolidated": "2024-01-01"}, "valid_from": "2024-01-01", "chunks": [{"location": "Art. 2", "body": "The text.", "embedding": [0.01, 0.02]}]}
```

The document is stored under its key (`source`, which a line may give and must
then be the key).

`model` must equal the collection's model exactly, as `list_collections` shows
it (`name@revision`); the vectors must come from that model, with the pooling
and normalisation its own endpoint uses, because a search embeds the question
with the collection's own query model and compares it with these vectors. The
whole file is checked before anything is written, and the reply names the
first wrong line: a description the kind refuses (a reference of another
kind, an unknown metadata key, a version that is not one, overlapping days); a
key repeated in the file; a chunk with no
text; a vector of another length, with a value that is not finite, or whose L2
norm is outside 0.98 to 1.02. A file holds at most 50,000 documents and is
read like any input file, so `RAG_MAX_FILE_BYTES` limits its size.

A document whose `sha256` (else the hash of its chunks' locations and texts)
is unchanged is passed over, its description written anew when only that changed;
a changed one keeps the stored vector of every
chunk whose text and place did not change. `prune: true` with a `prefix` of at
least 8 characters (never starting with `/`) also removes the collection's
documents under it that the file does not hold, once the whole file is valid.
`force: true` rewrites every document of the file even when its sha256 is
unchanged, and gives every chunk the file's vector, those already stored
included; use it when the vectors were made again under the same model name
(a fixed pipeline, for example), which would otherwise be passed over as
unchanged. Search, `expand`, `similar` and `read_document` treat imported
chunks as indexed ones, and `remove_source` removes an imported document by
its key exactly as written: that key only, nothing under it.

### Keeping a collection in step with a notes server

If your notes live in the [notes server](../notes/README.md) of this repository,
this server can keep a collection in step with them, so a note you or an
assistant just wrote is searchable within a couple of seconds, with no folder to
export and no `index_path` to run. An edit is indexed, an archived note leaves
the index, and a renamed one moves. It is off unless `RAG_FOLLOW_FILE` names a
file like this one:

```json
{
  "url": "http://notes.example.com:8525/mcp",
  "token_file": "/run/secrets/notes-token",
  "reconcile_minutes": 60,
  "follows": [
    {
      "layer": "shared",
      "prefix": "memory/",
      "recursive": false,
      "collection": "memory",
      "description": "The shared memory notes",
      "embedding_provider": "local"
    }
  ]
}
```

| Setting | Meaning |
|---|---|
| `url` | The notes server's MCP address. Its change feed is at `<url>/events`. |
| `token_file` | A file holding the bearer token this server presents. It needs read access to every layer it follows, and is read again each time it is used, so a token you replace on disk is picked up. |
| `reconcile_minutes` | How often every follow is compared with the notes server in full. Default 60. |
| `layer`, `prefix` | Which notes: those in this layer whose path starts with `prefix`, which is empty for the whole layer or a folder that ends in `/`. |
| `recursive` | Whether notes in folders below the prefix count. Default true, as for `index_path`. With false, `memory/a.md` is followed and `memory/old/b.md` is not. |
| `collection` | Where they go, a collection of kind `notes`. It is created when it is missing. A note is stored as `notes:<layer>/<path>`: `memory/a.md` of the layer `shared` is `notes:shared/memory/a.md`, with its version, type and name as metadata. Every document of the collection under the follow's layer and prefix that no note covers is removed. |
| `source_root` | No longer used, and ignored: `health` says so until it is removed from the file. |
| `description`, `embedding_provider` | What a collection that is missing is made with, as `create_collection` takes them. Optional. |

Like a folder walk, the follower skips a note with a dot at the start of a name
in its path (`memory/.draft.md`) and any file this server does not read. Two
follows may not write to one collection from one layer under prefixes that
contain one another, because each removes what its notes no longer cover.

Add the notes server's host to `MCP_EGRESS_ALLOW` when you set it, as for any
host this server reaches; with it unset the host is not checked. A host that is
missing from the list stops the server at start, with a message naming it.

**What it does.** One connection to the notes server's feed is kept for each
layer, and it is opened again, waiting from 1 to 30 seconds, when it drops. A server that ends the stream cleanly again and again is waited for the same way, so a flapping one costs a full comparison every 30 seconds at most; the wait starts over only after a connection that lasted a minute. The feed is asked for the follower's own changes too (`include_self=1`). The
changes that arrive within half a second are gathered, each note is counted
once, and the server then reads the note as it is now and indexes it. A note
that is archived or gone has its document removed. A note whose stored sha256
already matches is passed over without being read again. One source is never
indexed twice at once, and a note the embedding provider refuses is tried again
a few times at once and then by the next full comparison.

**Where it resumes.** The last change handled is kept in the server's own
database (the table `rag_follow_cursor`, made on first use) for each notes
server and layer, and moves forward only past changes that were handled. A
restart reads what was changed while the server was stopped from there. The
first time, with no cursor, it takes the feed's position and keeps it only once
a full comparison has finished, so a stop in between repeats the comparison.
When the notes server no longer holds the events back to the cursor (it keeps
them for the days its `eventRetentionDays` says), the follower compares in full
and carries on from where the feed is.

**The full comparison.** On every connection, and every `reconcile_minutes`, each
follow lists the notes it covers (without their text) and compares each note's
sha256 and version with the document stored for it. A note that is missing or
differs is read and indexed, and so is a note whose stored document was read
another way than this server would read it now (another language or extraction
version), though its text is the same; a note whose version alone moved has its
description written anew, with nothing embedded, and one that is the same is
confirmed. A stored document under the follow's prefix that no note covers is
removed. Removing is the one step that loses anything, so it is
refused, and says why, when:

- the listing failed or did not reach its end;
- the listing is empty while the collection holds documents under the
  follow's prefix (a layer the token cannot read, a wrong prefix);
- the documents to remove are more than half of those stored under the
  prefix and more than 10 (a wrong prefix); `last_reconcile.refused_removal`
  says so;

and each document is asked about again just before it is removed, so a note
written after the listing was read is never removed as an orphan.

The cursor is kept once the first comparison has finished, even when some notes
failed: the next comparison, scheduled again after 30 seconds and then
after longer waits up to 10 minutes, tries those again. A comparison that meets
5 failures in a row (an embedding service that is down) stops, with
`last_reconcile.stopped_early` saying why, instead of trying every note, and
does not remove anything. A connection that comes back while the first
comparison is still running starts one more, since its listing may predate the
gap.

**What `health` shows.** With a follower configured, `health` has a `follow`
entry with one element for each follow:

```json
{
  "follow": {
    "url": "http://notes.example.com:8525/mcp",
    "reconcile_minutes": 60,
    "follows": [
      {
        "layer": "shared", "prefix": "memory/", "recursive": false, "collection": "memory",
        "connected": true,
        "cursor": 1042,
        "last_event_at": "2026-01-01T09:00:00.120Z",
        "last_indexed": { "source": "notes:shared/memory/a.md", "at": "2026-01-01T09:00:00.690Z", "lag_ms": 570 },
        "last_reconcile": { "at": "2026-01-01T08:00:00.000Z", "notes": 214, "indexed": 0, "unchanged": 214, "removed": 0, "failed": 0 }
      }
    ]
  }
}
```

`lag_ms` is the time on this server's clock when the note was indexed, less the
time on the notes server's clock when it was changed, so it is only as good as
the two clocks agree. `last_reconcile` adds `refused_removal` when a removal was
refused and `error` when the comparison could not finish; `last_error` says what
went wrong last, and a clean batch clears only the notes it indexed. A follow
that is not connected, or is `indexing_failing` (3 notes failing together or one
after another, or any failing for 5 minutes), makes `health` not ok. Each batch and each comparison also writes one JSON line to standard
error (`follow_batch`, `follow_reconcile`) with the counts and the lag.

### Query inference at Workers AI

Set `RAG_QUERY_PROVIDER=cloudflare` to send questions to the same Workers AI
embedding model and candidate passages to `RAG_CLOUDFLARE_RERANK_MODEL`.
The database, hybrid retrieval and document indexing stay where configured.
Before remote query vectors enter a local index, three English and Romanian
probe texts must agree with its local model at cosine >= 0.999. Successful
probes expire after an hour and are keyed by local revision and remote model.
Named local query prompts fall back locally until they have a remote mapping.

The local endpoint is a fallback, not a dependency. Set `RAG_EMBED_IDENTITY`
and `RAG_EMBED_DIMENSION` to what the endpoint serves today (the `model` and
`dimension` that `health` shows, which have to stay what the collections were
built with) and the server stops asking the endpoint anything until it needs
it. A question then goes to Workers AI even when the local endpoint is down or
still loading its weights. The compatibility probe needs the endpoint, and
waits for it no longer than `RAG_QUERY_TIMEOUT_MS`. When the endpoint does not
answer in that time, refuses the connection, serves another model than
`RAG_EMBED_IDENTITY` says, or makes vectors of another length, the Workers AI
answer is used without a probe, nothing is spent on one, and the probe is tried
again on the next question. An endpoint that answers with an error (an HTTP
error, something that is not JSON) is a failure, as it is without the two
settings. The endpoint embeds a question only when Workers AI fails, and is then
checked against the configured identity and dimension: one that serves another
model or makes vectors of another length is refused, not trusted. `health`
lists the endpoint under `local_endpoint` of the model and, when it does not
answer within five seconds or serves another model, says so in `problems`
without turning `ok` false. The exception is `RAG_QUERY_PROVIDER=local`, where
every question needs the endpoint and `ok` is false while it is down.

Each remote request has one attempt and a deadline (`RAG_QUERY_TIMEOUT_MS`,
2000 ms by default). Missing configuration, refusal, quota, rate limits,
timeouts, incompatible vectors and invalid responses fall back to the local
endpoint. The next call tries Cloudflare again. If a rerank batch fails, every
candidate is reranked locally so scores from different models never mix.
`search` returns `inference` with the actual provider, model, elapsed time,
reported usage and a closed fallback category. The same metadata goes to stderr
when Cloudflare is selected; it never includes queries, passages or API errors.
`health.query_inference` reports configuration and successful compatibility
probes, without making a remote request. `search.local_inference=true` forces
local inference for a single comparison or a private query; collections in
`RAG_LOCAL_ONLY_COLLECTIONS` always get it ([below](#local-only-collections)).
`search.inference_timeout_ms` sets a remote deadline for one call, including a
very short budget to verify fallback and recovery without disrupting the service.
`search.reranker_model` selects a remote relevance model for one comparison.
The Clef models rate each passage independently against the same query and a
fixed rubric, from unrelated to directly answering the central question. All
scores must be present, finite and inside the rubric; otherwise every candidate
falls back to the local reranker. Clef reports input tokens rather than neurons;
an absent neuron count is unknown, not evidence that an inference was free.

### Workers AI alone

You do not have to host a model server. Leave `RAG_EMBED_URL`,
`RAG_EMBED_MODELS` and `RAG_RERANK_URL` unset and name a Cloudflare account and
token, and every embedding and every rerank goes to Workers AI: chunks while
indexing, questions while searching, candidate passages while reranking. It
suits a small box with no room for two model servers, or a first try before you
decide to host them. The price is privacy and a dependency: the text of every
document, question and candidate passage goes to Cloudflare, and a search
needs Workers AI to be up and within its daily allocation.

| Mode | Set | Leave unset |
|---|---|---|
| Local | `RAG_DATABASE_URL`, `RAG_EMBED_URL`, `RAG_RERANK_URL` | The Cloudflare settings (optional: they add indexing and query inference at Workers AI) |
| Workers AI alone | `RAG_DATABASE_URL`, `RAG_CLOUDFLARE_ACCOUNT_ID`, `RAG_CLOUDFLARE_API_TOKEN_FILE` | `RAG_EMBED_URL`, `RAG_EMBED_MODELS`, `RAG_RERANK_URL`, `RAG_LOCAL_ONLY_COLLECTIONS` |

With those three set, the model is `@cf/baai/bge-m3` (1,024 dimensions) and the
reranker is `@cf/baai/bge-reranker-base`; `RAG_CLOUDFLARE_MODEL`,
`RAG_CLOUDFLARE_BATCH` and `RAG_CLOUDFLARE_RERANK_MODEL` change them, and a
Clef model works as the reranker like anywhere else. Another embedding model
needs `RAG_EMBED_DIMENSION`, the length of its vectors, because nothing local
can be asked. If only one of the account and the token is set, the error says
which is missing; if neither is, it is the usual one about `RAG_EMBED_URL`.

What changes from a server with local endpoints:

- **Nothing is asked of Workers AI to describe the model.** The server reports
  the identity and dimension from its settings, so `health`, `create_collection`
  and finding a collection's model spend no tokens and no neurons. `health`
  says `ok` when the database answers and the Cloudflare settings are all
  there, and lists the model and reranker from configuration (`remote_only`
  on the model).
- **`create_collection` makes a Workers AI collection.** A new one is recorded
  at `cloudflare` with the model's identity and no probe: there is no local
  copy of the model to compare it with. `embedding_provider: "local"` is
  refused, naming `RAG_EMBED_URL`.
- **Collections a local server built still work**, if this one reports the same
  model identity. A collection records the model and revision its local
  endpoint reported (`list_collections` shows it as `model`), and is searched
  only by a model that reports exactly that. Set `RAG_EMBED_IDENTITY` to it,
  for example `BAAI/bge-m3@<revision>`. This server cannot check that the
  model embeds as Workers AI's does, since it has no local copy to compare
  with: set it only for a model already checked, which a server with both
  endpoints does when `create_collection` sets a collection to
  `embedding_provider: "cloudflare"` (cosine of at least 0.999 on probe
  texts). Collections recorded as `local` and as `cloudflare` are then both
  indexed at Workers AI, and `index_path` reports where each was embedded.
  Without the setting such a collection is refused, and the error names both
  identities.
- **No probe, no fallback.** With a local twin the server compares Workers AI's
  vectors with it once an hour and falls back to it when Workers AI fails.
  Here there is nothing to compare with or fall back on, so a failed request
  is the answer: `search` fails with Workers AI's own error (a spent daily
  allocation, a timeout), and a failed rerank leaves the fused order with the
  note it always had, saying why. `RAG_QUERY_TIMEOUT_MS` (2 seconds, one
  attempt) is then the time a question has: raise it if searches time out.
- **`local_inference` is refused**, since nothing can answer locally, and
  `RAG_QUERY_PROVIDER=local` fails every question, naming `RAG_EMBED_URL`.
  Unset it: it defaults to `cloudflare` here.
- **Local-only collections are not possible.** They promise their text never
  leaves the machine, and everything here does. Listing any in
  `RAG_LOCAL_ONLY_COLLECTIONS` fails every call that embeds, and `health`, with
  that reason, rather than breaking the promise quietly.
- A server with a local embedding endpoint and no `RAG_RERANK_URL` scores
  candidates at Workers AI the same way when `RAG_QUERY_PROVIDER=cloudflare`,
  and has no local reranker to fall back on.

### Several clients, each with its own rights

One server can serve several clients, each seeing only its share: two machines
that each read their own notes layer and the shared one, a writer that fills one
collection, an administrator that sees everything. Over HTTP each client comes
with its own bearer token, and the token's name is the client's name
(`MCP_HTTP_TOKENS_DIR` in [docs/configuration.md](../../docs/configuration.md)).
`RAG_RIGHTS_FILE` names a JSON file that says what each name may do:

```json
{
  "clients": {
    "box-a": { "read": ["memory", "docs"], "layers": ["shared", "box-a"] },
    "box-b": { "read": ["memory", "docs"], "layers": ["shared", "box-b"] },
    "box-a-writer": { "write": ["memory"], "layers": ["shared", "box-a"], "write_layers": ["box-a"] },
    "writer": { "write": ["docs"], "paths": ["/srv/inbox/writer"] },
    "admin": { "read": ["*"], "write": ["*"], "layers": ["*"], "admin": true }
  }
}
```

- `read` and `write` list collection names; `"*"` alone means every
  collection. A client may read what it may write. Default: none.
- `layers` lists the notes layers the client sees in a collection of the `notes`
  kind (its documents are `notes:<layer>/<path>`); `"*"` alone means every
  layer. Collections of other kinds are not split by layer. Default: none.
- `write_layers` lists the layers whose documents the client may write
  (`index_path`, `import_chunks`, `import_collection`, `remove_source`) in a
  collection it writes; `"*"` alone means every layer. A layer must be in both
  `write_layers` and `layers`. Default: its `layers`.
- `paths` lists absolute folders under which the client may name a file by
  its path: `index_path`'s `path`, the `{ "path" }` form of `import_chunks`' and
  `import_collection`'s `file`, and a path given to `remove_source`. The path is
  compared made absolute and normalised, and the file it really resolves to (links
  followed) must be inside too; a folder matches whole path components only, so
  `/srv/inbox/writer` does not hold `/srv/inbox/writer-2`. Anywhere else the
  client sends the file's bytes (`content_base64` with `sha256`), and naming the
  path is `forbidden`, with the same answer whether or not a file is there.
  An administrator names any file in the server's folders. Default: none.
- `admin` lets the client create, snapshot and drop collections, move one to
  another embedding provider, see every entry of `health` with the server's
  configuration, and the names of the clients in the file.
- Every key is checked: a key the file does not know, a name that is not a
  collection or layer name, a folder that is not absolute, or `"*"` next to
  other names stops the server at start, saying what is wrong. The file is read
  once, at start.

A client the file does not name gets no rights at all. Over stdio there is no
token, and the client's name is `stdio`.
Without the file every client may do everything, and `health` says
`"rights": "off"`; with it, `"rights": "on"`.

The rights hold in every tool. A collection a client may not read, and a
document in a layer it does not see, are answered exactly as if they did not
exist: `search`, `similar`, `list_collections`, `list_sources`, `expand`,
`read_document` and `export_collection` never return them, and a call that
names them gets the same `not_found` a missing name gets. A write to a
collection the client reads but may not write is `forbidden`, and so is a
document written into a layer it does not see or may not write. A write the
rights refuse is refused before it waits for a write turn
(`RAG_WRITE_CONCURRENCY`), so it never holds up the writes that may go on.
`create_collection` from a client that is not an administrator answers as for
an administrator when the collection exists, the client may write it, and the
call asks for the same kind, model and provider: a producer can make sure its
collection is there each time it starts. Making a collection, or changing one,
stays the administrator's.

`health` tells a client that is not an administrator whether each part works
(`database`, `embed`, `rerank`, `extractors`, its follows), its problems in plain
words, and the collections and counts it may read; the folders, addresses,
models, provider settings and error texts are the administrator's.

A search narrowed to a few
layers of a large collection finds the nearest passages it may see, however
many nearer ones belong to others, as the filter is applied inside the vector
index's scan.

### Moving a collection to another server

`export_collection` writes a collection to one gzipped JSONL file in the
outbox: a first line that describes the collection (its kind and embedding
model), then one line per document with what it is and every chunk with its
embedding (little-endian float32, base64). `prefix` exports only the documents
whose key starts with it. The file comes back by path, with its SHA-256 and
size.

`import_collection` takes that file into a collection of the receiving server
made with the same embedding model, so nothing is embedded again:

```json
{
  "collection": "memory",
  "file": { "path": "/srv/rag/inbox/rag-export-docs.jsonl.gz" },
  "rekey": { "from": "file:/srv/notes/box-a/", "to": "notes:box-a/" }
}
```

`rekey` moves every reference that starts with `from` to start with `to`
instead, as a migration plan's `prefix` rule does, so a folder of markdown files
indexed as `file` documents can become the notes of one layer. The receiving
collection's kind checks each document, and one it cannot take is counted under
`refused` with the reason, and the rest are still imported. A document already
there with the same content is passed over, so running the import again adds
nothing. Moved into another kind, a document's version is reset (to `0` for a
kind with whole-number versions), so a notes follower that later compares the
collection with its notes server finds the same text, records the note's version
and embeds nothing.

### Local-only collections

Some collections should never be sent anywhere: a journal, notes you would not
paste into a web form. List their names in `RAG_LOCAL_ONLY_COLLECTIONS` (for
example `private,journal`) and the server keeps what you ask about them, and
what it finds in them, on your machine, whatever else is configured:

- A search whose scope includes one embeds the question and reranks the
  candidates with your own embed and rerank servers only, even when
  `RAG_QUERY_PROVIDER=cloudflare`. A caller cannot turn this off:
  `inference_timeout_ms` and `reranker_model` are ignored for such a search,
  and the reply lists the collections under `local_only`. A scope that mixes
  one with regular collections runs entirely local too, since the question and
  the candidates of every collection are processed together.
- A search that names no collections leaves them out, as it leaves out
  snapshots, so a broad question does not surface them by accident. They are
  searched when named in `collections`.
- Their chunks are never embedded at a remote provider. `create_collection`
  and `index_path` refuse a collection that would be, with an error naming the
  variable; one embedded at a remote provider before you listed it is refused
  until `create_collection` with `embedding_provider: "local"` moves it, which
  does not embed again what it holds.
- `snapshot_collections` refuses them: a copy has a name of its own and would
  no longer be local-only. A snapshot made before you listed its source has a
  name of its own too, so list that name as well (or drop it with
  `drop_collection`).
- `health.local_only_collections` lists the names, sorted. Names are lowercased
  and a name applies as soon as a collection of that name exists, so
  `health.local_only_unknown` lists the names that match none yet. An entry
  that is not a collection name (a typo, a space or a semicolon inside it)
  protects nothing: `health` lists it under `local_only_invalid` and reports
  not ok, so check it after changing the setting.
- A search that leaves local-only collections out while others remain says so
  in `left_out_local_only`.

The setting is not retroactive: text already embedded at a remote provider
stays embedded there, and listing a name only stops further remote embedding
and remote query inference for it. The variable is read when the server
starts, so a change takes a restart.

The cost is speed: local inference is slower than Workers AI, and a search that
holds a local-only collection is as slow as `RAG_QUERY_PROVIDER=local`. Fewer
`candidates`, or `rerank: false`, shortens it. This protects what the server
sends to a remote provider; anyone who can call the server's tools can still
read these collections.

For reproducible comparisons, `snapshot_collections` (write) freezes several
collections in one database snapshot, copying their existing vectors locally.
Snapshots cannot be indexed or pruned, and default searches exclude them.
Name them explicitly in `search.collections`; remove them with `drop_collection`.


### Collections searched only when named

Some collections are worth keeping but would crowd a broad question: a large
archive of past conversations next to a short list of facts, say. List their
names in `RAG_NAMED_ONLY_COLLECTIONS` (for example `archive,transcripts`) and a
search that names no collections leaves them out, as it leaves out snapshots.
Name one in `collections` and it is searched like any other, with the
configured query provider.

That is the whole difference: they are indexed, embedded, snapshotted and read
as usual. A search that leaves some out while others remain lists them under
`left_out_named_only`, and `health.named_only_collections` lists the names,
sorted, with `named_only_unknown` for names that match no collection yet and
`named_only_invalid` (health not ok) for entries that are not collection names.
A collection on both lists is local-only, and its replies say so. The variable
is read when the server starts.

### Run the parsers in a container of their own

The parsers (`pdftotext`, `ocrmypdf`, `tesseract`, `pandoc`) read files that came from anywhere, and a bug in one
should not reach the index. The package has a second entry point, `dist/extractor.js` (`npm run start:extractor` in a clone), that serves them over HTTP with no
database, no file folders and no secret but a bearer token: run it beside the server, on a network that holds nothing
else, and the server needs no parsers of its own.

On the server, set `RAG_EXTRACT_URL` and `RAG_EXTRACT_TOKEN_FILE`. The sidecar reads only these:

| Variable | Meaning |
|---|---|
| `RAG_EXTRACT_TOKEN_FILE` | Required. File holding the bearer token callers must present; compared in constant time. Without it the sidecar does not start. |
| `RAG_EXTRACT_PORT` | Required. The port to listen on. |
| `RAG_EXTRACT_HOST` | The address to bind. Default `127.0.0.1`; use `0.0.0.0` inside a container. |
| `RAG_MAX_FILE_BYTES` | The largest body it accepts, the same setting and default (200 MiB) as the server's: a larger body is refused with 413 before it is read when its length is declared. |

The wire, in case another client wants it:

- `POST /extract` with `Authorization: Bearer <token>`, the file's bytes as the body (`application/octet-stream`) and
  the rest in headers: `X-Rag-Name` (the file name, percent-encoded), `X-Rag-Kind` (JSON, one of
  `{"kind":"pdf"}`, `{"kind":"image"}`, `{"kind":"pandoc","from":"docx"}`, `{"kind":"markdown"}`, `{"kind":"text"}`),
  `X-Rag-Language` (Tesseract codes) and `X-Rag-Ocr` (`true` or `false`). The answer is the extraction as JSON:
  `{"sections":[{"location","text"}],"pages"?,"ocrPages"?,"warnings":[],"complete":true}`.
- `GET /tools` with the token: each tool and its version, or why it is missing. `GET /healthz` needs no token and
  answers `ok` while the process serves.
- A failure is `{"error": {"kind": ..., ...}}` with one of the server's own error kinds (`extract` for a parser that
  failed on the file, `input` for a body that is too large), so a caller sees what it would have seen in process. A
  wrong token is 401 and surfaces as a `config` error naming `RAG_EXTRACT_TOKEN_FILE`; a sidecar that does not answer
  is an `extract` error naming `RAG_EXTRACT_URL`, and `health` reports it as a missing extractor.

The image has both: the `rag` stage (`:<sha>-rag`) holds the parsers and runs the sidecar with `MCP_SERVER=rag-extractor`,
and the plain image (`:<sha>`) runs the server, which then needs no parsers. With Compose:

```yaml
services:
  rag:
    image: ghcr.io/foreverworks/mcps:<sha>          # the plain image: no parsers
    environment:
      MCP_SERVER: rag
      MCP_HTTP_PORT: "8080"
      MCP_HTTP_HOST: 0.0.0.0
      RAG_DATABASE_URL: postgresql://rag@db:5432/rag
      RAG_EXTRACT_URL: http://extractor:8081
      RAG_EXTRACT_TOKEN_FILE: /run/secrets/extract-token
      # ...the embedding and rerank settings above
    secrets: [extract-token]
    networks: [default, parsers]

  extractor:
    image: ghcr.io/foreverworks/mcps:<sha>-rag      # the rag stage: the parsers
    environment:
      MCP_SERVER: rag-extractor
      RAG_EXTRACT_PORT: "8081"
      RAG_EXTRACT_HOST: 0.0.0.0
      RAG_EXTRACT_TOKEN_FILE: /run/secrets/extract-token
    secrets: [extract-token]
    networks: [parsers]
    read_only: true
    tmpfs: [/tmp]

networks:
  parsers:
    internal: true      # no route out: the sidecar needs none

secrets:
  extract-token:
    file: ./extract-token
```

The sidecar writes each file to a temporary folder to run the parsers on it, so it needs a writable `/tmp` and nothing
else. Indexing a file now costs one HTTP round trip with its bytes, in both directions of the same network; for a
folder of large scans that is small next to OCR.

## Limitations

- **Formats.** No legacy `.doc`, `.ppt` or `.xls`: convert them first (for
  example `soffice --headless --convert-to docx`). No `.pptx` or `.xlsx`
  either, which pandoc does not read; a PDF of the slides works.
- **One OCR language per call.** A pair such as `ron+eng` let the English model
  strip Romanian accents in a test; index each language's files in its own call.
- **One embedding dimension per database**, and a collection only with the model
  that built it: another model means another collection, indexed again.
- **Slow on a CPU**, as measured above: index large folders in several calls
  (`max_files`) or at a remote provider, and keep `candidates` near 20.
- **One remote provider**, Cloudflare Workers AI, supported for indexing and
  optional query inference. Its reranker differs from the local one; evaluate
  it on your language and corpus before choosing it.
- **No watching of folders.** Nothing watches a folder; call `index_path` again, or keep a collection in step with a [notes server](#keeping-a-collection-in-step-with-a-notes-server).
- **Followed notes are text only.** A note is a markdown file, so a followed collection holds markdown and nothing that needs OCR, and the feed carries the notes of one notes server (more than one is a second `rag` server).
- **`similar` compares a sample of a long document.** One of more than 64 chunks
  is compared by 64 spread evenly through it, so a change confined to the
  chunks between them goes unseen; `sampled`, on the reply for the document you
  name and on each result, says when this happened. It finds
  candidates through each chunk's nearest chunks only, so a document that
  matches a source only weakly, or whose matches are crowded out by many copies,
  may need a larger `candidates`.

## Other servers for local RAG

Searched 2026-10-29 (the MCP registry, PyPI, GitHub). Vector database vendors
publish servers for their own databases (Qdrant's `mcp-server-qdrant`,
Chroma's `chroma-mcp`); they store and search what they are given and leave
extraction, chunking and reranking to the caller. Community servers:

- **`karaage0703/mcp-rag-server`** (Python): Markdown, text, PowerPoint and PDF
  into Postgres with pgvector, incremental indexing; no OCR, no reranker.
- **`mcpaisuite-ragmcp`** (PyPI): pluggable loaders including OCR through
  pytesseract and a pgvector backend.

This one puts what a mixed, partly scanned, non-English archive needs in one
server: OCR only where a page has no text, hybrid retrieval with
a cross-encoder reranker, file input by path through checked roots, and the
same guard, audit and confirmation as every server in this repository.

### Thanks

Thanks to [@mikemikimike](https://github.com/mikemikimike) for the token-budgeted
Cloudflare embedding requests, which keep a long document from overrunning a
request's limit ([#22](https://github.com/foreverworks/mcps/pull/22)).
