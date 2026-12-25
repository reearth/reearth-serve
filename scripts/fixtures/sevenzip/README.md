# 7z fixtures

`data/libarchive-*.7z` hold one small invented file tree, written by
libarchive 3.7.4 with a different compression method each.
`data/tree.golden.json` lists the files every one of them must extract to. The
`ppmd` archive must be refused.

libarchive cannot write filters, solid blocks with several folders, anti-items
or damaged headers. The tests in `container/archive-extractor` build those with
a small writer of their own.
