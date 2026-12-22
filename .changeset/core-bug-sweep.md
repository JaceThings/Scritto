---
"@scritto/core": patch
---

A value set from text already in the tag now starts from that text, and updating several times in one tick reads its direction from the value still on show and keeps its roll running when it lands back on the same text. Dates, ranges and codes with a hyphen such as 2024-01-05, 10-20 or SKU-5 no longer read that hyphen as a minus sign when picking a roll direction. Values below the fold still animate when the page hides its overflow on html or body, and an empty value flush with the edge now rolls in. Values updated in a background tab no longer pile up ghosts. Re-centred values clear their ride animations once they settle, and a moved flow keeps its own words whole while leaving svg, style and textarea content untouched. Updating many values at once costs less. In Firefox, a value that updates after the page has been still now rolls instead of jumping to its new text.
