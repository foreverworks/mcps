---
"@foreverworks/mcp-rag": major
---

`search` now requires `also`: at least two and at most four other phrasings of the question, three recommended, written in the words the documents use (a keyword version and rewordings, never a guess at the answer). A call without them, or with only one, is refused with a message that says what to send and shows an example. On 65 questions over 12 Romanian legal codes, three phrasings written by the calling model took hit@3 from 0.954 to 1.000; the server does not write them itself, because the calling model writes better ones than the small hosted models measured, in about 100 output tokens and no extra round trip.
