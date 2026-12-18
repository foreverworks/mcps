---
"@foreverworks/mcp-porkbun": minor
---

`PORKBUN_CONFIRM_WRITES=routing` confirms only the writes that decide where a domain, its web traffic or its mail goes (nameservers, DNSSEC and glue records, URL and email forwards, DNS and Cloudflare records, importing or restoring a zone, and moving a domain to or from Cloudflare); hosting files, `deploy_site`, webhooks, verification codes, transfer preparation and Cloudflare proxy and zone settings run unasked. The new `PORKBUN_FREE_RECORD_TYPES` (for example `A,AAAA,CNAME`) lets records of those types through without a question under `true` or `routing`: a create by its `type`, an update or delete only when the record's current type (read with `list_dns_records`) and an update's new type are both listed, and anything the server cannot read is asked. A Cloudflare edit or delete is always asked. A name that is not a record type stops the server at start.
