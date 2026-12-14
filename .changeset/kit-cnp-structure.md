---
"@foreverworks/mcp-kit": patch
"@foreverworks/mcp-anaf-efactura": patch
---

`cnp` checks a personal numeric code's structure as well as its control digit, which one 13-digit number in eleven passes, so a long invoice or reference number is no longer taken for a person's code. Digit 1 must be 1 to 8 (1 and 2 for the 1900s, 3 and 4 the 1800s, 5 and 6 the 2000s, 7 and 8 residents of either century), digits 2 to 7 a real birth date for that century (leap years honoured), and digits 8 and 9 a county code: 01 to 48, 51, 52 or 70. A code starting with 9 is a NIF, not a CNP, and is still checked by its control digit alone, as before. A code with a wrong month, day or county that used to pass is now refused.

anaf-efactura's buyer and declarant CNP checks now refuse a code with an impossible date or county too, and say which check failed.
