**Fixed:** Line tools no longer count the newline at the end of a file as the start of one more, empty line. `wc` counts 3 lines in `"1\n2\n3\n"` (was 4), `tail -n 2` returns `"2\n3\n"` (was `"3"`), `cat` reports `totalLines: 3`, and `grep "^$"` no longer matches a line that isn't there.

**Fixed:** `editLines`, `insertLines`, `deleteLines` and same-file `moveLines` keep the file's final newline as it was. A replacement or inserted text ending in a newline adds that many lines and no blank one: `"two\n"` is the one line `two`.

**Fixed:** `cat`, `head` and `tail` return the file's final newline when the slice reaches the last line, so `cat` of a whole file returns the file unchanged. `copyLines` counts the lines it copied correctly.

**Added:** `wc` reports `newlines`, the number POSIX `wc -l` prints, beside `lines`. `chars` counts characters rather than UTF-16 code units, so an emoji counts once.

**Added:** `splitLines`, `joinLines`, `countLines` and `countNewlines` in `@cloud-mcpfs/core`, the one line model every line tool now uses.
