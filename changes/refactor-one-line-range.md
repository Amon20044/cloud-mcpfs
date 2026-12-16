**Fixed:** `copyLines` with a range past the end of the source fails with `EINVAL` and changes nothing. It used to copy an empty text, which in overwrite mode emptied the destination. A cross-file `moveLines` with such a range emptied the destination and only then failed.

**Fixed:** A line number that is not a number (`NaN`, `Infinity`) fails with `EINVAL` in `editLines`, `deleteLines`, `insertLines`, `copyLines` and `moveLines`. It used to edit the top of the file.

**Changed:** `deleteLines` needs at least one line to delete, like `copyLines` and `moveLines`. A range past the end used to report 0 deleted lines. `editLines` still inserts through an empty range.

**Changed:** `moveLines` within one file refuses to move lines to a place inside themselves, as `ed`'s `m` command does. It used to put them somewhere further down.

**Added:** `resolveLineRange` and `resolveInsertPoint` in `@cloud-mcpfs/core`: the one range check the line editors share, with the same error message everywhere.
