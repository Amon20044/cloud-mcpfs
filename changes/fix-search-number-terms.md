**Fixed:** A number in a search query matches that number only. `93` used to find `931` and `1930`, and every note whose ISO timestamp ended in `.931Z`, because the index matched every token starting with 93 and the path layer matched any substring. This is what made the AgentMemory lifecycle test fail now and then on CI. Words still match by prefix (`bandw` finds `bandwidth`).

**Fixed:** Search excerpts point at the matching number, not at a longer number that contains it.

**Added:** `findTerm` and `isNumberTerm` in `@cloud-mcpfs/core`: the matching rule the index, path and content layers now share.
