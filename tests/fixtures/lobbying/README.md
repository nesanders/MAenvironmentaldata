# Saved MA lobbying portal pages

Gzipped HTML from the MA Secretary of the Commonwealth's lobbyist portal
(`sec.state.ma.us/LobbyistPublicSearch/`), used by `tests/test_lobbying_parser.py`.
`*_summ` is a registrant's Summary page for one year; `*_disc` is a
CompleteDisclosure page (one semi-annual filing).

| Files | Era | Source |
|-------|-----|--------|
| `2007e_*` | legacy A (2005–2008), entity | MAPLE |
| `2011e_*` | legacy B (2009–2013), entity; summary lists 5 amendments | MAPLE |
| `2011i_*` | legacy B, individual lobbyist | MAPLE |
| `2016e_*` | hybrid (2014–2018), entity | MAPLE |
| `2024e_*`, `2024i_*` | modern (2019+), entity and individual | MAPLE |
| `2020e_amended_*` | modern, entity: summary page plus the original and the amended version of its H1 2020 filing | AMEND raw-HTML archive (`gs://openamend-data/raw_html/`) |

Files marked MAPLE are copied from the test fixtures of MAPLE's lobbying
scraper (https://github.com/codeforboston/maple, `lobbying-scraper/tests/fixtures/`),
used under the MIT License:

```
MIT License

Copyright (c) 2021 Code for Boston

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
