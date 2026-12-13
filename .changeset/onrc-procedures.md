---
"@foreverworks/mcp-onrc": minor
---

onrc now says what the trade register asks for before a filing, with no sign-in: `operations` lists the operations it has the published requirements for, by entity type (srl, pfa, ii), and `requirements` gives one operation's documents with the condition the office states for each (always, dupa-caz with the case, daca-este-cazul), its forms with their codes and links, fees, legal basis, notes, the source page and the day it was read. The data is the `onrc` config of the `foreverworks/surse-oficiale-ro` dataset on Hugging Face (`ONRC_DATASET` and `ONRC_DATASET_HUB` name another), read at the revision of its `main` branch, kept on disk and in memory by revision and checked for a newer one at most once an hour. When the Hub cannot be reached the last copy keeps answering and the answer says how old it is. The answer is a checklist read from onrc.ro's pages, not legal advice: the registrar decides.
